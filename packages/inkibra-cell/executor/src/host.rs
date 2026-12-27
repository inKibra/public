//! The host: it owns every Bun process, each cell's storage and replication,
//! the output gate, the broker that performs mediated fetches, and call
//! routing. Each process has its own Unix socket, created by the host before
//! the process starts, so the channel identifies the caller.
//!
//! Output gate: every output (a mediated fetch, an invocation's result, a
//! streamed frame) carries the executor's write-position fingerprint. The
//! host releases it only after a replication pass that started after the
//! output was requested has made the cell durable, and only while the
//! executor still has authority (it has not been fenced). The release
//! decision and the fence are ordered by one lock, and every decision is
//! logged with its TXID so a restore can check it afterwards.

use crate::http::{self, WireRequest};
use crate::manifest::{Caller, Manifest, Secrets};
use crate::now_us;
use crate::ns::View;
use crate::policy::{MemoryStep, Policy, ProcMeter, Throttle};
/// The protocol's shared types (`protocol.rs` defines them).
pub use crate::protocol::{CellRef, Chain, ErrorCode, WireError};
use crate::protocol::{
    FetchOutcome, HostEnvelope, HostMessage, ProcessEnvelope, ProcessMessage, True, ValueOutcome,
};
use crate::replicator::Replicator;
use crate::sandbox::{self, Spec};
use crate::sink::query_id;
use crate::template::{self, Template};
use anyhow::{anyhow, bail, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::io::Write;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::process::{Child, Command};
use tokio::sync::mpsc;

pub struct Config {
    /// This binary (it is also the replicator).
    pub exe: PathBuf,
    pub bun: PathBuf,
    /// packages/inkibra-cell
    pub app_dir: PathBuf,
    pub bundle_dir: PathBuf,
    /// libcellguard as the sandbox sees it.
    pub guard_in_sandbox: String,
    /// This binary as the sandbox sees it (it applies Landlock, then execs Bun).
    pub launcher_in_sandbox: String,
    pub run: PathBuf,
    /// How long an output may wait for durability before it fails.
    pub gate_timeout: Duration,
    pub default_deadline: Duration,
    pub pool_size: usize,
    /// Appends every release decision here as a JSON line before the output
    /// leaves, so the record survives the host being killed.
    pub release_log: Option<PathBuf>,
    /// Spike 2: a call to an unknown cell creates it. With several hosts the
    /// owner installs a cell only after acquiring and restoring it, and a
    /// call to a cell this host does not hold fails with `NOT_OWNER`.
    pub create_cells_on_demand: bool,
    /// Another owner (celld's node) holds each cell's storage: it restores
    /// the database, captures and replicates it, and proves outputs durable.
    /// The host then runs no capture pass of its own; every output goes to
    /// the authority with its ticket instead.
    pub external_storage: bool,
    /// The database's file name inside the cell's directory.
    pub db_file: String,
    /// Admit other invocations of a cell while one awaits I/O (a mediated
    /// fetch, a call), as a Durable Object does; the executor's input gate
    /// stays closed across a storage transaction. `false` runs one handler
    /// at a time, start to finish (spikes 2–5).
    pub interleave: bool,
    /// Spike 9: executors are forked from one template process per host
    /// that has imported the bundle once (`template.rs`), instead of each
    /// starting its own sandbox and importing it. Until the template is
    /// ready, executors start on their own.
    pub template: bool,
    /// Spike 9: how many cells one executor process holds at once (1: each
    /// cell its own process, spikes 2-8). Cells sharing a process share its
    /// loaded module graph; each keeps its own storage connection, cell
    /// view slot, input gate, outputs and fence.
    pub cells_per_executor: usize,
    /// Spike 10: the sharing policy (`policy.rs`).
    pub policy: Policy,
    /// Spike 10: executors are one executable per deployment, the shim and
    /// the bundle with their bytecode (`bun build --compile --bytecode`),
    /// instead of Bun loading the shim and the bundle's source.
    pub bytecode: bool,
    /// A debugging session (`cell dev debug`): every process starts with
    /// Bun's inspector on `inspect.sock` in its own socket directory
    /// (`/run/cell/inspect.sock` inside its sandbox), where the node can
    /// reach it. A forked process would lose the inspector's thread, so a
    /// host that inspects starts its processes on their own.
    pub inspect: bool,
}

/// The shim built into one file for the template, in the bundle directory.
pub const TEMPLATE_SHIM: &str = "cell-shim.js";

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

/// Who may release a cell's output, when more than one host exists.
///
/// `confirm` runs after the durability proof and may do I/O (the owner
/// re-reads the cell's ownership record, as celld does before it
/// acknowledges). `stamp` runs inside the release decision, under the same
/// lock as the fence, and must not block: it checks what the host already
/// knows (its node lease is still fresh, it still holds the cell) and names
/// the authority the release is made under.
pub trait Authority: Send + Sync {
    fn confirm<'a>(
        &'a self,
        cell: &'a str,
        ticket: &'a OutputTicket,
    ) -> BoxFuture<'a, Result<(), WireError>>;
    fn stamp(&self, cell: &str) -> Result<Stamp, WireError>;
    /// The cell's committed alarm changed (spike 7): `alarm` is the
    /// executor's snapshot (`AlarmSnapshot` in protocol.ts). The owner arms
    /// or disarms the alarm it fires through the input gate.
    fn alarm_moved(&self, _cell: &str, _alarm: &Value) {}
}

/// What an output depends on: the executor's write-position fingerprint
/// when it asked, the fingerprint when the invocation that produced it
/// started, and the activation's first fingerprint (celld's published
/// baseline). Equal `fingerprint` and `start` mean the invocation wrote
/// nothing; a fingerprint above the baseline means it may have read
/// something an earlier invocation wrote.
#[derive(Clone, Debug, Default)]
pub struct OutputTicket {
    /// `fetch`, `response`, `frame` or `call`.
    pub channel: &'static str,
    pub fingerprint: Option<i64>,
    pub start: Option<i64>,
    pub baseline: Option<i64>,
    /// The call chain of the invocation that produced the output.
    pub chain: Option<String>,
    /// Whether that invocation's own statements wrote (`None`: an executor
    /// that does not track it, or no invocation). With interleaving the
    /// fingerprint also moves for other invocations' writes.
    pub wrote: Option<bool>,
    /// Which activation of the cell took the fingerprint. A fingerprint
    /// counts one database connection's changes, and the next activation's
    /// starts over: positions of two activations do not compare.
    pub runtime: u64,
}

/// The authority a release was decided under.
#[derive(Serialize, Clone, Default, Debug)]
pub struct Stamp {
    pub node: String,
    pub epoch: u64,
}

/// Another deployment's cells and app, when it runs on this node's own
/// fleet (docs/environments.md, "Services"): the host hands a `service()`
/// call here instead of sending it to another fleet's nodes. Which of that
/// deployment's environments it reaches is the caller's environment's to
/// say, not the caller's code's.
pub trait LocalServices: Send + Sync {
    fn call<'a>(
        &'a self,
        from: &'a str,
        deployment: &'a str,
        target: CellRef,
        method: String,
        args: Value,
        chain: Chain,
    ) -> BoxFuture<'a, Result<Invoked, WireError>>;
    #[allow(clippy::type_complexity)]
    fn fetch<'a>(
        &'a self,
        from: &'a str,
        deployment: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>>;
    /// `fetch`, with the response's body as it arrives (an event stream
    /// never ends; a caller should not wait for it whole). By default the
    /// whole body, as one part.
    #[allow(clippy::type_complexity)]
    fn fetch_stream<'a>(
        &'a self,
        from: &'a str,
        deployment: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: RequestBody,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, BodyStream), WireError>> {
        Box::pin(async move {
            let body = body.whole().await?;
            let (status, headers, body) = self
                .fetch(from, deployment, method, path, headers, body)
                .await?;
            let (sender, whole) = tokio::sync::mpsc::channel(1);
            let _ = sender.try_send(Ok(body));
            Ok((status, headers, whole))
        })
    }
}

/// A response body as it arrives, part by part; an error ends it early.
/// Dropping it tells the sender the reader went away.
pub type BodyStream = tokio::sync::mpsc::Receiver<Result<bytes::Bytes, String>>;

/// A request body as the calling process sends it (`upload`), part by part;
/// an error ends it early.
pub type UploadStream = tokio::sync::mpsc::UnboundedReceiver<Result<bytes::Bytes, String>>;

/// A request's body: whole, or arriving as the caller sends it.
pub enum RequestBody {
    Whole(bytes::Bytes),
    Streaming(UploadStream),
}

impl RequestBody {
    /// All of it, once it has arrived.
    pub async fn whole(self) -> Result<bytes::Bytes, WireError> {
        match self {
            RequestBody::Whole(bytes) => Ok(bytes),
            RequestBody::Streaming(mut parts) => {
                let mut whole = Vec::new();
                while let Some(part) = parts.recv().await {
                    whole.extend_from_slice(&part.map_err(|why| {
                        WireError::new(ErrorCode::Application, format!("request body: {why}"))
                    })?);
                }
                Ok(whole.into())
            }
        }
    }
}

/// Client WebSockets that app processes hold for cells (docs/environments.md,
/// "WebSockets"). A socket's handle names its holder: the node whose app
/// process has the client's connection. A cell's frames go to that node,
/// wherever the cell runs.
pub trait SocketSink: Send + Sync {
    /// What names this host's app process as a holder, if it can hold sockets.
    fn holder(&self, key_prefix: &str) -> Option<String>;
    /// Delivers a cell's frame to the socket's holder.
    fn send<'a>(
        &'a self,
        socket: &'a str,
        frame: crate::protocol::SocketFrame,
    ) -> BoxFuture<'a, Result<(), WireError>>;
    /// How many sockets this host's app process holds now.
    fn open(&self, key_prefix: &str, count: u64);
    /// A frame of `cell`'s could not be given to `socket`'s holder (its
    /// node is gone, or no app process there has the socket): the cell is
    /// told its client's connection closed, as it is when a client leaves.
    /// Until this the cell went on holding a socket nobody was behind.
    fn lost(&self, _cell: &str, _socket: &str) {}
}

/// What the node itself provides to every environment's code: the image
/// engine behind the Images binding (docs/environments.md, "Images"). A
/// request to one stays on the node.
pub trait NodeServices: Send + Sync {
    #[allow(clippy::type_complexity)]
    fn request<'a>(
        &'a self,
        service: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>>;
    /// An operation on one of the environment's object stores (`objects`):
    /// `store` is its settings as the host resolved them from the release's
    /// grants, credentials included; they go no further than the node. The
    /// path is `/<key>` (or `/` with `?list`), as `cell/object-store.ts`
    /// sends it.
    #[allow(clippy::type_complexity)]
    fn objects<'a>(
        &'a self,
        _store: &'a Value,
        _method: &'a str,
        _path: &'a str,
        _headers: Vec<(String, String)>,
        _body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>> {
        Box::pin(async {
            Err(WireError::new(
                ErrorCode::Capability,
                "this node keeps no object stores",
            ))
        })
    }
    /// A connection to one of the node's services (`ai`: a WebSocket run
    /// of the fleet's AI), which the host carries for the process as it
    /// carries a socket (`connect()` with `node`). None by default.
    fn connect<'a>(&'a self, service: &'a str) -> BoxFuture<'a, Result<Carried, WireError>> {
        Box::pin(async move {
            Err(WireError::new(
                ErrorCode::Capability,
                format!("this node provides no connection to {service}"),
            ))
        })
    }
    /// `request`, its response's body as it arrives (a large static asset).
    /// By default the whole body, as one part.
    #[allow(clippy::type_complexity)]
    fn request_stream<'a>(
        &'a self,
        service: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, BodyStream), WireError>> {
        Box::pin(async move {
            let (status, headers, body) =
                self.request(service, method, path, headers, body).await?;
            let (sender, whole) = tokio::sync::mpsc::channel(1);
            let _ = sender.try_send(Ok(body));
            Ok((status, headers, whole))
        })
    }
}

/// A connection the host carries for a process: TCP to a peer or to its
/// container, or a node service's socket.
pub trait CarriedStream: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin {}
impl<T: tokio::io::AsyncRead + tokio::io::AsyncWrite + Send + Unpin> CarriedStream for T {}
pub type Carried = Box<dyn CarriedStream>;

/// A response body read as it arrives, into a `BodyStream` (its reader
/// going away stops the reading).
pub fn incoming_parts(mut incoming: hyper::body::Incoming, what: String) -> BodyStream {
    use http_body_util::BodyExt;
    let (sender, parts) = tokio::sync::mpsc::channel(16);
    tokio::spawn(async move {
        loop {
            let part = match incoming.frame().await {
                None => break,
                Some(Ok(frame)) => match frame.into_data() {
                    Ok(data) => Ok(data),
                    // Trailers: nothing to pass on.
                    Err(_) => continue,
                },
                Some(Err(error)) => Err(format!("{what}: {error}")),
            };
            let failed = part.is_err();
            if sender.send(part).await.is_err() || failed {
                break;
            }
        }
    });
    parts
}

/// `parts`, ended with an error when `ended` finishes first (the
/// container behind it exited).
fn parts_until(
    mut parts: BodyStream,
    ended: impl std::future::Future<Output = String> + Send + 'static,
) -> BodyStream {
    let (sender, out) = tokio::sync::mpsc::channel(16);
    tokio::spawn(async move {
        tokio::pin!(ended);
        loop {
            tokio::select! {
                part = parts.recv() => {
                    let Some(part) = part else { break };
                    let failed = part.is_err();
                    if sender.send(part).await.is_err() || failed {
                        break;
                    }
                }
                message = &mut ended => {
                    let _ = sender.send(Err(message)).await;
                    break;
                }
            }
        }
    });
    out
}

/// A body streaming back to the process for request `id` (`fetch-chunk`
/// messages and a `fetch-end`), once its head was answered.
async fn send_body(ex: &Executor, id: u64, mut body: BodyStream) {
    let mut error = None;
    while let Some(part) = body.recv().await {
        match part {
            Ok(data) if data.is_empty() => {}
            Ok(data) => ex.send(HostMessage::FetchChunk {
                id,
                data: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &data),
            }),
            Err(why) => {
                error = Some(why);
                break;
            }
        }
    }
    ex.send(HostMessage::FetchEnd { id, error });
}

/// A container operation's answer still to come (a request to a port): its
/// value, and the response's body when it streams back.
type ContainerAnswer = BoxFuture<'static, Result<(Value, Option<BodyStream>), WireError>>;

/// The containers cells own (docs/environments.md, "Containers"): the
/// node's container engine, for a cell whose type declares one.
pub trait Containers: Send + Sync {
    /// `op` on the container of the cell at `scope`: `status`, `start`,
    /// `monitor`, `destroy`, `signal`, `inactivity`, `address` (where the
    /// node dials one of its ports), or `intercept` (an outbound intercept:
    /// `protocol`, `address`, and the `target` naming its `Fetcher`). `class` names the cell's type among
    /// the node's (for its instance ceiling).
    fn op<'a>(
        &'a self,
        scope: &'a str,
        class: &'a str,
        container: &'a crate::manifest::ContainerEntry,
        op: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, Result<Value, WireError>>;
}

/// Routes a call an executor makes to another cell, when more than one host
/// exists (the owner may be elsewhere).
pub trait Router: Send + Sync {
    fn call<'a>(
        &'a self,
        target: CellRef,
        method: String,
        args: Value,
        chain: Option<Chain>,
    ) -> BoxFuture<'a, Result<Invoked, WireError>>;
}

/// One release decision of the output gate.
#[derive(Serialize, Clone)]
pub struct Release {
    pub seq: u64,
    pub executor: u64,
    pub cell: String,
    pub kind: &'static str,
    /// The durable position the output waited for (0: no database).
    pub txid: u64,
    pub requested_us: f64,
    pub decided_us: f64,
    pub ids: Vec<i64>,
    /// The node session and ownership epoch the release was decided under
    /// (empty and 0 on a single host).
    pub node: String,
    pub epoch: u64,
    /// Invocations of this executor in flight when the decision was made.
    pub in_flight: usize,
}

/// An invocation's outcome as the caller receives it.
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Invoked {
    pub value: Value,
    pub release: u64,
    pub txid: u64,
    pub frames: Vec<Value>,
    #[serde(default)]
    pub node: String,
    #[serde(default)]
    pub epoch: u64,
    /// With an external storage owner, the response is not gated here: the
    /// owner gates it on the request's own ticket, which this carries.
    #[serde(skip)]
    pub ticket: Option<OutputTicket>,
}

#[derive(Default)]
struct GateState {
    last_fingerprint: Option<i64>,
    last_txid: u64,
    /// The activation's first fingerprint.
    baseline: Option<i64>,
    /// This activation, among every activation of the process.
    runtime: u64,
}

static NEXT_RUNTIME: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

enum Output {
    Frame {
        data: Value,
        gated: Result<(u64, u64, Stamp), WireError>,
    },
    Result {
        ok: bool,
        value: Value,
        error: Option<WireError>,
        gated: Result<(u64, u64, Stamp), WireError>,
        ticket: OutputTicket,
    },
}

/// One executor process and its host channel. Spike 9: several cells'
/// executors may share one process (`Config::cells_per_executor`); each is
/// an `Executor` bound to a slot of it, with its own cell view slot, gate,
/// fence and outputs. Every message about a cell carries its slot.
pub struct Proc {
    pub id: u64,
    /// The sandbox's PID 1 (0 for an unsandboxed app process); a forked
    /// executor's own process.
    pub pid: i32,
    pub sandboxed: bool,
    /// Spike 9: forked from the template. The host holds a pidfd for it
    /// (it is the template's child, not the host's), and its slot.
    pidfd: Option<OwnedFd>,
    slot_dir: Option<PathBuf>,
    /// Where view slot `k`'s cell directory appears inside the sandbox.
    data_root: String,
    child: Mutex<Option<Child>>,
    view: Mutex<Option<View>>,
    tx: mpsc::UnboundedSender<String>,
    /// `ready`, the process's own lifecycle message.
    lifecycle: tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>,
    /// How many cells it may hold at once.
    pub capacity: usize,
    /// Its cells' executors, by slot (the executor's eid).
    routes: Mutex<HashMap<u64, std::sync::Weak<Executor>>>,
    /// View slots free for a cell.
    free: Mutex<Vec<usize>>,
    /// Cells it has held, all told (a process that held one is not
    /// returned to the pool when it holds one cell at a time).
    bound: AtomicUsize,
    dead: AtomicBool,
    pub warm_ms: Mutex<f64>,
    pub ready: Mutex<Value>,
    /// Spike 10: the cell class (of the host's one deployment) whose cells
    /// it holds, once it holds one.
    pub class: Mutex<Option<String>>,
    /// Spike 10: a process of its own for a quarantined cell.
    pub solo: bool,
    /// Spike 10: where its watchdog names a cell whose delivery held the
    /// thread too long (host side).
    stall_file: Option<PathBuf>,
    /// Spike 10: what the host measures of it.
    pub meter: Mutex<ProcMeter>,
    /// Spike 13: set when the host itself kills the process, so its exit
    /// can be told from one nobody asked for (a crash, the kernel's OOM
    /// killer) in `process-exited`.
    killed_by_host: AtomicBool,
}

impl Proc {
    /// A message to the process (its slot, if any, already set).
    fn send(&self, message: HostEnvelope) {
        let _ = self.tx.send(message.to_line());
    }

    /// A message about the whole process (no slot).
    fn send_all(&self, message: HostMessage) {
        self.send(HostEnvelope {
            slot: None,
            message,
        });
    }

    /// A message about the cell in `slot`.
    fn send_slot(&self, slot: u64, message: HostMessage) {
        self.send(HostEnvelope {
            slot: Some(slot),
            message,
        });
    }

    async fn lifecycle(&self, expected: &str, within: Duration) -> Result<Value> {
        let mut rx = self.lifecycle.lock().await;
        let message = tokio::time::timeout(within, rx.recv())
            .await
            .with_context(|| format!("process {}: no `{expected}` within {within:?}", self.id))?
            .with_context(|| format!("process {}: exited before `{expected}`", self.id))?;
        if message["t"] != expected {
            bail!("process {}: expected `{expected}`, got {message}", self.id);
        }
        Ok(message)
    }

    pub fn is_live(&self) -> bool {
        !self.dead.load(Ordering::SeqCst)
    }

    pub fn is_forked(&self) -> bool {
        self.pidfd.is_some()
    }

    /// Room for another cell: a free slot, and (spike 10) resident memory
    /// and CPU under the policy's sizes.
    pub fn has_room(&self, policy: &Policy) -> bool {
        if !self.is_live()
            || self.solo
            || self.free.lock().unwrap().is_empty()
            || (self.capacity == 1 && self.bound.load(Ordering::SeqCst) > 0)
        {
            return false;
        }
        let meter = self.meter.lock().unwrap();
        meter.rss_mib < policy.proc_max_rss_mib as f64 && meter.cpu_cores < policy.proc_max_cpu
    }

    /// Takes one of the process's free view slots for a cell.
    fn reserve_slot(&self) -> Result<usize> {
        self.free
            .lock()
            .unwrap()
            .pop()
            .context("the executor process is full")
    }

    pub fn cells(&self) -> usize {
        self.routes
            .lock()
            .unwrap()
            .values()
            .filter(|r| r.upgrade().is_some_and(|ex| ex.is_live()))
            .count()
    }

    /// The Bun process inside the sandbox (or the app process itself).
    pub fn bun_pid(&self) -> Option<i32> {
        if self.pidfd.is_some() {
            Some(self.pid)
        } else if self.sandboxed {
            sandbox::bun_pid(self.pid)
        } else {
            Some(self.pid)
        }
    }

    fn route(&self, message: &Value) -> Option<Arc<Executor>> {
        let routes = self.routes.lock().unwrap();
        match message["slot"].as_u64() {
            Some(slot) => routes.get(&slot).and_then(std::sync::Weak::upgrade),
            // A process of one cell (and the app process) may leave it out.
            None if self.capacity == 1 => routes.values().find_map(std::sync::Weak::upgrade),
            None => None,
        }
    }
}

pub struct Executor {
    /// Also its slot in its process.
    pub eid: u64,
    /// Its process's PID (see `Proc::pid`).
    pub pid: i32,
    pub sandboxed: bool,
    pub proc: Arc<Proc>,
    /// Its slot in the process's cell view.
    view_slot: Mutex<Option<usize>>,
    lifecycle: tokio::sync::Mutex<mpsc::UnboundedReceiver<Value>>,
    life_tx: mpsc::UnboundedSender<Value>,
    out_tx: mpsc::UnboundedSender<Value>,
    invokes: Mutex<HashMap<u64, mpsc::UnboundedSender<Output>>>,
    fence: RwLock<Option<f64>>,
    dead: AtomicBool,
    gate: Mutex<GateState>,
    cell: Mutex<Option<Arc<Cell>>>,
    pub warm_ms: Mutex<f64>,
    pub ready: Mutex<Value>,
    pub fetches_in_gate: AtomicUsize,
    /// Invocations sent to the executor and not yet answered, and the most
    /// at once.
    pub in_flight: AtomicUsize,
    pub max_in_flight: AtomicUsize,
    /// Spike 8: the executor's open TCP connections (`connect()`), by id.
    /// Dropping one closes it; fencing drops them all.
    sockets: Mutex<HashMap<u64, SocketSlot>>,
    /// Request bodies of `upload` fetches, by fetch id, as the process sends them.
    uploads: Mutex<HashMap<u64, mpsc::UnboundedSender<Result<bytes::Bytes, String>>>>,
    /// The cell's WebSocket frames, gated and delivered in the order sent.
    ws_out: Mutex<Option<mpsc::UnboundedSender<Value>>>,
    /// The cell's container operations, in the order it made them.
    container_ops: Mutex<Option<mpsc::UnboundedSender<Value>>>,
    /// Where the operator routed this cell's requests (`host:port`): the
    /// cell may connect there for them, whatever its namespace names.
    rewrites: Mutex<std::collections::HashSet<String>>,
}

/// One of an executor's TCP connections: its writer queue (each chunk is
/// gated, in order) and the task that reads what the peer sends.
struct SocketSlot {
    writes: mpsc::UnboundedSender<(Value, Vec<u8>, Value)>,
    reader: tokio::task::JoinHandle<()>,
    /// It carries a WebSocket: open, it keeps its cell's environment awake.
    websocket: bool,
}

/// The authorities this node's deployments trust beyond the public roots
/// (`INKIBRA_CELL_CA_FILE`, PEM: a private authority their code may
/// reach). TLS is made in the deployment's own processes, so each is
/// given the file and told of it (`NODE_EXTRA_CA_CERTS`): where it is seen
/// inside a sandbox, and the environment that names it.
/// What of the node's settings its deployments' cell processes are told
/// (`INKIBRA_CELL_FETCH=whole`: the node sends a cell's requests itself,
/// each whole, as it did; a cell's `fetch` is otherwise Bun's own, through
/// its process's proxy, and streams).
pub fn told() -> Vec<(String, String)> {
    // (And where the operator routes URLs, `INKIBRA_CELL_OUTBOUND_REWRITE`:
    // a `fetch` is told its route when the node admits it; a WebSocket is
    // the cell's own connection, so the cell finds its route itself.)
    [
        ("INKIBRA_CELL_FETCH", "CELL_FETCH"),
        ("INKIBRA_CELL_OUTBOUND_REWRITE", "CELL_OUTBOUND_REWRITE"),
    ]
    .into_iter()
    .filter_map(|(node, cell)| {
        std::env::var(node)
            .ok()
            .map(|value| (cell.to_string(), value))
    })
    .collect()
}

pub fn authorities() -> Option<(PathBuf, String, (String, String))> {
    let file = PathBuf::from(std::env::var_os("INKIBRA_CELL_CA_FILE")?);
    let inside = "/etc/cell/authorities.pem".to_string();
    Some((
        file,
        inside.clone(),
        ("NODE_EXTRA_CA_CERTS".to_string(), inside),
    ))
}

impl Drop for SocketSlot {
    fn drop(&mut self) {
        self.reader.abort();
    }
}

/// A request id the process sent (the protocol makes it a `u64`).
fn wire_id(id: &Value) -> u64 {
    id.as_u64().unwrap_or(0)
}

/// Invocation and socket ids are unique per host: several executors may
/// share a process.
static NEXT_INVOKE: AtomicU64 = AtomicU64::new(1);
static NEXT_SOCKET: AtomicU64 = AtomicU64::new(1);

impl Executor {
    pub fn is_live(&self) -> bool {
        self.fence.read().unwrap().is_none()
            && !self.dead.load(Ordering::SeqCst)
            && self.proc.is_live()
    }

    /// A message to this executor's cell: it carries the slot.
    fn send(&self, message: HostMessage) {
        self.proc.send_slot(self.eid, message);
    }

    async fn lifecycle(&self, expected: &str, within: Duration) -> Result<Value> {
        let mut rx = self.lifecycle.lock().await;
        let message = tokio::time::timeout(within, rx.recv())
            .await
            .with_context(|| format!("executor {}: no `{expected}` within {within:?}", self.eid))?
            .with_context(|| format!("executor {}: exited before `{expected}`", self.eid))?;
        if message["t"] != expected {
            bail!(
                "executor {}: expected `{expected}`, got {message}",
                self.eid
            );
        }
        Ok(message)
    }

    fn cell_id(&self) -> String {
        self.cell
            .lock()
            .unwrap()
            .as_ref()
            .map(|c| c.id.clone())
            .unwrap_or_default()
    }

    /// The Bun process inside the sandbox (or the app process itself).
    pub fn bun_pid(&self) -> Option<i32> {
        self.proc.bun_pid()
    }

    pub fn is_forked(&self) -> bool {
        self.proc.pidfd.is_some()
    }

    /// The cell view's mount state for this executor's slot, as the host sees it.
    pub fn view_mounted(&self) -> bool {
        let slot = *self.view_slot.lock().unwrap();
        slot.is_some_and(|k| {
            self.proc
                .view
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|v| v.is_mounted(k))
        })
    }

    /// Where its cell's directory appears inside the sandbox while mounted.
    fn data_path(&self) -> String {
        let slot = self.view_slot.lock().unwrap().unwrap_or(0);
        if self.proc.capacity == 1 {
            self.proc.data_root.clone()
        } else {
            format!("{}{slot}", self.proc.data_root)
        }
    }
}

pub struct Cell {
    pub id: String,
    pub cell: String,
    pub key: String,
    pub dir: PathBuf,
    pub db: PathBuf,
    pub replicator: Replicator,
    active: tokio::sync::Mutex<Option<Arc<Executor>>>,
    /// Invocations hold it shared when the cell interleaves, exclusively when
    /// it runs one handler at a time; a handoff's quiesce holds it
    /// exclusively, so it waits for every invocation in flight.
    turn: tokio::sync::RwLock<()>,
    /// The host no longer holds this cell: nothing activates or releases.
    closed: AtomicBool,
    /// The owner's scope for the cell and the ownership epoch this
    /// activation runs under (spike 7: the alarm's writer identity).
    owner: Mutex<Option<(String, u64)>>,
    /// The cell's storage for its next activation, when its type declares one.
    storage: Mutex<Option<crate::protocol::AssignStorage>>,
    /// What the process answered about the cell's storage (a catch-up's outcome).
    storage_outcome: Mutex<Option<Value>>,
    /// The seed file's name in the cell's directory, for its next activation.
    seed: Mutex<Option<String>>,
    /// The cell is being paged in: its page size. Its process reads the
    /// file through the pager, and is one of the class's filling processes.
    paged: Mutex<Option<u32>>,
}

/// The node's page socket for a cell that is being paged in, in the cell's
/// directory.
pub const PAGE_SOCKET: &str = "pages.sock";

/// How many processes of a class hold its cells that are being paged in.
const FILLING_PROCESSES: usize = 2;

impl Cell {
    pub async fn active(&self) -> Option<Arc<Executor>> {
        self.active.lock().await.clone()
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// The cell's storage for its next activation.
    pub fn set_storage(&self, storage: Option<crate::protocol::AssignStorage>) {
        *self.storage.lock().unwrap() = storage;
    }

    /// The cell's next activation fills its (never-stored) database from
    /// this file in its directory, before anything else runs.
    pub fn set_seed(&self, file: &str) {
        *self.seed.lock().unwrap() = Some(file.to_string());
    }

    /// The cell's next activation reads a file that is being paged in
    /// (docs/paging.md), with pages of this size.
    pub fn set_paged(&self, page_size: Option<u32>) {
        *self.paged.lock().unwrap() = page_size;
    }

    fn paged(&self) -> Option<u32> {
        *self.paged.lock().unwrap()
    }

    /// What the process answered about the cell's storage.
    pub fn storage_outcome(&self) -> Option<Value> {
        self.storage_outcome.lock().unwrap().clone()
    }

    /// The activation only moves the cell to the head: it gets a process of
    /// its own, and as long as a catch-up may take.
    fn catching_up(&self) -> bool {
        self.storage
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|s| s.mode == crate::protocol::StorageMode::CatchUp)
    }

    /// Waits for the handlers running now, if any, to finish; the caller
    /// holds the cell's turn while the guard lives.
    pub async fn quiesce(&self) -> tokio::sync::RwLockWriteGuard<'_, ()> {
        self.turn.write().await
    }

    /// Names the owner's scope and epoch the next activation runs under.
    pub fn set_owner(&self, scope: &str, epoch: u64) {
        *self.owner.lock().unwrap() = Some((scope.to_string(), epoch));
    }
}

/// A cell's turn as an invocation holds it.
enum Turn<'a> {
    Shared(#[allow(dead_code)] tokio::sync::RwLockReadGuard<'a, ()>),
    Exclusive(#[allow(dead_code)] tokio::sync::RwLockWriteGuard<'a, ()>),
}

#[derive(Default)]
struct State {
    /// Warm processes that hold no class's cells yet.
    pool: VecDeque<Arc<Proc>>,
    spawning: usize,
    cells: HashMap<String, Arc<Cell>>,
    /// Spike 10: processes that hold (or held) cells of a class.
    assigned: Vec<Arc<Proc>>,
    /// Spike 10: cells that run alone until then, by id.
    quarantined: HashMap<String, Instant>,
    /// Spike 10: cells the memory rule dropped and is weighing; they are
    /// not activated again until it decides.
    probing: std::collections::HashSet<String>,
}

/// Bun's inspector, listening where the node can reach it (`Config::inspect`).
fn inspector() -> (String, String) {
    (
        "BUN_INSPECT".into(),
        "ws+unix:///run/cell/inspect.sock".into(),
    )
}

pub struct Host {
    pub cfg: Config,
    state: Mutex<State>,
    seq: AtomicU64,
    next_eid: AtomicU64,
    pub cycle_detection: AtomicBool,
    pub releases: Mutex<Vec<Release>>,
    pub activations: Mutex<Vec<Value>>,
    pub warm_starts: Mutex<Vec<Value>>,
    authority: OnceLock<Arc<dyn Authority>>,
    router: OnceLock<Arc<dyn Router>>,
    /// Other deployments on this node's own fleet, when it has one.
    local_services: OnceLock<Arc<dyn LocalServices>>,
    node_services: OnceLock<Arc<dyn NodeServices>>,
    containers: OnceLock<Arc<dyn Containers>>,
    /// Where cells' WebSocket frames go.
    socket_sink: OnceLock<Arc<dyn SocketSink>>,
    /// The environment's part of every key (`<deployment>$<environment id>$`,
    /// docs/environments.md). Application code names its cells without it:
    /// the host adds it to every call that leaves a process and takes it off
    /// the key a cell is told it has, so nothing of the application can
    /// name another environment's cell.
    key_prefix: OnceLock<String>,
    release_file: Mutex<Option<std::fs::File>>,
    /// The deployment's bindings (configuration and secrets), handed to each
    /// cell at activation as its `env` (spike 7).
    bindings: OnceLock<Value>,
    /// The bundle executors import (`resources.js` unless set).
    bundle: OnceLock<String>,
    /// Spike 13: executor starts that failed in a row (0 after a success),
    /// for the node's `/healthz`.
    spawn_failures: std::sync::atomic::AtomicU32,
    /// Spike 9: the template executors are forked from, once it is ready.
    template: tokio::sync::Mutex<Option<Arc<Template>>>,
    template_starting: AtomicBool,
    /// When each template started, became ready or failed.
    pub template_events: Mutex<Vec<Value>>,
    /// Spike 10: every decision of the sharing policy, in order (also
    /// appended to `<run>/policy.jsonl`).
    pub policy_events: Mutex<Vec<Value>>,
    policy_started: AtomicBool,
    /// Spike 10: the bytecode executor, built once.
    compiled: tokio::sync::Mutex<Option<PathBuf>>,
    /// Spike 11: the release manifest this host enforces (none: spikes 2-10).
    manifest: OnceLock<Arc<Manifest>>,
    /// Spike 11: the node's secrets (database and object-store credentials).
    secrets: std::sync::RwLock<Secrets>,
    /// Spike 11: where each deployment a service names can be reached
    /// (its nodes' internal addresses), and the key callers sign with.
    services: OnceLock<ServiceDirectory>,
    /// Spike 11: each cell's identity on the host's database socket.
    pub db_grants: Mutex<HashMap<String, (std::sync::Weak<Executor>, String)>>,
    /// Spike 11: the node's pool of server connections per database.
    db_pools: Mutex<HashMap<String, Arc<crate::dbproxy::Pool>>>,
    /// Spike 11: each executor's open database sessions (fencing ends them).
    db_sessions: Mutex<HashMap<u64, Vec<Arc<tokio::sync::Notify>>>>,
    /// Spike 11: a database session's requests for its cell's write position.
    ticket_waiters: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Value>>>,
    /// Spike 11: the environment's live values (flags, settings, namespace
    /// limit overrides) as the node last read them, and every process to
    /// push them to.
    live: Mutex<Option<Value>>,
    processes: Mutex<Vec<std::sync::Weak<Proc>>>,
    /// The app processes this host started, with each one's database
    /// socket and grants: their env is sent again when the secrets change.
    apps: Mutex<Vec<AppBindings>>,
}

struct AppBindings {
    executor: std::sync::Weak<Executor>,
    database_socket: Option<String>,
    databases: std::collections::BTreeMap<String, crate::protocol::DatabaseGrant>,
}

/// Spike 11: the service directory (`INKIBRA_CELL_SERVICES`): deployment name
/// to its nodes' internal addresses, and the environment's signing key.
#[derive(Clone, Default)]
pub struct ServiceDirectory {
    pub deployments: HashMap<String, Vec<String>>,
    pub key: String,
}

fn ids_in(value: &Value) -> Vec<i64> {
    match value {
        Value::Object(map) => map.get("id").and_then(Value::as_i64).into_iter().collect(),
        _ => Vec::new(),
    }
}

impl Host {
    pub fn new(cfg: Config) -> Arc<Self> {
        let release_file = cfg.release_log.as_ref().map(|path| {
            std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(path)
                .expect("open the release log")
        });
        Arc::new(Self {
            cfg,
            authority: OnceLock::new(),
            router: OnceLock::new(),
            local_services: OnceLock::new(),
            node_services: OnceLock::new(),
            containers: OnceLock::new(),
            socket_sink: OnceLock::new(),
            key_prefix: OnceLock::new(),
            release_file: Mutex::new(release_file),
            bindings: OnceLock::new(),
            bundle: OnceLock::new(),
            spawn_failures: std::sync::atomic::AtomicU32::new(0),
            template: tokio::sync::Mutex::new(None),
            template_starting: AtomicBool::new(false),
            template_events: Mutex::new(Vec::new()),
            policy_events: Mutex::new(Vec::new()),
            policy_started: AtomicBool::new(false),
            compiled: tokio::sync::Mutex::new(None),
            manifest: OnceLock::new(),
            secrets: std::sync::RwLock::new(Secrets::default()),
            services: OnceLock::new(),
            db_grants: Mutex::new(HashMap::new()),
            db_pools: Mutex::new(HashMap::new()),
            db_sessions: Mutex::new(HashMap::new()),
            ticket_waiters: Mutex::new(HashMap::new()),
            live: Mutex::new(None),
            processes: Mutex::new(Vec::new()),
            apps: Mutex::new(Vec::new()),
            state: Mutex::new(State::default()),
            seq: AtomicU64::new(0),
            next_eid: AtomicU64::new(1),
            cycle_detection: AtomicBool::new(true),
            releases: Mutex::new(Vec::new()),
            activations: Mutex::new(Vec::new()),
            warm_starts: Mutex::new(Vec::new()),
        })
    }

    /// Installs the authority every release is checked against.
    pub fn set_authority(&self, authority: Arc<dyn Authority>) {
        let _ = self.authority.set(authority);
    }

    /// Installs the router for calls executors make to other cells.
    /// The environment's part of every key this host's cells have.
    pub fn set_key_prefix(&self, prefix: &str) {
        let _ = self.key_prefix.set(prefix.to_string());
    }

    pub fn key_prefix(&self) -> &str {
        self.key_prefix.get().map_or("", String::as_str)
    }

    pub fn set_socket_sink(&self, sink: Arc<dyn SocketSink>) {
        let _ = self.socket_sink.set(sink);
    }

    /// A frame for a WebSocket this host's app process holds.
    pub fn deliver_socket(&self, socket: &str, frame: crate::protocol::SocketFrame) -> bool {
        let apps = self.apps.lock().unwrap();
        let mut delivered = false;
        for app in apps.iter() {
            if let Some(ex) = app.executor.upgrade().filter(|ex| ex.is_live()) {
                ex.proc.send_all(HostMessage::WsOut {
                    socket: socket.to_string(),
                    frame: frame.clone(),
                });
                delivered = true;
            }
        }
        delivered
    }

    pub fn set_containers(&self, containers: Arc<dyn Containers>) {
        let _ = self.containers.set(containers);
    }

    pub fn set_node_services(&self, services: Arc<dyn NodeServices>) {
        let _ = self.node_services.set(services);
    }

    pub fn set_local_services(&self, services: Arc<dyn LocalServices>) {
        let _ = self.local_services.set(services);
    }

    pub fn set_router(&self, router: Arc<dyn Router>) {
        let _ = self.router.set(router);
    }

    /// The bindings every cell gets as its `env` (before the pool starts).
    pub fn set_bindings(&self, bindings: Value) {
        let _ = self.bindings.set(bindings);
    }

    /// Spike 11: the release manifest to enforce (before the pool starts).
    pub fn set_manifest(&self, manifest: Manifest) {
        let _ = self.manifest.set(Arc::new(manifest));
    }

    pub fn manifest(&self) -> Option<&Arc<Manifest>> {
        self.manifest.get()
    }

    /// Spike 11: the node's secrets.
    /// Replaces the host's secrets (a rotation swaps the set in place):
    /// what is resolved from now uses the new values. Database pools are
    /// built again when next asked for; connections in use finish on the
    /// ones they have.
    pub fn set_secrets(&self, secrets: Secrets) {
        *self.secrets.write().unwrap() = secrets;
        self.db_pools.lock().unwrap().clear();
        // The app processes get the new values at once; a cell gets them
        // when it next starts.
        let mut apps = self.apps.lock().unwrap();
        apps.retain(|app| app.executor.upgrade().is_some_and(|ex| ex.is_live()));
        for app in apps.iter() {
            if let Some(ex) = app.executor.upgrade() {
                ex.proc.send_all(self.app_env(app));
            }
        }
    }

    pub fn secrets(&self) -> Secrets {
        self.secrets.read().unwrap().clone()
    }

    /// Spike 11: the service directory.
    pub fn set_services(&self, services: ServiceDirectory) {
        let _ = self.services.set(services);
    }

    pub fn services(&self) -> ServiceDirectory {
        self.services.get().cloned().unwrap_or_default()
    }

    /// Spike 11: who `ex` is when it calls out (the app process, or a cell
    /// of a namespace).
    pub fn caller_of(&self, ex: &Executor) -> Caller {
        if !ex.sandboxed {
            return Caller::App;
        }
        let class = ex.cell.lock().unwrap().as_ref().map(|c| c.cell.clone());
        match class {
            None => Caller::App,
            Some(class) => {
                let namespace = self
                    .manifest
                    .get()
                    .and_then(|m| m.namespace_of(&class).map(str::to_string));
                Caller::Cell { class, namespace }
            }
        }
    }

    // ---- databases (spike 11) ---------------------------------------------------

    /// The node's pool for database `name` (its URL resolved from the secrets).
    pub fn db_pool(&self, name: &str) -> Result<Arc<crate::dbproxy::Pool>, WireError> {
        self.check_effects(&format!("database {name}"), None)?;
        if let Some(pool) = self.db_pools.lock().unwrap().get(name) {
            return Ok(pool.clone());
        }
        let manifest = self.manifest.get().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "databases need a release manifest")
        })?;
        let entry = manifest.databases.get(name).ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                format!("no database {name} is declared"),
            )
        })?;
        let url = self.secrets().resolve(&entry.url)?;
        let pool = Arc::new(
            crate::dbproxy::Pool::new(name, entry, &url)
                .map_err(|e| WireError::new(ErrorCode::Capability, format!("{e:#}")))?,
        );
        let kept = self
            .db_pools
            .lock()
            .unwrap()
            .entry(name.to_string())
            .or_insert_with(|| pool.clone())
            .clone();
        // The pool made here is the one kept: its idle connections close on
        // a timer, not only when it is next used, until the pool is gone.
        if Arc::ptr_eq(&kept, &pool) {
            if let Ok(runtime) = tokio::runtime::Handle::try_current() {
                let weak = Arc::downgrade(&pool);
                runtime.spawn(async move {
                    let mut every = tokio::time::interval(crate::dbproxy::SWEEP_EVERY);
                    loop {
                        every.tick().await;
                        let Some(pool) = weak.upgrade() else { break };
                        pool.sweep();
                    }
                });
            }
        }
        Ok(kept)
    }

    pub fn db_stats(&self) -> Value {
        Value::Array(
            self.db_pools
                .lock()
                .unwrap()
                .values()
                .map(|p| p.stats())
                .collect(),
        )
    }

    /// A database session opened for `ex`: fencing `ex` notifies it.
    pub fn db_session_opened(&self, ex: &Executor) -> Arc<tokio::sync::Notify> {
        let notify = Arc::new(tokio::sync::Notify::new());
        self.db_sessions
            .lock()
            .unwrap()
            .entry(ex.eid)
            .or_default()
            .push(notify.clone());
        notify
    }

    pub fn db_session_closed(&self, ex: &Executor) {
        let mut sessions = self.db_sessions.lock().unwrap();
        if let Some(list) = sessions.get_mut(&ex.eid) {
            list.retain(|n| Arc::strong_count(n) > 1);
            if list.is_empty() {
                sessions.remove(&ex.eid);
            }
        }
    }

    /// The executor's write position for its cell now (the shim answers it
    /// with the chain of a call in flight, if any).
    pub async fn request_ticket(&self, ex: &Executor) -> Result<Value, WireError> {
        let id = NEXT_INVOKE.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = tokio::sync::oneshot::channel();
        self.ticket_waiters.lock().unwrap().insert(id, tx);
        ex.send(HostMessage::Ticket { id });
        let answer = tokio::time::timeout(Duration::from_secs(5), rx).await;
        self.ticket_waiters.lock().unwrap().remove(&id);
        match answer {
            Ok(Ok(ticket)) => Ok(ticket),
            _ => Err(WireError::new(
                ErrorCode::Fenced,
                "the executor did not name its write position",
            )),
        }
    }

    /// The output gate, for a session's outputs (`gate`).
    pub async fn gate_output(
        &self,
        ex: &Executor,
        channel: &'static str,
        ticket: &Value,
    ) -> Result<u64, WireError> {
        self.gate(ex, channel, ticket).await
    }

    /// The release decision, for a session's outputs (`decide`).
    pub fn decide_output(
        &self,
        ex: &Executor,
        kind: &'static str,
        txid: u64,
        requested_us: f64,
    ) -> Result<(), WireError> {
        self.decide(ex, kind, txid, Vec::new(), requested_us)
            .map(|_| ())
    }

    // ---- live values (spike 11) -----------------------------------------------

    /// The environment's live values changed (`bunx cell flags|settings|namespace
    /// set`): namespace limit overrides apply at once; flags and settings go
    /// to every process, where a cell reads them on its next call.
    pub fn set_live(&self, live: Value) {
        let message = Host::live_message(&live);
        *self.live.lock().unwrap() = Some(live);
        let mut processes = self.processes.lock().unwrap();
        processes.retain(|p| p.upgrade().is_some_and(|p| p.is_live()));
        for process in processes.iter().filter_map(std::sync::Weak::upgrade) {
            process.send_all(message.clone());
        }
    }

    fn live_message(live: &Value) -> HostMessage {
        let values = json!({ "version": live["version"], "flags": live["flags"], "settings": live["settings"] });
        let live = serde_json::from_value(values).unwrap_or_else(|error| {
            eprintln!("  live values do not fit the protocol ({error}); sending none");
            crate::protocol::LiveValues::default()
        });
        HostMessage::Live { live }
    }

    /// Spike 12: the environment's effects switch (live `environment.effects`,
    /// set by `bunx cell env set` and by an import, which starts with it off).
    /// Off, every outbound effect a cell could have is refused (a fetch, a
    /// socket, a service call, a database), except to the hosts in
    /// `environment.effectsAllow` (a stub model a replay may use).
    pub fn check_effects(&self, what: &str, address: Option<&str>) -> Result<(), WireError> {
        let live = self.live.lock().unwrap();
        let Some(environment) = live.as_ref().map(|l| l["environment"].clone()) else {
            return Ok(());
        };
        if environment["effects"].as_str() != Some("off") {
            return Ok(());
        }
        if let Some(address) = address {
            let (host, port) = crate::manifest::split_address(address);
            let allowed = environment["effectsAllow"].as_array().is_some_and(|hosts| {
                hosts
                    .iter()
                    .filter_map(Value::as_str)
                    .any(|p| crate::manifest::host_matches(p, &host, port))
            });
            if allowed {
                return Ok(());
            }
        }
        Err(WireError::new(
            ErrorCode::Capability,
            format!("{what}: effects are off in this environment"),
        ))
    }

    /// May the app process send to `address`: the release's `outbound`
    /// for its handlers, and the environment's effects switch. `Ok(named)`
    /// as `Manifest::check_outbound` gives it. A host run without a
    /// manifest (a harness) holds its app to nothing.
    /// A connection to one of the node's services (`NodeServices::connect`).
    pub async fn connect_node(&self, service: &str) -> Result<Carried, WireError> {
        let node = self.node_services.get().ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                format!("connect: this process reaches no service of the node ({service})"),
            )
        })?;
        node.connect(service).await
    }

    pub fn check_app_outbound(&self, address: &str) -> Result<bool, WireError> {
        let named = match self.manifest.get() {
            Some(manifest) => manifest.check_app_outbound(address)?,
            None => true,
        };
        self.check_effects("fetch", Some(address))?;
        Ok(named)
    }

    /// Spike 12: whether the environment is paused (live `environment.paused`):
    /// its cells' alarms are held until it resumes.
    pub fn paused(&self) -> bool {
        self.live
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|l| l["environment"]["paused"] == json!(true))
    }

    pub fn live_version(&self) -> u64 {
        self.live
            .lock()
            .unwrap()
            .as_ref()
            .and_then(|l| l["version"].as_u64())
            .unwrap_or(0)
    }

    /// A namespace's limits: the manifest's, with the live overrides over them.
    pub fn limits_for(&self, class: &str) -> crate::manifest::Limits {
        let Some(manifest) = self.manifest.get() else {
            return crate::manifest::Limits::default();
        };
        let mut limits = manifest.limits(class);
        let Some(namespace) = manifest.namespace_of(class) else {
            return limits;
        };
        let overrides = self
            .live
            .lock()
            .unwrap()
            .as_ref()
            .map(|l| l["namespaces"][namespace]["limits"].clone());
        if let Some(o) = overrides {
            if let Some(v) = o["inFlight"].as_u64() {
                limits.in_flight = Some(v as usize);
            }
            if let Some(v) = o["cpu"].as_f64() {
                limits.cpu = Some(v);
            }
            if let Some(v) = o["cpuThrottle"].as_f64() {
                limits.cpu_throttle = Some(v);
            }
            if let Some(v) = o["cpuEvictS"].as_u64() {
                limits.cpu_evict_s = Some(v);
            }
            if let Some(v) = o["cellsPerProcess"].as_u64() {
                limits.cells_per_process = Some(v as usize);
            }
            if let Some(v) = o["memoryMiB"].as_u64() {
                limits.memory_mi_b = Some(v);
            }
            if let Some(v) = o["storageMiB"].as_u64() {
                limits.storage_mi_b = Some(v);
            }
        }
        limits
    }

    /// Spike 12: the sharing policy for a process holding cells of `class`:
    /// the node's, with the namespace's memory budget (`memoryMiB`) as its
    /// hard size, and three quarters of it as its room and soft heap size.
    pub fn policy_for(&self, class: Option<&str>) -> Policy {
        let mut policy = self.cfg.policy.clone();
        if let Some(budget) = class.and_then(|class| self.limits_for(class).memory_mi_b) {
            policy.proc_rss_hard_mib = policy.proc_rss_hard_mib.min(budget);
            policy.proc_max_rss_mib = policy.proc_max_rss_mib.min(budget * 3 / 4);
            policy.proc_heap_soft_mib = policy.proc_heap_soft_mib.min(budget * 3 / 4);
        }
        policy
    }

    /// Spike 12: whether `proc` (holding cells of `class`) can take another:
    /// room under its namespace's policy, and fewer cells than its
    /// `cellsPerProcess` (at most the node's slots per process).
    fn room_for(&self, proc: &Proc, class: &str) -> bool {
        let limits = self.limits_for(class);
        proc.has_room(&self.policy_for(Some(class)))
            && limits
                .cells_per_process
                .is_none_or(|cap| proc.cells() < cap)
    }

    /// Spike 11: the class of the cell `ex` runs (none for an app process).
    pub fn class_of(ex: &Executor) -> Option<String> {
        ex.cell.lock().unwrap().as_ref().map(|c| c.cell.clone())
    }

    /// The bundle file (in the bundle directory) executors import (before the pool starts).
    pub fn set_bundle(&self, file: &str) {
        let _ = self.bundle.set(file.to_string());
    }

    // ---- processes ---------------------------------------------------------

    /// Starts a warm executor (bundle imported): forked from the template
    /// when the host runs one and it is ready, otherwise in its own sandbox.
    pub async fn spawn_executor(self: &Arc<Self>) -> Result<Arc<Proc>> {
        let spawned = self.spawn_executor_once().await;
        match &spawned {
            Ok(_) => self.spawn_failures.store(0, Ordering::SeqCst),
            Err(_) => {
                self.spawn_failures.fetch_add(1, Ordering::SeqCst);
            }
        }
        spawned
    }

    /// Spike 13: executor starts that have failed in a row (`/healthz`).
    pub fn spawn_failures(&self) -> u32 {
        self.spawn_failures.load(Ordering::SeqCst)
    }

    /// Spike 13: live processes, holding cells and warm (`/healthz`).
    pub fn live_processes(&self) -> usize {
        let state = self.state.lock().unwrap();
        state
            .assigned
            .iter()
            .chain(state.pool.iter())
            .filter(|p| p.is_live())
            .count()
    }

    async fn spawn_executor_once(self: &Arc<Self>) -> Result<Arc<Proc>> {
        self.ensure_policy();
        if self.cfg.template {
            match self.ready_template().await {
                Some(template) => {
                    match self.spawn_forked(&template).await {
                        Ok(ex) => return Ok(ex),
                        Err(error) => {
                            eprintln!("  template: fork failed, starting an executor of its own: {error:#}");
                            if !template.is_live() {
                                *self.template.lock().await = None;
                            }
                        }
                    }
                }
                None => self.start_template(),
            }
        }
        self.spawn_own(self.cfg.cells_per_executor, false).await
    }

    fn bundle_in_sandbox(&self) -> String {
        format!(
            "/bundle/{}",
            self.bundle.get().map_or("resources.js", String::as_str)
        )
    }

    /// The template, if it is running and ready.
    async fn ready_template(&self) -> Option<Arc<Template>> {
        let template = self.template.lock().await;
        template.as_ref().filter(|t| t.is_live()).cloned()
    }

    /// Starts the template in the background, once at a time.
    pub fn start_template(self: &Arc<Self>) {
        if self.template_starting.swap(true, Ordering::SeqCst) {
            return;
        }
        let host = self.clone();
        tokio::spawn(async move {
            let started = now_us();
            let result = host.launch_template().await;
            match result {
                Ok(template) => {
                    host.template_events.lock().unwrap().push(json!({
                        "t": "ready", "started_us": started, "ready_ms": template.ready_ms,
                        "zygote": template.zygote, "report": template.ready,
                    }));
                    *host.template.lock().await = Some(template);
                    // Warm executors started on their own while the template
                    // was getting ready give way to forked ones.
                    let own: Vec<Arc<Proc>> = {
                        let mut state = host.state.lock().unwrap();
                        let (forked, own): (VecDeque<_>, VecDeque<_>) = state
                            .pool
                            .drain(..)
                            .partition(|p| p.is_forked() || p.cells() > 0);
                        state.pool = forked;
                        own.into_iter().collect()
                    };
                    for proc in own {
                        host.kill_proc(&proc).await;
                    }
                    host.refill();
                }
                Err(error) => {
                    eprintln!("  template: {error:#}");
                    host.template_events.lock().unwrap().push(
                        json!({ "t": "failed", "started_us": started, "error": format!("{error:#}") }),
                    );
                }
            }
            host.template_starting.store(false, Ordering::SeqCst);
        });
    }

    /// Waits until the template is ready (or `within` passes).
    pub async fn template_ready(self: &Arc<Self>, within: Duration) -> bool {
        if !self.cfg.template {
            return false;
        }
        self.start_template();
        let deadline = Instant::now() + within;
        while Instant::now() < deadline {
            if self.ready_template().await.is_some() {
                return true;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        false
    }

    async fn launch_template(self: &Arc<Self>) -> Result<Arc<Template>> {
        let root = self.cfg.run.join("template");
        let generation = self.next_eid.fetch_add(1, Ordering::SeqCst);
        std::fs::create_dir_all(&root)?;
        let bun_dir = self
            .cfg
            .bun
            .parent()
            .context("bun has a directory")?
            .to_path_buf();
        let mut env = vec![
            ("CELL_TEMPLATE".to_string(), "1".to_string()),
            ("CELL_BUNDLE".into(), self.bundle_in_sandbox()),
            (
                "CELL_INTERLEAVE".into(),
                if self.cfg.interleave { "1" } else { "0" }.into(),
            ),
        ];
        // JavaScriptCore's GC helper threads would not survive a fork: one
        // marker. Other `BUN_JSC_*` options the host was given pass through.
        let mut jsc: Vec<(String, String)> = std::env::vars()
            .filter(|(k, _)| k.starts_with("BUN_JSC_"))
            .collect();
        if !jsc.iter().any(|(k, _)| k == "BUN_JSC_numberOfGCMarkers") {
            jsc.push(("BUN_JSC_numberOfGCMarkers".into(), "1".into()));
        }
        env.extend(jsc);
        // The template's entry is the shim built into one file: Bun loads an
        // entry's own imports on its work pool, whose threads a forked child
        // would not have; one file starts none.
        let built = Command::new(&self.cfg.bun)
            .arg("build")
            .arg(self.cfg.app_dir.join("executor/shim.ts"))
            .args(["--target", "bun", "--outfile"])
            .arg(self.cfg.bundle_dir.join(TEMPLATE_SHIM))
            .stdout(Stdio::null())
            .status()
            .await?;
        anyhow::ensure!(built.success(), "bun build executor/shim.ts failed");
        let spec = Spec {
            bun_dir,
            app_dir: self.cfg.app_dir.clone(),
            bundle_dir: self.cfg.bundle_dir.clone(),
            // No auto-install: a `require` the bundle tries and catches would
            // otherwise look for packages to install, on Bun's work pool (and
            // start its HTTP client thread).
            entry: vec![
                "/opt/bun/bun".into(),
                "--no-install".into(),
                format!("/bundle/{TEMPLATE_SHIM}"),
            ],
            sock_dir: None,
            view_root: None,
            slots: None,
            network: false,
            read_only: authorities()
                .into_iter()
                .map(|(file, inside, _)| (file, inside))
                .collect(),
            env: env
                .into_iter()
                .chain(authorities().map(|(_, _, named)| named))
                .chain(told())
                .collect(),
            log: root.join(format!("template-{generation}.log")),
            launcher: self.cfg.launcher_in_sandbox.clone(),
        };
        // (Its slots hold sockets and mountpoints.)
        Template::start(&root, spec, Duration::from_secs(120), 4).await
    }

    /// Forks an executor from the template: its slot (host socket, cell
    /// view), the fork request, and the child's connection, checked to come
    /// from the template's child.
    async fn spawn_forked(self: &Arc<Self>, template: &Arc<Template>) -> Result<Arc<Proc>> {
        let eid = self.next_eid.fetch_add(1, Ordering::SeqCst);
        let slot = template.slot_dir(eid);
        let sock_dir = slot.join("sock");
        std::fs::create_dir_all(&sock_dir)?;
        let listener = crate::ns::bind_unix(&sock_dir.join("host.sock"))?;
        let view = View::with_slots(&slot.join("view"), self.cfg.cells_per_executor)?;
        let started = Instant::now();
        template.fork(eid).await?;
        let deadline = Instant::now() + Duration::from_secs(15);
        let (stream, pid, pidfd) = loop {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let (stream, _) = tokio::time::timeout(remaining, listener.accept())
                .await
                .with_context(|| {
                    format!(
                        "forked executor {eid} did not connect; see {}",
                        template.logs.join(format!("{eid}.log")).display()
                    )
                })??;
            let pid = stream.peer_cred()?.pid().context("peer pid")?;
            match template.claim(pid) {
                Ok(pidfd) => break (stream, pid, pidfd),
                Err(error) => eprintln!("  template slot {eid}: refused a connection: {error:#}"),
            }
        };
        drop(listener);
        let stall_file = slot.join("sock/stall.json");
        let ex = self.attach(
            eid,
            pid,
            true,
            None,
            Some(view),
            stream,
            Some(pidfd),
            Some(slot),
            format!("/slots/{eid}/view/data"),
            self.cfg.cells_per_executor,
            false,
            Some(stall_file),
        );
        let ready = match ex.lifecycle("ready", Duration::from_secs(20)).await {
            Ok(ready) => ready,
            Err(error) => {
                let proc = |f: &str| {
                    std::fs::read_to_string(format!("/proc/{pid}/{f}")).unwrap_or_default()
                };
                let tasks: Vec<String> = std::fs::read_dir(format!("/proc/{pid}/task"))
                    .map(|d| {
                        d.flatten()
                            .map(|t| {
                                let tid = t.file_name().to_string_lossy().to_string();
                                let read = |f: &str| {
                                    std::fs::read_to_string(format!("/proc/{pid}/task/{tid}/{f}"))
                                        .unwrap_or_default()
                                };
                                format!(
                                    "{tid} {} {} {}",
                                    read("comm").trim(),
                                    read("wchan").trim(),
                                    read("syscall").trim()
                                )
                            })
                            .collect()
                    })
                    .unwrap_or_default();
                let state = proc("status")
                    .lines()
                    .find(|l| l.starts_with("State:"))
                    .unwrap_or("")
                    .to_string();
                self.kill_proc(&ex).await;
                bail!("{error:#} (forked pid {pid}, {state}, tasks {tasks:?})");
            }
        };
        let warm_ms = started.elapsed().as_secs_f64() * 1000.0;
        *ex.warm_ms.lock().unwrap() = warm_ms;
        *ex.ready.lock().unwrap() = ready.clone();
        self.warm_starts.lock().unwrap().push(json!({
            "executor": eid,
            "forked": true,
            "warm_ms": warm_ms,
            "fork_ms": template.fork_ms.lock().unwrap().get(&eid),
            "import_ms": ready["importMs"],
            "bun": ready["bun"],
        }));
        Ok(ex)
    }

    /// Starts an executor in its own sandbox and waits until it is warm
    /// (bundle imported).
    async fn spawn_own(self: &Arc<Self>, capacity: usize, solo: bool) -> Result<Arc<Proc>> {
        let compiled = if self.cfg.bytecode {
            Some(self.compiled_executor().await?)
        } else {
            None
        };
        let eid = self.next_eid.fetch_add(1, Ordering::SeqCst);
        let dir = self.cfg.run.join("exec").join(eid.to_string());
        let sock_dir = dir.join("sock");
        std::fs::create_dir_all(&sock_dir)?;
        let listener = crate::ns::bind_unix(&sock_dir.join("host.sock"))?;
        // Spike 11: the database socket for this process's cells, beside the
        // host channel (`/run/cell/db.sock` inside the sandbox).
        if self.manifest.get().is_some_and(|m| !m.databases.is_empty()) {
            let db = crate::ns::bind_unix(&sock_dir.join("db.sock"))?;
            tokio::spawn(crate::dbproxy::serve(self.clone(), db));
        }
        let view = View::with_slots(&dir.join("view"), capacity)?;
        let stall_file = sock_dir.join("stall.json");
        let started = Instant::now();
        let bun_dir = self
            .cfg
            .bun
            .parent()
            .context("bun has a directory")?
            .to_path_buf();
        let spec = Spec {
            bun_dir,
            app_dir: self.cfg.app_dir.clone(),
            bundle_dir: self.cfg.bundle_dir.clone(),
            sock_dir: Some(sock_dir),
            view_root: Some(view.root.clone()),
            slots: None,
            network: false,
            read_only: authorities()
                .into_iter()
                .map(|(file, inside, _)| (file, inside))
                .collect(),
            env: authorities()
                .into_iter()
                .map(|(_, _, named)| named)
                .chain(told())
                .chain([
                    ("CELL_HOST_SOCKET".into(), "/run/cell/host.sock".into()),
                    (
                        "CELL_BUNDLE".into(),
                        // The bytecode executor carries the bundle inside it.
                        // (built with `--root /`: its path inside is the bundle's own).
                        match &compiled {
                            Some(_) => format!(
                                "/$bunfs/root{}",
                                self.cfg
                                    .bundle_dir
                                    .join(self.bundle.get().map_or("resources.js", String::as_str))
                                    .display()
                            ),
                            None => self.bundle_in_sandbox(),
                        },
                    ),
                    (
                        "CELL_INTERLEAVE".into(),
                        if self.cfg.interleave { "1" } else { "0" }.into(),
                    ),
                    ("CELL_STALL_MS".into(), self.cfg.policy.stall_ms.to_string()),
                ])
                .chain(self.cfg.inspect.then(inspector))
                .collect(),
            log: dir.join("executor.log"),
            launcher: self.cfg.launcher_in_sandbox.clone(),
            entry: match &compiled {
                Some(path) => vec![format!(
                    "/bundle/{}",
                    path.file_name()
                        .map(|f| f.to_string_lossy().into_owned())
                        .unwrap_or_default()
                )],
                None => vec![
                    "/opt/bun/bun".into(),
                    "--no-install".into(),
                    "/app/executor/shim.ts".into(),
                ],
            },
        };
        let sandboxed = sandbox::spawn(&spec).await?;
        let (stream, _) = tokio::time::timeout(Duration::from_secs(15), listener.accept())
            .await
            .with_context(|| {
                format!("executor {eid} did not connect; see {}", spec.log.display())
            })??;
        let ex = self.attach(
            eid,
            sandboxed.pid,
            true,
            Some(sandboxed.child),
            Some(view),
            stream,
            None,
            None,
            "/cell/data".into(),
            capacity,
            solo,
            Some(stall_file),
        );
        let ready = ex.lifecycle("ready", Duration::from_secs(20)).await?;
        let warm_ms = started.elapsed().as_secs_f64() * 1000.0;
        *ex.warm_ms.lock().unwrap() = warm_ms;
        *ex.ready.lock().unwrap() = ready.clone();
        self.warm_starts.lock().unwrap().push(json!({
            "executor": eid,
            "warm_ms": warm_ms,
            "import_ms": ready["importMs"],
            "bun": ready["bun"],
            "bytecode": compiled.is_some(),
            "solo": solo,
        }));
        self.policy_event(json!({ "t": "process-ready", "process": eid, "warm_ms": warm_ms, "bytecode": compiled.is_some(), "solo": solo, "capacity": capacity }));
        Ok(ex)
    }

    /// Spike 10: the deployment's bytecode executor, `<bundle dir>/cell-executor`:
    /// the shim and the bundle in one executable, with their bytecode. A
    /// deployment builds it once; here the host builds it the first time.
    async fn compiled_executor(&self) -> Result<PathBuf> {
        let mut compiled = self.compiled.lock().await;
        if let Some(path) = compiled.as_ref() {
            return Ok(path.clone());
        }
        let bundle = self.bundle.get().map_or("resources.js", String::as_str);
        let out = self.cfg.bundle_dir.join("cell-executor");
        // A build newer than the bundle and the shim is the deployment's
        // (another node on this machine may have made it).
        let mtime = |p: &Path| std::fs::metadata(p).and_then(|m| m.modified()).ok();
        let built_at = mtime(&out);
        let inputs = [
            mtime(&self.cfg.bundle_dir.join(bundle)),
            mtime(&self.cfg.app_dir.join("executor/shim.ts")),
        ];
        if built_at.is_some() && inputs.iter().all(|i| i.is_some() && *i <= built_at) {
            *compiled = Some(out.clone());
            return Ok(out);
        }
        // Built beside it and renamed into place: a node starting an executor
        // never sees a half-written file.
        let partial = self
            .cfg
            .bundle_dir
            .join(format!("cell-executor.{}.partial", std::process::id()));
        let started = Instant::now();
        let built = Command::new(&self.cfg.bun)
            .arg("build")
            .arg(self.cfg.app_dir.join("executor/shim.ts"))
            .arg(self.cfg.bundle_dir.join(bundle))
            .args([
                "--compile",
                "--bytecode",
                "--format=esm",
                "--root",
                "/",
                "--outfile",
            ])
            .arg(&partial)
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .output()
            .await?;
        anyhow::ensure!(
            built.status.success(),
            "bun build --compile --bytecode: {}",
            String::from_utf8_lossy(&built.stderr)
        );
        std::fs::rename(&partial, &out)?;
        self.policy_event(json!({
            "t": "bytecode-built", "path": out, "ms": started.elapsed().as_secs_f64() * 1000.0,
            "bytes": std::fs::metadata(&out).map(|m| m.len()).unwrap_or(0),
        }));
        *compiled = Some(out.clone());
        Ok(out)
    }

    /// The app process's env: the configuration, the secrets its release
    /// declares for it, its databases and object stores.
    fn app_env(&self, app: &AppBindings) -> HostMessage {
        let mut env: std::collections::BTreeMap<String, Value> = match self.bindings.get() {
            Some(Value::Object(bindings)) => bindings.clone().into_iter().collect(),
            _ => std::collections::BTreeMap::new(),
        };
        let mut object_stores = std::collections::BTreeMap::new();
        if let Some(manifest) = self.manifest.get() {
            for (name, value) in &manifest.config {
                env.insert(name.clone(), value.clone());
            }
            let secrets = self.secrets();
            for name in &manifest.app.secrets {
                if let Some(value) = secrets.get(name) {
                    env.insert(name.clone(), Value::String(value.to_string()));
                }
            }
            for name in &manifest.app.object_stores {
                let Some(entry) = manifest.object_stores.get(name) else {
                    continue;
                };
                let resolved = entry.for_process(&secrets);
                match resolved {
                    Ok(value) => {
                        object_stores.insert(name.clone(), value);
                    }
                    Err(error) => eprintln!("  app: object store {name}: {}", error.message),
                }
            }
        }
        let socket_holder = self
            .socket_sink
            .get()
            .and_then(|sink| sink.holder(self.key_prefix()));
        HostMessage::AppEnv {
            socket_holder,
            env,
            database_socket: app.database_socket.clone(),
            databases: app.databases.clone(),
            object_stores,
        }
    }

    /// Starts an app process (`app-entry.ts`) serving `Bun.serve` on
    /// `app_socket`. It is sandboxed as an executor is (its own user, PID,
    /// IPC and mount namespaces, no capabilities, Landlock, an empty
    /// environment, and of the node's files only Bun, the runtime, its
    /// bundle and its own sockets), with no network: what its handlers
    /// send goes through the node's proxy on a socket of its own
    /// (egress.rs), held to the release's `outbound`.
    pub async fn spawn_app(
        self: &Arc<Self>,
        app_socket: &Path,
        http_entry: &Path,
    ) -> Result<Arc<Executor>> {
        let eid = self.next_eid.fetch_add(1, Ordering::SeqCst);
        let dir = self.cfg.run.join("app").join(eid.to_string());
        // Its sockets: all it can write of the node (`/run/cell` inside).
        let sock_dir = dir.join("sock");
        std::fs::create_dir_all(&sock_dir)?;
        let listener = crate::ns::bind_unix(&sock_dir.join("host.sock"))?;
        // The databases the app may use: the host's database socket for this
        // process (the host holds the credentials and the connections), and
        // the app's identity on it.
        let granted: Vec<String> = self
            .manifest
            .get()
            .map(|m| {
                m.app
                    .databases
                    .iter()
                    .filter(|name| m.databases.contains_key(*name))
                    .cloned()
                    .collect()
            })
            .unwrap_or_default();
        let database_socket = if granted.is_empty() {
            None
        } else {
            tokio::spawn(crate::dbproxy::serve(
                self.clone(),
                crate::ns::bind_unix(&sock_dir.join("db.sock"))?,
            ));
            Some("/run/cell/db.sock".to_string())
        };
        // Its way out: it has no network, and its requests come to the
        // node's proxy on this socket, held to what the release declares.
        tokio::spawn(crate::egress::serve(
            self.clone(),
            crate::ns::bind_unix(&sock_dir.join("egress.sock"))?,
            sock_dir.clone(),
        ));
        // Where its entry is inside: in the release's bundle, in the
        // runtime, or a directory of its own.
        let mut read_only: Vec<(PathBuf, String)> = ["ssl", "ca-certificates", "pki", "localtime"]
            .iter()
            .map(|name| (PathBuf::from("/etc").join(name), format!("/etc/{name}")))
            .collect();
        read_only.extend(authorities().map(|(file, inside, _)| (file, inside)));
        let inside = |path: &Path, at: &str| format!("{at}/{}", path.display());
        let entry = if let Ok(rest) = http_entry.strip_prefix(&self.cfg.bundle_dir) {
            inside(rest, "/bundle")
        } else if let Ok(rest) = http_entry.strip_prefix(&self.cfg.app_dir) {
            inside(rest, "/app")
        } else {
            let parent = http_entry
                .parent()
                .context("the app entry has a directory")?;
            read_only.push((parent.to_path_buf(), "/entry".into()));
            inside(
                Path::new(http_entry.file_name().context("the app entry has a name")?),
                "/entry",
            )
        };
        let spec = Spec {
            bun_dir: self
                .cfg
                .bun
                .parent()
                .context("bun has a directory")?
                .to_path_buf(),
            app_dir: self.cfg.app_dir.clone(),
            bundle_dir: self.cfg.bundle_dir.clone(),
            sock_dir: Some(sock_dir.clone()),
            view_root: None,
            slots: None,
            network: false,
            read_only,
            env: vec![
                ("CELL_HOST_SOCKET".into(), "/run/cell/host.sock".into()),
                ("CELL_APP_SOCKET".into(), "/run/cell/app.sock".into()),
                ("CELL_EGRESS_SOCKET".into(), "/run/cell/egress.sock".into()),
            ]
            .into_iter()
            .chain(authorities().map(|(_, _, named)| named))
            // (An app process's own WebSocket to a routed URL is routed too.)
            .chain(told())
            .chain([("CELL_HTTP_ENTRY".to_string(), entry)])
            .chain(self.cfg.inspect.then(inspector))
            .collect(),
            log: dir.join("app.log"),
            launcher: self.cfg.launcher_in_sandbox.clone(),
            // No auto-install: an import the deployment's code tries and
            // catches would otherwise have Bun look for the package to
            // install, with its own HTTP client, while the thread that asked
            // waits. That client takes the proxy from the environment, and
            // the proxy is this same process (executor/egress.ts): it waited
            // for itself, and the request that imported never answered.
            entry: vec![
                "/opt/bun/bun".into(),
                "--no-install".into(),
                "/app/executor/app-entry.ts".into(),
            ],
        };
        let sandboxed = sandbox::spawn(&spec).await?;
        // The socket the proxy was told of is the one the app listens on.
        let _ = std::fs::remove_file(app_socket);
        std::os::unix::fs::symlink(sock_dir.join("app.sock"), app_socket)
            .with_context(|| format!("linking {}", app_socket.display()))?;
        let child = sandboxed.child;
        let (stream, _) = tokio::time::timeout(Duration::from_secs(15), listener.accept())
            .await
            .with_context(|| {
                format!(
                    "the app process did not connect; see {}",
                    spec.log.display()
                )
            })??;
        // (It is no cell's executor, `sandboxed: false` below: its process is named directly.)
        let pid = sandbox::bun_pid(sandboxed.pid).unwrap_or(sandboxed.pid);
        let proc = self.attach(
            eid,
            pid,
            false,
            Some(child),
            None,
            stream,
            None,
            None,
            String::new(),
            1,
            false,
            None,
        );
        let ex = self.bind(&proc);
        let mut databases = std::collections::BTreeMap::new();
        for name in granted {
            let token = format!(
                "app-{:016x}{:016x}",
                rand::random::<u64>(),
                rand::random::<u64>()
            );
            self.db_grants
                .lock()
                .unwrap()
                .insert(token.clone(), (Arc::downgrade(&ex), name.clone()));
            databases.insert(
                name.clone(),
                crate::protocol::DatabaseGrant {
                    username: token.clone(),
                    password: token,
                    database: name,
                },
            );
        }
        // Its env, before it imports the application.
        let app = AppBindings {
            executor: Arc::downgrade(&ex),
            database_socket,
            databases,
        };
        proc.send_all(self.app_env(&app));
        self.apps.lock().unwrap().push(app);
        proc.lifecycle("ready", Duration::from_secs(20)).await?;
        Ok(ex)
    }

    /// Takes the app process's child so the caller can signal and await it.
    pub fn take_child(&self, ex: &Executor) -> Option<Child> {
        ex.proc.child.lock().unwrap().take()
    }

    #[allow(clippy::too_many_arguments)]
    fn attach(
        self: &Arc<Self>,
        id: u64,
        pid: i32,
        sandboxed: bool,
        child: Option<Child>,
        view: Option<View>,
        stream: UnixStream,
        pidfd: Option<OwnedFd>,
        slot_dir: Option<PathBuf>,
        data_root: String,
        capacity: usize,
        solo: bool,
        stall_file: Option<PathBuf>,
    ) -> Arc<Proc> {
        let (read, mut write) = stream.into_split();
        let (tx, mut outgoing) = mpsc::unbounded_channel::<String>();
        let (life_tx, life_rx) = mpsc::unbounded_channel::<Value>();
        let slots = view.as_ref().map_or(1, View::slots);
        let proc = Arc::new(Proc {
            id,
            pid,
            sandboxed,
            pidfd,
            slot_dir,
            data_root,
            child: Mutex::new(child),
            view: Mutex::new(view),
            tx,
            lifecycle: tokio::sync::Mutex::new(life_rx),
            capacity: capacity.max(1),
            routes: Mutex::new(HashMap::new()),
            free: Mutex::new((0..slots).rev().collect()),
            bound: AtomicUsize::new(0),
            dead: AtomicBool::new(false),
            warm_ms: Mutex::new(0.0),
            ready: Mutex::new(Value::Null),
            class: Mutex::new(None),
            solo,
            stall_file,
            meter: Mutex::new(ProcMeter::default()),
            killed_by_host: AtomicBool::new(false),
        });
        self.processes.lock().unwrap().push(Arc::downgrade(&proc));
        tokio::spawn(async move {
            while let Some(line) = outgoing.recv().await {
                if write.write_all(line.as_bytes()).await.is_err()
                    || write.write_all(b"\n").await.is_err()
                {
                    break;
                }
            }
        });
        let host = self.clone();
        let process = proc.clone();
        tokio::spawn(async move {
            let mut lines = BufReader::new(read).lines();
            while let Ok(Some(line)) = lines.next_line().await {
                // The protocol (`protocol.rs`) is the contract: a line it
                // does not describe is a protocol violation, refused at the
                // boundary rather than read as `null` fields further in.
                // (The handlers still read the line's JSON; the typed parse
                // is what admits it.)
                let Ok(message) = serde_json::from_str::<Value>(&line) else {
                    eprintln!(
                        "  process {}: protocol violation: not JSON: {:.200}",
                        process.id, line
                    );
                    continue;
                };
                let envelope = match serde_json::from_value::<ProcessEnvelope>(message.clone()) {
                    Ok(envelope) => envelope,
                    Err(error) => {
                        eprintln!(
                            "  process {}: protocol violation ({error}): {:.300}",
                            process.id, line
                        );
                        host.policy_event(json!({
                            "t": "protocol-violation", "process": process.id,
                            "kind": message["t"], "error": error.to_string(),
                        }));
                        // A request that does not parse still gets its reply,
                        // so the process does not wait on it forever.
                        let id = wire_id(&message["id"]);
                        let error = WireError::new(
                            ErrorCode::Application,
                            format!("protocol violation: {error}"),
                        );
                        let reply = match message["t"].as_str() {
                            Some("fetch") => Some(HostMessage::FetchResult {
                                id,
                                outcome: FetchOutcome::from_result(Err(error)),
                            }),
                            Some("call") => Some(HostMessage::CallResult {
                                id,
                                outcome: ValueOutcome::from_result(Err(error)),
                            }),
                            Some("container") => Some(HostMessage::ContainerResult {
                                id,
                                outcome: ValueOutcome::from_result(Err(error)),
                            }),
                            Some("socket-open" | "socket-write") => {
                                Some(HostMessage::SocketResult {
                                    id,
                                    ok: false,
                                    sid: None,
                                    error: Some(error),
                                })
                            }
                            _ => None,
                        };
                        if let Some(reply) = reply {
                            process.send(HostEnvelope {
                                slot: message["slot"].as_u64(),
                                message: reply,
                            });
                        }
                        continue;
                    }
                };
                if let ProcessMessage::Ready { protocol, .. } = &envelope.message {
                    // The version handshake: this host serves the current
                    // protocol and the one before it; anything else is a
                    // runtime and a process that cannot talk, and is ended
                    // before it takes a cell.
                    if !crate::protocol::supported(*protocol) {
                        let named = protocol.unwrap_or(1);
                        eprintln!(
                            "  process {}: speaks protocol {named}; this host serves {} and {} (refused)",
                            process.id,
                            crate::protocol::PROTOCOL_VERSION - 1,
                            crate::protocol::PROTOCOL_VERSION
                        );
                        host.policy_event(json!({
                            "t": "protocol-refused", "process": process.id, "protocol": named,
                            "supported": [crate::protocol::PROTOCOL_VERSION - 1, crate::protocol::PROTOCOL_VERSION],
                        }));
                        let host = host.clone();
                        let refused = process.clone();
                        tokio::spawn(async move {
                            host.kill_proc(&refused).await;
                        });
                        continue;
                    }
                    let _ = life_tx.send(message);
                    // Spike 11: a new process starts with the current live values.
                    if let Some(live) = host.live.lock().unwrap().as_ref() {
                        process.send_all(Host::live_message(live));
                    }
                    continue;
                }
                if matches!(envelope.message, ProcessMessage::Stats { .. }) {
                    process.meter.lock().unwrap().record(&message);
                    continue;
                }
                if matches!(envelope.message, ProcessMessage::Attribution { .. }) {
                    process.meter.lock().unwrap().record_attribution(&message);
                    host.policy_event(json!({ "t": "memory-attributed", "process": process.id, "ms": message["ms"], "nodes": message["nodes"], "top": message["cells"].as_array().map(|c| c.iter().take(5).cloned().collect::<Vec<_>>()) }));
                    continue;
                }
                let Some(reader) = process.route(&message) else {
                    // No executor holds that slot (fenced, dropped, or no
                    // slot named): a request gets a refusal, nothing leaves.
                    let refusal = envelope.refusal(WireError::new(
                        ErrorCode::Fenced,
                        "no executor holds this slot; the output was not sent",
                    ));
                    if let Some(reply) = refusal {
                        eprintln!(
                            "  process {}: refused a `{}` for slot {:?} (no executor holds it)",
                            process.id,
                            envelope.kind(),
                            envelope.slot
                        );
                        process.send(HostEnvelope {
                            slot: envelope.slot,
                            message: reply,
                        });
                    }
                    continue;
                };
                host.dispatch(&reader, message);
            }
            // The process is gone: nobody waiting on it will get a reply.
            // Spike 13: say so, and whether the host asked for it: an exit
            // nobody asked for is a crash or the kernel's OOM killer, and
            // its executor log (`exec/<process>/executor.log`) says which.
            {
                let meter = process.meter.lock().unwrap();
                host.policy_event(json!({
                    "t": "process-exited", "process": process.id,
                    "killed_by_host": process.killed_by_host.load(Ordering::SeqCst),
                    "cells": process.cells(), "rss_mib": meter.rss_mib, "heap_mib": meter.heap_mib,
                }));
            }
            process.dead.store(true, Ordering::SeqCst);
            let routes: Vec<Arc<Executor>> = process
                .routes
                .lock()
                .unwrap()
                .values()
                .filter_map(std::sync::Weak::upgrade)
                .collect();
            for ex in routes {
                ex.dead.store(true, Ordering::SeqCst);
                ex.invokes.lock().unwrap().clear();
                ex.sockets.lock().unwrap().clear();
            }
        });
        proc
    }

    /// One message from an executor's process about its cell.
    fn dispatch(self: &Arc<Self>, reader: &Arc<Executor>, message: Value) {
        match message["t"].as_str() {
            // (`failed` in place of `opened` or `active`: whoever waits for
            // those fails at once, with what the process said.)
            Some("opened" | "active" | "dropped" | "failed") => {
                let _ = reader.life_tx.send(message);
            }
            // Handled in order on this reader, before any later
            // result of the same executor is gated.
            Some("alarm") => {
                if let Some(authority) = self.authority.get() {
                    authority.alarm_moved(&reader.cell_id(), &message["alarm"]);
                }
            }
            Some("fetch") => {
                // Its body follows: its parts are routed from here on, in
                // the order this reader reads them.
                let upload = (message["upload"] == json!(true)).then(|| {
                    let (parts, upload) = mpsc::unbounded_channel();
                    reader
                        .uploads
                        .lock()
                        .unwrap()
                        .insert(message["id"].as_u64().unwrap_or(0), parts);
                    upload
                });
                let host = self.clone();
                let ex = reader.clone();
                tokio::spawn(async move { host.handle_fetch(ex, message, upload).await });
            }
            Some("fetch-body") => {
                let data = message["data"]
                    .as_str()
                    .and_then(|b| {
                        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b).ok()
                    })
                    .unwrap_or_default();
                if let Some(parts) = reader
                    .uploads
                    .lock()
                    .unwrap()
                    .get(&message["id"].as_u64().unwrap_or(0))
                {
                    let _ = parts.send(Ok(data.into()));
                }
            }
            Some("fetch-body-end") => {
                if let Some(parts) = reader
                    .uploads
                    .lock()
                    .unwrap()
                    .remove(&message["id"].as_u64().unwrap_or(0))
                {
                    if let Some(why) = message["error"].as_str() {
                        let _ = parts.send(Err(why.to_string()));
                    }
                }
            }
            Some("call") => {
                let host = self.clone();
                let ex = reader.clone();
                tokio::spawn(async move { host.handle_call(ex, message).await });
            }
            // In order on this reader: a request to a port follows the
            // start before it. Asking after the container waits for nothing.
            Some("container") => {
                let answer =
                    |ex: &Arc<Executor>, message: &Value, result: Result<Value, WireError>| {
                        ex.send(HostMessage::ContainerResult {
                            id: wire_id(&message["id"]),
                            outcome: ValueOutcome::from_result(result),
                        });
                    };
                // What waits on the container (its exit, a process's output) or
                // only reads it runs beside the queue: a read that waits for
                // output must not hold up the stdin write that produces it.
                if matches!(
                    message["op"].as_str(),
                    Some(
                        "status"
                            | "monitor"
                            | "inactivity"
                            | "inspect"
                            | "exec.read"
                            | "exec.wait"
                            | "exec.drop"
                    )
                ) {
                    let host = self.clone();
                    let ex = reader.clone();
                    tokio::spawn(async move {
                        let result = host
                            .container_op(&ex, &message)
                            .await
                            .map(|(value, _)| value);
                        answer(&ex, &message, result);
                    });
                } else {
                    let mut queue = reader.container_ops.lock().unwrap();
                    let tx = queue.get_or_insert_with(|| {
                        let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                        let host = self.clone();
                        let ex = reader.clone();
                        tokio::spawn(async move {
                            while let Some(message) = rx.recv().await {
                                match host.container_op(&ex, &message).await {
                                    // A request to a port: released in its turn, sent beside the next.
                                    Ok((_, Some(request))) => {
                                        let ex = ex.clone();
                                        tokio::spawn(async move {
                                            match request.await {
                                                Ok((value, body)) => {
                                                    answer(&ex, &message, Ok(value));
                                                    // Its body follows its head, as it arrives.
                                                    if let Some(body) = body {
                                                        send_body(
                                                            &ex,
                                                            wire_id(&message["id"]),
                                                            body,
                                                        )
                                                        .await;
                                                    }
                                                }
                                                Err(error) => answer(&ex, &message, Err(error)),
                                            }
                                        });
                                    }
                                    Ok((value, None)) => answer(&ex, &message, Ok(value)),
                                    Err(error) => answer(&ex, &message, Err(error)),
                                }
                            }
                        });
                        tx
                    });
                    let _ = tx.send(message);
                }
            }
            Some("socket-open") => {
                let host = self.clone();
                let ex = reader.clone();
                tokio::spawn(async move { host.handle_socket_open(ex, message).await });
            }
            // In order on this reader: a socket's writes queue in
            // the order the executor made them.
            Some("socket-write") => {
                let sid = message["sid"].as_u64().unwrap_or(0);
                let data = message["data"]
                    .as_str()
                    .and_then(|b| {
                        base64::Engine::decode(&base64::engine::general_purpose::STANDARD, b).ok()
                    })
                    .unwrap_or_default();
                let queued = reader.sockets.lock().unwrap().get(&sid).map(|slot| {
                    slot.writes
                        .send((message["id"].clone(), data, message["ticket"].clone()))
                        .is_ok()
                });
                if queued != Some(true) {
                    reader.send(HostMessage::SocketResult {
                        id: wire_id(&message["id"]),
                        ok: false,
                        sid: None,
                        error: Some(WireError::new(
                            ErrorCode::Application,
                            "the socket is closed",
                        )),
                    });
                }
            }
            Some("socket-close") => {
                let sid = message["sid"].as_u64().unwrap_or(0);
                reader.sockets.lock().unwrap().remove(&sid);
            }
            // In order on this reader: a cell's frames leave as it sent them,
            // each once the gate releases it.
            Some("ws-send") => {
                let mut queue = reader.ws_out.lock().unwrap();
                let tx = queue.get_or_insert_with(|| {
                    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
                    let host = self.clone();
                    let ex = reader.clone();
                    tokio::spawn(async move {
                        while let Some(first) = rx.recv().await {
                            // Every frame waiting now, the newest ticket proven first (as a socket's writes are, below).
                            let mut waiting = vec![first];
                            while let Ok(next) = rx.try_recv() {
                                waiting.push(next);
                            }
                            if waiting.len() > 1 {
                                let newest = waiting[waiting.len() - 1]["ticket"].clone();
                                let _ = host.gate(&ex, "fetch", &newest).await;
                            }
                            let mut fenced = false;
                            for message in waiting {
                                let requested_us = now_us();
                                let sent = async {
                                    let frame: crate::protocol::SocketFrame =
                                        serde_json::from_value(message["frame"].clone()).map_err(
                                            |e| {
                                                WireError::new(
                                                    ErrorCode::Application,
                                                    e.to_string(),
                                                )
                                            },
                                        )?;
                                    let txid = host.gate(&ex, "fetch", &message["ticket"]).await?;
                                    host.decide(&ex, "websocket", txid, Vec::new(), requested_us)?;
                                    let sink = host.socket_sink.get().ok_or_else(|| {
                                        WireError::new(
                                            ErrorCode::Capability,
                                            "this node holds no WebSockets",
                                        )
                                    })?;
                                    sink.send(message["socket"].as_str().unwrap_or_default(), frame)
                                        .await
                                }
                                .await;
                                if let Err(error) = sent {
                                    eprintln!(
                                        "  websocket frame from {}: {}: {}",
                                        ex.cell_id(),
                                        error.code,
                                        error.message
                                    );
                                    if matches!(
                                        error.code,
                                        ErrorCode::Unavailable
                                            | ErrorCode::NotFound
                                            | ErrorCode::NoEnvironment
                                    ) {
                                        if let Some(sink) = host.socket_sink.get() {
                                            sink.lost(
                                                &ex.cell_id(),
                                                message["socket"].as_str().unwrap_or_default(),
                                            );
                                        }
                                    }
                                    // A fenced cell sends nothing more.
                                    if error.code == ErrorCode::Fenced {
                                        fenced = true;
                                        break;
                                    }
                                }
                            }
                            if fenced {
                                break;
                            }
                        }
                    });
                    tx
                });
                let _ = tx.send(message);
            }
            Some("ws-count") => {
                if let Some(sink) = self.socket_sink.get() {
                    sink.open(self.key_prefix(), message["open"].as_u64().unwrap_or(0));
                }
            }
            Some("frame" | "result") => {
                let _ = reader.out_tx.send(message);
            }
            // Spike 11: the write position a database session asked for.
            Some("ticket-result") => {
                let id = message["id"].as_u64().unwrap_or(0);
                if let Some(waiter) = self.ticket_waiters.lock().unwrap().remove(&id) {
                    let _ = waiter.send(message["ticket"].clone());
                }
            }
            _ => {}
        }
    }

    /// A new executor on `proc`, for one cell: its slot is its eid.
    fn bind(self: &Arc<Self>, proc: &Arc<Proc>) -> Arc<Executor> {
        let eid = if proc.bound.load(Ordering::SeqCst) == 0 && proc.capacity == 1 {
            // A process of one cell: the executor is the process.
            proc.id
        } else {
            self.next_eid.fetch_add(1, Ordering::SeqCst)
        };
        proc.bound.fetch_add(1, Ordering::SeqCst);
        let (life_tx, life_rx) = mpsc::unbounded_channel::<Value>();
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<Value>();
        let ex = Arc::new(Executor {
            eid,
            pid: proc.pid,
            sandboxed: proc.sandboxed,
            proc: proc.clone(),
            view_slot: Mutex::new(None),
            lifecycle: tokio::sync::Mutex::new(life_rx),
            life_tx,
            out_tx,
            invokes: Mutex::new(HashMap::new()),
            fence: RwLock::new(None),
            dead: AtomicBool::new(false),
            gate: Mutex::new(GateState::default()),
            cell: Mutex::new(None),
            warm_ms: Mutex::new(*proc.warm_ms.lock().unwrap()),
            ready: Mutex::new(proc.ready.lock().unwrap().clone()),
            fetches_in_gate: AtomicUsize::new(0),
            in_flight: AtomicUsize::new(0),
            max_in_flight: AtomicUsize::new(0),
            sockets: Mutex::new(HashMap::new()),
            uploads: Mutex::new(HashMap::new()),
            ws_out: Mutex::new(None),
            container_ops: Mutex::new(None),
            rewrites: Mutex::new(std::collections::HashSet::new()),
        });
        proc.routes.lock().unwrap().insert(eid, Arc::downgrade(&ex));
        // Outputs of invocations, in order: each is gated before the next.
        let host = self.clone();
        let outputs = ex.clone();
        tokio::spawn(async move {
            while let Some(message) = out_rx.recv().await {
                host.handle_output(&outputs, message).await;
            }
        });
        ex
    }

    // ---- cells and activation ---------------------------------------------

    pub fn cell(self: &Arc<Self>, target: &CellRef) -> Result<Arc<Cell>> {
        let id = target.id();
        if let Some(cell) = self.held(&id) {
            return Ok(cell);
        }
        let name = id.replace('/', "-");
        let replica = self.cfg.run.join("replicas").join(&name);
        self.install_cell(target, &self.cfg.run.join("cells").join(&name), &replica)
    }

    /// The cell, if this host holds it.
    pub fn held(&self, id: &str) -> Option<Arc<Cell>> {
        self.state.lock().unwrap().cells.get(id).cloned()
    }

    /// Installs a cell whose database is `dir/cell.db` (created empty if it
    /// does not exist, or already restored by the caller), replicating into
    /// `replica`.
    pub fn install_cell(
        self: &Arc<Self>,
        target: &CellRef,
        dir: &Path,
        replica: &Path,
    ) -> Result<Arc<Cell>> {
        let id = target.id();
        let mut state = self.state.lock().unwrap();
        if let Some(cell) = state.cells.get(&id) {
            return Ok(cell.clone());
        }
        std::fs::create_dir_all(dir)?;
        let db = dir.join(&self.cfg.db_file);
        // An external owner has already opened the database (capture first,
        // as spike 1 requires); a second host connection here could be the
        // last to close and checkpoint.
        if !self.cfg.external_storage {
            let conn = rusqlite::Connection::open(&db)?;
            conn.query_row("PRAGMA journal_mode = WAL", [], |_| Ok(()))?;
        }
        std::fs::create_dir_all(replica)?;
        let log_dir = self.cfg.run.join("replicas");
        std::fs::create_dir_all(&log_dir)?;
        let replicator = Replicator::start(
            &self.cfg.exe,
            &db,
            replica,
            &log_dir.join(format!("{}.log", id.replace('/', "-"))),
        );
        let cell = Arc::new(Cell {
            id: id.clone(),
            cell: target.cell.clone(),
            key: target.key.clone(),
            dir: dir.to_path_buf(),
            db,
            replicator,
            active: tokio::sync::Mutex::new(None),
            turn: tokio::sync::RwLock::new(()),
            closed: AtomicBool::new(false),
            owner: Mutex::new(None),
            storage: Mutex::new(None),
            storage_outcome: Mutex::new(None),
            seed: Mutex::new(None),
            paged: Mutex::new(None),
        });
        state.cells.insert(id, cell.clone());
        Ok(cell)
    }

    /// Stops holding a cell: nothing activates or releases for it from now
    /// on, its executor is fenced and its replicator stopped. Returns the
    /// fence's report, or `None` if the host did not hold the cell.
    pub async fn remove_cell(self: &Arc<Self>, id: &str) -> Option<Value> {
        let cell = self.state.lock().unwrap().cells.remove(id)?;
        cell.closed.store(true, Ordering::SeqCst);
        let active = cell.active.lock().await.take();
        let fenced = match active {
            Some(ex) => Some(self.fence(&ex).await),
            None => None,
        };
        cell.replicator.stop().await;
        Some(json!({ "cell": id, "fence": fenced }))
    }

    /// The outbound WebSockets the cell `id` has open.
    pub fn websockets_of(&self, id: &str) -> usize {
        let cell = self.state.lock().unwrap().cells.get(id).cloned();
        // (A cell that is being moved has its executor locked: it holds none it will keep.)
        let executor = cell.and_then(|cell| {
            cell.active
                .try_lock()
                .ok()
                .and_then(|active| active.clone())
        });
        executor.map_or(0, |ex| {
            ex.sockets
                .lock()
                .unwrap()
                .values()
                .filter(|socket| socket.websocket)
                .count()
        })
    }

    /// The outbound WebSockets this host's cells have open.
    pub fn websockets(&self) -> usize {
        let ids: Vec<String> = self.state.lock().unwrap().cells.keys().cloned().collect();
        ids.iter().map(|id| self.websockets_of(id)).sum()
    }

    /// How many warm executors this host keeps: `pool_size`, or none for a
    /// release whose manifest declares no cell type (a Worker without
    /// Durable Objects never starts a cell, so a warm executor would only
    /// hold memory).
    pub fn warm_target(&self) -> usize {
        match self.manifest.get() {
            Some(manifest) if manifest.cells.is_empty() => 0,
            _ => self.cfg.pool_size,
        }
    }

    /// Keeps `warm_target` warm executor processes with room for a cell
    /// ready in the background.
    pub fn refill(self: &Arc<Self>) {
        let target = self.warm_target();
        let need = {
            let mut state = self.state.lock().unwrap();
            let policy = &self.cfg.policy;
            state.pool.retain(|p| p.has_room(policy));
            let have = state.pool.len() + state.spawning;
            let need = target.saturating_sub(have);
            state.spawning += need;
            need
        };
        for _ in 0..need {
            let host = self.clone();
            tokio::spawn(async move {
                let spawned = host.spawn_executor().await;
                let mut state = host.state.lock().unwrap();
                state.spawning -= 1;
                match spawned {
                    Ok(proc) => state.pool.push_back(proc),
                    Err(error) => eprintln!("  warm pool: {error:#}"),
                }
            });
        }
    }

    /// Waits until the pool is full (used before timing activations).
    pub async fn pool_ready(self: &Arc<Self>) {
        self.refill();
        for _ in 0..600 {
            if self.state.lock().unwrap().pool.len() >= self.warm_target() {
                return;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
    }

    /// Spike 12: the processes holding cells now (cells and resident MiB
    /// each, as last sampled), and how many warm ones wait.
    pub fn process_counts(&self) -> (Vec<(usize, f64)>, usize) {
        let state = self.state.lock().unwrap();
        let holding = state
            .assigned
            .iter()
            .filter(|p| p.is_live() && p.cells() > 0)
            .map(|p| (p.cells(), p.meter.lock().unwrap().rss_mib))
            .collect();
        (holding, state.pool.len())
    }

    /// The warm processes (with room for a cell).
    pub fn pool(&self) -> Vec<Arc<Proc>> {
        self.state.lock().unwrap().pool.iter().cloned().collect()
    }

    /// An executor for a new cell. Spike 10: a process already holding
    /// cells of the same class with room (the fullest first, so processes
    /// fill up), else a warm process from the pool, which then belongs to
    /// the class; a quarantined cell gets a process of its own.
    async fn take_warm(self: &Arc<Self>, cell: &Cell) -> Result<(Arc<Executor>, bool, usize)> {
        self.ensure_policy();
        // A cell the memory rule is weighing waits for its verdict (at most 5 s).
        let held = Instant::now();
        while self.state.lock().unwrap().probing.contains(&cell.id)
            && held.elapsed() < Duration::from_secs(5)
        {
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let quarantined = {
            let mut state = self.state.lock().unwrap();
            let until = state.quarantined.get(&cell.id).copied();
            match until {
                Some(until) if Instant::now() < until => true,
                Some(_) => {
                    state.quarantined.remove(&cell.id);
                    false
                }
                None => false,
            }
        };
        // A cell that is catching up runs alone too: a long migration must
        // not hold up the cells it would otherwise share a process with.
        if (quarantined || cell.catching_up()) && self.cfg.cells_per_executor > 1 {
            let proc = self.spawn_own(1, true).await?;
            *proc.class.lock().unwrap() = Some(cell.cell.clone());
            self.state.lock().unwrap().assigned.push(proc.clone());
            self.policy_event(json!({ "t": "solo", "cell": cell.id, "process": proc.id }));
            let slot = proc.reserve_slot()?;
            return Ok((self.bind(&proc), false, slot));
        }
        // A cell that is being paged in blocks its process on every page it
        // waits for (bun:sqlite is synchronous). Such cells share a small
        // pool of processes of their own, apart from every other cell: they
        // delay one another and nobody else (docs/paging.md).
        if cell.paged().is_some() && self.cfg.cells_per_executor > 1 {
            let label = format!("filling:{}", cell.cell);
            let found = {
                let mut state = self.state.lock().unwrap();
                state.assigned.retain(|p| p.is_live());
                let filling: Vec<_> = state
                    .assigned
                    .iter()
                    .filter(|p| p.class.lock().unwrap().as_deref() == Some(label.as_str()))
                    .cloned()
                    .collect();
                let roomy = filling
                    .iter()
                    .filter(|p| self.room_for(p, &cell.cell))
                    .min_by_key(|p| p.cells())
                    .cloned();
                // The least full of them, once there are as many as there may be,
                // its slot taken while the state is held.
                roomy
                    .filter(|p| filling.len() >= FILLING_PROCESSES || p.cells() == 0)
                    .and_then(|p| {
                        let slot = p.free.lock().unwrap().pop();
                        slot.map(|slot| (p, slot))
                    })
            };
            let (proc, slot) = match found {
                Some(found) => found,
                None => {
                    let proc = self.spawn_executor().await?;
                    let slot = proc.reserve_slot()?;
                    *proc.class.lock().unwrap() = Some(label);
                    self.state.lock().unwrap().assigned.push(proc.clone());
                    (proc, slot)
                }
            };
            self.policy_event(json!({ "t": "filling", "cell": cell.id, "process": proc.id }));
            return Ok((self.bind(&proc), false, slot));
        }
        let policy = &self.cfg.policy;
        let warm = {
            let mut state = self.state.lock().unwrap();
            state.assigned.retain(|p| p.is_live());
            let same = state
                .assigned
                .iter()
                .filter(|p| p.class.lock().unwrap().as_deref() == Some(cell.cell.as_str()))
                .filter(|p| self.room_for(p, &cell.cell))
                .max_by_key(|p| p.cells())
                .cloned()
                // The slot is taken while the state is held: two cells
                // activating at once must not both count on a process's last one.
                .and_then(|p| {
                    let slot = p.free.lock().unwrap().pop();
                    slot.map(|slot| (p, slot))
                });
            match same {
                Some((proc, slot)) => Some((proc, true, slot)),
                None => {
                    state.pool.retain(|p| p.has_room(policy));
                    state.pool.pop_front().and_then(|proc| {
                        let slot = proc.free.lock().unwrap().pop()?;
                        if self.cfg.cells_per_executor > 1 {
                            *proc.class.lock().unwrap() = Some(cell.cell.clone());
                            state.assigned.push(proc.clone());
                        }
                        Some((proc, true, slot))
                    })
                }
            }
        };
        let (proc, from_pool, slot) = match warm {
            Some(found) => found,
            None => {
                let proc = self.spawn_executor().await?;
                let slot = proc.reserve_slot()?;
                if self.cfg.cells_per_executor > 1 {
                    *proc.class.lock().unwrap() = Some(cell.cell.clone());
                    self.state.lock().unwrap().assigned.push(proc.clone());
                }
                (proc, false, slot)
            }
        };
        let ex = self.bind(&proc);
        self.refill();
        Ok((ex, from_pool, slot))
    }

    /// Spike 10: records a decision of the sharing policy.
    fn policy_event(&self, mut event: Value) {
        event["t_us"] = json!(now_us());
        let line = format!("{event}\n");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.cfg.run.join("policy.jsonl"))
            .and_then(|mut f| f.write_all(line.as_bytes()));
        self.policy_events.lock().unwrap().push(event);
    }

    /// Spike 10: starts the sharing policy's loop, once.
    fn ensure_policy(self: &Arc<Self>) {
        if self.policy_started.swap(true, Ordering::SeqCst) {
            return;
        }
        let host = Arc::downgrade(self);
        tokio::spawn(async move {
            let mut tick = tokio::time::interval(Duration::from_millis(250));
            loop {
                tick.tick().await;
                let Some(host) = host.upgrade() else { return };
                host.policy_tick().await;
            }
        });
    }

    /// Spike 10: one pass of the sharing policy over every process holding
    /// cells (see `policy.rs` for the knobs).
    async fn policy_tick(self: &Arc<Self>) {
        let procs: Vec<Arc<Proc>> = {
            let mut state = self.state.lock().unwrap();
            state.assigned.retain(|p| p.is_live());
            state.assigned.clone()
        };
        let pool: Vec<Arc<Proc>> = self.state.lock().unwrap().pool.iter().cloned().collect();
        for proc in pool.iter().chain(procs.iter()) {
            if let Some(pid) = proc.bun_pid() {
                proc.meter.lock().unwrap().sample(pid);
            }
        }
        let now = Instant::now();
        for proc in procs {
            let class = proc.class.lock().unwrap().clone();
            let policy = self.policy_for(class.as_deref());
            let cells = proc.cells();
            // A process holding no cell for `proc_idle_s` is stopped.
            let idle = {
                let mut meter = proc.meter.lock().unwrap();
                if cells > 0 {
                    meter.empty_since = None;
                    false
                } else {
                    let since = *meter.empty_since.get_or_insert(now);
                    now.duration_since(since) >= Duration::from_secs(policy.proc_idle_s)
                }
            };
            if idle {
                self.policy_event(json!({ "t": "idle-process-stopped", "process": proc.id, "idle_s": policy.proc_idle_s }));
                self.kill_proc(&proc).await;
                continue;
            }
            if cells == 0 {
                continue;
            }
            // A delivery that holds the thread: its cell is quarantined, the
            // process killed.
            let stale_ms = proc
                .meter
                .lock()
                .unwrap()
                .last_stats
                .map(|at| now.duration_since(at).as_millis() as u64);
            if stale_ms.is_some_and(|ms| ms >= policy.stall_ms) {
                // The watchdog's report, if it is about this silence (it
                // names the delivery that has held the thread since).
                let quiet_since_ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .map(|d| d.as_millis() as f64)
                    .unwrap_or(0.0)
                    - stale_ms.unwrap_or(0) as f64;
                let stall = proc
                    .stall_file
                    .as_ref()
                    .and_then(|f| std::fs::read(f).ok())
                    .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
                    .filter(|s| {
                        s["at"].as_f64().unwrap_or(0.0) - s["ms"].as_f64().unwrap_or(0.0)
                            <= quiet_since_ms + 1000.0
                            && s["at"].as_f64().unwrap_or(0.0) >= quiet_since_ms
                    });
                let culprit = stall.as_ref().and_then(|s| s["slot"].as_u64());
                if culprit.is_some() || stale_ms.is_some_and(|ms| ms >= 3 * policy.stall_ms) {
                    let cell = culprit.and_then(|slot| self.slot_cell(&proc, slot));
                    if let Some(cell) = &cell {
                        self.quarantine(cell, &policy);
                    }
                    self.policy_event(json!({
                        "t": "stall-killed", "process": proc.id, "cells": cells, "culprit": cell,
                        "stale_ms": stale_ms, "stall": stall,
                    }));
                    self.kill_proc(&proc).await;
                    continue;
                }
            }
            let (rss, heap) = {
                let meter = proc.meter.lock().unwrap();
                (meter.rss_mib, meter.heap_mib)
            };
            // Memory: past the hard size the process is killed; past the
            // soft heap size, the cell that allocated most is fenced.
            let hard = if proc.solo {
                policy.solo_rss_hard_mib
            } else {
                policy.proc_rss_hard_mib
            };
            if rss >= hard as f64 {
                self.policy_event(json!({ "t": "memory-killed", "process": proc.id, "rss_mib": rss, "cells": cells, "solo": proc.solo }));
                self.kill_proc(&proc).await;
                continue;
            }
            // The memory rule (`MemoryStep` in policy.rs).
            if !proc.solo && self.memory_step(&proc, &policy, heap, rss).await {
                continue;
            }
            // CPU: throttle a cell over its share, then fence it if it stays
            // at its cap.
            if proc.solo {
                continue;
            }
            let slots: Vec<u64> = proc.meter.lock().unwrap().slots.keys().copied().collect();
            let busy = proc.meter.lock().unwrap().cpu_cores >= policy.proc_busy_cpu;
            for slot in slots {
                let cores = proc
                    .meter
                    .lock()
                    .unwrap()
                    .cell_cores(slot, Duration::from_secs(5));
                let throttle = proc.meter.lock().unwrap().throttled.get(&slot).copied();
                // Spike 11: the cell's namespace may set its own CPU knobs.
                let limits = self
                    .manifest
                    .get()
                    .zip(self.slot_cell(&proc, slot))
                    .map(|(_, cell)| self.limits_for(cell.split('/').next().unwrap_or_default()))
                    .unwrap_or_default();
                let cpu_soft = limits.cpu.unwrap_or(policy.cell_cpu_soft);
                let cpu_cap = limits.cpu_throttle.unwrap_or(policy.cell_cpu_throttle);
                let evict_s = limits.cpu_evict_s.unwrap_or(policy.cell_cpu_evict_s);
                match throttle {
                    None if busy && cores >= cpu_soft => {
                        proc.meter.lock().unwrap().throttled.insert(
                            slot,
                            Throttle {
                                since: now,
                                saturated_since: Some(now),
                                cap: cpu_cap,
                            },
                        );
                        proc.send_slot(slot, HostMessage::Throttle { cap: Some(cpu_cap) });
                        self.policy_event(json!({ "t": "throttled", "process": proc.id, "cell": self.slot_cell(&proc, slot), "cores_5s": cores, "cap": cpu_cap }));
                    }
                    Some(t) => {
                        // Still wanting more than its share: using all of it.
                        let saturated = cores >= 0.8 * t.cap;
                        let since = if saturated {
                            t.saturated_since.or(Some(now))
                        } else {
                            None
                        };
                        proc.meter.lock().unwrap().throttled.insert(
                            slot,
                            Throttle {
                                saturated_since: since,
                                ..t
                            },
                        );
                        if since
                            .is_some_and(|s| now.duration_since(s) >= Duration::from_secs(evict_s))
                        {
                            self.contain(&proc, slot, &policy, json!({ "t": "cpu-fenced", "cores_5s": cores, "throttled_s": now.duration_since(t.since).as_secs_f64() })).await;
                        } else if !saturated
                            && now.duration_since(t.since) >= Duration::from_secs(30)
                        {
                            proc.meter.lock().unwrap().throttled.remove(&slot);
                            proc.send_slot(slot, HostMessage::Throttle { cap: None });
                            self.policy_event(json!({ "t": "unthrottled", "process": proc.id, "cell": self.slot_cell(&proc, slot), "cores_5s": cores }));
                        }
                    }
                    None => {}
                }
            }
        }
    }

    /// One step of the memory rule for `proc`; `true` if it acted.
    async fn memory_step(
        self: &Arc<Self>,
        proc: &Arc<Proc>,
        policy: &Policy,
        heap: f64,
        rss: f64,
    ) -> bool {
        let now = Instant::now();
        let soft = policy.proc_heap_soft_mib as f64;
        let (step, awaiting, cooled) = {
            let meter = proc.meter.lock().unwrap();
            (
                meter.memory.clone(),
                meter.awaiting_gc,
                meter
                    .last_memory_note
                    .is_none_or(|at| now.duration_since(at) >= Duration::from_secs(30)),
            )
        };
        let ask_gc = |proc: &Proc, next: MemoryStep| {
            let mut meter = proc.meter.lock().unwrap();
            meter.awaiting_gc = true;
            meter.memory = next;
            proc.send_all(HostMessage::Gc);
        };
        match step {
            MemoryStep::Idle => {
                if heap >= soft && cooled {
                    self.policy_event(json!({ "t": "memory-check", "process": proc.id, "heap_mib": heap, "rss_mib": rss }));
                    ask_gc(proc, MemoryStep::Checking { probed: Vec::new() });
                    return true;
                }
                false
            }
            MemoryStep::Checking { probed } => {
                if awaiting {
                    return false;
                }
                if heap < soft {
                    let mut meter = proc.meter.lock().unwrap();
                    meter.memory = MemoryStep::Idle;
                    meter.attribution = None;
                    return false;
                }
                // What each cell alone keeps alive (a heap snapshot in the process).
                {
                    let mut meter = proc.meter.lock().unwrap();
                    if meter.awaiting_attribution {
                        return false;
                    }
                    if meter.attribution.is_none() {
                        meter.awaiting_attribution = true;
                        proc.send_all(HostMessage::Attribute);
                        return true;
                    }
                }
                // The cell keeping most objects alive alone, not tried yet;
                // after those the attribution lists, the one that allocated most.
                let ranked_by_heap: Vec<u64> = proc
                    .meter
                    .lock()
                    .unwrap()
                    .attribution
                    .clone()
                    .unwrap_or_default()
                    .into_iter()
                    .map(|(slot, _, _)| slot)
                    .collect();
                let attributed = ranked_by_heap
                    .iter()
                    .filter_map(|slot| self.slot_cell(proc, *slot).map(|cell| (*slot, cell, 0u64)))
                    .find(|(_, cell, _)| !probed.contains(cell));
                let candidate = attributed.or_else(|| {
                    let meter = proc.meter.lock().unwrap();
                    let window = Duration::from_secs(60);
                    let mut ranked: Vec<(u64, u64)> = meter
                        .slots
                        .keys()
                        .map(|slot| {
                            let bytes: u64 = meter.slots[slot]
                                .iter()
                                .filter(|(at, _, _)| now.duration_since(*at) <= window)
                                .map(|(_, _, b)| b)
                                .sum();
                            (*slot, bytes)
                        })
                        .collect();
                    ranked.sort_by_key(|r| std::cmp::Reverse(r.1));
                    ranked
                        .into_iter()
                        .filter_map(|(slot, bytes)| {
                            self.slot_cell(proc, slot).map(|cell| (slot, cell, bytes))
                        })
                        .find(|(_, cell, _)| !probed.contains(cell))
                });
                let Some((slot, cell, bytes)) = candidate else {
                    let mut meter = proc.meter.lock().unwrap();
                    meter.memory = MemoryStep::Idle;
                    meter.attribution = None;
                    meter.last_memory_note = Some(now);
                    drop(meter);
                    self.policy_event(json!({ "t": "memory-high-no-suspect", "process": proc.id, "heap_mib": heap, "rss_mib": rss, "probed": probed }));
                    return false;
                };
                let ex = proc
                    .routes
                    .lock()
                    .unwrap()
                    .get(&slot)
                    .and_then(std::sync::Weak::upgrade);
                self.state.lock().unwrap().probing.insert(cell.clone());
                if let Some(ex) = ex {
                    let fence = self.fence(&ex).await;
                    self.policy_event(json!({
                        "t": "memory-probe", "process": proc.id, "cell": cell, "heap_mib": heap,
                        "allocated_60s_mib": bytes as f64 / 1_048_576.0, "fence": fence,
                    }));
                }
                let mut probed = probed;
                probed.push(cell.clone());
                ask_gc(
                    proc,
                    MemoryStep::Probing {
                        cell,
                        before_mib: heap,
                        probed,
                        since: now,
                    },
                );
                true
            }
            MemoryStep::Probing {
                cell,
                before_mib,
                probed,
                since,
            } => {
                if awaiting {
                    if now.duration_since(since) > Duration::from_secs(30) {
                        proc.meter.lock().unwrap().memory = MemoryStep::Idle;
                        self.state.lock().unwrap().probing.remove(&cell);
                    }
                    return false;
                }
                let freed = before_mib - heap;
                if freed >= 32.0 {
                    self.quarantine(&cell, policy);
                    self.state.lock().unwrap().probing.remove(&cell);
                    proc.meter.lock().unwrap().memory = MemoryStep::Idle;
                    proc.meter.lock().unwrap().attribution = None;
                    self.policy_event(json!({
                        "t": "memory-fenced", "process": proc.id, "cell": cell, "heap_mib_before": before_mib,
                        "heap_mib_after": heap, "freed_mib": freed, "probes": probed.len(),
                        "detected_after_ms": now.duration_since(since).as_secs_f64() * 1000.0,
                    }));
                } else {
                    self.state.lock().unwrap().probing.remove(&cell);
                    // Not the one: it restores on its next call. Try the next.
                    self.policy_event(json!({ "t": "memory-probe-innocent", "process": proc.id, "cell": cell, "freed_mib": freed }));
                    proc.meter.lock().unwrap().memory = MemoryStep::Checking { probed };
                }
                true
            }
        }
    }

    /// The cell an executor slot of `proc` holds.
    fn slot_cell(&self, proc: &Proc, slot: u64) -> Option<String> {
        let ex = proc
            .routes
            .lock()
            .unwrap()
            .get(&slot)
            .and_then(std::sync::Weak::upgrade)?;
        let id = ex.cell_id();
        (!id.is_empty()).then_some(id)
    }

    /// How much longer the cell runs alone in a process of its own, when
    /// the sharing policy quarantined it (`cell inspect`).
    pub fn quarantined_for(&self, cell: &str) -> Option<Duration> {
        let until = self.state.lock().unwrap().quarantined.get(cell).copied()?;
        until.checked_duration_since(Instant::now())
    }

    fn quarantine(&self, cell: &str, policy: &Policy) {
        self.state.lock().unwrap().quarantined.insert(
            cell.to_string(),
            Instant::now() + Duration::from_secs(policy.quarantine_s),
        );
    }

    /// Fences one cell of a shared process (it is dropped; its next call
    /// activates it again) and quarantines it.
    async fn contain(
        self: &Arc<Self>,
        proc: &Arc<Proc>,
        slot: u64,
        policy: &Policy,
        mut event: Value,
    ) {
        let ex = proc
            .routes
            .lock()
            .unwrap()
            .get(&slot)
            .and_then(std::sync::Weak::upgrade);
        proc.meter.lock().unwrap().forget(slot);
        let Some(ex) = ex else { return };
        let cell = ex.cell_id();
        self.quarantine(&cell, policy);
        let fenced = self.fence(&ex).await;
        event["process"] = json!(proc.id);
        event["cell"] = json!(cell);
        event["fence"] = fenced;
        self.policy_event(event);
    }

    /// Kills an executor's whole process (every cell it holds dies with it).
    async fn kill_proc(self: &Arc<Self>, proc: &Arc<Proc>) -> (Option<String>, bool) {
        proc.killed_by_host.store(true, Ordering::SeqCst);
        let bun = proc.bun_pid();
        let forked_gone = match &proc.pidfd {
            // A forked executor is the template's child: kill it through its
            // pidfd and wait until it is gone (the template reaps it).
            Some(pidfd) => Some(template::kill_and_wait(pidfd, Duration::from_secs(10)).await),
            None => {
                // SAFETY: signalling our own sandbox's PID 1; its namespace dies with it.
                unsafe { libc::kill(proc.pid, libc::SIGKILL) };
                None
            }
        };
        let child = proc.child.lock().unwrap().take();
        let status = match child {
            Some(mut child) => tokio::time::timeout(Duration::from_secs(10), child.wait())
                .await
                .ok()
                .and_then(Result::ok)
                .map(|s| format!("{s}")),
            None => None,
        };
        let gone = forked_gone
            .unwrap_or_else(|| bun.is_none_or(|pid| !Path::new(&format!("/proc/{pid}")).exists()));
        proc.dead.store(true, Ordering::SeqCst);
        if let Some(view) = proc.view.lock().unwrap().as_mut() {
            view.destroy();
        }
        if let Some(slot) = &proc.slot_dir {
            let _ = std::fs::remove_dir_all(slot);
        }
        (status, gone)
    }

    /// The cell's live executor, activating one if needed: capture whatever
    /// the last executor committed, assign a warm executor, mount the cell,
    /// let the shim open it, unmount, then run the factory.
    pub async fn activate(self: &Arc<Self>, cell: &Arc<Cell>) -> Result<Arc<Executor>> {
        let mut active = cell.active.lock().await;
        if cell.is_closed() {
            bail!("the host no longer holds {}", cell.id);
        }
        if let Some(ex) = active.as_ref() {
            if ex.is_live() {
                return Ok(ex.clone());
            }
        }
        let started = Instant::now();
        let recovered = if self.cfg.external_storage {
            // The owner restored the file and captures whatever the last
            // executor committed on its own schedule.
            0
        } else {
            cell.replicator
                .durable()
                .await
                .map_err(|e| anyhow!("recovery capture: {e}"))?
        };
        let recovered_ms = started.elapsed().as_secs_f64() * 1000.0;
        let (ex, from_pool, slot) = self.take_warm(cell).await?;
        let assigned = Instant::now();
        *ex.view_slot.lock().unwrap() = Some(slot);
        *ex.gate.lock().unwrap() = GateState::default();
        *ex.cell.lock().unwrap() = Some(cell.clone());
        let proc = ex.proc.clone();
        if let Some(view) = proc.view.lock().unwrap().as_mut() {
            view.assign(slot, &cell.dir)?;
        }
        let (scope, epoch) = match cell.owner.lock().unwrap().clone() {
            Some((scope, epoch)) => (Some(scope), Some(epoch)),
            None => (None, None),
        };
        let mut env: std::collections::BTreeMap<String, Value> = match self.bindings.get() {
            Some(Value::Object(bindings)) => bindings.clone().into_iter().collect(),
            _ => std::collections::BTreeMap::new(),
        };
        let mut release = None;
        let mut databases = None;
        let mut object_stores = None;
        if let Some(manifest) = self.manifest.get() {
            // Spike 11: the configuration modules' values for this
            // environment, the release, and what the cell's namespace grants.
            for (name, value) in &manifest.config {
                env.insert(name.clone(), value.clone());
            }
            // The secrets its namespace gives it, as values (a secret the
            // environment has not set is absent).
            let opened = self.secrets();
            for name in manifest
                .policy(&cell.cell)
                .map(|p| p.secrets.clone())
                .unwrap_or_default()
            {
                if let Some(value) = opened.get(&name) {
                    env.insert(name, Value::String(value.to_string()));
                }
            }
            release =
                serde_json::from_value::<crate::protocol::ReleaseRef>(manifest.release_value())
                    .ok();
            let mut grants = std::collections::BTreeMap::new();
            for name in manifest.databases_for(&cell.cell) {
                // The cell's identity on the host's database socket: the
                // host authenticates to the database itself.
                let token = format!(
                    "cell-{:016x}{:016x}",
                    rand::random::<u64>(),
                    rand::random::<u64>()
                );
                self.db_grants
                    .lock()
                    .unwrap()
                    .insert(token.clone(), (Arc::downgrade(&ex), name.clone()));
                grants.insert(
                    name.clone(),
                    crate::protocol::DatabaseGrant {
                        username: token.clone(),
                        password: token,
                        database: name,
                    },
                );
            }
            databases = Some(grants);
            let secrets = self.secrets();
            let mut stores = std::collections::BTreeMap::new();
            for name in manifest.object_stores_for(&cell.cell) {
                let Some(entry) = manifest.object_stores.get(&name) else {
                    continue;
                };
                let resolved = entry.for_process(&secrets);
                match resolved {
                    Ok(value) => {
                        stores.insert(name, value);
                    }
                    Err(error) => eprintln!("  object store {name}: {}", error.message),
                }
            }
            object_stores = Some(stores);
        }
        ex.send(HostMessage::Assign {
            cell: cell.cell.clone(),
            // The key as the application knows it.
            key: cell
                .key
                .strip_prefix(self.key_prefix())
                .unwrap_or(&cell.key)
                .to_string(),
            db_path: format!("{}/{}", ex.data_path(), self.cfg.db_file),
            guard_path: self.cfg.guard_in_sandbox.clone(),
            // sqlite-vec beside the guard, for a type that asks for it.
            vec_path: self
                .manifest
                .get()
                .and_then(|manifest| manifest.cells.get(&cell.cell))
                .is_some_and(|entry| entry.sqlite_vec)
                .then(|| {
                    self.cfg
                        .guard_in_sandbox
                        .replace("libcellguard", "libcellvec")
                }),
            // Spike 13: the namespace's per-cell storage quota (live overrides
            // apply at the cell's next activation).
            storage_mib: self.limits_for(&cell.cell).storage_mi_b,
            scope,
            epoch,
            env: (!env.is_empty()).then_some(env),
            release,
            databases,
            object_stores,
            storage: cell.storage.lock().unwrap().clone(),
            seed: cell
                .seed
                .lock()
                .unwrap()
                .take()
                .map(|file| format!("{}/{file}", ex.data_path())),
            pages: cell.paged().map(|page_size| crate::protocol::AssignPages {
                pager_path: self
                    .cfg
                    .guard_in_sandbox
                    .replace("libcellguard", "libcellpager"),
                socket: format!("{}/{PAGE_SOCKET}", ex.data_path()),
                page_size,
            }),
        });
        let opened = ex.lifecycle("opened", Duration::from_secs(15)).await;
        let opened_ms = assigned.elapsed().as_secs_f64() * 1000.0;
        if let Some(view) = proc.view.lock().unwrap().as_mut() {
            view.revoke(slot)?;
        }
        let opened = opened?;
        ex.send(HostMessage::Revoked);
        // A catch-up runs migrations and housekeeping before it answers.
        let active_within = if cell.catching_up() {
            Duration::from_secs(
                std::env::var("INKIBRA_CELL_CATCH_UP_S")
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(900),
            )
        } else {
            Duration::from_secs(15)
        };
        let factory = ex.lifecycle("active", active_within).await?;
        let outcome = factory.get("storage").filter(|v| !v.is_null()).cloned();
        *cell.storage_outcome.lock().unwrap() = outcome.clone();
        // A cell the process refused to serve (it is not at the head) did
        // not run its factory: the activation fails with the reason.
        if let Some(refused) = outcome
            .as_ref()
            .filter(|o| o["ok"] == json!(false) && !cell.catching_up())
        {
            bail!(
                "{}: {}",
                refused["code"].as_str().unwrap_or("MIGRATION_REQUIRED"),
                refused["message"]
                    .as_str()
                    .unwrap_or("the cell's storage is not at the head")
            );
        }
        {
            let mut gate = ex.gate.lock().unwrap();
            gate.baseline = factory["baseline"].as_i64();
            gate.runtime = NEXT_RUNTIME.fetch_add(1, Ordering::SeqCst);
        }
        let activation_ms = assigned.elapsed().as_secs_f64() * 1000.0;
        self.activations.lock().unwrap().push(json!({
            "executor": ex.eid,
            "process": proc.id,
            "cells_in_process": proc.cells(),
            "cell": cell.id,
            "from_pool": from_pool,
            "recovered_txid": recovered,
            "recovery_capture_ms": recovered_ms,
            "open_ms": opened_ms,
            "activation_ms": activation_ms,
            "factory_ms": factory["factoryMs"],
            "journal_mode": opened["journalMode"],
            "sqlite": opened["sqlite"],
        }));
        *active = Some(ex.clone());
        Ok(ex)
    }

    // ---- the output gate ---------------------------------------------------

    /// Waits until the executor's writes before `fingerprint` are durable,
    /// then (with several hosts) confirms this host still owns the cell.
    async fn gate(
        &self,
        ex: &Executor,
        channel: &'static str,
        ticket: &Value,
    ) -> Result<u64, WireError> {
        let cell = ex.cell.lock().unwrap().clone();
        let Some(cell) = cell else {
            // No database yet (an import-time fetch): nothing to wait for.
            return Ok(0);
        };
        // One lock: two in the expression below would hold the first.
        let (baseline, runtime) = {
            let gate = ex.gate.lock().unwrap();
            (gate.baseline, gate.runtime)
        };
        let ticket = OutputTicket {
            channel,
            fingerprint: ticket["fingerprint"].as_i64(),
            start: ticket["start"].as_i64(),
            baseline,
            chain: ticket["chain"].as_str().map(str::to_string),
            wrote: ticket["wrote"].as_bool(),
            runtime,
        };
        let txid = if self.cfg.external_storage {
            if !ex.is_live() || cell.is_closed() {
                return Err(WireError::new(
                    ErrorCode::Fenced,
                    "the executor was fenced; the output was not sent",
                ));
            }
            0
        } else {
            self.durable(ex, &cell, ticket.fingerprint).await?
        };
        if let Some(authority) = self.authority.get() {
            authority.confirm(&cell.id, &ticket).await?;
        }
        Ok(txid)
    }

    async fn durable(
        &self,
        ex: &Executor,
        cell: &Cell,
        fingerprint: Option<i64>,
    ) -> Result<u64, WireError> {
        let deadline = Instant::now() + self.cfg.gate_timeout;
        let mut last_error;
        loop {
            if !ex.is_live() || cell.is_closed() {
                return Err(WireError::new(
                    ErrorCode::Fenced,
                    "the executor was fenced; the output was not sent",
                ));
            }
            if let Some(fp) = fingerprint {
                let gate = ex.gate.lock().unwrap();
                if gate.last_fingerprint == Some(fp) {
                    return Ok(gate.last_txid);
                }
            }
            match cell.replicator.durable().await {
                Ok(txid) => {
                    let mut gate = ex.gate.lock().unwrap();
                    gate.last_fingerprint = fingerprint;
                    gate.last_txid = txid;
                    return Ok(txid);
                }
                Err(error) => last_error = error,
            }
            if Instant::now() >= deadline {
                return Err(WireError::new(
                    ErrorCode::OutputGate,
                    format!("the write before this output could not be made durable within {:?}: {last_error}", self.cfg.gate_timeout),
                ));
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// The release decision: ordered against `fence` by the same lock.
    fn decide(
        &self,
        ex: &Executor,
        kind: &'static str,
        txid: u64,
        ids: Vec<i64>,
        requested_us: f64,
    ) -> Result<(u64, Stamp), WireError> {
        let fence = ex.fence.read().unwrap();
        if fence.is_some() || ex.dead.load(Ordering::SeqCst) {
            return Err(WireError::new(
                ErrorCode::Fenced,
                "the executor was fenced; the output was not sent",
            ));
        }
        let cell = ex.cell_id();
        // The app process is no cell: it has no ownership to stamp its outputs with.
        let stamp = match self.authority.get() {
            Some(authority) if ex.sandboxed => authority.stamp(&cell)?,
            _ => Stamp::default(),
        };
        let seq = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        let release = Release {
            seq,
            executor: ex.eid,
            cell,
            kind,
            txid,
            requested_us,
            decided_us: now_us(),
            ids,
            node: stamp.node.clone(),
            epoch: stamp.epoch,
            in_flight: ex.in_flight.load(Ordering::SeqCst),
        };
        if let Some(file) = self.release_file.lock().unwrap().as_mut() {
            let mut line = serde_json::to_vec(&release).expect("a release serializes");
            line.push(b'\n');
            let _ = file.write_all(&line);
        }
        self.releases.lock().unwrap().push(release);
        Ok((seq, stamp))
    }

    async fn handle_fetch(
        self: Arc<Self>,
        ex: Arc<Executor>,
        message: Value,
        upload: Option<UploadStream>,
    ) {
        let id = message["id"].clone();
        // A request to another deployment's app on this fleet whose body is
        // to stream back: its response goes out as it arrives.
        // So is one to something the node provides (a static asset). An
        // object store operation is not: it is checked against the grant and
        // waits at the gate (`objects_request`), streamed or not.
        let to_service = message["service"].is_string() && self.local_services.get().is_some();
        let to_node = message["node"].is_string()
            && message["node"].as_str() != Some("objects")
            && self.node_services.get().is_some();
        if message["stream"] == json!(true) && (to_service || to_node) {
            ex.fetches_in_gate.fetch_add(1, Ordering::SeqCst);
            let opened = async {
                let request: WireRequest = serde_json::from_value(message["request"].clone())
                    .map_err(|e| WireError::new(ErrorCode::Application, e.to_string()))?;
                if to_service {
                    return self
                        .service_fetch_stream(
                            &ex,
                            message["service"].as_str().unwrap_or_default(),
                            request,
                            upload,
                            &message,
                        )
                        .await;
                }
                let node = self.node_services.get().expect("checked above");
                let path = request
                    .url
                    .split("://")
                    .nth(1)
                    .and_then(|rest| rest.find('/').map(|slash| rest[slash..].to_string()))
                    .unwrap_or_else(|| "/".into());
                let body = match upload {
                    Some(parts) => RequestBody::Streaming(parts).whole().await?,
                    None => request.body_bytes().into(),
                };
                node.request_stream(
                    message["node"].as_str().unwrap_or_default(),
                    &request.method,
                    &path,
                    request.headers.clone(),
                    body,
                )
                .await
            }
            .await;
            ex.fetches_in_gate.fetch_sub(1, Ordering::SeqCst);
            let wire = wire_id(&id);
            match opened {
                Err(error) => ex.send(HostMessage::FetchResult {
                    id: wire,
                    outcome: FetchOutcome::from_result(Err(error)),
                }),
                Ok((status, headers, body)) => {
                    ex.send(HostMessage::FetchResult {
                        id: wire,
                        outcome: FetchOutcome::Ok {
                            ok: True,
                            response: http::WireResponse {
                                status,
                                headers,
                                body: String::new(),
                            },
                            stream: true,
                        },
                    });
                    send_body(&ex, wire, body).await;
                }
            }
            return;
        }
        let requested_us = now_us();
        ex.fetches_in_gate.fetch_add(1, Ordering::SeqCst);
        let result = async {
            let mut request: WireRequest = serde_json::from_value(message["request"].clone())
                .map_err(|e| WireError::new(ErrorCode::Application, e.to_string()))?;
            // A body that followed the request, where it cannot go on as it
            // arrives: gathered whole first.
            if let Some(parts) = upload {
                let whole = RequestBody::Streaming(parts).whole().await?;
                request.body = Some(base64::Engine::encode(
                    &base64::engine::general_purpose::STANDARD,
                    &whole,
                ));
            }
            // An object store operation: carried out by the node, with the
            // store's credentials the node alone holds, and an output as the
            // fetch it replaces was (it waits at the gate).
            if message["node"].as_str() == Some("objects") {
                return self
                    .objects_request(&ex, &request, &message, requested_us)
                    .await;
            }
            // Something the node provides: a computation on the node, not
            // an output (nothing leaves, so nothing waits at the gate).
            if let Some(service) = message["node"].as_str() {
                let node = self.node_services.get().ok_or_else(|| {
                    WireError::new(
                        ErrorCode::Capability,
                        format!("this node provides no {service}"),
                    )
                })?;
                let path = request
                    .url
                    .split("://")
                    .nth(1)
                    .and_then(|rest| rest.find('/').map(|slash| rest[slash..].to_string()))
                    .unwrap_or_else(|| "/".into());
                let (status, headers, body) = node
                    .request(
                        service,
                        &request.method,
                        &path,
                        request.headers.clone(),
                        request.body_bytes().into(),
                    )
                    .await?;
                return Ok(http::WireResponse {
                    status,
                    headers,
                    body: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &body),
                });
            }
            // Spike 11: a request to another deployment's app process.
            if let Some(service) = message["service"].as_str() {
                return self.service_fetch(&ex, service, request, &message).await;
            }
            // Spike 11: the cell's namespace says where it may send.
            let authority = request
                .url
                .split("://")
                .nth(1)
                .unwrap_or("")
                .split(['/', '?'])
                .next()
                .unwrap_or("")
                .to_string();
            // And the address its name resolves to says whether a node may
            // reach it at all (egress.rs): the request then goes to that address.
            let mut resolved = None;
            if let (Some(manifest), Some(class)) = (self.manifest.get(), Host::class_of(&ex)) {
                let named = manifest.check_outbound(&class, &authority)?;
                if !http::rewritten(&request.url) {
                    let (name, port) = crate::manifest::split_address(&authority);
                    let port = port.unwrap_or(if request.url.starts_with("https://") {
                        443
                    } else {
                        80
                    });
                    resolved = Some(
                        crate::egress::destination(&name, port, named)
                            .await
                            .map_err(|why| {
                                WireError::new(ErrorCode::Capability, format!("outbound: {why}"))
                            })?,
                    );
                }
            }
            self.check_effects("fetch", Some(&authority))?;
            let txid = self.gate(&ex, "fetch", &message["ticket"]).await?;
            let mut ids: Vec<i64> = request
                .url
                .split_once('?')
                .and_then(|(_, q)| query_id(q))
                .into_iter()
                .collect();
            if request.url.ends_with("/v1/responses") {
                if let Ok(body) = serde_json::from_slice::<Value>(&request.body_bytes()) {
                    ids.extend(body["input"].as_str().and_then(|s| s.parse::<i64>().ok()));
                }
            }
            let (seq, stamp) = self.decide(&ex, "fetch", txid, ids, requested_us)?;
            if message["open"] == json!(true) {
                // The cell sends it, on a connection of its own that this
                // host carries and gates: here it is admitted and recorded
                // as the request it is, and told what it is to carry.
                let mut headers = vec![
                    ("x-cell-release".to_string(), seq.to_string()),
                    ("x-cell-executor".to_string(), ex.eid.to_string()),
                    ("x-cell-node".to_string(), stamp.node),
                ];
                if let Some(to) = http::rewritten_to(&request.url) {
                    let rest = to.split("://").nth(1).unwrap_or("");
                    let authority = rest.split(['/', '?']).next().unwrap_or("");
                    let (name, port) = crate::manifest::split_address(authority);
                    let port = port.unwrap_or(if to.starts_with("https://") { 443 } else { 80 });
                    ex.rewrites.lock().unwrap().insert(format!("{name}:{port}"));
                    headers.push(("x-cell-rewritten".to_string(), to));
                }
                return Ok(http::WireResponse {
                    status: 0,
                    headers,
                    body: String::new(),
                });
            }
            http::send_to(
                &request,
                &[
                    ("x-cell-release", seq.to_string()),
                    ("x-cell-executor", ex.eid.to_string()),
                    ("x-cell-node", stamp.node),
                ],
                resolved,
            )
            .await
            .map_err(|e| WireError::new(ErrorCode::Application, format!("{e:#}")))
        }
        .await;
        ex.fetches_in_gate.fetch_sub(1, Ordering::SeqCst);
        ex.send(HostMessage::FetchResult {
            id: wire_id(&id),
            outcome: FetchOutcome::from_result(result),
        });
    }

    /// Spike 8: opens a TCP connection for the executor (`connect()`), once
    /// the gate releases it: opening one is an output, as a fetch is.
    async fn handle_socket_open(self: Arc<Self>, ex: Arc<Executor>, message: Value) {
        let id = message["id"].clone();
        let requested_us = now_us();
        let opened = async {
            let address = message["address"].as_str().unwrap_or_default().to_string();
            // A port of the cell's own container (`getTcpPort(port).connect()`,
            // and a WebSocket to it): the node dials the container, which is
            // the cell's to reach whatever its namespace's outbound hosts.
            if let Some(port) = message["container"].as_u64() {
                self.check_effects("container", None)?;
                let txid = self.gate(&ex, "fetch", &message["ticket"]).await?;
                self.decide(&ex, "container", txid, Vec::new(), requested_us)?;
                let refused = |why: String| {
                    WireError::new(
                        ErrorCode::Application,
                        format!("The container is not listening on port {port}: {why}"),
                    )
                };
                let dial = self
                    .container_address(&ex, port)
                    .await
                    .map_err(|error| refused(error.message))?;
                let stream = tokio::time::timeout(
                    Duration::from_secs(10),
                    tokio::net::TcpStream::connect(&dial),
                )
                .await
                .map_err(|_| refused("timed out".into()))?
                .map_err(|e| refused(e.to_string()))?;
                let _ = stream.set_nodelay(true);
                return Ok::<Carried, WireError>(Box::new(stream));
            }
            // A service of the node's (`ai`): the node connects; nothing
            // leaves the node, and opening it is an output, as a fetch is.
            if let Some(service) = message["node"].as_str() {
                self.check_effects("socket", None)?;
                let txid = self.gate(&ex, "fetch", &message["ticket"]).await?;
                self.decide(&ex, "socket", txid, Vec::new(), requested_us)?;
                let node = self.node_services.get().ok_or_else(|| {
                    WireError::new(
                        ErrorCode::Capability,
                        format!("connect: this process reaches no service of the node ({service})"),
                    )
                })?;
                return node.connect(service).await;
            }
            // Spike 11: the cell's namespace says where it may connect.
            let mut resolved = None;
            // (Where the operator routed one of its requests is the operator's choice.)
            let routed =
                ex.rewrites.lock().unwrap().contains(&address) || http::rewrite_target(&address);
            if let (false, Some(manifest), Some(class)) =
                (routed, self.manifest.get(), Host::class_of(&ex))
            {
                let named = manifest.check_outbound(&class, &address)?;
                let (name, port) = crate::manifest::split_address(&address);
                let port = port.ok_or_else(|| {
                    WireError::new(
                        ErrorCode::Application,
                        format!("connect {address}: an address names its port"),
                    )
                })?;
                resolved = Some(
                    crate::egress::destination(&name, port, named)
                        .await
                        .map_err(|why| {
                            WireError::new(ErrorCode::Capability, format!("outbound: {why}"))
                        })?,
                );
            }
            self.check_effects("socket", Some(&address))?;
            let txid = self.gate(&ex, "fetch", &message["ticket"]).await?;
            self.decide(&ex, "socket", txid, Vec::new(), requested_us)?;
            let connecting = async {
                match resolved {
                    Some(checked) => tokio::net::TcpStream::connect(checked).await,
                    None => tokio::net::TcpStream::connect(&address).await,
                }
            };
            let stream = tokio::time::timeout(Duration::from_secs(10), connecting)
                .await
                .map_err(|_| {
                    WireError::new(
                        ErrorCode::Application,
                        format!("connect {address}: timed out"),
                    )
                })?
                .map_err(|e| {
                    WireError::new(ErrorCode::Application, format!("connect {address}: {e}"))
                })?;
            let _ = stream.set_nodelay(true);
            Ok::<Carried, WireError>(Box::new(stream))
        }
        .await;
        let stream = match opened {
            Ok(stream) => stream,
            Err(error) => {
                ex.send(HostMessage::SocketResult {
                    id: wire_id(&id),
                    ok: false,
                    sid: None,
                    error: Some(error),
                });
                return;
            }
        };
        let sid = NEXT_SOCKET.fetch_add(1, Ordering::SeqCst);
        let websocket = message["websocket"] == json!(true);
        if message["direct"] == json!(true) {
            let made = self.direct_socket(&ex, sid, stream, websocket);
            ex.send(match made {
                Ok(()) => HostMessage::SocketResult {
                    id: wire_id(&id),
                    ok: true,
                    sid: Some(sid),
                    error: None,
                },
                Err(error) => HostMessage::SocketResult {
                    id: wire_id(&id),
                    ok: false,
                    sid: None,
                    error: Some(error),
                },
            });
            return;
        }
        let (mut read, mut write) = tokio::io::split(stream);
        let (writes, mut queue) = mpsc::unbounded_channel::<(Value, Vec<u8>, Value)>();
        let reading = ex.clone();
        let reader = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let mut buffer = vec![0u8; 64 * 1024];
            let end = loop {
                match read.read(&mut buffer).await {
                    Ok(0) => break None,
                    Ok(n) => reading.send(HostMessage::SocketData {
                        sid,
                        data: base64::Engine::encode(
                            &base64::engine::general_purpose::STANDARD,
                            &buffer[..n],
                        ),
                    }),
                    Err(e) => break Some(e.to_string()),
                }
            };
            reading.send(HostMessage::SocketEnd { sid, error: end });
        });
        ex.sockets.lock().unwrap().insert(
            sid,
            SocketSlot {
                writes,
                reader,
                websocket,
            },
        );
        // Each chunk passes the gate, then is written, in the order queued.
        let host = self.clone();
        let writer = ex.clone();
        tokio::spawn(async move {
            while let Some(first) = queue.recv().await {
                // Every write waiting now. Each is held until the cell's
                // storage is durable up to its own ticket, and a proof costs
                // a replication round, so the newest ticket is proven first:
                // it covers the ones before it, which then pass at once.
                // (Left to their own order, each new position a writing cell
                // sends from would wait a round of its own, and a cell that
                // writes faster than a round falls behind without bound.)
                let mut waiting = vec![first];
                while let Ok(next) = queue.try_recv() {
                    waiting.push(next);
                }
                if waiting.len() > 1 {
                    let newest = waiting[waiting.len() - 1].2.clone();
                    let _ = host.gate(&writer, "fetch", &newest).await;
                }
                let mut closed = false;
                for (request, data, ticket) in waiting {
                    if closed {
                        writer.send(HostMessage::SocketResult {
                            id: wire_id(&request),
                            ok: false,
                            sid: None,
                            error: Some(WireError::new(
                                ErrorCode::Application,
                                "the socket is closed",
                            )),
                        });
                        continue;
                    }
                    let requested_us = now_us();
                    let written = async {
                        let txid = host.gate(&writer, "fetch", &ticket).await?;
                        host.decide(&writer, "socket", txid, Vec::new(), requested_us)?;
                        write.write_all(&data).await.map_err(|e| {
                            WireError::new(ErrorCode::Application, format!("socket write: {e}"))
                        })
                    }
                    .await;
                    let failed = written.is_err();
                    writer.send(match written {
                        Ok(()) => HostMessage::SocketResult {
                            id: wire_id(&request),
                            ok: true,
                            sid: None,
                            error: None,
                        },
                        Err(error) => HostMessage::SocketResult {
                            id: wire_id(&request),
                            ok: false,
                            sid: None,
                            error: Some(error),
                        },
                    });
                    if failed {
                        writer.sockets.lock().unwrap().remove(&sid);
                        closed = true;
                    }
                }
                if closed {
                    break;
                }
            }
        });
        ex.send(HostMessage::SocketResult {
            id: wire_id(&id),
            ok: true,
            sid: Some(sid),
            error: None,
        });
    }

    /// A cell's connection its runtime holds itself: a socket beside the
    /// executor's channel that takes one connection and carries it to
    /// `upstream`. What the peer sends goes straight in (the process
    /// delivers it through the cell's input gate). What the cell writes is
    /// its output: each batch that arrives waits for the cell's write
    /// position at that moment to be durable, which the executor names
    /// when asked, as it does for a database session's bytes. That moment
    /// is after the write was made, so a batch can wait for more than it
    /// must, never less.
    fn direct_socket(
        self: &Arc<Self>,
        ex: &Arc<Executor>,
        sid: u64,
        upstream: Carried,
        websocket: bool,
    ) -> Result<(), WireError> {
        if std::env::var("INKIBRA_CELL_DIRECT_SOCKETS").as_deref() == Ok("0") {
            return Err(WireError::new(
                ErrorCode::Capability,
                "direct sockets are off on this node",
            ));
        }
        let dir = ex
            .proc
            .slot_dir
            .as_ref()
            .map(|slot| slot.join("sock"))
            .or_else(|| {
                ex.proc
                    .stall_file
                    .as_ref()
                    .and_then(|file| file.parent().map(Path::to_path_buf))
            })
            .ok_or_else(|| {
                WireError::new(
                    ErrorCode::Capability,
                    "this process has no place for a socket of its own",
                )
            })?;
        let file = dir.join(format!("direct-{sid}.sock"));
        let listener = crate::ns::bind_unix(&file).map_err(|error| {
            WireError::new(
                ErrorCode::Application,
                format!("a socket for the connection: {error}"),
            )
        })?;
        let (host, writer) = (self.clone(), ex.clone());
        let carrying = tokio::spawn(async move {
            use tokio::io::AsyncReadExt;
            let accepted = tokio::time::timeout(Duration::from_secs(30), listener.accept()).await;
            let _ = std::fs::remove_file(&file);
            let Ok(Ok((client, _))) = accepted else {
                writer.sockets.lock().unwrap().remove(&sid);
                return;
            };
            let (mut from_cell, mut to_cell) = client.into_split();
            let (mut from_peer, mut to_peer) = tokio::io::split(upstream);
            let failed = tokio::sync::Notify::new();
            let inward = async {
                let _ = tokio::io::copy(&mut from_peer, &mut to_cell).await;
                let _ = to_cell.shutdown().await;
            };
            let outward = async {
                let mut buffer = vec![0u8; 256 * 1024];
                loop {
                    let n = match from_cell.read(&mut buffer).await {
                        Ok(0) | Err(_) => break,
                        Ok(n) => n,
                    };
                    let requested_us = now_us();
                    let released = async {
                        let ticket = host.request_ticket(&writer).await?;
                        let txid = host.gate(&writer, "fetch", &ticket).await?;
                        host.decide(&writer, "socket", txid, Vec::new(), requested_us)
                    }
                    .await;
                    if released.is_err() || to_peer.write_all(&buffer[..n]).await.is_err() {
                        // Not sent: the connection ends, both ways.
                        failed.notify_one();
                        return;
                    }
                }
                let _ = to_peer.shutdown().await;
            };
            tokio::select! {
                _ = async { tokio::join!(inward, outward) } => {}
                () = failed.notified() => {}
            }
            writer.sockets.lock().unwrap().remove(&sid);
        });
        // (Nothing is queued for it: its writes do not come as messages.)
        let (writes, _) = mpsc::unbounded_channel::<(Value, Vec<u8>, Value)>();
        ex.sockets.lock().unwrap().insert(
            sid,
            SocketSlot {
                writes,
                reader: carrying,
                websocket,
            },
        );
        Ok(())
    }

    async fn handle_output(&self, ex: &Executor, message: Value) {
        let id = message["id"].as_u64().unwrap_or(0);
        let requested_us = now_us();
        let is_frame = message["t"] == "frame";
        let payload = if is_frame {
            message["data"].clone()
        } else {
            message["value"].clone()
        };
        let channel = if is_frame { "frame" } else { "response" };
        let (baseline, runtime) = {
            let gate = ex.gate.lock().unwrap();
            (gate.baseline, gate.runtime)
        };
        let ticket = OutputTicket {
            channel,
            fingerprint: message["ticket"]["fingerprint"].as_i64(),
            start: message["ticket"]["start"].as_i64(),
            baseline,
            chain: message["ticket"]["chain"].as_str().map(str::to_string),
            wrote: message["ticket"]["wrote"].as_bool(),
            runtime,
        };
        // An external owner gates a successful answer (and the frames it
        // carries) on the request's own ticket once the host hands it back,
        // as celld does for its V8 engine. A failure is still gated here.
        let deferred = self.cfg.external_storage && (is_frame || message["ok"] == json!(true));
        let gated = if deferred {
            self.decide(
                ex,
                if is_frame { "frame" } else { "result" },
                0,
                ids_in(&payload),
                requested_us,
            )
            .map(|(seq, stamp)| (seq, 0, stamp))
        } else {
            self.gated_decision(
                ex,
                channel,
                &message["ticket"],
                is_frame,
                &payload,
                requested_us,
            )
            .await
        };
        let waiter = ex.invokes.lock().unwrap().get(&id).cloned();
        let Some(waiter) = waiter else { return };
        if is_frame {
            let _ = waiter.send(Output::Frame {
                data: payload,
                gated,
            });
        } else {
            let error = serde_json::from_value(message["error"].clone()).ok();
            let ok = message["ok"].as_bool() == Some(true);
            let _ = waiter.send(Output::Result {
                ok,
                value: payload,
                error,
                gated,
                ticket,
            });
            ex.invokes.lock().unwrap().remove(&id);
        }
    }

    async fn gated_decision(
        &self,
        ex: &Executor,
        channel: &'static str,
        ticket: &Value,
        is_frame: bool,
        payload: &Value,
        requested_us: f64,
    ) -> Result<(u64, u64, Stamp), WireError> {
        match self.gate(ex, channel, ticket).await {
            Ok(txid) => self
                .decide(
                    ex,
                    if is_frame { "frame" } else { "result" },
                    txid,
                    ids_in(payload),
                    requested_us,
                )
                .map(|(seq, stamp)| (seq, txid, stamp)),
            Err(error) => Err(error),
        }
    }

    async fn invoke(
        &self,
        ex: &Executor,
        method: &str,
        args: Value,
        chain: &Chain,
    ) -> Result<Invoked, WireError> {
        let id = NEXT_INVOKE.fetch_add(1, Ordering::SeqCst);
        let (tx, mut rx) = mpsc::unbounded_channel();
        ex.invokes.lock().unwrap().insert(id, tx);
        let now = ex.in_flight.fetch_add(1, Ordering::SeqCst) + 1;
        ex.max_in_flight.fetch_max(now, Ordering::SeqCst);
        struct InFlight<'a>(&'a AtomicUsize);
        impl Drop for InFlight<'_> {
            fn drop(&mut self) {
                self.0.fetch_sub(1, Ordering::SeqCst);
            }
        }
        let _in_flight = InFlight(&ex.in_flight);
        let args = match args {
            Value::Array(items) => items,
            Value::Null => Vec::new(),
            other => vec![other],
        };
        ex.send(HostMessage::Invoke {
            id,
            method: method.to_string(),
            args,
            chain: chain.clone(),
        });
        let mut frames = Vec::new();
        loop {
            match rx.recv().await {
                Some(Output::Frame { data, gated }) => {
                    let (release, txid, stamp) = gated?;
                    frames.push(
                        json!({ "data": data, "release": release, "txid": txid, "epoch": stamp.epoch, "t_us": now_us() }),
                    );
                }
                Some(Output::Result {
                    ok,
                    value,
                    error,
                    gated,
                    ticket,
                }) => {
                    let (release, txid, stamp) = gated?;
                    return if ok {
                        Ok(Invoked {
                            value,
                            release,
                            txid,
                            frames,
                            node: stamp.node,
                            epoch: stamp.epoch,
                            ticket: self.cfg.external_storage.then_some(ticket),
                        })
                    } else {
                        Err(error
                            .unwrap_or_else(|| WireError::new(ErrorCode::Application, "failed")))
                    };
                }
                None => {
                    return Err(WireError::new(
                        ErrorCode::Fenced,
                        "the executor stopped before it replied",
                    ))
                }
            }
        }
    }

    // ---- calls -------------------------------------------------------------

    /// One operation on the cell's container. Starting, stopping,
    /// signalling and reaching it are outputs: they wait at the gate, so a
    /// container is never told of a write that was not kept. Asking after
    /// it (`status`, `monitor`) is not.
    /// The executor's cell's container: its scope, its class, its type's
    /// entry and the node's containers.
    #[allow(clippy::type_complexity)]
    fn container_of(
        &self,
        ex: &Arc<Executor>,
    ) -> Result<
        (
            String,
            String,
            &crate::manifest::ContainerEntry,
            &Arc<dyn Containers>,
        ),
        WireError,
    > {
        let cell = ex.cell.lock().unwrap().clone().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "a container belongs to a cell")
        })?;
        let manifest = self.manifest.get().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "this release declares no containers")
        })?;
        let container = manifest
            .cells
            .get(&cell.cell)
            .and_then(|entry| entry.container.as_ref())
            .ok_or_else(|| {
                WireError::new(
                    ErrorCode::Capability,
                    format!("{} declares no container", cell.cell),
                )
            })?;
        let containers = self
            .containers
            .get()
            .ok_or_else(|| WireError::new(ErrorCode::Capability, "this node runs no containers"))?;
        let scope = cell
            .owner
            .lock()
            .unwrap()
            .as_ref()
            .map(|(scope, _)| scope.clone())
            .unwrap_or_else(|| format!("{}:{}", cell.cell, cell.key));
        let class = format!("{}:{}", manifest.deployment, cell.cell);
        Ok((scope, class, container, containers))
    }

    /// A pack operation's arguments with its `store` resolved here: the cell
    /// names one of the object stores its namespace grants, and the host
    /// gives the node that grant's settings, with its secrets, and its id
    /// (`<deployment>/<store>`). Nothing of a store's settings comes from
    /// the cell's process.
    fn pack_store_args(&self, ex: &Arc<Executor>, args: &Value) -> Result<Value, WireError> {
        let mut args = args.clone();
        let Some(store) = args.get("store").cloned() else {
            return Ok(args);
        };
        let name = store.as_str().ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                "a pack store is named by its object store binding",
            )
        })?;
        let cell = ex.cell.lock().unwrap().clone().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "a container belongs to a cell")
        })?;
        let manifest = self.manifest.get().ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                "this release declares no object stores",
            )
        })?;
        let not_granted = || {
            WireError::new(
                ErrorCode::Capability,
                format!("object store {name}: this cell's namespace does not grant it"),
            )
        };
        if !manifest
            .object_stores_for(&cell.cell)
            .iter()
            .any(|granted| granted == name)
        {
            return Err(not_granted());
        }
        let entry = manifest.object_stores.get(name).ok_or_else(not_granted)?;
        let secrets = self.secrets();
        let mut store = json!({
            "grant": format!("{}/{name}", manifest.deployment),
            "endpoint": secrets.resolve(&entry.endpoint)?,
            "bucket": secrets.resolve(&entry.bucket)?,
            "region": entry.region.clone().unwrap_or_else(|| "us-east-1".into()),
        });
        // A gs:// store has no keys: the node signs with its own identity.
        if let Some(key) = &entry.access_key_id {
            store["accessKeyId"] = json!(secrets.resolve(key)?);
        }
        if let Some(secret) = &entry.secret_access_key {
            store["secretAccessKey"] = json!(secrets.resolve(secret)?);
        }
        args["store"] = store;
        Ok(args)
    }

    /// An object store operation (`nodeFetch('objects', …)`, the path
    /// `/<store>/<key>`): only on a store this cell's namespace grants (the
    /// app: `app({ objectStores })`), held at the gate as the fetch it
    /// replaces was, and carried out by the node with the store's settings
    /// resolved here. Nothing of the store's credentials reaches the process.
    async fn objects_request(
        &self,
        ex: &Arc<Executor>,
        request: &WireRequest,
        message: &Value,
        requested_us: f64,
    ) -> Result<http::WireResponse, WireError> {
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|slash| rest[slash..].to_string()))
            .unwrap_or_else(|| "/".into());
        let rest = path.trim_start_matches('/');
        let (name, key) = rest
            .split_once(['/', '?'])
            .map_or((rest, ""), |(name, _)| (name, &rest[name.len()..]));
        let name = name.to_string();
        let manifest = self.manifest.get().ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                "this release declares no object stores",
            )
        })?;
        let granted = match Host::class_of(ex) {
            Some(class) => manifest.object_stores_for(&class),
            None => manifest.app.object_stores.clone(),
        };
        if !granted.contains(&name) {
            return Err(WireError::new(
                ErrorCode::Capability,
                format!(
                    "object store {name}: not granted to this {}",
                    if Host::class_of(ex).is_some() {
                        "cell's namespace"
                    } else {
                        "app"
                    }
                ),
            ));
        }
        let entry = manifest.object_stores.get(&name).ok_or_else(|| {
            WireError::new(
                ErrorCode::Capability,
                format!("object store {name}: not declared"),
            )
        })?;
        let secrets = self.secrets();
        let endpoint = secrets.resolve(&entry.endpoint)?;
        let mut store = json!({
            "grant": format!("{}/{name}", manifest.deployment),
            "endpoint": endpoint,
            "bucket": secrets.resolve(&entry.bucket)?,
            "region": entry.region.clone().unwrap_or_else(|| "us-east-1".into()),
        });
        if let Some(key) = &entry.access_key_id {
            store["accessKeyId"] = json!(secrets.resolve(key)?);
        }
        if let Some(secret) = &entry.secret_access_key {
            store["secretAccessKey"] = json!(secrets.resolve(secret)?);
        }
        // As the fetch it replaces: the endpoint is one the release named
        // itself (a private address only so, a metadata server never), the
        // environment's effects switch, then the gate. (`gs://` is Cloud
        // Storage's own API, reached by the node with its own identity.)
        let authority = endpoint
            .split("://")
            .nth(1)
            .unwrap_or(&endpoint)
            .split(['/', '?'])
            .next()
            .unwrap_or("")
            .to_string();
        if !endpoint.starts_with("gs://") {
            let (host, port) = crate::manifest::split_address(&authority);
            let port = port.unwrap_or(if endpoint.starts_with("https://") {
                443
            } else {
                80
            });
            let checked = crate::egress::destination(&host, port, true)
                .await
                .map_err(|why| {
                    WireError::new(ErrorCode::Capability, format!("object store {name}: {why}"))
                })?;
            // The node connects to the address checked here, not to whatever
            // the name resolves to when the request is sent.
            store["connectTo"] = json!(checked.to_string());
        }
        self.check_effects("fetch", Some(&authority))?;
        let txid = self.gate(ex, "fetch", &message["ticket"]).await?;
        self.decide(ex, "fetch", txid, Vec::new(), requested_us)?;
        let node = self.node_services.get().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "this node keeps no object stores")
        })?;
        // `/<key>`, or `/?list…` for a listing.
        let key_path = if key.starts_with('/') {
            key.to_string()
        } else {
            format!("/{key}")
        };
        let (status, headers, body) = node
            .objects(
                &store,
                &request.method,
                &key_path,
                request.headers.clone(),
                request.body_bytes().into(),
            )
            .await?;
        Ok(http::WireResponse {
            status,
            headers,
            body: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &body),
        })
    }

    /// `host:port` the node dials for a port of the cell's running container.
    async fn container_address(&self, ex: &Arc<Executor>, port: u64) -> Result<String, WireError> {
        let (scope, class, container, containers) = self.container_of(ex)?;
        let address = containers
            .op(
                &scope,
                &class,
                container,
                "address",
                &json!({ "port": port }),
            )
            .await?;
        Ok(address["address"].as_str().unwrap_or_default().to_string())
    }

    #[allow(clippy::type_complexity)]
    async fn container_op(
        &self,
        ex: &Arc<Executor>,
        message: &Value,
    ) -> Result<(Value, Option<ContainerAnswer>), WireError> {
        let op = message["op"].as_str().unwrap_or_default();
        let resolved;
        let args = if matches!(op, "packs.attach" | "packs.adopt") {
            resolved = self.pack_store_args(ex, &message["args"])?;
            &resolved
        } else {
            &message["args"]
        };
        let (scope, class, container, containers) = self.container_of(ex)?;
        let run = |op: &'static str, args: &Value| {
            let args = args.clone();
            let (scope, class) = (scope.clone(), class.clone());
            async move { containers.op(&scope, &class, container, op, &args).await }
        };
        match op {
            "status" => Ok((run("status", args).await?, None)),
            "monitor" => Ok((run("monitor", args).await?, None)),
            "inactivity" => Ok((run("inactivity", args).await?, None)),
            // What reads the container, never changes it: no gate.
            "inspect" => Ok((run("inspect", args).await?, None)),
            "exec.read" => Ok((run("exec.read", args).await?, None)),
            "exec.wait" => Ok((run("exec.wait", args).await?, None)),
            "exec.drop" => Ok((run("exec.drop", args).await?, None)),
            "start" | "destroy" | "signal" | "intercept" | "intercept.ws" | "packs.attach"
            | "packs.detach" | "packs.adopt" | "exec" | "exec.write" | "exec.close"
            | "exec.kill" | "exec.resize" => {
                let requested_us = now_us();
                self.check_effects("container", None)?;
                let txid = self.gate(ex, "fetch", &message["ticket"]).await?;
                self.decide(ex, "container", txid, Vec::new(), requested_us)?;
                let op = match op {
                    "start" => "start",
                    "destroy" => "destroy",
                    "intercept" => "intercept",
                    "intercept.ws" => "intercept.ws",
                    "packs.attach" => "packs.attach",
                    "packs.detach" => "packs.detach",
                    "packs.adopt" => "packs.adopt",
                    "exec" => "exec",
                    "exec.write" => "exec.write",
                    "exec.close" => "exec.close",
                    "exec.kill" => "exec.kill",
                    "exec.resize" => "exec.resize",
                    _ => "signal",
                };
                Ok((run(op, args).await?, None))
            }
            "fetch" => {
                let requested_us = now_us();
                self.check_effects("container", None)?;
                let port = args["port"].as_u64().unwrap_or(0);
                let mut request: WireRequest = serde_json::from_value(args["request"].clone())
                    .map_err(|e| WireError::new(ErrorCode::Application, e.to_string()))?;
                let txid = self.gate(ex, "fetch", &message["ticket"]).await?;
                self.decide(ex, "container", txid, Vec::new(), requested_us)?;
                let address = run("address", args).await?;
                let address = address["address"].as_str().unwrap_or_default().to_string();
                // The request keeps the name it was made for; the node dials the container.
                let rest = request
                    .url
                    .split_once("://")
                    .map(|(_, rest)| rest.to_string())
                    .unwrap_or_default();
                let (authority, path) = match rest.find('/') {
                    Some(slash) => (rest[..slash].to_string(), rest[slash..].to_string()),
                    None => (rest, "/".to_string()),
                };
                request.url = format!("http://{address}{path}");
                // The cell reads the response's body as it arrives (`stream`).
                let stream = args["stream"] == json!(true);
                // A container that exits mid-request sends nothing (its
                // interface is gone, no reset comes): its exit ends the
                // request and the body in flight.
                let mut exited: BoxFuture<'static, String> = {
                    let (scope, class, entry, containers) = (
                        scope.clone(),
                        class.clone(),
                        container.clone(),
                        containers.clone(),
                    );
                    Box::pin(async move {
                        match containers
                            .op(&scope, &class, &entry, "monitor", &json!({}))
                            .await
                        {
                            Ok(value) => format!(
                                "the container exited (code {}) before its port {port} answered",
                                value["exitCode"]
                            ),
                            Err(error) => format!("the container's port {port}: {}", error.message),
                        }
                    })
                };
                Ok((
                    Value::Null,
                    Some(Box::pin(async move {
                        // The port is not listening (yet): `@cloudflare/containers` waits on this phrase.
                        let refused = |error: anyhow::Error| {
                            WireError::new(
                                ErrorCode::Application,
                                format!("The container is not listening on port {port}: {error:#}"),
                            )
                        };
                        let gone =
                            |message: String| WireError::new(ErrorCode::Application, message);
                        let host = [("host", authority)];
                        if stream {
                            let (status, headers, body) = tokio::select! {
                                opened = http::open(&request, &host) => opened.map_err(refused)?,
                                message = &mut exited => return Err(gone(message)),
                            };
                            let value = json!({ "status": status, "headers": headers, "body": "", "stream": true });
                            let parts =
                                incoming_parts(body, format!("the container's port {port}"));
                            return Ok((value, Some(parts_until(parts, exited))));
                        }
                        let response = tokio::select! {
                            sent = http::send(&request, &host) => sent.map_err(refused)?,
                            message = &mut exited => return Err(gone(message)),
                        };
                        Ok((
                            serde_json::to_value(response).map_err(|e| {
                                WireError::new(ErrorCode::Application, e.to_string())
                            })?,
                            None,
                        ))
                    })),
                ))
            }
            other => Err(WireError::new(
                ErrorCode::Application,
                format!("unknown container operation {other}"),
            )),
        }
    }

    async fn handle_call(self: Arc<Self>, ex: Arc<Executor>, message: Value) {
        let id = message["id"].clone();
        let result = async {
            let mut target: CellRef = serde_json::from_value(message["target"].clone())
                .map_err(|e| WireError::new(ErrorCode::Application, e.to_string()))?;
            let mut chain: Option<Chain> = serde_json::from_value(message["chain"].clone()).ok();
            let method = message["method"].as_str().unwrap_or_default().to_string();
            // Spike 11: the host names the caller; whatever the executor put
            // in its chain is replaced.
            let caller = self.caller_of(&ex);
            let deadline_ms = message["deadlineMs"].as_f64();
            let chain_value = chain.get_or_insert_with(|| Chain {
                id: format!("{:016x}", rand::random::<u64>()),
                stack: Vec::new(),
                deadline: now_us() / 1000.0
                    + deadline_ms.unwrap_or(self.cfg.default_deadline.as_secs_f64() * 1000.0),
                caller: None,
            });
            if let Some(ms) = deadline_ms {
                chain_value.deadline = chain_value.deadline.min(now_us() / 1000.0 + ms);
            }
            chain_value.caller = Some(caller.wire());
            // Spike 11: a call to another deployment's cell.
            if let Some(service) = message["service"].as_str() {
                return self
                    .service_call(
                        &ex,
                        service,
                        &target,
                        &method,
                        message["args"].clone(),
                        chain.take(),
                        &message["ticket"],
                    )
                    .await;
            }
            // A cell of this deployment: in the caller's environment.
            target.key = format!("{}{}", self.key_prefix(), target.key);
            // With an external owner, a call to another cell is an output
            // like any other: its arguments can reveal this cell's writes.
            if self.cfg.external_storage {
                self.gate(&ex, "call", &message["ticket"]).await?;
            }
            match self.router.get() {
                Some(router) => {
                    router
                        .call(target, method, message["args"].clone(), chain)
                        .await
                }
                None => {
                    self.call(&target, &method, message["args"].clone(), chain, None)
                        .await
                }
            }
        }
        .await;
        // A caller that was fenced meanwhile gets nothing back.
        ex.send(HostMessage::CallResult {
            id: wire_id(&id),
            outcome: ValueOutcome::from_result(result.map(|invoked| invoked.value)),
        });
    }

    // ---- services (spike 11) --------------------------------------------------

    /// The deployment a service names, if the calling cell's namespace grants
    /// it; and, for a deployment on another fleet, its nodes and the key.
    /// (One on this node's own fleet has neither: the call stays here.)
    fn service_route(
        &self,
        ex: &Executor,
        service: &str,
    ) -> Result<(Arc<Manifest>, String, Vec<String>, String), WireError> {
        self.check_effects(&format!("service {service}"), None)?;
        let manifest = self.manifest.get().cloned().ok_or_else(|| {
            WireError::new(ErrorCode::Capability, "services need a release manifest")
        })?;
        let class = Host::class_of(ex);
        // A cell's own deployment needs no declaration and no grant.
        let deployment = if service == crate::service::SELF_SERVICE {
            manifest.deployment.clone()
        } else {
            manifest
                .service_for(class.as_deref(), service)?
                .deployment
                .clone()
        };
        if self.local_services.get().is_some() {
            return Ok((manifest, deployment, Vec::new(), String::new()));
        }
        let directory = self.services();
        let nodes = directory
            .deployments
            .get(&deployment)
            .cloned()
            .filter(|nodes| !nodes.is_empty())
            .ok_or_else(|| {
                WireError::new(
                    ErrorCode::Unavailable,
                    format!("no node of deployment {deployment} is known"),
                )
            })?;
        Ok((manifest, deployment, nodes, directory.key))
    }

    /// Sends one request to the first of `nodes` that takes it.
    async fn post_to_service(
        nodes: &[String],
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Vec<u8>,
        timeout: Duration,
    ) -> Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError> {
        // Start at a different node each time; a node that never took the
        // request is skipped (nothing ran there).
        let start = rand::random::<usize>() % nodes.len();
        let mut last = String::new();
        for k in 0..nodes.len() {
            let node = &nodes[(start + k) % nodes.len()];
            match crate::service::post(node, method, path, headers, body.clone(), timeout).await {
                Ok(answer) => return Ok(answer),
                Err(crate::service::PostError::NeverConnected(e)) => last = e,
                Err(crate::service::PostError::Ambiguous(e)) => {
                    return Err(WireError::new(ErrorCode::UnknownOutcome, e));
                }
            }
        }
        Err(WireError::new(
            ErrorCode::Unavailable,
            format!("no node took the request: {last}"),
        ))
    }

    /// A cell's call to another deployment's cell (`service().call`).
    #[allow(clippy::too_many_arguments)]
    async fn service_call(
        &self,
        ex: &Executor,
        service: &str,
        target: &CellRef,
        method: &str,
        args: Value,
        chain: Option<Chain>,
        ticket: &Value,
    ) -> Result<Invoked, WireError> {
        let requested_us = now_us();
        let (manifest, deployment, nodes, key) = self.service_route(ex, service)?;
        let mut chain = chain.ok_or_else(|| {
            WireError::new(ErrorCode::Application, "a service call needs a chain")
        })?;
        let remaining_ms = chain.deadline - now_us() / 1000.0;
        if remaining_ms <= 0.0 {
            return Err(WireError::new(
                ErrorCode::DeadlineExceeded,
                format!("{service}: the chain's deadline has passed"),
            ));
        }
        // The call is an output of the calling cell.
        let txid = self.gate(ex, "call", ticket).await?;
        self.decide(ex, "service-call", txid, Vec::new(), requested_us)?;
        let scope = format!("{}:{}", target.cell, target.key);
        chain.caller = Some(format!("deployment:{}", manifest.deployment));
        if let Some(local) = self.local_services.get() {
            return local
                .call(
                    &manifest.deployment,
                    &deployment,
                    target.clone(),
                    method.to_string(),
                    args,
                    chain,
                )
                .await;
        }
        let signature = crate::service::sign(
            &key,
            &crate::service::signing_input(&manifest.deployment, &scope, &chain),
        );
        let body = json!({ "method": method, "args": args, "chain": chain })
            .to_string()
            .into_bytes();
        let headers = vec![
            ("content-type".to_string(), "application/json".to_string()),
            (
                crate::service::FROM_HEADER.to_string(),
                manifest.deployment.clone(),
            ),
            (crate::service::SIGNATURE_HEADER.to_string(), signature),
        ];
        let deadline = chain.deadline;
        let (status, _, body) = Host::post_to_service(
            &nodes,
            "POST",
            &format!("/svc/call/{scope}"),
            &headers,
            body,
            Duration::from_secs_f64(remaining_ms / 1000.0),
        )
        .await
        .map_err(|error| {
            // Out of time: the chain's deadline, as within a deployment.
            if now_us() / 1000.0 >= deadline - 1.0 {
                WireError::new(
                    ErrorCode::DeadlineExceeded,
                    format!(
                        "{service} {scope}.{method} did not finish before the chain's deadline"
                    ),
                )
            } else {
                error
            }
        })?;
        let reply: Value = serde_json::from_slice(&body).map_err(|_| {
            WireError::new(
                ErrorCode::Unavailable,
                format!(
                    "{deployment} {scope}: {status} {}",
                    String::from_utf8_lossy(&body)
                ),
            )
        })?;
        if reply["ok"] == json!(true) {
            serde_json::from_value(reply["invoked"].clone())
                .map_err(|e| WireError::new(ErrorCode::Application, e.to_string()))
        } else {
            Err(serde_json::from_value(reply["error"].clone())
                .unwrap_or_else(|_| WireError::new(ErrorCode::Application, reply.to_string())))
        }
    }

    /// `service_fetch` to an app on this fleet (`LocalServices`), its body as
    /// it arrives: gated and recorded as the request it is, as that is.
    async fn service_fetch_stream(
        &self,
        ex: &Executor,
        service: &str,
        request: WireRequest,
        upload: Option<UploadStream>,
        message: &Value,
    ) -> Result<(u16, Vec<(String, String)>, BodyStream), WireError> {
        let requested_us = now_us();
        let (manifest, deployment, _nodes, _key) = self.service_route(ex, service)?;
        let local = self
            .local_services
            .get()
            .cloned()
            .ok_or_else(|| WireError::new(ErrorCode::Unavailable, "no local services"))?;
        let txid = self.gate(ex, "fetch", &message["ticket"]).await?;
        self.decide(ex, "service-fetch", txid, Vec::new(), requested_us)?;
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|slash| rest[slash..].to_string()))
            .unwrap_or_else(|| "/".into());
        let mut headers: Vec<(String, String)> = request
            .headers
            .iter()
            .filter(|(name, _)| {
                !name.eq_ignore_ascii_case(crate::service::CALLER_HEADER)
                    && !name.eq_ignore_ascii_case(crate::service::URL_HEADER)
            })
            .cloned()
            .collect();
        headers.push((crate::service::URL_HEADER.to_string(), request.url.clone()));
        let body = match upload {
            Some(parts) => RequestBody::Streaming(parts),
            None => RequestBody::Whole(request.body_bytes().into()),
        };
        local
            .fetch_stream(
                &manifest.deployment,
                &deployment,
                &request.method,
                &path,
                headers,
                body,
            )
            .await
    }

    /// A cell's request to another deployment's app process (`service().fetch`).
    async fn service_fetch(
        &self,
        ex: &Executor,
        service: &str,
        request: WireRequest,
        message: &Value,
    ) -> Result<http::WireResponse, WireError> {
        let requested_us = now_us();
        let (manifest, _deployment, nodes, key) = self.service_route(ex, service)?;
        let chain: Chain =
            serde_json::from_value(message["chain"].clone()).unwrap_or_else(|_| Chain {
                id: format!("{:016x}", rand::random::<u64>()),
                stack: Vec::new(),
                deadline: now_us() / 1000.0 + self.cfg.default_deadline.as_secs_f64() * 1000.0,
                caller: None,
            });
        let remaining_ms = (chain.deadline - now_us() / 1000.0).max(1.0);
        let txid = self.gate(ex, "fetch", &message["ticket"]).await?;
        self.decide(ex, "service-fetch", txid, Vec::new(), requested_us)?;
        // The path and query of the request, on the other deployment's app.
        let path = request
            .url
            .split("://")
            .nth(1)
            .and_then(|rest| rest.find('/').map(|slash| rest[slash..].to_string()))
            .unwrap_or_else(|| "/".into());
        let target = format!("{} {path}", request.method);
        let mut headers: Vec<(String, String)> = request
            .headers
            .iter()
            .filter(|(name, _)| {
                !name.eq_ignore_ascii_case(crate::service::CALLER_HEADER)
                    && !name.eq_ignore_ascii_case(crate::service::URL_HEADER)
            })
            .cloned()
            .collect();
        headers.push((crate::service::URL_HEADER.to_string(), request.url.clone()));
        if let Some(local) = self.local_services.get() {
            let (status, headers, body) = local
                .fetch(
                    &manifest.deployment,
                    &_deployment,
                    &request.method,
                    &path,
                    headers,
                    request.body_bytes().into(),
                )
                .await?;
            return Ok(http::WireResponse {
                status,
                headers,
                body: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &body),
            });
        }
        let signature = crate::service::sign(
            &key,
            &crate::service::signing_input(&manifest.deployment, &target, &chain),
        );
        headers.push((
            crate::service::FROM_HEADER.to_string(),
            manifest.deployment.clone(),
        ));
        headers.push((crate::service::SIGNATURE_HEADER.to_string(), signature));
        headers.push((
            "x-cell-chain".to_string(),
            serde_json::to_string(&chain).unwrap_or_default(),
        ));
        let (status, headers, body) = Host::post_to_service(
            &nodes,
            &request.method,
            &format!("/svc/fetch{path}"),
            &headers,
            request.body_bytes(),
            Duration::from_secs_f64(remaining_ms / 1000.0),
        )
        .await?;
        Ok(http::WireResponse {
            status,
            headers,
            body: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &body),
        })
    }

    /// Routes a call to a cell. A call that would re-enter a cell already
    /// waiting in the same chain fails at once with CALL_CYCLE; every call
    /// is bounded by its chain's deadline.
    pub async fn call(
        self: &Arc<Self>,
        target: &CellRef,
        method: &str,
        args: Value,
        chain: Option<Chain>,
        deadline: Option<Duration>,
    ) -> Result<Invoked, WireError> {
        // A call with no chain is the runtime's own (an alarm, `onDeploy`, a
        // harness's direct call); one whose chain names no caller came in
        // through the node's ingress.
        let caller = match &chain {
            None => Caller::Runtime,
            Some(chain) => Caller::parse(chain.caller.as_deref()),
        };
        let chain = chain.unwrap_or_else(|| Chain {
            id: format!("{:016x}", rand::random::<u64>()),
            stack: Vec::new(),
            deadline: now_us() / 1000.0
                + deadline.unwrap_or(self.cfg.default_deadline).as_secs_f64() * 1000.0,
            caller: None,
        });
        // Spike 12: the runtime's own methods (`__alarm`, `__deploy`,
        // `__import`) are the runtime's alone; `__gate` only reads counters.
        // (A WebSocket's events come from the app process that holds it:
        // this deployment's, or a deployment the namespace lets call it.)
        let socket_event = matches!(method, "__ws_message" | "__ws_close")
            && matches!(caller, Caller::App | Caller::Deployment(_));
        if method.starts_with("__")
            && method != "__gate"
            && caller != Caller::Runtime
            && !socket_event
        {
            return Err(WireError::new(
                ErrorCode::Capability,
                format!("{method} is the runtime's"),
            ));
        }
        // Spike 11: the namespace says who may call its cells.
        if let Some(manifest) = self.manifest.get() {
            manifest.check_caller(&target.cell, &caller)?;
            manifest.check_method(&target.cell, method, &caller)?;
        }
        // Spike 11: chains cross deployments (`service()`), so a cell is
        // named with its deployment in them.
        let key = match self.manifest.get() {
            Some(manifest) => format!("{}/{}", manifest.deployment, target.id()),
            None => target.id(),
        };
        // A cell whose events interleave (the Workers engine's default) takes
        // a call back along its own chain as a Durable Object does: the
        // waiting call is suspended at its I/O, and the new one runs beside
        // it (a self-call, A -> B -> A). Only a cell that runs one event at a
        // time would wait on itself, so only there is a cycle refused.
        if self.cycle_detection.load(Ordering::SeqCst)
            && !self.cfg.interleave
            && chain.stack.contains(&key)
        {
            return Err(WireError::new(
                ErrorCode::CallCycle,
                format!(
                    "{key} is already waiting in call chain {} ({} -> {key})",
                    chain.id,
                    chain.stack.join(" -> ")
                ),
            ));
        }
        let remaining_ms = chain.deadline - now_us() / 1000.0;
        if remaining_ms <= 0.0 {
            return Err(WireError::new(
                ErrorCode::DeadlineExceeded,
                format!("{key}.{method}: the chain's deadline has passed"),
            ));
        }
        let cell = if self.cfg.create_cells_on_demand {
            self.cell(target)
                .map_err(|e| WireError::new(ErrorCode::Application, format!("{e:#}")))?
        } else {
            self.held(&target.id()).ok_or_else(|| {
                WireError::new(
                    ErrorCode::NotOwner,
                    format!("this host does not hold {key}"),
                )
            })?
        };
        let work = async {
            let _turn = if self.cfg.interleave {
                Turn::Shared(cell.turn.read().await)
            } else {
                Turn::Exclusive(cell.turn.write().await)
            };
            if cell.is_closed() {
                return Err(WireError::new(
                    ErrorCode::NotOwner,
                    format!("this host no longer holds {key}"),
                ));
            }
            let ex = self.activate(&cell).await.map_err(|e| {
                WireError::new(ErrorCode::Application, format!("activation: {e:#}"))
            })?;
            // Spike 10: a cell flooded with calls is refused past its
            // share, so its neighbours keep theirs (spike 11: its
            // namespace's limit when it names one).
            let limit = self
                .manifest
                .get()
                .and_then(|_| self.limits_for(&target.cell).in_flight)
                .unwrap_or(self.cfg.policy.cell_max_in_flight);
            if ex.in_flight.load(Ordering::SeqCst) >= limit {
                return Err(WireError::new(
                    ErrorCode::Overloaded,
                    format!("{key} has {limit} calls in flight"),
                ));
            }
            let mut inner = chain.clone();
            inner.stack.push(key.clone());
            self.invoke(&ex, method, args, &inner).await
        };
        match tokio::time::timeout(Duration::from_secs_f64(remaining_ms / 1000.0), work).await {
            Ok(result) => result,
            Err(_) => Err(WireError::new(
                ErrorCode::DeadlineExceeded,
                format!("{key}.{method} did not finish before the chain's deadline"),
            )),
        }
    }

    // ---- fencing -----------------------------------------------------------

    /// Fences an executor: no release decision is possible after this point,
    /// then its process is killed and reaped. Spike 9: an executor sharing
    /// its process with other cells is dropped instead (the process closes
    /// the cell's connection and forgets it, and says so); a process that
    /// does not answer within 3 s is killed, with every cell it holds.
    pub async fn fence(self: &Arc<Self>, ex: &Arc<Executor>) -> Value {
        let in_flight = ex.in_flight.load(Ordering::SeqCst);
        let fenced_us = {
            let mut fence = ex.fence.write().unwrap();
            let t = now_us();
            *fence = Some(t);
            t
        };
        // Spike 11: its database sessions end (the database rolls back what
        // they had open), and its identity on the socket is forgotten.
        if let Some(sessions) = self.db_sessions.lock().unwrap().remove(&ex.eid) {
            for session in sessions {
                session.notify_one();
            }
        }
        self.db_grants
            .lock()
            .unwrap()
            .retain(|_, (grant, _)| grant.upgrade().is_some_and(|g| !Arc::ptr_eq(&g, ex)));
        let proc = ex.proc.clone();
        let shared = proc.capacity > 1;
        let mut dropped = None;
        let (status, gone) = if shared && proc.is_live() {
            ex.send(HostMessage::Drop);
            // Spike 10: only a connection the process really closed counts;
            // otherwise the process is killed (celld's checkpoint must be
            // the last word on the cell's files).
            dropped = Some(
                ex.lifecycle("dropped", Duration::from_secs(3))
                    .await
                    .is_ok_and(|m| m["closed"] != json!(false)),
            );
            if dropped == Some(true) {
                (None, false)
            } else {
                self.kill_proc(&proc).await
            }
        } else {
            self.kill_proc(&proc).await
        };
        let reaped_us = now_us();
        ex.dead.store(true, Ordering::SeqCst);
        ex.invokes.lock().unwrap().clear();
        ex.sockets.lock().unwrap().clear();
        proc.routes.lock().unwrap().remove(&ex.eid);
        proc.meter.lock().unwrap().forget(ex.eid);
        if let Some(slot) = ex.view_slot.lock().unwrap().take() {
            if let Some(view) = proc.view.lock().unwrap().as_mut() {
                let _ = view.revoke(slot);
            }
            if dropped == Some(true) {
                proc.free.lock().unwrap().push(slot);
            }
        }
        json!({
            "forked": ex.is_forked(),
            "executor": ex.eid,
            "process": proc.id,
            "fenced_us": fenced_us,
            "kill_to_reaped_ms": (reaped_us - fenced_us) / 1000.0,
            "bwrap_status": status,
            "dropped": dropped,
            "bun_process_gone": gone || dropped == Some(true),
            "in_flight": in_flight,
            "max_in_flight": ex.max_in_flight.load(Ordering::SeqCst),
        })
    }

    /// Stops every process the host started.
    pub async fn shutdown(self: &Arc<Self>) {
        let (pool, cells): (Vec<_>, Vec<_>) = {
            let mut state = self.state.lock().unwrap();
            (
                state.pool.drain(..).collect(),
                state.cells.values().cloned().collect(),
            )
        };
        for proc in pool {
            self.kill_proc(&proc).await;
        }
        for cell in cells {
            if let Some(ex) = cell.active().await {
                self.fence(&ex).await;
            }
        }
        if let Some(template) = self.template.lock().await.take() {
            template.stop().await;
        }
    }
}
