//! Commit latency in Bun with and without capture running, capture lag, the
//! cost of one on-demand capture pass, and WAL growth under host checkpoints,
//! against an in-process rusqlite writer as the control (celld's shape today).

use crate::capture::{CheckpointRecord, SyncRecord};
use crate::ctx::Ctx;
use crate::stats::summary;
use crate::writer::{BunWriter, CommitEvent, Reply, WriterConfig};
use anyhow::Result;
use celld_ltx::db::CheckpointMode;
use serde_json::{json, Value};
use std::path::Path;
use std::time::{Duration, Instant};

#[derive(Clone, Copy)]
enum Policy {
    /// No host checkpoints: the WAL only grows.
    Never,
    /// A PASSIVE checkpoint once capture has read this many WAL bytes since
    /// the last one. (Not the file size: a PASSIVE checkpoint reuses the WAL
    /// from its start without shrinking the file, so the size stays at its
    /// high-water mark and a size trigger fires on every pass, starving the
    /// writer with back-to-back barriers.)
    PassiveAt(u64),
    /// A TRUNCATE checkpoint on the same trigger.
    TruncateAt(u64),
}

struct Run {
    reply: Reply,
    commits: Vec<CommitEvent>,
    syncs: Vec<SyncRecord>,
    checkpoint_passes: Vec<SyncRecord>,
    checkpoints: Vec<CheckpointRecord>,
    wal_samples: Vec<u64>,
}

/// Streams `n` commits, `gap_us` apart, from a writer thread while the host
/// captures every `interval` (back to back when zero) and checkpoints per
/// `policy`. Starts from an empty WAL.
fn stream_with_capture(
    ctx: &mut Ctx,
    w: BunWriter,
    n: u64,
    gap_us: u64,
    interval: Duration,
    policy: Policy,
) -> Result<(BunWriter, Run)> {
    ctx.cap().checkpoint(CheckpointMode::Truncate)?;
    w.clear_commits();
    let handle = std::thread::spawn(move || {
        let mut w = w;
        let reply = w.ok(&format!("stream {n} 100 {gap_us}"));
        (w, reply)
    });
    let mut syncs = Vec::new();
    let mut checkpoints = Vec::new();
    let mut wal_samples = Vec::new();
    // A checkpoint captures before and after itself; for lag it counts as a
    // capture pass spanning the whole checkpoint (an upper bound).
    let mut checkpoint_passes = Vec::new();
    let mut appended = 0u64;
    while !handle.is_finished() {
        let started = Instant::now();
        let sync = ctx.cap().sync()?;
        appended += sync.wal_read_bytes;
        syncs.push(sync);
        wal_samples.push(ctx.cap().wal_bytes());
        let mode = match policy {
            Policy::PassiveAt(limit) if appended >= limit => Some(CheckpointMode::Passive),
            Policy::TruncateAt(limit) if appended >= limit => Some(CheckpointMode::Truncate),
            _ => None,
        };
        if let Some(mode) = mode {
            let start_us = crate::capture::now_us();
            let record = ctx.cap().checkpoint(mode)?;
            let end_us = crate::capture::now_us();
            if record.ok {
                checkpoint_passes.push(SyncRecord {
                    start_us,
                    end_us,
                    txid: record.txid_after,
                    snapshot: false,
                    wal_read_bytes: 0,
                    capture_us: 0.0,
                    fsync_us: 0.0,
                    ship_us: 0.0,
                });
            }
            checkpoints.push(record);
            appended = 0;
        }
        if let Some(rest) = interval.checked_sub(started.elapsed()) {
            std::thread::sleep(rest);
        }
    }
    let (w, reply) = handle.join().map_err(|_| anyhow::anyhow!("writer thread panicked"))?;
    let reply = reply?;
    syncs.push(ctx.cap().sync()?);
    wal_samples.push(ctx.cap().wal_bytes());
    let commits = w.commits();
    Ok((w, Run { reply, commits, syncs, checkpoint_passes, checkpoints, wal_samples }))
}

/// Capture lag: from the moment a commit returned in Bun to the end of the
/// first capture pass (or checkpoint) that started after it, and therefore
/// read its frames. Bun's clock is `performance.timeOrigin + now()` and the
/// host's is the wall clock; both derive from CLOCK_REALTIME on one machine.
fn capture_lag_us(commits: &[CommitEvent], syncs: &[SyncRecord], checkpoints: &[SyncRecord]) -> Vec<f64> {
    let mut passes: Vec<&SyncRecord> = syncs.iter().chain(checkpoints).collect();
    passes.sort_by(|a, b| a.start_us.total_cmp(&b.start_us));
    let mut lags = Vec::with_capacity(commits.len());
    for commit in commits {
        // The earliest end among passes that started after the commit.
        let done = passes
            .iter()
            .skip_while(|p| p.start_us <= commit.t_us)
            .map(|p| p.end_us)
            .fold(f64::INFINITY, f64::min);
        if done.is_finite() {
            lags.push(done - commit.t_us);
        }
    }
    lags
}

fn passes_json(syncs: &[SyncRecord]) -> Value {
    let pick = |f: fn(&SyncRecord) -> f64| summary(&syncs.iter().map(f).collect::<Vec<_>>());
    json!({
        "count": syncs.len(),
        "total_us": pick(SyncRecord::duration_us),
        "capture_us": pick(|s| s.capture_us),
        "fsync_us": pick(|s| s.fsync_us),
        "ship_us": pick(|s| s.ship_us),
    })
}

fn run_json(run: &Run, gap_us: u64) -> Value {
    let lags = capture_lag_us(&run.commits, &run.syncs, &run.checkpoint_passes);
    let span_us = match (run.commits.first(), run.commits.last()) {
        (Some(a), Some(b)) if b.t_us > a.t_us => b.t_us - a.t_us,
        _ => 0.0,
    };
    json!({
        "commits": run.reply.commit_us.len(),
        "gap_us": gap_us,
        "commits_per_s": if span_us > 0.0 { (run.commits.len() as f64 / (span_us / 1e6)).round() } else { 0.0 },
        "commit_us": summary(&run.reply.commit_us),
        "bun_sqlite_busy_retries": run.reply.busy,
        "capture_passes": passes_json(&run.syncs),
        "capture_lag_us": summary(&lags),
        "host_checkpoints": run.checkpoints.len(),
        "host_checkpoints_complete": run.checkpoints.iter().filter(|c| c.ok && !c.pragma_busy).count(),
        "host_checkpoint_us": summary(&run.checkpoints.iter().map(|c| c.duration_us).collect::<Vec<_>>()),
        "host_checkpoint_barrier_us": summary(&run.checkpoints.iter().filter_map(|c| c.barrier_us).collect::<Vec<_>>()),
        "wal_bytes_max": run.wal_samples.iter().max(),
        "wal_bytes_final": run.wal_samples.last(),
    })
}

fn print_run(label: &str, value: &Value) {
    let p = |path: &str| value.pointer(path).cloned().unwrap_or(Value::Null);
    println!(
        "  [measure] {label}: {} commits/s; commit p50 {} p99 {} max {} us; capture lag p50 {} p99 {} max {} us; pass p50 {} us; {} checkpoints (barrier p50 {} max {} us, total max {} us); WAL max {} B",
        p("/commits_per_s"),
        p("/commit_us/p50"),
        p("/commit_us/p99"),
        p("/commit_us/max"),
        p("/capture_lag_us/p50"),
        p("/capture_lag_us/p99"),
        p("/capture_lag_us/max"),
        p("/capture_passes/total_us/p50"),
        p("/host_checkpoints"),
        p("/host_checkpoint_barrier_us/p50"),
        p("/host_checkpoint_barrier_us/max"),
        p("/host_checkpoint_us/max"),
        p("/wal_bytes_max"),
    );
}

/// The control: celld's shape today, a writer connection inside the host
/// process, with the same statement, settings and capture.
fn in_process_control(ctx: &mut Ctx, n: u64) -> Result<Value> {
    let conn = rusqlite::Connection::open(&ctx.db)?;
    conn.busy_timeout(Duration::from_secs(5))?;
    conn.pragma_update(None, "wal_autocheckpoint", 0)?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    let mut insert = conn.prepare("INSERT INTO items (k, v, n) VALUES (?1, ?2, ?3)")?;
    let value = vec![7u8; 100];
    let mut commit_us = Vec::new();
    for i in 0..n {
        let started = Instant::now();
        insert.execute(rusqlite::params![format!("control-{i}"), value, i as i64])?;
        commit_us.push(started.elapsed().as_secs_f64() * 1e6);
    }
    // Capture and truncate the backlog, so each paired pass below captures
    // one commit, as in the Bun run.
    ctx.cap().checkpoint(CheckpointMode::Truncate)?;
    let rounds = (n / 10).max(50);
    let mut syncs = Vec::new();
    let mut paired_commit_us = Vec::new();
    for i in 0..rounds {
        let started = Instant::now();
        insert.execute(rusqlite::params![format!("control-paired-{i}"), value, i as i64])?;
        paired_commit_us.push(started.elapsed().as_secs_f64() * 1e6);
        syncs.push(ctx.cap().sync()?);
    }
    drop(insert);
    drop(conn);
    let out = json!({
        "commit_us": summary(&commit_us),
        "on_demand": { "rounds": rounds, "commit_us": summary(&paired_commit_us), "capture_passes": passes_json(&syncs) },
    });
    println!(
        "  [measure] control (in-process rusqlite writer): commit {}; on-demand pass {}",
        summary(&commit_us),
        summary(&syncs.iter().map(SyncRecord::duration_us).collect::<Vec<_>>())
    );
    Ok(out)
}

pub fn measure(root: &Path, writer: &WriterConfig, n: u64) -> Result<(Value, Vec<String>)> {
    println!("== measurements ({n} commits per run)");
    let mut ctx = Ctx::new(root, "measure", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    w.ok("schema")?;
    ctx.verify("schema", None)?;
    let mut out = serde_json::Map::new();

    // M0: the control, before any Bun writes.
    out.insert("control_in_process_rusqlite".into(), in_process_control(&mut ctx, n)?);
    ctx.verify("M0 control", None)?;

    // M1: Bun commit latency with capture open but idle.
    ctx.cap().checkpoint(CheckpointMode::Truncate)?;
    let idle = w.ok(&format!("single {n} 100"))?;
    println!("  [measure] bun commit latency, capture idle: {}", summary(&idle.commit_us));
    out.insert("bun_commit_capture_idle".into(), json!({ "commit_us": summary(&idle.commit_us) }));
    ctx.verify("M1", None)?;

    // M2-M4: capture running, for a hot writer (back-to-back commits) and a
    // paced one (a commit per millisecond).
    let runs = [
        ("capture_back_to_back_no_checkpoints", Duration::ZERO, Policy::Never),
        ("capture_10ms_passive_at_4mib", Duration::from_millis(10), Policy::PassiveAt(4 << 20)),
        ("capture_10ms_truncate_at_4mib", Duration::from_millis(10), Policy::TruncateAt(4 << 20)),
    ];
    for (name, interval, policy) in runs {
        for gap_us in [0u64, 1000] {
            let (next, run) = stream_with_capture(&mut ctx, w, n, gap_us, interval, policy)?;
            w = next;
            let value = run_json(&run, gap_us);
            let label = format!("{name}_gap_{gap_us}us");
            print_run(&label, &value);
            out.insert(label.clone(), value);
            ctx.verify(&label, None)?;
        }
    }

    // M5: one on-demand capture pass right after each commit, as a gate
    // ticket would trigger it.
    ctx.cap().checkpoint(CheckpointMode::Truncate)?;
    let rounds = (n / 10).max(50);
    let mut syncs = Vec::new();
    let mut commit_us = Vec::new();
    for _ in 0..rounds {
        let reply = w.ok("single 1 100")?;
        commit_us.extend(reply.commit_us);
        syncs.push(ctx.cap().sync()?);
    }
    println!(
        "  [measure] bun on-demand capture pass after one commit: {}",
        summary(&syncs.iter().map(SyncRecord::duration_us).collect::<Vec<_>>())
    );
    out.insert("bun_on_demand_capture".into(), json!({
        "rounds": rounds, "commit_us": summary(&commit_us), "capture_passes": passes_json(&syncs),
    }));
    ctx.verify("M5", None)?;
    w.quit()?;

    // M6: synchronous=FULL on Bun's connection, capture idle.
    let full = WriterConfig { synchronous: "FULL", ..writer.clone() };
    let mut w = ctx.spawn_writer_with(&full)?;
    let reply = w.ok(&format!("single {} 100", (n / 5).max(100)))?;
    println!("  [measure] bun synchronous=FULL commit latency, capture idle: {}", summary(&reply.commit_us));
    out.insert("bun_commit_synchronous_full_capture_idle".into(), json!({ "commit_us": summary(&reply.commit_us) }));
    w.quit()?;
    ctx.verify("M6", None)?;

    let report = ctx.report(Value::Object(out))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}
