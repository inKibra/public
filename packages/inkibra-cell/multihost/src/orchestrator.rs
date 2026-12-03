//! The harness: starts two node processes on one bucket, drives load
//! through both ingresses, moves, kills and pauses nodes, injects
//! replication faults, then checks every release and every acknowledged
//! write against the bucket.

use crate::bucket::{Bucket, Owner};
use crate::wire::{Pool, PostError};
use anyhow::{bail, Context, Result};
use inkibra_cell_executor::host::{CellRef, ErrorCode, WireError};
use inkibra_cell_executor::sink::Sink;
use inkibra_cell_executor::{bundle, command_output, now_us, os_release, verify};
use inkibra_cell_sqlite::stats::summary;
use rand::Rng;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

pub struct Args {
    bun: PathBuf,
    dir: PathBuf,
    out: Option<PathBuf>,
    smoke: bool,
    only: Option<Vec<String>>,
}

pub fn parse_args(mut it: impl Iterator<Item = String>) -> Result<Args> {
    let mut args = Args {
        bun: PathBuf::from("bun"),
        dir: std::env::temp_dir().join(format!("inkibra-cell-multihost-{}", std::process::id())),
        out: None,
        smoke: false,
        only: None,
    };
    while let Some(arg) = it.next() {
        let mut value = || it.next().with_context(|| format!("{arg} needs a value"));
        match arg.as_str() {
            "run" => {}
            "--bun" => args.bun = PathBuf::from(value()?),
            "--dir" => args.dir = PathBuf::from(value()?),
            "--out" => args.out = Some(PathBuf::from(value()?)),
            "--smoke" => args.smoke = true,
            "--only" => args.only = Some(value()?.split(',').map(str::to_string).collect()),
            other => bail!("unknown argument {other}"),
        }
    }
    if args.bun == Path::new("bun") {
        if let Some(found) = std::env::var_os("PATH").and_then(|p| {
            std::env::split_paths(&p)
                .map(|d| d.join("bun"))
                .find(|p| p.is_file())
        }) {
            args.bun = found;
        }
    }
    args.bun = args
        .bun
        .canonicalize()
        .with_context(|| format!("bun at {}", args.bun.display()))?;
    Ok(args)
}

/// The hosts' lease TTL: 2 s (spike 3), or `SPIKE_TTL_MS` (spike 11 ran
/// with 10 s on a machine other workspaces loaded to 20–30).
fn ttl_ms() -> u64 {
    std::env::var("SPIKE_TTL_MS").ok().and_then(|v| v.parse().ok()).unwrap_or(2000)
}

fn ms(t: Instant) -> f64 {
    (t.elapsed().as_secs_f64() * 1e5).round() / 100.0
}

fn err(code: ErrorCode, message: impl Into<String>) -> WireError {
    WireError::new(code, message)
}

// ---- the fleet ------------------------------------------------------------

struct NodeProc {
    name: String,
    port: u16,
    child: Option<tokio::process::Child>,
    pid: i32,
    session: String,
    starts: u32,
    paused: bool,
}

pub struct Fleet {
    exe: PathBuf,
    bun: PathBuf,
    bundle_dir: PathBuf,
    dir: PathBuf,
    tag: String,
    pub bucket: Bucket,
    no_authority: bool,
    nodes: Vec<NodeProc>,
    pub sink: Sink,
    pool: Pool,
    pub failures: Vec<String>,
    /// Every run directory a node process used (their logs are read at the end).
    pub runs: Vec<PathBuf>,
    pub cells: BTreeSet<String>,
    /// The replication faults in force, per cell.
    faults: BTreeMap<String, (CellRef, Value)>,
}

impl Fleet {
    fn expect(&mut self, ok: bool, what: impl Into<String>) -> bool {
        if !ok {
            let what = what.into();
            // The ablation fleet runs without the checks: what it finds is
            // the harness detecting the violation, not a failure.
            eprintln!(
                "  {} {what}",
                if self.no_authority {
                    "DETECTED"
                } else {
                    "FAIL"
                }
            );
            self.failures.push(what);
        }
        ok
    }

    fn addr(&self, i: usize) -> String {
        format!("127.0.0.1:{}", self.nodes[i].port)
    }

    fn addrs(&self) -> Vec<String> {
        (0..self.nodes.len()).map(|i| self.addr(i)).collect()
    }

    async fn start(&mut self, i: usize) -> Result<()> {
        let node = &mut self.nodes[i];
        node.starts += 1;
        let run = self
            .dir
            .join(format!("{}-{}-{}", self.tag, node.name, node.starts));
        std::fs::create_dir_all(&run)?;
        let log = std::fs::File::create(run.join("node.log"))?;
        let mut command = tokio::process::Command::new(&self.exe);
        command
            .arg("host")
            .args(["--name", &node.name, "--port", &node.port.to_string()])
            .arg("--bucket")
            .arg(&self.bucket.root)
            .arg("--run")
            .arg(&run)
            .arg("--bun")
            .arg(&self.bun)
            .arg("--bundle")
            .arg(&self.bundle_dir)
            .args(["--ttl-ms", &ttl_ms().to_string()])
            .stdin(std::process::Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .kill_on_drop(true);
        if self.no_authority {
            command.arg("--no-authority");
        }
        let child = command.spawn()?;
        node.pid = child.id().context("node pid")? as i32;
        node.child = Some(child);
        node.paused = false;
        let ready = run.join("ready.json");
        let started = Instant::now();
        loop {
            if let Ok(text) = std::fs::read_to_string(&ready) {
                if let Ok(value) = serde_json::from_str::<Value>(&text) {
                    node.session = value["session"].as_str().unwrap_or_default().to_string();
                    break;
                }
            }
            if started.elapsed() > Duration::from_secs(40) {
                bail!("node {} did not start; see {}", node.name, run.display());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        self.runs.push(run);
        // A restarted node keeps the replication faults the scenario set.
        for (target, faults) in self.faults.values() {
            let body = json!({ "target": target, "faults": faults });
            self.post(i, "/admin/faults", body, Duration::from_secs(2))
                .await
                .map_err(|e| anyhow::anyhow!("faults after restart: {e:?}"))?;
        }
        Ok(())
    }

    async fn kill(&mut self, i: usize) {
        let node = &mut self.nodes[i];
        // SAFETY: signalling our own child.
        unsafe { libc::kill(node.pid, libc::SIGKILL) };
        if let Some(mut child) = node.child.take() {
            let _ = child.wait().await;
        }
    }

    fn pause(&mut self, i: usize) {
        // SAFETY: signalling our own child.
        unsafe { libc::kill(self.nodes[i].pid, libc::SIGSTOP) };
        self.nodes[i].paused = true;
    }

    fn resume(&mut self, i: usize) {
        // SAFETY: signalling our own child.
        unsafe { libc::kill(self.nodes[i].pid, libc::SIGCONT) };
        self.nodes[i].paused = false;
    }

    async fn shutdown(&mut self) {
        for i in 0..self.nodes.len() {
            if self.nodes[i].paused {
                self.resume(i);
            }
            self.kill(i).await;
        }
    }

    fn owner(&self, target: &CellRef) -> Option<(usize, Owner)> {
        let (owner, _) = self
            .bucket
            .get::<Owner>(&Bucket::owner_key(&target.id().replace('/', "-")))
            .ok()??;
        let name = owner.node.split('.').next()?.to_string();
        let i = self.nodes.iter().position(|n| n.name == name)?;
        Some((i, owner))
    }

    async fn post(
        &self,
        i: usize,
        path: &str,
        body: Value,
        timeout: Duration,
    ) -> Result<Value, WireError> {
        post(&self.pool, &self.addr(i), path, body, timeout).await
    }

    async fn call(
        &self,
        i: usize,
        target: &CellRef,
        method: &str,
        args: Value,
    ) -> Result<Value, WireError> {
        call(
            &self.pool,
            &self.addr(i),
            target,
            method,
            args,
            Duration::from_secs(4),
        )
        .await
    }

    /// Calls until one succeeds (through either node), or 15 s pass.
    async fn call_until(
        &self,
        target: &CellRef,
        method: &str,
        args: Value,
    ) -> Result<(Value, usize), WireError> {
        let started = Instant::now();
        let mut k = 0;
        loop {
            let i = k % self.nodes.len();
            k += 1;
            if !self.nodes[i].paused && self.nodes[i].child.is_some() {
                match self.call(i, target, method, args.clone()).await {
                    Ok(v) => return Ok((v, k)),
                    Err(e) if started.elapsed() > Duration::from_secs(15) => return Err(e),
                    Err(_) => {}
                }
            }
            tokio::time::sleep(Duration::from_millis(15)).await;
        }
    }

    async fn handoff(&self, from: usize, to: usize, target: &CellRef) -> Result<Value, WireError> {
        let body = json!({ "target": target, "to": self.addr(to) });
        let reply = self
            .post(from, "/admin/handoff", body, Duration::from_secs(12))
            .await?;
        if reply["ok"] == json!(true) {
            Ok(reply["report"].clone())
        } else {
            Err(serde_json::from_value(reply["error"].clone())
                .unwrap_or_else(|_| err(ErrorCode::Application, reply.to_string())))
        }
    }

    async fn set_faults(&mut self, target: &CellRef, faults: Value) {
        if faults == json!({}) {
            self.faults.remove(&target.id());
        } else {
            self.faults
                .insert(target.id(), (target.clone(), faults.clone()));
        }
        for i in 0..self.nodes.len() {
            let _ = self
                .post(
                    i,
                    "/admin/faults",
                    json!({ "target": target, "faults": faults }),
                    Duration::from_secs(2),
                )
                .await;
        }
    }

    /// Every write acknowledged so far must be in the owner's database.
    async fn check_acked(&mut self, load: &Load, label: &str) -> Result<Value> {
        let ids: Vec<i64> = load.acked_ids().into_iter().collect();
        let started = Instant::now();
        let (reply, attempts) = self
            .call_until(&load.target, "missing", json!([ids]))
            .await
            .map_err(|e| anyhow::anyhow!("{label}: missing() never succeeded: {e:?}"))?;
        let missing: Vec<i64> =
            serde_json::from_value(reply["invoked"]["value"].clone()).unwrap_or_default();
        self.expect(
            missing.is_empty(),
            format!("{label}: acknowledged writes missing on the owner: {missing:?}"),
        );
        Ok(json!({
            "checked": ids.len(), "missing": missing, "attempts": attempts,
            "ms": ms(started), "served_epoch": reply["invoked"]["epoch"], "served_by": reply["invoked"]["node"],
        }))
    }
}

async fn post(
    pool: &Pool,
    addr: &str,
    path: &str,
    body: Value,
    timeout: Duration,
) -> Result<Value, WireError> {
    pool.post(addr, path, &body, &[], timeout)
        .await
        .map_err(|e| match e {
            PostError::NeverConnected(m) => err(ErrorCode::Unavailable, m),
            PostError::Ambiguous(m) => err(ErrorCode::UnknownOutcome, m),
        })
}

async fn call(
    pool: &Pool,
    addr: &str,
    target: &CellRef,
    method: &str,
    args: Value,
    timeout: Duration,
) -> Result<Value, WireError> {
    let reply = post(
        pool,
        addr,
        "/call",
        json!({ "target": target, "method": method, "args": args }),
        timeout,
    )
    .await?;
    if reply["ok"] == json!(true) {
        Ok(reply)
    } else {
        Err(serde_json::from_value(reply["error"].clone())
            .unwrap_or_else(|_| err(ErrorCode::Application, reply.to_string())))
    }
}

// ---- load -------------------------------------------------------------------

/// Clients writing to one cell through both ingresses. Each operation has
/// its own ids; a failed attempt is retried (every write is idempotent by
/// id) until it succeeds. Only an operation whose reply arrived counts as
/// acknowledged.
pub struct Load {
    target: CellRef,
    acked: Mutex<BTreeMap<i64, f64>>,
    errors: Mutex<BTreeMap<String, u64>>,
    gave_up: Mutex<Vec<Value>>,
    stop: AtomicBool,
    next: AtomicI64,
    base: i64,
    ops: AtomicU64,
    retried_ops: AtomicU64,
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
            "operations_that_retried": self.retried_ops.load(Ordering::SeqCst),
            "forwarded": self.forwarded.load(Ordering::SeqCst),
            "errors_seen_by_callers": *self.errors.lock().unwrap(),
            "gave_up": *self.gave_up.lock().unwrap(),
            "latency_us": summary(&self.latency_us.lock().unwrap()),
        })
    }
}

fn start_load(
    fleet: &Fleet,
    target: &CellRef,
    base: i64,
    workers: usize,
    timeout: Duration,
) -> (Arc<Load>, Vec<tokio::task::JoinHandle<()>>) {
    let load = Arc::new(Load {
        target: target.clone(),
        acked: Mutex::new(BTreeMap::new()),
        errors: Mutex::new(BTreeMap::new()),
        gave_up: Mutex::new(Vec::new()),
        stop: AtomicBool::new(false),
        next: AtomicI64::new(0),
        base,
        ops: AtomicU64::new(0),
        retried_ops: AtomicU64::new(0),
        forwarded: AtomicU64::new(0),
        latency_us: Mutex::new(Vec::new()),
    });
    let addrs = fleet.addrs();
    let sink = fleet.sink.url.clone();
    let handles = (0..workers)
        .map(|_| {
            let load = load.clone();
            let addrs = addrs.clone();
            let sink = sink.clone();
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
                        let addr = &addrs[(n as usize + attempt) % addrs.len()];
                        match call(&pool, addr, &load.target, method, args.clone(), timeout).await {
                            Ok(reply) => {
                                let frames =
                                    reply["invoked"]["frames"].as_array().map_or(0, Vec::len);
                                if method == "stream" && frames != 3 {
                                    load.gave_up.lock().unwrap().push(
                                        json!({ "id": id, "error": "stream without its 3 frames" }),
                                    );
                                    break;
                                }
                                if reply["forwarded"] == json!(true) {
                                    load.forwarded.fetch_add(1, Ordering::SeqCst);
                                }
                                let t = now_us();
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
                                    load.retried_ops.fetch_add(1, Ordering::SeqCst);
                                }
                                break;
                            }
                            Err(error) => {
                                *load
                                    .errors
                                    .lock()
                                    .unwrap()
                                    .entry(error.code.as_str().to_string())
                                    .or_default() += 1;
                                attempt += 1;
                                if started.elapsed() > Duration::from_secs(25) {
                                    load.gave_up
                                        .lock()
                                        .unwrap()
                                        .push(json!({ "id": id, "error": error }));
                                    break;
                                }
                                tokio::time::sleep(Duration::from_millis(15)).await;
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
    let report = load.report();
    ACKED
        .lock()
        .unwrap()
        .entry(load.target.id())
        .or_default()
        .extend(load.acked_ids());
    let gave_up = load.gave_up.lock().unwrap().len();
    fleet.expect(
        gave_up == 0,
        format!("{label}: {gave_up} operations never succeeded"),
    );
    report
}

async fn place(fleet: &mut Fleet, i: usize, target: &CellRef) -> Result<()> {
    fleet.cells.insert(target.id());
    let started = Instant::now();
    loop {
        match fleet
            .call(
                i,
                target,
                if target.cell == "ledger" {
                    "count"
                } else {
                    "ping"
                },
                json!([]),
            )
            .await
        {
            Ok(reply) if reply["forwarded"] == json!(false) => return Ok(()),
            Ok(_) => bail!("{} is already owned elsewhere", target.id()),
            Err(e) if started.elapsed() > Duration::from_secs(20) => {
                bail!("place {}: {e:?}", target.id())
            }
            Err(_) => tokio::time::sleep(Duration::from_millis(50)).await,
        }
    }
}

// ---- 2. call forwarding --------------------------------------------------------

async fn forwarding(fleet: &mut Fleet, n: usize) -> Result<Value> {
    println!("== call forwarding");
    let target = CellRef::new("ledger", "forwarding");
    place(fleet, 0, &target).await?;
    let mut report = serde_json::Map::new();
    let mut next_id = 1_000_000_000i64;
    for method in ["count", "put"] {
        let mut local = Vec::new();
        let mut forwarded = Vec::new();
        for k in 0..2 * n + 20 {
            let via = k % 2;
            let args = if method == "put" {
                next_id += 1;
                json!([next_id])
            } else {
                json!([])
            };
            let started = Instant::now();
            let reply = fleet
                .call(via, &target, method, args)
                .await
                .map_err(|e| anyhow::anyhow!("forwarding {method}: {e:?}"))?;
            let us = started.elapsed().as_secs_f64() * 1e6;
            let was_forwarded = reply["forwarded"] == json!(true);
            fleet.expect(
                was_forwarded == (via == 1),
                format!("forwarding: a call via node {via} forwarded={was_forwarded}"),
            );
            if k >= 20 {
                if via == 0 {
                    local.push(us)
                } else {
                    forwarded.push(us)
                }
            }
        }
        let median = |v: &[f64]| {
            let mut s = v.to_vec();
            s.sort_by(|a, b| a.total_cmp(b));
            s[s.len() / 2]
        };
        let added = median(&forwarded) - median(&local);
        println!(
            "  [{method}] local p50 {:.0} µs, forwarded p50 {:.0} µs, added {:.0} µs",
            median(&local),
            median(&forwarded),
            added
        );
        report.insert(method.into(), json!({
            "local_us": summary(&local), "forwarded_us": summary(&forwarded), "added_p50_us": added,
        }));
    }
    Ok(Value::Object(report))
}

// ---- 1, 3, 4. moves, kills and pauses under load -------------------------------

async fn handoffs(
    fleet: &mut Fleet,
    key: &str,
    moves: usize,
    base: i64,
    faults: Option<Value>,
) -> Result<Value> {
    let target = CellRef::new("ledger", key);
    if let Some(faults) = &faults {
        fleet.set_faults(&target, faults.clone()).await;
    }
    place(fleet, 0, &target).await?;
    let (load, handles) = start_load(fleet, &target, base, 3, Duration::from_secs(3));
    let mut per_move = Vec::new();
    let mut total_ms = Vec::new();
    let mut first_call_ms = Vec::new();
    let mut failed_moves = Vec::new();
    for m in 0..moves {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(120..350),
        ))
        .await;
        let Some((from, owner)) = fleet.owner(&target) else {
            bail!("{key}: no owner");
        };
        let to = 1 - from;
        let started = Instant::now();
        match fleet.handoff(from, to, &target).await {
            Ok(report) => {
                total_ms.push(ms(started));
                let check = fleet.check_acked(&load, &format!("{key} move {m}")).await?;
                first_call_ms.push(check["ms"].as_f64().unwrap_or(0.0));
                let adopted_epoch = report["adopted"]["epoch"].as_u64();
                fleet.expect(
                    adopted_epoch == Some(owner.epoch + 1),
                    format!(
                        "{key} move {m}: adopted at epoch {adopted_epoch:?}, expected {}",
                        owner.epoch + 1
                    ),
                );
                per_move.push(json!({ "from": owner, "report": report, "check": check }));
            }
            Err(error) => failed_moves.push(json!({ "move": m, "error": error })),
        }
    }
    let load_report = stop_load(fleet, &load, handles, key).await;
    let after = fleet.check_acked(&load, &format!("{key} end")).await?;
    let moved = total_ms.len();
    println!(
        "  [{key}] {moved}/{moves} moves, move p50 {:.1} ms, first call after p50 {:.1} ms, {} acked ids, errors {}",
        summary_p50(&total_ms), summary_p50(&first_call_ms), after["checked"], load_report["errors_seen_by_callers"]
    );
    if faults.is_some() {
        fleet.set_faults(&target, json!({})).await;
    }
    Ok(json!({
        "moves": moves, "completed": moved, "failed_moves": failed_moves,
        "move_ms": summary(&total_ms), "first_call_after_move_ms": summary(&first_call_ms),
        "load": load_report, "final_check": after,
        "moves_detail": if per_move.len() > 8 { json!(per_move[..8]) } else { json!(per_move) },
    }))
}

fn summary_p50(v: &[f64]) -> f64 {
    summary(v)["p50"].as_f64().unwrap_or(0.0)
}

async fn kills(
    fleet: &mut Fleet,
    key: &str,
    kills: usize,
    base: i64,
    faults: Option<Value>,
) -> Result<Value> {
    let target = CellRef::new("ledger", key);
    if let Some(faults) = &faults {
        fleet.set_faults(&target, faults.clone()).await;
    }
    place(fleet, 0, &target).await?;
    let (load, handles) = start_load(fleet, &target, base, 3, Duration::from_secs(3));
    let mut rows = Vec::new();
    let mut recovery = BTreeMap::<&str, Vec<f64>>::new();
    for k in 0..kills {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(200..900),
        ))
        .await;
        let Some((owner, record)) = fleet.owner(&target) else {
            bail!("{key}: no owner")
        };
        let other = 1 - owner;
        let (mode, victim) = match k % 3 {
            0 => ("owner, steady state", owner),
            1 => ("owner, during a planned move", owner),
            _ => ("successor, during a planned move", other),
        };
        let mut move_task = None;
        let offset_ms = rand::thread_rng().gen_range(0..40);
        if k % 3 != 0 {
            let pool = fleet.pool.clone();
            let from = fleet.addr(owner);
            let body = json!({ "target": target, "to": fleet.addr(other) });
            move_task = Some(tokio::spawn(async move {
                post(
                    &pool,
                    &from,
                    "/admin/handoff",
                    body,
                    Duration::from_secs(12),
                )
                .await
            }));
            tokio::time::sleep(Duration::from_millis(offset_ms)).await;
        }
        let killed_at = Instant::now();
        fleet.kill(victim).await;
        let check = fleet
            .check_acked(&load, &format!("{key} kill {k} ({mode})"))
            .await?;
        let recovered_ms = ms(killed_at);
        recovery.entry(mode).or_default().push(recovered_ms);
        let moved = match move_task {
            Some(task) => match task.await {
                Ok(Ok(v)) => json!({ "ok": v["ok"], "error": v["error"] }),
                Ok(Err(e)) => json!({ "ok": false, "error": e }),
                Err(_) => Value::Null,
            },
            None => Value::Null,
        };
        let new_owner = fleet.owner(&target).map(|(_, o)| o);
        fleet.start(victim).await?;
        rows.push(json!({
            "mode": mode, "offset_ms": if k % 3 == 0 { Value::Null } else { json!(offset_ms) },
            "before": record, "after": new_owner, "recovered_ms": recovered_ms, "move": moved, "check": check,
        }));
    }
    let load_report = stop_load(fleet, &load, handles, key).await;
    let after = fleet.check_acked(&load, &format!("{key} end")).await?;
    println!(
        "  [{key}] {kills} kills, recovery p50 {:?} ms, {} acked ids, errors {}",
        recovery
            .iter()
            .map(|(m, v)| (m.to_string(), summary_p50(v)))
            .collect::<Vec<_>>(),
        after["checked"],
        load_report["errors_seen_by_callers"]
    );
    if faults.is_some() {
        fleet.set_faults(&target, json!({})).await;
    }
    Ok(json!({
        "kills": kills,
        "recovery_ms_by_mode": recovery.iter().map(|(m, v)| (m.to_string(), summary(v))).collect::<serde_json::Map<_, _>>(),
        "load": load_report, "final_check": after, "rows": rows,
    }))
}

async fn pauses(fleet: &mut Fleet, key: &str, pauses: usize, base: i64) -> Result<Value> {
    let target = CellRef::new("ledger", key);
    // Slow replication keeps outputs waiting in the gate when the pause lands.
    fleet.set_faults(&target, json!({ "delay_ms": 40 })).await;
    place(fleet, 0, &target).await?;
    // Callers wait out the pause, so a call held by the paused owner
    // learns what happened to it when the owner runs again.
    let (load, handles) = start_load(fleet, &target, base, 3, Duration::from_secs(8));
    let mut rows = Vec::new();
    let mut seize_ms = Vec::new();
    for p in 0..pauses {
        tokio::time::sleep(Duration::from_millis(
            rand::thread_rng().gen_range(300..800),
        ))
        .await;
        let Some((owner, record)) = fleet.owner(&target) else {
            bail!("{key}: no owner")
        };
        let paused_at = Instant::now();
        fleet.pause(owner);
        // Wait for the survivor to seize the cell (after the lease expires).
        // Ownership moves on demand: a caller of the survivor drives it.
        let mut seized = None;
        let survivor = 1 - owner;
        while paused_at.elapsed() < Duration::from_secs(8) {
            if let Some((_, now)) = fleet.owner(&target) {
                if now.epoch > record.epoch {
                    seized = Some(now);
                    break;
                }
            }
            let _ = call(
                &fleet.pool,
                &fleet.addr(survivor),
                &target,
                "count",
                json!([]),
                Duration::from_millis(600),
            )
            .await;
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        let seized_after = ms(paused_at);
        seize_ms.push(seized_after);
        // Keep the old owner stopped a little longer, then let it run on.
        tokio::time::sleep(Duration::from_millis(rand::thread_rng().gen_range(0..300))).await;
        fleet.resume(owner);
        tokio::time::sleep(Duration::from_millis(400)).await;
        let check = fleet
            .check_acked(&load, &format!("{key} pause {p}"))
            .await?;
        if !fleet.no_authority {
            fleet.expect(
                seized.is_some(),
                format!("{key} pause {p}: nobody seized the cell"),
            );
        }
        rows.push(json!({ "before": record, "after": seized, "seized_after_ms": seized_after, "check": check }));
    }
    let load_report = stop_load(fleet, &load, handles, key).await;
    let after = fleet.check_acked(&load, &format!("{key} end")).await?;
    println!(
        "  [{key}] {pauses} pauses, seized after p50 {:.0} ms, {} acked ids, errors {}",
        summary_p50(&seize_ms),
        after["checked"],
        load_report["errors_seen_by_callers"]
    );
    fleet.set_faults(&target, json!({})).await;
    Ok(
        json!({ "pauses": pauses, "seized_after_ms": summary(&seize_ms), "load": load_report, "final_check": after, "rows": rows }),
    )
}

// ---- 5. call cycles across hosts -------------------------------------------------

async fn cycles(fleet: &mut Fleet, n: usize) -> Result<Value> {
    println!("== call cycles across hosts");
    let a = CellRef::new("alpha", "a");
    let b = CellRef::new("beta", "b");
    let c = CellRef::new("gamma", "c");
    place(fleet, 0, &a).await?;
    fleet.cells.insert(b.id());
    fleet.cells.insert(c.id());
    fleet
        .call(1, &b, "leaf", json!([]))
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    fleet
        .call(0, &c, "viaBeta", json!([]))
        .await
        .map_err(|e| anyhow::anyhow!("{e:?}"))?;
    let placement = json!({
        "alpha/a": fleet.owner(&a).map(|(i, _)| fleet.nodes[i].name.clone()),
        "beta/b": fleet.owner(&b).map(|(i, _)| fleet.nodes[i].name.clone()),
        "gamma/c": fleet.owner(&c).map(|(i, _)| fleet.nodes[i].name.clone()),
    });
    let mut report = serde_json::Map::new();
    report.insert("placement".into(), placement);
    for (method, path, expect_cycle) in [
        ("cycle", "alpha(h1) -> beta(h2) -> alpha(h1)", true),
        (
            "longCycle",
            "alpha(h1) -> beta(h2) -> gamma(h1) -> alpha(h1)",
            true,
        ),
        ("self", "alpha(h1) -> alpha(h1)", true),
        (
            "diamond",
            "alpha(h1) -> beta(h2); alpha(h1) -> gamma(h1) -> beta(h2)",
            false,
        ),
    ] {
        let mut codes = BTreeMap::<String, u64>::new();
        let mut inner_ms = Vec::new();
        let mut total_ms = Vec::new();
        for k in 0..n {
            let via = k % 2;
            let started = Instant::now();
            let reply = fleet
                .call(via, &a, method, json!([]))
                .await
                .map_err(|e| anyhow::anyhow!("{method}: {e:?}"))?;
            total_ms.push(ms(started));
            let value = &reply["invoked"]["value"];
            let outcomes: Vec<Value> = if method == "diamond" {
                value.as_array().cloned().unwrap_or_default()
            } else {
                vec![value.clone()]
            };
            for outcome in outcomes {
                let code = if outcome["ok"] == json!(true) {
                    "ok".to_string()
                } else {
                    outcome["code"].as_str().unwrap_or("?").to_string()
                };
                *codes.entry(code).or_default() += 1;
                inner_ms.push(outcome["ms"].as_f64().unwrap_or(0.0));
            }
        }
        let held = if expect_cycle {
            codes.get("CALL_CYCLE") == Some(&(n as u64)) && codes.len() == 1
        } else {
            codes.get("ok") == Some(&(2 * n as u64)) && codes.len() == 1
        };
        fleet.expect(held, format!("cycles {method}: {codes:?}"));
        println!(
            "  [{method}] {path}: {codes:?}, caller saw it after p50 {:.2} ms",
            summary_p50(&inner_ms)
        );
        report.insert(method.into(), json!({
            "path": path, "codes": codes, "caller_ms": summary(&inner_ms), "client_round_trip_ms": summary(&total_ms),
        }));
    }
    Ok(Value::Object(report))
}

// ---- verification -------------------------------------------------------------

#[derive(Deserialize, Clone)]
struct Rel {
    seq: u64,
    executor: u64,
    cell: String,
    kind: String,
    txid: u64,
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

/// Checks every release every node made against the bucket and the
/// ownership history. Returns the report and the violations found.
fn verify_fleet(fleet: &Fleet, scratch: &Path) -> Result<(Value, Vec<String>)> {
    let mut violations = Vec::new();
    let mut releases: Vec<Rel> = Vec::new();
    let mut events: Vec<Value> = Vec::new();
    for run in &fleet.runs {
        releases.extend(read_jsonl::<Rel>(&run.join("releases.jsonl")));
        events.extend(read_jsonl::<Value>(&run.join("events.jsonl")));
    }
    let ev = |t: &'static str| events.iter().filter(move |e| e["t"] == t);

    // Ownership history: one claimer per (cell, epoch), epochs in time order.
    let mut claims: BTreeMap<(String, u64), (String, f64)> = BTreeMap::new();
    let mut duplicate_claims = 0;
    for e in ev("claim") {
        let key = (
            e["cell"].as_str().unwrap_or_default().to_string(),
            e["epoch"].as_u64().unwrap_or(0),
        );
        let value = (
            e["session"].as_str().unwrap_or_default().to_string(),
            e["claim_us"].as_f64().unwrap_or(0.0),
        );
        if claims.insert(key.clone(), value).is_some() {
            duplicate_claims += 1;
            violations.push(format!("epoch {} of {} was claimed twice", key.1, key.0));
        }
    }
    let mut out_of_order = 0;
    let mut by_cell: BTreeMap<&str, Vec<(u64, f64)>> = BTreeMap::new();
    for ((cell, epoch), (_, t)) in &claims {
        by_cell.entry(cell).or_default().push((*epoch, *t));
    }
    for (cell, list) in &by_cell {
        for pair in list.windows(2) {
            if pair[1].1 <= pair[0].1 {
                out_of_order += 1;
                violations.push(format!(
                    "{cell}: epoch {} claimed before epoch {}",
                    pair[1].0, pair[0].0
                ));
            }
        }
    }
    // A seizure (the prior owner did not release) waits until the prior
    // session's authority has ended, as its own lease renewals bound it.
    let mut authority_until: HashMap<String, f64> = HashMap::new();
    for e in ev("lease") {
        let until = e["authority_until_us"].as_f64().unwrap_or(0.0);
        let entry = authority_until
            .entry(e["session"].as_str().unwrap_or_default().into())
            .or_insert(0.0);
        *entry = entry.max(until);
    }
    let mut seizures = 0;
    let mut overlapping_authority = Vec::new();
    for e in ev("claim") {
        let Some(prior) = e["prior"]["node"].as_str() else {
            continue;
        };
        if prior.is_empty() || Some(prior) == e["session"].as_str() {
            continue;
        }
        seizures += 1;
        let claim_us = e["claim_us"].as_f64().unwrap_or(0.0);
        if let Some(until) = authority_until.get(prior) {
            if *until >= claim_us {
                overlapping_authority.push(json!({ "cell": e["cell"], "epoch": e["epoch"], "prior": prior, "overlap_ms": (until - claim_us) / 1000.0 }));
            }
        }
    }
    if !overlapping_authority.is_empty() {
        violations.push(format!("seized while the prior owner's authority could still be live: {overlapping_authority:?}"));
    }
    let next_claim = |cell: &str, epoch: u64| -> Option<f64> {
        by_cell
            .get(cell)?
            .iter()
            .find(|(e, _)| *e > epoch)
            .map(|(_, t)| *t)
    };
    // The end of an epoch's authority from its own side: a planned release.
    let mut released_at: HashMap<(String, u64), f64> = HashMap::new();
    for e in ev("release") {
        released_at.insert(
            (
                e["cell"].as_str().unwrap_or_default().into(),
                e["epoch"].as_u64().unwrap_or(0),
            ),
            e["t_us"].as_f64().unwrap_or(0.0),
        );
    }
    let mut fences: HashMap<(String, String, u64), f64> = HashMap::new();
    for e in ev("fence") {
        fences.insert(
            (
                e["session"].as_str().unwrap_or_default().into(),
                e["cell"].as_str().unwrap_or_default().into(),
                e["epoch"].as_u64().unwrap_or(0),
            ),
            e["fenced_us"].as_f64().unwrap_or(0.0),
        );
    }

    // Every release: made by the epoch's claimer, inside its authority.
    let mut stale = Vec::new();
    let mut wrong_owner = 0;
    let mut after_fence = 0;
    for r in &releases {
        let key = (r.cell.clone(), r.epoch);
        match claims.get(&key) {
            Some((session, claim_us)) if *session == r.node && r.decided_us >= *claim_us => {}
            _ => {
                wrong_owner += 1;
                violations.push(format!(
                    "release {}#{} of {} at epoch {} was not made by that epoch's owner",
                    r.node, r.seq, r.cell, r.epoch
                ));
            }
        }
        let ends = [next_claim(&r.cell, r.epoch), released_at.get(&key).copied()];
        if let Some(end) = ends.into_iter().flatten().reduce(f64::min) {
            if r.decided_us >= end {
                stale.push(json!({ "node": r.node, "seq": r.seq, "cell": r.cell, "epoch": r.epoch, "late_ms": (r.decided_us - end) / 1000.0, "ids": r.ids }));
            }
        }
        if let Some(fenced) = fences.get(&(r.node.clone(), r.cell.clone(), r.epoch)) {
            if r.decided_us > *fenced {
                after_fence += 1;
                violations.push(format!(
                    "release {}#{} of {} decided after its executor was fenced",
                    r.node, r.seq, r.cell
                ));
            }
        }
    }
    if !stale.is_empty() {
        violations.push(format!(
            "{} releases were decided after their epoch's authority ended: {:?}",
            stale.len(),
            &stale[..stale.len().min(5)]
        ));
    }

    // Every sink arrival had a release decision.
    let released: HashSet<(String, u64)> =
        releases.iter().map(|r| (r.node.clone(), r.seq)).collect();
    let arrivals = fleet.sink.arrivals();
    let unreleased = arrivals
        .iter()
        .filter(|a| !matches!((&a.node, a.release), (Some(n), Some(s)) if released.contains(&(n.clone(), s))))
        .count();
    if unreleased > 0 {
        violations.push(format!(
            "{unreleased} requests reached the network without a release"
        ));
    }
    // A release is decided under authority; the request then takes a moment
    // to reach the network. Count those that arrived after a successor had
    // claimed the cell (decided in time, delivered late): the lease margin
    // is what keeps this window inside the old owner's lease.
    let by_release: HashMap<(String, u64), &Rel> = releases
        .iter()
        .map(|r| ((r.node.clone(), r.seq), r))
        .collect();
    let mut arrived_after_successor = 0;
    let mut send_lag_us = Vec::new();
    for a in &arrivals {
        let (Some(node), Some(seq)) = (&a.node, a.release) else {
            continue;
        };
        let Some(r) = by_release.get(&(node.clone(), seq)) else {
            continue;
        };
        send_lag_us.push(a.t_us - r.decided_us);
        if next_claim(&r.cell, r.epoch).is_some_and(|t| a.t_us >= t) {
            arrived_after_successor += 1;
        }
    }

    // Every released write was in its epoch's replica at the released TXID.
    let mut by_position: BTreeMap<(String, u64, u64), BTreeSet<i64>> = BTreeMap::new();
    for r in releases.iter().filter(|r| !r.ids.is_empty()) {
        by_position
            .entry((r.cell.replace('/', "-"), r.epoch, r.txid))
            .or_default()
            .extend(&r.ids);
    }
    let mut missing_at_release = Vec::new();
    for ((cell, epoch, txid), ids) in &by_position {
        let replica = fleet.bucket.epoch_dir(cell, *epoch);
        match verify::ids_at(&replica, scratch, *txid, ids) {
            Ok(present) => {
                let lost: Vec<i64> = ids.difference(&present).copied().collect();
                if !lost.is_empty() {
                    missing_at_release
                        .push(json!({ "cell": cell, "epoch": epoch, "txid": txid, "ids": lost }));
                }
            }
            Err(e) => missing_at_release.push(
                json!({ "cell": cell, "epoch": epoch, "txid": txid, "error": format!("{e:#}") }),
            ),
        }
    }
    if !missing_at_release.is_empty() {
        violations.push(format!(
            "released writes not in the replica at their TXID: {:?}",
            &missing_at_release[..missing_at_release.len().min(5)]
        ));
    }

    // Nothing released inside a replication-failure window.
    // An output requested inside a window can leave there only if its
    // write was already in the replica when the window began (the window
    // records the replica's TXID then): a pass that has nothing new to
    // upload still proves durability.
    let windows: Vec<(String, String, u64, u64, f64, f64)> = ev("window")
        .map(|e| {
            (
                e["session"].as_str().unwrap_or_default().into(),
                e["cell"].as_str().unwrap_or_default().into(),
                e["epoch"].as_u64().unwrap_or(0),
                e["replica_txid"].as_u64().unwrap_or(0),
                e["start_us"].as_f64().unwrap_or(0.0),
                e["end_us"].as_f64().unwrap_or(0.0),
            )
        })
        .collect();
    let mut requested_in_window = 0;
    let mut already_in_replica = 0;
    let mut in_window = 0;
    for r in releases.iter().filter(|r| !r.ids.is_empty()) {
        let Some((_, _, _, held, _, _)) = windows.iter().find(|(s, c, e, _, a, b)| {
            *s == r.node
                && *c == r.cell
                && *e == r.epoch
                && r.requested_us > *a
                && r.decided_us < *b
        }) else {
            continue;
        };
        requested_in_window += 1;
        if r.txid <= *held {
            already_in_replica += 1;
        } else {
            in_window += 1;
        }
    }
    if in_window > 0 {
        violations.push(format!(
            "{in_window} outputs were released inside a failure window at a TXID the replica did not hold"
        ));
    }

    let mut kinds = BTreeMap::<String, u64>::new();
    for r in &releases {
        *kinds.entry(r.kind.clone()).or_default() += 1;
    }
    let acquired: Vec<&Value> = ev("acquired").collect();
    let restore_ms: Vec<f64> = acquired
        .iter()
        .filter_map(|e| e["restore_ms"].as_f64())
        .collect();
    let seal_ms: Vec<f64> = acquired
        .iter()
        .filter_map(|e| e["seal_ms"].as_f64())
        .collect();
    let acquire_ms: Vec<f64> = acquired
        .iter()
        .filter_map(|e| e["acquire_ms"].as_f64())
        .collect();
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
    let executors_fenced = ev("fence")
        .filter(|e| e["report"]["fence"].is_object())
        .count();
    let executors: BTreeSet<(String, u64)> = releases
        .iter()
        .map(|r| (r.node.clone(), r.executor))
        .collect();
    Ok((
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
            "executors_that_released": executors.len(),
            "claims": claims.len(),
            "seizures": seizures,
            "seizures_overlapping_prior_authority": overlapping_authority.len(),
            "duplicate_claims": duplicate_claims,
            "claims_out_of_order": out_of_order,
            "releases_not_by_epoch_owner": wrong_owner,
            "releases_after_authority_ended": stale.len(),
            "stale_examples": &stale[..stale.len().min(5)],
            "releases_after_fence": after_fence,
            "sink_arrivals": arrivals.len(),
            "arrivals_without_release": unreleased,
            "arrivals_after_successor_claim": arrived_after_successor,
            "release_to_arrival_us": summary(&send_lag_us),
            "executors_fenced": executors_fenced,
            "fences_leaving_bun_running": fences_leaving_bun,
            "positions_restored": by_position.len(),
            "released_writes_missing_at_txid": missing_at_release,
            "failure_windows": windows.len(),
            "requested_inside_failure_window": requested_in_window,
            "released_inside_window_already_in_replica": already_in_replica,
            "released_inside_window_beyond_replica": in_window,
            "fences": fence_reasons,
            "self_fences": ev("self_fence").count(),
            "acquisitions": acquired.len(),
            "restore_ms": summary(&restore_ms),
            "first_pass_ms": summary(&seal_ms),
            "acquire_ms": summary(&acquire_ms),
        }),
        violations,
    ))
}

/// Each cell's final state: the owner's live database equals its epoch's
/// latest restore, and holds every acknowledged write.
async fn final_state(
    fleet: &mut Fleet,
    scratch: &Path,
    acked: &BTreeMap<String, BTreeSet<i64>>,
) -> Result<Value> {
    let mut report = serde_json::Map::new();
    for id in fleet.cells.clone() {
        let target = {
            let (cell, key) = id.split_once('/').context("cell id")?;
            CellRef::new(cell, key)
        };
        // A node that owned it may have been killed since: a call makes
        // the cell live again (a survivor seizes it).
        let probe = match target.cell.as_str() {
            "ledger" => "count",
            "beta" => "leaf",
            "gamma" => "viaBeta",
            _ => "ping",
        };
        if let Err(e) = fleet.call_until(&target, probe, json!([])).await {
            fleet.expect(false, format!("final {id}: unreachable: {e:?}"));
            continue;
        }
        let Some((i, owner)) = fleet.owner(&target) else {
            continue;
        };
        let synced = fleet
            .post(
                i,
                "/admin/sync",
                json!({ "target": target }),
                Duration::from_secs(5),
            )
            .await;
        let Ok(synced) = synced else {
            fleet.expect(false, format!("final {id}: owner unreachable"));
            continue;
        };
        if synced["ok"] != json!(true) {
            fleet.expect(false, format!("final {id}: {synced}"));
            continue;
        }
        let replica = PathBuf::from(synced["replica"].as_str().unwrap_or_default());
        let db = PathBuf::from(synced["db"].as_str().unwrap_or_default());
        let (equal, integrity, live) = verify::latest_equals_live(&replica, scratch, &db)?;
        fleet.expect(
            equal,
            format!("final {id}: the latest restore differs from the live database"),
        );
        fleet.expect(
            integrity == "ok",
            format!("final {id}: integrity_check {integrity}"),
        );
        let mut lost = Vec::new();
        if let Some(ids) = acked.get(&id) {
            let present = verify::ids_at(&replica, scratch, 0, ids)?;
            lost = ids.difference(&present).copied().collect();
            fleet.expect(
                lost.is_empty(),
                format!(
                    "final {id}: {} acknowledged writes are not in the latest restore",
                    lost.len()
                ),
            );
        }
        report.insert(id.clone(), json!({
            "owner": owner, "txid": synced["txid"], "restore_equals_live": equal, "integrity": integrity,
            "rows": live.rows, "acknowledged": acked.get(&id).map_or(0, BTreeSet::len), "acknowledged_lost": lost.len(),
            "replicator": {
                "passes": synced["replicator"]["passes"], "failed": synced["replicator"]["failed"],
                "crashes": synced["replicator"]["crashes"],
            },
        }));
    }
    Ok(Value::Object(report))
}

// ---- the run -----------------------------------------------------------------------

async fn new_fleet(
    exe: &Path,
    bun: &Path,
    bundle_dir: &Path,
    dir: &Path,
    tag: &str,
    base_port: u16,
    no_authority: bool,
) -> Result<Fleet> {
    let mut fleet = Fleet {
        exe: exe.to_path_buf(),
        bun: bun.to_path_buf(),
        bundle_dir: bundle_dir.to_path_buf(),
        dir: dir.to_path_buf(),
        tag: tag.to_string(),
        bucket: Bucket::new(&dir.join(format!("{tag}-bucket")))?,
        no_authority,
        nodes: ["h1", "h2"]
            .iter()
            .enumerate()
            .map(|(i, name)| NodeProc {
                name: name.to_string(),
                port: base_port + i as u16,
                child: None,
                pid: 0,
                session: String::new(),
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
        faults: BTreeMap::new(),
    };
    fleet.start(0).await?;
    fleet.start(1).await?;
    Ok(fleet)
}

pub fn run(args: Args, exe: PathBuf, app_dir: &Path) -> Result<()> {
    let guard = exe.parent().context("exe dir")?.join("libcellguard.so");
    if !guard.exists() {
        bail!(
            "{} is missing; build inkibra-cell-sqlite first",
            guard.display()
        );
    }
    let _ = std::fs::remove_dir_all(&args.dir);
    std::fs::create_dir_all(&args.dir)?;
    let bundle_dir = args.dir.join("bundle");
    bundle(
        &args.bun,
        &[(
            app_dir.join("multihost/__tests__/fixtures/resources.ts"),
            "resources.js",
        )],
        &bundle_dir,
    )?;
    let environment = json!({
        "bun": command_output(args.bun.to_str().unwrap_or("bun"), &["--revision"]),
        "kernel": command_output("uname", &["-r"]),
        "os": os_release(),
        "bubblewrap": command_output("bwrap", &["--version"]),
        "cpus": std::thread::available_parallelism().map(|n| n.get()).unwrap_or(0),
        "lease_ttl_ms": ttl_ms(),
        "lease_margin_ms": ttl_ms() / 5,
        "lease_renewal_ms": ttl_ms() / 5,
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
    let scratch = args.dir.join("restores");
    let result = runtime.block_on(async {
        let mut report = serde_json::Map::new();
        report.insert("environment".into(), environment);
        let mut failures = Vec::new();
        {
            let mut fleet = new_fleet(&exe, &args.bun, &bundle_dir, &args.dir, "main", 19610, false).await?;
            let mut acked: BTreeMap<String, BTreeSet<i64>> = BTreeMap::new();
            if wants("forwarding") {
                report.insert("forwarding".into(), forwarding(&mut fleet, if smoke { 20 } else { 300 }).await?);
            }
            if wants("handoff") {
                println!("== planned moves under load");
                report.insert("handoff".into(), handoffs(&mut fleet, "moves", if smoke { 4 } else { 60 }, 1_000_000, None).await?);
            }
            if wants("kill") {
                println!("== host kills under load");
                report.insert("kill".into(), kills(&mut fleet, "kills", if smoke { 3 } else { 30 }, 2_000_000, None).await?);
            }
            if wants("pause") {
                println!("== paused owner (SIGSTOP past its lease)");
                report.insert("pause".into(), pauses(&mut fleet, "pauses", if smoke { 2 } else { 20 }, 3_000_000).await?);
            }
            if wants("replication") {
                println!("== output ordering across moves, replication faulted");
                let mut modes = serde_json::Map::new();
                for (k, (mode, faults)) in [
                    ("delayed", json!({ "delay_ms": 25 })),
                    ("failing", json!({ "failing": true })),
                    ("crashed", json!({ "delay_ms": 2, "crash_rate": 0.35 })),
                ]
                .into_iter()
                .enumerate()
                {
                    let base = 4_000_000 + 1_000_000 * k as i64 * 2;
                    let moved = handoffs(&mut fleet, &format!("{mode}-moves"), if smoke { 3 } else { 16 }, base, Some(faults.clone())).await?;
                    let killed = kills(&mut fleet, &format!("{mode}-kills"), if smoke { 2 } else { 6 }, base + 1_000_000, Some(faults)).await?;
                    modes.insert(mode.into(), json!({ "moves": moved, "kills": killed }));
                }
                report.insert("replication".into(), Value::Object(modes));
            }
            if wants("cycles") {
                report.insert("cycles".into(), cycles(&mut fleet, if smoke { 4 } else { 20 }).await?);
            }
            collect_acked(&mut acked);
            println!("== verification");
            let finals = final_state(&mut fleet, &scratch, &acked).await?;
            let (verified, violations) = tokio::task::block_in_place(|| verify_fleet(&fleet, &scratch))?;
            for v in &violations {
                fleet.expect(false, v.clone());
            }
            println!(
                "  {} releases, {} positions restored, {} stale, {} after a fence, {} arrivals without release, {} missing at TXID",
                verified["releases"], verified["positions_restored"], verified["releases_after_authority_ended"],
                verified["releases_after_fence"], verified["arrivals_without_release"],
                verified["released_writes_missing_at_txid"].as_array().map_or(0, Vec::len),
            );
            report.insert("verification".into(), verified);
            report.insert("final".into(), finals);
            let mut confirm = serde_json::Map::new();
            for i in 0..2 {
                if let Ok(state) = fleet.post(i, "/admin/state", json!({}), Duration::from_secs(2)).await {
                    confirm.insert(state["session"].as_str().unwrap_or("?").to_string(), state["confirm_us"].clone());
                }
            }
            report.insert("ownership_reread_us_by_live_session".into(), Value::Object(confirm));
            fleet.shutdown().await;
            failures.extend(fleet.failures.clone());
        }
        if wants("ablation") {
            println!("== ablation: the same pauses with the authority checks off");
            let mut fleet = new_fleet(&exe, &args.bun, &bundle_dir, &args.dir, "ablation", 19630, true).await?;
            let paused = pauses(&mut fleet, "ablation", if smoke { 2 } else { 5 }, 9_000_000).await?;
            let (verified, violations) = tokio::task::block_in_place(|| verify_fleet(&fleet, &scratch))?;
            let lost: usize = paused["rows"].as_array().map_or(0, |rows| {
                rows.iter().map(|r| r["check"]["missing"].as_array().map_or(0, Vec::len)).sum()
            }) + paused["final_check"]["missing"].as_array().map_or(0, Vec::len);
            let detected = !violations.is_empty() || lost > 0;
            println!(
                "  without the checks: {} stale releases, {} acknowledged writes missing on the owner",
                verified["releases_after_authority_ended"], lost
            );
            if !detected {
                failures.push("ablation: with the authority checks off the harness saw no violation".into());
            }
            report.insert("ablation".into(), json!({
                "pause": paused, "verification": verified, "violations": violations.len(),
                "acknowledged_writes_missing": lost, "violation_examples": &violations[..violations.len().min(5)],
            }));
            fleet.shutdown().await;
        }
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
        let _ = std::fs::remove_dir_all(&args.dir);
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

fn collect_acked(acked: &mut BTreeMap<String, BTreeSet<i64>>) {
    for (cell, ids) in ACKED.lock().unwrap().iter() {
        acked.entry(cell.clone()).or_default().extend(ids);
    }
}

/// Every load's acknowledged ids, per cell, for the final check.
static ACKED: Mutex<BTreeMap<String, BTreeSet<i64>>> = Mutex::new(BTreeMap::new());

/// How long the sink takes to answer (`INKIBRA_CELL_WEBHOOK_DELAY_MS`,
/// default 50 ms): spike 6 runs this suite with a slow webhook so a cell's
/// invocations interleave while hosts fail.
fn webhook_delay_ms() -> u64 {
    std::env::var("INKIBRA_CELL_WEBHOOK_DELAY_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(50)
}
