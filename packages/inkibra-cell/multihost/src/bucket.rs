//! The fleet's shared store: a directory every host reaches, with the two
//! conditional writes celld's ownership protocol needs from a bucket
//! (create-if-absent and compare-and-swap on an ETag) and read-after-write
//! consistency. Each object is `{ "etag": n, "body": ... }`, replaced by an
//! fsynced rename while the writer holds an `flock` on the key's lock file,
//! so a conditional write is atomic across processes.
//!
//! Layout, as celld's bucket:
//!
//! - `nodes/<session>.json`: a node session's lease (`expires_ms`, `addr`)
//! - `cells/<cell>/own.json`: the cell's owner session and fencing epoch
//! - `cells/<cell>/ltx/e<epoch>/`: the LTX each epoch's owner replicated

use anyhow::{Context, Result};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::io::Write;
use std::os::fd::AsRawFd;
use std::path::{Path, PathBuf};

#[derive(Clone)]
pub struct Bucket {
    pub root: PathBuf,
}

#[derive(Serialize, Deserialize)]
struct Object {
    etag: u64,
    body: Value,
}

/// A cell's ownership record (celld's `own.json`).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Owner {
    /// The owning node session; empty once released.
    pub node: String,
    pub epoch: u64,
}

/// A node session's lease (celld's `nodes/<node>.json`).
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct NodeLease {
    pub session: String,
    pub name: String,
    pub addr: String,
    pub expires_ms: u64,
}

impl Bucket {
    pub fn new(root: &Path) -> Result<Self> {
        std::fs::create_dir_all(root.join("nodes"))?;
        std::fs::create_dir_all(root.join("cells"))?;
        std::fs::create_dir_all(root.join(".locks"))?;
        Ok(Self {
            root: root.to_path_buf(),
        })
    }

    fn path(&self, key: &str) -> PathBuf {
        self.root.join(key)
    }

    pub fn get<T: DeserializeOwned>(&self, key: &str) -> Result<Option<(T, u64)>> {
        let bytes = match std::fs::read(self.path(key)) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e).with_context(|| format!("read {key}")),
        };
        let object: Object =
            serde_json::from_slice(&bytes).with_context(|| format!("decode {key}"))?;
        Ok(Some((serde_json::from_value(object.body)?, object.etag)))
    }

    /// Writes `body` only if the object's ETag is `expect` (`None`: only if
    /// the object does not exist). Returns the new ETag, or `None` when the
    /// precondition failed and nothing was written.
    pub fn put_cas<T: Serialize>(
        &self,
        key: &str,
        body: &T,
        expect: Option<u64>,
    ) -> Result<Option<u64>> {
        let lock_path = self.root.join(".locks").join(key.replace('/', "%"));
        let lock = std::fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(&lock_path)?;
        // SAFETY: flock on a descriptor we own; released when `lock` drops.
        if unsafe { libc::flock(lock.as_raw_fd(), libc::LOCK_EX) } != 0 {
            anyhow::bail!("flock {key}: {}", std::io::Error::last_os_error());
        }
        let current = self.get::<Value>(key)?.map(|(_, etag)| etag);
        if current != expect {
            return Ok(None);
        }
        let etag = current.unwrap_or(0) + 1;
        let path = self.path(key);
        let dir = path.parent().context("a key has a directory")?;
        std::fs::create_dir_all(dir)?;
        let tmp = dir.join(format!(
            ".{}.tmp",
            path.file_name().unwrap_or_default().to_string_lossy()
        ));
        {
            let mut file = std::fs::File::create(&tmp)?;
            file.write_all(&serde_json::to_vec(&Object {
                etag,
                body: serde_json::to_value(body)?,
            })?)?;
            file.sync_all()?;
        }
        std::fs::rename(&tmp, &path)?;
        std::fs::File::open(dir)?.sync_all()?;
        Ok(Some(etag))
    }

    pub fn owner_key(cell: &str) -> String {
        format!("cells/{cell}/own.json")
    }

    pub fn lease_key(session: &str) -> String {
        format!("nodes/{session}.json")
    }

    /// Where an epoch's owner replicates the cell's LTX.
    pub fn epoch_dir(&self, cell: &str, epoch: u64) -> PathBuf {
        self.root
            .join("cells")
            .join(cell)
            .join("ltx")
            .join(format!("e{epoch}"))
    }

    /// The newest epoch below `before` whose prefix holds any LTX: the
    /// lineage a new owner restores from. Every owner ships its first,
    /// whole-database pass before it serves, so an epoch with no LTX served
    /// nothing.
    pub fn latest_lineage(&self, cell: &str, before: u64) -> Option<u64> {
        (1..before)
            .rev()
            .find(|&epoch| has_ltx(&self.epoch_dir(cell, epoch)))
    }
}

fn has_ltx(dir: &Path) -> bool {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return false;
    };
    entries.flatten().any(|entry| {
        let path = entry.path();
        if path.is_dir() {
            has_ltx(&path)
        } else {
            path.extension().is_some_and(|e| e == "ltx")
        }
    })
}

pub fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
