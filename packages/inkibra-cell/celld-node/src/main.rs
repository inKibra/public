//! Spike 4: celld's own node drives Bun cells. Two celld nodes, each with
//! the Bun engine (`crates/celld/bun_engine.rs`), on one MinIO bucket. The
//! harness runs spike 3's fault-injection suite against them: planned moves
//! (celld's drain handoff), SIGKILLs, SIGSTOP past the lease, bucket traffic
//! delayed, failing and cut, and calls that cycle across hosts.
//!
//! usage: celld-node-spike [--bun PATH] [--minio PATH] [--esbuild PATH] [--dir DIR]
//!                         [--out results.json] [--smoke]
//!                         [--only forwarding,moves,kill,pause,replication,cycles,takeover]

// The harness is a test driver outside celld's execution boundary.
#![allow(
    clippy::disallowed_methods,
    clippy::disallowed_macros,
    clippy::disallowed_types
)]

mod native;
mod noisy;
mod proxy;
mod wire;

use anyhow::{bail, Context, Result};
use inkibra_cell_executor::host::WireError;
use inkibra_cell_executor::sink::Sink;
use inkibra_cell_executor::{bundle, command_output, now_us, os_release};
use inkibra_cell_sqlite::stats::summary;
use object_store::aws::{AmazonS3, AmazonS3Builder};
use object_store::path::Path as StorePath;
use object_store::ObjectStore;
use proxy::{Faults, Proxy};
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use wire::{Pool, PostError};

const ACCESS_KEY: &str = "cellnode";
const SECRET_KEY: &str = "cellnode-local-only";
/// celld's lease TTL: 3 s (spikes 3–10), or `SPIKE_TTL_MS` (spike 11 ran
/// with 10 s on a machine other workspaces loaded to 20–30).
fn ttl_ms() -> u64 {
    std::env::var("SPIKE_TTL_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(3000)
}

struct Args {
    bun: PathBuf,
    minio: PathBuf,
    esbuild: Option<PathBuf>,
    dir: PathBuf,
    out: Option<PathBuf>,
    smoke: bool,
    only: Option<Vec<String>>,
}

fn which(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?)
        .map(|d| d.join(name))
        .find(|p| p.is_file())
}

fn parse_args() -> Result<Args> {
    let mut args = Args {
        bun: which("bun").unwrap_or_else(|| PathBuf::from("bun")),
        minio: std::env::var_os("MINIO_BIN").map_or_else(|| PathBuf::from("minio"), PathBuf::from),
        esbuild: None,
        dir: std::env::temp_dir().join(format!("inkibra-cell-celld-node-{}", std::process::id())),
        out: None,
        smoke: false,
        only: None,
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut value = || it.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "--bun" => args.bun = PathBuf::from(value()?),
            "--minio" => args.minio = PathBuf::from(value()?),
            "--esbuild" => args.esbuild = Some(PathBuf::from(value()?)),
            "--dir" => args.dir = PathBuf::from(value()?),
            "--out" => args.out = Some(PathBuf::from(value()?)),
            "--smoke" => args.smoke = true,
            "--only" => args.only = Some(value()?.split(',').map(str::to_string).collect()),
            other => bail!("unknown argument {other}"),
        }
    }
    args.bun = args
        .bun
        .canonicalize()
        .with_context(|| format!("bun at {}", args.bun.display()))?;
    Ok(args)
}

/// The repository's pinned esbuild, as Bun installs it (as the fleet test).
fn find_esbuild() -> Result<PathBuf> {
    let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../../node_modules/.bun");
    for entry in std::fs::read_dir(&root).with_context(|| format!("read {}", root.display()))? {
        let name = entry?.file_name().to_string_lossy().to_string();
        if let Some(rest) = name.strip_prefix("@esbuild+") {
            let platform = rest.split('@').next().unwrap_or_default();
            let binary = root
                .join(&name)
                .join(format!("node_modules/@esbuild/{platform}/bin/esbuild"));
            if binary.exists() {
                return Ok(binary.canonicalize()?);
            }
        }
    }
    bail!("no esbuild under {}; pass --esbuild", root.display())
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1e5).round() / 100.0
}

fn err(code: inkibra_cell_executor::protocol::ErrorCode, message: impl Into<String>) -> WireError {
    WireError::new(code, message)
}

fn p50(v: &[f64]) -> f64 {
    summary(v)["p50"].as_f64().unwrap_or(0.0)
}

#[derive(Deserialize, Debug, Clone, PartialEq, serde::Serialize)]
struct Owner {
    node: String,
    epoch: u64,
}

// ---- the fleet --------------------------------------------------------------------

struct NodeProc {
    name: String,
    public: u16,
    internal: u16,
    child: Option<tokio::process::Child>,
    pid: i32,
    starts: u32,
    paused: bool,
}

struct Fleet {
    celld: PathBuf,
    bun: PathBuf,
    app_dir: PathBuf,
    bundle_dir: PathBuf,
    dir: PathBuf,
    tag: String,
    /// `fleet` (celld's default: a peer's log can prove a write) or `bucket`.
    posture: String,
    /// Each fleet has its own bucket: celld keeps fleet-wide records (the
    /// drain token, the fleet sample) there.
    bucket: String,
    store: AmazonS3,
    proxies: Vec<Arc<Proxy>>,
    nodes: Vec<NodeProc>,
    sink: Sink,
    pool: Pool,
    failures: Vec<String>,
    runs: Vec<PathBuf>,
    cells: BTreeSet<String>,
    /// Spike 10: extra environment for the nodes (the sharing policy's knobs).
    env: Vec<(String, String)>,
}

impl Fleet {
    fn expect(&mut self, ok: bool, what: impl Into<String>) -> bool {
        if !ok {
            let what = what.into();
            eprintln!("  FAIL {what}");
            self.failures.push(what);
        }
        ok
    }

    fn addr(&self, i: usize) -> String {
        format!("127.0.0.1:{}", self.nodes[i].internal)
    }

    fn live(&self, i: usize) -> bool {
        self.nodes[i].child.is_some() && !self.nodes[i].paused
    }

    /// Starts a node. celld exits when its startup meets a bucket error (a
    /// fault the harness injects), so a start is retried a few times, as a
    /// supervisor would.
    async fn start(&mut self, i: usize) -> Result<()> {
        let mut last = None;
        for _ in 0..6 {
            match self.start_once(i).await {
                Ok(()) => return Ok(()),
                Err(error) => {
                    self.kill(i).await;
                    last = Some(error);
                    tokio::time::sleep(Duration::from_millis(500)).await;
                }
            }
        }
        Err(last.expect("an attempt ran"))
    }

    async fn start_once(&mut self, i: usize) -> Result<()> {
        let node = &mut self.nodes[i];
        node.starts += 1;
        let run = self
            .dir
            .join(format!("{}-{}-{}", self.tag, node.name, node.starts));
        let data = self.dir.join(format!("{}-{}-data", self.tag, node.name));
        std::fs::create_dir_all(&run)?;
        std::fs::create_dir_all(&data)?;
        let log = std::fs::File::create(run.join("node.log"))?;
        let child = tokio::process::Command::new("unshare")
            .args(["--user", "--map-root-user", "--mount"])
            .arg(&self.celld)
            .args(["--bucket", &format!("s3://{}", self.bucket)])
            .args([
                "--endpoint",
                &format!("http://127.0.0.1:{}", self.proxies[i].port),
            ])
            .args(["--listen", &format!("127.0.0.1:{}", node.public)])
            .args(["--internal-listen", &format!("127.0.0.1:{}", node.internal)])
            .args(["--advertise", &format!("127.0.0.1:{}", node.internal)])
            .env("AWS_ACCESS_KEY_ID", ACCESS_KEY)
            .env("AWS_SECRET_ACCESS_KEY", SECRET_KEY)
            .env("AWS_REGION", "us-east-1")
            .env("CELLD_NODE", &node.name)
            .env("CELLD_WATCH", &data)
            .env("CELLD_MAX_RSS_MB", "0")
            .env("CELLD_TTL_MS", ttl_ms().to_string())
            .env("CELLD_DURABILITY", &self.posture)
            .env("INKIBRA_CELL_BUN", &self.bun)
            .env("INKIBRA_CELL_APP_DIR", &self.app_dir)
            .env("INKIBRA_CELL_BUNDLE_DIR", &self.bundle_dir)
            .env("INKIBRA_CELL_RUN_DIR", &run)
            .env("INKIBRA_CELL_RELEASE_LOG", "1")
            .envs(self.env.iter().map(|(k, v)| (k.as_str(), v.as_str())))
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .kill_on_drop(true)
            .spawn()?;
        node.pid = child.id().context("node pid")? as i32;
        node.child = Some(child);
        node.paused = false;
        let state = format!("{}/state", self.addr(i));
        let started = Instant::now();
        loop {
            let ready = run.join("ready.json").exists()
                && self.pool.get(&state, Duration::from_secs(1)).await.is_ok();
            if ready {
                break;
            }
            if let Some(child) = self.nodes[i].child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    self.nodes[i].child = None;
                    bail!(
                        "node {} exited during startup ({status}); see {}",
                        self.nodes[i].name,
                        run.display()
                    );
                }
            }
            if let Some(child) = self.nodes[i].child.as_mut() {
                if let Ok(Some(status)) = child.try_wait() {
                    self.nodes[i].child = None;
                    bail!(
                        "node {} exited during startup ({status}); see {}",
                        self.nodes[i].name,
                        run.display()
                    );
                }
            }
            if started.elapsed() > Duration::from_secs(60) {
                bail!(
                    "node {} did not start; see {}",
                    self.nodes[i].name,
                    run.display()
                );
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        self.runs.push(run);
        Ok(())
    }

    fn signal(&mut self, i: usize, signal: i32) {
        // SAFETY: signalling our own child (unshare execs celld).
        unsafe { libc::kill(self.nodes[i].pid, signal) };
    }

    async fn kill(&mut self, i: usize) {
        self.signal(i, libc::SIGKILL);
        self.nodes[i].paused = false;
        if let Some(mut child) = self.nodes[i].child.take() {
            let _ = child.wait().await;
        }
    }

    fn pause(&mut self, i: usize) {
        self.signal(i, libc::SIGSTOP);
        self.nodes[i].paused = true;
    }

    fn resume(&mut self, i: usize) {
        self.signal(i, libc::SIGCONT);
        self.nodes[i].paused = false;
    }

    /// celld's planned move: the node drains, handing each cell to a peer,
    /// then exits.
    async fn drain(&mut self, i: usize) -> Result<f64> {
        let started = Instant::now();
        let _ = post(
            &self.pool,
            &self.addr(i),
            "/shutdown",
            &json!({}),
            Duration::from_secs(5),
        )
        .await;
        let child = self.nodes[i].child.as_mut().context("node not running")?;
        let exited = tokio::time::timeout(Duration::from_secs(40), child.wait()).await;
        if exited.is_err() {
            self.kill(i).await;
            bail!(
                "node {} did not finish draining in 40 s",
                self.nodes[i].name
            );
        }
        self.nodes[i].child = None;
        Ok(ms(started))
    }

    async fn shutdown(&mut self) {
        for i in 0..self.nodes.len() {
            if self.nodes[i].paused {
                self.resume(i);
            }
            self.kill(i).await;
        }
    }

    async fn owner(&self, scope: &str) -> Option<(usize, Owner)> {
        let path = StorePath::from(format!("cells/{scope}/own.json"));
        let bytes = self.store.get(&path).await.ok()?.bytes().await.ok()?;
        let owner: Owner = serde_json::from_slice(&bytes).ok()?;
        let i = self.nodes.iter().position(|n| n.name == owner.node)?;
        Some((i, owner))
    }

    async fn call(
        &self,
        i: usize,
        scope: &str,
        method: &str,
        args: Value,
    ) -> Result<Value, WireError> {
        call(
            &self.pool,
            &self.addr(i),
            scope,
            method,
            args,
            Duration::from_secs(8),
        )
        .await
    }

    /// Calls through the live nodes until one call succeeds, or 30 s pass.
    async fn call_until(
        &self,
        scope: &str,
        method: &str,
        args: Value,
    ) -> Result<(Value, usize), WireError> {
        let started = Instant::now();
        let mut k = 0;
        loop {
            let i = k % self.nodes.len();
            k += 1;
            if self.live(i) {
                match self.call(i, scope, method, args.clone()).await {
                    Ok(v) => return Ok((v, k)),
                    Err(e) if started.elapsed() > Duration::from_secs(30) => return Err(e),
                    Err(_) => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
    }

    /// Every id in `ids` must be in the owner's database.
    async fn check_ids(&mut self, scope: &str, ids: Vec<i64>, label: &str) -> Result<Value> {
        let started = Instant::now();
        let (reply, attempts) = self
            .call_until(scope, "missing", json!([ids]))
            .await
            .map_err(|e| anyhow::anyhow!("{label}: missing() never succeeded: {e:?}"))?;
        let missing: Vec<i64> =
            serde_json::from_value(reply["invoked"]["value"].clone()).unwrap_or_default();
        self.expect(
            missing.is_empty(),
            format!("{label}: writes missing on the owner: {missing:?}"),
        );
        Ok(json!({
            "checked": ids.len(), "missing": missing, "attempts": attempts, "ms": ms(started),
            "served_epoch": reply["invoked"]["epoch"], "served_by": reply["invoked"]["node"],
        }))
    }

    async fn check_acked(&mut self, load: &Load, label: &str) -> Result<Value> {
        let ids = load.acked_ids().into_iter().collect();
        self.check_ids(&load.scope.clone(), ids, label).await
    }

    fn set_faults(&self, faults: Faults) {
        for proxy in &self.proxies {
            proxy.set(faults);
        }
    }
}

async fn post(
    pool: &Pool,
    addr: &str,
    path: &str,
    body: &Value,
    timeout: Duration,
) -> Result<Value, WireError> {
    pool.post(addr, path, body, timeout)
        .await
        .map_err(|e| match e {
            PostError::NeverConnected(m) => err(inkibra_cell_executor::protocol::ErrorCode::Unavailable, m),
            PostError::Ambiguous(m) => err(inkibra_cell_executor::protocol::ErrorCode::UnknownOutcome, m),
            PostError::Status(status, body) => err(inkibra_cell_executor::protocol::ErrorCode::Unavailable, format!("{status}: {body}")),
        })
}

async fn call(
    pool: &Pool,
    addr: &str,
    scope: &str,
    method: &str,
    args: Value,
    timeout: Duration,
) -> Result<Value, WireError> {
    let reply = post(
        pool,
        addr,
        &format!("/do/{scope}"),
        &json!({ "method": method, "args": args }),
        timeout,
    )
    .await?;
    if reply["ok"] == json!(true) {
        // Spike 7: a client refuses an answer from an epoch older than one
        // it has already seen answer for the cell (a paused owner's late
        // answer), and retries.
        if let Some(epoch) = reply["invoked"]["epoch"].as_u64() {
            // Keyed by the fleet too (a node session is `<fleet>-h<n>.<start>`):
            // each fleet has its own bucket, so its epochs start again at 1.
            let fleet = reply["invoked"]["node"]
                .as_str()
                .and_then(|node| node.rsplit_once("-h"))
                .map_or("", |(fleet, _)| fleet)
                .to_string();
            let mut seen = SEEN_EPOCHS.lock().unwrap();
            let newest = seen.entry(format!("{fleet}/{scope}")).or_insert(0);
            if epoch < *newest {
                REFUSED.lock().unwrap().push((
                    scope.to_string(),
                    reply["invoked"]["node"]
                        .as_str()
                        .unwrap_or_default()
                        .to_string(),
                    epoch,
                    inkibra_cell_executor::now_us(),
                ));
                return Err(err(inkibra_cell_executor::protocol::ErrorCode::StaleEpoch,
                    format!("{scope}: epoch {epoch} answered after epoch {newest}"),
                ));
            }
            *newest = epoch;
        }
        Ok(reply)
    } else if reply.get("ok").is_none() {
        // celld's own refusal (JSON, but not the cell's reply).
        Err(err(inkibra_cell_executor::protocol::ErrorCode::Unavailable, reply.to_string()))
    } else {
        Err(serde_json::from_value(reply["error"].clone())
            .unwrap_or_else(|_| err(inkibra_cell_executor::protocol::ErrorCode::Application, reply.to_string())))
    }
}

// ---- load ---------------------------------------------------------------------------

/// Every answer a load client received: the scope, the node session and
/// epoch that served it, and when it arrived (spike 6, as spike 5's gateway
/// reply log): the direct evidence that no answer left an epoch whose
/// successor had begun to restore.
static ANSWERS: Mutex<Vec<(String, String, u64, f64)>> = Mutex::new(Vec::new());
/// The newest epoch the harness's clients have seen answer for each cell,
/// and the answers they refused as older (spike 7).
static SEEN_EPOCHS: std::sync::LazyLock<Mutex<HashMap<String, u64>>> =
    std::sync::LazyLock::new(Mutex::default);
static REFUSED: Mutex<Vec<(String, String, u64, f64)>> = Mutex::new(Vec::new());

struct Load {
    scope: String,
    acked: Mutex<BTreeMap<i64, f64>>,
    errors: Mutex<BTreeMap<String, u64>>,
    /// Up to three messages per error code, to say what callers saw.
    examples: Mutex<BTreeMap<String, Vec<String>>>,
    gave_up: Mutex<Vec<Value>>,
    stop: AtomicBool,
    next: AtomicI64,
    base: i64,
    ops: AtomicU64,
    retried: AtomicU64,
    forwarded: AtomicU64,
    latency_us: Mutex<Vec<f64>>,
}

impl Load {
    fn acked_ids(&self) -> BTreeSet<i64> {
        self.acked.lock().unwrap().keys().copied().collect()
    }

    fn report(&self) -> Value {
        json!({
            "operations": self.ops.load(Ordering::SeqCst),
            "acknowledged_ids": self.acked.lock().unwrap().len(),
            "operations_that_retried": self.retried.load(Ordering::SeqCst),
            "forwarded": self.forwarded.load(Ordering::SeqCst),
            "errors_seen_by_callers": *self.errors.lock().unwrap(),
            "error_examples": *self.examples.lock().unwrap(),
            "gave_up": *self.gave_up.lock().unwrap(),
            "latency_us": summary(&self.latency_us.lock().unwrap()),
        })
    }
}

/// Every load's acknowledged ids, per cell, for the final checks.
static ACKED: Mutex<BTreeMap<String, BTreeSet<i64>>> = Mutex::new(BTreeMap::new());

fn start_load(
    fleet: &Fleet,
    scope: &str,
    base: i64,
    timeout: Duration,
) -> (Arc<Load>, Vec<tokio::task::JoinHandle<()>>) {
    let load = Arc::new(Load {
        scope: scope.to_string(),
        acked: Mutex::default(),
        errors: Mutex::default(),
        examples: Mutex::default(),
        gave_up: Mutex::default(),
        stop: AtomicBool::new(false),
        next: AtomicI64::new(0),
        base,
        ops: AtomicU64::new(0),
        retried: AtomicU64::new(0),
        forwarded: AtomicU64::new(0),
        latency_us: Mutex::default(),
    });
    let names: Vec<String> = fleet.nodes.iter().map(|n| n.name.clone()).collect();
    let addrs: Vec<String> = (0..fleet.nodes.len()).map(|i| fleet.addr(i)).collect();
    let sink = fleet.sink.url.clone();
    let handles = (0..3)
        .map(|_| {
            let (load, addrs, names, sink) =
                (load.clone(), addrs.clone(), names.clone(), sink.clone());
            let pool = Pool::default();
            tokio::spawn(async move {
                while !load.stop.load(Ordering::SeqCst) {
                    let n = load.next.fetch_add(1, Ordering::SeqCst);
                    let id = load.base + n * 4;
                    let (method, args, ids): (&str, Value, Vec<i64>) = match n % 5 {
                        3 => ("create", json!([id, sink]), vec![id]),
                        4 => ("stream", json!([id, 3]), vec![id, id + 1, id + 2]),
                        _ => ("put", json!([id]), vec![id]),
                    };
                    load.ops.fetch_add(1, Ordering::SeqCst);
                    let started = Instant::now();
                    let mut attempt = 0usize;
                    loop {
                        let via = (n as usize + attempt) % addrs.len();
                        match call(
                            &pool,
                            &addrs[via],
                            &load.scope,
                            method,
                            args.clone(),
                            timeout,
                        )
                        .await
                        {
                            Ok(reply) => {
                                if method == "stream"
                                    && reply["invoked"]["frames"].as_array().map_or(0, Vec::len)
                                        != 3
                                {
                                    load.gave_up.lock().unwrap().push(
                                        json!({ "id": id, "error": "stream without its 3 frames" }),
                                    );
                                    break;
                                }
                                let served = reply["invoked"]["node"].as_str().unwrap_or_default();
                                if !served.starts_with(&format!("{}.", names[via])) {
                                    load.forwarded.fetch_add(1, Ordering::SeqCst);
                                }
                                let t = now_us();
                                ANSWERS.lock().unwrap().push((
                                    load.scope.clone(),
                                    served.to_string(),
                                    reply["invoked"]["epoch"].as_u64().unwrap_or(0),
                                    t,
                                ));
                                let mut acked = load.acked.lock().unwrap();
                                for id in &ids {
                                    acked.insert(*id, t);
                                }
                                drop(acked);
                                if attempt == 0 {
                                    load.latency_us
                                        .lock()
                                        .unwrap()
                                        .push(started.elapsed().as_secs_f64() * 1e6);
                                } else {
                                    load.retried.fetch_add(1, Ordering::SeqCst);
                                }
                                break;
                            }
                            Err(error) => {
                                *load
                                    .errors
                                    .lock()
                                    .unwrap()
                                    .entry(error.code.to_string())
                                    .or_default() += 1;
                                {
                                    let mut examples = load.examples.lock().unwrap();
                                    let list = examples.entry(error.code.to_string()).or_default();
                                    if list.len() < 3 {
                                        list.push(error.message.chars().take(240).collect());
                                    }
                                }
                                attempt += 1;
                                if started.elapsed() > Duration::from_secs(60) {
                                    load.gave_up
                                        .lock()
                                        .unwrap()
                                        .push(json!({ "id": id, "error": error }));
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(25)).await;
                            }
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(3)).await;
                }
            })
        })
        .collect();
    (load, handles)
}

async fn stop_load(
    fleet: &mut Fleet,
    load: &Load,
    handles: Vec<tokio::task::JoinHandle<()>>,
    label: &str,
) -> Value {
    load.stop.store(true, Ordering::SeqCst);
    for handle in handles {
        let _ = handle.await;
    }
    ACKED
        .lock()
        .unwrap()
        .entry(load.scope.clone())
        .or_default()
        .extend(load.acked_ids());
    let gave_up = load.gave_up.lock().unwrap().len();
    fleet.expect(
        gave_up == 0,
        format!("{label}: {gave_up} operations never succeeded"),
    );
    load.report()
}

async fn place(fleet: &mut Fleet, i: usize, scope: &str) -> Result<usize> {
    fleet.cells.insert(scope.to_string());
    let method = match scope.split(':').next() {
        Some("ledger") => "count",
        Some("beta") => "leaf",
        Some("gamma") => "viaBeta",
        _ => "ping",
    };
    fleet
        .call(i, scope, method, json!([]))
        .await
        .map_err(|e| anyhow::anyhow!("place {scope}: {e:?}"))?;
    fleet
        .owner(scope)
        .await
        .map(|(o, _)| o)
        .context("no owner after placement")
}

/// Starts every stopped node again.
async fn revive(fleet: &mut Fleet) -> Result<()> {
    for i in 0..fleet.nodes.len() {
        if fleet.nodes[i].child.is_none() {
            fleet.start(i).await?;
        }
    }
    Ok(())
}

// ---- 2. call forwarding ---------------------------------------------------------------

async fn forwarding(fleet: &mut Fleet, n: usize) -> Result<Value> {
    println!("== call forwarding");
    let scope = "ledger:forwarding";
    let owner = place(fleet, 0, scope).await?;
    let other = 1 - owner;
    let mut report = serde_json::Map::new();
    let mut next_id = 1_000_000_000i64;
    for method in ["count", "put"] {
        let (mut local, mut forwarded) = (Vec::new(), Vec::new());
        for k in 0..2 * n + 20 {
            let via = if k % 2 == 0 { owner } else { other };
            let args = if method == "put" {
                next_id += 1;
                json!([next_id])
            } else {
                json!([])
            };
            let started = Instant::now();
            let reply = fleet
                .call(via, scope, method, args)
                .await
                .map_err(|e| anyhow::anyhow!("forwarding {method}: {e:?}"))?;
            let us = started.elapsed().as_secs_f64() * 1e6;
            let served = reply["invoked"]["node"]
                .as_str()
                .unwrap_or_default()
                .to_string();
            let served_here = served.starts_with(&format!("{}.", fleet.nodes[via].name));
            fleet.expect(
                served_here == (via == owner),
                format!(
                    "forwarding: a call via {} was served by {served}",
                    fleet.nodes[via].name
                ),
            );
            if k >= 20 {
                if via == owner {
                    local.push(us)
                } else {
                    forwarded.push(us)
                }
            }
        }
        let added = p50(&forwarded) - p50(&local);
        println!(
            "  [{method}] local p50 {:.0} µs, forwarded p50 {:.0} µs, added {added:.0} µs",
            p50(&local),
            p50(&forwarded)
        );
        report.insert(method.into(), json!({ "local_us": summary(&local), "forwarded_us": summary(&forwarded), "added_p50_us": added }));
    }
    Ok(Value::Object(report))
}

// ---- 1, 3, 4. moves, kills and pauses under load ------------------------------------------

async fn moves(fleet: &mut Fleet, key: &str, count: usize, base: i64) -> Result<Value> {
    let scope = format!("ledger:{key}");
    place(fleet, 0, &scope).await?;
    let (load, handles) = start_load(fleet, &scope, base, Duration::from_secs(8));
    let (mut drain_ms, mut next_ms, mut rows) = (Vec::new(), Vec::new(), Vec::new());
    for m in 0..count {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(200..600),
        ))
        .await;
        let Some((from, before)) = fleet.owner(&scope).await else {
            bail!("{scope}: no owner")
        };
        let started = Instant::now();
        // The time until the successor serves the cell, measured by a caller
        // of the successor while the old owner drains.
        let successor = 1 - from;
        let (pool, addr, scope_) = (fleet.pool.clone(), fleet.addr(successor), scope.clone());
        let prefix = format!("{}.", fleet.nodes[successor].name);
        let served = tokio::spawn(async move {
            let started = Instant::now();
            while started.elapsed() < Duration::from_secs(60) {
                if let Ok(reply) = call(
                    &pool,
                    &addr,
                    &scope_,
                    "count",
                    json!([]),
                    Duration::from_secs(2),
                )
                .await
                {
                    if reply["invoked"]["node"]
                        .as_str()
                        .is_some_and(|n| n.starts_with(&prefix))
                    {
                        return Some(ms(started));
                    }
                }
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
            None
        });
        let drained = fleet.drain(from).await;
        let check = fleet.check_acked(&load, &format!("{key} move {m}")).await?;
        let served = served.await.ok().flatten();
        let after = fleet.owner(&scope).await.map(|(_, o)| o);
        if let Ok(d) = &drained {
            drain_ms.push(*d);
        }
        let _ = started;
        next_ms.push(served.unwrap_or(f64::NAN));
        fleet.expect(
            after
                .as_ref()
                .is_some_and(|a| a.epoch > before.epoch && a.node != before.node),
            format!("{key} move {m}: owner after the drain {after:?}, before {before:?}"),
        );
        rows.push(json!({ "before": before, "after": after, "successor_served_after_ms": served, "drain_ms": drained.as_ref().ok(), "drain_error": drained.err().map(|e| e.to_string()), "check": check }));
        fleet.start(from).await?;
    }
    let report = stop_load(fleet, &load, handles, key).await;
    let final_check = fleet.check_acked(&load, &format!("{key} end")).await?;
    println!(
        "  [{key}] {count} moves, successor served p50 {:.0} ms after the drain began, node exited p50 {:.0} ms, {} acked ids, errors {}",
        p50(&next_ms), p50(&drain_ms), final_check["checked"], report["errors_seen_by_callers"]
    );
    Ok(json!({
        "moves": count, "node_exit_ms": summary(&drain_ms), "successor_served_after_ms": summary(&next_ms),
        "load": report, "final_check": final_check, "rows": rows,
    }))
}

async fn kills(fleet: &mut Fleet, key: &str, count: usize, base: i64) -> Result<Value> {
    let scope = format!("ledger:{key}");
    place(fleet, 0, &scope).await?;
    let (load, handles) = start_load(fleet, &scope, base, Duration::from_secs(8));
    let mut rows = Vec::new();
    let mut recovery = BTreeMap::<&str, Vec<f64>>::new();
    for k in 0..count {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(300..900),
        ))
        .await;
        let Some((owner, before)) = fleet.owner(&scope).await else {
            bail!("{scope}: no owner")
        };
        let other = 1 - owner;
        let offset = rand::thread_rng().gen_range(0..40);
        let (mode, victim) = match k % 3 {
            0 => ("owner, steady state", owner),
            1 => ("owner, during a drain", owner),
            _ => ("successor, during the owner's drain", other),
        };
        let mut drain = None;
        if k % 3 != 0 {
            let pool = fleet.pool.clone();
            let addr = fleet.addr(owner);
            drain = Some(tokio::spawn(async move {
                post(
                    &pool,
                    &addr,
                    "/shutdown",
                    &json!({}),
                    Duration::from_secs(5),
                )
                .await
            }));
            tokio::time::sleep(Duration::from_millis(offset)).await;
        }
        let killed = Instant::now();
        fleet.kill(victim).await;
        if let Some(drain) = drain {
            let _ = drain.await;
            // The draining owner exits on its own once its handoff ends.
            if let Some(child) = fleet.nodes[owner].child.as_mut() {
                if tokio::time::timeout(Duration::from_secs(40), child.wait())
                    .await
                    .is_err()
                {
                    fleet.kill(owner).await;
                }
                fleet.nodes[owner].child = None;
            }
        }
        // With both nodes down (the successor killed during the drain), the
        // cell comes back when a node does.
        if fleet.nodes.iter().all(|n| n.child.is_none()) {
            fleet.start(other).await?;
        }
        let check = fleet
            .check_acked(&load, &format!("{key} kill {k} ({mode})"))
            .await?;
        let recovered = ms(killed);
        recovery.entry(mode).or_default().push(recovered);
        let after = fleet.owner(&scope).await.map(|(_, o)| o);
        revive(fleet).await?;
        rows.push(json!({ "mode": mode, "offset_ms": offset, "before": before, "after": after, "recovered_ms": recovered, "check": check }));
    }
    let report = stop_load(fleet, &load, handles, key).await;
    let final_check = fleet.check_acked(&load, &format!("{key} end")).await?;
    println!(
        "  [{key}] {count} kills, recovery p50 {:?} ms, {} acked ids, errors {}",
        recovery
            .iter()
            .map(|(m, v)| (m.to_string(), p50(v)))
            .collect::<Vec<_>>(),
        final_check["checked"],
        report["errors_seen_by_callers"]
    );
    Ok(json!({
        "kills": count,
        "recovery_ms_by_mode": recovery.iter().map(|(m, v)| (m.to_string(), summary(v))).collect::<serde_json::Map<_, _>>(),
        "load": report, "final_check": final_check, "rows": rows,
    }))
}

async fn pauses(fleet: &mut Fleet, key: &str, count: usize, base: i64) -> Result<Value> {
    let scope = format!("ledger:{key}");
    place(fleet, 0, &scope).await?;
    // Callers wait out the pause, so a call held by the paused owner learns
    // what happened to it when the owner runs again.
    let (load, handles) = start_load(fleet, &scope, base, Duration::from_secs(20));
    let (mut rows, mut seized_ms) = (Vec::new(), Vec::new());
    for p in 0..count {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(300..800),
        ))
        .await;
        let Some((owner, before)) = fleet.owner(&scope).await else {
            bail!("{scope}: no owner")
        };
        let survivor = 1 - owner;
        let paused = Instant::now();
        fleet.pause(owner);
        let mut seized = None;
        while paused.elapsed() < Duration::from_secs(20) {
            if let Some((_, now)) = fleet.owner(&scope).await {
                if now.epoch > before.epoch {
                    seized = Some(now);
                    break;
                }
            }
            let _ = call(
                &fleet.pool,
                &fleet.addr(survivor),
                &scope,
                "count",
                json!([]),
                Duration::from_millis(800),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let seized_after = ms(paused);
        seized_ms.push(seized_after);
        fleet.expect(
            seized.is_some(),
            format!("{key} pause {p}: nobody seized the cell"),
        );
        tokio::time::sleep(Duration::from_millis(rand::thread_rng().gen_range(0..300))).await;
        fleet.resume(owner);
        tokio::time::sleep(Duration::from_millis(800)).await;
        let check = fleet
            .check_acked(&load, &format!("{key} pause {p}"))
            .await?;
        // A paused node that lost its lease exits (celld fences itself);
        // start it again.
        if let Some(child) = fleet.nodes[owner].child.as_mut() {
            if let Ok(Some(_)) = child.try_wait() {
                fleet.nodes[owner].child = None;
            }
        }
        let exited = fleet.nodes[owner].child.is_none();
        revive(fleet).await?;
        rows.push(json!({ "before": before, "after": seized, "seized_after_ms": seized_after, "old_owner_exited": exited, "check": check }));
    }
    let report = stop_load(fleet, &load, handles, key).await;
    let final_check = fleet.check_acked(&load, &format!("{key} end")).await?;
    println!(
        "  [{key}] {count} pauses, seized after p50 {:.0} ms, {} acked ids, errors {}",
        p50(&seized_ms),
        final_check["checked"],
        report["errors_seen_by_callers"]
    );
    Ok(
        json!({ "pauses": count, "seized_after_ms": summary(&seized_ms), "load": report, "final_check": final_check, "rows": rows }),
    )
}

// ---- 5. call cycles across hosts -----------------------------------------------------------

async fn cycles(fleet: &mut Fleet, n: usize) -> Result<Value> {
    println!("== call cycles across hosts");
    let a_owner = place(fleet, 0, "alpha:a").await?;
    let b_owner = place(fleet, 1 - a_owner, "beta:b").await?;
    let c_owner = place(fleet, a_owner, "gamma:c").await?;
    let name = |i: usize| fleet.nodes[i].name.clone();
    let placement =
        json!({ "alpha:a": name(a_owner), "beta:b": name(b_owner), "gamma:c": name(c_owner) });
    fleet.expect(
        a_owner != b_owner,
        format!("cycles: alpha and beta landed on one node {placement}"),
    );
    let mut report = serde_json::Map::new();
    report.insert("placement".into(), placement);
    for (method, expect_cycle) in [
        ("cycle", true),
        ("longCycle", true),
        ("self", true),
        ("diamond", false),
    ] {
        let (mut codes, mut inner, mut total) =
            (BTreeMap::<String, u64>::new(), Vec::new(), Vec::new());
        for k in 0..n {
            let started = Instant::now();
            let reply = fleet
                .call(k % 2, "alpha:a", method, json!([]))
                .await
                .map_err(|e| anyhow::anyhow!("{method}: {e:?}"))?;
            total.push(ms(started));
            let value = &reply["invoked"]["value"];
            let outcomes = if method == "diamond" {
                value.as_array().cloned().unwrap_or_default()
            } else {
                vec![value.clone()]
            };
            for outcome in outcomes {
                let code = if outcome["ok"] == json!(true) {
                    "ok".into()
                } else {
                    outcome["code"].as_str().unwrap_or("?").to_string()
                };
                *codes.entry(code).or_default() += 1;
                inner.push(outcome["ms"].as_f64().unwrap_or(0.0));
            }
        }
        let held = if expect_cycle {
            codes.get("CALL_CYCLE") == Some(&(n as u64)) && codes.len() == 1
        } else {
            codes.get("ok") == Some(&(2 * n as u64)) && codes.len() == 1
        };
        fleet.expect(held, format!("cycles {method}: {codes:?}"));
        println!(
            "  [{method}] {codes:?}, caller saw it after p50 {:.2} ms",
            p50(&inner)
        );
        report.insert(method.into(), json!({ "codes": codes, "caller_ms": summary(&inner), "client_round_trip_ms": summary(&total) }));
    }
    Ok(Value::Object(report))
}

// ---- verification ---------------------------------------------------------------------------

#[derive(Deserialize, Clone)]
struct Rel {
    seq: u64,
    cell: String,
    kind: String,
    requested_us: f64,
    decided_us: f64,
    ids: Vec<i64>,
    node: String,
    epoch: u64,
    /// Invocations of the executor in flight at the decision (spike 6).
    #[serde(default)]
    in_flight: usize,
}

fn read_jsonl<T: serde::de::DeserializeOwned>(path: &Path) -> Vec<T> {
    std::fs::read_to_string(path)
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

fn scope_of(id: &str) -> String {
    id.replacen('/', ":", 1)
}

/// Every release against celld's ownership history, as the nodes' Bun
/// engines logged it: which session restored each epoch, when, and every
/// fence.
fn verify(fleet: &Fleet) -> (Value, Vec<String>, BTreeMap<String, BTreeSet<i64>>) {
    let mut violations = Vec::new();
    let (mut releases, mut events): (Vec<Rel>, Vec<Value>) = (Vec::new(), Vec::new());
    for run in &fleet.runs {
        releases.extend(read_jsonl::<Rel>(&run.join("releases.jsonl")));
        events.extend(read_jsonl::<Value>(&run.join("events.jsonl")));
    }
    let ev = |t: &'static str| events.iter().filter(move |e| e["t"] == t);
    // An epoch's restore follows its claim: the earliest restore of an epoch
    // stands in for the claim.
    let mut restores: BTreeMap<(String, u64), (String, f64)> = BTreeMap::new();
    let mut epochs_restored_by_two = 0;
    for e in ev("restore") {
        let key = (
            e["scope"].as_str().unwrap_or_default().to_string(),
            e["epoch"].as_u64().unwrap_or(0),
        );
        let session = e["session"].as_str().unwrap_or_default().to_string();
        let t = e["t_us"].as_f64().unwrap_or(0.0);
        match restores.get(&key) {
            Some((other, _)) if *other != session => {
                epochs_restored_by_two += 1;
                violations.push(format!(
                    "epoch {} of {} was restored by {other} and by {session}",
                    key.1, key.0
                ));
            }
            Some((_, first)) if *first <= t => {}
            _ => {
                restores.insert(key, (session, t));
            }
        }
    }
    let next_restore = |scope: &str, epoch: u64| {
        restores
            .iter()
            .filter(|((s, e), _)| s == scope && *e > epoch)
            .map(|(_, (_, t))| *t)
            .reduce(f64::min)
    };
    let mut fences: HashMap<(String, String, u64), f64> = HashMap::new();
    for e in ev("fence") {
        fences.insert(
            (
                e["session"].as_str().unwrap_or_default().into(),
                e["scope"].as_str().unwrap_or_default().into(),
                e["epoch"].as_u64().unwrap_or(0),
            ),
            e["fenced_us"].as_f64().unwrap_or(0.0),
        );
    }
    let (mut wrong_owner, mut stale, mut after_fence) = (0, Vec::new(), 0);
    let mut late_handoffs = Vec::new();
    let mut released: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
    for r in &releases {
        let scope = scope_of(&r.cell);
        released.entry(scope.clone()).or_default().extend(&r.ids);
        match restores.get(&(scope.clone(), r.epoch)) {
            Some((session, t)) if *session == r.node && r.decided_us >= *t => {}
            _ => {
                wrong_owner += 1;
                violations.push(format!(
                    "release {}#{} of {scope} at epoch {} was not made by that epoch's owner",
                    r.node, r.seq, r.epoch
                ));
            }
        }
        if let Some(end) = next_restore(&scope, r.epoch) {
            if r.decided_us >= end {
                // A fetch is logged after celld's verdict, so a late one is
                // a violation by itself. A result or frame is logged when it
                // is handed to celld, before celld's gate decides (spike 5);
                // the answers clients received decide those.
                let late = json!({ "node": r.node, "seq": r.seq, "scope": scope, "epoch": r.epoch, "kind": r.kind, "late_ms": (r.decided_us - end) / 1000.0 });
                if r.kind == "fetch" {
                    stale.push(late);
                } else {
                    late_handoffs.push(late);
                }
            }
        }
        if fences
            .get(&(r.node.clone(), scope.clone(), r.epoch))
            .is_some_and(|f| r.decided_us > *f)
        {
            after_fence += 1;
            violations.push(format!(
                "release {}#{} of {scope} decided after its executor was fenced",
                r.node, r.seq
            ));
        }
    }
    if !stale.is_empty() {
        violations.push(format!(
            "{} fetches were released after a later epoch's restore began: {:?}",
            stale.len(),
            &stale[..stale.len().min(5)]
        ));
    }
    let answers: Vec<_> = ANSWERS
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, node, _, _)| node.starts_with(&format!("{}-", fleet.tag)))
        .cloned()
        .collect();
    // Spike 7: an answer from an epoch whose successor had begun to
    // restore is a violation if the clients had already accepted an answer
    // from a newer epoch (the receivers' epoch check must refuse it). One
    // that arrived first answered a request decided inside the old lease.
    let mut ordered = answers.clone();
    ordered.sort_by(|a, b| a.3.total_cmp(&b.3));
    let mut newest = HashMap::<String, u64>::new();
    let (mut late_answers, mut late_first) = (Vec::new(), Vec::new());
    for (scope, node, epoch, t) in &ordered {
        if let Some(end) = next_restore(scope, *epoch).filter(|end| t >= end) {
            let row = json!({ "scope": scope, "node": node, "epoch": epoch, "ms_after_successor_restore": (t - end) / 1000.0 });
            if newest.get(scope).is_some_and(|n| n > epoch) {
                late_answers.push(row);
            } else {
                late_first.push(row);
            }
        }
        let entry = newest.entry(scope.clone()).or_insert(0);
        *entry = (*entry).max(*epoch);
    }
    let refused: Vec<Value> = REFUSED
        .lock()
        .unwrap()
        .iter()
        .filter(|(_, node, _, _)| node.starts_with(&format!("{}-", fleet.tag)))
        .map(|(scope, node, epoch, t)| json!({ "scope": scope, "node": node, "epoch": epoch, "ms_after_successor_restore": next_restore(scope, *epoch).map(|end| (t - end) / 1000.0) }))
        .collect();
    if !late_answers.is_empty() {
        violations.push(format!(
            "{} answers a client accepted from an epoch older than one it had seen: {:?}",
            late_answers.len(),
            &late_answers[..late_answers.len().min(5)]
        ));
    }
    let by_release: HashMap<(String, u64), &Rel> = releases
        .iter()
        .map(|r| ((r.node.clone(), r.seq), r))
        .collect();
    let arrivals = fleet.sink.arrivals();
    let mut unreleased = 0;
    let mut arrived_after_successor = 0;
    for a in &arrivals {
        let found = match (&a.node, a.release) {
            (Some(node), Some(seq)) => by_release.get(&(node.clone(), seq)),
            _ => None,
        };
        match found {
            Some(r) => {
                if next_restore(&scope_of(&r.cell), r.epoch).is_some_and(|t| a.t_us >= t) {
                    arrived_after_successor += 1;
                }
            }
            None => unreleased += 1,
        }
    }
    if unreleased > 0 {
        violations.push(format!(
            "{unreleased} requests reached the network without a release"
        ));
    }
    // Releases inside a bucket failure window, by the node behind that proxy.
    // Fetches released inside a bucket failure window, with what explains
    // each: how long its gate took, whether its ids were released before,
    // and how long after its epoch's restore it came.
    let mut released_before: HashMap<i64, f64> = HashMap::new();
    for r in &releases {
        for id in &r.ids {
            let first = released_before.entry(*id).or_insert(r.decided_us);
            *first = first.min(r.decided_us);
        }
    }
    // Fetches celld released at once (under 1 ms): nothing new to prove.
    let (mut fast, mut fast_repeat, mut fast_after_restore) = (0, 0, 0);
    for r in releases
        .iter()
        .filter(|r| r.kind == "fetch" && r.decided_us - r.requested_us < 1000.0)
    {
        fast += 1;
        if r.ids
            .iter()
            .any(|id| released_before.get(id).is_some_and(|t| *t < r.decided_us))
        {
            fast_repeat += 1;
        } else if restores
            .get(&(scope_of(&r.cell), r.epoch))
            .is_some_and(|(_, t)| r.requested_us - t < 2_000_000.0)
        {
            fast_after_restore += 1;
        }
    }
    let mut in_window = Vec::new();
    for (i, proxy) in fleet.proxies.iter().enumerate() {
        let prefix = format!("{}.", fleet.nodes[i].name);
        let windows = proxy.stats().windows;
        for r in releases
            .iter()
            // A fetch is the output the engine releases after celld's gate;
            // a response is logged as handed to celld, which gates it after.
            .filter(|r| r.node.starts_with(&prefix) && r.kind == "fetch" && !r.ids.is_empty())
            .filter(|r| {
                windows
                    .iter()
                    .any(|(a, b)| r.requested_us > *a && r.decided_us < *b)
            })
        {
            let scope = scope_of(&r.cell);
            in_window.push(json!({
                "scope": scope, "epoch": r.epoch, "ids": r.ids,
                "gate_ms": (r.decided_us - r.requested_us) / 1000.0,
                "id_released_before": r.ids.iter().any(|id| released_before.get(id).is_some_and(|t| *t < r.decided_us)),
                "ms_after_epoch_restore": restores.get(&(scope.clone(), r.epoch)).map(|(_, t)| (r.requested_us - t) / 1000.0),
            }));
        }
    }
    let mut kinds = BTreeMap::<String, u64>::new();
    for r in &releases {
        *kinds.entry(r.kind.clone()).or_default() += 1;
    }
    let fence_reasons = ev("fence").fold(BTreeMap::<String, u64>::new(), |mut m, e| {
        *m.entry(e["reason"].as_str().unwrap_or("?").to_string())
            .or_default() += 1;
        m
    });
    let fences_leaving_bun = ev("fence")
        .filter(|e| e["report"]["fence"]["bun_process_gone"] == json!(false))
        .count();
    if fences_leaving_bun > 0 {
        violations.push(format!(
            "{fences_leaving_bun} fences left the Bun process running"
        ));
    }
    let start_ms: Vec<f64> = ev("started")
        .filter_map(|e| e["start_ms"].as_f64())
        .collect();
    let gate_wait_us: Vec<f64> = releases
        .iter()
        .filter(|r| r.kind == "fetch")
        .map(|r| r.decided_us - r.requested_us)
        .collect();
    let windows: usize = fleet.proxies.iter().map(|p| p.stats().windows.len()).sum();
    (
        json!({
            "releases": releases.len(),
            "releases_by_kind": kinds,
            "interleaving": {
                "webhook_delay_ms": webhook_delay_ms(),
                "fetches_released": releases.iter().filter(|r| r.kind == "fetch").count(),
                "fetches_released_with_another_invocation_in_flight": releases.iter().filter(|r| r.kind == "fetch" && r.in_flight >= 2).count(),
                "outputs_with_another_invocation_in_flight": releases.iter().filter(|r| r.in_flight >= 2).count(),
                "max_in_flight_at_a_release": releases.iter().map(|r| r.in_flight).max().unwrap_or(0),
            },
            "epochs_restored": restores.len(),
            "epochs_restored_by_two_sessions": epochs_restored_by_two,
            "releases_not_by_epoch_owner": wrong_owner,
            "fetches_released_after_next_epoch_restore": stale.len(),
            "responses_handed_to_celld_after_next_epoch_restore": late_handoffs,
            "answers_received_by_clients": answers.len(),
            "answers_accepted_after_the_receiver_saw_a_newer_epoch": late_answers,
            "late_answers_accepted_before_the_receiver_saw_the_successor": late_first,
            "late_answers_refused_by_the_receiver": refused,
            "stale_examples": &stale[..stale.len().min(5)],
            "releases_after_fence": after_fence,
            "sink_arrivals": arrivals.len(),
            "arrivals_without_release": unreleased,
            "arrivals_after_next_epoch_restore": arrived_after_successor,
            "fences": fence_reasons,
            "fences_leaving_bun_running": fences_leaving_bun,
            "executor_starts_ms": summary(&start_ms),
            "fetch_gate_wait_us": summary(&gate_wait_us),
            "bucket_failure_windows": windows,
            "fetches_released_at_once": { "n": fast, "repeating_a_released_id": fast_repeat, "within_2s_of_their_epochs_restore": fast_after_restore },
            "fetches_released_inside_bucket_failure_window": in_window.len(),
            "fetches_released_inside_bucket_failure_window_detail": in_window,
            "proxies": fleet.proxies.iter().map(|p| { let s = p.stats(); json!({ "connections": s.connections, "refused": s.refused, "cut_by_window": s.cut_by_window, "cut_by_crash": s.cut_by_crash }) }).collect::<Vec<_>>(),
        }),
        violations,
        released,
    )
}

/// Every write that was released (a response, a frame, a fetch) or
/// acknowledged must survive the loss of its owner: SIGKILL each node in
/// turn and check every cell on the survivor.
async fn takeover_check(
    fleet: &mut Fleet,
    released: &BTreeMap<String, BTreeSet<i64>>,
) -> Result<Value> {
    println!("== every released write survives a takeover");
    let mut rows = Vec::new();
    for victim in 0..fleet.nodes.len() {
        let killed = Instant::now();
        fleet.kill(victim).await;
        for (scope, ids) in released {
            if ids.is_empty() {
                continue;
            }
            let ids: Vec<i64> = ids.iter().copied().collect();
            let check = fleet
                .check_ids(
                    scope,
                    ids,
                    &format!("takeover from {}: {scope}", fleet.nodes[victim].name),
                )
                .await?;
            rows.push(
                json!({ "killed": fleet.nodes[victim].name, "scope": scope, "check": check }),
            );
        }
        let all_ms = ms(killed);
        println!(
            "  killed {}: {} cells checked in {all_ms:.0} ms",
            fleet.nodes[victim].name,
            released.len()
        );
        fleet.start(victim).await?;
    }
    Ok(json!({ "rows": rows }))
}

#[allow(clippy::too_many_arguments)]
async fn new_fleet(
    args: &Args,
    tag: &str,
    posture: &str,
    ports: u16,
    celld: &Path,
    app_dir: &Path,
    bundle_dir: &Path,
    endpoint: &str,
    esbuild: &Path,
    env: &[(&str, &str)],
) -> Result<Fleet> {
    let bucket = format!("cells-{tag}");
    let status = std::process::Command::new("curl")
        .args([
            "-sf",
            "-X",
            "PUT",
            "--aws-sigv4",
            "aws:amz:us-east-1:s3",
            "--user",
        ])
        .arg(format!("{ACCESS_KEY}:{SECRET_KEY}"))
        .arg(format!("{endpoint}/{bucket}"))
        .status()?;
    anyhow::ensure!(status.success(), "create bucket {bucket}");
    let deploy = std::process::Command::new(celld)
        .arg("deploy")
        .arg(app_dir.join("celld-node/app"))
        .args([
            "--bucket",
            &format!("s3://{bucket}"),
            "--endpoint",
            endpoint,
        ])
        .env("AWS_ACCESS_KEY_ID", ACCESS_KEY)
        .env("AWS_SECRET_ACCESS_KEY", SECRET_KEY)
        .env("AWS_REGION", "us-east-1")
        .env("CELLD_ESBUILD", esbuild)
        .output()?;
    anyhow::ensure!(
        deploy.status.success(),
        "celld deploy: {}",
        String::from_utf8_lossy(&deploy.stderr)
    );
    let store = AmazonS3Builder::new()
        .with_endpoint(endpoint)
        .with_allow_http(true)
        .with_bucket_name(&bucket)
        .with_access_key_id(ACCESS_KEY)
        .with_secret_access_key(SECRET_KEY)
        .with_region("us-east-1")
        .build()?;
    let upstream = endpoint.trim_start_matches("http://").to_string();
    let mut fleet = Fleet {
        celld: celld.to_path_buf(),
        bun: args.bun.clone(),
        app_dir: app_dir.to_path_buf(),
        bundle_dir: bundle_dir.to_path_buf(),
        dir: args.dir.clone(),
        tag: tag.to_string(),
        posture: posture.to_string(),
        bucket,
        store,
        proxies: vec![
            Proxy::start(upstream.clone()).await?,
            Proxy::start(upstream).await?,
        ],
        nodes: ["h1", "h2"]
            .iter()
            .enumerate()
            .map(|(i, name)| NodeProc {
                name: format!("{tag}-{name}"),
                public: ports + i as u16,
                internal: ports + 10 + i as u16,
                child: None,
                pid: 0,
                starts: 0,
                paused: false,
            })
            .collect(),
        sink: {
            // Spike 6: a slow webhook makes the cells' invocations overlap.
            let sink = Sink::start().await?;
            sink.set_delay_ms(webhook_delay_ms());
            sink
        },
        pool: Pool::default(),
        failures: Vec::new(),
        runs: Vec::new(),
        cells: BTreeSet::new(),
        env: env.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(),
    };
    fleet.start(0).await?;
    fleet.start(1).await?;
    Ok(fleet)
}

async fn finish(
    fleet: &mut Fleet,
    report: &mut serde_json::Map<String, Value>,
    takeover: bool,
) -> Result<()> {
    println!("== verification ({})", fleet.tag);
    let (verified, violations, mut released) = verify(fleet);
    for (scope, ids) in ACKED.lock().unwrap().iter() {
        if scope_of(scope).starts_with("ledger:") && fleet.cells.contains(scope) {
            released.entry(scope.clone()).or_default().extend(ids);
        }
    }
    released.retain(|scope, _| scope.starts_with("ledger:") && fleet.cells.contains(scope));
    for v in &violations {
        fleet.expect(false, v.clone());
    }
    println!(
        "  {} releases, {} epochs restored, {} after a later epoch's restore, {} after a fence, {} arrivals without release",
        verified["releases"], verified["epochs_restored"], verified["fetches_released_after_next_epoch_restore"],
        verified["releases_after_fence"], verified["arrivals_without_release"]
    );
    report.insert("verification".into(), verified);
    if takeover {
        let checked: usize = released.values().map(BTreeSet::len).sum();
        report.insert("takeover".into(), json!({ "released_or_acknowledged_ids": checked, "result": takeover_check(fleet, &released).await? }));
    }
    Ok(())
}

fn main() -> Result<()> {
    let args = parse_args()?;
    let exe = std::env::current_exe()?;
    let app_dir = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .canonicalize()?;
    let celld = exe.parent().context("exe dir")?.join("celld");
    anyhow::ensure!(
        celld.exists(),
        "{} is missing; build celld first",
        celld.display()
    );
    anyhow::ensure!(
        exe.parent().unwrap().join("libcellguard.so").exists(),
        "libcellguard.so is missing; build inkibra-cell-sqlite"
    );
    let _ = std::fs::remove_dir_all(&args.dir);
    std::fs::create_dir_all(&args.dir)?;
    let bundle_dir = args.dir.join("bundle");
    bundle(
        &args.bun,
        &[(
            app_dir.join("celld-node/__tests__/fixtures/resources.ts"),
            "resources.js",
        )],
        &bundle_dir,
    )?;
    let esbuild = match &args.esbuild {
        Some(path) => path.clone(),
        None => find_esbuild()?,
    };
    let environment = json!({
        "bun": command_output(args.bun.to_str().unwrap_or("bun"), &["--revision"]),
        "celld": command_output(celld.to_str().unwrap_or("celld"), &["--version"]),
        "minio": command_output(args.minio.to_str().unwrap_or("minio"), &["--version"]).lines().next().unwrap_or_default(),
        "kernel": command_output("uname", &["-r"]),
        "os": os_release(),
        "bubblewrap": command_output("bwrap", &["--version"]),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "celld_ttl_ms": ttl_ms(),
    });
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    let smoke = args.smoke;
    let wants = |name: &str| {
        args.only
            .as_ref()
            .is_none_or(|only| only.iter().any(|o| o == name))
    };
    let result = runtime.block_on(async {
        // MinIO, its bucket, and the deployment that names the cell classes.
        // `SPIKE_MINIO_PORT`: another run of the harness beside this one (spike 11).
        let minio_port: u16 = std::env::var("SPIKE_MINIO_PORT").ok().and_then(|v| v.parse().ok()).unwrap_or(19800);
        let endpoint = format!("http://127.0.0.1:{minio_port}");
        let minio_log = std::fs::File::create(args.dir.join("minio.log"))?;
        let mut minio = tokio::process::Command::new(&args.minio)
            .arg("server")
            .arg(args.dir.join("minio-data"))
            .args([
                "--address",
                &format!("127.0.0.1:{minio_port}"),
                "--console-address",
                "127.0.0.1:19801",
            ])
            .env("MINIO_ROOT_USER", ACCESS_KEY)
            .env("MINIO_ROOT_PASSWORD", SECRET_KEY)
            .stdout(minio_log.try_clone()?)
            .stderr(minio_log)
            .kill_on_drop(true)
            .spawn()
            .context("start minio")?;
        let pool = Pool::default();
        let started = Instant::now();
        while pool
            .get(
                &format!("127.0.0.1:{minio_port}/minio/health/live"),
                Duration::from_secs(1),
            )
            .await
            .is_err()
        {
            anyhow::ensure!(
                started.elapsed() < Duration::from_secs(30),
                "minio did not start"
            );
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let mut report = serde_json::Map::new();
        report.insert("environment".into(), environment);
        let mut failures = Vec::new();
        if ["forwarding", "moves", "kill", "pause", "cycles", "takeover"].iter().any(|s| wants(s)) {
            println!("== fleet posture (celld's default: a follower's log proves a write)");
            let mut fleet = new_fleet(
                &args,
                "fleet",
                "fleet",
                19810,
                &celld,
                &app_dir,
                &bundle_dir,
                &endpoint,
                &esbuild,
                &[],
            )
            .await?;
            let mut section = serde_json::Map::new();
            if wants("forwarding") {
                section.insert(
                    "forwarding".into(),
                    forwarding(&mut fleet, if smoke { 20 } else { 300 }).await?,
                );
            }
            if wants("moves") {
                println!("== planned moves (drain handoff) under load");
                section.insert(
                    "moves".into(),
                    moves(&mut fleet, "moves", if smoke { 2 } else { 20 }, 1_000_000).await?,
                );
            }
            if wants("kill") {
                println!("== node kills under load");
                section.insert(
                    "kill".into(),
                    kills(&mut fleet, "kills", if smoke { 3 } else { 24 }, 2_000_000).await?,
                );
            }
            if wants("pause") {
                println!("== paused owner (SIGSTOP past its lease)");
                section.insert(
                    "pause".into(),
                    pauses(&mut fleet, "pauses", if smoke { 2 } else { 12 }, 3_000_000).await?,
                );
            }
            if wants("cycles") {
                section.insert(
                    "cycles".into(),
                    cycles(&mut fleet, if smoke { 4 } else { 20 }).await?,
                );
            }
            finish(&mut fleet, &mut section, wants("takeover")).await?;
            fleet.shutdown().await;
            failures.extend(fleet.failures.clone());
            report.insert("fleet_posture".into(), Value::Object(section));
        }
        if wants("replication") {
            println!("== bucket posture: replication through a faulted bucket");
            let mut fleet = new_fleet(
                &args,
                "bucket",
                "bucket",
                19830,
                &celld,
                &app_dir,
                &bundle_dir,
                &endpoint,
                &esbuild,
                &[],
            )
            .await?;
            let mut section = serde_json::Map::new();
            for (k, (mode, faults)) in [
                ("healthy", Faults::default()),
                (
                    "delayed",
                    Faults {
                        delay_ms: 25,
                        ..Faults::default()
                    },
                ),
                (
                    "failing",
                    Faults {
                        failing: true,
                        ..Faults::default()
                    },
                ),
                (
                    "crashed",
                    Faults {
                        crash_rate: 0.35,
                        ..Faults::default()
                    },
                ),
            ]
            .into_iter()
            .enumerate()
            {
                println!("== bucket {mode}");
                fleet.set_faults(faults);
                let base = 4_000_000 + 1_000_000 * k as i64 * 2;
                let moved = moves(
                    &mut fleet,
                    &format!("{mode}-moves"),
                    if smoke { 1 } else { 6 },
                    base,
                )
                .await?;
                let killed = kills(
                    &mut fleet,
                    &format!("{mode}-kills"),
                    if smoke { 1 } else { 6 },
                    base + 1_000_000,
                )
                .await?;
                fleet.set_faults(Faults::default());
                section.insert(
                    mode.into(),
                    json!({ "faults": faults, "moves": moved, "kills": killed }),
                );
            }
            finish(&mut fleet, &mut section, wants("takeover")).await?;
            fleet.shutdown().await;
            failures.extend(fleet.failures.clone());
            report.insert("bucket_posture".into(), Value::Object(section));
        }
        // Spike 10: 100 cells per executor process, the bytecode executor,
        // and the sharing policy; the knobs a test needs to see the policy
        // act within a phase (see executor/src/policy.rs for the defaults).
        let cells_per_executor = std::env::var("SPIKE_CELLS_PER_EXECUTOR").unwrap_or_else(|_| "100".into());
        let shared: Vec<(&str, &str)> = vec![
            ("INKIBRA_CELL_CELLS_PER_EXECUTOR", cells_per_executor.as_str()),
            ("INKIBRA_CELL_BYTECODE", "1"),
        ];
        if wants("noisy") {
            let mut env = shared.clone();
            env.extend([
                ("INKIBRA_CELL_PROC_HEAP_SOFT_MIB", "512"),
                ("INKIBRA_CELL_CELL_CPU_EVICT_S", "10"),
                // Spike 10's tight values, which spike 13 made opt-in (the
                // defaults now follow a Durable Object's limits).
                ("INKIBRA_CELL_CELL_CPU_SOFT", "0.5"),
                ("INKIBRA_CELL_CELL_CPU_THROTTLE", "0.2"),
                ("INKIBRA_CELL_STALL_MS", "3000"),
                ("CELLD_ALARM_DEADLINE_MS", "15000"),
            ]);
            let mut fleet = new_fleet(&args, "noisy", "fleet", 19850, &celld, &app_dir, &bundle_dir, &endpoint, &esbuild, &env).await?;
            let mut section = serde_json::Map::new();
            section.insert("noisy_neighbours".into(), noisy::noisy(&mut fleet, smoke).await?);
            fleet.shutdown().await;
            failures.extend(fleet.failures.clone());
            report.insert("noisy".into(), Value::Object(section));
        }
        if wants("evictions") {
            let mut env = shared.clone();
            env.push(("CELLD_IDLE_EVICT_S", "5"));
            // SAFETY: before any thread of the harness reads it (noisy.rs's idle wait).
            std::env::set_var("CELLD_IDLE_EVICT_S", "5");
            let mut fleet = new_fleet(&args, "evict", "fleet", 19870, &celld, &app_dir, &bundle_dir, &endpoint, &esbuild, &env).await?;
            let mut section = serde_json::Map::new();
            section.insert("round_trips".into(), noisy::evictions(&mut fleet, smoke).await?);
            finish(&mut fleet, &mut section, true).await?;
            fleet.shutdown().await;
            failures.extend(fleet.failures.clone());
            report.insert("evictions".into(), Value::Object(section));
        }
        // Spike 11: the native API, two deployments (native.rs).
        if wants("native") {
            let section = native::native(&args, &celld, &app_dir, &endpoint, &esbuild, smoke, &mut failures).await?;
            report.insert("native".into(), section);
        }
        let _ = minio.kill().await;
        report.insert("failures".into(), json!(failures));
        anyhow::Ok((Value::Object(report), failures))
    });
    let (report, failures) = result?;
    if let Some(out) = &args.out {
        std::fs::write(out, serde_json::to_string_pretty(&report)? + "\n")?;
        println!("wrote {}", out.display());
    }
    if failures.is_empty() {
        println!("PASS");
        Ok(())
    } else {
        println!(
            "FAIL: {} checks did not hold (run directory kept: {})",
            failures.len(),
            args.dir.display()
        );
        for f in &failures {
            println!("  - {f}");
        }
        std::process::exit(1);
    }
}

/// How long the sink takes to answer (`INKIBRA_CELL_WEBHOOK_DELAY_MS`,
/// default 50 ms): spike 6 runs this suite with a slow webhook so a cell's
/// invocations interleave while hosts fail.
fn webhook_delay_ms() -> u64 {
    std::env::var("INKIBRA_CELL_WEBHOOK_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(50)
}
