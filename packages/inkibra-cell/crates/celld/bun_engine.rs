//! The Bun engine: celld's node runs cells in spike 2's sandboxed Bun
//! executors instead of V8 isolates (inKibra Cell spike 4).
//!
//! The node keeps everything above the engine boundary: ownership, leases,
//! fencing epochs, restore, LTX capture and replication, routing, peer
//! forwarding and redispatch, and the output gate. The engine only starts,
//! serves and stops a cell's executor:
//!
//! - **start**: the node has acquired the cell and restored its database
//!   (fully, never paged: a Bun connection cannot read through celld's
//!   fault-in VFS). The engine mounts the cell's directory into a warm
//!   executor, which opens the database through cellguard and runs the
//!   factory.
//! - **fetch**: a cell call arrives as an HTTP request whose body is
//!   `{ method, args, chain }`; the reply is `{ ok, invoked | error }`.
//! - **outputs**: every output the executor produces (a method result, a
//!   streamed frame, a mediated fetch, a call to another cell) takes a ticket
//!   on celld's output gate before it leaves (`request_gate`), with the
//!   write position and the observed position celld's V8 engine would give.
//!   The gate proves durability through celld's replication and checks
//!   ownership.
//! - **calls between cells** go back into celld's own dispatch
//!   (`submit_do_call`), so routing, peer forwarding and redispatch are the
//!   node's. The call chain travels in the body; the executor host checks it
//!   for cycles.
//! - **stop**: the executor is fenced (SIGKILL) before celld stops
//!   replication, so the host opens first and closes last (spike 1).
//!
//! Enabled by `INKIBRA_CELL_BUN` (the Bun binary). Spike harness code: it uses
//! real clocks and the filesystem directly.
#![allow(clippy::disallowed_methods, clippy::disallowed_types)]

use anyhow::{Context, Result};
use inkibra_cell_executor::child_cgroup::IntoWorkers as _;
use inkibra_cell_executor::host::{
    Authority, BoxFuture, CellRef, Chain, Config, ErrorCode, Host, Invoked, OutputTicket, Router,
    Stamp, WireError,
};
use inkibra_cell_executor::protocol::{
    AssignStorage, StorageMode, StorageVersionRef, WireRequest, WireResponse,
};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

/// The executor's launcher subcommand: the sandbox starts this binary with
/// it, and it applies Landlock before it execs Bun.
pub const LAUNCH_ARG: &str = "launch";

static ENGINE: OnceLock<Arc<BunEngine>> = OnceLock::new();

tokio::task_local! {
    /// The core request a cell call runs under, set by celld's dispatch.
    static CORE_REQUEST: (crate::actor::AppHandle, u64);
}

/// Runs a cell call's dispatch with its core request in scope, so the Bun
/// engine can gate the call's in-handler outputs on that request, as celld
/// gates the call's own response.
pub async fn with_core_request<F: std::future::Future>(
    app: crate::actor::AppHandle,
    request: u64,
    call: F,
) -> F::Output {
    if engine().is_some() {
        CORE_REQUEST.scope((app, request), call).await
    } else {
        call.await
    }
}

pub fn engine() -> Option<&'static Arc<BunEngine>> {
    ENGINE.get()
}

/// celld's replication of this node's cells, for what the engine asks of a
/// cell's history itself (a recovery pin, and the restore to one).
static LTX: OnceLock<Arc<crate::ltx_repl::LtxRepl>> = OnceLock::new();

pub fn set_replication(ltx: Arc<crate::ltx_repl::LtxRepl>) {
    if LTX.set(ltx.clone()).is_err() {
        return;
    }
    // The base images that closes left to be made (a cell above the
    // snapshot budget, a paged cell), a few seconds after each close.
    crate::asyncrt::spawn(async move {
        loop {
            crate::asyncrt::sleep(Duration::from_secs(5)).await;
            ltx.run_pending_rebases().await;
        }
    })
    .detach();
}

pub fn enabled() -> bool {
    std::env::var_os("INKIBRA_CELL_BUN").is_some()
}

/// Runs before anything else in `main`. `Some` when this process is the
/// sandbox launcher rather than a node.
pub fn launcher_main() -> Option<Result<()>> {
    let mut args = std::env::args().skip(1);
    if args.next().as_deref() == Some(LAUNCH_ARG) {
        return Some(inkibra_cell_executor::launch::launch(args));
    }
    None
}

/// The executor host needs its own user and mount namespace (its uid mapped
/// to root) to mount each cell into its executor's view. celld's allocator
/// has started threads before `main`, and `unshare` refuses a threaded
/// process, so the node must be started inside one: `unshare -Urm celld ...`.
pub fn prepare_process() -> Result<()> {
    // SAFETY: plain libc call.
    if enabled() && unsafe { libc::geteuid() } != 0 {
        anyhow::bail!(
            "the Bun engine needs its own user and mount namespace: start the node \
             as `unshare --user --map-root-user --mount celld ...`"
        );
    }
    Ok(())
}

/// Where the app listener (`INKIBRA_CELL_APP_LISTEN`) learns a request's
/// scheme. `INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO=1` says the proxy in front
/// of the node sets `X-Forwarded-Proto` on every request (a Cloudflare Tunnel,
/// whose edge replaces a client's own; a load balancer that ends TLS; a fleet
/// node's boot script says so), so a Worker's `request.url` names `https:`
/// for a request the internet made over TLS, as it does on Workers. Without
/// it the header is the client's to write, and the scheme is the node's own
/// HTTP. Only the scheme is taken: the host stays the request's `Host`.
fn app_scheme() -> Result<inkibra_cell_executor::proxy::Scheme> {
    Ok(
        if crate::env_vars::flag("INKIBRA_CELL_APP_TRUST_FORWARDED_PROTO", false)? {
            inkibra_cell_executor::proxy::Scheme::ForwardedProto
        } else {
            inkibra_cell_executor::proxy::Scheme::Http
        },
    )
}

fn env_path(name: &str) -> Result<PathBuf> {
    std::env::var_os(name)
        .map(PathBuf::from)
        .with_context(|| format!("{name} is not set"))
}

fn now_us() -> f64 {
    inkibra_cell_executor::now_us()
}

/// `ledger:k` (celld's scope) and `ledger/k` (the executor's id).
fn target_of(scope: &str) -> Option<CellRef> {
    let (cell, key) = scope.split_once(':')?;
    Some(CellRef::new(cell, key))
}

fn scope_of(id: &str) -> String {
    match id.split_once('/') {
        Some((cell, key)) => format!("{cell}:{key}"),
        None => id.to_string(),
    }
}

fn err(code: ErrorCode, message: impl Into<String>) -> WireError {
    WireError::new(code, message)
}

/// One environment of one deployment, as this node runs it
/// (docs/environments.md). Environments share the node and nothing else:
/// each has its own release hosts (so its own processes), its own state and
/// its own cells, which are the ones whose keys begin with its prefix.
pub struct Env {
    /// What each of its cells' keys begins with: `<deployment>$<environment
    /// id>$` on a fleet. Empty on a node that runs one environment.
    prefix: String,
    /// Its deployment and its own id: what its secrets are sealed for.
    deployment: String,
    id: String,
    /// Its name on the fleet (what its hostname and people use).
    name: String,
    /// The secret set it has opened (its address, and that of each set a
    /// reference in it resolves from), and the values.
    secrets: Mutex<Option<(String, inkibra_cell_executor::manifest::Secrets)>>,
    /// Its current secret set as stored (sealed), by address; and, for a
    /// set with references, each source environment's set as last read
    /// from the bucket (a source this node runs is read from memory).
    sealed: Mutex<Option<(String, Value)>>,
    source_sets: Mutex<HashMap<(String, String), (Option<String>, std::time::Instant)>>,
    /// `<deployment>/<name>`, for events.
    label: String,
    /// Its scratch directory: release hosts' bundles and sockets.
    run: PathBuf,
    /// Where its releases are read from; without one the node runs the
    /// bundle and manifest it was configured with.
    source: Option<ReleaseSource>,
    /// Where its state is read from: the release source, or
    /// `INKIBRA_CELL_STATE` for a node that runs a configured bundle.
    state_source: Option<ReleaseSource>,
    /// The head: the release every cell runs, and its executor host. `None`
    /// until the environment has a release.
    head: std::sync::RwLock<Option<(String, Arc<Host>)>>,
    /// The static assets of its releases that have any, by release (docs/environments.md, "Static assets").
    assets: Mutex<HashMap<String, crate::assets::AssetResolver>>,
    /// Hosts built for releases that were the head, by release id; one that
    /// no longer is shuts down once its cells have left.
    built: Mutex<HashMap<String, Arc<Host>>>,
    /// The state this node has applied.
    applied: Mutex<Option<StateWire>>,
    /// The storage graph (`cli/ledger.ts`, `storage`): by cell type, the
    /// head's version and every version a cell may be at. Set with the head,
    /// so a cell is never checked against another release's graph.
    storage: std::sync::RwLock<Value>,
    /// The newest live values, for a release host built after they arrived.
    live: Mutex<Option<Value>>,
    /// Calls, errors and starts per release, for `cell status`.
    stats: Mutex<HashMap<String, ReleaseStats>>,
    /// Where its never-stored cells come from, for a fork.
    fork: Option<Fork>,
    /// Its app process, started by the first request for one of its hostnames.
    app: tokio::sync::Mutex<Option<AppProcess>>,
    /// Set when the fleet stopped or deleted it: its watcher ends.
    stopped: std::sync::atomic::AtomicBool,
    /// Idle: nothing of it ran for `INKIBRA_CELL_IDLE_MS`, so it has no
    /// host and no process on this node. Its next use builds them again.
    idle: std::sync::atomic::AtomicBool,
    /// When it was last used (a cell started or called, an alarm, a request
    /// to its app), in milliseconds since this process started.
    last_used: std::sync::atomic::AtomicU64,
    /// Held while it goes idle or wakes: one at a time.
    waking: tokio::sync::Mutex<()>,
    /// Client WebSockets its app process holds on this node: it does not rest while it holds any.
    sockets: std::sync::atomic::AtomicU64,
    /// Requests its app process is answering on this node, public or a
    /// service binding's (`InUse`): it does not rest while any is open. A
    /// request touches it only as it starts, so without this a request
    /// longer than `INKIBRA_CELL_IDLE_MS` (a model's answer) lost its app
    /// process as the environment rested under it.
    in_flight: std::sync::atomic::AtomicU64,
    /// How this node's last catch-ups of its cells ended (true: at the head).
    catch_ups: Mutex<std::collections::VecDeque<bool>>,
    /// A release landed (a nudge): the environment's watch reads its state
    /// now instead of at its next poll. A nudge while it reads is kept.
    wake: tokio::sync::Notify,
    /// When it was last nudged (uptime ms; 0: never): at most one a second.
    nudged_ms: std::sync::atomic::AtomicU64,
    /// This node stopped starting migrations for it: too many of the last
    /// ones failed. With the state's sequence number then: any new entry
    /// (a release, a rollback, `cell migrations resume`) lifts it.
    auto_paused: Mutex<Option<(u64, String)>>,
}

/// Milliseconds since this process first asked.
fn uptime_ms() -> u64 {
    static START: OnceLock<std::time::Instant> = OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// A forked environment's source (docs/environments.md, "Lazy fork"): a
/// checkpoint of another environment of the same deployment. A cell of the
/// fork that has never been stored starts as the checkpoint's copy of the
/// same cell.
struct Fork {
    /// The source environment's key prefix (the checkpoint lists its cells by their scopes there).
    source_prefix: String,
    checkpoint: String,
    /// The cells the checkpoint holds, with each copy's SHA-256: read once.
    cells: tokio::sync::OnceCell<HashMap<String, String>>,
}

impl Fork {
    fn new(source_prefix: String, checkpoint: String) -> Self {
        Self {
            source_prefix,
            checkpoint,
            cells: tokio::sync::OnceCell::new(),
        }
    }
}

/// The seed's name in the cell's directory.
const SEED_FILE: &str = ".seed.json";

/// One app request an environment is answering on this node, from its start
/// until its response is done: while any is held the environment does not
/// rest, and its end counts as a use.
struct InUse(Arc<Env>);

impl InUse {
    fn new(env: Arc<Env>) -> Self {
        env.in_flight
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        env.touch();
        Self(env)
    }
}

impl Drop for InUse {
    fn drop(&mut self) {
        // Used until now: touched before it stops counting.
        self.0.touch();
        self.0
            .in_flight
            .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
    }
}

/// An environment's app process: the release it runs and its private socket.
struct AppProcess {
    release: String,
    host: Arc<Host>,
    executor: Arc<inkibra_cell_executor::host::Executor>,
    socket: PathBuf,
}

impl Env {
    fn new(
        prefix: String,
        label: String,
        run: PathBuf,
        source: Option<ReleaseSource>,
        state_source: Option<ReleaseSource>,
    ) -> Self {
        Self {
            deployment: String::new(),
            name: String::new(),
            id: state_source
                .as_ref()
                .map(|source| source.environment.clone())
                .unwrap_or_default(),
            secrets: Mutex::new(None),
            sealed: Mutex::new(None),
            source_sets: Mutex::new(HashMap::new()),
            prefix,
            label,
            run,
            source,
            state_source,
            head: std::sync::RwLock::new(None),
            assets: Mutex::new(HashMap::new()),
            built: Mutex::new(HashMap::new()),
            applied: Mutex::new(None),
            storage: std::sync::RwLock::new(Value::Null),
            live: Mutex::new(None),
            stats: Mutex::new(HashMap::new()),
            fork: None,
            app: tokio::sync::Mutex::new(None),
            stopped: std::sync::atomic::AtomicBool::new(false),
            idle: std::sync::atomic::AtomicBool::new(false),
            last_used: std::sync::atomic::AtomicU64::new(uptime_ms()),
            waking: tokio::sync::Mutex::new(()),
            sockets: std::sync::atomic::AtomicU64::new(0),
            in_flight: std::sync::atomic::AtomicU64::new(0),
            catch_ups: Mutex::new(std::collections::VecDeque::new()),
            auto_paused: Mutex::new(None),
            wake: tokio::sync::Notify::new(),
            nudged_ms: std::sync::atomic::AtomicU64::new(0),
        }
    }

    fn touch(&self) {
        self.last_used
            .store(uptime_ms(), std::sync::atomic::Ordering::Relaxed);
    }

    fn is_idle(&self) -> bool {
        self.idle.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// An app request open on this node (`in_flight`).
    fn busy(&self) -> bool {
        self.in_flight.load(std::sync::atomic::Ordering::SeqCst) > 0
    }

    fn head(&self) -> Option<(String, Arc<Host>)> {
        self.head.read().unwrap().clone()
    }

    fn seq(&self) -> u64 {
        self.applied
            .lock()
            .unwrap()
            .as_ref()
            .map_or(0, |state| state.seq)
    }

    fn hosts(&self) -> Vec<Arc<Host>> {
        self.built.lock().unwrap().values().cloned().collect()
    }
}

/// The fleet this node belongs to (docs/environments.md): where its routing
/// table is (`routing/<name>/routes.json`, beside `deployments/`), read every
/// `INKIBRA_CELL_ROUTES_POLL_MS` (30 000).
struct Fleet {
    name: String,
    root: SourceRoot,
    poll: Duration,
}

impl Fleet {
    /// `INKIBRA_CELL_FLEET` (`s3://bucket[/prefix]`, `gs://bucket[/prefix]`
    /// or `file:///dir`: the store that holds `routing/` and `deployments/`)
    /// and `INKIBRA_CELL_FLEET_NAME`.
    fn from_env() -> Result<Option<Self>> {
        let Ok(url) = std::env::var("INKIBRA_CELL_FLEET") else {
            return Ok(None);
        };
        let name = std::env::var("INKIBRA_CELL_FLEET_NAME")
            .context("INKIBRA_CELL_FLEET needs INKIBRA_CELL_FLEET_NAME")?;
        let poll = Duration::from_millis(
            std::env::var("INKIBRA_CELL_ROUTES_POLL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(30_000),
        );
        Ok(Some(Self {
            name,
            root: SourceRoot::from_url(&url, "INKIBRA_CELL_FLEET")?,
            poll,
        }))
    }
}

/// The fleet's routing table as nodes read it (`cli/environments.ts`).
#[derive(serde::Deserialize)]
struct RoutesWire {
    generation: u64,
    environments: Vec<RouteWire>,
    /// `cell rebalance pause`: the fleet's nodes do not move cells to even
    /// out load while this stands.
    #[serde(default)]
    rebalance: Option<RebalanceWire>,
}

#[derive(serde::Deserialize)]
struct RebalanceWire {
    #[serde(default)]
    paused: bool,
}

#[derive(serde::Deserialize)]
struct RouteWire {
    deployment: String,
    name: String,
    id: String,
    #[serde(default)]
    hostnames: Vec<String>,
    state: String,
    #[serde(default)]
    fork: Option<ForkWire>,
}

#[derive(serde::Deserialize)]
struct ForkWire {
    /// The source environment's id.
    environment: String,
    checkpoint: String,
}

pub struct BunEngine {
    /// The environments this node runs, by their key prefix. A node that
    /// belongs to no fleet runs one, with an empty prefix.
    envs: std::sync::RwLock<HashMap<String, Arc<Env>>>,
    /// The fleet whose environments this node runs.
    fleet: Option<Fleet>,
    /// The routing table's generation this node holds, and which
    /// environment answers at each hostname.
    routes_generation: std::sync::atomic::AtomicU64,
    hostnames: std::sync::RwLock<HashMap<String, String>>,
    /// The proxy that owns a fleet node's public port.
    proxy: Mutex<Option<inkibra_cell_executor::proxy::Proxy>>,
    /// celld's core, to stop the cells of an environment that was stopped.
    core: OnceLock<crate::actor::AppHandle>,
    /// The fleet's private key (`INKIBRA_CELL_FLEET_KEY_FILE`), which opens
    /// the environments' sealed secrets.
    fleet_key: Option<crate::secrets::FleetKey>,
    /// Which release (and host) each running cell started on, by executor id.
    cell_hosts: Mutex<HashMap<String, (String, Arc<Host>)>>,
    /// The node's image helper (`images/helper.ts`): one process for the
    /// node, started with the first request and gone when it has been idle.
    images: tokio::sync::Mutex<Option<std::process::Child>>,
    /// The node's capabilities helper (`cloudflare/capabilities/helper.ts`):
    /// the fleet's AI and mail, with the credentials only the node holds.
    capabilities: tokio::sync::Mutex<CapabilitiesHelper>,
    /// The loader helpers (`loader/`), by the environment they serve (its
    /// key prefix): each with its socket.
    loaders: tokio::sync::Mutex<HashMap<String, (std::process::Child, PathBuf)>>,
    /// The Worker Loader's processes, by the environment they serve.
    loaded_workers: Mutex<HashMap<String, Arc<inkibra_cell_executor::loader::Loader>>>,
    /// What each environment's processes printed (docs/environments.md,
    /// "Logs"), by the environment's key prefix.
    logs: Mutex<HashMap<String, EnvLogs>>,
    /// Cells a release waits for, each since when: their namespace holds a
    /// release while a cell has an outbound WebSocket open.
    held: Mutex<HashMap<String, std::time::Instant>>,
    /// Each cell's positions, made comparable across its activations
    /// (`gate_positions`), by scope.
    position_bases: Mutex<HashMap<String, PositionBase>>,
    /// Cells this node has seen stopped by an operator (`cell stop`), until
    /// each may run again: its alarm is then looked for at once.
    stops_seen: Mutex<std::collections::HashSet<String>>,
    /// Client sockets whose holder could not be reached, while their cells
    /// are being told (`SocketSink::lost`).
    lost_sockets: Mutex<std::collections::HashSet<String>>,
    stops_watched: std::sync::atomic::AtomicBool,
    /// The page services of the cells that are being paged in, by scope and
    /// epoch (docs/paging.md).
    page_services: Mutex<HashMap<String, (u64, Arc<crate::page_service::PageService>)>>,
    /// What every release host shares.
    base: HostBase,
    /// How many cells switch release at once (`INKIBRA_CELL_SWITCH_CONCURRENCY`,
    /// 4): a deploy moves a node's cells a few at a time, never all together.
    switches: Arc<tokio::sync::Semaphore>,
    /// Cells whose storage could not be brought to the head, by scope: they
    /// are refused at once, without a restore, until the environment's state
    /// changes or the backoff passes (a refused cell's alarm would otherwise
    /// make the node restore it over and over).
    storage_refused: Mutex<HashMap<String, StorageRefusal>>,
    /// Cells a release switch left without an executor: their migration
    /// began and did not finish, so neither release's code may run them.
    stranded: Mutex<std::collections::HashSet<String>>,
    /// The census entry last written for each scope, to write only changes.
    census: Mutex<HashMap<String, String>>,
    /// Spike 12: each running cell's gate. Its calls and alarm firings hold
    /// it shared; a release switch holds it alone, so the cell's executor is
    /// replaced between events, never under one.
    gates: Mutex<HashMap<String, Arc<tokio::sync::RwLock<()>>>>,
    /// Where each running cell lives on this node: its scope, ownership
    /// epoch and database directory (a release switch starts it again there).
    places: Mutex<HashMap<String, (String, u64, PathBuf)>>,
    /// Cells the core created fresh, about to start (spike 12).
    fresh: Mutex<std::collections::HashSet<(String, u64)>>,
    /// Cells an eviction is running for (spike 12): one at a time per cell.
    evicting: Mutex<std::collections::HashSet<String>>,
    /// The node and this process: a restarted node is a new session.
    session: String,
    node: String,
    /// The epoch each running cell was started at, by executor id.
    epochs: Mutex<HashMap<String, u64>>,
    /// The core requests the running invocations belong to, by their call
    /// chain and the cell's executor id. One chain can run several
    /// invocations of one cell at once (a Durable Object called twice in one
    /// request, re-entrantly or side by side): each keeps its own entry
    /// until its call ends, so one ending does not take another's away, and
    /// an output gates on the newest one still running.
    requests: RunningRequests,
    events: Mutex<std::fs::File>,
    /// Each running cell's committed alarm, as its executor last reported it
    /// (spike 7). celld's core reads it where it reads a V8 cell's alarm
    /// cache, and the observer below is the one a V8 turn reports through;
    /// it is called under this lock, so reports reach the core in order.
    alarms: Mutex<HashMap<String, celld_logic::wake::AlarmSnapshot>>,
    alarm_observer: OnceLock<crate::engine_api::AlarmObserver>,
    /// Wake-entry PUTs an alarm change started, by scope: the cell's next
    /// answer waits for them (the arm gate a V8 event's response takes).
    arm_gates: Mutex<HashMap<String, Vec<crate::wake_entry::ArmGateRx>>>,
    /// The newest ownership epoch this node has seen answer for each cell
    /// (spike 7): a forwarded or local answer from an older one is refused.
    answered: Mutex<HashMap<String, u64>>,
    /// Each running alarm firing's abort (spike 8): a handoff's quiesce
    /// aborts the firing instead of waiting for the handler, which may run
    /// for the alarm's whole deadline.
    alarm_aborts: Mutex<HashMap<String, Arc<tokio::sync::Notify>>>,
    /// When each scope's alarm was last aborted: a firing the core started
    /// just before the abort, whose task had not yet registered above, is
    /// aborted as it starts (for two seconds; a cell that stays after all
    /// fires again).
    aborted_at: Mutex<HashMap<String, std::time::Instant>>,
    /// The app process this node hosts (spike 8), and the proxy that owns
    /// its public port.
    app: Mutex<
        Option<(
            Arc<inkibra_cell_executor::host::Executor>,
            inkibra_cell_executor::proxy::Proxy,
        )>,
    >,
    /// Spike 11: the app process's private socket (`/svc/fetch` goes there).
    app_socket: Mutex<Option<PathBuf>>,
}

/// Spike 12: one release's record of this node's work, cumulative since the
/// process started (the controller differences them per session).
#[derive(Default, Clone, serde::Serialize)]
struct ReleaseStats {
    calls: u64,
    errors: HashMap<String, u64>,
    starts: u64,
    start_failures: u64,
    alarms: u64,
    alarm_failures: u64,
}

/// What every release host shares (spike 12).
struct HostBase {
    exe: PathBuf,
    bun: PathBuf,
    app_dir: PathBuf,
    guard_in_sandbox: String,
    launcher_in_sandbox: String,
    run: PathBuf,
    bindings: Option<Value>,
    secrets: Option<inkibra_cell_executor::manifest::Secrets>,
    services: Option<inkibra_cell_executor::host::ServiceDirectory>,
}

impl HostBase {
    fn config(&self, bundle_dir: PathBuf, run: PathBuf) -> Config {
        Config {
            exe: self.exe.clone(),
            bun: self.bun.clone(),
            app_dir: self.app_dir.clone(),
            bundle_dir,
            guard_in_sandbox: self.guard_in_sandbox.clone(),
            launcher_in_sandbox: self.launcher_in_sandbox.clone(),
            // Opt-in audit log for verification harnesses (`celld-node`); off in production
            // so long-running nodes do not accumulate multi-gigabyte unrotated JSONL files.
            release_log: (std::env::var("INKIBRA_CELL_RELEASE_LOG").as_deref() == Ok("1"))
                .then(|| self.run.join("releases.jsonl")),
            run,
            // Bounds an executor's wait for celld's verdict; celld's own
            // durability timeout decides first.
            gate_timeout: Duration::from_secs(30),
            default_deadline: Duration::from_secs(10),
            // Warm executors per release (`INKIBRA_CELL_WARM_EXECUTORS`,
            // default 2): a cell's first start on a node skips a process
            // spawn while one waits. Each costs a process's memory for as
            // long as its release runs here, so a small node keeps fewer.
            pool_size: std::env::var("INKIBRA_CELL_WARM_EXECUTORS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(2),
            create_cells_on_demand: false,
            external_storage: true,
            // Events interleave at mediated I/O unless the node is told
            // otherwise (`INKIBRA_CELL_INTERLEAVE=0`: one handler at a time).
            interleave: std::env::var("INKIBRA_CELL_INTERLEAVE").as_deref() != Ok("0"),
            // Spike 9: executors forked from one template per node, which
            // imported the bundle once (`INKIBRA_CELL_TEMPLATE=1`).
            template: std::env::var("INKIBRA_CELL_TEMPLATE").as_deref() == Ok("1"),
            // Spike 9: cells per executor process (`INKIBRA_CELL_CELLS_PER_EXECUTOR`, default 1).
            cells_per_executor: std::env::var("INKIBRA_CELL_CELLS_PER_EXECUTOR")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(1),
            // Spike 10: the sharing policy (`INKIBRA_CELL_<KNOB>`) and the
            // bytecode executor (`INKIBRA_CELL_BYTECODE=1`).
            policy: inkibra_cell_executor::policy::Policy::from_env(),
            bytecode: std::env::var("INKIBRA_CELL_BYTECODE").as_deref() == Ok("1"),
            db_file: "db.sqlite".into(),
            inspect: false,
        }
    }

    /// A debugging session's host (`cell dev debug`): its processes start
    /// with Bun's inspector, on their own (a forked one would lose it), few
    /// enough that a breakpoint is in one place per node; and a pause in a
    /// debugger does not fail its calls, its durability wait or its stall
    /// limit before the session is over (`left`).
    fn debug_config(mut cfg: Config, left: Duration) -> Config {
        cfg.inspect = true;
        cfg.template = false;
        cfg.bytecode = false;
        cfg.pool_size = 1;
        cfg.cells_per_executor = cfg.cells_per_executor.max(64);
        cfg.default_deadline = cfg.default_deadline.max(left);
        cfg.gate_timeout = cfg.gate_timeout.max(left);
        cfg.policy.stall_ms = cfg.policy.stall_ms.max(left.as_millis() as u64);
        cfg
    }

    /// A host with what every release shares, for the environment whose
    /// keys begin with `prefix`; the caller gives it its bundle and manifest.
    fn host(
        &self,
        prefix: &str,
        bundle_dir: PathBuf,
        run: PathBuf,
        debug: Option<Duration>,
    ) -> Arc<Host> {
        let cfg = self.config(bundle_dir, run);
        let host = Host::new(match debug {
            Some(left) => Self::debug_config(cfg, left),
            None => cfg,
        });
        host.set_key_prefix(prefix);
        host.set_socket_sink(Arc::new(EngineSockets));
        host.set_authority(Arc::new(EngineAuthority));
        host.set_router(Arc::new(EngineRouter));
        host.set_node_services(Arc::new(EngineNode {
            prefix: prefix.to_string(),
        }));
        host.set_containers(Arc::new(EngineContainers));
        // The node's own configuration and secrets files are for a node
        // that runs one environment. On a fleet they would be every
        // environment's: each has its own sealed set instead.
        if !prefix.is_empty() {
            // Another deployment's cells and app are on this same fleet.
            host.set_local_services(Arc::new(EnvServices {
                prefix: prefix.to_string(),
            }));
        }
        if prefix.is_empty() {
            if let Some(bindings) = &self.bindings {
                host.set_bindings(bindings.clone());
            }
            if let Some(secrets) = &self.secrets {
                host.set_secrets(secrets.clone());
            }
        }
        if let Some(services) = &self.services {
            host.set_services(services.clone());
        }
        host
    }
}

/// Where a deployment's releases and an environment's state live (the Cell
/// CLI's layout, `cli/store.ts`): `releases/<id>.json`, `bundles/<sha256>.js`,
/// `envs/<env>/state.json` and `envs/<env>/ledger/<n>.json`; and where this
/// node reports its health (`envs/<env>/health/<node>.json`).
#[derive(Clone)]
struct ReleaseSource {
    environment: String,
    root: SourceRoot,
}

#[derive(Clone)]
enum SourceRoot {
    Dir(PathBuf),
    Bucket(Arc<dyn object_store::ObjectStore>, String),
}

impl SourceRoot {
    /// `s3://bucket[/prefix]`, `gs://bucket[/prefix]` or `file:///dir`.
    fn from_url(url: &str, what: &str) -> Result<Self> {
        let split = |rest: &str| -> (String, String) {
            let (bucket, prefix) = rest.split_once('/').unwrap_or((rest, ""));
            (bucket.to_string(), prefix.trim_end_matches('/').to_string())
        };
        if let Some(path) = url.strip_prefix("file://") {
            Ok(SourceRoot::Dir(PathBuf::from(path)))
        } else if let Some((bucket, prefix)) = url.strip_prefix("s3://").map(split) {
            // An S3-compatible endpoint (MinIO, R2) when one is named; AWS
            // itself otherwise (the region from AWS_REGION, as celld's own).
            let mut builder =
                object_store::aws::AmazonS3Builder::from_env().with_bucket_name(bucket);
            if let Some(endpoint) = std::env::var("INKIBRA_CELL_RELEASES_ENDPOINT")
                .or_else(|_| std::env::var("INKIBRA_CELL_STATE_ENDPOINT"))
                .or_else(|_| std::env::var("INKIBRA_CELL_FLEET_ENDPOINT"))
                .ok()
                .filter(|endpoint| !endpoint.is_empty())
            {
                builder = builder.with_endpoint(endpoint).with_allow_http(true);
            }
            let store = builder.build()?;
            Ok(SourceRoot::Bucket(Arc::new(store), prefix))
        } else if let Some((bucket, prefix)) = url.strip_prefix("gs://").map(split) {
            // Spike 13: Cloud Storage, authenticated like celld's own gs://
            // fleet bucket (Application Default Credentials: the VM's
            // service account through the metadata server).
            let store = object_store::gcp::GoogleCloudStorageBuilder::from_env()
                .with_bucket_name(bucket)
                .build()?;
            Ok(SourceRoot::Bucket(Arc::new(store), prefix))
        } else {
            anyhow::bail!("{what} is s3://bucket/..., gs://bucket/... or file:///...");
        }
    }

    /// celld's `Bucket` over this root, for celld's readers. A directory has none.
    fn bucket(&self) -> Option<crate::bucket::Bucket> {
        match self {
            SourceRoot::Dir(_) => None,
            SourceRoot::Bucket(store, prefix) => {
                // (A `Bucket`'s prefix is what every key begins with, its slash included.)
                let prefix = if prefix.is_empty() {
                    String::new()
                } else {
                    format!("{prefix}/")
                };
                Some(crate::bucket::Bucket::over_store(
                    store.clone(),
                    crate::bucket::StorageBackend::S3,
                    "releases".into(),
                    prefix,
                ))
            }
        }
    }

    /// The same store, under `path`.
    fn child(&self, path: &str) -> Self {
        match self {
            SourceRoot::Dir(dir) => SourceRoot::Dir(dir.join(path)),
            SourceRoot::Bucket(store, prefix) if prefix.is_empty() => {
                SourceRoot::Bucket(store.clone(), path.to_string())
            }
            SourceRoot::Bucket(store, prefix) => {
                SourceRoot::Bucket(store.clone(), format!("{prefix}/{path}"))
            }
        }
    }

    async fn read(&self, key: &str) -> Result<Option<Vec<u8>>> {
        match self {
            SourceRoot::Dir(dir) => match std::fs::read(dir.join(key)) {
                Ok(bytes) => Ok(Some(bytes)),
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(None),
                Err(error) => Err(error.into()),
            },
            SourceRoot::Bucket(store, prefix) => {
                let path = object_store::path::Path::from(format!("{prefix}/{key}"));
                match store.get(&path).await {
                    Ok(got) => Ok(Some(got.bytes().await?.to_vec())),
                    Err(object_store::Error::NotFound { .. }) => Ok(None),
                    Err(error) => Err(error.into()),
                }
            }
        }
    }

    /// A write whose failure matters (`put` is for reports, which are written again).
    async fn try_put(&self, key: &str, bytes: Vec<u8>) -> Result<()> {
        match self {
            SourceRoot::Dir(dir) => {
                let path = dir.join(key);
                if let Some(parent) = path.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let partial = path.with_extension("partial");
                std::fs::write(&partial, bytes)?;
                std::fs::rename(partial, path)?;
            }
            SourceRoot::Bucket(store, prefix) => {
                let path = object_store::path::Path::from(format!("{prefix}/{key}"));
                store.put(&path, bytes.into()).await?;
            }
        }
        Ok(())
    }

    async fn put(&self, key: &str, bytes: Vec<u8>) {
        match self {
            SourceRoot::Dir(dir) => {
                let path = dir.join(key);
                if let Some(parent) = path.parent() {
                    let _ = std::fs::create_dir_all(parent);
                }
                let partial = path.with_extension("partial");
                if std::fs::write(&partial, bytes).is_ok() {
                    let _ = std::fs::rename(partial, path);
                }
            }
            SourceRoot::Bucket(store, prefix) => {
                let path = object_store::path::Path::from(format!("{prefix}/{key}"));
                let _ = store.put(&path, bytes.into()).await;
            }
        }
    }
}

impl ReleaseSource {
    /// `INKIBRA_CELL_RELEASES`: the deployment whose head this node runs.
    fn from_env() -> Result<Option<Self>> {
        Self::from_var("INKIBRA_CELL_RELEASES")
    }

    /// `INKIBRA_CELL_STATE`: for a node that runs a configured bundle, the
    /// deployment whose environment it takes its flags, settings and limits
    /// from.
    fn state_from_env() -> Result<Option<Self>> {
        Self::from_var("INKIBRA_CELL_STATE")
    }

    fn from_var(var: &str) -> Result<Option<Self>> {
        let Ok(url) = std::env::var(var) else {
            return Ok(None);
        };
        let environment = std::env::var("INKIBRA_CELL_ENVIRONMENT")
            .with_context(|| format!("{var} needs INKIBRA_CELL_ENVIRONMENT"))?;
        Ok(Some(Self {
            environment,
            root: SourceRoot::from_url(&url, var)?,
        }))
    }

    /// The object, `None` when it does not exist, or the error reading it.
    /// A reader that must tell "absent" from "unreachable" uses this.
    async fn read(&self, key: &str) -> Result<Option<Vec<u8>>> {
        self.root.read(key).await
    }

    async fn get(&self, key: &str) -> Option<Vec<u8>> {
        self.root.read(key).await.ok().flatten()
    }

    async fn put(&self, key: &str, bytes: Vec<u8>) {
        self.root.put(key, bytes).await
    }

    fn state_key(&self) -> String {
        format!("envs/{}/state.json", self.environment)
    }

    fn ledger_key(&self, n: u64) -> String {
        format!("envs/{}/ledger/{n:08}.json", self.environment)
    }

    /// The environment as it is now (`cli/ledger.ts`): the cached state,
    /// or `known` when that is newer, rolled forward through every ledger
    /// entry after it. The cache may lag behind the ledger (a writer died
    /// between the two objects) or behind what this node already applied;
    /// neither moves the node backwards.
    async fn environment_state(&self, known: Option<&StateWire>) -> Result<Option<StateWire>> {
        let cached: Option<StateWire> = match self.read(&self.state_key()).await? {
            Some(bytes) => Some(
                serde_json::from_slice(&bytes)
                    .context("the environment's state.json does not parse")?,
            ),
            None => None,
        };
        let mut state = match (cached, known) {
            (Some(cached), Some(known)) if known.seq > cached.seq => known.clone(),
            (Some(cached), _) => cached,
            (None, Some(known)) => known.clone(),
            (None, None) => StateWire {
                seq: 0,
                hash: None,
                state: EnvStateWire {
                    head: None,
                    storage: Value::Null,
                    secrets: Value::Null,
                    services: Value::Null,
                    config: Value::Null,
                },
            },
        };
        while let Some(bytes) = self.read(&self.ledger_key(state.seq + 1)).await? {
            state = state.followed_by(&bytes)?;
        }
        Ok((state.seq > 0).then_some(state))
    }
}

/// An environment's state as nodes read it (`cli/ledger.ts` writes it): the
/// number and hash of the ledger entry it reflects, the head release, and the
/// values that change without a release.
#[derive(serde::Deserialize, PartialEq, Clone, Debug)]
struct StateWire {
    seq: u64,
    hash: Option<String>,
    state: EnvStateWire,
}

#[derive(serde::Deserialize, PartialEq, Clone, Debug)]
struct EnvStateWire {
    head: Option<String>,
    /// The storage graph, by cell type (absent until a release declares storage).
    #[serde(default)]
    storage: Value,
    /// The secret set (`{ set, names }`), once the environment has one.
    #[serde(default)]
    secrets: Value,
    /// Which environment of another deployment each `service()` reaches
    /// (`{ <deployment>: { environment: <id> } }`), where it is not the one
    /// of the same name.
    #[serde(default)]
    services: Value,
    /// Flags, settings, namespace limits and the environment's switches,
    /// with the version that counts their changes.
    config: Value,
}

#[derive(serde::Deserialize)]
struct LedgerEntryWire {
    n: u64,
    prev: Option<String>,
    state: EnvStateWire,
}

impl StateWire {
    /// The state after the ledger entry in `bytes`, which must be the next
    /// one and name this state's entry as the one before it.
    fn followed_by(&self, bytes: &[u8]) -> Result<StateWire> {
        use sha2::Digest;
        let entry: LedgerEntryWire = serde_json::from_slice(bytes)
            .with_context(|| format!("ledger entry {} does not parse", self.seq + 1))?;
        anyhow::ensure!(
            entry.n == self.seq + 1 && entry.prev == self.hash,
            "ledger entry {} does not follow entry {} (the chain is broken)",
            self.seq + 1,
            self.seq
        );
        let hash: String = sha2::Sha256::digest(bytes)
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        Ok(StateWire {
            seq: entry.n,
            hash: Some(hash),
            state: entry.state,
        })
    }

    fn config_version(&self) -> Option<u64> {
        self.state.config["version"].as_u64()
    }
}

#[derive(serde::Deserialize)]
struct ReleaseRecordWire {
    bundle: BundleWire,
    /// The release's app (its `Bun.serve()` entry), when it has one.
    #[serde(default)]
    app: Option<BundleWire>,
    /// The release's static assets: its index (`cli/assets.ts`).
    #[serde(default)]
    assets: Option<AssetsWire>,
    manifest: inkibra_cell_executor::manifest::Manifest,
}

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct AssetsWire {
    sha256: String,
    file_count: u32,
    total_bytes: u64,
}

#[derive(serde::Deserialize)]
struct BundleWire {
    sha256: String,
    /// How the bundle is stored (`cli/release.ts`): absent for the script
    /// itself (`bundles/<sha256>.js`), `gzip` for it compressed
    /// (`bundles/<sha256>.js.gz`). The address is the script's either way.
    #[serde(default)]
    encoding: Option<String>,
}

/// The most a stored bundle may decompress to: far above any release's
/// (the largest Worker is tens of MB), so a damaged or hostile object
/// cannot fill the node's memory.
const BUNDLE_MAX_BYTES: u64 = 1 << 30;

/// A release's bundle as its record names it: read from where its encoding
/// keeps it, decompressed, and checked against its address.
async fn read_bundle(source: &ReleaseSource, what: &str, wire: &BundleWire) -> Result<Vec<u8>> {
    let sha = &wire.sha256;
    let bytes = match wire.encoding.as_deref() {
        None => source
            .get(&format!("bundles/{sha}.js"))
            .await
            .with_context(|| format!("{what} {sha} is missing"))?,
        Some("gzip") => {
            let stored = source
                .get(&format!("bundles/{sha}.js.gz"))
                .await
                .with_context(|| format!("{what} {sha} (gzip) is missing"))?;
            let mut bytes = Vec::with_capacity(stored.len() * 5);
            std::io::Read::read_to_end(
                &mut std::io::Read::take(
                    flate2::read::GzDecoder::new(stored.as_slice()),
                    BUNDLE_MAX_BYTES + 1,
                ),
                &mut bytes,
            )
            .with_context(|| format!("{what} {sha} does not decompress"))?;
            anyhow::ensure!(
                (bytes.len() as u64) <= BUNDLE_MAX_BYTES,
                "{what} {sha} decompresses past {BUNDLE_MAX_BYTES} bytes"
            );
            bytes
        }
        Some(other) => {
            anyhow::bail!("{what} {sha} is stored as {other:?}, which this node does not read")
        }
    };
    use sha2::Digest;
    let digest: String = sha2::Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    anyhow::ensure!(
        &digest == sha,
        "{what} {sha} does not match its address ({digest})"
    );
    Ok(bytes)
}

impl BunEngine {
    /// Starts the executor host and its warm pool, inside the node's runtime.
    pub async fn start(node: &str) -> Result<()> {
        let exe = std::env::current_exe()?;
        let bun = real_bun(env_path("INKIBRA_CELL_BUN")?)?;
        let app_dir = env_path("INKIBRA_CELL_APP_DIR")?.canonicalize()?;
        let bundle_dir = env_path("INKIBRA_CELL_BUNDLE_DIR")?;
        let run = env_path("INKIBRA_CELL_RUN_DIR")?;
        std::fs::create_dir_all(&run)?;
        let in_sandbox = |path: &Path| -> Result<String> {
            Ok(format!(
                "/app/{}",
                path.strip_prefix(&app_dir)
                    .context("celld and libcellguard must live under INKIBRA_CELL_APP_DIR")?
                    .display()
            ))
        };
        let guard = exe.parent().context("exe dir")?.join("libcellguard.so");
        anyhow::ensure!(guard.exists(), "{} is missing", guard.display());
        // The deployment's configuration and secrets, handed to every cell
        // as its `env` (spike 7), and the service directory with the
        // environment's key (spike 11).
        let bindings = match std::env::var_os("INKIBRA_CELL_ENV_FILE") {
            Some(path) => {
                let bindings: Value = serde_json::from_slice(&std::fs::read(&path)?)
                    .context("INKIBRA_CELL_ENV_FILE is not JSON")?;
                anyhow::ensure!(
                    bindings.is_object(),
                    "INKIBRA_CELL_ENV_FILE must hold an object"
                );
                Some(bindings)
            }
            None => None,
        };
        let secrets = match std::env::var_os("INKIBRA_CELL_SECRETS_FILE") {
            Some(path) => {
                let secrets: Value = serde_json::from_slice(&std::fs::read(&path)?)
                    .context("INKIBRA_CELL_SECRETS_FILE is not JSON")?;
                Some(inkibra_cell_executor::manifest::Secrets::from_value(
                    &secrets,
                ))
            }
            None => None,
        };
        let services = if let Ok(services) = std::env::var("INKIBRA_CELL_SERVICES") {
            let deployments: HashMap<String, Vec<String>> = serde_json::from_str(&services)
                .context("INKIBRA_CELL_SERVICES must map deployments to node addresses")?;
            Some(inkibra_cell_executor::host::ServiceDirectory {
                deployments,
                key: std::env::var("INKIBRA_CELL_SERVICE_KEY").unwrap_or_default(),
            })
        } else {
            std::env::var("INKIBRA_CELL_SERVICE_KEY").ok().map(|key| {
                inkibra_cell_executor::host::ServiceDirectory {
                    deployments: HashMap::new(),
                    key,
                }
            })
        };
        let base = HostBase {
            exe: exe.clone(),
            bun,
            app_dir: app_dir.clone(),
            guard_in_sandbox: in_sandbox(&guard)?,
            launcher_in_sandbox: in_sandbox(&exe)?,
            run: run.clone(),
            bindings,
            secrets,
            services,
        };
        let fleet = Fleet::from_env()?;
        let session = format!(
            "{node}.{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis())
                .unwrap_or(0)
        );
        // Spike 12: release hosts' directories are this process's scratch
        // (bundles are fetched again by content address): a restarted node
        // in the same run directory would otherwise find its predecessor's
        // sockets there and fail to bind them.
        let _ = std::fs::remove_dir_all(run.join("releases"));
        let _ = std::fs::remove_dir_all(run.join("envs"));
        // A node of a fleet runs the environments its routing table lists,
        // and starts with none. Any other node runs one environment: with a
        // release source, that environment's head (waiting for it to have
        // one); otherwise the bundle and manifest it was configured with.
        // Either way it follows the environment's state for its flags,
        // settings and limits.
        let mut envs = HashMap::new();
        let mut only: Option<(Arc<Env>, Arc<Host>, Option<StateWire>)> = None;
        if fleet.is_none() {
            let source = ReleaseSource::from_env()?;
            let state_source = match ReleaseSource::state_from_env()? {
                Some(source) => Some(source),
                None => source.clone(),
            };
            // An environment imported from a checkpoint (`cell import`): its
            // cells are seeded from it, by the same scopes.
            let fork = std::env::var("INKIBRA_CELL_SEED_CHECKPOINT")
                .ok()
                .map(|checkpoint| Fork::new(String::new(), checkpoint));
            // `.../deployments/<d>`: the deployment's name is where its records are.
            let deployment = std::env::var("INKIBRA_CELL_RELEASES")
                .or_else(|_| std::env::var("INKIBRA_CELL_STATE"))
                .ok()
                .and_then(|url| {
                    url.trim_end_matches('/')
                        .rsplit('/')
                        .next()
                        .map(str::to_string)
                })
                .unwrap_or_default();
            let env = Arc::new(Env {
                fork,
                deployment,
                ..Env::new(
                    String::new(),
                    String::new(),
                    run.clone(),
                    source,
                    state_source,
                )
            });
            let (head, state) = match &env.source {
                Some(source) => {
                    let (state, release) = loop {
                        match source.environment_state(None).await {
                            Ok(Some(state)) => {
                                if let Some(release) = state.state.head.clone() {
                                    break (state, release);
                                }
                                eprintln!(
                                    "  releases: environment {} has no release yet",
                                    source.environment
                                );
                            }
                            Ok(None) => eprintln!(
                                "  releases: environment {} has no ledger yet",
                                source.environment
                            ),
                            Err(error) => eprintln!(
                                "  releases: reading environment {}: {error:#}",
                                source.environment
                            ),
                        }
                        crate::asyncrt::sleep(Duration::from_secs(2)).await;
                    };
                    let host = load_release(&base, &env, &release, &state.state.config).await?;
                    ensure_artifacts(source, &host.cfg.bundle_dir, &state.state.storage).await?;
                    ((release, host), Some(state))
                }
                None => {
                    let host = base.host("", bundle_dir.clone(), run.clone(), None);
                    if let Ok(bundle) = std::env::var("INKIBRA_CELL_BUNDLE") {
                        host.set_bundle(&bundle);
                    }
                    // Spike 11: the release manifest the host enforces.
                    if let Some(path) = std::env::var_os("INKIBRA_CELL_MANIFEST") {
                        let manifest: inkibra_cell_executor::manifest::Manifest =
                            serde_json::from_slice(&std::fs::read(&path)?)
                                .context("INKIBRA_CELL_MANIFEST is not a manifest")?;
                        host.set_manifest(manifest);
                    }
                    start_pool(&host).await;
                    (("local".to_string(), host), None)
                }
            };
            env.built
                .lock()
                .unwrap()
                .insert(head.0.clone(), head.1.clone());
            *env.storage.write().unwrap() = state
                .as_ref()
                .map_or(Value::Null, |s| s.state.storage.clone());
            *env.head.write().unwrap() = Some(head.clone());
            envs.insert(String::new(), env.clone());
            only = Some((env, head.1, state));
        }
        let switch_concurrency = std::env::var("INKIBRA_CELL_SWITCH_CONCURRENCY")
            .ok()
            .and_then(|v| v.parse::<usize>().ok())
            .unwrap_or(4)
            .max(1);
        let engine = Arc::new(BunEngine {
            envs: std::sync::RwLock::new(envs),
            fleet,
            routes_generation: std::sync::atomic::AtomicU64::new(0),
            hostnames: std::sync::RwLock::new(HashMap::new()),
            proxy: Mutex::new(None),
            core: OnceLock::new(),
            fleet_key: match std::env::var_os("INKIBRA_CELL_FLEET_KEY_FILE") {
                Some(path) => Some(crate::secrets::FleetKey::from_file(Path::new(&path))?),
                None => None,
            },
            switches: Arc::new(tokio::sync::Semaphore::new(switch_concurrency)),
            storage_refused: Mutex::new(HashMap::new()),
            stranded: Mutex::new(std::collections::HashSet::new()),
            census: Mutex::new(HashMap::new()),
            cell_hosts: Mutex::new(HashMap::new()),
            images: tokio::sync::Mutex::new(None),
            capabilities: tokio::sync::Mutex::new(CapabilitiesHelper::default()),
            loaders: tokio::sync::Mutex::new(HashMap::new()),
            loaded_workers: Mutex::new(HashMap::new()),
            held: Mutex::new(HashMap::new()),
            logs: Mutex::new(HashMap::new()),
            position_bases: Mutex::new(HashMap::new()),
            page_services: Mutex::new(HashMap::new()),
            stops_seen: Mutex::new(std::collections::HashSet::new()),
            lost_sockets: Mutex::new(std::collections::HashSet::new()),
            stops_watched: std::sync::atomic::AtomicBool::new(false),
            base,
            evicting: Mutex::new(std::collections::HashSet::new()),
            fresh: Mutex::new(std::collections::HashSet::new()),
            gates: Mutex::new(HashMap::new()),
            places: Mutex::new(HashMap::new()),
            session: session.clone(),
            node: node.to_string(),
            epochs: Mutex::new(HashMap::new()),
            requests: Mutex::new(HashMap::new()),
            events: Mutex::new(
                std::fs::OpenOptions::new()
                    .create(true)
                    .append(true)
                    .open(run.join("events.jsonl"))?,
            ),
            alarms: Mutex::new(HashMap::new()),
            alarm_observer: OnceLock::new(),
            arm_gates: Mutex::new(HashMap::new()),
            answered: Mutex::new(HashMap::new()),
            alarm_aborts: Mutex::new(HashMap::new()),
            aborted_at: Mutex::new(HashMap::new()),
            app: Mutex::new(None),
            app_socket: Mutex::new(None),
        });
        // Spike 8: the app process, hosted by the node (spike 2's Bun.serve()
        // adapter). Its `Bun.serve()` listens on a private socket; the node
        // owns the public port and proxies to it; its cell handles go over
        // its host channel into celld's dispatch (`EngineRouter`), exactly as
        // a cell's calls to other cells do. On a node that runs one
        // environment it belongs to the node, not to a release: a deploy
        // does not move it (spike 12). On a fleet each environment has its
        // own, part of its release, picked by the request's hostname.
        match (&only, std::env::var("INKIBRA_CELL_APP_LISTEN")) {
            (Some((_, host, _)), Ok(listen)) => {
                if let Ok(entry) = std::env::var("INKIBRA_CELL_APP_ENTRY") {
                    let socket = run.join("app.sock");
                    let _ = std::fs::remove_file(&socket);
                    let app = host.spawn_app(&socket, Path::new(&entry)).await?;
                    let proxy = inkibra_cell_executor::proxy::Proxy::start_on(
                        &listen,
                        &socket,
                        app_scheme()?,
                    )
                    .await?;
                    *engine.app_socket.lock().unwrap() = Some(socket.clone());
                    engine.event(
                        json!({ "t": "app", "session": session, "listen": listen, "pid": app.pid }),
                    );
                    *engine.app.lock().unwrap() = Some((app, proxy));
                }
            }
            (None, Ok(listen)) => {
                let routed = engine.clone();
                let resolve: inkibra_cell_executor::proxy::Resolve = Arc::new(move |hostname| {
                    let engine = routed.clone();
                    Box::pin(async move { engine.app_for(&hostname).await })
                });
                // Static assets are the node's to answer, before the app.
                let serving = engine.clone();
                let intercept: inkibra_cell_executor::proxy::Intercept =
                    Arc::new(move |hostname, method, target, headers| {
                        let engine = serving.clone();
                        Box::pin(async move {
                            if let Some(answer) = engine.release_nudge_ingress(&method, &target) {
                                return Some(answer);
                            }
                            engine
                                .asset_ingress(&hostname, &method, &target, &headers)
                                .await
                        })
                    });
                // A debugger's requests (`cell dev debug`).
                let debugging = engine.clone();
                let debugger: inkibra_cell_executor::proxy::Debugger =
                    Arc::new(move |method, target, headers| {
                        let engine = debugging.clone();
                        Box::pin(
                            async move { engine.debug_ingress(&method, &target, &headers).await },
                        )
                    });
                let proxy = inkibra_cell_executor::proxy::Proxy::start_routed_with(
                    &listen,
                    resolve,
                    intercept,
                    Some(debugger),
                    app_scheme()?,
                )
                .await?;
                engine.event(json!({ "t": "app-proxy", "session": session, "listen": listen }));
                *engine.proxy.lock().unwrap() = Some(proxy);
            }
            _ => {}
        }
        engine.event(json!({
            "t": "start", "session": session, "pid": std::process::id(),
            "fleet": engine.fleet.as_ref().map(|fleet| fleet.name.clone()),
            "environment": only.as_ref().and_then(|(_, _, state)| state.as_ref()).map(|s| json!({ "seq": s.seq, "head": s.state.head })),
        }));
        // A node that starts again first removes the containers its previous
        // process left (a crash or a kill with the machine alive): its cells
        // may be anywhere by now, and an object never has two.
        crate::container::reap_at_start(node).await;
        std::fs::write(
            run.join("ready.json"),
            json!({ "session": session, "pid": std::process::id() }).to_string(),
        )?;
        let _ = ENGINE.set(engine.clone());
        match only {
            Some((env, host, state)) => {
                engine.deploy_release(&env, &host);
                if let Some(state) = &state {
                    engine.apply_config(&env, state);
                    if let Err(error) = engine.apply_secrets(&env, state).await {
                        engine.event(json!({ "t": "secrets-error", "environment": env.label, "error": format!("{error:#}"), "session": session }));
                    }
                    *env.applied.lock().unwrap() = Some(state.clone());
                }
                engine.watch_environment(env);
            }
            None => engine.watch_fleet(),
        }
        engine.collect_logs();
        Ok(())
    }

    /// celld's core, once it runs: an environment that is stopped has its
    /// running cells stopped through it.
    pub fn set_core(&self, core: crate::actor::AppHandle) {
        let _ = self.core.set(core);
    }

    /// The environment a key belongs to: on a fleet, the one its
    /// `<deployment>$<environment id>$` names, if this node runs it.
    fn env_of_key(&self, key: &str) -> Option<Arc<Env>> {
        let envs = self.envs.read().unwrap();
        if self.fleet.is_none() {
            return envs.get("").cloned();
        }
        let mut parts = key.splitn(3, '$');
        let (deployment, id, _) = (parts.next()?, parts.next()?, parts.next()?);
        envs.get(&format!("{deployment}${id}$")).cloned()
    }

    fn env_of_scope(&self, scope: &str) -> Option<Arc<Env>> {
        self.env_of_key(scope.split_once(':')?.1)
    }

    /// By a running cell's executor id (`<class>/<key>`).
    fn env_of_id(&self, id: &str) -> Option<Arc<Env>> {
        self.env_of_key(id.split_once('/')?.1)
    }

    fn env_of_host(&self, host: &Host) -> Option<Arc<Env>> {
        self.envs.read().unwrap().get(host.key_prefix()).cloned()
    }

    fn all_envs(&self) -> Vec<Arc<Env>> {
        self.envs.read().unwrap().values().cloned().collect()
    }

    /// Fails for a cell whose environment this node does not run: one the
    /// fleet never had, or stopped, or deleted. Its requests, calls and
    /// alarms are refused before anything of it is restored or run.
    pub fn environment_refusal(&self, scope: &str) -> Result<()> {
        match self.env_of_scope(scope) {
            // (An idle environment's cell is not refused: starting it wakes the environment.)
            Some(env) if env.head().is_some() || env.is_idle() => Ok(()),
            Some(_) => anyhow::bail!("ENVIRONMENT: the environment of {scope} has no release yet"),
            None => anyhow::bail!("ENVIRONMENT: {scope} belongs to no environment this fleet runs"),
        }
    }

    /// Why the cell may not run now, if it may not: its environment is not
    /// run here, or its storage could not be brought to the head. Asked
    /// before anything is claimed or restored for the cell (a request, a
    /// due alarm).
    pub fn refusal(&self, scope: &str) -> Result<()> {
        self.environment_refusal(scope)?;
        self.stop_refusal(scope)?;
        self.storage_refusal(scope)
    }

    /// An operator's stop of this one cell (`cell stop`, in the
    /// environment's config: `stopped.<scope>`), while it stands: the cell
    /// does not run, on any node, until `cell start` removes it or its time
    /// is up. Its alarm stays armed and fires once it may run again.
    fn stopped(&self, scope: &str) -> Option<Value> {
        let env = self.env_of_scope(scope)?;
        let live = env.live.lock().unwrap();
        let stop = live.as_ref()?.get("stopped")?.get(scope)?.clone();
        let over = stop["untilMs"]
            .as_f64()
            .is_some_and(|until| until <= now_us() / 1000.0);
        (!over).then_some(stop)
    }

    /// An operator's retirement of this one cell (`cell retire`, in the
    /// environment's config: `retired.<scope>`): the cell does not run, on
    /// any node, and is not expected back. The entry outlives the cell's
    /// data (`cell purge`), so its id is not given to a new cell until
    /// `cell reuse` removes it.
    fn retired(&self, scope: &str) -> Option<Value> {
        let env = self.env_of_scope(scope)?;
        let live = env.live.lock().unwrap();
        live.as_ref()?.get("retired")?.get(scope).cloned()
    }

    /// A stop or a retirement of this one cell, whichever stands.
    pub fn stop_refusal(&self, scope: &str) -> Result<()> {
        if let Some(retired) = self.retired(scope) {
            anyhow::bail!(
                "CELL_RETIRED: an operator retired this cell ({}): {}{}",
                retired["by"].as_str().unwrap_or("unknown"),
                retired["reason"].as_str().unwrap_or("no reason given"),
                if retired["purgedAt"].is_string() {
                    " (its data was removed)"
                } else {
                    ""
                }
            );
        }
        match self.stopped(scope) {
            Some(stop) => anyhow::bail!(
                "CELL_STOPPED: an operator stopped this cell ({}): {}",
                stop["by"].as_str().unwrap_or("unknown"),
                stop["reason"].as_str().unwrap_or("no reason given")
            ),
            None => Ok(()),
        }
    }

    /// A cell's frame for a client's WebSocket held by an app process on
    /// this node (`<this node's internal address>|<environment prefix>|<n>`).
    pub fn deliver_socket(
        &self,
        socket: &str,
        frame: inkibra_cell_executor::protocol::SocketFrame,
    ) -> Result<(), WireError> {
        let mut parts = socket.splitn(3, '|');
        let (_, prefix) = (parts.next(), parts.next().unwrap_or_default());
        let env = self
            .envs
            .read()
            .unwrap()
            .get(prefix)
            .cloned()
            .ok_or_else(|| {
                err(
                    ErrorCode::NoEnvironment,
                    "the socket's environment is not running here",
                )
            })?;
        env.touch();
        let delivered = env.hosts().iter().fold(false, |any, host| {
            host.deliver_socket(socket, frame.clone()) || any
        });
        if delivered {
            Ok(())
        } else {
            Err(err(
                ErrorCode::NotFound,
                "no app process here holds that socket",
            ))
        }
    }

    /// `/cell-ws-out` on the internal listener: a frame from a cell on another node.
    pub fn socket_out(&self, body: &[u8]) -> Value {
        let message: Value = serde_json::from_slice(body).unwrap_or(Value::Null);
        let frame = serde_json::from_value::<inkibra_cell_executor::protocol::SocketFrame>(
            message["frame"].clone(),
        );
        match (message["socket"].as_str(), frame) {
            (Some(socket), Ok(frame)) => match self.deliver_socket(socket, frame) {
                Ok(()) => json!({ "ok": true }),
                Err(error) => json!({ "ok": false, "error": error }),
            },
            _ => {
                json!({ "ok": false, "error": err(ErrorCode::Application, "a frame names its socket") })
            }
        }
    }

    /// Wakes a cell (its owner starts it, bringing its storage to the head)
    /// and says where its storage is: `{ ok, storage }`, or `{ ok: false,
    /// error }` for a cell that is refused or could not start.
    pub async fn wake_cell(&self, scope: &str) -> Value {
        let Some(target) = target_of(scope) else {
            return json!({ "ok": false, "error": err(ErrorCode::Application, "scope has no class") });
        };
        let chain = Chain {
            id: format!("{:016x}", rand::random::<u64>()),
            stack: Vec::new(),
            deadline: now_us() / 1000.0 + 120_000.0,
            caller: Some("runtime".into()),
        };
        match EngineRouter
            .call(target, "__storage".into(), json!([]), Some(chain))
            .await
        {
            Ok(invoked) => json!({ "ok": true, "storage": invoked.value }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
    }

    /// `cell retire`: the cell drops its alarms (the runtime's `__retire`,
    /// on the node that owns it or the one that wakes it), before the
    /// retirement is recorded. They do not come back with `cell unretire`.
    pub async fn retire_cell(&self, scope: &str) -> Value {
        let Some(target) = target_of(scope) else {
            return json!({ "ok": false, "error": err(ErrorCode::Application, "scope has no class") });
        };
        let chain = Chain {
            id: format!("{:016x}", rand::random::<u64>()),
            stack: Vec::new(),
            deadline: now_us() / 1000.0 + 120_000.0,
            caller: Some("runtime".into()),
        };
        match EngineRouter
            .call(target, "__retire".into(), json!([]), Some(chain))
            .await
        {
            Ok(invoked) => json!({ "ok": true, "retired": invoked.value }),
            Err(error) => json!({ "ok": false, "error": error }),
        }
    }

    /// The answer for a caller of a cell that may not run: which of the two
    /// it is, and why.
    pub fn refusal_error(&self, scope: &str) -> Option<WireError> {
        if let Err(error) = self.environment_refusal(scope) {
            return Some(err(
                ErrorCode::NoEnvironment,
                format!("{error:#}")
                    .trim_start_matches("ENVIRONMENT: ")
                    .to_string(),
            ));
        }
        if let Err(error) = self.stop_refusal(scope) {
            let message = format!("{error:#}");
            return Some(match message.strip_prefix("CELL_RETIRED: ") {
                Some(why) => err(ErrorCode::CellRetired, why.to_string()),
                None => err(
                    ErrorCode::CellStopped,
                    message.trim_start_matches("CELL_STOPPED: ").to_string(),
                ),
            });
        }
        self.storage_refusal(scope).err().map(|error| {
            err(
                ErrorCode::MigrationRequired,
                format!("{error:#}")
                    .trim_start_matches("MIGRATION_REQUIRED: ")
                    .to_string(),
            )
        })
    }

    /// Follows the fleet's routing table (`cli/environments.ts`): every
    /// environment it lists as active runs here, with its own watcher,
    /// hosts and app process; one that is stopped or deleted stops. The
    /// node reports the generation it holds after each read, which is what
    /// `cell env create` waits for. A table that cannot be read changes
    /// nothing.
    fn watch_fleet(self: &Arc<Self>) {
        let engine = self.clone();
        crate::asyncrt::spawn(async move {
            let Some(fleet) = engine.fleet.as_ref() else {
                return;
            };
            let key = format!("routing/{}/routes.json", fleet.name);
            let mut rebalance_applied: Option<bool> = None;
            loop {
                match fleet.root.read(&key).await {
                    Ok(Some(bytes)) => match serde_json::from_slice::<RoutesWire>(&bytes) {
                        Ok(routes) => {
                            // The fleet's balancing switch, kept in the
                            // table so that a node that restarts holds it.
                            // Applied when it changes (and again until the
                            // node publishes load: there is nothing to
                            // switch before that), so a switch set on this
                            // node alone stands until the table next moves.
                            let paused = routes.rebalance.as_ref().is_some_and(|rebalance| rebalance.paused);
                            if rebalance_applied != Some(paused) && crate::ownership_store::set_rebalance_paused(paused) {
                                rebalance_applied = Some(paused);
                                engine.event(json!({ "t": "rebalance", "paused": paused, "generation": routes.generation, "session": engine.session }));
                            }
                            engine.apply_routes(fleet, routes)
                        }
                        Err(error) => engine.event(json!({ "t": "routes-error", "error": format!("the routing table does not parse: {error}"), "session": engine.session })),
                    },
                    Ok(None) => {}
                    Err(error) => engine.event(json!({ "t": "routes-error", "error": format!("{error:#}"), "session": engine.session })),
                }
                let report = json!({
                    "node": engine.node, "session": engine.session, "at_ms": now_us() / 1000.0,
                    // Where peers reach this node (a release nudge's fan-out).
                    "addr": engine.core.get().map(|core| core.advertise.clone()),
                    "generation": engine.routes_generation.load(std::sync::atomic::Ordering::SeqCst),
                    "environments": engine.envs.read().unwrap().len(),
                    "rebalance_paused": rebalance_applied,
                });
                fleet.root.put(&format!("routing/{}/nodes/{}.json", fleet.name, engine.node), report.to_string().into_bytes()).await;
                crate::asyncrt::sleep(fleet.poll).await;
            }
        })
        .detach();
    }

    fn apply_routes(self: &Arc<Self>, fleet: &Fleet, routes: RoutesWire) {
        use std::sync::atomic::Ordering;
        // The table only moves forward.
        if routes.generation <= self.routes_generation.load(Ordering::SeqCst) {
            return;
        }
        static ENVS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let active: HashMap<String, &RouteWire> = routes
            .environments
            .iter()
            .filter(|route| route.state == "active")
            .map(|route| (format!("{}${}$", route.deployment, route.id), route))
            .collect();
        let mut started = Vec::new();
        let mut stopped = Vec::new();
        {
            let mut envs = self.envs.write().unwrap();
            for (prefix, route) in &active {
                if envs.contains_key(prefix) {
                    continue;
                }
                let source = ReleaseSource {
                    environment: route.id.clone(),
                    root: fleet
                        .root
                        .child(&format!("deployments/{}", route.deployment)),
                };
                // A short directory: executors' sockets live under it.
                let run = self
                    .base
                    .run
                    .join("envs")
                    .join(ENVS.fetch_add(1, Ordering::SeqCst).to_string());
                let fork = route.fork.as_ref().map(|fork| {
                    Fork::new(
                        format!("{}${}$", route.deployment, fork.environment),
                        fork.checkpoint.clone(),
                    )
                });
                let env = Arc::new(Env {
                    fork,
                    deployment: route.deployment.clone(),
                    name: route.name.clone(),
                    ..Env::new(
                        prefix.clone(),
                        format!("{}/{}", route.deployment, route.name),
                        run,
                        Some(source.clone()),
                        Some(source),
                    )
                });
                envs.insert(prefix.clone(), env.clone());
                started.push((env, route.id.clone()));
            }
            let gone: Vec<String> = envs
                .keys()
                .filter(|prefix| !active.contains_key(*prefix))
                .cloned()
                .collect();
            for prefix in gone {
                if let Some(env) = envs.remove(&prefix) {
                    stopped.push(env);
                }
            }
        }
        *self.hostnames.write().unwrap() = active
            .iter()
            .flat_map(|(prefix, route)| {
                route
                    .hostnames
                    .iter()
                    .map(move |hostname| (hostname.to_ascii_lowercase(), prefix.clone()))
            })
            .collect();
        self.routes_generation
            .store(routes.generation, Ordering::SeqCst);
        for (env, id) in started {
            self.event(json!({ "t": "environment", "environment": env.label, "id": id, "generation": routes.generation, "session": self.session }));
            self.watch_environment(env);
        }
        for env in stopped {
            self.stop_environment(env, routes.generation);
        }
    }

    /// The fleet stopped or deleted the environment: nothing of it starts
    /// from now (it is no longer among `envs`), its running cells are
    /// stopped through celld (their writes flushed as for any eviction),
    /// then its processes end.
    fn stop_environment(self: &Arc<Self>, env: Arc<Env>, generation: u64) {
        env.stopped.store(true, std::sync::atomic::Ordering::SeqCst);
        let engine = self.clone();
        crate::asyncrt::spawn(async move {
            let started = std::time::Instant::now();
            let running = |engine: &BunEngine| -> Vec<String> {
                let hosts = env.hosts();
                engine.cell_hosts.lock().unwrap().iter().filter(|(_, (_, host))| hosts.iter().any(|h| Arc::ptr_eq(h, host))).map(|(id, _)| scope_of(id)).collect()
            };
            let cells = running(&engine).len();
            // An eviction waits for what the cell is doing (a call, a
            // firing): try for a minute, then end its processes.
            while started.elapsed() < Duration::from_secs(60) {
                let scopes = running(&engine);
                if scopes.is_empty() {
                    break;
                }
                if let Some(core) = engine.core.get() {
                    for scope in scopes {
                        engine.abort_alarm(&scope);
                        let _ = core.stop_cell(scope).await;
                    }
                }
                crate::asyncrt::sleep(Duration::from_millis(500)).await;
            }
            let left = running(&engine).len();
            // Its containers go with it: a cell's eviction keeps its
            // container for the cell's return, and these cells do not return.
            if let Some(containers) = crate::container::engine_if_ready() {
                for scope in containers.scopes() {
                    let of_env = scope.split_once(':').is_some_and(|(_, key)| !env.prefix.is_empty() && key.starts_with(env.prefix.as_str()));
                    if of_env {
                        containers.release(&scope, crate::container::Release::Destroy).await;
                    }
                }
            }
            if let Some(app) = env.app.lock().await.take() {
                drop(app.host.take_child(&app.executor));
            }
            engine.stop_loader(&env.prefix).await;
            // What its processes printed last, before their files go.
            engine.read_logs(&env);
            engine.ship_logs(&env, true).await;
            for host in env.hosts() {
                host.shutdown().await;
            }
            env.built.lock().unwrap().clear();
            *env.head.write().unwrap() = None;
            let _ = std::fs::remove_dir_all(&env.run);
            engine.event(json!({
                "t": "environment-stopped", "environment": env.label, "generation": generation, "cells": cells, "cut": left,
                "ms": started.elapsed().as_secs_f64() * 1000.0, "session": engine.session,
            }));
        })
        .detach();
    }

    /// The environment of `deployment` a `service()` call from the
    /// environment with `caller`'s prefix reaches: the one the caller's
    /// environment is bound to (`cell services bind`), else the one of the
    /// same name.
    fn service_environment(&self, caller: &str, deployment: &str) -> Result<Arc<Env>, WireError> {
        let envs = self.envs.read().unwrap();
        let from = envs.get(caller).ok_or_else(|| {
            err(
                ErrorCode::Unavailable,
                "the calling environment is not running here",
            )
        })?;
        let bound = from.applied.lock().unwrap().as_ref().and_then(|state| {
            state.state.services[deployment]["environment"]
                .as_str()
                .map(str::to_string)
        });
        let target = match &bound {
            Some(id) => envs.get(&format!("{deployment}${id}$")).cloned(),
            None => envs
                .values()
                .find(|env| env.deployment == deployment && env.name == from.name)
                .cloned(),
        };
        target.ok_or_else(|| {
            err(
                ErrorCode::Unavailable,
                match bound {
                    Some(id) => format!("{}'s service {deployment} is bound to environment {id}, which this fleet does not run", from.label),
                    None => format!("{deployment} has no environment named {} on this fleet: cell services bind {deployment} --to ENVIRONMENT --env {}", from.name, from.name),
                },
            )
        })
    }

    /// The environment that answers at `hostname`: the one that names it,
    /// else the one whose wildcard (`*<suffix>`, as `*--work-srv.example.com`
    /// for names a tenant makes up as it goes) it falls under, the longest
    /// suffix first.
    fn environment_at(&self, hostname: &str) -> Option<String> {
        environment_at(&self.hostnames.read().unwrap(), hostname)
    }

    /// The private socket of the app process that answers at `hostname`:
    /// the environment's app, on its head release, started by the first
    /// request. An unknown hostname (no environment, or one stopped or
    /// deleted) is a 404.
    async fn app_for(
        &self,
        hostname: &str,
    ) -> Result<(PathBuf, inkibra_cell_executor::proxy::Lease), (u16, String)> {
        let prefix = self.environment_at(hostname);
        let env = prefix.and_then(|prefix| self.envs.read().unwrap().get(&prefix).cloned());
        let Some(env) = env else {
            return Err((404, format!("no environment answers at {hostname}\n")));
        };
        // Held by the proxy until the response (its body included) is done.
        let in_use = InUse::new(env.clone());
        Ok((self.app_of(&env).await?, Box::new(in_use)))
    }

    /// The environment's app process's socket, started if it is not running.
    async fn app_of(&self, env: &Arc<Env>) -> Result<PathBuf, (u16, String)> {
        if let Err(error) = self.wake(env).await {
            return Err((503, format!("{} did not wake: {error:#}\n", env.label)));
        }
        let Some((release, host)) = env.head() else {
            return Err((503, format!("{} has no release yet\n", env.label)));
        };
        let mut app = env.app.lock().await;
        if let Some(running) = app.as_ref() {
            if running.release == release {
                return Ok(running.socket.clone());
            }
        }
        let entry = host.cfg.bundle_dir.join("app.js");
        if !entry.exists() {
            return Err((404, format!("{}'s release has no app\n", env.label)));
        }
        static APPS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let socket = env.run.join(format!(
            "app-{}.sock",
            APPS.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        let started = std::time::Instant::now();
        let executor = host.spawn_app(&socket, &entry).await.map_err(|error| {
            (
                502,
                format!("{}'s app did not start: {error:#}\n", env.label),
            )
        })?;
        self.event(json!({
            "t": "app", "environment": env.label, "release": release, "pid": executor.pid,
            "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session,
        }));
        // The head moved: the app process of the release before it finishes
        // what it is answering, then ends.
        if let Some(old) = app.replace(AppProcess {
            release,
            host,
            executor,
            socket: socket.clone(),
        }) {
            crate::asyncrt::spawn(async move {
                crate::asyncrt::sleep(Duration::from_secs(10)).await;
                drop(old.host.take_child(&old.executor));
            })
            .detach();
        }
        Ok(socket)
    }

    /// Spike 13 (`/healthz`): live executor processes, the worst run of
    /// consecutive executor start failures across release hosts, and the
    /// releases this node runs.
    pub fn executor_health(&self) -> (usize, u32, Vec<String>) {
        let mut health = (0, 0, Vec::new());
        for env in self.all_envs() {
            let built = env.built.lock().unwrap();
            health.0 += built
                .values()
                .map(|host| host.live_processes())
                .sum::<usize>();
            health.1 = health.1.max(
                built
                    .values()
                    .map(|host| host.spawn_failures())
                    .max()
                    .unwrap_or(0),
            );
            health.2.extend(
                built
                    .keys()
                    .map(|release| format!("{}{release}", env.prefix)),
            );
        }
        health
    }

    /// The release a cell starting now runs: its environment's head.
    fn release_for(&self, id: &str) -> Option<(String, Arc<Host>)> {
        self.env_of_id(id)?.head()
    }

    /// The host a running cell started on (its environment's head, for one
    /// that is starting).
    fn host_of(&self, id: &str) -> Option<Arc<Host>> {
        let running = self
            .cell_hosts
            .lock()
            .unwrap()
            .get(id)
            .map(|(_, host)| host.clone());
        running.or_else(|| self.release_for(id).map(|(_, host)| host))
    }

    fn release_of(&self, id: &str) -> String {
        let running = self
            .cell_hosts
            .lock()
            .unwrap()
            .get(id)
            .map(|(release, _)| release.clone());
        running
            .or_else(|| self.release_for(id).map(|(release, _)| release))
            .unwrap_or_default()
    }

    /// Counts for the cell's environment and `release`.
    fn record(&self, id: &str, release: &str, update: impl FnOnce(&mut ReleaseStats)) {
        if let Some(env) = self.env_of_id(id) {
            env.touch();
            update(
                env.stats
                    .lock()
                    .unwrap()
                    .entry(release.to_string())
                    .or_default(),
            );
        }
    }

    /// Follows the environment's state (`cli/ledger.ts`), every
    /// `INKIBRA_CELL_STATE_POLL_MS` (5 000: a bucket read per node per poll).
    /// A new head gets a host (its bundle fetched by content address, its
    /// manifest enforced), and the node's cells move to it a few at a time; a
    /// release that is no longer the head shuts down once its cells have
    /// left. New flags, settings and limits go to every host, which pushes
    /// them to every process. The node reports what it has applied at once,
    /// and its per-release counts every `INKIBRA_CELL_HEALTH_REPORT_S` (30).
    fn watch_environment(self: &Arc<Self>, env: Arc<Env>) {
        let engine = self.clone();
        let millis = |name: &str, default: u64| {
            Duration::from_millis(
                std::env::var(name)
                    .ok()
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(default),
            )
        };
        let poll = millis("INKIBRA_CELL_STATE_POLL_MS", 5000);
        // An idle environment is read less often: nothing of it runs here.
        let idle_poll = millis("INKIBRA_CELL_IDLE_POLL_MS", 30_000).max(poll);
        // On a fleet, an environment nothing has used for this long gives up
        // its processes (0: never).
        let idle_after = millis("INKIBRA_CELL_IDLE_MS", 300_000);
        crate::asyncrt::spawn(async move {
            let Some(source) = env.state_source.as_ref() else {
                return;
            };
            let follows_head = env.source.is_some();
            let report_every = Duration::from_secs(std::env::var("INKIBRA_CELL_HEALTH_REPORT_S").ok().and_then(|v| v.parse().ok()).unwrap_or(30));
            let mut last_report = std::time::Instant::now() - Duration::from_secs(3600);
            let mut moving = false;
            while !env.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                // What this node has applied: the watcher's, or a wake's.
                let current = env.applied.lock().unwrap().clone();
                match source.environment_state(current.as_ref()).await {
                    Ok(Some(state)) if current.as_ref() != Some(&state) => {
                        // An idle environment has no host to move: the state is
                        // noted, and its next use starts on the head as it is then.
                        let _one = env.waking.lock().await;
                        let idle = env.is_idle();
                        let head_changed = follows_head && !idle && head_key(&state) != env.head().map(|(release, _)| release);
                        // The secrets first: a new head's first cells start with them.
                        let applied = match engine.apply_secrets(&env, &state).await {
                            Ok(()) => match (&head_key(&state), head_changed) {
                                (Some(release), true) => engine.apply_head(&env, release, &state).await,
                                _ => Ok(()),
                            },
                            Err(error) => Err(error),
                        };
                        match applied {
                            Ok(()) => {
                                if state.config_version() != current.as_ref().and_then(StateWire::config_version) {
                                    engine.apply_config(&env, &state);
                                }
                                *env.applied.lock().unwrap() = Some(state.clone());
                                // Report at once: `cell deploy --wait` watches for this.
                                last_report = std::time::Instant::now() - Duration::from_secs(3600);
                            }
                            // The entry stays unapplied and is tried again at the next poll.
                            Err(error) => engine.event(json!({ "t": "release-error", "environment": env.label, "seq": state.seq, "error": format!("{error:#}"), "session": engine.session })),
                        }
                    }
                    // Nothing new here. A debugging session that ran out moves
                    // the cells back to the release's own host; a set with
                    // references follows its sources.
                    Ok(_) => {
                        if let (true, Some(state)) = (follows_head && !env.is_idle(), current.as_ref()) {
                            let wanted = head_key(state);
                            if wanted.is_some() && wanted != env.head().map(|(release, _)| release) {
                                let _one = env.waking.lock().await;
                                if let Err(error) = engine.apply_head(&env, wanted.as_deref().unwrap_or_default(), state).await {
                                    engine.event(json!({ "t": "release-error", "environment": env.label, "seq": state.seq, "error": format!("{error:#}"), "session": engine.session }));
                                }
                            }
                        }
                        let follows = env.sealed.lock().unwrap().as_ref().is_some_and(|(_, sealed)| sealed["references"].as_object().is_some_and(|r| !r.is_empty()));
                        if let (true, Some(state)) = (follows, current.as_ref()) {
                            if let Err(error) = engine.apply_secrets(&env, state).await {
                                engine.event(json!({ "t": "secrets-error", "environment": env.label, "error": format!("{error:#}"), "session": engine.session }));
                            }
                        }
                    }
                    Err(error) => engine.event(json!({ "t": "environment-error", "environment": env.label, "error": format!("{error:#}"), "session": engine.session })),
                }
                if follows_head && !env.stopped.load(std::sync::atomic::Ordering::SeqCst) {
                    // Report as soon as the last cell has moved to the head,
                    // as well as on the interval.
                    let moving_now = engine.move_misplaced_cells(&env) > 0;
                    let settled = moving && !moving_now;
                    moving = moving_now;
                    engine.retire_unused(&env).await;
                    if engine.fleet.is_some() && !idle_after.is_zero() && !moving_now {
                        engine.rest_if_idle(&env, idle_after).await;
                    }
                    if settled || last_report.elapsed() >= report_every {
                        last_report = std::time::Instant::now();
                        engine.report_health(&env, source).await;
                    }
                }
                // Until the next poll, or a nudge (a release landed).
                let pause = crate::asyncrt::sleep(if env.is_idle() { idle_poll } else { poll });
                let nudged = env.wake.notified();
                futures_util::pin_mut!(pause, nudged);
                futures_util::future::select(pause, nudged).await;
            }
        })
        .detach();
    }

    /// An environment nothing has used for `after` gives up its processes
    /// on this node: its app, its executors and their warm pool. It stays
    /// listed and followed; `wake` builds its head again at its next use.
    async fn rest_if_idle(&self, env: &Env, after: Duration) {
        let unused = |env: &Env| {
            uptime_ms().saturating_sub(env.last_used.load(std::sync::atomic::Ordering::Relaxed))
                >= after.as_millis() as u64
        };
        if env.is_idle()
            || env.head().is_none()
            || !unused(env)
            || env.sockets.load(std::sync::atomic::Ordering::Relaxed) > 0
            || env.busy()
        {
            return;
        }
        // A cell with an outbound WebSocket open is in use, whatever else is quiet.
        if env.hosts().iter().any(|host| host.websockets() > 0) {
            env.touch();
            return;
        }
        let _one = env.waking.lock().await;
        let hosts = env.hosts();
        let resident: Vec<String> = self
            .cell_hosts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, (_, host))| hosts.iter().any(|h| Arc::ptr_eq(h, host)))
            .map(|(id, _)| scope_of(id))
            .collect();
        if !unused(env) || env.busy() {
            return;
        }
        // celld keeps a cell resident until the node needs the room. An
        // unused environment's cells are put to sleep here (an eviction:
        // their writes are in the bucket, their alarms keep their wake
        // entries and wake the environment when due); it rests at a later
        // poll, once none is left.
        if !resident.is_empty() {
            if let Some(core) = self.core.get() {
                for scope in resident {
                    let _ = core.stop_cell(scope).await;
                }
            }
            return;
        }
        env.idle.store(true, std::sync::atomic::Ordering::SeqCst);
        *env.head.write().unwrap() = None;
        env.built.lock().unwrap().clear();
        if let Some(app) = env.app.lock().await.take() {
            drop(app.host.take_child(&app.executor));
        }
        for host in &hosts {
            host.shutdown().await;
        }
        let _ = std::fs::remove_dir_all(env.run.join("releases"));
        self.event(json!({ "t": "environment-idle", "environment": env.label, "hosts": hosts.len(), "session": self.session }));
        if let Some(source) = env.state_source.as_ref() {
            self.report_health(env, source).await;
        }
    }

    /// Builds an idle environment's head again, on the state as it is now.
    async fn wake(&self, env: &Env) -> Result<()> {
        env.touch();
        if !env.is_idle() {
            return Ok(());
        }
        let _one = env.waking.lock().await;
        if !env.is_idle() {
            return Ok(());
        }
        let started = std::time::Instant::now();
        let source = env
            .state_source
            .as_ref()
            .context("the environment has no state to read")?;
        let known = env.applied.lock().unwrap().clone();
        let state = source
            .environment_state(known.as_ref())
            .await?
            .context("the environment has no state")?;
        let release = head_key(&state).context("the environment has no release")?;
        self.apply_secrets(env, &state).await?;
        self.build_head(env, &release, &state).await?;
        self.apply_config(env, &state);
        *env.applied.lock().unwrap() = Some(state);
        env.touch();
        env.idle.store(false, std::sync::atomic::Ordering::SeqCst);
        self.event(json!({ "t": "environment-woke", "environment": env.label, "release": release, "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session }));
        self.report_health(env, source).await;
        Ok(())
    }

    /// The environment's flags, settings, namespace limits and switches go
    /// to every host, and are kept for hosts built later.
    fn apply_config(&self, env: &Env, state: &StateWire) {
        let config = state.state.config.clone();
        if !config.is_object() {
            return;
        }
        self.event(json!({ "t": "live", "environment": env.label, "version": config["version"], "seq": state.seq, "session": self.session }));
        *env.live.lock().unwrap() = Some(config.clone());
        for host in env.hosts() {
            host.set_live(config.clone());
        }
        // Cells an operator stopped (`cell stop`) that run here are put to
        // sleep: what each is doing ends first (a call, an alarm's firing
        // within its handoff grace), as for a stopped environment.
        let stopped: Vec<String> = ["stopped", "retired"]
            .iter()
            .filter_map(|kind| config[*kind].as_object())
            .flat_map(|cells| cells.keys().cloned())
            .collect();
        // A stop ends when `cell start` removes it or its time is up. The
        // cell's alarm may have come due meanwhile, and nothing on this node
        // need still hold a timer for it (it was put to sleep by force): the
        // node that owns the cell is told to look, once, when the stop ends.
        {
            let mut seen = self.stops_seen.lock().unwrap();
            seen.extend(
                stopped
                    .iter()
                    .filter(|scope| self.stop_refusal(scope).is_err())
                    .cloned(),
            );
            if !seen.is_empty()
                && !self
                    .stops_watched
                    .swap(true, std::sync::atomic::Ordering::SeqCst)
            {
                if let Some(engine) = ENGINE.get().cloned() {
                    crate::asyncrt::spawn(async move {
                        loop {
                            crate::asyncrt::sleep(Duration::from_secs(2)).await;
                            let ended: Vec<String> = {
                                let mut seen = engine.stops_seen.lock().unwrap();
                                let ended: Vec<String> = seen.iter().filter(|scope| engine.stop_refusal(scope).is_ok()).cloned().collect();
                                for scope in &ended {
                                    seen.remove(scope);
                                }
                                if seen.is_empty() {
                                    engine.stops_watched.store(false, std::sync::atomic::Ordering::SeqCst);
                                }
                                ended
                            };
                            if let Some(core) = engine.core.get() {
                                for scope in &ended {
                                    let _ = core.tx.send(crate::actor::Message::WakeHint {
                                        cell: scope.clone(),
                                        entry_ms: (now_us() / 1000.0) as i64,
                                        scope: celld_logic::WakeHintScope::Owned,
                                    });
                                }
                            }
                            if !ended.is_empty() {
                                engine.event(json!({ "t": "cells-started", "scopes": ended, "session": engine.session }));
                            }
                            if !engine.stops_watched.load(std::sync::atomic::Ordering::SeqCst) {
                                return;
                            }
                        }
                    })
                    .detach();
                } else {
                    self.stops_watched
                        .store(false, std::sync::atomic::Ordering::SeqCst);
                }
            }
        }
        let running: Vec<String> = {
            let places = self.places.lock().unwrap();
            stopped
                .into_iter()
                .filter(|scope| {
                    self.stop_refusal(scope).is_err()
                        && places.values().any(|(placed, _, _)| placed == scope)
                })
                .collect()
        };
        if let (false, Some(engine)) = (running.is_empty(), ENGINE.get().cloned()) {
            crate::asyncrt::spawn(async move {
                let started = std::time::Instant::now();
                let mut left = running;
                while !left.is_empty() && started.elapsed() < Duration::from_secs(60) {
                    if let Some(core) = engine.core.get() {
                        for scope in &left {
                            engine.abort_alarm(scope);
                            let _ = core.stop_cell(scope.clone()).await;
                        }
                    }
                    left.retain(|scope| engine.places.lock().unwrap().values().any(|(placed, _, _)| placed == scope));
                    if !left.is_empty() {
                        crate::asyncrt::sleep(Duration::from_millis(500)).await;
                    }
                }
                engine.event(json!({ "t": "cells-stopped", "left": left, "ms": started.elapsed().as_secs_f64() * 1000.0, "session": engine.session }));
            })
            .detach();
        }
    }

    /// The environment's secret set (`cli/secrets.ts`), when the state names
    /// another than the one this node has opened: every value opened with
    /// the fleet's key as this deployment's, this environment's value of
    /// its name, and handed to the environment's hosts in place of the set
    /// before. A value that does not open (sealed for another environment
    /// or name, or altered) is left out and reported; a set that cannot be
    /// read is an error, and the entry is tried again.
    async fn apply_secrets(&self, env: &Env, state: &StateWire) -> Result<()> {
        let Some(set) = state.state.secrets["set"].as_str() else {
            return Ok(());
        };
        let source = env
            .state_source
            .as_ref()
            .context("no source for the environment's secrets")?;
        let cached = env
            .sealed
            .lock()
            .unwrap()
            .clone()
            .filter(|(address, _)| address == set);
        let sealed = match cached {
            Some((_, sealed)) => sealed,
            None => {
                let sealed = read_secret_set(&source.root, set).await?;
                *env.sealed.lock().unwrap() = Some((set.to_string(), sealed.clone()));
                sealed
            }
        };
        // A reference (`cell secrets copy`) is another environment's secret:
        // it is opened from that environment's current set, as that
        // environment's value, so it follows the source when it rotates.
        let references: Vec<(String, String, String, String)> = sealed["references"]
            .as_object()
            .into_iter()
            .flatten()
            .filter_map(|(name, from)| {
                Some((
                    name.clone(),
                    from["deployment"].as_str()?.to_string(),
                    from["environment"].as_str()?.to_string(),
                    from["name"].as_str()?.to_string(),
                ))
            })
            .collect();
        let mut sources: std::collections::BTreeMap<(String, String), Option<String>> =
            std::collections::BTreeMap::new();
        for (_, deployment, environment, _) in &references {
            let key = (deployment.clone(), environment.clone());
            if !sources.contains_key(&key) {
                sources.insert(key, self.source_set(env, deployment, environment).await);
            }
        }
        // What is opened: this set, and each source's set as it is now.
        let opened = std::iter::once(set.to_string())
            .chain(
                sources
                    .iter()
                    .map(|((d, e), set)| format!("{d}/{e}={}", set.as_deref().unwrap_or("none"))),
            )
            .collect::<Vec<_>>()
            .join(" ");
        if env
            .secrets
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|(have, _)| have == &opened)
        {
            return Ok(());
        }
        let key = self.fleet_key.as_ref().context("the environment has secrets and this node has no fleet key (INKIBRA_CELL_FLEET_KEY_FILE)")?;
        let mut values = HashMap::new();
        let mut refused = Vec::new();
        for (name, value) in sealed["values"].as_object().into_iter().flatten() {
            match key.open(
                &env.deployment,
                &env.id,
                name,
                value.as_str().unwrap_or_default(),
            ) {
                Ok(opened) => {
                    values.insert(name.clone(), opened);
                }
                Err(error) => refused.push(json!({ "name": name, "error": format!("{error:#}") })),
            }
        }
        let mut source_values: HashMap<(String, String), Value> = HashMap::new();
        for (name, deployment, environment, source_name) in &references {
            let from = (deployment.clone(), environment.clone());
            let resolved: Result<String> = async {
                let address = sources
                    .get(&from)
                    .cloned()
                    .flatten()
                    .with_context(|| format!("{deployment}/{environment} has no secrets"))?;
                if !source_values.contains_key(&from) {
                    let root = self.deployment_root(env, deployment).with_context(|| {
                        format!("deployment {deployment} is not reachable from this node")
                    })?;
                    source_values.insert(from.clone(), read_secret_set(&root, &address).await?);
                }
                let value = source_values[&from]["values"][source_name.as_str()]
                    .as_str()
                    .with_context(|| {
                        format!("{deployment}/{environment} has no secret {source_name} of its own")
                    })?;
                key.open(deployment, environment, source_name, value)
            }
            .await;
            match resolved {
                Ok(value) => {
                    values.insert(name.clone(), value);
                }
                Err(error) => refused.push(json!({ "name": name, "from": format!("{deployment}/{environment}"), "error": format!("{error:#}") })),
            }
        }
        let mut names: Vec<&String> = values.keys().collect();
        names.sort();
        self.event(json!({
            "t": "secrets", "environment": env.label, "set": set, "seq": state.seq, "names": names, "refused": refused,
            "references": references.iter().map(|(name, d, e, n)| json!({ "name": name, "from": format!("{d}/{e}"), "as": n })).collect::<Vec<_>>(),
            "session": self.session,
        }));
        let secrets = inkibra_cell_executor::manifest::Secrets::from_map(values);
        *env.secrets.lock().unwrap() = Some((opened, secrets.clone()));
        for host in env.hosts() {
            host.set_secrets(secrets.clone());
        }
        Ok(())
    }

    /// Where `deployment`'s records are: the environment's own deployment,
    /// or, on a fleet, any deployment in the fleet's store.
    fn deployment_root(&self, env: &Env, deployment: &str) -> Option<SourceRoot> {
        if deployment == env.deployment {
            return env.state_source.as_ref().map(|source| source.root.clone());
        }
        self.fleet
            .as_ref()
            .map(|fleet| fleet.root.child(&format!("deployments/{deployment}")))
    }

    /// The address of `deployment`/`environment`'s current secret set: from
    /// memory when this node runs that environment, else from the bucket
    /// (read at most once a minute).
    async fn source_set(&self, env: &Env, deployment: &str, environment: &str) -> Option<String> {
        let running = self
            .envs
            .read()
            .unwrap()
            .get(&format!("{deployment}${environment}$"))
            .cloned();
        if let Some(running) = running {
            return running
                .applied
                .lock()
                .unwrap()
                .as_ref()
                .and_then(|state| state.state.secrets["set"].as_str().map(str::to_string));
        }
        let key = (deployment.to_string(), environment.to_string());
        if let Some((set, at)) = env.source_sets.lock().unwrap().get(&key).cloned() {
            if at.elapsed() < Duration::from_secs(60) {
                return set;
            }
        }
        let root = self.deployment_root(env, deployment)?;
        let state = ReleaseSource {
            environment: environment.to_string(),
            root,
        }
        .environment_state(None)
        .await
        .ok()
        .flatten();
        let set = state.and_then(|state| state.state.secrets["set"].as_str().map(str::to_string));
        env.source_sets
            .lock()
            .unwrap()
            .insert(key, (set.clone(), std::time::Instant::now()));
        set
    }

    /// `release` became the environment's head.
    async fn apply_head(
        self: &Arc<Self>,
        env: &Arc<Env>,
        release: &str,
        state: &StateWire,
    ) -> Result<()> {
        let before = env.head().map(|(release, _)| release);
        let host = self.build_head(env, release, state).await?;
        self.event(json!({ "t": "release-head", "environment": env.label, "session": self.session, "seq": state.seq, "release": release, "before": before }));
        // `onDeploy` runs when a release becomes the head; a debugging
        // session beginning or ending is the same release on another host.
        let base = |key: &str| key.strip_suffix(DEBUG_HEAD).unwrap_or(key).to_string();
        if before.as_deref().map(base) != Some(base(release)) {
            self.deploy_release(env, &host);
        }
        Ok(())
    }

    /// The host for `release`, with the environment's storage graph,
    /// secrets and live values, made the environment's head.
    async fn build_head(&self, env: &Env, release: &str, state: &StateWire) -> Result<Arc<Host>> {
        let built = env.built.lock().unwrap().get(release).cloned();
        let host = match built {
            Some(host) => host,
            None => load_release(&self.base, env, release, &state.state.config).await?,
        };
        // Every storage artifact a cell may need to reach this head, where
        // the head's processes can load it.
        let source = env.source.as_ref().context("no release source")?;
        ensure_artifacts(source, &host.cfg.bundle_dir, &state.state.storage).await?;
        *env.storage.write().unwrap() = state.state.storage.clone();
        env.built
            .lock()
            .unwrap()
            .insert(release.to_string(), host.clone());
        if let Some((_, secrets)) = env.secrets.lock().unwrap().clone() {
            host.set_secrets(secrets);
        }
        // The first head of an environment gets its flags and settings with it.
        let live = env.live.lock().unwrap().clone().or_else(|| {
            state
                .state
                .config
                .is_object()
                .then(|| state.state.config.clone())
        });
        if let Some(live) = live {
            host.set_live(live);
        }
        *env.head.write().unwrap() = Some((release.to_string(), host.clone()));
        Ok(host)
    }

    /// Moves each running cell that is not on the head onto it, in place
    /// (`switch_release`), a few at a time (`switches`).
    fn move_misplaced_cells(self: &Arc<Self>, env: &Arc<Env>) -> usize {
        let Some((wanted, _)) = env.head() else {
            return 0;
        };
        let hosts = env.hosts();
        let misplaced: Vec<(String, String, String)> = self
            .cell_hosts
            .lock()
            .unwrap()
            .iter()
            .filter(|(_, (_, host))| hosts.iter().any(|h| Arc::ptr_eq(h, host)))
            .filter_map(|(id, (release, _))| {
                (&wanted != release).then(|| (id.clone(), release.clone(), wanted.clone()))
            })
            .collect();
        let count = misplaced.len();
        for (id, from, to) in misplaced {
            // A namespace may hold a release for a cell's outbound
            // WebSockets (`sockets.onRelease: 'hold'`): the cell stays on
            // its release until they close, or the hold runs out.
            let old = self
                .cell_hosts
                .lock()
                .unwrap()
                .get(&id)
                .map(|(_, host)| host.clone());
            let hold = old
                .as_ref()
                .filter(|host| host.websockets_of(&id) > 0)
                .and_then(|host| {
                    let class = target_of(&scope_of(&id))?.cell;
                    host.manifest()?.socket_hold(&class)
                });
            match hold {
                Some(hold) => {
                    let (since, first) = {
                        let mut held = self.held.lock().unwrap();
                        let first = !held.contains_key(&id);
                        (
                            *held
                                .entry(id.clone())
                                .or_insert_with(std::time::Instant::now),
                            first,
                        )
                    };
                    if since.elapsed() < hold {
                        if first {
                            self.event(json!({ "t": "release-held", "scope": scope_of(&id), "from": from, "to": to, "hold_ms": hold.as_millis() as u64, "session": self.session }));
                        }
                        continue;
                    }
                }
                None => {}
            }
            let waited = self
                .held
                .lock()
                .unwrap()
                .remove(&id)
                .map(|since| since.elapsed().as_secs_f64() * 1000.0);
            if !self.evicting.lock().unwrap().insert(id.clone()) {
                continue;
            }
            let engine = self.clone();
            crate::asyncrt::spawn(async move {
                let Ok(_turn) = engine.switches.clone().acquire_owned().await else {
                    engine.evicting.lock().unwrap().remove(&id);
                    return;
                };
                let started = std::time::Instant::now();
                let result = engine.switch_release(&id).await;
                engine.evicting.lock().unwrap().remove(&id);
                engine.event(json!({
                    "t": "release-move", "scope": scope_of(&id), "from": from, "to": to, "ok": result.is_ok(), "held_ms": waited,
                    "ms": started.elapsed().as_secs_f64() * 1000.0, "error": result.err().map(|e| format!("{e:#}")), "session": engine.session,
                }));
            })
            .detach();
        }
        count
    }

    /// Spike 12: replaces a running cell's executor in place, on the same
    /// release (its node, epoch and database kept): what a Durable Object's
    /// reset is. The cell's gate held alone, as for a release switch.
    async fn reset_in_place(&self, id: &str) -> Result<()> {
        let gate = self.gate(id);
        let _alone = gate.write().await;
        let place = self.places.lock().unwrap().get(id).cloned();
        let Some((scope, epoch, dir)) = place else {
            return Ok(());
        };
        let Some((_, host)) = self.cell_hosts.lock().unwrap().get(id).cloned() else {
            return Ok(());
        };
        let target = target_of(&scope).with_context(|| format!("scope has no class: {scope}"))?;
        let unused = dir.join(".bun-replica-unused");
        let _ = host.remove_cell(id).await;
        let cell = host.install_cell(&target, &dir, &unused)?;
        cell.set_owner(&scope, epoch);
        self.mark_paged(&cell, &scope, epoch, &dir);
        cell.set_storage(self.storage_plan(&target.cell, StorageMode::Serve, &host));
        host.activate(&cell).await?;
        if self.places.lock().unwrap().get(id).map(|(_, e, _)| *e) != Some(epoch) {
            let _ = host.remove_cell(id).await;
            anyhow::bail!("{scope} was stopped during the reset");
        }
        Ok(())
    }

    /// The cell's gate (created on first use).
    fn gate(&self, id: &str) -> Arc<tokio::sync::RwLock<()>> {
        self.gates
            .lock()
            .unwrap()
            .entry(id.to_string())
            .or_default()
            .clone()
    }

    /// Spike 12: moves a running cell onto the head release
    /// **in place**: the same node, ownership epoch and database, only its
    /// executor replaced. Its gate held alone, the switch waits for the calls
    /// and alarm firing in flight to finish and holds new ones, stops the
    /// cell on its old release's host and starts it on the new one. Handing
    /// the cell to another node instead (an eviction) is refused while its
    /// alarm is imminent, which a busy ConstructCell's always is: the first
    /// rollouts under traffic stalled on that. A start that fails puts the
    /// cell back on the release it ran.
    async fn switch_release(self: &Arc<Self>, id: &str) -> Result<()> {
        // Quiesce as a handoff does: celld's `abort_alarm` gives a running
        // alarm the handoff grace (CELLD_ALARM_HANDOFF_GRACE_MS) and then cuts
        // it; it stays armed and fires again on the new release. A firing
        // holds the gate's read side for its whole run, so waiting for it
        // held this switch, and every call queued behind the switch, until
        // the alarm's own 15-minute deadline (spike 13).
        self.abort_alarm(&scope_of(id));
        let gate = self.gate(id);
        let _alone = gate.write().await;
        let place = self.places.lock().unwrap().get(id).cloned();
        let Some((scope, epoch, dir)) = place else {
            return Ok(());
        };
        let Some((from, old)) = self.cell_hosts.lock().unwrap().get(id).cloned() else {
            return Ok(());
        };
        let Some((to, new)) = self.release_for(id) else {
            return Ok(());
        };
        if to == from {
            return Ok(());
        }
        let target = target_of(&scope).with_context(|| format!("scope has no class: {scope}"))?;
        // A cell whose migration failed a moment ago waits out its backoff
        // where it is.
        if self.storage_refusal(&scope).is_err() {
            return Ok(());
        }
        let unused = dir.join(".bun-replica-unused");
        let db_path = dir.join(&new.cfg.db_file);
        let _ = old.remove_cell(id).await;
        // The cell is closed. If the new head's storage is another version,
        // settle the old one's housekeeping and migrate, in a process of its
        // own, before the new code opens it.
        // (Through celld's paged layer while the cell is being paged in: a
        // plain read of a file with holes fails, and a cell taken for
        // never-stored would skip its migration.)
        let before = self
            .storage_position(&scope, epoch, &db_path)
            .await
            .unwrap_or(StoragePosition::Fresh);
        let plan = self.storage_plan(&target.cell, StorageMode::Serve, &new);
        let behind = match (&plan, &before) {
            (Some(plan), StoragePosition::At { version, moving }) => {
                *moving || version != &plan.head
            }
            _ => false,
        };
        if behind {
            self.fill(&scope, epoch).await?;
        }
        // A cell that will take a recovery point is not migrated where it
        // stands: its history is cut here instead. It is closed without a
        // full image (what it wrote is made durable through its change
        // files) and woken again on this node, in its next epoch, where it
        // is found behind like any cell that was asleep: the point is then
        // a pin at that boundary, "the cell before this epoch", and nothing
        // is copied.
        if behind
            && self.takes_recovery_point(
                &scope,
                &target.cell,
                &before,
                plan.as_ref().map(|p| p.head.as_str()),
            )
        {
            if let (Some(ltx), Some(core)) = (LTX.get(), self.core.get().cloned()) {
                ltx.decline_snapshot(&scope, epoch);
                // Calls that arrive meanwhile are told to retry.
                self.stranded.lock().unwrap().insert(id.to_string());
                self.event(json!({ "t": "storage-reopen", "scope": scope, "epoch": epoch, "from": from, "to": to, "session": self.session }));
                let engine = self.clone();
                let scope = scope.clone();
                crate::asyncrt::spawn(async move {
                    let _ = core.stop_cell(scope.clone()).await;
                    let _ = engine.wake_cell(&scope).await;
                })
                .detach();
                return Ok(());
            }
        }
        let started = async {
            if behind {
                self.note_census(
                    &scope,
                    epoch,
                    &before,
                    plan.as_ref().map(|p| p.head.as_str()),
                )
                .await;
                self.to_head(&new, &target, &scope, epoch, &dir, false)
                    .await?;
                if let Some(plan) = &plan {
                    self.note_census(
                        &scope,
                        epoch,
                        &StoragePosition::At {
                            version: plan.head.clone(),
                            moving: false,
                        },
                        Some(&plan.head),
                    )
                    .await;
                }
            }
            let cell = new.install_cell(&target, &dir, &unused)?;
            cell.set_owner(&scope, epoch);
            self.mark_paged(&cell, &scope, epoch, &dir);
            cell.set_storage(self.storage_plan(&target.cell, StorageMode::Serve, &new));
            new.activate(&cell).await
        }
        .await;
        if let Err(error) = started {
            let _ = new.remove_cell(id).await;
            self.record(id, &to, |stats| stats.start_failures += 1);
            // The old release's code may run the cell again only if nothing
            // of the migration was committed: its storage is as it was.
            let after = read_storage_position(&db_path).unwrap_or(StoragePosition::Fresh);
            if behind && after != before {
                self.stranded.lock().unwrap().insert(id.to_string());
                self.event(json!({ "t": "storage-stranded", "scope": scope, "from": from, "to": to, "error": format!("{error:#}"), "session": self.session }));
                // Neither release's code may run it: it is put to sleep, and
                // its next start takes it up again (or finds it refused).
                if let Some(core) = self.core.get().cloned() {
                    let scope = scope.clone();
                    crate::asyncrt::spawn(async move {
                        let _ = core.stop_cell(scope).await;
                    })
                    .detach();
                }
                return Err(error);
            }
            let cell = old.install_cell(&target, &dir, &unused)?;
            cell.set_owner(&scope, epoch);
            self.mark_paged(&cell, &scope, epoch, &dir);
            cell.set_storage(self.storage_plan(&target.cell, StorageMode::Serve, &old));
            old.activate(&cell).await?;
            return Err(error);
        }
        self.stranded.lock().unwrap().remove(id);
        // Fenced meanwhile (the core stopped the cell): nothing of it may run.
        if self.places.lock().unwrap().get(id).map(|(_, e, _)| *e) != Some(epoch) {
            let _ = new.remove_cell(id).await;
            anyhow::bail!("{scope} was stopped during the switch");
        }
        self.record(id, &to, |stats| stats.starts += 1);
        self.cell_hosts
            .lock()
            .unwrap()
            .insert(id.to_string(), (to, new));
        Ok(())
    }

    /// Shuts down release hosts nothing names and no cell runs on.
    async fn retire_unused(&self, env: &Env) {
        let head = env.head().map(|(release, _)| release);
        let retired: Vec<(String, Arc<Host>)> = {
            let in_use: Vec<Arc<Host>> = self
                .cell_hosts
                .lock()
                .unwrap()
                .values()
                .map(|(_, host)| host.clone())
                .collect();
            let mut built = env.built.lock().unwrap();
            let gone: Vec<String> = built
                .iter()
                .filter(|(id, host)| {
                    Some(*id) != head.as_ref() && !in_use.iter().any(|h| Arc::ptr_eq(h, host))
                })
                .map(|(id, _)| id.clone())
                .collect();
            gone.into_iter()
                .filter_map(|id| built.remove(&id).map(|host| (id, host)))
                .collect()
        };
        // An app process on a release that is no longer the head ends with it.
        if let Ok(mut app) = env.app.try_lock() {
            if app
                .as_ref()
                .is_some_and(|running| Some(&running.release) != head.as_ref())
            {
                if let Some(old) = app.take() {
                    drop(old.host.take_child(&old.executor));
                }
            }
        }
        for (id, host) in retired {
            host.shutdown().await;
            // Its bundle and sockets are this process's scratch.
            if host.cfg.bundle_dir.starts_with(env.run.join("releases")) {
                let _ = std::fs::remove_dir_all(&host.cfg.bundle_dir);
            }
            self.event(json!({ "t": "release-retired", "environment": env.label, "release": id, "session": self.session }));
        }
    }

    /// Writes what this node has applied and its per-release counts
    /// (`cli/release.ts` reads them: `cell status`, `cell deploy --wait`).
    async fn report_health(&self, env: &Env, source: &ReleaseSource) {
        let hosts = env.hosts();
        let cells: HashMap<String, usize> = self
            .cell_hosts
            .lock()
            .unwrap()
            .values()
            .filter(|(_, host)| hosts.iter().any(|h| Arc::ptr_eq(h, host)))
            .fold(HashMap::new(), |mut acc, (release, _)| {
                *acc.entry(release.clone()).or_default() += 1;
                acc
            });
        let processes: HashMap<String, Value> = env
            .built
            .lock()
            .unwrap()
            .iter()
            .map(|(release, host)| {
                let (holding, warm) = host.process_counts();
                let rss: Vec<f64> = holding.iter().map(|(_, rss)| (rss * 10.0).round() / 10.0).collect();
                let cells: Vec<usize> = holding.iter().map(|(cells, _)| *cells).collect();
                (release.clone(), json!({ "holding": holding.len(), "cells": cells, "rss_mib": rss, "warm": warm }))
            })
            .collect();
        let report = json!({
            "node": self.node, "session": self.session, "at_ms": now_us() / 1000.0,
            "seq": env.seq(),
            "idle": env.is_idle(),
            "migrations": {
                "paused": self.migrations_paused(env),
                "recent": { "ok": env.catch_ups.lock().unwrap().iter().filter(|ok| **ok).count(), "failed": env.catch_ups.lock().unwrap().iter().filter(|ok| !**ok).count() },
            },
            "head": env.head().map(|(release, _)| release),
            "releases": env.stats.lock().unwrap().clone(), "cells": cells, "processes": processes,
        });
        source
            .put(
                &format!("envs/{}/health/{}.json", source.environment, self.node),
                report.to_string().into_bytes(),
            )
            .await;
    }

    /// Spike 11: a release landed on this node: call `onDeploy` on each of
    /// its cells' declared keys, through celld's dispatch (the owner runs
    /// it; the cell records the release, so every node asking is harmless).
    fn deploy_release(self: &Arc<Self>, env: &Env, host: &Arc<Host>) {
        let Some(manifest) = host.manifest().cloned() else {
            return;
        };
        for (class, key) in manifest.deploy_targets() {
            // The key in this environment.
            let key = format!("{}{key}", env.prefix);
            let release = manifest.release_value();
            let session = self.session.clone();
            crate::asyncrt::spawn(async move {
                let started = std::time::Instant::now();
                let mut attempts = 0u32;
                loop {
                    attempts += 1;
                    let chain = Chain {
                        id: format!("{:016x}", rand::random::<u64>()),
                        stack: Vec::new(),
                        deadline: now_us() / 1000.0 + 30_000.0,
                        caller: Some("runtime".into()),
                    };
                    let result = EngineRouter
                        .call(CellRef::new(&class, &key), "__deploy".into(), json!([release]), Some(chain))
                        .await;
                    let done = result.is_ok() || started.elapsed() > Duration::from_secs(300);
                    if let Some(engine) = engine() {
                        engine.event(json!({
                            "t": "deploy", "cell": format!("{class}:{key}"), "release": release["id"], "session": session,
                            "attempt": attempts, "ok": result.is_ok(),
                            "value": result.as_ref().ok().map(|invoked| invoked.value.clone()),
                            "error": result.as_ref().err().map(|error| format!("{}: {}", error.code, error.message)),
                            "ms": started.elapsed().as_secs_f64() * 1000.0,
                        }));
                    }
                    if done {
                        return;
                    }
                    crate::asyncrt::sleep(Duration::from_millis(500)).await;
                }
            })
            .detach();
        }
    }

    /// Spike 11: another deployment's request at `/svc/` (`service()`):
    /// `POST /svc/call/<scope>` (a cell call) or `/svc/fetch/<path>` (the
    /// app process). The signature is checked against the environment's
    /// service key; the caller becomes `deployment:<name>`, named here.
    pub async fn service_entry(
        &self,
        method: &str,
        target: &str,
        headers: &[(String, String)],
        body: bytes::Bytes,
    ) -> (u16, Vec<(String, String)>, bytes::Bytes) {
        use inkibra_cell_executor::service;
        let header = |name: &str| {
            headers
                .iter()
                .find(|(k, _)| k.eq_ignore_ascii_case(name))
                .map(|(_, v)| v.clone())
        };
        let json_reply = |status: u16, value: Value| {
            (
                status,
                vec![("content-type".to_string(), "application/json".to_string())],
                bytes::Bytes::from(value.to_string()),
            )
        };
        let key = self
            .base
            .services
            .as_ref()
            .map(|services| services.key.clone())
            .unwrap_or_default();
        let (Some(from), Some(signature)) = (
            header(service::FROM_HEADER),
            header(service::SIGNATURE_HEADER),
        ) else {
            return json_reply(
                403,
                json!({ "ok": false, "error": err(ErrorCode::Capability, "an unsigned service request") }),
            );
        };
        if key.is_empty() {
            return json_reply(
                403,
                json!({ "ok": false, "error": err(ErrorCode::Capability, "this node takes no service calls (no key)") }),
            );
        }
        if let Some(scope) = target.strip_prefix("/svc/call/") {
            let request: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
            let Ok(mut chain) = serde_json::from_value::<Chain>(request["chain"].clone()) else {
                return json_reply(
                    400,
                    json!({ "ok": false, "error": err(ErrorCode::Application, "a service call needs a chain") }),
                );
            };
            if !service::verify(
                &key,
                &service::signing_input(&from, scope, &chain),
                &signature,
            ) {
                self.event(json!({ "t": "service-refused", "from": from, "scope": scope, "session": self.session }));
                return json_reply(
                    403,
                    json!({ "ok": false, "error": err(ErrorCode::Capability, "the service request's signature does not verify") }),
                );
            }
            let Some(target) = target_of(scope) else {
                return json_reply(
                    400,
                    json!({ "ok": false, "error": err(ErrorCode::Application, "scope has no class") }),
                );
            };
            chain.caller = Some(format!("deployment:{from}"));
            let method = request["method"].as_str().unwrap_or_default().to_string();
            let args = match &request["args"] {
                Value::Null => json!([]),
                args => args.clone(),
            };
            let result = EngineRouter.call(target, method, args, Some(chain)).await;
            return match result {
                Ok(invoked) => json_reply(200, json!({ "ok": true, "invoked": invoked })),
                Err(error) => json_reply(200, json!({ "ok": false, "error": error })),
            };
        }
        if let Some(path) = target.strip_prefix("/svc/fetch") {
            let chain: Option<Chain> =
                header("x-cell-chain").and_then(|c| serde_json::from_str(&c).ok());
            let Some(chain) = chain else {
                return json_reply(400, json!({ "error": "a service request needs its chain" }));
            };
            let path = if path.is_empty() { "/" } else { path };
            if !service::verify(
                &key,
                &service::signing_input(&from, &format!("{method} {path}"), &chain),
                &signature,
            ) {
                self.event(json!({ "t": "service-refused", "from": from, "path": path, "session": self.session }));
                return json_reply(
                    403,
                    json!({ "error": "the service request's signature does not verify" }),
                );
            }
            // (On a fleet a service request would have to name the
            // environment whose app it wants; that is not built.)
            let socket = self.app_socket.lock().unwrap().clone();
            let Some(socket) = socket else {
                return json_reply(
                    404,
                    json!({ "error": "this deployment hosts no app process" }),
                );
            };
            let mut forward: Vec<(String, String)> = headers
                .iter()
                .filter(|(k, _)| {
                    let k = k.to_ascii_lowercase();
                    k != service::CALLER_HEADER
                        && k != service::SIGNATURE_HEADER
                        && k != service::FROM_HEADER
                })
                .cloned()
                .collect();
            forward.push((
                service::CALLER_HEADER.to_string(),
                format!("deployment:{from}"),
            ));
            return match app_request(&socket, method, path, &forward, body).await {
                Ok(reply) => reply,
                Err(error) => json_reply(
                    502,
                    json!({ "error": format!("the app process: {error:#}") }),
                ),
            };
        }
        json_reply(404, json!({ "error": "no such service route" }))
    }

    fn event(&self, mut value: Value) {
        value["t_us"] = json!(now_us());
        let mut line = value.to_string().into_bytes();
        line.push(b'\n');
        let _ = self.events.lock().unwrap().write_all(&line);
    }

    fn epoch(&self, id: &str) -> Option<u64> {
        self.epochs.lock().unwrap().get(id).copied()
    }

    /// `cell inspect`: one cell as this node sees it. Whether it runs here,
    /// and then on what release, in which process, with what in flight; its
    /// storage position and any refusal; what the node's replication and
    /// disk hold of it; its last events; and (`store`) what the bucket holds.
    pub async fn inspect(&self, scope: &str, store: bool) -> Value {
        let Some(target) = target_of(scope) else {
            return json!({ "error": "scope has no class" });
        };
        let id = target.id();
        let place = self.places.lock().unwrap().get(&id).cloned();
        let hosted = self.cell_hosts.lock().unwrap().get(&id).cloned();
        let mut running = Value::Null;
        if let (Some((_, epoch, dir)), Some((release, host))) = (&place, &hosted) {
            let cell = host.held(&id);
            let executor = match &cell {
                Some(cell) => cell.active().await,
                None => None,
            };
            running = json!({
                "epoch": epoch,
                "release": release,
                "directory": dir.display().to_string(),
                "process": executor.as_ref().map(|executor| json!({
                    "executor": executor.eid,
                    "pid": executor.bun_pid(),
                    "callsInFlight": executor.in_flight.load(std::sync::atomic::Ordering::SeqCst),
                    "mostCallsAtOnce": executor.max_in_flight.load(std::sync::atomic::Ordering::SeqCst),
                })),
                "webSockets": host.websockets_of(&id),
                "beingPagedIn": self.filling(scope, *epoch).is_some(),
                "pageService": self.page_services.lock().unwrap().get(scope).map(|(_, service)| json!({
                    "asked": service.asked.load(std::sync::atomic::Ordering::Relaxed),
                    "fetched": service.faulted.load(std::sync::atomic::Ordering::Relaxed),
                })),
            });
        }
        let refusal = self.storage_refused.lock().unwrap().get(scope).map(|refusal| {
            json!({
                "failures": refusal.failures,
                "retryInMs": refusal.until.map(|until| until.saturating_duration_since(std::time::Instant::now()).as_millis() as u64),
                "waitsForARelease": refusal.until.is_none(),
            })
        });
        // The last events this node recorded for the cell (the end of its
        // event log; a busy node's older ones are not read).
        let events = {
            let path = self.base.run.join("events.jsonl");
            let scope = scope.to_string();
            tokio::task::spawn_blocking(move || {
                use std::io::{Read, Seek, SeekFrom};
                let mut recent: Vec<Value> = Vec::new();
                if let Ok(mut file) = std::fs::File::open(&path) {
                    let length = file.metadata().map(|metadata| metadata.len()).unwrap_or(0);
                    let _ = file.seek(SeekFrom::Start(length.saturating_sub(4 << 20)));
                    let mut text = String::new();
                    let _ = file.read_to_string(&mut text);
                    let needle = format!("\"scope\":\"{scope}\"");
                    for line in text.lines().filter(|line| line.contains(&needle)) {
                        if let Ok(event) = serde_json::from_str::<Value>(line) {
                            recent.push(event);
                        }
                    }
                }
                let from = recent.len().saturating_sub(25);
                recent.split_off(from)
            })
            .await
            .unwrap_or_default()
        };
        let replication = LTX.get().map(|ltx| ltx.inspect_local(scope));
        let bucket = match (store, LTX.get()) {
            (true, Some(ltx)) => Some(ltx.inspect_store(scope).await),
            _ => None,
        };
        json!({
            "node": self.node,
            "session": self.session,
            "scope": scope,
            "running": running,
            "alarm": self.alarms.lock().unwrap().get(scope).map(|alarm| format!("{alarm:?}")),
            "storage": {
                "position": self.census.lock().unwrap().get(scope).cloned(),
                "refused": refusal,
                // A release switch began its migration and did not finish:
                // neither release's code may run it until its next start.
                "stranded": self.stranded.lock().unwrap().contains(&id),
            },
            "heldForARelease": self.held.lock().unwrap().get(scope).map(|since| since.elapsed().as_millis() as u64),
            // An operator's `cell stop`, while it stands.
            "stopped": self.stopped(scope),
            // An operator's `cell retire` (and whether its data was removed).
            "retired": self.retired(scope),
            // A copy an operator recorded for it (`cell copy`): what a
            // node seeds it from the first time it starts it.
            "copy": self.env_of_scope(scope).and_then(|env| env.live.lock().unwrap().as_ref().and_then(|config| config.get("copies")?.get(scope).cloned())),
            // The sharing policy put it in a process of its own (it held its
            // process's thread, or its whole share of a core): for how long yet.
            "quarantinedForMs": hosted.as_ref().and_then(|(_, host)| host.quarantined_for(&id)).map(|left| left.as_millis() as u64),
            "replication": replication,
            "recentEvents": events,
            "store": bucket,
        })
    }

    /// Whether this node pages large cells in for its Bun executors
    /// (docs/paging.md): on unless `INKIBRA_CELL_PAGING=0`, where the
    /// executor's file layer was built beside this binary.
    pub fn pages(&self) -> bool {
        static ON: OnceLock<bool> = OnceLock::new();
        *ON.get_or_init(|| {
            std::env::var("INKIBRA_CELL_PAGING").map_or(true, |value| value != "0")
                && std::env::current_exe()
                    .ok()
                    .and_then(|exe| exe.parent().map(|dir| dir.join("libcellpager.so").exists()))
                    .unwrap_or(false)
        })
    }

    /// The registration of a cell that still has pages to fetch.
    fn filling(&self, scope: &str, epoch: u64) -> Option<String> {
        let ltx = LTX.get()?;
        ltx.filling(scope, epoch)
            .then(|| ltx.paged_vfs_name(scope, epoch))
            .flatten()
    }

    /// A cell's storage position, read through celld's paged layer while
    /// the cell is being paged in.
    async fn storage_position(
        &self,
        scope: &str,
        epoch: u64,
        db_path: &Path,
    ) -> Result<StoragePosition> {
        let vfs = self.filling(scope, epoch);
        let path = db_path.to_path_buf();
        tokio::task::spawn_blocking(move || read_storage_position_through(&path, vfs.as_deref()))
            .await?
    }

    /// Something is about to read all of the cell's file from another
    /// process (a migration, a housekeeping run): what is left of it is
    /// fetched first, and it is an ordinary cell from then on.
    async fn fill(&self, scope: &str, epoch: u64) -> Result<()> {
        if self.filling(scope, epoch).is_none() {
            return Ok(());
        }
        let started = std::time::Instant::now();
        let filled = LTX
            .get()
            .context("no replication")?
            .fill(scope, epoch)
            .await?;
        anyhow::ensure!(filled, "{scope} could not be fetched whole");
        self.event(json!({ "t": "paged-filled", "scope": scope, "epoch": epoch, "why": "its storage is behind the head", "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session }));
        Ok(())
    }

    /// Before a cell is started: when it is being paged in, its page service
    /// runs and its executor reads it through the pager, in one of the
    /// class's filling processes; otherwise it is an ordinary cell.
    fn mark_paged(
        &self,
        cell: &inkibra_cell_executor::host::Cell,
        scope: &str,
        epoch: u64,
        dir: &Path,
    ) {
        let paged = (|| {
            let vfs = self.filling(scope, epoch)?;
            let page_size = celld_ltx::paged_vfs::page_size(&vfs)?;
            let mut services = self.page_services.lock().unwrap();
            if services
                .get(scope)
                .is_none_or(|(served, _)| *served != epoch)
            {
                match crate::page_service::PageService::start(dir, &vfs, &dir.join("db.sqlite")) {
                    Ok(service) => {
                        if let Some((_, old)) = services.insert(scope.to_string(), (epoch, service))
                        {
                            old.stop();
                        }
                        self.event(json!({ "t": "paged", "scope": scope, "epoch": epoch, "page_size": page_size, "session": self.session }));
                    }
                    Err(error) => {
                        // Without its page service the cell cannot be read
                        // by an executor: the start fails, and is retried.
                        self.event(json!({ "t": "paged-error", "scope": scope, "epoch": epoch, "error": format!("{error:#}"), "session": self.session }));
                    }
                }
            }
            Some(page_size)
        })();
        cell.set_paged(paged);
    }

    /// The cell is stopped: its page service ends before the node closes
    /// the cell's file.
    fn stop_pages(&self, scope: &str) {
        let service = self.page_services.lock().unwrap().remove(scope);
        if let Some((epoch, service)) = service {
            service.stop();
            let filled = LTX.get().is_some_and(|ltx| !ltx.filling(scope, epoch));
            self.event(json!({
                "t": "paged-closed", "scope": scope, "epoch": epoch, "filled": filled,
                "asked": service.asked.load(std::sync::atomic::Ordering::Relaxed), "fetched": service.faulted.load(std::sync::atomic::Ordering::Relaxed), "session": self.session,
            }));
        }
    }

    /// The node acquired the cell and is about to restore it.
    pub fn restoring(&self, scope: &str, epoch: u64, fresh: bool) {
        self.event(
            json!({ "t": "restore", "scope": scope, "epoch": epoch, "fresh": fresh, "session": self.session }),
        );
    }

    /// The restore finished: `restored` is false when no replica existed, so
    /// this environment has never stored the cell (spike 12: an imported
    /// environment seeds it).
    pub fn restored(&self, scope: &str, epoch: u64, restored: bool) {
        if !restored {
            self.fresh
                .lock()
                .unwrap()
                .insert((scope.to_string(), epoch));
        }
    }

    /// The storage plan for a cell of `class` on `host`: the head's version
    /// and the graph, with each artifact where the host's processes see it.
    /// `None` when the host's release declares no storage for the class.
    fn storage_plan(&self, class: &str, mode: StorageMode, host: &Host) -> Option<AssignStorage> {
        host.manifest()?.cells.get(class)?.storage.as_ref()?;
        let env = self.env_of_host(host)?;
        let storage = env.storage.read().unwrap();
        let cell = storage.get(class)?;
        let head = cell["head"].as_str()?.to_string();
        let graph = cell["versions"]
            .as_object()?
            .iter()
            .map(|(version, entry)| {
                let hash = entry["artifact"].as_str().unwrap_or_default().to_string();
                (
                    version.clone(),
                    StorageVersionRef {
                        artifact: if hash.is_empty() {
                            String::new()
                        } else {
                            format!("/bundle/storage/{hash}.js")
                        },
                        hash,
                        from: entry["from"]
                            .as_array()
                            .map(|from| {
                                from.iter()
                                    .filter_map(|v| v.as_str().map(str::to_string))
                                    .collect()
                            })
                            .unwrap_or_default(),
                        fingerprint: entry["fingerprint"]
                            .as_str()
                            .filter(|f| !f.is_empty())
                            .map(str::to_string),
                    },
                )
            })
            .collect();
        let step_rows = std::env::var("INKIBRA_CELL_STORAGE_STEP_ROWS")
            .ok()
            .and_then(|v| v.parse().ok());
        Some(AssignStorage {
            mode,
            head,
            graph,
            step_rows,
        })
    }

    /// Fails at once for a cell whose storage could not be brought to the
    /// head, while the environment's state and the backoff stand.
    pub fn storage_refusal(&self, scope: &str) -> Result<()> {
        let seq = self.env_of_scope(scope).map_or(0, |env| env.seq());
        let mut refused = self.storage_refused.lock().unwrap();
        match refused.get(scope) {
            Some(refusal)
                if refusal.seq == seq
                    && refusal
                        .until
                        .is_none_or(|until| std::time::Instant::now() < until) =>
            {
                anyhow::bail!("MIGRATION_REQUIRED: {}", refusal.reason)
            }
            // The pause has passed: try again. The entry stays, for its count of failures.
            Some(refusal) if refusal.seq == seq => Ok(()),
            // Another state: a release may have given the cell a way forward.
            Some(_) => {
                refused.remove(scope);
                Ok(())
            }
            None => Ok(()),
        }
    }

    fn refuse_storage(&self, scope: &str, code: &str, reason: &str) {
        // A cell with no way forward waits for a release (the state's
        // sequence number changes). A failed attempt is tried again after a
        // pause, and after `STORAGE_ATTEMPTS` of them the cell waits for a
        // release too.
        let env = self.env_of_scope(scope);
        let seq = env.as_ref().map_or(0, |env| env.seq());
        let (failures, waits_for_release) = {
            let mut refused = self.storage_refused.lock().unwrap();
            let failures = refused
                .get(scope)
                .filter(|r| r.seq == seq)
                .map_or(0, |r| r.failures)
                + 1;
            let waits_for_release = matches!(
                code,
                "NO_PATH" | "REFUSED" | "UNKNOWN_VERSION" | "FINGERPRINT"
            ) || failures >= STORAGE_ATTEMPTS;
            refused.insert(
                scope.to_string(),
                StorageRefusal {
                    seq,
                    until: (!waits_for_release)
                        .then(|| std::time::Instant::now() + Duration::from_secs(5)),
                    failures,
                    reason: format!("{code}: {reason}"),
                },
            );
            (failures, waits_for_release)
        };
        self.event(json!({
            "t": "storage-refused", "scope": scope, "code": code, "reason": reason,
            "failures": failures, "until_release": waits_for_release, "session": self.session,
        }));
        if waits_for_release {
            // Where `cell migrations status` finds it.
            let last = self
                .census
                .lock()
                .unwrap()
                .get(scope)
                .and_then(|text| serde_json::from_str::<Value>(text).ok());
            let mut entry = last.unwrap_or_else(|| json!({ "versions": [], "moving": true }));
            entry["refused"] = json!(format!("{code}: {reason}"));
            entry["node"] = json!(self.node);
            entry["at_ms"] = json!(now_us() / 1000.0);
            if let Some(source) = env.and_then(|env| env.state_source.clone()) {
                let key = format!("envs/{}/census/{scope}.json", source.environment);
                crate::asyncrt::spawn(async move {
                    source.put(&key, entry.to_string().into_bytes()).await
                })
                .detach();
            }
            self.census.lock().unwrap().remove(scope);
        }
    }

    /// Runs the cell's catch-up on `host`, in a process of its own: each old
    /// version's housekeeping settled, each migration run. The cell must not
    /// be open anywhere else.
    #[allow(clippy::too_many_arguments)]
    async fn caught_up(
        &self,
        host: &Arc<Host>,
        target: &CellRef,
        scope: &str,
        epoch: u64,
        dir: &Path,
        seeding: Seeding,
        pinnable: bool,
    ) -> Result<()> {
        let plan = self
            .storage_plan(&target.cell, StorageMode::CatchUp, host)
            .context("the head declares no storage for this cell")?;
        let env = self.env_of_scope(scope);
        if seeding == Seeding::None {
            if let Some(env) = &env {
                // Migrations are paused (by the operator, or by this node
                // after too many failed): the cell waits as it is. Not a
                // failure of the cell's.
                if let Some(reason) = self.migrations_paused(env) {
                    self.hold_storage(scope, env.seq(), &format!("PAUSED: {reason}"));
                    anyhow::bail!("MIGRATION_REQUIRED: PAUSED: {reason}");
                }
                // The cell as it is now, kept before anything changes it
                // (docs/cell-migrations.md, "Recovery points"). Without the
                // copy there is no migration.
                if let Err(error) = self
                    .recovery_point(env, &target.cell, scope, epoch, dir, &plan.head, pinnable)
                    .await
                {
                    self.hold_storage(scope, env.seq(), &format!("RECOVERY_POINT: {error:#}"));
                    self.event(json!({ "t": "recovery-point-error", "scope": scope, "error": format!("{error:#}"), "session": self.session }));
                    anyhow::bail!("MIGRATION_REQUIRED: RECOVERY_POINT: {error:#}");
                }
            }
        }
        let started = std::time::Instant::now();
        let id = target.id();
        let unused = dir.join(".bun-replica-unused");
        let cell = host.install_cell(target, dir, &unused)?;
        cell.set_owner(scope, epoch);
        self.mark_paged(&cell, scope, epoch, dir);
        cell.set_storage(Some(plan));
        // A fork's never-stored cell, or a cell being restored: the copy
        // first, then its way to the head.
        if seeding != Seeding::None {
            cell.set_seed(SEED_FILE);
        }
        let activated = host.activate(&cell).await;
        let outcome = cell.storage_outcome();
        let _ = host.remove_cell(&id).await;
        let outcome = match (activated, outcome) {
            (Ok(_), Some(outcome)) => outcome,
            (Ok(_), None) => {
                json!({ "ok": false, "code": "CATCH_UP_FAILED", "message": "the process answered nothing about the cell's storage" })
            }
            // The process died, was killed or ran out of time: the attempt is in the cell's ledger.
            (Err(error), _) => {
                json!({ "ok": false, "code": "CATCH_UP_FAILED", "message": format!("{error:#}") })
            }
        };
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        let ok = outcome["ok"] == json!(true);
        if let Some(env) = &env {
            self.note_catch_up(env, ok, &outcome);
        }
        if ok {
            self.storage_refused.lock().unwrap().remove(scope);
            self.event(json!({ "t": "storage-caught-up", "scope": scope, "epoch": epoch, "outcome": outcome, "ms": ms, "session": self.session }));
            return Ok(());
        }
        let code = outcome["code"]
            .as_str()
            .unwrap_or("CATCH_UP_FAILED")
            .to_string();
        let message = outcome["message"].as_str().unwrap_or_default().to_string();
        self.refuse_storage(scope, &code, &message);
        anyhow::bail!("MIGRATION_REQUIRED: {code}: {message}")
    }

    /// Why this node starts no migration for the environment now, if it
    /// does not: the operator paused them (`cell migrations pause`), or
    /// this node did, after too many of its last ones failed.
    fn migrations_paused(&self, env: &Env) -> Option<String> {
        if env
            .live
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|live| live["environment"]["migrations"] == json!("paused"))
        {
            return Some(
                "migrations are paused for this environment (cell migrations resume)".into(),
            );
        }
        let mut auto = env.auto_paused.lock().unwrap();
        match auto.as_ref() {
            Some((seq, reason)) if *seq == env.seq() => Some(reason.clone()),
            Some(_) => {
                *auto = None;
                env.catch_ups.lock().unwrap().clear();
                None
            }
            None => None,
        }
    }

    /// A catch-up ended. When `INKIBRA_CELL_MIGRATION_PAUSE_FAILURES` (5) of
    /// this node's last `INKIBRA_CELL_MIGRATION_PAUSE_WINDOW` (10) failed,
    /// the node starts no more for the environment until its state changes:
    /// a migration that fails on real data is stopped after a handful of
    /// cells, not after every cell has tried it.
    fn note_catch_up(&self, env: &Env, ok: bool, outcome: &Value) {
        let number = |name: &str, default: usize| {
            std::env::var(name)
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(default)
        };
        let (window, limit) = (
            number("INKIBRA_CELL_MIGRATION_PAUSE_WINDOW", 10),
            number("INKIBRA_CELL_MIGRATION_PAUSE_FAILURES", 5),
        );
        let failed = {
            let mut last = env.catch_ups.lock().unwrap();
            last.push_back(ok);
            while last.len() > window {
                last.pop_front();
            }
            last.iter().filter(|ok| !**ok).count()
        };
        if ok || limit == 0 || failed < limit || env.auto_paused.lock().unwrap().is_some() {
            return;
        }
        let reason = format!(
            "{failed} of this node's last {window} migrations failed (the last: {}: {}); cell migrations resume, or a release, starts them again",
            outcome["code"].as_str().unwrap_or("CATCH_UP_FAILED"),
            outcome["message"].as_str().unwrap_or_default()
        );
        self.event(json!({ "t": "migrations-paused", "environment": env.label, "seq": env.seq(), "reason": reason, "session": self.session }));
        *env.auto_paused.lock().unwrap() = Some((env.seq(), reason));
    }

    /// The cell waits (a pause, a recovery point that could not be written):
    /// refused for a few seconds without counting against it.
    fn hold_storage(&self, scope: &str, seq: u64, reason: &str) {
        let mut refused = self.storage_refused.lock().unwrap();
        let failures = refused
            .get(scope)
            .filter(|r| r.seq == seq)
            .map_or(0, |r| r.failures);
        refused.insert(
            scope.to_string(),
            StorageRefusal {
                seq,
                until: Some(std::time::Instant::now() + Duration::from_secs(5)),
                failures,
                reason: reason.to_string(),
            },
        );
    }

    /// Before a cell's storage is migrated: its database as it is, copied
    /// to the bucket (`envs/<env>/recovery/<scope>/<version>.sqlite`, with
    /// a record beside it), so `cell restore` can bring it back. Taken
    /// unless the environment turned recovery points off (`cell env set
    /// --recovery-points off`) or every migration on the cell's way opted
    /// out (`migration({ recoveryPoint: false })`). A cell whose migration
    /// already began keeps the point it has: its database is no longer the
    /// one from before.
    #[allow(clippy::too_many_arguments)]
    async fn recovery_point(
        &self,
        env: &Env,
        class: &str,
        scope: &str,
        epoch: u64,
        dir: &Path,
        head: &str,
        pinnable: bool,
    ) -> Result<()> {
        let Some(source) = env.state_source.as_ref() else {
            return Ok(());
        };
        if env
            .live
            .lock()
            .unwrap()
            .as_ref()
            .is_some_and(|live| live["environment"]["recoveryPoints"] == json!("off"))
        {
            return Ok(());
        }
        let db = dir.join("db.sqlite");
        let StoragePosition::At {
            version,
            moving: false,
        } = read_storage_position(&db)?
        else {
            return Ok(());
        };
        if !wants_recovery_point(
            &env.storage.read().unwrap()[class]["versions"],
            &version,
            head,
        ) {
            return Ok(());
        }
        let started = std::time::Instant::now();
        let key = format!("envs/{}/recovery/{scope}/{version}", source.environment);
        // One point for one move: a cell that comes back to this node, or
        // another, partway through the same move (a node died; an attempt
        // failed and was undone) keeps the pin it has. What it holds now may
        // be a later state than the one the move began from.
        if let Ok(Some(existing)) = source.read(&format!("{key}.json")).await {
            if let Ok(existing) = serde_json::from_slice::<Value>(&existing) {
                if existing["pin"].is_object()
                    && existing["seq"] == json!(env.seq())
                    && existing["to"] == json!(head)
                {
                    return Ok(());
                }
            }
        }
        let bytes = tokio::task::spawn_blocking(move || serialize_sqlite(&db)).await??;
        let digest: String = {
            use sha2::Digest;
            sha2::Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        let size = bytes.len();
        // A pin, where the bucket already holds the cell as it is now
        // (`pinnable`): the cell was just restored into this epoch from its
        // earlier ones and nothing has opened it, so "before this epoch"
        // names it. Nothing is copied; celld keeps those epochs while the
        // pin stands, and a restore rebuilds the cell from them.
        let why_copy = if pinnable {
            "no replication"
        } else {
            "the cell has run in this epoch"
        };
        if let (true, Some(ltx)) = (pinnable, LTX.get()) {
            {
                let file = dir.join("db.sqlite");
                let content = tokio::task::spawn_blocking(move || content_digest(&file)).await??;
                ltx.set_recovery_pin(scope, true)
                    .await
                    .context("pinning the cell's history")?;
                let record = json!({
                    "scope": scope, "version": version, "to": head, "seq": env.seq(), "epoch": epoch,
                    "bytes": size, "sha256": digest, "at_ms": now_us() / 1000.0, "node": self.node,
                    "pin": { "below_epoch": epoch, "content": content },
                });
                source
                    .root
                    .try_put(&format!("{key}.json"), record.to_string().into_bytes())
                    .await
                    .context("writing the pin's record")?;
                self.event(json!({
                    "t": "recovery-point", "scope": scope, "version": version, "to": head, "bytes": size, "kind": "pin", "uploaded": 0,
                    "below_epoch": epoch, "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session,
                }));
                return Ok(());
            }
        }
        // A copy otherwise: the cell has written in this epoch (it was
        // awake when the release landed), so no boundary names it.
        source
            .root
            .try_put(&format!("{key}.sqlite"), bytes)
            .await
            .context("writing the cell's copy")?;
        let record = json!({
            "scope": scope, "version": version, "to": head, "seq": env.seq(), "epoch": epoch,
            "bytes": size, "sha256": digest, "at_ms": now_us() / 1000.0, "node": self.node,
        });
        source
            .root
            .try_put(&format!("{key}.json"), record.to_string().into_bytes())
            .await
            .context("writing the copy's record")?;
        self.event(json!({
            "t": "recovery-point", "scope": scope, "version": version, "to": head, "bytes": size, "kind": "copy", "uploaded": size,
            "why": why_copy,
            "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session,
        }));
        Ok(())
    }

    /// Whether moving this cell from where it is to `head` takes a recovery
    /// point (`recovery_point`'s own conditions).
    fn takes_recovery_point(
        &self,
        scope: &str,
        class: &str,
        at: &StoragePosition,
        head: Option<&str>,
    ) -> bool {
        let (
            Some(env),
            Some(head),
            StoragePosition::At {
                version,
                moving: false,
            },
        ) = (self.env_of_scope(scope), head, at)
        else {
            return false;
        };
        if env.state_source.is_none()
            || env
                .live
                .lock()
                .unwrap()
                .as_ref()
                .is_some_and(|live| live["environment"]["recoveryPoints"] == json!("off"))
        {
            return false;
        }
        let wanted = wants_recovery_point(
            &env.storage.read().unwrap()[class]["versions"],
            version,
            head,
        );
        wanted
    }

    /// What `cell restore` asked this cell to be brought back to, if it did
    /// and no node has done it yet: its recovery point at a version, or its
    /// copy in a checkpoint.
    async fn restore_requested(&self, env: &Env, scope: &str) -> Option<RestoreFrom> {
        let source = env.state_source.as_ref()?;
        let bytes = source
            .read(&format!(
                "envs/{}/recovery/{scope}/restore.json",
                source.environment
            ))
            .await
            .ok()??;
        let request: Value = serde_json::from_slice(&bytes).ok()?;
        if !request["done"].is_null() {
            return None;
        }
        match (request["version"].as_str(), request["checkpoint"].as_str()) {
            (_, Some(checkpoint)) => Some(RestoreFrom::Checkpoint(checkpoint.to_string())),
            (Some(version), None) => Some(RestoreFrom::Point(version.to_string())),
            (None, None) => None,
        }
    }

    /// The copy `from` names, checked against its record, written to the
    /// cell's directory as the seed that replaces what the cell holds.
    /// Returns the copy's size.
    async fn restore_seed(
        &self,
        env: &Env,
        scope: &str,
        dir: &Path,
        from: &RestoreFrom,
    ) -> Result<usize> {
        let source = env
            .state_source
            .as_ref()
            .context("no source for the cell's copy")?;
        let mut pinned: Option<Vec<u8>> = None;
        let (copy, expected, what) = match from {
            RestoreFrom::Point(version) => {
                let key = format!("envs/{}/recovery/{scope}/{version}", source.environment);
                let record: Value = serde_json::from_slice(
                    &source
                        .read(&format!("{key}.json"))
                        .await?
                        .with_context(|| format!("{scope} has no recovery point at {version}"))?,
                )?;
                // A pin: the cell as it was before that epoch, rebuilt now
                // from what its earlier epochs hold in the bucket.
                if let Some(below) = record["pin"]["below_epoch"].as_u64() {
                    let ltx = LTX.get().context("this node replicates no cells")?;
                    let snapshot = ltx
                        .restore_below(scope, Some(below))
                        .await?
                        .with_context(|| format!("{scope} has nothing below epoch {below}"))?;
                    // celld verified every file it applied and that each
                    // follows the one before. What is left to check is that
                    // this is the cell at the version the point was taken at.
                    match read_storage_position(snapshot.path())? {
                        StoragePosition::At {
                            version: at,
                            moving: false,
                        } if &at == version => {}
                        other => {
                            anyhow::bail!("{scope} below epoch {below} is {other:?}, not {version}")
                        }
                    }
                    // And that it holds what the cell held when it was pinned.
                    if let Some(expected) = record["pin"]["content"].as_str() {
                        let file = snapshot.path().to_path_buf();
                        let rebuilt =
                            tokio::task::spawn_blocking(move || content_digest(&file)).await??;
                        anyhow::ensure!(rebuilt == expected, "{scope} below epoch {below} is not the cell that was pinned (the bucket's history of it is incomplete or changed)");
                    }
                    self.event(json!({ "t": "restore-from-pin", "scope": scope, "version": version, "below_epoch": below, "session": self.session }));
                    pinned = Some(
                        tokio::task::spawn_blocking(move || serialize_sqlite(snapshot.path()))
                            .await??,
                    );
                }
                (
                    format!("{key}.sqlite"),
                    record["sha256"].as_str().unwrap_or_default().to_string(),
                    format!("recovery point at {version}"),
                )
            }
            RestoreFrom::Checkpoint(checkpoint) => {
                let manifest: Value = serde_json::from_slice(
                    &source
                        .read(&format!("checkpoints/{checkpoint}/manifest.json"))
                        .await?
                        .with_context(|| format!("checkpoint {checkpoint} has no manifest"))?,
                )?;
                let listed = manifest["cells"][scope]["sha256"]
                    .as_str()
                    .with_context(|| format!("checkpoint {checkpoint} does not hold {scope}"))?;
                (
                    format!("checkpoints/{checkpoint}/cells/{scope}.sqlite"),
                    listed.to_string(),
                    format!("copy in checkpoint {checkpoint}"),
                )
            }
        };
        let was_pinned = pinned.is_some();
        let bytes = match pinned {
            Some(bytes) => bytes,
            None => source
                .read(&copy)
                .await?
                .with_context(|| format!("{scope}'s {what} is missing"))?,
        };
        // (A pin's record holds the digest of the node's own file when it was
        // taken, which differs from the rebuilt one by the replica's own
        // bookkeeping row; it is not compared.)
        if !was_pinned {
            use sha2::Digest;
            let digest: String = sha2::Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            anyhow::ensure!(
                digest == expected,
                "{scope}'s {what} does not match its record"
            );
        }
        let file = dir.join(".seed.sqlite");
        std::fs::write(&file, &bytes)?;
        let payload = seed_payload(&file);
        let _ = std::fs::remove_file(&file);
        let mut payload = payload?;
        // Everything the cell holds now gives way to the copy.
        payload["replace"] = json!(true);
        std::fs::write(dir.join(SEED_FILE), payload.to_string())?;
        Ok(bytes.len())
    }

    /// Records how a restore ended: in the node's events, and, when the
    /// copy is in place, on the request (so no node does it again).
    async fn restore_done(
        &self,
        env: &Env,
        scope: &str,
        from: &RestoreFrom,
        restored: &Result<usize>,
        started: std::time::Instant,
    ) {
        let from = match from {
            RestoreFrom::Point(version) => json!({ "version": version }),
            RestoreFrom::Checkpoint(checkpoint) => json!({ "checkpoint": checkpoint }),
        };
        self.event(json!({
            "t": "storage-restored", "scope": scope, "from": from, "ok": restored.is_ok(), "bytes": restored.as_ref().ok(),
            "error": restored.as_ref().err().map(|e| format!("{e:#}")), "ms": started.elapsed().as_secs_f64() * 1000.0, "session": self.session,
        }));
        // A request that failed stays open: it is tried at the cell's next start.
        if let (Ok(_), Some(source)) = (restored, env.state_source.as_ref()) {
            let mut request = from;
            request["done"] = json!({ "at_ms": now_us() / 1000.0, "node": self.node, "ok": true });
            source
                .put(
                    &format!("envs/{}/recovery/{scope}/restore.json", source.environment),
                    request.to_string().into_bytes(),
                )
                .await;
        }
    }

    /// Brings a cell that is not at the head to it: restored from the copy
    /// `cell restore` named first, when it named one, then migrated like
    /// any cell behind the head.
    async fn to_head(
        &self,
        host: &Arc<Host>,
        target: &CellRef,
        scope: &str,
        epoch: u64,
        dir: &Path,
        pinnable: bool,
    ) -> Result<()> {
        let env = self.env_of_scope(scope);
        let requested = match &env {
            Some(env) => self.restore_requested(env, scope).await,
            None => None,
        };
        let (Some(env), Some(from)) = (env, requested) else {
            return self
                .caught_up(host, target, scope, epoch, dir, Seeding::None, pinnable)
                .await;
        };
        let started = std::time::Instant::now();
        let before = read_storage_position(&dir.join("db.sqlite")).ok();
        let restored: Result<usize> = async {
            let bytes = self.restore_seed(&env, scope, dir, &from).await?;
            self.storage_refused.lock().unwrap().remove(scope);
            let moved = self
                .caught_up(host, target, scope, epoch, dir, Seeding::Restore, false)
                .await;
            let _ = std::fs::remove_file(dir.join(SEED_FILE));
            // The copy is in place when the cell's storage is no longer what
            // it was; what failed then, if anything, is its way to the head.
            if let Err(error) = &moved {
                anyhow::ensure!(
                    read_storage_position(&dir.join("db.sqlite")).ok() != before,
                    "{error:#}"
                );
            }
            Ok(bytes)
        }
        .await;
        self.restore_done(&env, scope, &from, &restored, started)
            .await;
        restored?;
        // At the head now, or refused there for its own reason.
        match read_storage_position(&dir.join("db.sqlite"))? {
            StoragePosition::At {
                moving: false,
                version: at,
            } if self
                .storage_plan(&target.cell, StorageMode::Serve, host)
                .is_some_and(|plan| plan.head == at) =>
            {
                Ok(())
            }
            _ => anyhow::bail!("MIGRATION_REQUIRED: the restored copy is not at the head"),
        }
    }

    /// `cell restore`, asked of this node: the cell is woken (a cell that is
    /// not at the head is restored as it starts); one that runs here at the
    /// head is closed, restored and reopened. `NOT_OWNER` when the cell runs
    /// on another node: the command asks that one.
    pub async fn restore_now(&self, scope: &str) -> Value {
        let woken = self.wake_cell(scope).await;
        if woken["ok"] != json!(true) {
            return woken;
        }
        let (Some(target), Some(env)) = (target_of(scope), self.env_of_scope(scope)) else {
            return json!({ "ok": false, "error": err(ErrorCode::NoEnvironment, "the cell belongs to no environment this node runs") });
        };
        if self.restore_requested(&env, scope).await.is_none() {
            // Restored as it started, or nothing asked for.
            return json!({ "ok": true, "restored": false, "storage": woken["storage"] });
        }
        let id = target.id();
        if !self.places.lock().unwrap().contains_key(&id) {
            return json!({ "ok": false, "error": err(ErrorCode::NotOwner, "the cell runs on another node") });
        }
        match self.restore_in_place(&id).await {
            Ok(()) => json!({ "ok": true, "restored": true }),
            Err(error) => {
                json!({ "ok": false, "error": err(ErrorCode::MigrationRequired, format!("{error:#}")) })
            }
        }
    }

    /// A running cell is closed, its tables replaced with the copy `cell
    /// restore` named, brought to the head if the copy is behind it, and
    /// reopened on the same node, epoch and release. Its gate is held alone,
    /// as for a release switch: calls wait and then see the restored cell.
    async fn restore_in_place(&self, id: &str) -> Result<()> {
        self.abort_alarm(&scope_of(id));
        let gate = self.gate(id);
        let _alone = gate.write().await;
        let (scope, epoch, dir) = self
            .places
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .context("the cell is not running here")?;
        let (_, host) = self
            .cell_hosts
            .lock()
            .unwrap()
            .get(id)
            .cloned()
            .context("the cell is not running here")?;
        let target = target_of(&scope).with_context(|| format!("scope has no class: {scope}"))?;
        let env = self
            .env_of_scope(&scope)
            .context("the cell's environment is not running here")?;
        let Some(from) = self.restore_requested(&env, &scope).await else {
            return Ok(());
        };
        let unused = dir.join(".bun-replica-unused");
        let _ = host.remove_cell(id).await;
        let stored = self
            .storage_plan(&target.cell, StorageMode::Serve, &host)
            .is_some();
        let reopened = async {
            if stored {
                // The copy, then its way to the head, in a process of its own.
                self.to_head(&host, &target, &scope, epoch, &dir, false)
                    .await?;
            }
            let cell = host.install_cell(&target, &dir, &unused)?;
            cell.set_owner(&scope, epoch);
            self.mark_paged(&cell, &scope, epoch, &dir);
            cell.set_storage(self.storage_plan(&target.cell, StorageMode::Serve, &host));
            if !stored {
                // A type without declared storage: the copy as the cell reopens, before its code runs.
                let started = std::time::Instant::now();
                let seeded = self.restore_seed(&env, &scope, &dir, &from).await;
                if seeded.is_ok() {
                    cell.set_seed(SEED_FILE);
                }
                let activated = host.activate(&cell).await;
                let _ = std::fs::remove_file(dir.join(SEED_FILE));
                let restored = match (seeded, &activated) {
                    (Ok(bytes), Ok(_)) => Ok(bytes),
                    (Err(error), _) => Err(error),
                    (Ok(_), Err(error)) => Err(anyhow::anyhow!("{error:#}")),
                };
                self.restore_done(&env, &scope, &from, &restored, started)
                    .await;
                activated?;
                restored?;
                return anyhow::Ok(());
            }
            host.activate(&cell).await?;
            Ok(())
        }
        .await;
        if let Err(error) = reopened {
            // No code may run on what the cell holds now: it is put to sleep,
            // and its next start takes it up again (or finds it refused).
            let _ = host.remove_cell(id).await;
            self.stranded.lock().unwrap().insert(id.to_string());
            if let Some(core) = self.core.get().cloned() {
                crate::asyncrt::spawn(async move {
                    let _ = core.stop_cell(scope).await;
                })
                .detach();
            }
            return Err(error);
        }
        if self.places.lock().unwrap().get(id).map(|(_, e, _)| *e) != Some(epoch) {
            let _ = host.remove_cell(id).await;
            anyhow::bail!("{scope} was stopped during the restore");
        }
        Ok(())
    }

    /// After the cell's database is restored and before anything opens it:
    /// a cell behind the head is moved to it. A failure is remembered, and
    /// the cell's start then fails at once with the reason.
    /// `pinnable`: the database is the cell as its earlier epochs hold it in
    /// the bucket (restored from them into this epoch, nothing since), so a
    /// recovery point can name that instead of copying it.
    pub async fn prepare_storage(&self, scope: &str, epoch: u64, db_path: &Path, pinnable: bool) {
        let Some(target) = target_of(scope) else {
            return;
        };
        // An idle environment wakes for its cell (a failure is the start's to report).
        if let Some(env) = self.env_of_scope(scope) {
            let _ = self.wake(&env).await;
        }
        let Some((_, host)) = self.release_for(&target.id()) else {
            return;
        };
        let Some(plan) = self.storage_plan(&target.cell, StorageMode::Serve, &host) else {
            return;
        };
        let position = match self.storage_position(scope, epoch, db_path).await {
            Ok(position) => position,
            Err(error) => {
                self.event(json!({ "t": "storage-error", "scope": scope, "error": format!("{error:#}"), "session": self.session }));
                return;
            }
        };
        self.note_census(scope, epoch, &position, Some(&plan.head))
            .await;
        match &position {
            // A never-stored cell is created by its own executor.
            StoragePosition::Fresh => return,
            StoragePosition::At { version, moving } if version == &plan.head && !moving => return,
            StoragePosition::At { .. } => {}
        }
        // A cell that is behind is read whole by its migration, in a process
        // of its own: one that is being paged in is fetched whole first.
        if let Err(error) = self.fill(scope, epoch).await {
            self.event(json!({ "t": "storage-error", "scope": scope, "error": format!("{error:#}"), "session": self.session }));
            return;
        }
        let Some(dir) = db_path.parent() else {
            return;
        };
        // Its outcome is remembered either way; the start reads it.
        if self
            .to_head(&host, &target, scope, epoch, dir, pinnable)
            .await
            .is_ok()
        {
            // At the head now: the census no longer lists where it came from.
            self.note_census(
                scope,
                epoch,
                &StoragePosition::At {
                    version: plan.head.clone(),
                    moving: false,
                },
                Some(&plan.head),
            )
            .await;
        }
    }

    /// The census: which storage versions the cell may be at
    /// (`envs/<env>/census/<scope>.json`). A cell about to migrate is listed
    /// at both versions until a later restore finds it at the head, so the
    /// census may name a version the cell has left but never misses one it
    /// is at.
    async fn note_census(
        &self,
        scope: &str,
        epoch: u64,
        position: &StoragePosition,
        head: Option<&str>,
    ) {
        let env = self.env_of_scope(scope);
        let (Some(source), StoragePosition::At { version, moving }) = (
            env.as_ref().and_then(|env| env.state_source.as_ref()),
            position,
        ) else {
            return;
        };
        let mut versions = vec![version.clone()];
        let behind = head.is_some_and(|head| head != version) || *moving;
        if let (true, Some(head)) = (behind, head) {
            if head != version {
                versions.push(head.to_string());
            }
        }
        let entry = json!({ "versions": versions, "moving": behind });
        let text = entry.to_string();
        if self
            .census
            .lock()
            .unwrap()
            .get(scope)
            .is_some_and(|last| last == &text)
        {
            return;
        }
        let mut entry = entry;
        entry["epoch"] = json!(epoch);
        entry["node"] = json!(self.node);
        entry["at_ms"] = json!(now_us() / 1000.0);
        source
            .put(
                &format!("envs/{}/census/{scope}.json", source.environment),
                entry.to_string().into_bytes(),
            )
            .await;
        self.census.lock().unwrap().insert(scope.to_string(), text);
    }

    /// Starts the cell's executor on the restored database at `db_path`.
    pub async fn start_cell(&self, scope: &str, epoch: u64, db_path: &Path) -> Result<u64> {
        let target = target_of(scope).with_context(|| format!("scope has no class: {scope}"))?;
        let id = target.id();
        let dir = db_path.parent().context("cell database has no directory")?;
        let started = now_us();
        // Spike 12: a cell this environment has never stored (nothing was
        // restored: no replica exists, whatever the epoch) may be seeded from
        // the checkpoint it was imported from. An import that failed wrote
        // nothing, so the next activation seeds again.
        let fresh = self
            .fresh
            .lock()
            .unwrap()
            .remove(&(scope.to_string(), epoch));
        // The executor host keeps a capture process per cell only when it
        // owns storage; here it never starts one.
        let unused = dir.join(".bun-replica-unused");
        // A cell a release switch left without an executor was put to sleep:
        // this is its next start, through the storage checks again.
        self.stranded.lock().unwrap().remove(&id);
        // The release this cell runs: the head.
        self.environment_refusal(scope)?;
        self.stop_refusal(scope)?;
        if let Some(env) = self.env_of_scope(scope) {
            self.wake(&env)
                .await
                .with_context(|| format!("{scope}: waking its environment"))?;
        }
        let (release, host) = self
            .release_for(&id)
            .context("the cell's environment has no release")?;
        // A cell whose storage could not be brought to the head does not start.
        self.storage_refusal(scope)?;
        // A fork's never-stored cell begins as the checkpoint's copy of it,
        // before any of its code runs. A copy that cannot be read fails the
        // start (and is read again at the next): it is never taken for a
        // cell the checkpoint does not hold.
        let seed = match (fresh, self.env_of_scope(scope)) {
            (true, Some(env)) => match self
                .fork_seed(&env, scope, dir)
                .await
                .with_context(|| format!("{scope}: its copy in the fork's checkpoint"))?
            {
                Some(seed) => Some(seed),
                // `cell copy` / `cell move` put a copy of another
                // environment's cell here for it.
                None => self
                    .copy_seed(&env, scope, dir)
                    .await
                    .with_context(|| format!("{scope}: the copy an operator made for it"))?,
            },
            _ => None,
        };
        let mut seed_at_start = seed.is_some();
        if let Some(seed) = &seed {
            // A copy with a storage version goes to the head in a process of
            // its own (seeded there), as any cell behind the head does.
            if matches!(seed.position, StoragePosition::At { .. })
                && self
                    .storage_plan(&target.cell, StorageMode::CatchUp, &host)
                    .is_some()
            {
                self.caught_up(&host, &target, scope, epoch, dir, Seeding::Fork, false)
                    .await?;
                seed_at_start = false;
            }
        }
        let cell = host.install_cell(&target, dir, &unused)?;
        // The executor installs its alarm's writer identity under this epoch.
        cell.set_owner(scope, epoch);
        self.mark_paged(&cell, scope, epoch, dir);
        cell.set_storage(self.storage_plan(&target.cell, StorageMode::Serve, &host));
        if seed_at_start {
            cell.set_seed(SEED_FILE);
        }
        self.aborted_at.lock().unwrap().remove(scope);
        self.epochs.lock().unwrap().insert(id.clone(), epoch);
        let executor = match host.activate(&cell).await {
            Ok(executor) => executor,
            Err(error) => {
                self.epochs.lock().unwrap().remove(&id);
                let _ = host.remove_cell(&id).await;
                self.record(&id, &release, |stats| stats.start_failures += 1);
                return Err(error);
            }
        };
        if let Some(seed) = seed {
            let _ = std::fs::remove_file(dir.join(SEED_FILE));
            self.event(json!({
                "t": "seeded", "scope": scope, "epoch": epoch, "from": seed.from, "checkpoint": seed.checkpoint, "bytes": seed.bytes,
                "ms": (now_us() - started) / 1000.0, "session": self.session,
            }));
        }
        self.record(&id, &release, |stats| stats.starts += 1);
        self.cell_hosts
            .lock()
            .unwrap()
            .insert(id.clone(), (release.clone(), host));
        self.places
            .lock()
            .unwrap()
            .insert(id.clone(), (scope.to_string(), epoch, dir.to_path_buf()));
        self.event(json!({
            "t": "started", "scope": scope, "epoch": epoch, "session": self.session, "release": release,
            "executor": executor.eid, "start_ms": (now_us() - started) / 1000.0,
        }));
        Ok(executor.eid)
    }

    /// The seed for a never-stored cell of a forked environment: the
    /// checkpoint's copy of the same cell (the same class and key in the
    /// source environment), written to the cell's directory as the tables
    /// its executor imports. `None` when the environment is no fork or the
    /// checkpoint's manifest does not list the cell: the cell starts empty.
    /// A manifest or a listed copy that cannot be read, or that does not
    /// match its hash, is an error.
    async fn fork_seed(&self, env: &Env, scope: &str, dir: &Path) -> Result<Option<Seed>> {
        let (Some(fork), Some(source)) = (env.fork.as_ref(), env.source.as_ref()) else {
            return Ok(None);
        };
        let cells =
            fork.cells
                .get_or_try_init(|| async {
                    let key = format!("checkpoints/{}/manifest.json", fork.checkpoint);
                    let bytes = source.read(&key).await?.with_context(|| {
                        format!("checkpoint {} has no manifest", fork.checkpoint)
                    })?;
                    let manifest: Value = serde_json::from_slice(&bytes)
                        .with_context(|| format!("checkpoint {}'s manifest", fork.checkpoint))?;
                    let cells = manifest["cells"].as_object().with_context(|| {
                        format!("checkpoint {}'s manifest lists no cells", fork.checkpoint)
                    })?;
                    anyhow::Ok(
                        cells
                            .iter()
                            .map(|(scope, cell)| {
                                (
                                    scope.clone(),
                                    cell["sha256"].as_str().unwrap_or_default().to_string(),
                                )
                            })
                            .collect::<HashMap<_, _>>(),
                    )
                })
                .await?;
        let Some((class, key)) = scope.split_once(':') else {
            return Ok(None);
        };
        let from = format!(
            "{class}:{}{}",
            fork.source_prefix,
            key.strip_prefix(&env.prefix).unwrap_or(key)
        );
        let Some(expected) = cells.get(&from) else {
            return Ok(None);
        };
        let bytes = source
            .read(&format!(
                "checkpoints/{}/cells/{from}.sqlite",
                fork.checkpoint
            ))
            .await?
            .with_context(|| {
                format!(
                    "checkpoint {} lists {from} but holds no copy of it",
                    fork.checkpoint
                )
            })?;
        {
            use sha2::Digest;
            let digest: String = sha2::Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            anyhow::ensure!(
                &digest == expected,
                "checkpoint {}'s copy of {from} does not match its manifest",
                fork.checkpoint
            );
        }
        let file = dir.join(".seed.sqlite");
        std::fs::write(&file, &bytes)?;
        let read = (|| anyhow::Ok((read_storage_position(&file)?, seed_payload(&file)?)))();
        let _ = std::fs::remove_file(&file);
        let (position, payload) = read?;
        std::fs::write(dir.join(SEED_FILE), payload.to_string())?;
        Ok(Some(Seed {
            from,
            checkpoint: fork.checkpoint.clone(),
            bytes: bytes.len(),
            position,
        }))
    }

    /// The seed for a never-stored cell an operator copied here from another
    /// environment (`cell copy`, `cell move`): the environment's config
    /// names the copy (`copies.<scope>`: where it came from and its hash)
    /// and its bytes are under the environment's records
    /// (`envs/<env>/copies/<scope>.sqlite`). `None` when the config names
    /// none: the cell starts empty. A named copy that cannot be read, or
    /// that does not match its hash, is an error (the start fails and is
    /// tried again): the cell is never started empty in its place.
    async fn copy_seed(&self, env: &Env, scope: &str, dir: &Path) -> Result<Option<Seed>> {
        let copy = {
            let live = env.live.lock().unwrap();
            live.as_ref()
                .and_then(|config| config.get("copies")?.get(scope).cloned())
        };
        let Some(copy) = copy else {
            return Ok(None);
        };
        let source = env
            .state_source
            .as_ref()
            .context("no source for the cell's copy")?;
        let from = copy["from"].as_str().unwrap_or_default().to_string();
        let bytes = source
            .read(&format!(
                "envs/{}/copies/{scope}.sqlite",
                source.environment
            ))
            .await?
            .with_context(|| {
                format!("the config names a copy of {from} for {scope} but the bucket holds none")
            })?;
        {
            use sha2::Digest;
            let digest: String = sha2::Sha256::digest(&bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect();
            anyhow::ensure!(
                Some(digest.as_str()) == copy["sha256"].as_str(),
                "the copy of {from} for {scope} does not match its record"
            );
        }
        let file = dir.join(".seed.sqlite");
        std::fs::write(&file, &bytes)?;
        let read = (|| anyhow::Ok((read_storage_position(&file)?, seed_payload(&file)?)))();
        let _ = std::fs::remove_file(&file);
        let (position, payload) = read?;
        std::fs::write(dir.join(SEED_FILE), payload.to_string())?;
        Ok(Some(Seed {
            from,
            checkpoint: "copy".to_string(),
            bytes: bytes.len(),
            position,
        }))
    }

    /// Spike 12: `bunx cell export`: the cell's database as one SQLite file.
    /// A cell running here: the exact epoch it has published; otherwise its
    /// newest replica in the bucket (everything an acknowledged write proved
    /// durable, in the bucket posture). `None`: no such cell.
    pub async fn export_cell(
        &self,
        runtime: &crate::runtime::RuntimeManager,
        scope: &str,
    ) -> Result<Option<(Vec<u8>, &'static str, u64)>> {
        anyhow::ensure!(
            celld_logic::cell::valid_cell_scope(scope),
            "{scope} is not a cell scope"
        );
        let replication = runtime
            .replication
            .clone()
            .context("this node replicates no cells")?;
        let id = target_of(scope)
            .with_context(|| format!("scope has no class: {scope}"))?
            .id();
        // (A cell that is being paged in has no whole file here: its copy
        // is what the bucket holds of it.)
        if let Some(epoch) = self
            .epoch(&id)
            .filter(|epoch| replication.ltx().paged_vfs_name(scope, *epoch).is_none())
        {
            let active = scope.to_string();
            let replica = replication.clone();
            let snapshot =
                tokio::task::spawn_blocking(move || replica.snapshot_active(&active, epoch))
                    .await??;
            if let Some(snapshot) = snapshot {
                let bytes = tokio::task::spawn_blocking(move || serialize_sqlite(snapshot.path()))
                    .await??;
                return Ok(Some((bytes, "active", epoch)));
            }
        }
        match replication.restore_snapshot(scope).await? {
            Some(snapshot) => {
                let epoch = snapshot.epoch;
                let bytes = tokio::task::spawn_blocking(move || serialize_sqlite(snapshot.path()))
                    .await??;
                Ok(Some((bytes, "replicated", epoch)))
            }
            None => Ok(None),
        }
    }

    /// Fences the cell's executor (SIGKILL), before celld stops replication.
    pub async fn stop_cell(&self, scope: &str, epoch: u64, reason: &str) {
        let Some(target) = target_of(scope) else {
            return;
        };
        let id = target.id();
        {
            let mut epochs = self.epochs.lock().unwrap();
            if epochs.get(&id) != Some(&epoch) {
                return;
            }
            epochs.remove(&id);
        }
        let fenced_us = now_us();
        self.places.lock().unwrap().remove(&id);
        let report = match self.host_of(&id) {
            Some(host) => host.remove_cell(&id).await,
            None => Default::default(),
        };
        self.stop_pages(scope);
        self.cell_hosts.lock().unwrap().remove(&id);
        self.position_bases.lock().unwrap().remove(scope);
        self.gates.lock().unwrap().remove(&id);
        self.alarms.lock().unwrap().remove(scope);
        self.arm_gates.lock().unwrap().remove(scope);
        self.event(json!({
            "t": "fence", "scope": scope, "epoch": epoch, "session": self.session,
            "fenced_us": fenced_us, "reason": reason, "report": report,
        }));
    }

    /// One call to the cell: `{ method, args, chain }` in, `{ ok, ... }` out.
    ///
    /// A successful answer leaves ungated: celld gates the response on the
    /// request's own ticket, the write and observed positions it carries,
    /// exactly as for a V8 cell. (Taking a separate gate request for it
    /// would wait behind a draining node's quiesce, which holds new requests
    /// for the successor.) A failure was already gated inside the host.
    pub async fn fetch(&self, scope: &str, body: &[u8]) -> crate::js::HttpResponse {
        let called = self.call(scope, body).await;
        // An alarm this call armed must be discoverable (its wake entry
        // published) before the caller can see the answer.
        let gates = self
            .arm_gates
            .lock()
            .unwrap()
            .remove(scope)
            .unwrap_or_default();
        for gate in gates {
            let _ = gate.await;
        }
        let called = match called {
            // This node has seen a newer epoch answer for the cell: an
            // answer from this older one is a paused owner's, refused.
            Ok(invoked) if !self.saw_answer(scope, invoked.epoch) => Err(err(
                ErrorCode::StaleEpoch,
                format!(
                    "{scope}: epoch {} answered after a newer one",
                    invoked.epoch
                ),
            )),
            other => other,
        };
        let answered = called.as_ref().ok().map(|invoked| invoked.epoch);
        let (reply, positions) = match called {
            Ok(invoked) => {
                let positions = invoked
                    .ticket
                    .as_ref()
                    .map(|ticket| self.gate_positions(scope, ticket))
                    .unwrap_or((None, None));
                (
                    json!({ "ok": true, "invoked": invoked, "via": self.session }),
                    positions,
                )
            }
            Err(error) => (
                json!({ "ok": false, "error": error, "via": self.session }),
                (None, None),
            ),
        };
        let mut headers = vec![("content-type".into(), "application/json".into())];
        if let Some(epoch) = answered {
            headers.push((EPOCH_HEADER.into(), epoch.to_string()));
            headers.push((SESSION_HEADER.into(), self.session.clone()));
        }
        crate::js::HttpResponse {
            status: 200,
            headers,
            body: reply.to_string().into_bytes(),
            websocket: None,
            stream: None,
            write_position: positions.0,
            observed_position: positions.1,
        }
    }

    /// Records that `epoch` answered for `scope`; `false` when this node has
    /// already seen a newer epoch answer for it (a paused owner's late
    /// answer), which the caller must refuse.
    pub fn saw_answer(&self, scope: &str, epoch: u64) -> bool {
        let mut answered = self.answered.lock().unwrap();
        let newest = answered.entry(scope.to_string()).or_insert(0);
        if epoch < *newest {
            self.event(json!({ "t": "stale-answer-refused", "scope": scope, "epoch": epoch, "newest": *newest, "session": self.session }));
            return false;
        }
        *newest = epoch;
        true
    }

    /// The core's alarm observer (the one V8 turns report through).
    pub fn set_alarm_observer(&self, observer: crate::engine_api::AlarmObserver) {
        let _ = self.alarm_observer.set(observer);
    }

    /// The cell's committed alarm, as its executor last reported it.
    pub fn alarm_snapshot(&self, scope: &str) -> Option<celld_logic::wake::AlarmSnapshot> {
        self.alarms.lock().unwrap().get(scope).copied()
    }

    /// An executor reported its cell's committed alarm.
    fn alarm_moved(&self, cell: &str, alarm: &Value) {
        let scope = scope_of(cell);
        let Some(epoch) = self.epoch(cell) else {
            return;
        };
        let at_ms = alarm["at"].as_i64();
        let Some(writer) = alarm["epoch"]
            .as_str()
            .and_then(|hex| u64::from_str_radix(hex, 16).ok())
        else {
            return;
        };
        let snapshot = celld_logic::wake::AlarmSnapshot::committed(
            at_ms,
            celld_logic::wake::AlarmSource {
                id: celld_logic::wake::PublicationId {
                    epoch: writer,
                    sequence: alarm["sequence"].as_u64().unwrap_or(0),
                },
                position: alarm["position"].as_u64().unwrap_or(0),
            },
        );
        self.event(json!({
            "t": "alarm", "scope": scope, "epoch": epoch, "session": self.session,
            "at_ms": at_ms, "writer_epoch": writer, "sequence": alarm["sequence"],
        }));
        {
            let mut alarms = self.alarms.lock().unwrap();
            alarms.insert(scope.clone(), snapshot);
            if let Some(observe) = self.alarm_observer.get() {
                observe(scope.clone(), snapshot);
            }
        }
        if let Some(published) = crate::wake_entry::launch_arm_gate(&scope, snapshot) {
            // Once the wake entry is published, report the alarm again: the
            // core booked the report above uncovered, and an uncovered alarm
            // refuses the cell's eviction (spike 8: a handoff waited for its
            // drain deadline). The actor reads coverage for the report.
            let (forward, gate) = tokio::sync::oneshot::channel();
            let observed = scope.clone();
            crate::asyncrt::spawn(async move {
                let result = published
                    .await
                    .unwrap_or_else(|_| Err("arm gate dropped".to_string()));
                let ok = result.is_ok();
                let _ = forward.send(result);
                if !ok {
                    return;
                }
                if let Some(engine) = engine() {
                    let alarms = engine.alarms.lock().unwrap();
                    if let (Some(current), Some(observe)) =
                        (alarms.get(&observed), engine.alarm_observer.get())
                    {
                        observe(observed.clone(), *current);
                    }
                }
            })
            .detach();
            self.arm_gates
                .lock()
                .unwrap()
                .entry(scope)
                .or_default()
                .push(gate);
        }
    }

    /// Fires the cell's alarm: the runtime's `__alarm` method, delivered
    /// through the executor's input gate like any invocation. Answers the
    /// alarm as it stands afterwards and the write position the firing
    /// reached, which celld's core proves durable before it settles.
    pub async fn fire_alarm(
        &self,
        scope: &str,
        scheduled_ms: i64,
    ) -> Result<(celld_logic::wake::AlarmSnapshot, Option<u64>)> {
        let target = target_of(scope).with_context(|| format!("scope has no class: {scope}"))?;
        let epoch = self.epoch(&target.id());
        let started = now_us();
        let abort = Arc::new(tokio::sync::Notify::new());
        self.alarm_aborts
            .lock()
            .unwrap()
            .insert(scope.to_string(), abort.clone());
        if self
            .aborted_at
            .lock()
            .unwrap()
            .get(scope)
            .is_some_and(|at| at.elapsed() < Duration::from_secs(2))
        {
            abort.notify_one();
        }
        // A cell whose environment was stopped or deleted while it ran: its
        // handler is not called. The alarm stays as it is, unconsumed, for
        // the environment's return; the cell is being stopped meanwhile.
        let host = if self.env_of_scope(scope).is_some() {
            self.host_of(&target.id())
        } else {
            None
        };
        // (A failed firing leaves the alarm armed and covered, and the core
        // tries it again half a second later; the stop gets in between.)
        let Some(host) = host else {
            self.alarm_aborts.lock().unwrap().remove(scope);
            self.event(json!({ "t": "alarm-held", "scope": scope, "epoch": epoch, "scheduled_ms": scheduled_ms, "session": self.session }));
            anyhow::bail!(
                "ENVIRONMENT: {scope} belongs to no environment this fleet runs; its alarm is held"
            );
        };
        // Held for the firing: a release switch waits for it (spike 12).
        let gate = self.gate(&target.id());
        let _shared = gate.read().await;
        let release = self.release_of(&target.id());
        // Spike 12: a paused environment (an import, before it is resumed)
        // holds its alarms: the firing waits, unconsumed, until it resumes or
        // a handoff aborts it.
        while host.paused() {
            let resumed = crate::asyncrt::select_biased! {
                "an abort ends a held firing at once";
                () = abort.notified() => false,
                () = crate::asyncrt::sleep(Duration::from_millis(500)) => true,
            };
            if !resumed {
                self.alarm_aborts.lock().unwrap().remove(scope);
                let alarm = self
                    .alarm_snapshot(scope)
                    .unwrap_or_else(|| celld_logic::wake::AlarmSnapshot::without_wake(None));
                return Ok((alarm, None));
            }
        }
        let call = host.call(
            &target,
            "__alarm",
            json!([scheduled_ms]),
            None,
            // The alarm's own deadline (spike 8), as the core's.
            Some(Duration::from_millis(
                crate::actor::alarm_deadline_ms().unwrap_or(15 * 60_000),
            )),
        );
        let result = crate::asyncrt::select_biased! {
            "a handler that finished wins a tie with an abort, so its result is kept";
            result = call => result,
            // A handoff stopped waiting for the handler (spike 8). The
            // alarm stays armed: the handler did not consume it, so the
            // successor fires it again. The executor keeps running until
            // the handoff fences it; nothing it does after this can leave
            // (its outputs need a gate the quiescing cell no longer admits
            // for a firing), as after a kill.
            () = abort.notified() => {
                self.alarm_aborts.lock().unwrap().remove(scope);
                self.event(json!({
                    "t": "alarm-fired", "scope": scope, "epoch": epoch, "session": self.session,
                    "scheduled_ms": scheduled_ms, "aborted": true, "ms": (now_us() - started) / 1000.0,
                }));
                // As celld answers a V8 alarm cancelled by a shutdown: the
                // alarm as the cell last reported it, unconsumed. A failure
                // here left the core holding the firing's own (possibly
                // superseded, uncovered) alarm, which refuses the handoff's
                // eviction until the drain deadline.
                // The alarm the handler left armed must be covered (its wake
                // entry published) before the handoff can give the cell away
                // dormant: wait, briefly, for the wake-entry PUTs its changes
                // started.
                let gates = self.arm_gates.lock().unwrap().remove(scope).unwrap_or_default();
                let _ = tokio::time::timeout(Duration::from_secs(3), async {
                    for gate in gates {
                        let _ = gate.await;
                    }
                })
                .await;
                let alarm = self
                    .alarm_snapshot(scope)
                    .unwrap_or_else(|| celld_logic::wake::AlarmSnapshot::without_wake(None));
                return Ok((alarm, None));
            }
        };
        self.alarm_aborts.lock().unwrap().remove(scope);
        self.record(&target.id(), &release, |stats| {
            stats.alarms += 1;
            if result
                .as_ref()
                .map_or(true, |invoked| invoked.value["ok"] == json!(false))
            {
                stats.alarm_failures += 1;
            }
        });
        let invoked = match result {
            Ok(invoked) => invoked,
            Err(error) => {
                self.event(json!({
                    "t": "alarm-fired", "scope": scope, "epoch": epoch, "session": self.session,
                    "scheduled_ms": scheduled_ms, "error": error, "ms": (now_us() - started) / 1000.0,
                }));
                // Spike 12: a handler that outran the alarm's deadline is
                // still running in the executor and holds the cell's input
                // gate, so the core's retry would queue behind it forever (the
                // pilot found an alarm overdue this way). A Durable Object is
                // reset when its alarm passes its wall-clock limit: replace
                // the executor, in place, before the retry.
                if error.code == "DEADLINE_EXCEEDED" {
                    drop(_shared);
                    let reset = self.reset_in_place(&target.id()).await;
                    self.event(json!({ "t": "alarm-deadline-reset", "scope": scope, "epoch": epoch, "ok": reset.is_ok(), "error": reset.err().map(|e| format!("{e:#}")), "session": self.session }));
                }
                anyhow::bail!("{scope} alarm: {}: {}", error.code, error.message);
            }
        };
        let outcome = &invoked.value;
        let position = invoked
            .ticket
            .as_ref()
            .map(|ticket| self.gate_positions(scope, ticket))
            .and_then(|(position, observed)| position.or(observed));
        self.event(json!({
            "t": "alarm-fired", "scope": scope, "epoch": epoch, "session": self.session,
            "scheduled_ms": scheduled_ms, "fired": outcome["fired"], "ok": outcome["ok"],
            "error": outcome["error"], "generation": outcome["generation"], "retry": outcome["retry"],
            "joined": outcome["joined"],
            "after": outcome["alarm"], "position": position, "ms": (now_us() - started) / 1000.0,
        }));
        // As for a fetch: the alarm the handler left armed must be covered
        // (its wake entry published) when the firing settles. The core reads
        // coverage from this result; an alarm it books uncovered refuses the
        // cell's eviction, and nothing reports it again, so a handoff after
        // the firing waited for the drain deadline (spike 8).
        let gates = self
            .arm_gates
            .lock()
            .unwrap()
            .remove(scope)
            .unwrap_or_default();
        let _ = tokio::time::timeout(Duration::from_secs(3), async {
            for gate in gates {
                let _ = gate.await;
            }
        })
        .await;
        let alarm = self
            .alarm_snapshot(scope)
            .unwrap_or_else(|| celld_logic::wake::AlarmSnapshot::without_wake(None));
        Ok((alarm, position))
    }

    /// A handoff's quiesce aborts the cell's running alarm firing (spike 8).
    pub fn abort_alarm(&self, scope: &str) {
        let running = self.alarm_aborts.lock().unwrap().get(scope).cloned();
        let Some(abort) = running else {
            // No firing yet: one that registers in the next 2 s is aborted
            // as it starts.
            self.aborted_at
                .lock()
                .unwrap()
                .insert(scope.to_string(), std::time::Instant::now());
            return;
        };
        // A running firing gets a grace to finish before it is cut (spike 8).
        // A handler cut mid-way runs again on the successor; ConstructCell's
        // impulse writes its ending and settles its admission in separate
        // transactions, so a cut between them runs the perception twice and
        // sends its response twice. A planned move should not do that to a
        // handler about to finish; the grace bounds what a long one holds
        // the handoff (CELLD_ALARM_HANDOFF_GRACE_MS, 10 s by default).
        let grace = Duration::from_millis(
            crate::env_vars::positive_or("CELLD_ALARM_HANDOFF_GRACE_MS", 10_000u64)
                .unwrap_or(10_000),
        );
        let scope = scope.to_string();
        crate::asyncrt::spawn(async move {
            crate::asyncrt::sleep(grace).await;
            let Some(engine) = engine() else {
                return;
            };
            // Still the same firing: the grace ran out.
            let current = engine.alarm_aborts.lock().unwrap().get(&scope).cloned();
            if current.is_some_and(|current| Arc::ptr_eq(&current, &abort)) {
                engine.event(json!({ "t": "alarm-abort-after-grace", "scope": scope, "grace_ms": grace.as_millis() as u64 }));
                abort.notify_one();
            }
        })
        .detach();
    }

    async fn call(&self, scope: &str, body: &[u8]) -> Result<Invoked, WireError> {
        let target =
            target_of(scope).ok_or_else(|| err(ErrorCode::Application, "scope has no class"))?;
        let request: Value =
            serde_json::from_slice(body).map_err(|e| err(ErrorCode::Application, e.to_string()))?;
        let chain: Chain =
            serde_json::from_value(request["chain"].clone()).unwrap_or_else(|_| Chain {
                id: format!("{:016x}", rand::random::<u64>()),
                stack: Vec::new(),
                deadline: now_us() / 1000.0 + 10_000.0,
                caller: None,
            });
        let method = request["method"].as_str().unwrap_or_default().to_string();
        let args = match &request["args"] {
            Value::Null => json!([]),
            args => args.clone(),
        };
        // Tie this invocation's outputs to the core request it runs under.
        let key = (chain.id.clone(), target.id());
        // Kept while this call runs, and taken out however it ends (a
        // cancelled or panicking dispatch drops its future, and the guard).
        let _registered = CORE_REQUEST.try_with(Clone::clone).ok().map(|core| {
            let request = core.1;
            self.requests
                .lock()
                .unwrap()
                .entry(key.clone())
                .or_default()
                .push(core);
            RunningRequest {
                requests: &self.requests,
                key: key.clone(),
                request,
            }
        });
        let id = target.id();
        // Held for the call: a release switch waits for it (spike 12).
        let gate = self.gate(&id);
        let _shared = gate.read().await;
        let release = self.release_of(&id);
        // A cell partway through a migration has no executor until the
        // migration finishes: the node retries it at each poll.
        let result = if self.stranded.lock().unwrap().contains(&id) {
            Err(err(
                ErrorCode::Unavailable,
                "the cell's storage is being migrated; retry",
            ))
        } else {
            match self.host_of(&id) {
                Some(host) => host.call(&target, &method, args, Some(chain), None).await,
                None => Err(err(
                    ErrorCode::Unavailable,
                    "the cell belongs to no environment this fleet runs",
                )),
            }
        };
        self.record(&id, &release, |stats| {
            stats.calls += 1;
            if let Err(error) = &result {
                *stats.errors.entry(error.code.to_string()).or_default() += 1;
            }
        });
        result
    }
}

/// The core requests running invocations belong to, by (chain, cell).
type RunningRequests = Mutex<HashMap<(String, String), Vec<(crate::actor::AppHandle, u64)>>>;

/// A running invocation's entry in `requests`: removed when the call ends,
/// whichever way it ends.
struct RunningRequest<'a> {
    requests: &'a RunningRequests,
    key: (String, String),
    request: u64,
}

impl Drop for RunningRequest<'_> {
    fn drop(&mut self) {
        let mut requests = self.requests.lock().unwrap();
        if let Some(running) = requests.get_mut(&self.key) {
            if let Some(at) = running
                .iter()
                .rposition(|(_, request)| *request == self.request)
            {
                running.remove(at);
            }
            if running.is_empty() {
                requests.remove(&self.key);
            }
        }
    }
}

/// Where a cell's positions stand across its activations.
#[derive(Default)]
struct PositionBase {
    /// The activation the last ticket came from.
    runtime: u64,
    /// Added to that activation's fingerprints.
    base: u64,
    /// The highest position given to celld's gate so far.
    highest: u64,
}

impl BunEngine {
    /// `positions` of a ticket, comparable across the cell's activations.
    ///
    /// A fingerprint counts one database connection's changes. A cell that
    /// is closed and opened again while celld's core keeps it resident (a
    /// release switch, a restore in place, a reset) starts counting again,
    /// below positions the core has on record as proven; the core releases
    /// an output whose position a proof already covers. So each activation's
    /// positions start above every position the cell has given before.
    fn gate_positions(&self, scope: &str, ticket: &OutputTicket) -> (Option<u64>, Option<u64>) {
        let (position, observed) = positions(ticket);
        if position.is_none() && observed.is_none() {
            return (None, None);
        }
        let mut bases = self.position_bases.lock().unwrap();
        bases
            .entry(scope.to_string())
            .or_default()
            .shift(ticket.runtime, position, observed)
    }
}

impl PositionBase {
    fn shift(
        &mut self,
        runtime: u64,
        position: Option<u64>,
        observed: Option<u64>,
    ) -> (Option<u64>, Option<u64>) {
        if self.runtime != runtime {
            self.base = self.highest + 1;
            self.runtime = runtime;
        }
        let base = self.base;
        let shifted = (
            position.map(|raw| raw + base),
            observed.map(|raw| raw + base),
        );
        self.highest = self.highest.max(shifted.0.or(shifted.1).unwrap_or(0));
        shifted
    }
}

/// The write position and the observed position celld's output gate takes,
/// from an executor's ticket.
///
/// An executor that tracks writes per invocation (`wrote`) says whether the
/// invocation that produced the output wrote. With interleaving that is the
/// only way to tell: another invocation's write moves the fingerprint between
/// this one's start and its output. A writer's output waits for a proof of
/// the current position, which covers its own writes (all committed before
/// the ticket, or still inside its own open transaction, during which the
/// input gate runs nothing else). A reader's output names the position it
/// observed; celld releases it once a proof covers that, or proves it itself.
///
/// Without `wrote` (spikes 2-5's executor) a moved fingerprint means the
/// event wrote, as celld's V8 engine samples it at the event's start and at
/// the output; otherwise a fingerprint above the activation's baseline means
/// it may have read another event's write that is not yet proven.
fn positions(ticket: &OutputTicket) -> (Option<u64>, Option<u64>) {
    let position = match (ticket.wrote, ticket.fingerprint, ticket.start) {
        (Some(true), Some(now), _) => Some(now as u64),
        (Some(false), _, _) => None,
        (None, Some(now), Some(start)) if now != start => Some(now as u64),
        (_, Some(now), None) => Some(now as u64),
        _ => None,
    };
    let observed = match position {
        Some(_) => None,
        None => ticket
            .fingerprint
            .filter(|now| ticket.baseline.is_none_or(|baseline| *now > baseline))
            .map(|now| now as u64),
    };
    (position, observed)
}

/// Spike 11: one HTTP/1.1 request to the hosted app process's private socket.
async fn app_request(
    socket: &Path,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: bytes::Bytes,
) -> Result<(u16, Vec<(String, String)>, bytes::Bytes)> {
    use http_body_util::{BodyExt, Full};
    let stream = tokio::net::UnixStream::connect(socket).await?;
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
    crate::asyncrt::spawn(async move {
        let _ = connection.await;
    })
    .detach();
    let mut builder = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header("host", "app.internal");
    for (name, value) in headers {
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "host" | "connection" | "transfer-encoding" | "content-length"
        ) {
            continue;
        }
        builder = builder.header(name.as_str(), value.as_str());
    }
    let response = sender.send_request(builder.body(Full::new(body))?).await?;
    let status = response.status().as_u16();
    let mut headers = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
        .collect();
    inkibra_cell_executor::http::restore_declared_length(&mut headers);
    let body = response.into_body().collect().await?.to_bytes();
    Ok((status, headers, body))
}

/// Every Bun cell answer carries the node session and ownership epoch that
/// served it (spike 7), so a forwarding node and any caller can refuse an
/// answer from an epoch older than one they have seen.
pub const EPOCH_HEADER: &str = "x-cells-epoch";
pub const SESSION_HEADER: &str = "x-cells-session";

/// celld's output gate, ticket by ticket.
struct EngineAuthority;

impl Authority for EngineAuthority {
    fn alarm_moved(&self, cell: &str, alarm: &Value) {
        if let Some(engine) = engine() {
            engine.alarm_moved(cell, alarm);
        }
    }

    fn confirm<'a>(
        &'a self,
        cell: &'a str,
        ticket: &'a OutputTicket,
    ) -> BoxFuture<'a, Result<(), WireError>> {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Fenced, "no engine"))?;
            let epoch = engine.epoch(cell).ok_or_else(|| {
                err(
                    ErrorCode::Fenced,
                    format!("this node no longer runs {cell}"),
                )
            })?;
            let (position, observed) = engine.gate_positions(&scope_of(cell), ticket);
            let gate = crate::actor::GateTicket {
                channel: match ticket.channel {
                    "fetch" => celld_logic::Channel::Fetch,
                    "call" => celld_logic::Channel::CellRpc,
                    _ => celld_logic::Channel::Response,
                },
                position,
                observed,
                epoch: Some(epoch),
            };
            // On the invocation's own request when celld dispatched it, as
            // for its response: a separate gate request would queue behind a
            // draining node's quiesce, which the handler itself holds open.
            let core = ticket.chain.as_ref().and_then(|chain| {
                engine
                    .requests
                    .lock()
                    .unwrap()
                    .get(&(chain.clone(), cell.to_string()))
                    .and_then(|running| running.last().cloned())
            });
            if let Some((app, request)) = core {
                return app.gate_output(request, gate).await.map_err(|error| {
                    let code = match error {
                        celld_logic::RequestError::DurabilityUnproven => ErrorCode::OutputGate,
                        _ => ErrorCode::Fenced,
                    };
                    err(code, format!("celld's output gate: {error:?}"))
                });
            }
            crate::host_channels::request_gate(
                crate::host_channels::GATE_TX.get(),
                scope_of(cell),
                gate,
            )
            .await
            .map_err(|refusal| {
                let code = match &refusal {
                    crate::host_channels::GateRefusal::Unproven(
                        celld_logic::RequestError::DurabilityUnproven,
                    ) => ErrorCode::OutputGate,
                    _ => ErrorCode::Fenced,
                };
                err(code, format!("celld's output gate: {refusal}"))
            })
        })
    }

    fn stamp(&self, cell: &str) -> Result<Stamp, WireError> {
        let engine = engine().ok_or_else(|| err(ErrorCode::Fenced, "no engine"))?;
        let epoch = engine.epoch(cell).ok_or_else(|| {
            err(
                ErrorCode::Fenced,
                format!("this node no longer runs {cell}"),
            )
        })?;
        Ok(Stamp {
            node: engine.session.clone(),
            epoch,
        })
    }
}

/// Client WebSockets held by app processes (docs/environments.md,
/// "WebSockets"): a cell's frame goes to the node whose app process holds
/// the client's connection, which the socket's handle names.
struct EngineSockets;

impl inkibra_cell_executor::host::SocketSink for EngineSockets {
    fn holder(&self, key_prefix: &str) -> Option<String> {
        let advertise = engine()?.core.get()?.advertise.clone();
        Some(format!("{advertise}|{key_prefix}"))
    }

    fn send<'a>(
        &'a self,
        socket: &'a str,
        frame: inkibra_cell_executor::protocol::SocketFrame,
    ) -> BoxFuture<'a, Result<(), WireError>> {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            let core = engine
                .core
                .get()
                .ok_or_else(|| err(ErrorCode::Unavailable, "the node is starting"))?;
            let holder = socket.split('|').next().unwrap_or_default();
            if holder == core.advertise {
                return engine.deliver_socket(socket, frame);
            }
            // Held on another node: its internal listener takes the frame.
            let body = json!({ "socket": socket, "frame": frame }).to_string();
            let response = core
                .peer_http
                .post(format!("http://{holder}/cell-ws-out"))
                .header("content-type", "application/json")
                .body(body)
                .timeout(Duration::from_secs(10))
                .send()
                .await
                .map_err(|error| {
                    err(
                        ErrorCode::Unavailable,
                        format!("the socket's holder {holder}: {error}"),
                    )
                })?;
            let reply: Value = response.json().await.map_err(|error| {
                err(
                    ErrorCode::Unavailable,
                    format!("the socket's holder {holder}: {error}"),
                )
            })?;
            if reply["ok"] == json!(true) {
                Ok(())
            } else {
                Err(serde_json::from_value(reply["error"].clone())
                    .unwrap_or_else(|_| err(ErrorCode::Unavailable, reply.to_string())))
            }
        })
    }

    fn lost(&self, cell: &str, socket: &str) {
        let Some(engine) = engine() else {
            return;
        };
        // (Once a socket: a cell's frames waiting behind the first all fail.)
        if !engine
            .lost_sockets
            .lock()
            .unwrap()
            .insert(socket.to_string())
        {
            return;
        }
        let scope = scope_of(cell);
        let Some(target) = target_of(&scope) else {
            return;
        };
        let socket = socket.to_string();
        crate::asyncrt::spawn(async move {
            let chain = Chain { id: format!("{:016x}", rand::random::<u64>()), stack: Vec::new(), deadline: now_us() / 1000.0 + 30_000.0, caller: Some("runtime".into()) };
            let told = EngineRouter.call(target, "__ws_close".into(), json!([socket, 1006, "the node that held the connection is gone", false]), Some(chain)).await;
            engine.event(json!({
                "t": "socket-lost", "scope": scope, "socket": socket, "session": engine.session,
                "told": told.as_ref().map(|invoked| invoked.value.clone()).map_err(|error| format!("{}: {}", error.code, error.message)).unwrap_or_else(Value::String),
            }));
            // (Kept a while: frames sent before the cell heard arrive after.)
            crate::asyncrt::sleep(Duration::from_secs(30)).await;
            engine.lost_sockets.lock().unwrap().remove(&socket);
        })
        .detach();
    }

    fn open(&self, key_prefix: &str, count: u64) {
        if let Some(env) =
            engine().and_then(|engine| engine.envs.read().unwrap().get(key_prefix).cloned())
        {
            env.sockets
                .store(count, std::sync::atomic::Ordering::Relaxed);
            env.touch();
        }
    }
}

/// `service()` between deployments on one fleet: the call stays on the
/// fleet. A cell call goes through celld's dispatch like any other, to the
/// target environment's cell; a fetch goes to the target environment's app
/// process on this node. The caller is named `deployment:<from>`, here.
struct EnvServices {
    /// The calling environment's key prefix.
    prefix: String,
}

impl inkibra_cell_executor::host::LocalServices for EnvServices {
    fn call<'a>(
        &'a self,
        _from: &'a str,
        deployment: &'a str,
        target: CellRef,
        method: String,
        args: Value,
        chain: Chain,
    ) -> BoxFuture<'a, Result<Invoked, WireError>> {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            let to = engine.service_environment(&self.prefix, deployment)?;
            EngineRouter
                .call(
                    CellRef::new(&target.cell, &format!("{}{}", to.prefix, target.key)),
                    method,
                    args,
                    Some(chain),
                )
                .await
        })
    }

    fn fetch<'a>(
        &'a self,
        from: &'a str,
        deployment: &'a str,
        method: &'a str,
        path: &'a str,
        mut headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>> {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            // A cell's request to its own deployment's app stays in its environment.
            let own = from == deployment;
            let to = if own {
                engine
                    .envs
                    .read()
                    .unwrap()
                    .get(&self.prefix)
                    .cloned()
                    .ok_or_else(|| {
                        err(
                            ErrorCode::Unavailable,
                            "the calling environment is not running here",
                        )
                    })?
            } else {
                engine.service_environment(&self.prefix, deployment)?
            };
            let _in_use = InUse::new(to.clone());
            let socket = engine.app_of(&to).await.map_err(|(status, message)| {
                err(
                    ErrorCode::Unavailable,
                    format!("{}'s app: {status} {}", to.label, message.trim()),
                )
            })?;
            let caller = if own {
                inkibra_cell_executor::service::SELF_CALLER.to_string()
            } else {
                format!("deployment:{from}")
            };
            headers.push((
                inkibra_cell_executor::service::CALLER_HEADER.to_string(),
                caller,
            ));
            app_request(&socket, method, path, &headers, body)
                .await
                .map_err(|error| {
                    err(
                        ErrorCode::Unavailable,
                        format!("{}'s app: {error:#}", to.label),
                    )
                })
        })
    }

    fn fetch_stream<'a>(
        &'a self,
        from: &'a str,
        deployment: &'a str,
        method: &'a str,
        path: &'a str,
        mut headers: Vec<(String, String)>,
        body: inkibra_cell_executor::host::RequestBody,
    ) -> BoxFuture<
        'a,
        Result<
            (
                u16,
                Vec<(String, String)>,
                inkibra_cell_executor::host::BodyStream,
            ),
            WireError,
        >,
    > {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            let own = from == deployment;
            let to = if own {
                engine
                    .envs
                    .read()
                    .unwrap()
                    .get(&self.prefix)
                    .cloned()
                    .ok_or_else(|| {
                        err(
                            ErrorCode::Unavailable,
                            "the calling environment is not running here",
                        )
                    })?
            } else {
                engine.service_environment(&self.prefix, deployment)?
            };
            // Held until the body ends: an open stream is a use.
            let in_use = InUse::new(to.clone());
            let socket = engine.app_of(&to).await.map_err(|(status, message)| {
                err(
                    ErrorCode::Unavailable,
                    format!("{}'s app: {status} {}", to.label, message.trim()),
                )
            })?;
            let caller = if own {
                inkibra_cell_executor::service::SELF_CALLER.to_string()
            } else {
                format!("deployment:{from}")
            };
            headers.push((
                inkibra_cell_executor::service::CALLER_HEADER.to_string(),
                caller,
            ));
            let (status, headers, incoming) =
                app_request_streaming(&socket, method, path, &headers, body)
                    .await
                    .map_err(|error| {
                        err(
                            ErrorCode::Unavailable,
                            format!("{}'s app: {error:#}", to.label),
                        )
                    })?;
            let label = to.label.clone();
            // The body is read as it arrives, while the reader is there; the
            // environment is in use until it ends.
            let (sender, body) = tokio::sync::mpsc::channel(16);
            crate::asyncrt::spawn(async move {
                use http_body_util::BodyExt;
                let _in_use = in_use;
                let mut incoming = incoming;
                loop {
                    let part = match incoming.frame().await {
                        None => break,
                        Some(Ok(frame)) => match frame.into_data() {
                            Ok(data) => Ok(data),
                            // Trailers: nothing to pass on.
                            Err(_) => continue,
                        },
                        Some(Err(error)) => Err(format!("{label}'s app: {error}")),
                    };
                    let failed = part.is_err();
                    if sender.send(part).await.is_err() || failed {
                        break;
                    }
                }
            })
            .detach();
            Ok((status, headers, body))
        })
    }
}

/// `app_request`, its response's body left to read as it arrives, and its
/// request's body sent as it arrives from the caller.
async fn app_request_streaming(
    socket: &Path,
    method: &str,
    path: &str,
    headers: &[(String, String)],
    body: inkibra_cell_executor::host::RequestBody,
) -> Result<(u16, Vec<(String, String)>, hyper::body::Incoming)> {
    use http_body_util::{BodyExt, Full, StreamBody};
    use tokio_stream::StreamExt;
    let body = match body {
        inkibra_cell_executor::host::RequestBody::Whole(bytes) => {
            Full::new(bytes).map_err(|never| match never {}).boxed()
        }
        inkibra_cell_executor::host::RequestBody::Streaming(parts) => StreamBody::new(
            tokio_stream::wrappers::UnboundedReceiverStream::new(parts).map(|part| {
                part.map(hyper::body::Frame::data)
                    .map_err(std::io::Error::other)
            }),
        )
        .boxed(),
    };
    let stream = tokio::net::UnixStream::connect(socket).await?;
    let (mut sender, connection) =
        hyper::client::conn::http1::handshake(hyper_util::rt::TokioIo::new(stream)).await?;
    crate::asyncrt::spawn(async move {
        let _ = connection.await;
    })
    .detach();
    let mut builder = hyper::Request::builder()
        .method(method)
        .uri(path)
        .header("host", "app.internal");
    for (name, value) in headers {
        if matches!(
            name.to_ascii_lowercase().as_str(),
            "host" | "connection" | "transfer-encoding" | "content-length"
        ) {
            continue;
        }
        builder = builder.header(name.as_str(), value.as_str());
    }
    let response = sender.send_request(builder.body(body)?).await?;
    let status = response.status().as_u16();
    let mut headers = response
        .headers()
        .iter()
        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
        .collect();
    inkibra_cell_executor::http::restore_declared_length(&mut headers);
    Ok((status, headers, response.into_body()))
}

/// Cells' containers, on celld's container engine (`container.rs`). The
/// node releases a cell's container as it stops the cell (`stop_cell`: kept
/// under its inactivity timer for an idle eviction, destroyed otherwise).
struct EngineContainers;

impl inkibra_cell_executor::host::Containers for EngineContainers {
    fn op<'a>(
        &'a self,
        scope: &'a str,
        class: &'a str,
        container: &'a inkibra_cell_executor::manifest::ContainerEntry,
        op: &'a str,
        args: &'a Value,
    ) -> BoxFuture<'a, Result<Value, WireError>> {
        Box::pin(async move {
            let failed = |error: anyhow::Error| err(ErrorCode::Application, format!("{error:#}"));
            let engine = crate::container::engine().await.map_err(failed)?;
            // The cell's handle: made, and a container left running by an
            // earlier activation on this node adopted, the first time.
            let cell = match engine.cell(scope) {
                Some(cell) => cell,
                None => {
                    let spec = Arc::new(crate::container::ContainerSpec {
                        class_name: class.to_string(),
                        image: container.image.clone(),
                        instance_type: container.instance_type.clone(),
                        max_instances: container.max_instances,
                        runtime: container.runtime.clone(),
                        packs: container
                            .packs
                            .as_ref()
                            .map(|packs| crate::container::PacksSpec {
                                mount: packs.mount.clone(),
                                outbox: packs.outbox.clone(),
                            }),
                    });
                    engine.attach_spec(scope, spec).await.map_err(failed)?
                }
            };
            match op {
                "status" => Ok(json!({ "running": cell.running(), "image": container.image })),
                "start" => {
                    let strings = |value: &Value| -> Vec<(String, String)> {
                        value
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|pair| {
                                Some((
                                    pair.get(0)?.as_str()?.to_string(),
                                    pair.get(1)?.as_str()?.to_string(),
                                ))
                            })
                            .collect()
                    };
                    let params = crate::container::StartParams {
                        entrypoint: args["entrypoint"].as_array().map(|list| {
                            list.iter()
                                .filter_map(|item| item.as_str().map(str::to_string))
                                .collect()
                        }),
                        env: strings(&args["env"]),
                        enable_internet: args["enableInternet"].as_bool().unwrap_or(false),
                        labels: strings(&args["labels"]),
                        image: args["image"].as_str().map(str::to_string),
                        snapshot: args["containerSnapshot"].as_str().map(str::to_string),
                        instance: match &args["instance"] {
                            Value::String(name) => crate::container::instance_resources(name),
                            Value::Object(custom) => Some((
                                custom.get("vcpu").and_then(Value::as_f64).unwrap_or(0.0625),
                                custom
                                    .get("memoryMib")
                                    .and_then(Value::as_u64)
                                    .unwrap_or(256)
                                    * 1024
                                    * 1024,
                            )),
                            _ => None,
                        },
                    };
                    let run = cell.begin_run();
                    // A start that fails is told through `monitor()`, as on Cloudflare.
                    let _ = engine.start(&cell, run, params).await;
                    Ok(json!({}))
                }
                "monitor" => {
                    let run = cell.current_run();
                    let code = engine
                        .monitor(&cell, run)
                        .await
                        .map_err(|error| err(ErrorCode::Application, error))?;
                    Ok(json!({ "exitCode": code }))
                }
                "destroy" => {
                    engine.destroy(&cell).await.map_err(failed)?;
                    Ok(json!({}))
                }
                "signal" => {
                    engine
                        .signal(&cell, args["signal"].as_u64().unwrap_or(15) as u32)
                        .await
                        .map_err(failed)?;
                    Ok(json!({}))
                }
                "inactivity" => {
                    cell.set_inactivity(Duration::from_millis(
                        args["ms"].as_u64().unwrap_or(0).max(1),
                    ));
                    Ok(json!({}))
                }
                "address" => {
                    let port = args["port"].as_u64().unwrap_or(0) as u16;
                    let address = cell
                        .address(port)
                        .map_err(|error| err(ErrorCode::Application, error))?;
                    Ok(json!({ "address": address }))
                }
                "inspect" => Ok(match cell.inspect() {
                    Some((image, labels)) => {
                        json!({ "info": { "image": image, "labels": labels.into_iter().map(|(name, value)| (name, Value::String(value))).collect::<serde_json::Map<String, Value>>() } })
                    }
                    None => json!({ "info": null }),
                }),
                "exec" => {
                    let strings = |value: &Value| -> Vec<(String, String)> {
                        value
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|pair| {
                                Some((
                                    pair.get(0)?.as_str()?.to_string(),
                                    pair.get(1)?.as_str()?.to_string(),
                                ))
                            })
                            .collect()
                    };
                    let params = crate::container::ExecParams {
                        cmd: args["cmd"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|item| item.as_str().map(str::to_string))
                            .collect(),
                        env: strings(&args["env"]),
                        cwd: args["cwd"].as_str().map(str::to_string),
                        user: args["user"].as_str().map(str::to_string),
                        combined: args["stderr"].as_str() == Some("combined"),
                        tty: args["pty"].as_object().map(|pty| {
                            (
                                pty.get("cols").and_then(Value::as_u64).unwrap_or(80) as u16,
                                pty.get("rows").and_then(Value::as_u64).unwrap_or(24) as u16,
                            )
                        }),
                        ignore_stdout: args["stdout"].as_str() == Some("ignore"),
                        ignore_stderr: args["stderr"].as_str() == Some("ignore"),
                        isolate_env: true,
                    };
                    let process = engine.exec(&cell, params).await.map_err(failed)?;
                    if args["stdin"].as_str() != Some("pipe") {
                        process.close_stdin().await;
                    }
                    Ok(json!({ "id": process.id, "pid": process.pid }))
                }
                "exec.read" | "exec.write" | "exec.close" | "exec.wait" | "exec.kill"
                | "exec.resize" | "exec.drop" => {
                    let id = args["id"].as_u64().unwrap_or(0);
                    if !cell.owns_process(id) {
                        return Err(err(
                            ErrorCode::Application,
                            "no such process in this container",
                        ));
                    }
                    let Some(process) = crate::container::process(id) else {
                        return Err(err(ErrorCode::Application, "the process is gone"));
                    };
                    match op {
                        "exec.read" => {
                            use base64::Engine as _;
                            let chunk = process
                                .read(if args["stream"] == json!("stderr") {
                                    2
                                } else {
                                    1
                                })
                                .await;
                            Ok(if chunk.is_empty() {
                                json!({ "data": null })
                            } else {
                                json!({ "data": base64::engine::general_purpose::STANDARD.encode(&chunk) })
                            })
                        }
                        "exec.write" => {
                            use base64::Engine as _;
                            let bytes = base64::engine::general_purpose::STANDARD
                                .decode(args["data"].as_str().unwrap_or_default())
                                .map_err(|error| err(ErrorCode::Application, error.to_string()))?;
                            process
                                .write(&bytes)
                                .await
                                .map_err(|error| err(ErrorCode::Application, error))?;
                            Ok(json!({}))
                        }
                        "exec.close" => {
                            process.close_stdin().await;
                            Ok(json!({}))
                        }
                        "exec.wait" => {
                            Ok(json!({ "exitCode": process.wait().await.map_err(failed)? }))
                        }
                        "exec.kill" => {
                            process
                                .kill(args["signal"].as_u64().unwrap_or(15) as u32)
                                .await
                                .map_err(failed)?;
                            Ok(json!({}))
                        }
                        "exec.resize" => {
                            process
                                .resize(
                                    args["cols"].as_u64().unwrap_or(80) as u16,
                                    args["rows"].as_u64().unwrap_or(24) as u16,
                                )
                                .await
                                .map_err(failed)?;
                            Ok(json!({}))
                        }
                        _ => {
                            crate::container::drop_process(id);
                            Ok(json!({}))
                        }
                    }
                }
                "packs.attach" => {
                    let files: Vec<crate::container_packs::AttachRequest> = args["files"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|file| {
                            Some(crate::container_packs::AttachRequest {
                                sha256: file.get("sha256")?.as_str()?.to_string(),
                                name: file.get("name")?.as_str()?.to_string(),
                                key: file.get("key").and_then(Value::as_str).map(str::to_string),
                            })
                        })
                        .collect();
                    let store = args.get("store").filter(|store| store.is_object());
                    let attached = engine
                        .packs_attach(&cell, &files, store)
                        .await
                        .map_err(failed)?;
                    Ok(json!(attached))
                }
                "packs.detach" => {
                    let names: Vec<String> = args["names"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(|name| name.as_str().map(str::to_string))
                        .collect();
                    engine.packs_detach(&cell, &names).map_err(failed)?;
                    Ok(json!({}))
                }
                "packs.adopt" => {
                    let name = args["name"].as_str().unwrap_or_default();
                    let (sha256, size) = engine
                        .packs_adopt(
                            &cell,
                            name,
                            args["sha256"].as_str(),
                            args["key"].as_str(),
                            args["upload"].as_bool().unwrap_or(true),
                            args.get("store").filter(|store| store.is_object()),
                        )
                        .await
                        .map_err(failed)?;
                    Ok(json!({ "sha256": sha256, "size": size }))
                }
                "intercept.ws" => {
                    // A frame the cell sends the container on a bridged WebSocket.
                    crate::container_egress::deliver(
                        scope,
                        args["token"].as_str().unwrap_or_default(),
                        &args["frame"],
                    )
                    .await
                    .map_err(|error| err(ErrorCode::Application, error))?;
                    Ok(json!({}))
                }
                "intercept" => {
                    // `interceptOutboundHttp(s)` / `interceptAllOutboundHttp`: requests
                    // the container makes reach the cell's `__container_outbound`.
                    crate::container_egress::set_outbound(Arc::new(
                        |scope: String,
                         target: Value,
                         request: WireRequest,
                         websocket: Option<String>| {
                            Box::pin(async move {
                                let cell = target_of(&scope)
                                    .ok_or_else(|| "scope has no class".to_string())?;
                                let chain = Chain {
                                    id: format!("{:016x}", rand::random::<u64>()),
                                    stack: Vec::new(),
                                    deadline: now_us() / 1000.0 + 120_000.0,
                                    caller: Some("runtime".into()),
                                };
                                let invoked = EngineRouter
                                    .call(
                                        cell,
                                        "__container_outbound".into(),
                                        json!([target, request, websocket]),
                                        Some(chain),
                                    )
                                    .await
                                    .map_err(|error| error.message.clone())?;
                                serde_json::from_value::<WireResponse>(invoked.value)
                                    .map_err(|error| format!("the intercept's response: {error}"))
                            })
                                as futures_util::future::BoxFuture<
                                    'static,
                                    Result<WireResponse, String>,
                                >
                        },
                    ));
                    crate::container_egress::set_outbound_frame(Arc::new(
                        |scope: String, token: String, frame: Value| {
                            Box::pin(async move {
                                let cell = target_of(&scope)
                                    .ok_or_else(|| "scope has no class".to_string())?;
                                let chain = Chain {
                                    id: format!("{:016x}", rand::random::<u64>()),
                                    stack: Vec::new(),
                                    deadline: now_us() / 1000.0 + 60_000.0,
                                    caller: Some("runtime".into()),
                                };
                                EngineRouter
                                    .call(
                                        cell,
                                        "__container_outbound_ws".into(),
                                        json!([token, frame]),
                                        Some(chain),
                                    )
                                    .await
                                    .map(|_| ())
                                    .map_err(|error| error.message.clone())
                            })
                                as futures_util::future::BoxFuture<'static, Result<(), String>>
                        },
                    ));
                    let protocol = match args["protocol"].as_str() {
                        Some("https") => crate::container_egress::Protocol::Https,
                        _ => crate::container_egress::Protocol::Http,
                    };
                    engine
                        .intercept(
                            &cell,
                            protocol,
                            args["address"].as_str(),
                            args["target"].clone(),
                        )
                        .await
                        .map_err(failed)?;
                    Ok(json!({}))
                }
                other => Err(err(
                    ErrorCode::Application,
                    format!("unknown container operation {other}"),
                )),
            }
        })
    }
}

/// One environment's printed lines on this node: the latest kept to hand
/// (`cell tail` asks for them), and those not yet written to the store.
#[derive(Default)]
struct EnvLogs {
    /// The number of the last line read.
    seq: u64,
    recent: std::collections::VecDeque<(u64, Value)>,
    /// How far each process's log file has been read, and its last line if unfinished.
    files: HashMap<PathBuf, (u64, Vec<u8>)>,
    /// Lines to write to the store, one JSON object a line.
    unsent: Vec<u8>,
    sent_at: Option<std::time::Instant>,
}

/// The lines a node keeps to hand for each environment.
const RECENT_LOG_LINES: usize = 5000;
/// The most of one line that is kept.
const LOG_LINE_BYTES: usize = 16 * 1024;

/// `YYYY-MM-DD` and `HH` (UTC) of a time in milliseconds.
fn day_and_hour(ms: u64) -> (String, String) {
    let days = (ms / 86_400_000) as i64;
    // Days to a civil date (Howard Hinnant's algorithm).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = yoe + era * 400 + i64::from(month <= 2);
    (
        format!("{year:04}-{month:02}-{day:02}"),
        format!("{:02}", (ms / 3_600_000) % 24),
    )
}

impl BunEngine {
    /// Follows every environment's processes' output: twice a second what
    /// they printed is read, and every few seconds
    /// (`INKIBRA_CELL_LOG_FLUSH_MS`, 5000) written to the deployment's
    /// store, so a node that is lost takes at most that much with it.
    fn collect_logs(self: &Arc<Self>) {
        let engine = self.clone();
        let poll = Duration::from_millis(
            std::env::var("INKIBRA_CELL_LOG_POLL_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(500),
        );
        crate::asyncrt::spawn(async move {
            loop {
                crate::asyncrt::sleep(poll).await;
                let envs: Vec<Arc<Env>> = engine.envs.read().unwrap().values().cloned().collect();
                for env in envs {
                    engine.read_logs(&env);
                    engine.ship_logs(&env, false).await;
                }
            }
        })
        .detach();
    }

    /// Reads what the environment's processes printed since last time:
    /// `<run>/releases/<release>-<n>/run/{app,exec}/<process>/{app,executor}.log`.
    fn read_logs(&self, env: &Env) {
        use std::io::{Read, Seek};
        let mut found: Vec<(PathBuf, &'static str, String, u64)> = Vec::new();
        for release in std::fs::read_dir(env.run.join("releases"))
            .into_iter()
            .flatten()
            .flatten()
        {
            let name = release.file_name().to_string_lossy().into_owned();
            let id = name.split('-').next().unwrap_or_default().to_string();
            for (kind, source, file) in
                [("app", "app", "app.log"), ("exec", "cell", "executor.log")]
            {
                for process in std::fs::read_dir(release.path().join("run").join(kind))
                    .into_iter()
                    .flatten()
                    .flatten()
                {
                    let number = process
                        .file_name()
                        .to_string_lossy()
                        .parse::<u64>()
                        .unwrap_or(0);
                    found.push((process.path().join(file), source, id.clone(), number));
                }
            }
        }
        let now = (now_us() / 1000.0) as u64;
        let mut all = self.logs.lock().unwrap();
        let logs = all.entry(env.prefix.clone()).or_default();
        for (path, source, release, process) in found {
            let Ok(mut file) = std::fs::File::open(&path) else {
                continue;
            };
            let (offset, mut partial) = logs.files.remove(&path).unwrap_or_default();
            let length = file.metadata().map_or(0, |m| m.len());
            if length <= offset {
                logs.files.insert(path, (offset.min(length), partial));
                continue;
            }
            // At most a mebibyte a pass: a process that prints faster is read over several.
            let mut chunk = vec![0u8; ((length - offset) as usize).min(1 << 20)];
            if file.seek(std::io::SeekFrom::Start(offset)).is_err()
                || file.read_exact(&mut chunk).is_err()
            {
                logs.files.insert(path, (offset, partial));
                continue;
            }
            let read = offset + chunk.len() as u64;
            partial.extend_from_slice(&chunk);
            let mut rest = partial.as_slice();
            while let Some(end) = rest.iter().position(|byte| *byte == b'\n') {
                let text = String::from_utf8_lossy(&rest[..end.min(LOG_LINE_BYTES)]).into_owned();
                rest = &rest[end + 1..];
                if text.trim().is_empty() {
                    continue;
                }
                // A JSON log line says when it was written.
                let at = serde_json::from_str::<Value>(&text)
                    .ok()
                    .and_then(|line| line["time"].as_u64())
                    .unwrap_or(now);
                logs.seq += 1;
                let line = json!({ "at": at, "node": self.session, "source": source, "process": process, "release": release, "line": text });
                logs.unsent.extend_from_slice(line.to_string().as_bytes());
                logs.unsent.push(b'\n');
                logs.recent.push_back((logs.seq, line));
                if logs.recent.len() > RECENT_LOG_LINES {
                    logs.recent.pop_front();
                }
            }
            // (A line with no end yet waits for it, unless it is already too long to be one.)
            let unfinished = if rest.len() > LOG_LINE_BYTES {
                Vec::new()
            } else {
                rest.to_vec()
            };
            logs.files.insert(path, (read, unfinished));
        }
        // Processes that are gone.
        logs.files.retain(|path, _| path.exists());
    }

    /// Writes the environment's unsent lines to its store, when it is time (or `now`).
    async fn ship_logs(&self, env: &Env, now: bool) {
        let every = Duration::from_millis(
            std::env::var("INKIBRA_CELL_LOG_FLUSH_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(5000),
        );
        let Some(source) = env.state_source.as_ref() else {
            return;
        };
        let bytes = {
            let mut all = self.logs.lock().unwrap();
            let Some(logs) = all.get_mut(&env.prefix) else {
                return;
            };
            let due = now
                || logs.unsent.len() > (1 << 20)
                || logs.sent_at.is_none_or(|at| at.elapsed() >= every);
            if logs.unsent.is_empty() || !due {
                return;
            }
            logs.sent_at = Some(std::time::Instant::now());
            std::mem::take(&mut logs.unsent)
        };
        let written = (now_us() / 1000.0) as u64;
        let (day, hour) = day_and_hour(written);
        source
            .put(
                &format!(
                    "envs/{}/logs/{day}/{hour}/{}-{written}.jsonl",
                    source.environment, self.node
                ),
                bytes,
            )
            .await;
    }

    /// `/cell-logs?environment=<prefix>&after=<n>`: the lines this node
    /// holds for the environment after line `n` (`cell tail`).
    pub fn logs(&self, prefix: &str, after: u64) -> Value {
        let all = self.logs.lock().unwrap();
        let (next, lines): (u64, Vec<Value>) = match all.get(prefix) {
            Some(logs) => (
                logs.seq,
                logs.recent
                    .iter()
                    .filter(|(seq, _)| *seq > after)
                    .take(2000)
                    .map(|(_, line)| line.clone())
                    .collect(),
            ),
            None => (0, Vec::new()),
        };
        // (More than one answer's worth: the next asks from where this one ended.)
        let next = if lines.len() == 2000 {
            after + 2000
        } else {
            next
        };
        json!({ "session": self.session, "next": next, "lines": lines })
    }
}

/// What this node provides to an environment's code.
struct EngineNode {
    /// The environment's key prefix: its loader helper is its own.
    prefix: String,
}

impl inkibra_cell_executor::host::NodeServices for EngineNode {
    /// An object store operation (`crate::object_ops`): the store's
    /// settings, credentials included, stay on the node.
    fn objects<'a>(
        &'a self,
        store: &'a Value,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>> {
        Box::pin(async move {
            crate::object_ops::handle(store, method, path, headers, body)
                .await
                .map_err(|error| err(ErrorCode::Application, format!("object store: {error:#}")))
        })
    }

    /// A WebSocket run of the fleet's AI: a connection to the helper,
    /// which holds the provider's socket and relays between them.
    fn connect<'a>(
        &'a self,
        service: &'a str,
    ) -> BoxFuture<'a, Result<inkibra_cell_executor::host::Carried, WireError>> {
        Box::pin(async move {
            if service != "ai" {
                return Err(err(
                    ErrorCode::Capability,
                    format!("this node provides no connection to {service}"),
                ));
            }
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            let socket = engine
                .capabilities_helper()
                .await
                .map_err(|error| capability_error(service, error))?;
            let stream = tokio::net::UnixStream::connect(&socket)
                .await
                .map_err(|error| err(ErrorCode::Unavailable, format!("the node's ai: {error}")))?;
            Ok(Box::new(stream) as inkibra_cell_executor::host::Carried)
        })
    }

    fn request_stream<'a>(
        &'a self,
        service: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<
        'a,
        Result<
            (
                u16,
                Vec<(String, String)>,
                inkibra_cell_executor::host::BodyStream,
            ),
            WireError,
        >,
    > {
        Box::pin(async move {
            // A static asset is read as it is sent (files reach 25 MiB).
            if service == "assets" {
                let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
                return engine
                    .asset_binding_stream(&self.prefix, method, path, &headers)
                    .await
                    .map_err(|error| {
                        err(ErrorCode::Unavailable, format!("static assets: {error:#}"))
                    });
            }
            // The fleet's AI answers as it goes (an event stream, audio).
            if service == "ai" {
                let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
                let socket = engine
                    .capabilities_helper()
                    .await
                    .map_err(|error| capability_error(service, error))?;
                let (status, headers, incoming) = app_request_streaming(
                    &socket,
                    method,
                    path,
                    &headers,
                    inkibra_cell_executor::host::RequestBody::Whole(body),
                )
                .await
                .map_err(|error| {
                    err(ErrorCode::Unavailable, format!("the node's ai: {error:#}"))
                })?;
                return Ok((
                    status,
                    headers,
                    inkibra_cell_executor::host::incoming_parts(incoming, "the node's ai".into()),
                ));
            }
            let (status, headers, body) =
                self.request(service, method, path, headers, body).await?;
            let (sender, whole) = tokio::sync::mpsc::channel(1);
            let _ = sender.try_send(Ok(body));
            Ok((status, headers, whole))
        })
    }

    fn request<'a>(
        &'a self,
        service: &'a str,
        method: &'a str,
        path: &'a str,
        headers: Vec<(String, String)>,
        body: bytes::Bytes,
    ) -> BoxFuture<'a, Result<(u16, Vec<(String, String)>, bytes::Bytes), WireError>> {
        Box::pin(async move {
            let engine = engine().ok_or_else(|| err(ErrorCode::Unavailable, "no engine"))?;
            if service == "loader" {
                // One attempt: a helper that went away took its loads with
                // it, and only the caller can say what to load again.
                let socket = engine.loader_helper(&self.prefix).await.map_err(|error| {
                    err(
                        ErrorCode::Unavailable,
                        format!("the node's loader helper: {error:#}"),
                    )
                })?;
                return app_request(&socket, method, path, &headers, body)
                    .await
                    .map_err(|error| {
                        err(
                            ErrorCode::Unavailable,
                            format!("the node's loader helper: {error:#}"),
                        )
                    });
            }
            if service == "loaded-workers" {
                // The Worker Loader's processes: one attempt, as above.
                return engine
                    .loaded_workers(&self.prefix)
                    .request(method, path, &headers, body)
                    .await
                    .map_err(|error| {
                        err(
                            ErrorCode::Unavailable,
                            format!("the node's Worker Loader: {error:#}"),
                        )
                    });
            }
            if service == "workerd" {
                // The Worker Loader as releases built before the one above
                // ask for it: each carries the caller's side of its own. It
                // goes, with `loader/workerd` and the runtime's workerd, once
                // every environment has a release that does not.
                let socket = engine.workerd_helper(&self.prefix).await.map_err(|error| {
                    err(
                        ErrorCode::Unavailable,
                        format!("the node's Worker Loader (workerd): {error:#}"),
                    )
                })?;
                return app_request(&socket, method, path, &headers, body)
                    .await
                    .map_err(|error| {
                        err(
                            ErrorCode::Unavailable,
                            format!("the node's Worker Loader (workerd): {error:#}"),
                        )
                    });
            }
            if service == "assets" {
                // The Worker's `ASSETS` binding: its release's static assets.
                return engine
                    .asset_binding(&self.prefix, method, path, &headers)
                    .await
                    .map_err(|error| {
                        err(ErrorCode::Unavailable, format!("static assets: {error:#}"))
                    });
            }
            if service == "ai" || service == "mail" {
                // The fleet's capabilities: one attempt again if the helper had left.
                let mut last = None;
                for _ in 0..2 {
                    let socket = engine
                        .capabilities_helper()
                        .await
                        .map_err(|error| capability_error(service, error))?;
                    match app_request(&socket, method, path, &headers, body.clone()).await {
                        Ok(answer) => return Ok(answer),
                        Err(error) => last = Some(error),
                    }
                }
                return Err(err(
                    ErrorCode::Unavailable,
                    format!("the node's {service}: {:#}", last.expect("two attempts")),
                ));
            }
            if service != "images" {
                return Err(err(
                    ErrorCode::Capability,
                    format!("this node provides no {service}"),
                ));
            }
            // The helper leaves when idle: a request that finds it gone
            // starts it again, once.
            let mut last = None;
            for _ in 0..2 {
                let socket = engine.images_helper().await.map_err(|error| {
                    err(
                        ErrorCode::Unavailable,
                        format!("the node's image helper: {error:#}"),
                    )
                })?;
                match app_request(&socket, method, path, &headers, body.clone()).await {
                    Ok(answer) => return Ok(answer),
                    Err(error) => last = Some(error),
                }
            }
            Err(err(
                ErrorCode::Unavailable,
                format!("the node's image helper: {:#}", last.expect("two attempts")),
            ))
        })
    }
}

/// The fleet's capabilities as the node runs them: its helper, and the
/// document it was given (`routing/<fleet>/capabilities.json`).
#[derive(Default)]
struct CapabilitiesHelper {
    child: Option<std::process::Child>,
    document: Option<Vec<u8>>,
    read_at: Option<std::time::Instant>,
}

/// How often the node looks at the fleet's capabilities again.
const CAPABILITIES_READ: Duration = Duration::from_secs(15);
/// What a seal of a capability's credential is bound to (`cli/capabilities.ts`).
const CAPABILITIES_DEPLOYMENT: &str = "$capabilities";

/// A capability the node cannot provide: none declared is the fleet's
/// choice (a capability error), anything else a failure.
fn capability_error(service: &str, error: anyhow::Error) -> WireError {
    let message = format!("{error:#}");
    let code = if message.contains("declares no capabilities") {
        ErrorCode::Capability
    } else {
        ErrorCode::Unavailable
    };
    err(code, format!("the node's {service}: {message}"))
}

/// The fewest milliseconds between two nudges an environment acts on.
const NUDGE_MIN_MS: u64 = 1_000;

impl BunEngine {
    /// A release landed for `deployment`'s environment `environment`: its
    /// watch on this node reads the environment's state now, instead of at
    /// its next poll (5 s in use, 30 s idle). Nothing else changes: a nudge
    /// only brings forward a read the node makes anyway, so anyone may send
    /// one, and it acts at most once a second. Whether this node acted.
    pub fn nudge_environment(&self, deployment: &str, environment: &str) -> bool {
        use std::sync::atomic::Ordering;
        let now = uptime_ms().max(1);
        let mut nudged = false;
        for env in self.envs.read().unwrap().values() {
            if env.deployment != deployment || env.id != environment {
                continue;
            }
            let last = env.nudged_ms.load(Ordering::Relaxed);
            if last != 0 && now.saturating_sub(last) < NUDGE_MIN_MS {
                continue;
            }
            env.nudged_ms.store(now, Ordering::Relaxed);
            env.wake.notify_one();
            nudged = true;
        }
        nudged
    }

    /// `GET /_cell/release-nudge?deployment=D&environment=ID` on any host the
    /// node serves: nudges the environment here and on every node of the
    /// fleet (a releaser sends it once its release is written).
    /// A debugger's request (`cell dev debug`, docs/environments.md,
    /// "Debugging") on any hostname the node serves:
    ///
    /// - `GET <DEBUG_PATH><deployment>/<environment>/targets`: the
    ///   environment's processes with an inspector, on every node;
    /// - `<DEBUG_PATH><deployment>/<environment>/<node>/<app|exec>/<n>`: a
    ///   WebSocket to one of them, here or through the node that runs it.
    ///
    /// Only while the environment has a debugging session, and only for the
    /// holder of its token (`Authorization: Bearer`); anything else is 401.
    pub async fn debug_ingress(
        self: &Arc<Self>,
        method: &str,
        target: &str,
        headers: &[(String, String)],
    ) -> inkibra_cell_executor::proxy::DebugRoute {
        use inkibra_cell_executor::proxy::{DebugRoute, DEBUG_PATH};
        let answer = |status: u16, body: String| {
            use http_body_util::BodyExt;
            let body = http_body_util::Full::new(bytes::Bytes::from(body))
                .map_err(|never| match never {})
                .boxed_unsync();
            DebugRoute::Answer(
                status,
                vec![
                    ("content-type".into(), "application/json".into()),
                    ("cache-control".into(), "no-store".into()),
                ],
                body,
            )
        };
        let path = target.split('?').next().unwrap_or(target);
        let parts: Vec<&str> = path
            .strip_prefix(DEBUG_PATH)
            .unwrap_or_default()
            .split('/')
            .collect();
        let (Some(deployment), Some(environment)) = (parts.first(), parts.get(1)) else {
            return answer(404, r#"{"error":"not a debugging path"}"#.into());
        };
        let token = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case("authorization"))
            .and_then(|(_, value)| value.strip_prefix("Bearer "))
            .unwrap_or_default();
        let Some(env) = self.debug_env(deployment, environment) else {
            return answer(401, r#"{"error":"no debugging session"}"#.into());
        };
        let session = debug_session(&env.live.lock().unwrap().clone().unwrap_or(Value::Null));
        let presented: String = {
            use sha2::Digest;
            sha2::Sha256::digest(token.as_bytes())
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        if session.is_none_or(|session| token.is_empty() || session.token_sha256 != presented) {
            return answer(401, r#"{"error":"no debugging session"}"#.into());
        }
        match &parts[2..] {
            ["targets"] if method == "GET" => {
                let mut targets = self.debug_targets_here(&env);
                for (node, addr) in self.fresh_peers().await {
                    let path = format!("/peer/debug/{deployment}/{environment}/targets");
                    let Some(core) = self.core.get() else { break };
                    let asked = async {
                        let request = core.peer_auth.sign(
                            core.peer_http.get(format!("http://{addr}{path}")),
                            "GET",
                            &path,
                            &[],
                            &node,
                        )?;
                        let response = request.timeout(Duration::from_secs(5)).send().await?;
                        anyhow::ensure!(response.status().is_success(), "{}", response.status());
                        Ok::<_, anyhow::Error>(response.json::<Vec<Value>>().await?)
                    };
                    match asked.await {
                        Ok(theirs) => targets.extend(theirs),
                        Err(error) => self.event(json!({ "t": "debug-targets-peer", "peer": node, "error": format!("{error:#}"), "session": self.session })),
                    }
                }
                answer(200, json!({ "targets": targets }).to_string())
            }
            [node, kind, n] if *node == self.node => match self.debug_socket(&env, kind, n) {
                Some(socket) => DebugRoute::Socket(socket),
                None => answer(404, r#"{"error":"no such process"}"#.into()),
            },
            [node, kind, n] => {
                let Some((_, addr)) = self
                    .fresh_peers()
                    .await
                    .into_iter()
                    .find(|(peer, _)| peer == node)
                else {
                    return answer(404, r#"{"error":"no such node"}"#.into());
                };
                let Some(core) = self.core.get() else {
                    return answer(503, r#"{"error":"the node is starting"}"#.into());
                };
                let path = format!("/peer/debug/{deployment}/{environment}/{node}/{kind}/{n}");
                match core.peer_auth.signed_headers("GET", &path, &[], node) {
                    Ok(signed) => DebugRoute::Peer {
                        addr: addr.clone(),
                        path,
                        headers: signed
                            .iter()
                            .filter_map(|(name, value)| {
                                Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))
                            })
                            .collect(),
                    },
                    Err(error) => answer(500, json!({ "error": format!("{error:#}") }).to_string()),
                }
            }
            _ => answer(404, r#"{"error":"not a debugging path"}"#.into()),
        }
    }

    /// The environment `environment` of `deployment` on this node, while
    /// it has a debugging session.
    pub fn debug_env(&self, deployment: &str, environment: &str) -> Option<Arc<Env>> {
        let env = self
            .envs
            .read()
            .unwrap()
            .values()
            .find(|env| env.deployment == deployment && env.id == environment)
            .cloned()?;
        debug_session(&env.live.lock().unwrap().clone().unwrap_or(Value::Null))?;
        Some(env)
    }

    /// This node's processes of `env` with an inspector: its debugging
    /// host's app process and executors (`<node>/<app|exec>/<n>`).
    pub fn debug_targets_here(&self, env: &Env) -> Vec<Value> {
        let Some((release, host)) = env
            .head()
            .filter(|(release, _)| release.ends_with(DEBUG_HEAD))
        else {
            return Vec::new();
        };
        let mut targets = Vec::new();
        for kind in ["app", "exec"] {
            let Ok(entries) = std::fs::read_dir(host.cfg.run.join(kind)) else {
                continue;
            };
            for entry in entries.flatten() {
                let n = entry.file_name().to_string_lossy().to_string();
                if entry.path().join("sock/inspect.sock").exists() {
                    targets.push(json!({
                        "id": format!("{}/{kind}/{n}", self.node), "node": self.node,
                        "kind": if kind == "app" { "worker" } else { "objects" }, "release": release,
                    }));
                }
            }
        }
        targets
    }

    /// The inspector socket of one of this node's processes of `env`.
    pub fn debug_socket(&self, env: &Env, kind: &str, n: &str) -> Option<PathBuf> {
        let (_, host) = env
            .head()
            .filter(|(release, _)| release.ends_with(DEBUG_HEAD))?;
        if !matches!(kind, "app" | "exec") || n.is_empty() || !n.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        Some(host.cfg.run.join(kind).join(n).join("sock/inspect.sock"))
            .filter(|socket| socket.exists())
    }

    /// The fleet's other nodes that reported recently: `(node, internal address)`.
    async fn fresh_peers(&self) -> Vec<(String, String)> {
        let Some(fleet) = self.fleet.as_ref() else {
            return Vec::new();
        };
        let Some(bucket) = fleet.root.bucket() else {
            return Vec::new();
        };
        let prefix = format!("routing/{}/nodes/", fleet.name);
        let Ok(objects) = bucket.list(&prefix).await else {
            return Vec::new();
        };
        let now_ms = now_us() / 1000.0;
        let fresh_ms = 3.0 * fleet.poll.as_millis() as f64;
        let mut peers = Vec::new();
        for object in objects {
            let Some(file) = object
                .location
                .as_ref()
                .rsplit('/')
                .next()
                .map(str::to_string)
            else {
                continue;
            };
            let Some(report) = fleet
                .root
                .read(&format!("{prefix}{file}"))
                .await
                .ok()
                .flatten()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            else {
                continue;
            };
            if let (Some(node), Some(addr)) = (report["node"].as_str(), report["addr"].as_str()) {
                if node != self.node && now_ms - report["at_ms"].as_f64().unwrap_or(0.0) <= fresh_ms
                {
                    peers.push((node.to_string(), addr.to_string()));
                }
            }
        }
        peers
    }

    fn release_nudge_ingress(
        self: &Arc<Self>,
        method: &str,
        target: &str,
    ) -> Option<(
        u16,
        Vec<(String, String)>,
        inkibra_cell_executor::proxy::Body,
    )> {
        use http_body_util::BodyExt;
        let (path, query) = target.split_once('?').unwrap_or((target, ""));
        if path != "/_cell/release-nudge" {
            return None;
        }
        let answer = |status: u16, body: String| {
            let body = http_body_util::Full::new(bytes::Bytes::from(body))
                .map_err(|never| match never {})
                .boxed_unsync();
            Some((
                status,
                vec![
                    ("content-type".into(), "application/json".into()),
                    ("cache-control".into(), "no-store".into()),
                ],
                body,
            ))
        };
        if method != "GET" {
            return answer(405, r#"{"error":"GET only"}"#.into());
        }
        let param = |name: &str| {
            query.split('&').find_map(|pair| {
                pair.split_once('=')
                    .filter(|(key, _)| *key == name)
                    .map(|(_, value)| value.to_string())
            })
        };
        let valid = |value: &str| {
            !value.is_empty()
                && value.len() <= 128
                && value
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        };
        let (Some(deployment), Some(environment)) = (param("deployment"), param("environment"))
        else {
            return answer(
                400,
                r#"{"error":"deployment and environment are required"}"#.into(),
            );
        };
        if !valid(&deployment) || !valid(&environment) {
            return answer(400, r#"{"error":"not a deployment or environment"}"#.into());
        }
        let nudged = self.nudge_environment(&deployment, &environment);
        if nudged {
            let engine = self.clone();
            crate::asyncrt::spawn(
                async move { engine.nudge_peers(&deployment, &environment).await },
            )
            .detach();
        }
        answer(
            202,
            json!({ "nudged": nudged, "node": self.node }).to_string(),
        )
    }

    /// The release nudge, to every other node that reported in the last
    /// three routing polls (`routing/<fleet>/nodes/`), each signed as a peer.
    async fn nudge_peers(&self, deployment: &str, environment: &str) {
        let (Some(fleet), Some(core)) = (self.fleet.as_ref(), self.core.get()) else {
            return;
        };
        let Some(bucket) = fleet.root.bucket() else {
            return;
        };
        let prefix = format!("routing/{}/nodes/", fleet.name);
        let Ok(objects) = bucket.list(&prefix).await else {
            return;
        };
        let now_ms = now_us() / 1000.0;
        let fresh_ms = 3.0 * fleet.poll.as_millis() as f64;
        let body = json!({ "deployment": deployment, "environment": environment })
            .to_string()
            .into_bytes();
        let path = "/peer/release-nudge";
        for object in objects {
            let Some(file) = object
                .location
                .as_ref()
                .rsplit('/')
                .next()
                .map(str::to_string)
            else {
                continue;
            };
            let Some(report) = fleet
                .root
                .read(&format!("{prefix}{file}"))
                .await
                .ok()
                .flatten()
                .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
            else {
                continue;
            };
            let (Some(node), Some(addr)) = (report["node"].as_str(), report["addr"].as_str())
            else {
                continue;
            };
            if node == self.node || now_ms - report["at_ms"].as_f64().unwrap_or(0.0) > fresh_ms {
                continue;
            }
            let sent = async {
                let request = core.peer_auth.sign(
                    core.peer_http.post(format!("http://{addr}{path}")),
                    "POST",
                    path,
                    &body,
                    node,
                )?;
                let response = request
                    .body(body.clone())
                    .timeout(Duration::from_secs(5))
                    .send()
                    .await?;
                anyhow::ensure!(response.status().is_success(), "{}", response.status());
                Ok::<_, anyhow::Error>(())
            };
            if let Err(error) = sent.await {
                self.event(json!({ "t": "release-nudge-peer", "peer": node, "error": format!("{error:#}"), "session": self.session }));
            }
        }
    }
}

impl BunEngine {
    /// The static assets of the environment's head release, if it has any.
    fn assets_of(&self, env: &Env) -> Option<crate::assets::AssetResolver> {
        let (release, _) = env.head()?;
        let release = release.strip_suffix(DEBUG_HEAD).unwrap_or(&release);
        env.assets.lock().unwrap().get(release).cloned()
    }

    /// A public request that a static asset answers (Wrangler's `assets`):
    /// `None` for one that goes on to the Worker, which is every request of
    /// an environment without assets, a path the release says the Worker
    /// takes first, and a path no asset or rule answers.
    async fn asset_ingress(
        &self,
        hostname: &str,
        method: &str,
        target: &str,
        headers: &[(String, String)],
    ) -> Option<(
        u16,
        Vec<(String, String)>,
        inkibra_cell_executor::proxy::Body,
    )> {
        use http_body_util::BodyExt;
        let text = |message: &'static [u8]| {
            http_body_util::Full::new(bytes::Bytes::from_static(message))
                .map_err(|never| match never {})
                .boxed_unsync()
        };
        let prefix = self.environment_at(hostname)?;
        let env = self.envs.read().unwrap().get(&prefix).cloned()?;
        // An environment that sleeps has no head here until it wakes.
        if env.head().is_none() {
            self.wake(&env).await.ok()?;
        }
        let assets = self.assets_of(&env)?;
        let (path, query) = target
            .split_once('?')
            .map_or((target, None), |(path, query)| (path, Some(query)));
        if assets.should_run_worker_first(path) {
            return None;
        }
        let mut request = axum::http::HeaderMap::new();
        for (name, value) in headers {
            if let (Ok(name), Ok(value)) = (
                name.parse::<axum::http::HeaderName>(),
                axum::http::HeaderValue::from_str(value),
            ) {
                request.append(name, value);
            }
        }
        let response = match assets
            .ingress_response(path, query, method == "HEAD", &request)
            .await
        {
            Ok(response) => response?,
            Err(error) => {
                self.event(json!({ "t": "asset-error", "environment": env.label, "path": path, "error": format!("{error:#}"), "session": self.session }));
                return Some((
                    502,
                    vec![("content-type".into(), "text/plain; charset=utf-8".into())],
                    text(b"the asset could not be read\n"),
                ));
            }
        };
        env.last_used
            .store(uptime_ms(), std::sync::atomic::Ordering::Relaxed);
        let (parts, body) = response.into_parts();
        let headers = parts
            .headers
            .iter()
            .filter_map(|(name, value)| {
                Some((name.as_str().to_string(), value.to_str().ok()?.to_string()))
            })
            .collect();
        // The file streams to the client as it is read.
        Some((
            parts.status.as_u16(),
            headers,
            body.map_err(|error| -> inkibra_cell_executor::proxy::BoxError { error.into() })
                .boxed_unsync(),
        ))
    }

    /// `asset_binding`, its body as it is read (to the process, part by part).
    async fn asset_binding_stream(
        &self,
        prefix: &str,
        method: &str,
        path: &str,
        headers: &[(String, String)],
    ) -> Result<(
        u16,
        Vec<(String, String)>,
        inkibra_cell_executor::host::BodyStream,
    )> {
        use futures_util::StreamExt;
        let env = self
            .envs
            .read()
            .unwrap()
            .get(prefix)
            .cloned()
            .context("no such environment")?;
        let (sender, body) = tokio::sync::mpsc::channel(16);
        let Some(assets) = self.assets_of(&env) else {
            let _ = sender.try_send(Ok(bytes::Bytes::from_static(
                b"this release has no static assets",
            )));
            return Ok((
                404,
                vec![("content-type".into(), "text/plain; charset=utf-8".into())],
                body,
            ));
        };
        let mut response = assets
            .binding_response(&format!("http://assets{path}"), method, headers)
            .await?;
        let first = std::mem::take(&mut response.body);
        let stream = response.stream.take();
        crate::asyncrt::spawn(async move {
            if !first.is_empty() && sender.send(Ok(first.into())).await.is_err() {
                return;
            }
            if let Some(mut stream) = stream {
                while let Some(chunk) = stream.next().await {
                    let part = chunk
                        .map(bytes::Bytes::from)
                        .map_err(|error| error.to_string());
                    let failed = part.is_err();
                    if sender.send(part).await.is_err() || failed {
                        break;
                    }
                }
            }
        })
        .detach();
        Ok((response.status, response.headers, body))
    }

    /// `env.ASSETS.fetch(request)` from the environment's code.
    async fn asset_binding(
        &self,
        prefix: &str,
        method: &str,
        path: &str,
        headers: &[(String, String)],
    ) -> Result<(u16, Vec<(String, String)>, bytes::Bytes)> {
        use futures_util::StreamExt;
        let env = self
            .envs
            .read()
            .unwrap()
            .get(prefix)
            .cloned()
            .context("no such environment")?;
        let Some(assets) = self.assets_of(&env) else {
            return Ok((
                404,
                vec![("content-type".into(), "text/plain; charset=utf-8".into())],
                bytes::Bytes::from_static(b"this release has no static assets"),
            ));
        };
        let mut response = assets
            .binding_response(&format!("http://assets{path}"), method, headers)
            .await?;
        let mut body = std::mem::take(&mut response.body);
        if let Some(mut stream) = response.stream.take() {
            while let Some(chunk) = stream.next().await {
                body.extend_from_slice(&chunk.map_err(|error| anyhow::anyhow!(error))?);
            }
        }
        Ok((response.status, response.headers, body.into()))
    }

    /// The fleet's capabilities document: the bucket's, beside the routing
    /// table, or on a node without a fleet `INKIBRA_CELL_CAPABILITIES_FILE`.
    async fn capabilities_document(&self) -> Result<Option<Vec<u8>>> {
        if let Some(fleet) = self.fleet.as_ref() {
            return fleet
                .root
                .read(&format!("routing/{}/capabilities.json", fleet.name))
                .await;
        }
        match std::env::var_os("INKIBRA_CELL_CAPABILITIES_FILE") {
            Some(path) => {
                Ok(Some(std::fs::read(&path).with_context(|| {
                    format!("reading {}", Path::new(&path).display())
                })?))
            }
            None => Ok(None),
        }
    }

    /// The document as the helper is given it: each sealed credential
    /// opened with the fleet's key, as the fleet's (`values`). A node
    /// without a fleet may be given its values plainly, in its own file.
    fn open_capabilities(&self, document: &[u8]) -> Result<Vec<u8>> {
        let mut doc: serde_json::Map<String, Value> = serde_json::from_slice(document)
            .context("the capabilities document is not a JSON object")?;
        let sealed = doc.remove("secrets").unwrap_or_else(|| json!({}));
        let mut values = match doc.remove("values") {
            Some(Value::Object(plain)) if self.fleet.is_none() => plain,
            _ => serde_json::Map::new(),
        };
        let sealed = sealed.as_object().cloned().unwrap_or_default();
        if !sealed.is_empty() {
            let key = self.fleet_key.as_ref().context("the fleet's capabilities have credentials and this node has no fleet key (INKIBRA_CELL_FLEET_KEY_FILE)")?;
            let fleet = self
                .fleet
                .as_ref()
                .map_or("local", |fleet| fleet.name.as_str());
            for (name, value) in sealed {
                let opened = key
                    .open(
                        CAPABILITIES_DEPLOYMENT,
                        fleet,
                        &name,
                        value.as_str().unwrap_or_default(),
                    )
                    .with_context(|| {
                        format!(
                            "opening the credential {name} (sealed for another fleet, or altered)"
                        )
                    })?;
                values.insert(name, Value::String(opened));
            }
        }
        doc.insert("values".into(), Value::Object(values));
        Ok(serde_json::to_vec(&Value::Object(doc))?)
    }

    /// The socket of the node's capabilities helper, started if it is not
    /// running, and again when the fleet's capabilities changed. The
    /// credentials go to it on its stdin: they are in no file and in no
    /// environment, and no app process ever has them.
    async fn capabilities_helper(&self) -> Result<PathBuf> {
        let mut helper = self.capabilities.lock().await;
        let socket = self.base.run.join("capabilities.sock");
        if helper
            .read_at
            .is_none_or(|at| at.elapsed() > CAPABILITIES_READ)
        {
            match self.capabilities_document().await {
                Ok(document) => {
                    helper.read_at = Some(std::time::Instant::now());
                    if document != helper.document {
                        if let Some(mut gone) = helper.child.take() {
                            let _ = gone.kill();
                            let _ = gone.wait();
                        }
                        helper.document = document;
                    }
                }
                // (A read that fails keeps what the node has.)
                Err(error) if helper.document.is_some() => {
                    eprintln!("  capabilities: reading the fleet's: {error:#} (keeping what the node has)");
                }
                Err(error) => return Err(error.context("reading the fleet's capabilities")),
            }
        }
        let Some(document) = helper.document.clone() else {
            anyhow::bail!("this fleet declares no capabilities (cell capabilities set)");
        };
        if let Some(child) = helper.child.as_mut() {
            if child.try_wait()?.is_none() && socket.exists() {
                return Ok(socket);
            }
        }
        let opened = self.open_capabilities(&document)?;
        let _ = std::fs::remove_file(&socket);
        std::fs::create_dir_all(&self.base.run)?;
        let log = std::fs::File::create(self.base.run.join("capabilities.log"))?;
        let mut child = std::process::Command::new(&self.base.bun)
            .arg(self.base.app_dir.join("cloudflare/capabilities/helper.ts"))
            .env("CELL_CAPABILITIES_SOCKET", &socket)
            // The node's embeddings helper (embed/), which the AI catalog's
            // `encoders` provider starts with its first embedding.
            .env(
                "CELL_EMBED_BIN",
                std::env::current_exe()?
                    .parent()
                    .context("exe dir")?
                    .join("cell-embedd"),
            )
            .stdin(std::process::Stdio::piped())
            .stdout(log.try_clone()?)
            .stderr(log)
            .into_workers()
            .spawn()
            .context("starting the capabilities helper")?;
        let mut stdin = child.stdin.take().context("the helper's stdin")?;
        std::thread::spawn(move || {
            let _ = stdin.write_all(&opened);
        });
        helper.child = Some(child);
        for _ in 0..200 {
            if socket.exists() {
                return Ok(socket);
            }
            crate::asyncrt::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!(
            "it did not start; see {}",
            self.base.run.join("capabilities.log").display()
        )
    }

    /// The socket of the node's image helper, started if it is not running.
    async fn images_helper(&self) -> Result<PathBuf> {
        let mut helper = self.images.lock().await;
        let socket = self.base.run.join("images.sock");
        if let Some(child) = helper.as_mut() {
            if child.try_wait()?.is_none() && socket.exists() {
                return Ok(socket);
            }
        }
        let _ = std::fs::remove_file(&socket);
        std::fs::create_dir_all(&self.base.run)?;
        let log = std::fs::File::create(self.base.run.join("images.log"))?;
        let child = std::process::Command::new(&self.base.bun)
            .arg(self.base.app_dir.join("images/helper.ts"))
            .env("CELL_IMAGES_SOCKET", &socket)
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .into_workers()
            .spawn()
            .context("starting the image helper")?;
        *helper = Some(child);
        for _ in 0..200 {
            if socket.exists() {
                return Ok(socket);
            }
            crate::asyncrt::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!(
            "it did not start; see {}",
            self.base.run.join("images.log").display()
        )
    }
}

/// A loader's directory name: short, since a socket's path has 108 bytes.
fn loader_name(key: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(key.as_bytes())[..6]
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// The log of a loader helper, kept over its restarts (why the last one
/// ended is in it): appended to, and set aside as `.log.prev` past 10 MiB.
fn loader_log(loaders: &Path, name: &str) -> std::io::Result<std::fs::File> {
    const MAX_BYTES: u64 = 10 * 1024 * 1024;
    let path = loaders.join(format!("{name}.log"));
    if std::fs::metadata(&path).is_ok_and(|log| log.len() > MAX_BYTES) {
        let _ = std::fs::rename(&path, loaders.join(format!("{name}.log.prev")));
    }
    let mut log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)?;
    let at = crate::asyncrt::wall_ms() / 1000;
    std::io::Write::write_all(
        &mut log,
        format!("\n--- loader spawn ({at}) ---\n").as_bytes(),
    )?;
    Ok(log)
}

impl BunEngine {
    /// The socket of an environment's loader helper (`loader/`), started if
    /// it is not running. The helper runs what Workers load at runtime, so
    /// it is given nothing: a sandbox with no network, a read-only `/usr`,
    /// no environment, and one directory, for its socket.
    async fn loader_helper(&self, prefix: &str) -> Result<PathBuf> {
        let mut helpers = self.loaders.lock().await;
        if let Some((child, socket)) = helpers.get_mut(prefix) {
            if child.try_wait()?.is_none() && socket.exists() {
                return Ok(socket.clone());
            }
        }
        if let Some((mut gone, _)) = helpers.remove(prefix) {
            let _ = gone.kill();
            let _ = gone.wait();
        }
        let binary = std::env::current_exe()?
            .parent()
            .context("exe dir")?
            .join("cell-loaderd");
        anyhow::ensure!(
            binary.exists(),
            "{} is missing (cargo build -p inkibra-cell-loader)",
            binary.display()
        );
        let name = loader_name(prefix);
        let loaders = self.base.run.join("loaders");
        let dir = loaders.join(&name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        let log = loader_log(&loaders, &name)?;
        let path = |p: &Path| p.to_string_lossy().into_owned();
        let child = std::process::Command::new("bwrap")
            .args([
                "--unshare-all",
                "--die-with-parent",
                "--new-session",
                "--uid",
                "1000",
                "--gid",
                "1000",
                "--cap-drop",
                "ALL",
            ])
            .args([
                "--ro-bind",
                "/usr",
                "/usr",
                "--symlink",
                "usr/lib",
                "/lib",
                "--symlink",
                "usr/lib64",
                "/lib64",
            ])
            .args([
                "--ro-bind",
                &path(&binary),
                "/cell-loaderd",
                "--bind",
                &path(&dir),
                "/run/loader",
            ])
            .args(["--dev", "/dev", "--clearenv"])
            .args(["/cell-loaderd", "/run/loader/loader.sock"])
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .into_workers()
            .spawn()
            .context("starting the loader helper (bwrap)")?;
        let socket = dir.join("loader.sock");
        helpers.insert(prefix.to_string(), (child, socket.clone()));
        for _ in 0..200 {
            if socket.exists() {
                return Ok(socket);
            }
            crate::asyncrt::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!(
            "it did not start; see {}",
            self.base
                .run
                .join("loaders")
                .join(format!("{name}.log"))
                .display()
        )
    }

    /// An environment's Worker Loader: its sandbox starts with its first load.
    fn loaded_workers(&self, prefix: &str) -> Arc<inkibra_cell_executor::loader::Loader> {
        use inkibra_cell_executor::loader::{Config, Loader};
        self.loaded_workers
            .lock()
            .unwrap()
            .entry(prefix.to_string())
            .or_insert_with(|| {
                Loader::new(Config {
                    run: self
                        .base
                        .run
                        .join("loaders")
                        .join(loader_name(&format!("{prefix}\u{0}workers"))),
                    bun: self.base.bun.clone(),
                    app_dir: self.base.app_dir.clone(),
                    launcher: self.base.exe.clone(),
                    // Cloudflare's own limits for a Worker.
                    cpu: Duration::from_secs(30),
                    memory: 128 << 20,
                })
            })
            .clone()
    }

    /// The socket of an environment's workerd (the Worker Loader's engine,
    /// `loader/workerd/`), started if it is not running. It runs in the
    /// helper's sandbox: no network, a read-only `/usr` (and the system's
    /// CA certificates, which workerd reads as it starts), no environment,
    /// and one directory, for its config, its bridge module and its socket.
    async fn workerd_helper(&self, prefix: &str) -> Result<PathBuf> {
        const CONFIG: &str = include_str!("../../loader/workerd/config.capnp");
        const BRIDGE: &str = include_str!("../../loader/workerd/bridge.js");
        let key = format!("{prefix}\u{0}workerd");
        let mut helpers = self.loaders.lock().await;
        if let Some((child, socket)) = helpers.get_mut(&key) {
            match child.try_wait()? {
                None if socket.exists() => return Ok(socket.clone()),
                Some(status) => {
                    tracing::warn!(
                        event = "workerd_exited",
                        prefix = %prefix,
                        status = %status,
                        "the Worker Loader's workerd exited; restarting",
                    );
                }
                None => {
                    tracing::warn!(
                        event = "workerd_socket_missing",
                        prefix = %prefix,
                        "the Worker Loader's workerd socket disappeared; restarting",
                    );
                }
            }
        }
        if let Some((mut gone, _)) = helpers.remove(&key) {
            let _ = gone.kill();
            let _ = gone.wait();
        }
        // The pinned workerd the runtime ships beside celld, or the node's own.
        let binary = match std::env::var_os("CELLD_WORKERD") {
            Some(path) => PathBuf::from(path),
            None => std::env::current_exe()?
                .parent()
                .context("exe dir")?
                .join("workerd"),
        };
        anyhow::ensure!(
            binary.exists(),
            "{} is missing (the runtime ships workerd beside celld; CELLD_WORKERD names another)",
            binary.display()
        );
        let name = loader_name(&key);
        let loaders = self.base.run.join("loaders");
        let dir = loaders.join(&name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir)?;
        std::fs::write(dir.join("config.capnp"), CONFIG)?;
        std::fs::write(dir.join("bridge.js"), BRIDGE)?;
        let log = loader_log(&loaders, &name)?;
        let path = |p: &Path| p.to_string_lossy().into_owned();
        let child = std::process::Command::new("bwrap")
            .args([
                "--unshare-all",
                "--die-with-parent",
                "--new-session",
                "--uid",
                "1000",
                "--gid",
                "1000",
                "--cap-drop",
                "ALL",
            ])
            .args([
                "--ro-bind",
                "/usr",
                "/usr",
                "--symlink",
                "usr/lib",
                "/lib",
                "--symlink",
                "usr/lib64",
                "/lib64",
            ])
            .args([
                "--ro-bind-try",
                "/etc/ssl",
                "/etc/ssl",
                "--ro-bind-try",
                "/etc/ca-certificates",
                "/etc/ca-certificates",
            ])
            .args([
                "--ro-bind",
                &path(&binary),
                "/workerd",
                "--bind",
                &path(&dir),
                "/run/loader",
            ])
            .args([
                "--dev",
                "/dev",
                "--proc",
                "/proc",
                "--tmpfs",
                "/tmp",
                "--clearenv",
            ])
            .args([
                "/workerd",
                "serve",
                "/run/loader/config.capnp",
                "--experimental",
            ])
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .into_workers()
            .spawn()
            .context("starting the Worker Loader's workerd (bwrap)")?;
        let socket = dir.join("workerd.sock");
        helpers.insert(key, (child, socket.clone()));
        for _ in 0..400 {
            if socket.exists() {
                return Ok(socket);
            }
            crate::asyncrt::sleep(Duration::from_millis(25)).await;
        }
        anyhow::bail!(
            "it did not start; see {}",
            self.base
                .run
                .join("loaders")
                .join(format!("{name}.log"))
                .display()
        )
    }

    /// Ends an environment's loader helpers and its loaded Workers.
    async fn stop_loader(&self, prefix: &str) {
        let workers = self.loaded_workers.lock().unwrap().remove(prefix);
        if let Some(workers) = workers {
            workers.stop().await;
        }
        let mut helpers = self.loaders.lock().await;
        for key in [prefix.to_string(), format!("{prefix}\u{0}workerd")] {
            if let Some((mut child, socket)) = helpers.remove(&key) {
                let _ = child.kill();
                let _ = child.wait();
                if let Some(dir) = socket.parent() {
                    let _ = std::fs::remove_dir_all(dir);
                }
            }
        }
    }
}

/// Calls executors make go through celld's dispatch: local, or forwarded to
/// the owner with celld's redispatch rules.
struct EngineRouter;

impl Router for EngineRouter {
    fn call<'a>(
        &'a self,
        target: CellRef,
        method: String,
        args: Value,
        chain: Option<Chain>,
    ) -> BoxFuture<'a, Result<Invoked, WireError>> {
        Box::pin(async move {
            let scope = format!("{}:{}", target.cell, target.key);
            // A cell that may not run: the caller is told why.
            if let Some(refusal) = engine().and_then(|engine| engine.refusal_error(&scope)) {
                return Err(refusal);
            }
            let body = bytes::Bytes::from(
                json!({ "method": method, "args": args, "chain": chain }).to_string(),
            );
            let body = crate::js::RequestBody::Bytes(body);
            let (reply, receive) = tokio::sync::oneshot::channel();
            let accepted = crate::js::submit_do_call(crate::js::DoCallReq {
                request_id: Some(crate::js::next_request_id()),
                cancel: None,
                deliver_abort_to_handler: false,
                scope: scope.clone(),
                name: None,
                url: format!("http://do/{scope}"),
                method: "POST".into(),
                body_guard: crate::js::RequestBodyGuard::of(&body),
                body,
                headers: vec![("content-type".into(), "application/json".into())],
                reply,
                order: None,
                parent: None,
            });
            if !accepted {
                return Err(err(
                    ErrorCode::Unavailable,
                    "celld's dispatcher is unavailable",
                ));
            }
            let mut response = match receive.await {
                Ok(Ok(response)) => response,
                Ok(Err(error)) => {
                    return Err(err(ErrorCode::Unavailable, format!("{scope}: {error:#}")));
                }
                Err(_) => return Err(err(ErrorCode::Unavailable, "celld dropped the call")),
            };
            // A reply from a peer arrives streamed.
            if let Some(mut stream) = response.stream.take() {
                use futures_util::StreamExt;
                while let Some(chunk) = stream.next().await {
                    let chunk = chunk
                        .map_err(|e| err(ErrorCode::UnknownOutcome, format!("{scope}: {e}")))?;
                    response.body.extend(chunk);
                }
            }
            let reply: Value = serde_json::from_slice(&response.body).map_err(|_| {
                err(
                    ErrorCode::Unavailable,
                    format!(
                        "{scope}: {} {}",
                        response.status,
                        String::from_utf8_lossy(&response.body)
                    ),
                )
            })?;
            if reply["ok"] == json!(true) {
                let invoked: Invoked = serde_json::from_value(reply["invoked"].clone())
                    .map_err(|e| err(ErrorCode::Application, e.to_string()))?;
                // A peer's (or a paused local owner's) late answer from an
                // epoch older than one this node has seen answer: refused.
                if let Some(engine) = engine() {
                    if !engine.saw_answer(&scope, invoked.epoch) {
                        return Err(err(
                            ErrorCode::StaleEpoch,
                            format!(
                                "{scope}: an answer from epoch {} after a newer one",
                                invoked.epoch
                            ),
                        ));
                    }
                }
                Ok(invoked)
            } else {
                Err(serde_json::from_value(reply["error"].clone())
                    .unwrap_or_else(|_| err(ErrorCode::Application, reply.to_string())))
            }
        })
    }
}

/// One SQLite file as bytes, its WAL included (the database `path` names,
/// read-only). The copy is a plain file: its header says rollback journal
/// (bytes 18 and 19), or opening it would look for a WAL that is not there.
fn serialize_sqlite(path: &Path) -> Result<Vec<u8>> {
    let connection = rusqlite::Connection::open_with_flags(
        path,
        rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut bytes = connection.serialize(rusqlite::DatabaseName::Main)?.to_vec();
    if bytes.len() >= 100 {
        bytes[18] = 1;
        bytes[19] = 1;
    }
    Ok(bytes)
}

/// The virtual-table modules whose tables a cell's copy goes through.
#[derive(Clone, Copy, PartialEq, Debug)]
enum VirtualModule {
    Fts5,
    Vec0,
    Other,
}

/// The module a `CREATE VIRTUAL TABLE` statement names.
fn virtual_module(sql: &str) -> Option<VirtualModule> {
    let upper = sql
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .to_ascii_uppercase();
    if !upper.starts_with("CREATE VIRTUAL TABLE") {
        return None;
    }
    let after = upper.split(" USING ").nth(1)?;
    let module: String = after
        .chars()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    Some(match module.as_str() {
        "FTS5" => VirtualModule::Fts5,
        "VEC0" => VirtualModule::Vec0,
        _ => VirtualModule::Other,
    })
}

/// Whether `name` is one of the shadow tables `table` (of `module`) keeps:
/// FTS5's, and sqlite-vec 0.1.9's (`vec0`: `_info`, `_chunks`, `_rowids`,
/// `_auxiliary`, and two-digit `_vector_chunks`, `_metadatachunks` and
/// `_metadatatext`).
fn is_shadow_of(name: &str, table: &str, module: VirtualModule) -> bool {
    let Some(rest) = name
        .strip_prefix(table)
        .and_then(|rest| rest.strip_prefix('_'))
    else {
        return false;
    };
    let numbered = |prefix: &str| {
        rest.strip_prefix(prefix)
            .is_some_and(|n| n.len() == 2 && n.bytes().all(|b| b.is_ascii_digit()))
    };
    match module {
        VirtualModule::Fts5 => ["data", "idx", "content", "docsize", "config"].contains(&rest),
        VirtualModule::Vec0 => {
            ["info", "chunks", "rowids", "auxiliary"].contains(&rest)
                || numbered("vector_chunks")
                || numbered("metadatachunks")
                || numbered("metadatatext")
        }
        VirtualModule::Other => false,
    }
}

/// Spike 12: what `__import` takes from a checkpoint's copy of a cell: each
/// table's DDL, columns and rows (a blob as `{ "$blob": base64 }`), and the
/// indexes. celld's own alarm rows (`_cf_ALARM`, `_cf_WAKE`) are bound to the
/// writer's epoch and are left out: the cell's named alarms (`_cf_ALARMS`)
/// arm them again when it starts. So are the replicator's own tables
/// (`_litestream_*`): they describe the copy's replica, not the cell.
fn seed_payload(path: &Path) -> Result<Value> {
    use base64::Engine;
    let connection =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // A Bun cell of a type with sqlite-vec has `vec0` tables, which only a
    // connection with the module can read.
    crate::storage::register_vec0_extension(&connection)?;
    let mut schema = connection.prepare(
        "SELECT name, sql FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_cf_ALARM', '_cf_WAKE') AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\' AND sql IS NOT NULL ORDER BY name",
    )?;
    let tables: Vec<(String, String)> = schema
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
        .collect::<Result<_, _>>()?;
    // A virtual table (FTS5, vec0) is copied through itself, which rebuilds
    // its index; its shadow tables are left out (SQLite refuses direct
    // writes to most of them in defensive mode, and vec0's vector chunks,
    // which it does not protect, would be written twice).
    let virtual_tables: Vec<(String, VirtualModule)> = tables
        .iter()
        .filter_map(|(name, sql)| virtual_module(sql).map(|module| (name.clone(), module)))
        .collect();
    let shadow = |name: &str| {
        virtual_tables
            .iter()
            .any(|(table, module)| is_shadow_of(name, table, *module))
    };
    let mut out = Vec::new();
    for (name, sql) in tables {
        if shadow(&name) {
            continue;
        }
        let quoted = name.replace('"', "\"\"");
        // Only the columns a row is made of: generated columns (and a
        // virtual table's hidden ones) are computed, and refuse an INSERT.
        let mut info = connection.prepare(&format!("PRAGMA table_xinfo(\"{quoted}\")"))?;
        let columns: Vec<(String, i64, i64)> = info
            .query_map([], |row| {
                Ok((
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(5)?,
                    row.get::<_, i64>(6)?,
                ))
            })?
            .filter_map(|column| column.ok())
            .collect();
        let ordinary: Vec<String> = columns
            .iter()
            .filter(|(_, _, hidden)| *hidden == 0)
            .map(|(column, _, _)| format!("\"{}\"", column.replace('"', "\"\"")))
            .collect();
        // A virtual table's row keeps its rowid: as its own column (vec0
        // declares one), or read beside its columns (FTS5). A vec0 table
        // with a declared key (`id text primary key`) has no rowid; the key
        // is the row's identity.
        let is_virtual = virtual_tables.iter().any(|(table, _)| table == &name);
        let keyed = columns
            .iter()
            .any(|(column, pk, _)| *pk > 0 || column.eq_ignore_ascii_case("rowid"));
        let rowid = if is_virtual && !keyed { "rowid, " } else { "" };
        let mut select = connection.prepare(&format!(
            "SELECT {rowid}{} FROM \"{quoted}\"",
            ordinary.join(", ")
        ))?;
        let columns: Vec<String> = select
            .column_names()
            .iter()
            .map(|c| c.to_string())
            .collect();
        let width = columns.len();
        let rows: Vec<Value> = select
            .query_map([], |row| {
                let mut values = Vec::with_capacity(width);
                for i in 0..width {
                    values.push(match row.get_ref(i)? {
                        rusqlite::types::ValueRef::Null => Value::Null,
                        rusqlite::types::ValueRef::Integer(n) => json!(n),
                        rusqlite::types::ValueRef::Real(f) => json!(f),
                        rusqlite::types::ValueRef::Text(t) => json!(String::from_utf8_lossy(t)),
                        rusqlite::types::ValueRef::Blob(b) => {
                            json!({ "$blob": base64::engine::general_purpose::STANDARD.encode(b) })
                        }
                    });
                }
                Ok(Value::Array(values))
            })?
            .collect::<Result<_, _>>()?;
        out.push(json!({ "name": name, "sql": sql, "columns": columns, "rows": rows }));
    }
    for table in out.iter_mut() {
        if table["name"]
            .as_str()
            .is_some_and(|name| virtual_tables.iter().any(|(v, _)| v == name))
        {
            table["virtual"] = json!(true);
        }
    }
    let indexes: Vec<String> = connection
        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'index' AND sql IS NOT NULL AND tbl_name NOT IN ('_cf_ALARM', '_cf_WAKE') AND tbl_name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    let triggers: Vec<String> = connection
        .prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND sql IS NOT NULL AND tbl_name NOT IN ('_cf_ALARM', '_cf_WAKE') AND tbl_name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'")?
        .query_map([], |row| row.get(0))?
        .collect::<Result<_, _>>()?;
    Ok(json!({ "tables": out, "indexes": indexes, "triggers": triggers }))
}

/// The copy `cell restore` names for a cell.
enum RestoreFrom {
    /// Its recovery point at this storage version.
    Point(String),
    /// Its copy in this checkpoint of its environment.
    Checkpoint(String),
}

/// What a catch-up's process is given before it moves the cell to the head.
#[derive(PartialEq, Clone, Copy)]
enum Seeding {
    None,
    /// A fork's never-stored cell: the checkpoint's copy.
    Fork,
    /// `cell restore`: the cell's recovery point, in place of what it holds.
    Restore,
}

/// The migrations a cell at `from` runs to reach `head`, as `(from, to)`
/// pairs: the shortest path through the graph (`versions[v].from` lists the
/// versions with a migration into `v`), as the storage runner picks it.
fn migration_path(versions: &Value, from: &str, head: &str) -> Option<Vec<(String, String)>> {
    if from == head {
        return Some(Vec::new());
    }
    let versions = versions.as_object()?;
    let mut came_from: HashMap<String, String> = HashMap::new();
    let mut queue = std::collections::VecDeque::from([from.to_string()]);
    while let Some(at) = queue.pop_front() {
        let mut next: Vec<&String> = versions
            .iter()
            .filter(|(_, entry)| {
                entry["from"]
                    .as_array()
                    .is_some_and(|f| f.iter().any(|v| v == at.as_str()))
            })
            .map(|(version, _)| version)
            .collect();
        next.sort();
        for version in next {
            if version == from || came_from.contains_key(version) {
                continue;
            }
            came_from.insert(version.clone(), at.clone());
            if version == head {
                let mut path = Vec::new();
                let mut to = head.to_string();
                while let Some(before) = came_from.get(&to) {
                    path.push((before.clone(), to.clone()));
                    to = before.clone();
                }
                path.reverse();
                return Some(path);
            }
            queue.push_back(version.clone());
        }
    }
    None
}

/// Whether a cell at `from` gets a recovery point before it goes to `head`:
/// when a migration on its way has not opted out (`noRecovery` lists, per
/// version, the versions whose migration into it takes none). A cell with
/// no way forward gets none: nothing will change it.
fn wants_recovery_point(versions: &Value, from: &str, head: &str) -> bool {
    match migration_path(versions, from, head) {
        None => false,
        Some(path) => path.iter().any(|(from, to)| {
            !versions[to.as_str()]["noRecovery"]
                .as_array()
                .is_some_and(|skip| skip.iter().any(|v| v == from))
        }),
    }
}

/// A secret set (`cli/secrets.ts`), checked against its address.
async fn read_secret_set(root: &SourceRoot, set: &str) -> Result<Value> {
    use sha2::Digest;
    let bytes = root
        .read(&format!("secrets/{set}.json"))
        .await?
        .with_context(|| format!("secret set {set} is missing"))?;
    let digest: String = sha2::Sha256::digest(&bytes)
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    anyhow::ensure!(
        digest == set,
        "secret set {set} does not match its address ({digest})"
    );
    serde_json::from_slice(&bytes).with_context(|| format!("secret set {set}"))
}

/// A never-stored cell's copy in the checkpoint its environment was forked from.
struct Seed {
    /// The copied cell's scope in the source environment.
    from: String,
    checkpoint: String,
    bytes: usize,
    /// The copy's storage version, if it has one.
    position: StoragePosition,
}

/// A cell whose storage could not be brought to the head.
struct StorageRefusal {
    /// The environment's state it was refused under: a new release may give it a way forward.
    seq: u64,
    /// A failed attempt is tried again after this; `None` waits for a release.
    until: Option<std::time::Instant>,
    /// Attempts that failed on this node under this state. (The cell's own
    /// ledger counts them too, but a failed activation's writes are not
    /// kept: the next restore starts from the bucket again.)
    failures: u32,
    reason: String,
}

/// Failed catch-ups of one cell on one node before it waits for a release.
const STORAGE_ATTEMPTS: u32 = 3;

/// A cell's storage position, read from its database file (the runtime's
/// ledger: `executor/storage-runner.ts`).
#[derive(Debug, Clone, PartialEq)]
enum StoragePosition {
    /// Never stored: no ledger and no application tables.
    Fresh,
    At {
        version: String,
        /// A migration began and has not finished.
        moving: bool,
    },
}

/// A digest of what a cell's database holds: every table's definition and
/// rows, in order, leaving out the tables celld's replica keeps there for
/// itself. Two files of the same cell state give the same digest, whatever
/// their pages; a recovery pin records it, and a restore to the pin is
/// checked against it.
fn content_digest(path: &Path) -> Result<String> {
    use rusqlite::types::ValueRef;
    use sha2::Digest;
    let connection =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    // A `vec0` table is read through its module, as a cell reads it; with
    // no vec0 table in the cell the digest is what it was without it.
    crate::storage::register_vec0_extension(&connection)?;
    let mut hasher = sha2::Sha256::new();
    let mut tables = connection.prepare("SELECT name, coalesce(sql, '') FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' ORDER BY name")?;
    let tables = tables
        .query_map([], |row| {
            Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    for (name, sql) in tables {
        hasher.update(b"\x00table\x00");
        hasher.update(name.as_bytes());
        hasher.update(b"\x00");
        hasher.update(sql.as_bytes());
        let mut rows =
            connection.prepare(&format!("SELECT * FROM \"{}\"", name.replace('"', "\"\"")))?;
        let columns = rows.column_count();
        let mut rows = rows.query([])?;
        while let Some(row) = rows.next()? {
            hasher.update(b"\x00row");
            for column in 0..columns {
                match row.get_ref(column)? {
                    ValueRef::Null => hasher.update(b"\x01"),
                    ValueRef::Integer(value) => {
                        hasher.update(b"\x02");
                        hasher.update(value.to_le_bytes());
                    }
                    ValueRef::Real(value) => {
                        hasher.update(b"\x03");
                        hasher.update(value.to_le_bytes());
                    }
                    ValueRef::Text(value) => {
                        hasher.update(b"\x04");
                        hasher.update((value.len() as u64).to_le_bytes());
                        hasher.update(value);
                    }
                    ValueRef::Blob(value) => {
                        hasher.update(b"\x05");
                        hasher.update((value.len() as u64).to_le_bytes());
                        hasher.update(value);
                    }
                }
            }
        }
    }
    Ok(hasher
        .finalize()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect())
}

fn read_storage_position(path: &Path) -> Result<StoragePosition> {
    read_storage_position_through(path, None)
}

/// `read_storage_position`, of a cell that is being paged in when `vfs` is
/// its registration with celld's paged layer: the pages the read touches
/// are fetched, where a plain read would see holes (docs/paging.md).
fn read_storage_position_through(path: &Path, vfs: Option<&str>) -> Result<StoragePosition> {
    if !path.exists() {
        return Ok(StoragePosition::Fresh);
    }
    let connection = match vfs {
        // A fault writes the page into the file.
        Some(vfs) => rusqlite::Connection::open_with_flags_and_vfs(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE,
            vfs,
        )?,
        None => {
            rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?
        }
    };
    let ledger: i64 = connection.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name = '_cf_cell_ledger'",
        [],
        |row| row.get(0),
    )?;
    if ledger > 0 {
        use rusqlite::OptionalExtension;
        let row: Option<(Option<String>, Option<String>)> = connection
            .query_row(
                "SELECT version, migration_to FROM _cf_cell_ledger WHERE id = 1",
                [],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some((Some(version), migration)) = row {
            return Ok(StoragePosition::At {
                version,
                moving: migration.is_some(),
            });
        }
    }
    // No ledger row: a database with application tables is from before
    // storage versions.
    let tables: i64 = connection.query_row(
        "SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite\\_%' ESCAPE '\\' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name NOT LIKE '\\_litestream\\_%' ESCAPE '\\'",
        [],
        |row| row.get(0),
    )?;
    Ok(if tables > 0 {
        StoragePosition::At {
            version: "unversioned".into(),
            moving: false,
        }
    } else {
        StoragePosition::Fresh
    })
}

/// Writes every storage artifact the graph names under `<bundle_dir>/storage/`
/// (the host's processes see it as `/bundle/storage/<sha256>.js`), each
/// checked against its address.
async fn ensure_artifacts(
    source: &ReleaseSource,
    bundle_dir: &Path,
    storage: &Value,
) -> Result<()> {
    let Some(cells) = storage.as_object() else {
        return Ok(());
    };
    let dir = bundle_dir.join("storage");
    for cell in cells.values() {
        for entry in cell["versions"]
            .as_object()
            .into_iter()
            .flat_map(|versions| versions.values())
        {
            let Some(hash) = entry["artifact"].as_str().filter(|hash| !hash.is_empty()) else {
                continue;
            };
            let file = dir.join(format!("{hash}.js"));
            if file.exists() {
                continue;
            }
            let bytes = source
                .read(&format!("storage/{hash}.js"))
                .await?
                .with_context(|| format!("storage artifact {hash} is missing"))?;
            {
                use sha2::Digest;
                let digest: String = sha2::Sha256::digest(&bytes)
                    .iter()
                    .map(|b| format!("{b:02x}"))
                    .collect();
                anyhow::ensure!(
                    digest == hash,
                    "storage artifact {hash} does not match its address ({digest})"
                );
            }
            std::fs::create_dir_all(&dir)?;
            let partial = dir.join(format!("{hash}.partial"));
            std::fs::write(&partial, &bytes)?;
            std::fs::rename(&partial, &file)?;
        }
    }
    Ok(())
}

/// The Bun binary itself. `INKIBRA_CELL_BUN` may name a wrapper script (a
/// version manager's shim), which runs outside a sandbox only: the
/// executors and app processes this node starts see the binary's directory
/// and nothing the script refers to.
fn real_bun(path: PathBuf) -> Result<PathBuf> {
    use std::io::Read;
    let mut magic = [0u8; 4];
    let binary = std::fs::File::open(&path)
        .and_then(|mut file| file.read_exact(&mut magic))
        .is_ok()
        && magic == *b"\x7fELF";
    if binary {
        return Ok(path);
    }
    let asked = std::process::Command::new(&path)
        .args(["-e", "process.stdout.write(process.execPath)"])
        .output()
        .with_context(|| format!("asking {} where Bun is", path.display()))?;
    anyhow::ensure!(
        asked.status.success(),
        "{} did not say where Bun is: {}",
        path.display(),
        String::from_utf8_lossy(&asked.stderr)
    );
    let real = PathBuf::from(String::from_utf8(asked.stdout)?.trim());
    anyhow::ensure!(
        real.is_file(),
        "{} names {} as Bun, which is not a file",
        path.display(),
        real.display()
    );
    Ok(real)
}

/// The environment (its key prefix) `hostnames` gives `hostname`: the one
/// that names it, else the one whose wildcard (`*<suffix>`) it falls under,
/// the longest suffix first.
fn environment_at(hostnames: &HashMap<String, String>, hostname: &str) -> Option<String> {
    if let Some(prefix) = hostnames.get(hostname) {
        return Some(prefix.clone());
    }
    hostnames
        .iter()
        .filter_map(|(pattern, prefix)| pattern.strip_prefix('*').map(|suffix| (suffix, prefix)))
        .filter(|(suffix, _)| hostname.len() > suffix.len() && hostname.ends_with(suffix))
        .max_by_key(|(suffix, _)| suffix.len())
        .map(|(_, prefix)| prefix.clone())
}

/// Spike 12: a host for release `id`: its record and its bundle (by
/// content address) from the release source, written to
/// `<run>/releases/<id, first 12>-<n>/bundle.js`; its manifest enforced; its pool warm.
/// The suffix of a head key that names a release's debugging host.
const DEBUG_HEAD: &str = "@debug";

/// An environment's debugging session (`cell dev debug`, `cli/ledger.ts`'s
/// `DebugSession`), while it lasts.
struct DebugSession {
    token_sha256: String,
    /// How long it has left.
    left: Duration,
}

/// The live session in an environment's config, if it has one.
fn debug_session(config: &Value) -> Option<DebugSession> {
    let session = &config["environment"]["debug"];
    let until = chrono::DateTime::parse_from_rfc3339(session["until"].as_str()?).ok()?;
    let left_ms = until.timestamp_millis() - (now_us() / 1000.0) as i64;
    (left_ms > 0).then(|| DebugSession {
        token_sha256: session["tokenSha256"]
            .as_str()
            .unwrap_or_default()
            .to_string(),
        left: Duration::from_millis(left_ms as u64),
    })
}

/// The head this node runs for `state`: its release, under its debugging
/// key while the environment has a session.
fn head_key(state: &StateWire) -> Option<String> {
    let release = state.state.head.as_ref()?;
    Some(match debug_session(&state.state.config) {
        Some(_) => format!("{release}{DEBUG_HEAD}"),
        None => release.clone(),
    })
}

/// `config`: the environment's, as of the state that names this head (a
/// debugging session's timers last as long as it does).
async fn load_release(base: &HostBase, env: &Env, key: &str, config: &Value) -> Result<Arc<Host>> {
    // A debugging session's head is the release under its own key
    // (`head_key`): a host of its own, which the cells move to and back from.
    let (id, debug) = match key.strip_suffix(DEBUG_HEAD) {
        Some(id) => (
            id,
            Some(
                debug_session(config).map_or(Duration::from_secs(60), |session| {
                    session.left.max(Duration::from_secs(60))
                }),
            ),
        ),
        None => (key, None),
    };
    let source = env.source.as_ref().context("no release source")?;
    let record: ReleaseRecordWire = serde_json::from_slice(
        &source
            .get(&format!("releases/{id}.json"))
            .await
            .with_context(|| format!("release {id} has no record"))?,
    )
    .with_context(|| format!("release {id}'s record"))?;
    let bundle = read_bundle(source, "bundle", &record.bundle).await?;
    // A short directory: the executors' sockets live under it, and a Unix
    // socket path has at most 107 bytes (the full id overran it under a
    // longer run directory).
    // Each load has a directory of its own: a release that becomes the head
    // again after its host was retired (a rollback) would otherwise find the
    // retired host's sockets there and fail to bind them.
    static LOADS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let load = LOADS.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    let release_dir = env
        .run
        .join("releases")
        .join(format!("{}-{load}", &id[..id.len().min(12)]));
    // The bundle and the run directory side by side, not one inside the
    // other: every sandbox binds the bundle as `/bundle`, and the run
    // directory holds the executors' views, which are mounts while they
    // run. A process sandboxed while another's view was being mounted
    // failed to start (bwrap: `Unable to apply mount flags: remount
    // .../run/exec/N/view/...`): a request that woke an environment with
    // others got a 502 after the app's 15 s start wait.
    let dir = release_dir.join("bundle");
    std::fs::create_dir_all(&dir)?;
    std::fs::create_dir_all(release_dir.join("run"))?;
    std::fs::write(dir.join("bundle.js"), &bundle)?;
    if let Some(app) = &record.app {
        // A Worker's app is its bundle: the same bytes, read once.
        let bytes = if app.sha256 == record.bundle.sha256 {
            bundle.clone()
        } else {
            read_bundle(source, "app bundle", app).await?
        };
        std::fs::write(dir.join("app.js"), &bytes)?;
    }
    // Its static assets: celld's own resolver over the release source, where
    // the deploy put the index and the bodies. A release whose index does
    // not load does not become a host.
    if let Some(assets) = &record.assets {
        let bucket = source
            .root
            .bucket()
            .context("a release with static assets needs its releases in a bucket")?;
        let reference = crate::protocol::AssetManifestRef {
            index: "assets.json".into(),
            sha256: assets.sha256.clone(),
            file_count: assets.file_count,
            total_bytes: assets.total_bytes,
        };
        let resolver = crate::assets::AssetResolver::load(
            &bucket,
            &format!("assets/{}", assets.sha256),
            &reference,
            false,
            None,
        )
        .await
        .with_context(|| format!("release {id}'s static assets"))?;
        env.assets.lock().unwrap().insert(id.to_string(), resolver);
    }
    let host = base.host(&env.prefix, dir.clone(), release_dir.join("run"), debug);
    host.set_bundle("bundle.js");
    host.set_manifest(record.manifest);
    start_pool(&host).await;
    Ok(host)
}

/// The template (spike 9) and the warm pool, before a host takes cells.
async fn start_pool(host: &Arc<Host>) {
    // Spike 9: the template starts at once; the node waits for it up to
    // `INKIBRA_CELL_TEMPLATE_WAIT_MS` (default 0). Until it is ready, warm
    // executors start on their own and give way to forked ones after.
    if host.cfg.template {
        let wait = std::env::var("INKIBRA_CELL_TEMPLATE_WAIT_MS")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .unwrap_or(0);
        host.start_template();
        if wait > 0 && !host.template_ready(Duration::from_millis(wait)).await {
            eprintln!("  template: not ready after {wait} ms; starting executors on their own");
        }
    }
    host.pool_ready().await;
}

#[cfg(test)]
mod release_tests {
    use super::*;

    /// A cell opened again counts its changes from the start: its positions
    /// must still land above every position it gave celld's gate before.
    #[test]
    fn positions_rise_across_activations() {
        let mut base = PositionBase::default();
        assert_eq!(base.shift(7, Some(40), None), (Some(41), None));
        assert_eq!(base.shift(7, None, Some(55)), (None, Some(56)));
        assert_eq!(base.shift(7, Some(55), None), (Some(56), None));
        // The next activation's connection starts low.
        let (reopened, _) = base.shift(8, Some(3), None);
        assert!(reopened.unwrap() > 56, "{reopened:?}");
        let (later, _) = base.shift(8, Some(9), None);
        assert_eq!(later.unwrap() - reopened.unwrap(), 6);
        // A late ticket of the earlier activation lands above them too.
        let (late, _) = base.shift(7, Some(55), None);
        assert!(late.unwrap() > later.unwrap());
    }

    #[test]
    fn a_hostname_finds_its_environment_exactly_else_under_its_longest_wildcard() {
        let hostnames: HashMap<String, String> = [
            ("work.example.dev", "gitspace$work$"),
            ("*--work-srv.example.dev", "gitspace$work$"),
            ("*.example.dev", "catchall$"),
            ("api--work-srv.example.dev", "api$exact$"),
        ]
        .into_iter()
        .map(|(host, prefix)| (host.to_string(), prefix.to_string()))
        .collect();
        let at = |host: &str| environment_at(&hostnames, host);
        assert_eq!(at("work.example.dev").as_deref(), Some("gitspace$work$"));
        assert_eq!(
            at("web--ws1--work-srv.example.dev").as_deref(),
            Some("gitspace$work$")
        );
        // A name an environment holds exactly wins over a wildcard.
        assert_eq!(
            at("api--work-srv.example.dev").as_deref(),
            Some("api$exact$")
        );
        // The longest suffix wins; the suffix alone is not under it.
        assert_eq!(at("other.example.dev").as_deref(), Some("catchall$"));
        assert_eq!(at("--work-srv.example.dev").as_deref(), Some("catchall$"));
        assert_eq!(at("example.com"), None);
    }

    #[test]
    fn a_cell_takes_the_shortest_path_to_the_head() {
        let versions = serde_json::json!({
            "v1": { "from": [] },
            "v2": { "from": ["v1"] },
            "v3": { "from": ["v2"] },
            "v4": { "from": ["v3", "v1"], "noRecovery": ["v3"] },
        });
        let pairs = |path: Option<Vec<(String, String)>>| {
            path.map(|p| {
                p.into_iter()
                    .map(|(a, b)| format!("{a}>{b}"))
                    .collect::<Vec<_>>()
            })
        };
        assert_eq!(pairs(migration_path(&versions, "v4", "v4")), Some(vec![]));
        assert_eq!(
            pairs(migration_path(&versions, "v1", "v4")),
            Some(vec!["v1>v4".to_string()])
        );
        assert_eq!(
            pairs(migration_path(&versions, "v2", "v4")),
            Some(vec!["v2>v3".to_string(), "v3>v4".to_string()])
        );
        assert_eq!(pairs(migration_path(&versions, "v4", "v1")), None);
        assert_eq!(pairs(migration_path(&versions, "nowhere", "v4")), None);
        // A recovery point unless every migration on the way opted out.
        assert!(wants_recovery_point(&versions, "v1", "v4"));
        assert!(wants_recovery_point(&versions, "v2", "v4"));
        assert!(!wants_recovery_point(&versions, "v3", "v4"));
        assert!(!wants_recovery_point(&versions, "v4", "v4"));
        assert!(!wants_recovery_point(&versions, "v4", "v1"));
    }

    /// A Bun cell's copy through its tables (a fork's or a restore's seed)
    /// and its content digest read `vec0` tables through sqlite-vec: each
    /// virtual table whole, none of its shadow tables, and a vec0 table
    /// with its own key by that key (it has no rowid).
    #[test]
    fn a_cells_copy_and_digest_read_its_vector_tables() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("db.sqlite");
        {
            let db = rusqlite::Connection::open(&path).unwrap();
            crate::storage::register_vec0_extension(&db).unwrap();
            db.execute_batch(
                "CREATE TABLE plain (id INTEGER PRIMARY KEY, v TEXT);
                 CREATE VIRTUAL TABLE notes USING fts5(body);
                 CREATE VIRTUAL TABLE docs_vec USING vec0(embedding float[2], kind text, +title text);
                 CREATE VIRTUAL TABLE tags_vec USING vec0(tag text primary key, embedding float[2]);
                 INSERT INTO plain (v) VALUES ('a');
                 INSERT INTO notes (rowid, body) VALUES (7, 'hello');
                 INSERT INTO docs_vec (rowid, embedding, kind, title) VALUES (3, '[1, 0]', 'x', 'three'), (9, '[0, 1]', 'y', 'nine');
                 DELETE FROM docs_vec WHERE rowid = 9;
                 INSERT INTO tags_vec (tag, embedding) VALUES ('t', '[0.5, 0.5]');",
            )
            .unwrap();
        }
        let payload = seed_payload(&path).unwrap();
        let tables: Vec<(&str, Vec<&str>, usize)> = payload["tables"]
            .as_array()
            .unwrap()
            .iter()
            .map(|t| {
                (
                    t["name"].as_str().unwrap(),
                    t["columns"]
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|c| c.as_str().unwrap())
                        .collect(),
                    t["rows"].as_array().unwrap().len(),
                )
            })
            .collect();
        assert_eq!(
            tables,
            vec![
                ("docs_vec", vec!["rowid", "embedding", "kind", "title"], 1),
                ("notes", vec!["rowid", "body"], 1),
                ("plain", vec!["id", "v"], 1),
                ("tags_vec", vec!["tag", "embedding"], 1),
            ]
        );
        // The digest reads the vector tables, and depends on the cell's
        // content, not its pages.
        let copy = dir.path().join("copy.sqlite");
        let db = rusqlite::Connection::open(&path).unwrap();
        crate::storage::register_vec0_extension(&db).unwrap();
        db.execute("VACUUM INTO ?1", [copy.to_str().unwrap()])
            .unwrap();
        assert_eq!(
            content_digest(&path).unwrap(),
            content_digest(&copy).unwrap()
        );
        db.execute("INSERT INTO docs_vec (rowid, embedding, kind, title) VALUES (4, '[1, 1]', 'x', 'four')", []).unwrap();
        assert_ne!(
            content_digest(&path).unwrap(),
            content_digest(&copy).unwrap()
        );
        // Which tables are a vec0 table's own.
        for name in [
            "docs_vec_info",
            "docs_vec_chunks",
            "docs_vec_rowids",
            "docs_vec_auxiliary",
            "docs_vec_vector_chunks00",
            "docs_vec_metadatachunks03",
            "docs_vec_metadatatext15",
        ] {
            assert!(
                is_shadow_of(name, "docs_vec", VirtualModule::Vec0),
                "{name}"
            );
        }
        for name in [
            "docs_vec",
            "docs_vec_notes",
            "docs_vec_vector_chunks1",
            "docs_vecinfo",
        ] {
            assert!(
                !is_shadow_of(name, "docs_vec", VirtualModule::Vec0),
                "{name}"
            );
        }
        assert_eq!(
            virtual_module("create  virtual table v using\n  vec0(e float[2])"),
            Some(VirtualModule::Vec0)
        );
        assert_eq!(virtual_module("CREATE TABLE v (x)"), None);
    }

    #[test]
    fn the_environment_state_rolls_forward_through_the_ledger() {
        use sha2::Digest;
        let hex = |bytes: &[u8]| -> String {
            sha2::Sha256::digest(bytes)
                .iter()
                .map(|b| format!("{b:02x}"))
                .collect()
        };
        // What `cli/ledger.ts` writes: entries that name the hash of the one before.
        let one = br#"{"n":1,"prev":null,"op":"a","state":{"head":"r1","previous":null,"config":{"version":0,"flags":{}}}}"#;
        let two = format!(
            r#"{{"n":2,"prev":"{}","op":"b","state":{{"head":"r2","previous":"r1","config":{{"version":1,"flags":{{"x":{{"rollout":5}}}}}}}}}}"#,
            hex(one)
        );
        let start = StateWire {
            seq: 0,
            hash: None,
            state: EnvStateWire {
                head: None,
                storage: Value::Null,
                secrets: Value::Null,
                services: Value::Null,
                config: Value::Null,
            },
        };
        let first = start.followed_by(one).unwrap();
        assert_eq!(
            (
                first.seq,
                first.state.head.as_deref(),
                first.config_version()
            ),
            (1, Some("r1"), Some(0))
        );
        let second = first.followed_by(two.as_bytes()).unwrap();
        assert_eq!(
            (
                second.seq,
                second.state.head.as_deref(),
                second.config_version()
            ),
            (2, Some("r2"), Some(1))
        );
        // The cached state file has the same shape.
        let cached: StateWire = serde_json::from_str(&format!(r#"{{"seq":2,"hash":"{}","state":{{"head":"r2","previous":"r1","config":{{"version":1}}}}}}"#, hex(two.as_bytes()))).unwrap();
        assert_eq!(
            cached,
            StateWire {
                state: EnvStateWire {
                    head: Some("r2".into()),
                    storage: Value::Null,
                    secrets: Value::Null,
                    services: Value::Null,
                    config: serde_json::json!({ "version": 1 })
                },
                ..second.clone()
            }
        );
        // An entry that is not the next one, or does not name the one before it, is refused.
        assert!(start.followed_by(two.as_bytes()).is_err());
        assert!(first.followed_by(one).is_err());
        let forged = br#"{"n":2,"prev":"0000","op":"c","state":{"head":"evil","config":{}}}"#;
        assert!(first.followed_by(forged).is_err());
    }
}
