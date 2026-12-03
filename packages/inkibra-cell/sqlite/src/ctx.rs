//! One scenario's world: a fresh database file, its capture, its replica,
//! and the log of verified steps.

use crate::capture::{Capture, CheckpointRecord};
use crate::verify::{chain_is_contiguous, dump, integrity_check, Dump};
use crate::writer::{BunWriter, WriterConfig};
use anyhow::{Context, Result};
use celld_ltx::db::CheckpointMode;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};

pub struct Ctx {
    pub name: String,
    pub dir: PathBuf,
    pub db: PathBuf,
    pub writer: WriterConfig,
    cap: Option<Capture>,
    /// Every verified position: the TXID and the live database's hash there.
    pub history: Vec<(u64, String)>,
    pub steps: Vec<Value>,
    pub failures: Vec<String>,
    restores: u64,
    last_txid: u64,
}

impl Ctx {
    pub fn new(root: &Path, name: &str, writer: &WriterConfig) -> Result<Self> {
        let dir = root.join(name);
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("replica"))?;
        std::fs::create_dir_all(dir.join("restores"))?;
        Ok(Self {
            name: name.to_string(),
            db: dir.join("cell.db"),
            dir,
            writer: writer.clone(),
            cap: None,
            history: Vec::new(),
            steps: Vec::new(),
            failures: Vec::new(),
            restores: 0,
            last_txid: 0,
        })
    }

    pub fn open_capture(&mut self) -> Result<()> {
        let replica = self.dir.join("replica");
        self.cap = Some(Capture::open(&self.db, &replica)?);
        Ok(())
    }

    pub fn close_capture(&mut self) -> Result<()> {
        if let Some(cap) = self.cap.take() {
            cap.close()?;
        }
        Ok(())
    }

    pub fn cap(&mut self) -> &mut Capture {
        self.cap.as_mut().expect("capture is open")
    }

    pub fn spawn_writer(&self) -> Result<BunWriter> {
        BunWriter::spawn(&self.writer, &self.db)
    }

    pub fn spawn_writer_with(&self, config: &WriterConfig) -> Result<BunWriter> {
        BunWriter::spawn(config, &self.db)
    }

    pub fn expect(&mut self, ok: bool, what: impl Into<String>) {
        if !ok {
            let what = what.into();
            eprintln!("  FAIL [{}] {what}", self.name);
            self.failures.push(format!("{}: {what}", self.name));
        }
    }

    pub fn live(&self) -> Result<Dump> {
        dump(&self.db)
    }

    fn next_restore_path(&mut self) -> PathBuf {
        self.restores += 1;
        self.dir.join("restores").join(format!("r{:04}.db", self.restores))
    }

    /// Restores the replica at `txid` (0 = latest) into a fresh file and dumps it.
    pub fn restore_dump(&mut self, txid: u64) -> Result<(Dump, String, usize, u64)> {
        let out = self.next_restore_path();
        let stats = self.cap().restore(&out, txid)?;
        let restored = dump(&out)?;
        let integrity = integrity_check(&out)?;
        let _ = std::fs::remove_file(&out);
        Ok((restored, integrity, stats.objects, stats.bytes))
    }

    /// Restores the latest position and counts the `items` rows with ids in
    /// `first..=last`: whether every acknowledged id survived.
    pub fn restored_ids_present(&mut self, first: i64, last: i64) -> Result<i64> {
        let out = self.next_restore_path();
        self.cap().restore(&out, 0)?;
        let present = rusqlite::Connection::open_with_flags(
            &out,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?
        .query_row(
            "SELECT count(*) FROM items WHERE id BETWEEN ?1 AND ?2",
            [first, last],
            |row| row.get(0),
        )?;
        let _ = std::fs::remove_file(&out);
        Ok(present)
    }

    /// Restores position `txid` and counts how many of `ids` it holds.
    pub fn restored_ids_at(&mut self, txid: u64, ids: &[i64]) -> Result<i64> {
        let out = self.next_restore_path();
        self.cap().restore(&out, txid)?;
        let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
        let present = rusqlite::Connection::open_with_flags(
            &out,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
        )?
        .query_row(&format!("SELECT count(*) FROM items WHERE id IN ({list})"), [], |row| row.get(0))?;
        let _ = std::fs::remove_file(&out);
        Ok(present)
    }

    /// Checks that a restore holds every acknowledged commit (ids
    /// `first..=last`, `count` of them, contiguous because nothing deletes
    /// during a stream) and returns a JSON note.
    pub fn expect_acknowledged(&mut self, label: &str, first: i64, last: i64, count: usize) -> Result<Value> {
        let present = if count == 0 { 0 } else { self.restored_ids_present(first, last)? };
        let ok = present == count as i64 && (count == 0 || last - first + 1 == count as i64);
        self.expect(ok, format!("{label}: {present} of {count} acknowledged ids restored"));
        Ok(json!({ "acknowledged": count, "first_id": first, "last_id": last, "restored": present }))
    }

    /// Captures, then checks that a restore of the replica equals the live
    /// database, that its integrity check passes, that the position never
    /// went backwards and that the L0 chain has no gap. With `expected`, the
    /// live database must also equal that state (the committed prefix).
    pub fn verify(&mut self, label: &str, expected: Option<&Dump>) -> Result<Value> {
        let sync = self.cap().sync().with_context(|| format!("sync at {label}"))?;
        let wal_bytes = self.cap().wal_bytes();
        let live = self.live()?;
        let (restored, integrity, objects, bytes) = self.restore_dump(0)?;
        let chain = self.cap().l0_chain()?;
        let contiguous = chain_is_contiguous(&chain);
        let equal = restored == live;
        let monotonic = sync.txid >= self.last_txid;
        let prefix_ok = expected.is_none_or(|e| e.app_hash == live.app_hash);
        self.expect(equal, format!("{label}: restore differs from live"));
        self.expect(integrity == "ok", format!("{label}: integrity_check {integrity}"));
        self.expect(monotonic, format!("{label}: txid went back {} -> {}", self.last_txid, sync.txid));
        self.expect(contiguous, format!("{label}: L0 chain has a gap {chain:?}"));
        self.expect(prefix_ok, format!("{label}: live database is not the committed prefix"));
        self.last_txid = sync.txid;
        self.history.push((sync.txid, live.hash.clone()));
        let step = json!({
            "step": label,
            "txid": sync.txid,
            "restore_equals_live": equal,
            "integrity": integrity,
            "monotonic": monotonic,
            "chain_contiguous": contiguous,
            "chain_files": chain.len(),
            "committed_prefix": expected.map(|_| prefix_ok),
            "rows": live.rows,
            "max_item_id": live.max_item_id,
            "restored_max_item_id": restored.max_item_id,
            "capture_snapshot": sync.snapshot,
            "capture_us": sync.duration_us().round(),
            "wal_bytes": wal_bytes,
            "restore_files": objects,
            "restore_bytes": bytes,
        });
        println!(
            "  [{}] {label}: txid {} restore==live {equal} integrity {integrity} wal {} KiB",
            self.name,
            sync.txid,
            wal_bytes / 1024
        );
        self.steps.push(step.clone());
        Ok(step)
    }

    pub fn checkpoint(&mut self, mode: CheckpointMode) -> Result<CheckpointRecord> {
        let record = self.cap().checkpoint(mode)?;
        println!(
            "  [{}] checkpoint {}: ok {} busy-error {} pragma-busy {} frames {} backfilled {} restarted {} wal {} -> {} KiB ({:.1} ms)",
            self.name,
            record.mode,
            record.ok,
            record.busy_error,
            record.pragma_busy,
            record.wal_frames,
            record.backfilled,
            record.wal_restarted,
            record.wal_bytes_before / 1024,
            record.wal_bytes_after / 1024,
            record.duration_us / 1000.0
        );
        self.steps.push(json!({ "checkpoint": record }));
        Ok(record)
    }

    pub fn note(&mut self, value: Value) {
        self.steps.push(value);
    }

    /// Restores every verified position again and compares each with the
    /// live hash recorded there: point-in-time restore across checkpoints,
    /// faults and capture restarts.
    pub fn point_in_time(&mut self) -> Result<Value> {
        let history = self.history.clone();
        let mut checked = 0;
        let mut mismatched = Vec::new();
        let mut seen = std::collections::BTreeMap::new();
        // A TXID verified twice must have the same state both times.
        for (txid, hash) in &history {
            if let Some(previous) = seen.insert(*txid, hash.clone()) {
                if previous != *hash {
                    mismatched.push(json!({ "txid": txid, "reason": "same txid, different live state" }));
                }
            }
        }
        for (txid, hash) in seen {
            if txid == 0 {
                continue;
            }
            let (restored, integrity, _, _) = self.restore_dump(txid)?;
            checked += 1;
            if restored.hash != hash || integrity != "ok" {
                mismatched.push(json!({ "txid": txid, "integrity": integrity }));
            }
        }
        let ok = mismatched.is_empty();
        self.expect(ok, format!("point-in-time restores mismatched: {mismatched:?}"));
        println!("  [{}] point-in-time: {checked} positions restored, all equal {ok}", self.name);
        Ok(json!({ "positions": checked, "all_equal": ok, "mismatched": mismatched }))
    }

    pub fn report(&mut self, extra: Value) -> Result<Value> {
        let point_in_time = self.point_in_time()?;
        Ok(self.report_with(point_in_time, extra))
    }

    /// `report` with point-in-time restores already run (capture may be closed).
    pub fn report_with(&self, point_in_time: Value, extra: Value) -> Value {
        json!({
            "scenario": self.name,
            "steps": self.steps,
            "point_in_time": point_in_time,
            "failures": self.failures,
            "extra": extra,
        })
    }
}
