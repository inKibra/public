//! Replication, as a separate process so the harness can fail it for real.
//!
//! `executor-spike replicator <db> <replica>` runs spike 1's capture
//! (celld-ltx `Db` + a local file `Replica`) and answers `sync [delay-ms]`
//! with the durable TXID: the WAL is captured and the LTX file is in the
//! replica. The host's `Replicator` batches concurrent durability requests
//! into one pass and injects faults: an acknowledgment delay, a SIGKILL in
//! the middle of a pass, or a replica that refuses writes (see
//! `ns::make_read_only`).

use anyhow::{Context, Result};
use inkibra_cell_sqlite::capture::{now_us, Capture};
use rand::Rng;
use serde::Serialize;
use serde_json::json;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader, Lines};
use tokio::process::{Child, ChildStdin, ChildStdout, Command};
use tokio::sync::{mpsc, oneshot};

/// The replicator process's main loop.
pub fn replicator_main(db: &Path, replica: &Path) -> Result<()> {
    let mut capture = Capture::open(db, replica)?;
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    writeln!(out, "{}", json!({ "ready": true }))?;
    out.flush()?;
    for line in std::io::stdin().lock().lines() {
        let line = line?;
        let mut words = line.split_whitespace();
        match words.next() {
            Some("sync") => {
                let delay_ms: u64 = words.next().and_then(|w| w.parse().ok()).unwrap_or(0);
                let reply = match capture.sync() {
                    Ok(record) => {
                        if delay_ms > 0 {
                            std::thread::sleep(Duration::from_millis(delay_ms));
                        }
                        json!({ "ok": true, "txid": record.txid, "capture_us": record.capture_us, "ship_us": record.ship_us })
                    }
                    Err(error) => json!({ "ok": false, "error": format!("{error:#}") }),
                };
                writeln!(out, "{reply}")?;
                out.flush()?;
            }
            Some("close") => {
                capture.close()?;
                return Ok(());
            }
            _ => {}
        }
    }
    Ok(())
}

#[derive(Default, Clone, Copy)]
pub struct Faults {
    /// Acknowledge each pass this much later (replication is slow).
    pub delay_ms: u64,
    /// Probability that a pass is cut short by SIGKILL (replication crashes).
    pub crash_rate: f64,
}

#[derive(Default, Serialize, Clone)]
pub struct Stats {
    pub passes: u64,
    pub ok: u64,
    pub failed: u64,
    pub crashes: u64,
    pub starts: u64,
    pub batch_sizes: Vec<usize>,
    pub pass_us: Vec<f64>,
    pub errors: Vec<String>,
    /// Spike 10: every pass that made the cell durable: (started, ended, txid), µs.
    #[serde(skip)]
    pub ok_passes: Vec<(f64, f64, u64)>,
}

type Waiter = oneshot::Sender<Result<u64, String>>;

enum Msg {
    Durable(Waiter),
    /// Kill the replicator process and refuse every later request.
    Stop(oneshot::Sender<()>),
}

struct Inner {
    exe: PathBuf,
    db: PathBuf,
    replica: PathBuf,
    log: PathBuf,
    faults: Mutex<Faults>,
    stats: Mutex<Stats>,
}

struct Process {
    child: Child,
    stdin: ChildStdin,
    lines: Lines<BufReader<ChildStdout>>,
}

#[derive(Clone)]
pub struct Replicator {
    inner: Arc<Inner>,
    queue: mpsc::UnboundedSender<Msg>,
}

impl Replicator {
    pub fn start(exe: &Path, db: &Path, replica: &Path, log: &Path) -> Self {
        let inner = Arc::new(Inner {
            exe: exe.to_path_buf(),
            db: db.to_path_buf(),
            replica: replica.to_path_buf(),
            log: log.to_path_buf(),
            faults: Mutex::new(Faults::default()),
            stats: Mutex::new(Stats::default()),
        });
        let (queue, mut rx) = mpsc::unbounded_channel::<Msg>();
        let worker = inner.clone();
        tokio::spawn(async move {
            let mut process: Option<Process> = None;
            let mut stopped = false;
            while let Some(first) = rx.recv().await {
                // Everyone waiting now is covered by one pass that starts
                // after their request: their writes precede it.
                let mut batch = Vec::new();
                let mut stop = None;
                for message in
                    std::iter::once(first).chain(std::iter::from_fn(|| rx.try_recv().ok()))
                {
                    match message {
                        Msg::Durable(waiter) => batch.push(waiter),
                        Msg::Stop(done) => stop = Some(done),
                    }
                }
                if stopped || stop.is_some() {
                    for waiter in batch {
                        let _ = waiter.send(Err("replicator stopped".into()));
                    }
                    if let Some(mut p) = process.take() {
                        let _ = p.child.kill().await;
                    }
                    stopped = true;
                    if let Some(done) = stop {
                        let _ = done.send(());
                    }
                    continue;
                }
                if batch.is_empty() {
                    continue;
                }
                let result = pass(&worker, &mut process, batch.len()).await;
                for waiter in batch {
                    let _ = waiter.send(result.clone());
                }
            }
            if let Some(mut p) = process {
                let _ = p.stdin.write_all(b"close\n").await;
                let _ = tokio::time::timeout(Duration::from_secs(5), p.child.wait()).await;
            }
        });
        Self { inner, queue }
    }

    /// Resolves once every write committed before the call is in the replica.
    pub async fn durable(&self) -> Result<u64, String> {
        let (tx, rx) = oneshot::channel();
        self.queue
            .send(Msg::Durable(tx))
            .map_err(|_| "replicator stopped".to_string())?;
        rx.await
            .unwrap_or_else(|_| Err("replicator stopped".into()))
    }

    /// Kills the replicator process; every later `durable` fails. A pass in
    /// progress finishes first (or is cut short by the kill).
    pub async fn stop(&self) {
        let (tx, rx) = oneshot::channel();
        if self.queue.send(Msg::Stop(tx)).is_ok() {
            let _ = rx.await;
        }
    }

    pub fn set_faults(&self, faults: Faults) {
        *self.inner.faults.lock().unwrap() = faults;
    }

    pub fn stats(&self) -> Stats {
        self.inner.stats.lock().unwrap().clone()
    }

    pub fn replica(&self) -> &Path {
        &self.inner.replica
    }
}

async fn start_process(inner: &Inner) -> Result<Process> {
    let log = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&inner.log)?;
    let mut child = Command::new(&inner.exe)
        .arg("replicator")
        .arg(&inner.db)
        .arg(&inner.replica)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(log)
        .kill_on_drop(true)
        .spawn()
        .context("spawn replicator")?;
    let stdin = child.stdin.take().context("replicator stdin")?;
    let mut lines = BufReader::new(child.stdout.take().context("replicator stdout")?).lines();
    let ready = tokio::time::timeout(Duration::from_secs(20), lines.next_line())
        .await
        .context("replicator start timed out")??;
    if ready.is_none() {
        anyhow::bail!("replicator exited while opening capture");
    }
    inner.stats.lock().unwrap().starts += 1;
    Ok(Process {
        child,
        stdin,
        lines,
    })
}

async fn pass(inner: &Inner, process: &mut Option<Process>, batch: usize) -> Result<u64, String> {
    let started = now_us();
    let faults = *inner.faults.lock().unwrap();
    {
        let mut stats = inner.stats.lock().unwrap();
        stats.passes += 1;
        stats.batch_sizes.push(batch);
    }
    if process.is_none() {
        match start_process(inner).await {
            Ok(p) => *process = Some(p),
            Err(error) => return fail(inner, format!("{error:#}")),
        }
    }
    let p = process.as_mut().expect("started");
    if p.stdin
        .write_all(format!("sync {}\n", faults.delay_ms).as_bytes())
        .await
        .is_err()
    {
        *process = None;
        return crashed(inner);
    }
    if faults.crash_rate > 0.0 && rand::thread_rng().gen_bool(faults.crash_rate.min(1.0)) {
        // Somewhere inside the pass: capture, ship or the acknowledgment.
        let pid = p.child.id().map(|pid| pid as i32);
        let after_us = rand::thread_rng().gen_range(0..=(faults.delay_ms * 1000 + 3000));
        tokio::spawn(async move {
            tokio::time::sleep(Duration::from_micros(after_us)).await;
            if let Some(pid) = pid {
                // SAFETY: sending a signal to our own child.
                unsafe { libc::kill(pid, libc::SIGKILL) };
            }
        });
    }
    let reply = tokio::time::timeout(Duration::from_secs(30), p.lines.next_line()).await;
    let line = match reply {
        Ok(Ok(Some(line))) => line,
        _ => {
            if let Some(mut dead) = process.take() {
                let _ = dead.child.kill().await;
            }
            return crashed(inner);
        }
    };
    let value: serde_json::Value = serde_json::from_str(&line).map_err(|e| e.to_string())?;
    if value["ok"].as_bool() == Some(true) {
        let txid = value["txid"].as_u64().unwrap_or(0);
        let mut stats = inner.stats.lock().unwrap();
        stats.ok += 1;
        stats.pass_us.push(now_us() - started);
        stats.ok_passes.push((started, now_us(), txid));
        Ok(txid)
    } else {
        fail(
            inner,
            value["error"].as_str().unwrap_or("unknown").to_string(),
        )
    }
}

fn fail(inner: &Inner, error: String) -> Result<u64, String> {
    let mut stats = inner.stats.lock().unwrap();
    stats.failed += 1;
    if stats.errors.len() < 5 && !stats.errors.contains(&error) {
        stats.errors.push(error.clone());
    }
    Err(error)
}

fn crashed(inner: &Inner) -> Result<u64, String> {
    inner.stats.lock().unwrap().crashes += 1;
    Err("replicator crashed during the pass".into())
}
