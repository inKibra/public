//! inKibra Cell: capture must not record a commit SQLite never published.
//!
//! A writer killed after writing a commit's frames to the WAL file, but
//! before publishing them in the wal-index (`-shm`), leaves a commit that is
//! valid in the file's checksum chain and invisible to every reader. The next
//! writer appends from the wal-index's `mxFrame` and overwrites it. Upstream
//! celld-ltx walked the file's chain and captured that commit, forking the
//! replica from the database. Here the kill is reproduced deterministically:
//! commit, then put the wal-index header back to its state before the commit.
//! See the storage handoff spike.

// A test edits `-shm` directly, outside celld's injected node filesystem.
#![allow(clippy::disallowed_methods)]

use celld_ltx::client::file::FileReplicaClient;
use celld_ltx::db::Db;
use celld_ltx::replica::{self, Replica};
use celld_ltx::TXID;
use rusqlite::Connection;
use std::fs::OpenOptions;
use std::os::unix::fs::FileExt;
use std::path::Path;

/// The two WalIndexHdr copies at the start of `-shm`.
const WAL_INDEX_HEADERS: usize = 96;

fn rows(path: &Path) -> Vec<String> {
    let conn = Connection::open(path).unwrap();
    let mut statement = conn.prepare("SELECT k FROM items ORDER BY id").unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

fn writer(path: &Path) -> Connection {
    let conn = Connection::open(path).unwrap();
    conn.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    conn
}

#[test]
fn an_unpublished_commit_is_not_captured() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cell.db");
    let shm_path = dir.path().join("cell.db-shm");
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
    let db = Db::open(&path).unwrap();
    let client = FileReplicaClient::new(dir.path().join("replica").to_string_lossy().into_owned());
    let mut replica = Replica::new(db, client);
    let capture = |replica: &mut Replica<FileReplicaClient>| {
        replica.db_mut().unwrap().sync().unwrap();
        rt.block_on(replica.sync()).unwrap();
    };
    let restored = |replica: &Replica<FileReplicaClient>, name: &str| {
        let out = dir.path().join(name);
        rt.block_on(replica::restore(&replica.client, &out, TXID(0))).unwrap();
        rows(&out)
    };

    let app = writer(&path);
    app.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, k TEXT); INSERT INTO items (k) VALUES ('committed');")
        .unwrap();
    capture(&mut replica);

    // The kill: the commit's frames reach the WAL file, its wal-index update
    // does not. The handle stays open until the end: closing a descriptor of
    // `-shm` would drop this process's SQLite locks on it.
    let shm = OpenOptions::new().read(true).write(true).open(&shm_path).unwrap();
    let mut before = vec![0u8; WAL_INDEX_HEADERS];
    shm.read_exact_at(&mut before, 0).unwrap();
    app.execute_batch("INSERT INTO items (k) VALUES ('unpublished');").unwrap();
    drop(app);
    shm.write_all_at(&before, 0).unwrap();

    // Readers see only the published commit, and so must the replica.
    assert_eq!(rows(&path), ["committed"]);
    capture(&mut replica);
    assert_eq!(restored(&replica, "after-kill.db"), ["committed"], "capture recorded an unpublished commit");

    // The next writer overwrites the unpublished frames; capture follows.
    let app = writer(&path);
    app.execute_batch("INSERT INTO items (k) VALUES ('next');").unwrap();
    capture(&mut replica);
    assert_eq!(rows(&path), ["committed", "next"]);
    assert_eq!(restored(&replica, "after-next.db"), ["committed", "next"]);

    drop(app);
    drop(replica);
    drop(shm);
}

/// SQLite's WAL checksum over `data`, words read in the given byte order.
fn checksum(big_endian: bool, data: &[u8]) -> (u32, u32) {
    celld_ltx::wal_checksum(big_endian, 0, 0, data)
}

/// Rewrites both wal-index header copies with `edit` applied, re-signed.
fn rewrite_header(shm: &std::fs::File, edit: impl Fn(&mut [u8])) {
    let mut header = vec![0u8; 48];
    shm.read_exact_at(&mut header, 0).unwrap();
    edit(&mut header);
    let (s0, s1) = checksum(header[13] != 0, &header[..40]);
    header[40..44].copy_from_slice(&s0.to_ne_bytes());
    header[44..48].copy_from_slice(&s1.to_ne_bytes());
    shm.write_all_at(&header, 0).unwrap();
    shm.write_all_at(&header, 48).unwrap();
}

fn open_fds() -> usize {
    std::fs::read_dir("/proc/self/fd").map(|d| d.count()).unwrap_or(0)
}

/// A wal-index header that settled on a newer WAL generation than the file
/// (a writer restarted the WAL and died before writing its first frame):
/// capture keeps working and never opens another handle per pass.
#[test]
fn a_newer_generation_header_neither_fails_capture_nor_leaks_handles() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cell.db");
    let mut db = Db::open(&path).unwrap();
    let app = writer(&path);
    app.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, k TEXT); INSERT INTO items (k) VALUES ('a');")
        .unwrap();
    db.sync().unwrap();

    let shm = OpenOptions::new().read(true).write(true).open(dir.path().join("cell.db-shm")).unwrap();
    rewrite_header(&shm, |h| h[32] ^= 0xff);
    db.sync().unwrap();
    let fds = open_fds();
    for _ in 0..50 {
        db.sync().expect("a settled header of a newer generation is not an error");
    }
    // Other tests share the process, so allow their noise; the old code
    // opened one more handle on every one of these passes.
    assert!(open_fds() < fds + 10, "capture opened handles per pass");
    drop(app);
    drop(db);
    drop(shm);
}
