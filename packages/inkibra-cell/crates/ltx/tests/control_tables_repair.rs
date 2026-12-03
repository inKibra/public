//! inKibra Cell: capture repairs a capture control table that another
//! connection replaced, so checkpoints keep working.
//!
//! Without the repair, `DROP TABLE _litestream_seq; CREATE TABLE
//! _litestream_seq (x TEXT)` (or a view, or a trigger on it) makes every
//! checkpoint's sealing write fail and the WAL can never be checkpointed.
//! See the storage handoff spike.

use celld_ltx::client::file::FileReplicaClient;
use celld_ltx::db::{CheckpointMode, Db};
use celld_ltx::replica::{self, Replica};
use celld_ltx::TXID;
use rusqlite::Connection;
use std::path::Path;

fn rows(path: &Path) -> Vec<(i64, String)> {
    let conn = Connection::open(path).unwrap();
    let mut statement = conn.prepare("SELECT id, k FROM items ORDER BY id").unwrap();
    statement
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

fn control_shape(conn: &Connection) -> Vec<String> {
    let mut statement = conn
        .prepare(
            "SELECT type || ' ' || name FROM sqlite_schema \
             WHERE name LIKE '_litestream_%' OR tbl_name LIKE '_litestream_%' ORDER BY 1",
        )
        .unwrap();
    statement
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap()
}

fn tamper_then_checkpoint(tamper: &str) {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("cell.db");
    let replica_dir = dir.path().join("replica");
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();

    let db = Db::open(&path).unwrap();
    let mut replica = Replica::new(db, FileReplicaClient::new(replica_dir.to_string_lossy().into_owned()));
    let app = Connection::open(&path).unwrap();
    app.pragma_update(None, "wal_autocheckpoint", 0).unwrap();
    app.execute_batch("CREATE TABLE items (id INTEGER PRIMARY KEY, k TEXT); INSERT INTO items (k) VALUES ('a'), ('b');")
        .unwrap();
    replica.db_mut().unwrap().sync().unwrap();
    rt.block_on(replica.sync()).unwrap();

    app.execute_batch(tamper).unwrap();
    app.execute_batch("INSERT INTO items (k) VALUES ('c');").unwrap();

    // The next capture repairs the tables; every checkpoint mode then works.
    let db = replica.db_mut().unwrap();
    db.sync().unwrap();
    for mode in [CheckpointMode::Passive, CheckpointMode::Restart, CheckpointMode::Truncate] {
        db.checkpoint(mode).unwrap_or_else(|e| panic!("{mode:?} checkpoint after `{tamper}`: {e}"));
    }
    db.sync().unwrap();
    rt.block_on(replica.sync()).unwrap();

    assert_eq!(
        control_shape(&app),
        ["table _litestream_lock", "table _litestream_seq"],
        "control tables after `{tamper}`"
    );
    let seq_columns: Vec<String> = app
        .prepare("SELECT name FROM pragma_table_info('_litestream_seq')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<Vec<_>>>()
        .unwrap();
    assert_eq!(seq_columns, ["id", "seq"]);

    let out = dir.path().join("restored.db");
    rt.block_on(replica::restore(&replica.client, &out, TXID(0))).unwrap();
    assert_eq!(rows(&out), rows(&path), "restore after `{tamper}`");
    let integrity: String = Connection::open(&out)
        .unwrap()
        .query_row("PRAGMA integrity_check", [], |row| row.get(0))
        .unwrap();
    assert_eq!(integrity, "ok");
}

#[test]
fn repairs_a_reshaped_seq_table() {
    tamper_then_checkpoint("DROP TABLE _litestream_seq; CREATE TABLE _litestream_seq (x TEXT);");
}

#[test]
fn repairs_a_view_in_place_of_the_lock_table() {
    tamper_then_checkpoint("DROP TABLE _litestream_lock; CREATE VIEW _litestream_lock AS SELECT 1 AS id;");
}

#[test]
fn removes_a_trigger_that_aborts_sealing_writes() {
    tamper_then_checkpoint(
        "CREATE TRIGGER no_seal BEFORE UPDATE ON _litestream_seq BEGIN SELECT RAISE(ABORT, 'no'); END; \
         CREATE TRIGGER no_seal_insert BEFORE INSERT ON _litestream_seq BEGIN SELECT RAISE(ABORT, 'no'); END;",
    );
}

#[test]
fn leaves_intact_tables_alone() {
    // A schema change that does not touch the control tables.
    tamper_then_checkpoint("CREATE INDEX items_k ON items (k);");
}

#[test]
fn repairs_a_lock_table_with_a_constraint_that_rejects_the_barrier() {
    tamper_then_checkpoint(
        "DROP TABLE _litestream_lock; CREATE TABLE _litestream_lock (id INTEGER CHECK (id < 0));",
    );
}

#[test]
fn removes_an_index_on_a_control_table() {
    tamper_then_checkpoint(
        "CREATE UNIQUE INDEX no_second_seq ON _litestream_seq (seq);",
    );
}

#[test]
fn removes_an_index_squatting_a_control_table_name() {
    tamper_then_checkpoint(
        "DROP TABLE _litestream_lock; CREATE INDEX _litestream_lock ON items (k);",
    );
}
