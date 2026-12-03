//! Checks against the replica: restore at a release's TXID and look for
//! the writes the release depended on.

use anyhow::{Context, Result};
use celld_ltx::client::file::FileReplicaClient;
use celld_ltx::{replica, TXID};
use inkibra_cell_sqlite::verify::{dump, integrity_check, Dump};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static RESTORES: AtomicU64 = AtomicU64::new(0);

/// Restores `replica` at `txid` (0: latest) into a fresh file under `scratch`.
/// celld-ltx's restore runs on its own runtime, on its own thread.
pub fn restore(replica: &Path, scratch: &Path, txid: u64) -> Result<PathBuf> {
    let n = RESTORES.fetch_add(1, Ordering::SeqCst);
    std::fs::create_dir_all(scratch)?;
    let out = scratch.join(format!("restore-{n}.db"));
    let client = FileReplicaClient::new(replica.to_string_lossy().into_owned());
    let target = out.clone();
    std::thread::scope(|scope| {
        scope
            .spawn(move || -> Result<()> {
                let rt = tokio::runtime::Builder::new_current_thread()
                    .enable_all()
                    .build()?;
                rt.block_on(replica::restore(&client, &target, TXID(txid)))
                    .with_context(|| format!("restore txid {txid}"))?;
                Ok(())
            })
            .join()
            .map_err(|_| anyhow::anyhow!("restore thread panicked"))?
    })?;
    Ok(out)
}

/// Which of `ids` the `items` table holds at `txid`.
pub fn ids_at(
    replica: &Path,
    scratch: &Path,
    txid: u64,
    ids: &BTreeSet<i64>,
) -> Result<BTreeSet<i64>> {
    let out = restore(replica, scratch, txid)?;
    let present = ids_in(&out, ids);
    let _ = std::fs::remove_file(&out);
    present
}

/// Which of `ids` the `items` table of the database at `path` holds.
pub fn ids_in(path: &Path, ids: &BTreeSet<i64>) -> Result<BTreeSet<i64>> {
    if ids.is_empty() {
        return Ok(BTreeSet::new());
    }
    let conn =
        rusqlite::Connection::open_with_flags(path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let list = ids.iter().map(i64::to_string).collect::<Vec<_>>().join(",");
    let mut statement = match conn.prepare(&format!("SELECT id FROM items WHERE id IN ({list})")) {
        Ok(statement) => statement,
        // No items table yet at this position.
        Err(_) => return Ok(BTreeSet::new()),
    };
    let rows = statement.query_map([], |row| row.get::<_, i64>(0))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

/// Per TXID, the released ids a restore at that TXID lacks.
pub type Missing = Vec<(u64, Vec<i64>)>;

/// For every TXID, the ids released at it that a restore there lacks, and
/// how many positions were restored.
pub fn missing_at_release(
    replica: &Path,
    scratch: &Path,
    by_txid: &BTreeMap<u64, BTreeSet<i64>>,
) -> Result<(usize, Missing)> {
    let mut restores = 0;
    let mut missing = Vec::new();
    for (txid, ids) in by_txid {
        if ids.is_empty() {
            continue;
        }
        let present = ids_at(replica, scratch, *txid, ids)?;
        restores += 1;
        let lost: Vec<i64> = ids.difference(&present).copied().collect();
        if !lost.is_empty() {
            missing.push((*txid, lost));
        }
    }
    Ok((restores, missing))
}

/// The latest restore against the live database: equal, and intact.
pub fn latest_equals_live(
    replica: &Path,
    scratch: &Path,
    live: &Path,
) -> Result<(bool, String, Dump)> {
    let out = restore(replica, scratch, 0)?;
    let restored = dump(&out)?;
    let integrity = integrity_check(&out)?;
    let live = dump(live)?;
    let _ = std::fs::remove_file(&out);
    Ok((restored.app_hash == live.app_hash, integrity, live))
}
