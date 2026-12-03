//! The scripted workloads, the faults, the contention probes and the
//! "what if the executor policy were missing" probes.

use crate::ctx::Ctx;
use crate::stats::summary;
use crate::writer::{kill_pid, WriterConfig};
use anyhow::Result;
use celld_ltx::db::CheckpointMode;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy)]
pub struct Sizes {
    pub big_rows: u64,
    pub hold_rows: u64,
    pub ckpt_big_rows: u64,
    pub random_kills: u32,
    pub gate_rounds: u32,
}

pub const FULL: Sizes = Sizes {
    big_rows: 20_000,
    hold_rows: 30_000,
    ckpt_big_rows: 60_000,
    random_kills: 20,
    gate_rounds: 400,
};

pub const SMOKE: Sizes = Sizes {
    big_rows: 3_000,
    hold_rows: 4_000,
    ckpt_big_rows: 5_000,
    random_kills: 5,
    gate_rounds: 64,
};

/// Single statements, multi-statement transactions, a WAL-growing
/// transaction, concurrent reads and host checkpoints of every mode, with
/// restore equality at every captured position and a capture restart.
pub fn correctness(root: &Path, writer: &WriterConfig, sizes: Sizes) -> Result<(Value, Vec<String>)> {
    println!("== correctness");
    let mut ctx = Ctx::new(root, "correctness", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    let state = w.ok("state")?;
    ctx.note(json!({ "writer_state": state.rest }));

    w.ok("schema")?;
    ctx.verify("schema created by bun:sqlite", None)?;
    w.ok("single 50 100")?;
    ctx.verify("50 single-statement commits", None)?;
    w.ok("txn 20")?;
    ctx.verify("20 multi-statement transactions", None)?;
    ctx.checkpoint(CheckpointMode::Passive)?;
    ctx.verify("after host PASSIVE checkpoint", None)?;

    let big = w.ok(&format!("big {} 1024", sizes.big_rows))?;
    let wal_after_big = ctx.cap().wal_bytes();
    ctx.note(json!({ "big_txn": { "rows": sizes.big_rows, "commit_us": big.commit_us, "wal_bytes": wal_after_big } }));
    ctx.verify("one large transaction", None)?;
    ctx.checkpoint(CheckpointMode::Truncate)?;
    ctx.verify("after host TRUNCATE checkpoint", None)?;

    // Concurrent reads from a second Bun process while the writer commits
    // and the host captures and checkpoints.
    let mut reader = ctx.spawn_writer()?;
    reader.send("readloop 2500")?;
    for round in 0..8 {
        w.ok("single 25 100")?;
        if round == 3 {
            ctx.checkpoint(CheckpointMode::Restart)?;
        }
        if round == 6 {
            ctx.checkpoint(CheckpointMode::Passive)?;
        }
        ctx.verify(&format!("commits during concurrent reads, round {round}"), None)?;
    }
    let reads = reader.recv(Duration::from_secs(60))?;
    ctx.expect(reads.ok && reads.errors == 0, "concurrent reader saw errors");
    ctx.note(json!({ "concurrent_reads": {
        "reads": reads.reads, "errors": reads.errors, "busy_retries": reads.busy,
        "read_us": summary(&reads.read_us),
    }}));
    reader.quit()?;

    let denied = w.request("denied")?;
    ctx.expect(
        denied.ok && denied.leaked.is_empty() && denied.refused.is_empty(),
        format!("executor policy leaked {:?} or refused {:?}", denied.leaked, denied.refused),
    );
    ctx.note(json!({ "executor_policy": {
        "denied": denied.denied, "leaked": denied.leaked, "refused": denied.refused,
    }}));
    let returning = w.request("returning")?;
    ctx.expect(returning.ok, format!("unfinished-write check: {:?}", returning.result));
    ctx.note(json!({ "unfinished_write_check": { "ok": returning.ok, "result": returning.result } }));
    ctx.verify("after the policy and unfinished-write probes", None)?;
    ctx.checkpoint(CheckpointMode::Full)?;
    ctx.verify("after host FULL checkpoint", None)?;

    // Restart capture: the writer stops, the host closes and reopens Db.
    w.quit()?;
    let wal_before_close = ctx.cap().wal_bytes();
    ctx.close_capture()?;
    let wal_after_close = std::fs::metadata(format!("{}-wal", ctx.db.display())).map(|m| m.len()).ok();
    ctx.open_capture()?;
    let reopened = ctx.verify("capture closed and reopened", None)?;
    ctx.note(json!({ "capture_restart": {
        "wal_bytes_before_close": wal_before_close,
        "wal_bytes_after_close": wal_after_close,
        "first_capture_after_reopen_was_snapshot": reopened["capture_snapshot"],
    }}));
    let mut w = ctx.spawn_writer()?;
    w.ok("single 20 100")?;
    w.ok("txn 5")?;
    ctx.verify("new writer after capture restart", None)?;
    w.quit()?;

    let report = ctx.report(json!({}))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}

/// SIGKILL the Bun writer mid-transaction, after commit before capture, and
/// while a host checkpoint runs; restore must equal exactly the committed prefix.
pub fn faults(root: &Path, writer: &WriterConfig, sizes: Sizes) -> Result<(Value, Vec<String>)> {
    println!("== faults");
    let mut ctx = Ctx::new(root, "faults", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    w.ok("schema")?;
    w.ok("single 100 100")?;
    ctx.verify("baseline", None)?;

    // F1: killed mid-transaction, after its frames spilled into the WAL.
    let committed = ctx.live()?;
    let txid_before = ctx.cap().txid()?;
    let wal_before = ctx.cap().wal_bytes();
    w.ok(&format!("hold {} 1024", sizes.hold_rows))?;
    let wal_holding = ctx.cap().wal_bytes();
    w.kill()?;
    let step = ctx.verify("F1 SIGKILL mid-transaction", Some(&committed))?;
    let txid_after = step["txid"].as_u64().unwrap_or(0);
    ctx.expect(
        wal_holding > wal_before,
        "F1: the open transaction did not spill frames into the WAL",
    );
    ctx.expect(txid_after == txid_before, "F1: capture recorded a position for uncommitted frames");
    ctx.note(json!({ "F1": {
        "wal_bytes_before": wal_before, "wal_bytes_while_holding": wal_holding,
        "txid_before": txid_before, "txid_after": txid_after,
    }}));
    let mut w = ctx.spawn_writer()?;
    w.ok("single 50 100")?;
    w.ok("txn 5")?;
    ctx.verify("F1 restarted writer overwrites the dead frames", None)?;
    // Restart capture too.
    w.quit()?;
    ctx.close_capture()?;
    ctx.open_capture()?;
    ctx.verify("F1 capture restarted", None)?;
    let mut w = ctx.spawn_writer()?;

    // F2: killed after commits returned, before any capture.
    let reply = w.ok("single 200 100")?;
    let acked = reply.last_id.unwrap_or(0);
    let txid_before = ctx.cap().txid()?;
    w.kill()?;
    let step = ctx.verify("F2 SIGKILL after commit, before capture", None)?;
    let restored_max = step["restored_max_item_id"].as_i64().unwrap_or(0);
    ctx.expect(restored_max == acked, format!("F2: restored max id {restored_max}, acknowledged {acked}"));
    let present = ctx.expect_acknowledged("F2", acked - 199, acked, 200)?;
    ctx.note(json!({ "F2": { "acknowledged_id": acked, "restored_max_id": restored_max, "txid_before": txid_before, "ids": present } }));
    let mut w = ctx.spawn_writer()?;

    // F3a: the host starts a TRUNCATE checkpoint while Bun holds an open
    // write transaction; Bun is killed 300 ms in, while the checkpoint waits
    // for the writer lock, and the checkpoint then completes.
    let committed = ctx.live()?;
    w.ok(&format!("hold {} 1024", sizes.hold_rows / 2))?;
    let pid = w.pid;
    let killer = std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(300));
        kill_pid(pid);
    });
    let record = ctx.checkpoint(CheckpointMode::Truncate)?;
    killer.join().ok();
    w.kill()?;
    ctx.expect(
        record.ok && record.duration_us >= 300_000.0,
        format!("F3a: TRUNCATE ok {} after {:.0} ms; it must outlast the 300 ms kill", record.ok, record.duration_us / 1000.0),
    );
    ctx.note(json!({ "F3a": { "checkpoint": record } }));
    ctx.verify("F3a SIGKILL while TRUNCATE waits on Bun's write transaction", Some(&committed))?;
    let mut w = ctx.spawn_writer()?;

    // F3b: killed inside the PASSIVE checkpoint's writer barrier while it
    // streams. The stream is paced (a commit every 0.5 ms) so the barrier
    // wins SQLite's writer lock well within its 1 s busy timeout; an
    // unpaced stream can keep it from winning at all.
    w.clear_commits();
    w.send("stream 1000000 100 500")?;
    std::thread::sleep(Duration::from_millis(200));
    let pid = w.pid;
    let killed_inside = Arc::new(AtomicBool::new(false));
    let mark = killed_inside.clone();
    let record = ctx.cap().checkpoint_passive_with_barrier_hook(Box::new(move || {
        kill_pid(pid);
        mark.store(true, Ordering::SeqCst);
        std::thread::sleep(Duration::from_millis(50));
    }))?;
    let commits = w.kill()?;
    let killed_inside = killed_inside.load(Ordering::SeqCst);
    ctx.expect(killed_inside && record.ok, "F3b: the kill did not land inside the checkpoint barrier");
    ctx.verify("F3b SIGKILL inside the PASSIVE checkpoint barrier", None)?;
    let ids = acknowledged(&mut ctx, "F3b", &commits)?;
    ctx.note(json!({ "F3b": { "checkpoint": record, "killed_inside_barrier": killed_inside, "ids": ids } }));
    let mut w = ctx.spawn_writer()?;

    // F3c: killed while a RESTART checkpoint copies a large WAL into the
    // database. The large transaction is captured first. The killer watches
    // the database file: Bun's writes and capture only touch the WAL, so the
    // file changes only once SQLite starts copying frames into it.
    w.ok(&format!("big {} 1024", sizes.ckpt_big_rows))?;
    ctx.cap().sync()?;
    let wal = ctx.cap().wal_bytes();
    w.clear_commits();
    w.send("stream 1000000 100 200")?;
    std::thread::sleep(Duration::from_millis(50));
    let pid = w.pid;
    let db_path = ctx.db.clone();
    let stamp = |path: &Path| std::fs::metadata(path).ok().map(|m| (m.len(), m.modified().ok()));
    let before = stamp(&db_path);
    let killer = std::thread::spawn(move || {
        let started = Instant::now();
        while started.elapsed() < Duration::from_secs(20) {
            if stamp(&db_path) != before {
                kill_pid(pid);
                return Some(Instant::now());
            }
            std::thread::sleep(Duration::from_micros(100));
        }
        kill_pid(pid);
        None
    });
    let record = ctx.checkpoint(CheckpointMode::Restart)?;
    let checkpoint_ended = Instant::now();
    let killed_at = killer.join().ok().flatten();
    let killed_during_copy = killed_at.is_some_and(|at| at < checkpoint_ended);
    ctx.expect(killed_during_copy, "F3c: the kill did not land while the checkpoint copied frames");
    let commits = w.kill()?;
    ctx.verify("F3c SIGKILL while a RESTART checkpoint copies a large WAL", None)?;
    let ids = acknowledged(&mut ctx, "F3c", &commits)?;
    ctx.note(json!({ "F3c": { "wal_bytes": wal, "checkpoint": record, "killed_during_copy": killed_during_copy, "ids": ids } }));

    // F4: SIGKILL at random moments in a back-to-back stream, so kills land
    // while Bun appends a commit's frames as well as between commits.
    let mut seed = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(1)
        | 1;
    let first_seed = seed;
    let mut kills = Vec::new();
    for round in 0..sizes.random_kills {
        // xorshift64
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        let delay_us = 2_000 + seed % 40_000;
        let w = ctx.spawn_writer()?;
        let mut w = w;
        w.send("stream 1000000 100 0")?;
        std::thread::sleep(Duration::from_micros(delay_us));
        let commits = w.kill()?;
        // Keep the files as the kill left them, before capture reads them;
        // they stay only for a round that fails.
        let keep = ctx.dir.join(format!("f4-kill-{round}"));
        std::fs::create_dir_all(&keep)?;
        for suffix in ["", "-wal", "-shm"] {
            let from = PathBuf::from(format!("{}{suffix}", ctx.db.display()));
            let _ = std::fs::copy(&from, keep.join(format!("cell.db{suffix}")));
        }
        let failures_before = ctx.failures.len();
        ctx.verify(&format!("F4 random SIGKILL {round} ({} ms into a hot stream)", delay_us / 1000), None)?;
        if ctx.failures.len() == failures_before {
            let _ = std::fs::remove_dir_all(&keep);
        }
        let ids = acknowledged(&mut ctx, &format!("F4 round {round}"), &commits)?;
        kills.push(json!({ "delay_us": delay_us, "ids": ids }));
    }
    ctx.note(json!({ "F4": { "seed": first_seed, "kills": kills } }));

    // After the faults: a fresh writer and a final capture restart.
    let mut w = ctx.spawn_writer()?;
    w.ok("single 20 100")?;
    w.quit()?;
    ctx.close_capture()?;
    ctx.open_capture()?;
    ctx.verify("after faults, capture restarted", None)?;

    let report = ctx.report(json!({}))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}

/// Every commit a stream acknowledged before the kill must be in the restore.
fn acknowledged(ctx: &mut Ctx, label: &str, commits: &[crate::writer::CommitEvent]) -> Result<Value> {
    match (commits.first(), commits.last()) {
        (Some(first), Some(last)) => ctx.expect_acknowledged(label, first.id, last.id, commits.len()),
        _ => ctx.expect_acknowledged(label, 0, 0, 0),
    }
}

/// SQLITE_BUSY on both sides, checkpoint completion with Bun's connection
/// open, and checkpoint starvation by a Bun reader.
pub fn contention(root: &Path, writer: &WriterConfig) -> Result<(Value, Vec<String>)> {
    println!("== contention");
    let mut ctx = Ctx::new(root, "contention", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    w.ok("schema")?;
    w.ok("single 100 100")?;
    ctx.verify("baseline", None)?;
    let mut out = serde_json::Map::new();

    // C1: every checkpoint mode with Bun connected and idle.
    let mut idle = Vec::new();
    for mode in [CheckpointMode::Passive, CheckpointMode::Full, CheckpointMode::Restart, CheckpointMode::Truncate] {
        w.ok("single 200 100")?;
        idle.push(ctx.checkpoint(mode)?);
    }
    ctx.expect(idle.iter().all(|r| r.ok && !r.pragma_busy), "C1: a checkpoint did not complete with Bun idle");
    out.insert("checkpoints_with_bun_idle".into(), json!(idle));
    ctx.verify("C1 every mode with Bun idle", None)?;
    w.quit()?;

    // C2/C3: Bun streams while the host checkpoints every 20 ms, with a
    // zero and a 5 s busy timeout on Bun's connection.
    for busy_ms in [0u64, 5000] {
        let mut w = ctx.spawn_writer_with(&writer.with_busy_timeout(busy_ms))?;
        w.send("stream 20000 100 100")?;
        let mut records = Vec::new();
        let started = Instant::now();
        let reply = loop {
            match w.recv(Duration::from_millis(20)) {
                Ok(reply) => break reply,
                Err(_) => {
                    records.push(ctx.cap().checkpoint(CheckpointMode::Passive)?);
                    if started.elapsed() > Duration::from_secs(120) {
                        anyhow::bail!("stream did not finish");
                    }
                }
            }
        };
        let completed = records.iter().filter(|r| r.ok && !r.pragma_busy).count();
        ctx.expect(reply.ok, format!("busy_timeout={busy_ms}: stream failed {:?}", reply.error));
        println!(
            "  [contention] bun busy_timeout={busy_ms}ms: {} commits, {} SQLITE_BUSY retries ({:.1} ms waiting), {} of {} host checkpoints complete",
            reply.commit_us.len(),
            reply.busy,
            reply.busy_wait_us / 1000.0,
            completed,
            records.len()
        );
        out.insert(
            format!("bun_busy_timeout_{busy_ms}ms_under_host_checkpoints"),
            json!({
                "commits": reply.commit_us.len(),
                "bun_sqlite_busy_retries": reply.busy,
                "bun_busy_wait_us": reply.busy_wait_us,
                "commit_us": summary(&reply.commit_us),
                "host_checkpoints": records.len(),
                "host_checkpoints_complete": completed,
                "host_checkpoint_us": summary(&records.iter().map(|r| r.duration_us).collect::<Vec<_>>()),
                "host_checkpoint_busy_errors": records.iter().filter(|r| r.busy_error).count(),
            }),
        );
        ctx.verify(&format!("C2 streaming with busy_timeout={busy_ms}"), None)?;
        w.quit()?;
    }

    // C4: host SQLITE_BUSY: Bun holds a write transaction open.
    let mut w = ctx.spawn_writer()?;
    let committed = ctx.live()?;
    w.ok("hold 500 100")?;
    let started = Instant::now();
    let sync = ctx.cap().sync();
    let sync_us = started.elapsed().as_secs_f64() * 1e6;
    let passive = ctx.cap().checkpoint(CheckpointMode::Passive)?;
    let truncate = ctx.cap().checkpoint(CheckpointMode::Truncate)?;
    println!(
        "  [contention] Bun holds a write txn: host sync ok {} ({:.1} ms); PASSIVE ok {} busy-error {} ({:.0} ms); TRUNCATE ok {} busy-error {} pragma-busy {} ({:.0} ms)",
        sync.is_ok(),
        sync_us / 1000.0,
        passive.ok,
        passive.busy_error,
        passive.duration_us / 1000.0,
        truncate.ok,
        truncate.busy_error,
        truncate.pragma_busy,
        truncate.duration_us / 1000.0
    );
    out.insert("host_while_bun_holds_write_txn".into(), json!({
        "sync_ok": sync.is_ok(), "sync_error": sync.err().map(|e| format!("{e:#}")), "sync_us": sync_us,
        "passive": passive, "truncate": truncate,
    }));
    w.ok("rollback")?;
    ctx.verify("C4 after Bun rolled back", Some(&committed))?;

    // C5: the same, after Bun changed the schema (capture re-verifies its
    // control tables whenever schema_version moves).
    w.ok("raw CREATE TABLE extra (x INTEGER)")?;
    w.ok("hold 500 100")?;
    let started = Instant::now();
    let sync = ctx.cap().sync();
    let sync_us = started.elapsed().as_secs_f64() * 1e6;
    println!(
        "  [contention] schema changed, Bun holds a write txn: host sync ok {} ({:.1} ms) {:?}",
        sync.is_ok(),
        sync_us / 1000.0,
        sync.as_ref().err().map(|e| format!("{e:#}"))
    );
    out.insert("host_sync_after_schema_change_while_bun_holds_write_txn".into(), json!({
        "sync_ok": sync.is_ok(), "sync_error": sync.err().map(|e| format!("{e:#}")), "sync_us": sync_us,
    }));
    w.ok("commit")?;
    ctx.verify("C5 after Bun committed", None)?;

    // C6: checkpoint starvation: a Bun reader pins a WAL read mark.
    let mut reader = ctx.spawn_writer()?;
    reader.ok("readhold")?;
    let mut pinned = Vec::new();
    for _ in 0..3 {
        w.ok("single 2000 100")?;
        ctx.cap().sync()?;
        let passive = ctx.cap().checkpoint(CheckpointMode::Passive)?;
        let truncate = ctx.cap().checkpoint(CheckpointMode::Truncate)?;
        pinned.push(json!({ "wal_bytes": ctx.cap().wal_bytes(), "passive": passive, "truncate": truncate }));
    }
    let wal_pinned = ctx.cap().wal_bytes();
    reader.ok("release")?;
    let released = ctx.checkpoint(CheckpointMode::Truncate)?;
    println!(
        "  [contention] reader pinned: WAL grew to {} KiB; after release TRUNCATE ok {} pragma-busy {} -> {} KiB",
        wal_pinned / 1024,
        released.ok,
        released.pragma_busy,
        released.wal_bytes_after / 1024
    );
    out.insert("starvation_by_bun_reader".into(), json!({ "rounds": pinned, "after_release": released }));
    ctx.verify("C6 after the reader released", None)?;
    reader.quit()?;
    w.quit()?;

    let report = ctx.report(Value::Object(out))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}

/// What the executor policy prevents: each denied statement, run raw.
pub fn unguarded(root: &Path, writer: &WriterConfig) -> Result<(Value, Vec<String>)> {
    let guard = writer.guard.clone();
    println!("== unguarded (executor policy bypassed)");
    // The adversary's writer opens without the cellguard extension.
    let writer = &writer.unguarded();
    let mut ctx = Ctx::new(root, "unguarded", writer)?;
    ctx.open_capture()?;
    let mut w = ctx.spawn_writer()?;
    w.ok("schema")?;
    w.ok("single 500 100")?;
    ctx.verify("baseline", None)?;
    let mut out = serde_json::Map::new();

    for sql in ["PRAGMA wal_checkpoint(TRUNCATE)", "PRAGMA journal_mode=DELETE", "VACUUM"] {
        let reply = w.request(&format!("raw {sql}"))?;
        println!("  [unguarded] {sql}: ok {} result {:?} error {:?}", reply.ok, reply.result, reply.error);
        w.ok("single 50 100")?;
        let step = ctx.verify(&format!("after raw {sql}"), None)?;
        out.insert(sql.into(), json!({
            "ok": reply.ok, "result": reply.result, "error": reply.error,
            "capture_snapshot_after": step["capture_snapshot"],
        }));
    }

    // locking_mode=EXCLUSIVE: Bun's next write must take an exclusive lock
    // on the database file, which the host's open connections never allow.
    // While Bun waits for it, the host captures and checkpoints.
    let reply = w.request("raw PRAGMA locking_mode=EXCLUSIVE")?;
    w.send("raw INSERT INTO items (k, v, n) VALUES ('exclusive', x'00', 0)")?;
    std::thread::sleep(Duration::from_millis(100));
    let started = Instant::now();
    let sync = ctx.cap().sync();
    let sync_us = started.elapsed().as_secs_f64() * 1e6;
    let checkpoint = ctx.cap().checkpoint(CheckpointMode::Passive)?;
    let insert = w.recv(Duration::from_secs(60))?;
    println!(
        "  [unguarded] locking_mode=EXCLUSIVE then a write: Bun insert ok {} {:?}; host sync while Bun waited ok {} ({:.0} ms) {:?}; PASSIVE ok {} ({:.0} ms)",
        insert.ok,
        insert.error,
        sync.is_ok(),
        sync_us / 1000.0,
        sync.as_ref().err().map(|e| format!("{e:#}")),
        checkpoint.ok,
        checkpoint.duration_us / 1000.0
    );
    out.insert("PRAGMA locking_mode=EXCLUSIVE".into(), json!({
        "pragma_result": reply.result,
        "bun_insert_ok": insert.ok, "bun_insert_error": insert.error,
        "host_sync_ok": sync.is_ok(), "host_sync_error": sync.err().map(|e| format!("{e:#}")),
        "host_sync_us": sync_us, "host_checkpoint": checkpoint,
    }));
    // The fence: kill the executor, then capture recovers.
    w.kill()?;
    ctx.verify("after SIGKILL of the exclusive-locking writer", None)?;

    // Capture's control tables, touched by application SQL without the
    // policy. celld's authorizer reserves them because "application SQL that
    // touches them breaks WAL capture" (crates/celld/storage.rs). Upstream,
    // a replaced _litestream_seq stops every checkpoint; the vendored
    // celld-ltx now repairs it at the next capture, so every probe must
    // leave checkpoints working.
    let mut w = ctx.spawn_writer()?;
    for (name, sql) in [
        ("DELETE FROM _litestream_seq", "exec DELETE FROM _litestream_seq"),
        ("DROP TABLE _litestream_lock", "exec DROP TABLE _litestream_lock"),
        (
            "DROP and recreate _litestream_seq with another shape",
            "exec DROP TABLE _litestream_seq; CREATE TABLE _litestream_seq (x TEXT)",
        ),
    ] {
        let reply = w.request(sql)?;
        w.ok("single 50 100")?;
        let sync = ctx.cap().sync();
        let passive = ctx.cap().checkpoint(CheckpointMode::Passive)?;
        let truncate = ctx.cap().checkpoint(CheckpointMode::Truncate)?;
        w.ok("single 50 100")?;
        let step = ctx.verify(&format!("after raw {name}"), None);
        println!(
            "  [unguarded] {name}: Bun ok {}; host sync ok {} {:?}; PASSIVE ok {} {:?}; TRUNCATE ok {} {:?}; restore==live afterwards {:?}",
            reply.ok,
            sync.is_ok(),
            sync.as_ref().err().map(|e| format!("{e:#}")),
            passive.ok,
            passive.error,
            truncate.ok,
            truncate.error,
            step.as_ref().map(|s| s["restore_equals_live"].clone()).map_err(|e| format!("{e:#}")),
        );
        ctx.expect(
            sync.is_ok() && passive.ok && truncate.ok,
            format!("{name}: checkpoints did not survive (PASSIVE {:?}, TRUNCATE {:?})", passive.error, truncate.error),
        );
        out.insert(name.into(), json!({
            "bun_ok": reply.ok, "bun_error": reply.error,
            "host_sync_ok": sync.is_ok(), "host_sync_error": sync.err().map(|e| format!("{e:#}")),
            "passive": passive, "truncate": truncate,
            "verify": step.as_ref().map(|s| s.clone()).map_err(|e| format!("{e:#}")).unwrap_or_else(|e| json!({ "error": e })),
        }));
    }
    w.quit()?;

    // The same replacement with the guard loaded: refused outright, on a
    // fresh database.
    let mut guarded = Ctx::new(root, "unguarded-guarded", &WriterConfig { guard: guard.clone(), ..writer.clone() })?;
    guarded.open_capture()?;
    let mut w = guarded.spawn_writer()?;
    w.ok("schema")?;
    w.ok("single 50 100")?;
    let reply = w.request("exec DROP TABLE _litestream_seq; CREATE TABLE _litestream_seq (x TEXT)")?;
    w.ok("single 50 100")?;
    let passive = guarded.cap().checkpoint(CheckpointMode::Passive)?;
    let truncate = guarded.cap().checkpoint(CheckpointMode::Truncate)?;
    guarded.verify("guarded: replacement refused, checkpoints work", None)?;
    guarded.expect(!reply.ok && passive.ok && truncate.ok, "guarded replacement of _litestream_seq was not refused");
    println!(
        "  [unguarded] with the guard: replacement ok {} {:?}; PASSIVE ok {}; TRUNCATE ok {}",
        reply.ok, reply.error, passive.ok, truncate.ok
    );
    out.insert("with the guard: DROP and recreate _litestream_seq".into(), json!({
        "bun_ok": reply.ok, "bun_error": reply.error, "passive": passive, "truncate": truncate,
    }));
    w.quit()?;
    guarded.close_capture()?;
    ctx.failures.append(&mut guarded.failures);

    let report = ctx.report(Value::Object(out))?;
    ctx.close_capture()?;
    Ok((report, ctx.failures))
}
