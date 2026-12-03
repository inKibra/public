//! The host side: celld-ltx's `Db` (WAL capture, the long-lived read lock,
//! checkpoints) and a `Replica` that ships each captured L0 file to a local
//! filesystem replica. Checkpoints happen only when the host asks.

use anyhow::{Context, Result};
use celld_ltx::client::file::FileReplicaClient;
use celld_ltx::client::ReplicaClient;
use celld_ltx::db::{CheckpointMode, Db};
use celld_ltx::replica::{self, Replica, RestorePlanStats};
use celld_ltx::TXID;
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub fn now_us() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs_f64() * 1e6)
        .unwrap_or(0.0)
}

/// One capture pass: WAL → local L0 LTX → replica.
#[derive(Debug, Clone, Copy, Serialize)]
pub struct SyncRecord {
    pub start_us: f64,
    pub end_us: f64,
    pub txid: u64,
    pub snapshot: bool,
    pub wal_read_bytes: u64,
    /// `Db::sync`: read the WAL, encode and write the local L0 file.
    pub capture_us: f64,
    /// The local L0 file's fsync, part of `capture_us`.
    pub fsync_us: f64,
    /// `Replica::sync`: copy the L0 file to the replica (write + fsync).
    pub ship_us: f64,
}

impl SyncRecord {
    pub fn duration_us(&self) -> f64 {
        self.end_us - self.start_us
    }
}

/// One host checkpoint and what SQLite reported for it.
#[derive(Debug, Clone, Serialize)]
pub struct CheckpointRecord {
    pub mode: &'static str,
    pub ok: bool,
    pub busy_error: bool,
    pub error: Option<String>,
    /// `PRAGMA wal_checkpoint` column 0: a lock stopped it early.
    pub pragma_busy: bool,
    /// PASSIVE only: from the call to holding the writer barrier (the
    /// pre-checkpoint capture, the wait for SQLite's writer lock and the
    /// sealing capture).
    pub barrier_us: Option<f64>,
    pub wal_frames: u64,
    pub backfilled: u64,
    pub wal_restarted: bool,
    pub duration_us: f64,
    pub wal_bytes_before: u64,
    pub wal_bytes_after: u64,
    pub txid_after: u64,
}

pub fn mode_name(mode: CheckpointMode) -> &'static str {
    match mode {
        CheckpointMode::Passive => "PASSIVE",
        CheckpointMode::Full => "FULL",
        CheckpointMode::Restart => "RESTART",
        CheckpointMode::Truncate => "TRUNCATE",
    }
}

pub struct Capture {
    rt: tokio::runtime::Runtime,
    replica: Replica<FileReplicaClient>,
    db_path: PathBuf,
}

impl Capture {
    /// Opens (or reopens) capture. Must complete before a writer opens the
    /// database: `Db::open` recovers a torn WAL header first.
    pub fn open(db_path: &Path, replica_dir: &Path) -> Result<Self> {
        let mut db = Db::open(db_path).with_context(|| format!("Db::open {}", db_path.display()))?;
        // Host-controlled checkpoints only: disable all three of celld-ltx's
        // automatic triggers (PASSIVE at 1000 pages, TRUNCATE at a page
        // count, and the 60 s timer).
        db.min_checkpoint_page_n = u32::MAX;
        db.truncate_page_n = 0;
        db.checkpoint_interval = Duration::ZERO;
        let client = FileReplicaClient::new(replica_dir.to_string_lossy().into_owned());
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?;
        Ok(Self {
            rt,
            replica: Replica::new(db, client),
            db_path: db_path.to_path_buf(),
        })
    }

    fn db(&mut self) -> &mut Db {
        self.replica.db_mut().expect("capture owns its Db")
    }

    pub fn sync(&mut self) -> Result<SyncRecord> {
        let start_us = now_us();
        self.db().sync().context("Db::sync")?;
        let captured_us = now_us();
        let timing = self.db().last_sync_timing();
        self.rt.block_on(self.replica.sync()).context("Replica::sync")?;
        let end_us = now_us();
        let txid = self.txid()?;
        Ok(SyncRecord {
            start_us,
            end_us,
            txid,
            snapshot: timing.snapshot,
            wal_read_bytes: timing.wal_read_bytes,
            capture_us: captured_us - start_us,
            fsync_us: timing.fsync_us as f64,
            ship_us: end_us - captured_us,
        })
    }

    pub fn txid(&mut self) -> Result<u64> {
        Ok(self.db().pos()?.txid.0)
    }

    pub fn checkpoint(&mut self, mode: CheckpointMode) -> Result<CheckpointRecord> {
        self.checkpoint_inner(mode, None)
    }

    /// A PASSIVE checkpoint that runs `hook` while it holds the writer barrier.
    pub fn checkpoint_passive_with_barrier_hook(
        &mut self,
        hook: Box<dyn FnOnce() + Send>,
    ) -> Result<CheckpointRecord> {
        self.checkpoint_inner(CheckpointMode::Passive, Some(hook))
    }

    fn checkpoint_inner(
        &mut self,
        mode: CheckpointMode,
        hook: Option<Box<dyn FnOnce() + Send>>,
    ) -> Result<CheckpointRecord> {
        let wal_bytes_before = self.wal_bytes();
        let started = Instant::now();
        // Every PASSIVE checkpoint goes through the barrier hook so the time
        // to win SQLite's writer lock is visible.
        let barrier_at = Arc::new(Mutex::new(None));
        let result = if mode == CheckpointMode::Passive {
            let mark = barrier_at.clone();
            let hook: Box<dyn FnOnce() + Send> = Box::new(move || {
                *mark.lock().unwrap() = Some(Instant::now());
                if let Some(hook) = hook {
                    hook();
                }
            });
            celld_ltx::internal::db::checkpoint_passive_with_barrier_hook(self.db(), hook)
        } else {
            self.db().checkpoint(mode)
        };
        let duration_us = started.elapsed().as_secs_f64() * 1e6;
        let barrier_us = barrier_at
            .lock()
            .unwrap()
            .map(|at| at.duration_since(started).as_secs_f64() * 1e6);
        let timing = self.db().last_sync_timing();
        let (ok, busy_error, error) = match &result {
            Ok(()) => (true, false, None),
            Err(error) => (
                false,
                celld_ltx::internal::db::is_sqlite_busy_error(error),
                Some(error.to_string()),
            ),
        };
        // A checkpoint captures before and after itself; ship what it wrote.
        if ok {
            self.rt.block_on(self.replica.sync()).context("Replica::sync after checkpoint")?;
        }
        Ok(CheckpointRecord {
            mode: mode_name(mode),
            ok,
            busy_error,
            error,
            pragma_busy: timing.checkpoint_busy != 0,
            barrier_us,
            wal_frames: timing.checkpoint_wal_frames,
            backfilled: timing.checkpoint_backfilled,
            wal_restarted: timing.checkpoint_restarts != 0,
            duration_us,
            wal_bytes_before,
            wal_bytes_after: self.wal_bytes(),
            txid_after: self.txid()?,
        })
    }

    pub fn wal_bytes(&self) -> u64 {
        let mut wal = self.db_path.clone().into_os_string();
        wal.push("-wal");
        std::fs::metadata(wal).map(|m| m.len()).unwrap_or(0)
    }

    pub fn client(&self) -> &FileReplicaClient {
        &self.replica.client
    }

    /// Runs a celld-ltx future on the capture's runtime.
    pub fn block_on<F: std::future::Future>(&self, future: F) -> F::Output {
        self.rt.block_on(future)
    }

    /// Restores the replica into `out`, at `txid` (0 = latest).
    pub fn restore(&self, out: &Path, txid: u64) -> Result<RestorePlanStats> {
        self.rt
            .block_on(replica::restore(self.client(), out, TXID(txid)))
            .with_context(|| format!("restore txid {txid} into {}", out.display()))
    }

    /// The replica's L0 chain as `(min, max)` TXID pairs, in order.
    pub fn l0_chain(&self) -> Result<Vec<(u64, u64)>> {
        let mut files = self.rt.block_on(self.client().ltx_files(0, TXID(0)))?;
        files.sort_by_key(|f| f.min_txid);
        Ok(files.iter().map(|f| (f.min_txid.0, f.max_txid.0)).collect())
    }

    /// Closes capture the way a host does on eviction.
    pub fn close(self) -> Result<()> {
        if let Some(db) = self.replica.into_db() {
            db.close()?;
        }
        Ok(())
    }
}
