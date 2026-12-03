//! Equality between the live database and a restore from the replica:
//! schema and every row of every table (capture's control tables included)
//! hashed in a canonical order, plus `PRAGMA integrity_check`.

use anyhow::{Context, Result};
use rusqlite::types::ValueRef;
use rusqlite::{Connection, OpenFlags};
use serde::Serialize;
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::path::Path;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Dump {
    /// Schema and every row, capture's control tables included.
    pub hash: String,
    /// The application's tables only: capture's own control-table writes
    /// (a checkpoint bumps `_litestream_seq`) leave it unchanged.
    pub app_hash: String,
    pub rows: BTreeMap<String, i64>,
    pub max_item_id: Option<i64>,
}

/// Reads `path` in one read transaction. The live database is read through
/// its WAL like any other reader.
pub fn dump(path: &Path) -> Result<Dump> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .with_context(|| format!("open {}", path.display()))?;
    conn.busy_timeout(std::time::Duration::from_secs(10))?;
    conn.execute_batch("BEGIN")?;
    let mut hasher = Sha256::new();
    let mut app = Sha256::new();
    let mut tables = Vec::new();
    {
        let mut schema = conn.prepare(
            "SELECT type, name, tbl_name, coalesce(sql, '') FROM sqlite_schema ORDER BY type, name",
        )?;
        let mut rows = schema.query([])?;
        while let Some(row) = rows.next()? {
            let kind: String = row.get(0)?;
            let name: String = row.get(1)?;
            let sql: String = row.get(3)?;
            let entry = format!("{kind}\0{name}\0{sql}\0");
            hasher.update(entry.as_bytes());
            if !celld_ltx::db::is_control_table(&name) {
                app.update(entry.as_bytes());
            }
            if kind == "table" && !name.starts_with("sqlite_") {
                tables.push(name);
            }
        }
    }
    let mut counts = BTreeMap::new();
    for table in &tables {
        let mut statement = conn.prepare(&format!("SELECT * FROM \"{table}\" ORDER BY rowid"))?;
        let columns = statement.column_count();
        let mut rows = statement.query([])?;
        let mut count = 0i64;
        let mut bytes = format!("table\0{table}\0").into_bytes();
        while let Some(row) = rows.next()? {
            count += 1;
            for index in 0..columns {
                match row.get_ref(index)? {
                    ValueRef::Null => bytes.push(b'n'),
                    ValueRef::Integer(v) => {
                        bytes.push(b'i');
                        bytes.extend_from_slice(&v.to_le_bytes());
                    }
                    ValueRef::Real(v) => {
                        bytes.push(b'r');
                        bytes.extend_from_slice(&v.to_le_bytes());
                    }
                    ValueRef::Text(v) => {
                        bytes.push(b't');
                        bytes.extend_from_slice(&(v.len() as u64).to_le_bytes());
                        bytes.extend_from_slice(v);
                    }
                    ValueRef::Blob(v) => {
                        bytes.push(b'b');
                        bytes.extend_from_slice(&(v.len() as u64).to_le_bytes());
                        bytes.extend_from_slice(v);
                    }
                }
            }
        }
        hasher.update(&bytes);
        if !celld_ltx::db::is_control_table(table) {
            app.update(&bytes);
        }
        counts.insert(table.clone(), count);
    }
    let max_item_id = if tables.iter().any(|t| t == "items") {
        conn.query_row("SELECT max(id) FROM items", [], |row| row.get(0))?
    } else {
        None
    };
    conn.execute_batch("COMMIT")?;
    let hex = |digest: &[u8]| digest.iter().map(|b| format!("{b:02x}")).collect::<String>();
    Ok(Dump {
        hash: hex(&hasher.finalize()),
        app_hash: hex(&app.finalize()),
        rows: counts,
        max_item_id,
    })
}

pub fn integrity_check(path: &Path) -> Result<String> {
    let conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    let mut statement = conn.prepare("PRAGMA integrity_check")?;
    let lines = statement
        .query_map([], |row| row.get::<_, String>(0))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(lines.join("; "))
}

/// A gap-free L0 chain starting at TXID 1, one TXID per file.
pub fn chain_is_contiguous(chain: &[(u64, u64)]) -> bool {
    let mut next = 1;
    for &(min, max) in chain {
        if min != next || max < min {
            return false;
        }
        next = max + 1;
    }
    true
}
