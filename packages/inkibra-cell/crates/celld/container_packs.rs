// Copyright 2026 inKibra. Apache-2.0 license.

//! Packs for the containers cells own: a node-level, content-addressed
//! cache of files (git packs, for the Artifacts cells) that a cell links
//! into its own container, read-only, and that a container hands back
//! (docs/environments.md, "Containers"). This is Cell's own surface, not
//! Cloudflare's: a cell type declares `container.packs: { mount, outbox }`.
//!
//! - The cache is `<data>/packs/cache/<sha256>`, each file 0444. A file
//!   missing from it is streamed from the fleet's bucket
//!   (`packs/<deployment>/<environment>/<sha256>`) and its hash checked
//!   before it is used.
//! - Each container gets two host directories on the cache's filesystem:
//!   `mount`, bound read-only at the type's mount path, where `attach`
//!   hard-links cache files under the names the cell gives (no copy; the
//!   container sees only its own); and `outbox`, bound writable at the
//!   type's outbox path, from which `adopt` takes a file the container
//!   wrote. Adopting copies the file into the cache while hashing it, so a
//!   process that still holds it open cannot change what the cache keeps.
//! - Eviction keeps the cache under its budget (`CELLD_PACK_CACHE_BYTES`,
//!   10 GiB), oldest use first. It unlinks only the cache's own entry: a
//!   file linked into a container keeps its inode, so no container breaks.
//!
//! This is node plumbing beside the container engine, outside the
//! execution boundary: its file operations (hard links, modes, times) are
//! the host's own, run on the blocking pool.
#![allow(clippy::disallowed_methods)]

use anyhow::{anyhow, bail, Context};
use bytes::Bytes;
use futures_util::StreamExt;
use sha2::{Digest, Sha256};
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

/// A key as the object store keeps it, character for character. Pack keys
/// carry their writer (`<writer>~<upload>.pack`, docs/artifacts.md): the
/// object_store crate's `Path::from` percent-encodes `~` (as `%7E`), so the
/// key in the bucket would not be the key the cell named, and the sweep
/// could not tell whose upload it is.
fn object_path(key: &str) -> anyhow::Result<object_store::path::Path> {
    object_store::path::Path::parse(key).with_context(|| format!("{key:?} is not an object key"))
}

/// Where packs live beyond the node: the cell's own object store (one its
/// namespace grants), the fleet's bucket, or nowhere.
#[derive(Clone)]
pub enum Storage {
    None,
    Fleet(crate::bucket::Bucket),
    Store(Arc<dyn object_store::ObjectStore>),
}

impl Storage {
    /// An object store from the settings the host gave the cell.
    pub fn s3(
        endpoint: &str,
        bucket: &str,
        region: &str,
        key: &str,
        secret: &str,
    ) -> anyhow::Result<Self> {
        let store = object_store::aws::AmazonS3Builder::new()
            .with_endpoint(endpoint)
            .with_bucket_name(bucket)
            .with_region(region)
            .with_access_key_id(key)
            .with_secret_access_key(secret)
            .with_allow_http(endpoint.starts_with("http://"))
            .with_virtual_hosted_style_request(false)
            .build()
            .context("open the pack object store")?;
        Ok(Self::Store(Arc::new(store)))
    }

    /// A Cloud Storage bucket (an object store declared `endpoint: 'gs://'`),
    /// reached natively with the node's own identity: Application Default
    /// Credentials (on a GCE node, its service account from the metadata
    /// server). No keys pass through the release or the cell.
    pub fn gcs(bucket: &str) -> anyhow::Result<Self> {
        let store = object_store::gcp::GoogleCloudStorageBuilder::from_env()
            .with_bucket_name(bucket)
            .build()
            .context("open the pack object store (Cloud Storage)")?;
        Ok(Self::Store(Arc::new(store)))
    }

    async fn has(&self, key: &str) -> anyhow::Result<bool> {
        match self {
            Self::None => bail!("there is no storage to upload packs to"),
            Self::Fleet(bucket) => Ok(bucket.head(key).await?.is_some()),
            Self::Store(store) => match store.head(&object_path(key)?).await {
                Ok(_) => Ok(true),
                Err(object_store::Error::NotFound { .. }) => Ok(false),
                Err(error) => Err(anyhow!(error).context(format!("head {key}"))),
            },
        }
    }

    async fn get_stream(
        &self,
        key: &str,
    ) -> anyhow::Result<Option<futures_util::stream::BoxStream<'static, anyhow::Result<Bytes>>>>
    {
        match self {
            Self::None => {
                bail!("the pack is not on this node, and there is no storage to fetch it from")
            }
            Self::Fleet(bucket) => bucket.get_stream(key).await,
            Self::Store(store) => match store.get(&object_path(key)?).await {
                Ok(result) => {
                    let what = format!("read {key}");
                    Ok(Some(
                        result
                            .into_stream()
                            .map(move |part| part.with_context(|| what.clone()))
                            .boxed(),
                    ))
                }
                Err(object_store::Error::NotFound { .. }) => Ok(None),
                Err(error) => Err(anyhow!(error).context(format!("read {key}"))),
            },
        }
    }

    async fn put_stream(
        &self,
        key: &str,
        parts: futures_util::stream::BoxStream<'_, anyhow::Result<Bytes>>,
    ) -> anyhow::Result<()> {
        match self {
            Self::None => bail!("there is no storage to upload packs to"),
            Self::Fleet(bucket) => bucket.put_stream(key, parts).await,
            Self::Store(store) => {
                crate::bucket::put_multipart_stream(
                    store.as_ref(),
                    &object_path(key)?,
                    parts,
                    &format!("write {key}"),
                )
                .await
            }
        }
    }
}

/// The default budget of the cache.
const DEFAULT_BUDGET: u64 = 10 * 1024 * 1024 * 1024;

/// What one container may have linked at once, as a share of the cache's
/// budget: a linked file is never evicted, so no container may pin it all.
const ATTACHED_SHARE_DIVISOR: u64 = 4;
/// A download from a pack's storage: at most the cache's budget, done
/// within `DOWNLOAD_DEADLINE`, and no part slower than `DOWNLOAD_STALL`.
const DOWNLOAD_DEADLINE: std::time::Duration = std::time::Duration::from_secs(15 * 60);
const DOWNLOAD_STALL: std::time::Duration = std::time::Duration::from_secs(60);

pub struct PackStore {
    root: PathBuf,
    budget: u64,
    /// Held only to admit a file and to evict: never across I/O to storage.
    lock: tokio::sync::Mutex<()>,
    /// One download per hash at a time.
    fetching: std::sync::Mutex<std::collections::HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    /// The most an adopted file may be: what the container's outbox holds.
    adopt_limit: std::sync::atomic::AtomicU64,
    /// The most one container may have linked: a share of the budget.
    attach_cap: std::sync::atomic::AtomicU64,
}

/// A container's outbox (its tmpfs): `CELLD_PACK_OUTBOX_MB`, 1024 MiB.
pub fn outbox_bytes() -> u64 {
    std::env::var("CELLD_PACK_OUTBOX_MB")
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
        .unwrap_or(1024)
        .saturating_mul(1 << 20)
}

/// What `attach` did: how many files came from the cache and from the bucket.
#[derive(Debug, Default, serde::Serialize)]
pub struct Attached {
    pub cached: usize,
    pub downloaded: usize,
    /// Each file: its name, where it came from (`cache` or `storage`), its size.
    pub files: Vec<AttachedFile>,
}

#[derive(Debug, serde::Serialize)]
pub struct AttachedFile {
    pub name: String,
    pub sha256: String,
    pub from: &'static str,
    pub bytes: u64,
}

/// One file to attach: its hash, its name in the mount, and its key in the
/// cell's storage (under the environment's pack prefix; the hash without one).
#[derive(Clone, Debug)]
pub struct AttachRequest {
    pub sha256: String,
    pub name: String,
    pub key: Option<String>,
}

fn valid_hash(hash: &str) -> anyhow::Result<()> {
    if hash.len() != 64
        || !hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
    {
        bail!("not a sha256 (64 lowercase hex digits): {hash}");
    }
    Ok(())
}

/// A name under a container's directory: relative, without `.` or `..`
/// components, at most 1024 bytes.
pub fn valid_name(name: &str, nested: bool) -> anyhow::Result<()> {
    let ok = !name.is_empty()
        && name.len() <= 1024
        && !name.starts_with('/')
        && !name.contains('\0')
        && name
            .split('/')
            .all(|part| !part.is_empty() && part != "." && part != "..")
        && (nested || !name.contains('/'));
    if !ok {
        bail!(
            "not a pack name: {name:?} (relative, without '.' or '..'{})",
            if nested { "" } else { ", one component" }
        );
    }
    Ok(())
}

impl PackStore {
    /// The node's pack cache under `data_dir`. A node that starts again has
    /// reaped its containers, so their directories and any half-written
    /// file go.
    pub fn new(data_dir: &Path) -> Self {
        let budget = std::env::var("CELLD_PACK_CACHE_BYTES")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(DEFAULT_BUDGET);
        let root = data_dir.join("packs");
        let _ = std::fs::remove_dir_all(root.join("containers"));
        let _ = std::fs::remove_dir_all(root.join("incoming"));
        Self {
            root,
            budget,
            lock: tokio::sync::Mutex::new(()),
            fetching: Default::default(),
            adopt_limit: std::sync::atomic::AtomicU64::new(outbox_bytes()),
            attach_cap: std::sync::atomic::AtomicU64::new(budget / ATTACHED_SHARE_DIVISOR),
        }
    }

    /// The most an adopted file may be (tests set it small).
    pub fn set_adopt_limit(&self, bytes: u64) {
        self.adopt_limit
            .store(bytes, std::sync::atomic::Ordering::Relaxed);
    }

    fn cache(&self, hash: &str) -> PathBuf {
        self.root.join("cache").join(hash)
    }

    fn mount(&self, name: &str) -> PathBuf {
        self.root.join("containers").join(name).join("mount")
    }

    fn incoming(&self) -> PathBuf {
        self.root
            .join("incoming")
            .join(format!("{:016x}", rand::random::<u64>()))
    }

    /// Where a storage's proof that it holds `hash` is kept: a cell may link
    /// a cached file only once its own storage was shown to hold it, so a
    /// hash is never a credential for another tenant's pack.
    fn admission(&self, hash: &str, identity: &str) -> PathBuf {
        let tag = format!("{:x}", Sha256::digest(identity.as_bytes()));
        self.root.join("admitted").join(hash).join(&tag[..32])
    }

    fn admitted(&self, hash: &str, identity: &str) -> bool {
        self.cache(hash).is_file() && self.admission(hash, identity).is_file()
    }

    fn admit_identity(&self, hash: &str, identity: &str) -> anyhow::Result<()> {
        let path = self.admission(hash, identity);
        std::fs::create_dir_all(path.parent().expect("an admission has a parent"))?;
        std::fs::write(&path, b"")?;
        Ok(())
    }

    /// A fresh mount directory for a container that is about to be created:
    /// the host side of its read-only bind. (Its outbox is a tmpfs inside
    /// the container: what the container writes there counts against its
    /// own size limit, not the node's disk.)
    pub fn prepare(&self, name: &str) -> anyhow::Result<PathBuf> {
        let mount = self.mount(name);
        let base = mount.parent().expect("a mount has a parent").to_path_buf();
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&mount).with_context(|| format!("create {}", mount.display()))?;
        for dir in ["cache", "incoming", "admitted"] {
            std::fs::create_dir_all(self.root.join(dir))?;
        }
        std::fs::set_permissions(&mount, std::fs::Permissions::from_mode(0o755))?;
        Ok(mount)
    }

    /// A container is gone: its directory goes with it.
    pub fn release(&self, name: &str) {
        if let Some(base) = self.mount(name).parent() {
            let _ = std::fs::remove_dir_all(base);
        }
    }

    /// Link each file into the container's mount. A file comes from the
    /// cache only if this storage (`identity`) already proved it holds it;
    /// otherwise it is streamed from `prefix<key>` and its hash checked.
    pub async fn attach(
        self: &Arc<Self>,
        storage: &Storage,
        prefix: &str,
        identity: &str,
        container: &str,
        files: &[AttachRequest],
    ) -> anyhow::Result<Attached> {
        for file in files {
            valid_hash(&file.sha256)?;
            valid_name(&file.name, true)?;
            if let Some(key) = &file.key {
                valid_name(key, true)?;
            }
        }
        let mount = self.mount(container);
        anyhow::ensure!(
            mount.is_dir(),
            "this container has no pack mount (is it running, with `packs` declared?)"
        );
        let mut attached = Attached::default();
        for file in files {
            let (hash, name) = (&file.sha256, &file.name);
            let from = if self.admitted(hash, identity) {
                attached.cached += 1;
                "cache"
            } else {
                // One download per hash and storage at a time: another
                // storage's slow download of the same hash holds no one up.
                let fetch = self
                    .fetching
                    .lock()
                    .unwrap()
                    .entry(format!("{hash}\0{identity}"))
                    .or_default()
                    .clone();
                let _fetching = fetch.lock().await;
                if !self.admitted(hash, identity) {
                    let key = file.key.as_deref().unwrap_or(hash);
                    self.download(storage, &format!("{prefix}{key}"), hash)
                        .await?;
                    self.admit_identity(hash, identity)?;
                }
                attached.downloaded += 1;
                "storage"
            };
            let (cache, mount, link) = (self.cache(hash), mount.clone(), name.clone());
            let cap = self.attached_cap();
            let bytes = tokio::task::spawn_blocking(move || -> anyhow::Result<u64> {
                let target = mount.join(&link);
                let size = std::fs::metadata(&cache)?.len();
                let replaced = std::fs::symlink_metadata(&target).map_or(0, |meta| meta.len());
                let linked = linked_bytes(&mount)?.saturating_sub(replaced);
                anyhow::ensure!(
                    linked + size <= cap,
                    "attach: the container's packs would pass {cap} bytes ({linked} linked, {size} more): refused"
                );
                if let Some(parent) = target.parent() {
                    std::fs::create_dir_all(parent)?;
                }
                let _ = std::fs::remove_file(&target);
                std::fs::hard_link(&cache, &target)
                    .with_context(|| format!("link pack into {}", target.display()))?;
                // Its last use, for eviction.
                let file = std::fs::File::open(&cache)?;
                let _ = file.set_modified(SystemTime::now());
                Ok(file.metadata()?.len())
            })
            .await??;
            attached.files.push(AttachedFile {
                name: name.clone(),
                sha256: hash.clone(),
                from,
                bytes,
            });
        }
        self.evict().await;
        Ok(attached)
    }

    /// The cap on one container's linked bytes.
    pub fn attached_cap(&self) -> u64 {
        self.attach_cap.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// Set the cap on one container's linked bytes (tests).
    pub fn set_attached_cap(&self, bytes: u64) {
        self.attach_cap
            .store(bytes, std::sync::atomic::Ordering::Relaxed);
    }

    /// Unlink names from the container's mount.
    pub fn detach(&self, container: &str, names: &[String]) -> anyhow::Result<()> {
        let mount = self.mount(container);
        for name in names {
            valid_name(name, true)?;
            match std::fs::remove_file(mount.join(name)) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error).with_context(|| format!("detach {name}")),
            }
        }
        Ok(())
    }

    /// Take a file the container wrote (its bytes, as `body` streams them)
    /// into the cache: hashed as it arrives, checked against `expected`,
    /// uploaded to `prefix<key>` (the hash without a key) unless asked not
    /// to, then admitted for `identity`. Durable in storage before this
    /// returns; nothing is admitted if any step fails.
    #[allow(clippy::too_many_arguments)]
    pub async fn adopt(
        self: &Arc<Self>,
        storage: &Storage,
        prefix: &str,
        identity: &str,
        mut body: futures_util::stream::BoxStream<'_, anyhow::Result<Bytes>>,
        expected: Option<&str>,
        key: Option<&str>,
        upload: bool,
    ) -> anyhow::Result<(String, u64)> {
        let incoming = self.incoming();
        let outcome = async {
            tokio::fs::create_dir_all(self.root.join("incoming")).await?;
            let mut output = tokio::fs::OpenOptions::new()
                .read(true)
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&incoming)
                .await?;
            let mut hasher = Sha256::new();
            let mut size = 0u64;
            // No more than the outbox holds: a reader that goes on (a file
            // swapped for a device) is cut off, and nothing is kept.
            let limit = self.adopt_limit.load(std::sync::atomic::Ordering::Relaxed);
            while let Some(part) = body.next().await {
                let part = part?;
                size += part.len() as u64;
                anyhow::ensure!(
                    size <= limit,
                    "adopt: the file is larger than the container's outbox ({limit} bytes): refused"
                );
                hasher.update(&part);
                tokio::io::AsyncWriteExt::write_all(&mut output, &part).await?;
            }
            output.sync_all().await?;
            let hash = format!("{:x}", hasher.finalize());
            if let Some(expected) = expected {
                anyhow::ensure!(
                    expected == hash,
                    "adopt: the file has sha256 {hash}, not {expected}"
                );
            }
            if upload {
                let key = format!("{prefix}{}", key.unwrap_or(&hash));
                upload_file(storage, &key, &output.into_std().await).await?;
            }
            anyhow::Ok((hash, size))
        }
        .await;
        let (hash, size) = match outcome {
            Ok(done) => done,
            Err(error) => {
                let _ = tokio::fs::remove_file(&incoming).await;
                return Err(error);
            }
        };
        {
            let _guard = self.lock.lock().await;
            let (store, incoming, hash_) = (self.clone(), incoming.clone(), hash.clone());
            tokio::task::spawn_blocking(move || store.admit(&incoming, &hash_)).await??;
            self.admit_identity(&hash, identity)?;
        }
        self.evict().await;
        Ok((hash, size))
    }

    /// `adopt` again after the file left the outbox (a retry whose answer
    /// was lost): only for a pack this storage already holds, uploaded
    /// again to `key` if that key lacks it.
    pub async fn adopted_again(
        self: &Arc<Self>,
        storage: &Storage,
        prefix: &str,
        identity: &str,
        expected: &str,
        key: Option<&str>,
        upload: bool,
    ) -> anyhow::Result<Option<(String, u64)>> {
        valid_hash(expected)?;
        if !self.admitted(expected, identity) {
            return Ok(None);
        }
        // Held open, so eviction cannot take it from under the upload.
        let file = match std::fs::File::open(self.cache(expected)) {
            Ok(file) => file,
            Err(_) => return Ok(None),
        };
        let size = file.metadata()?.len();
        if upload {
            let key = format!("{prefix}{}", key.unwrap_or(expected));
            upload_file(storage, &key, &file).await?;
        }
        drop(file);
        Ok(Some((expected.to_string(), size)))
    }

    /// A verified file in `incoming` becomes the cache's entry for `hash`.
    fn admit(&self, incoming: &Path, hash: &str) -> anyhow::Result<()> {
        let cache = self.cache(hash);
        std::fs::create_dir_all(self.root.join("cache"))?;
        if cache.is_file() {
            let _ = std::fs::remove_file(incoming);
        } else {
            std::fs::set_permissions(incoming, std::fs::Permissions::from_mode(0o444))?;
            std::fs::rename(incoming, &cache).with_context(|| format!("admit pack {hash}"))?;
        }
        let _ = std::fs::File::open(&cache).and_then(|file| file.set_modified(SystemTime::now()));
        Ok(())
    }

    /// Stream `key` from storage into the cache as `hash`, checking it. A
    /// file the cache already holds is still read and checked: what this
    /// storage holds is what is proven.
    async fn download(&self, storage: &Storage, key: &str, hash: &str) -> anyhow::Result<()> {
        // A pack its storage does not hold fails at once (`Final`).
        retrying(&format!("download {key}"), move |_| {
            self.download_once(storage, key, hash)
        })
        .await
    }

    async fn download_once(
        &self,
        storage: &Storage,
        key: &str,
        hash: &str,
    ) -> Result<(), Transfer> {
        let mut parts = storage
            .get_stream(key)
            .await
            .map_err(Transfer::Again)?
            .ok_or_else(|| Transfer::Final(anyhow!("pack {hash} is not in its storage ({key})")))?;
        let incoming = self.incoming();
        tokio::fs::create_dir_all(self.root.join("incoming"))
            .await
            .map_err(|error| Transfer::Final(error.into()))?;
        let outcome = async {
            let mut output = tokio::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&incoming)
                .await
                .with_context(|| format!("create {}", incoming.display()))?;
            let mut hasher = Sha256::new();
            let mut size = 0u64;
            let started = tokio::time::Instant::now();
            loop {
                let part = tokio::time::timeout(DOWNLOAD_STALL, parts.next())
                    .await
                    .map_err(|_| anyhow!("pack {key}: nothing arrived for {DOWNLOAD_STALL:?}"))?;
                let Some(part) = part else {
                    break;
                };
                let part: Bytes = part?;
                size += part.len() as u64;
                anyhow::ensure!(
                    size <= self.budget,
                    "pack {key} is larger than the pack cache ({} bytes)",
                    self.budget
                );
                anyhow::ensure!(
                    started.elapsed() <= DOWNLOAD_DEADLINE,
                    "pack {key} took longer than {DOWNLOAD_DEADLINE:?}"
                );
                hasher.update(&part);
                tokio::io::AsyncWriteExt::write_all(&mut output, &part).await?;
            }
            output.sync_all().await?;
            let got = format!("{:x}", hasher.finalize());
            anyhow::ensure!(
                got == hash,
                "pack {key} has sha256 {got}, not {hash}: refused"
            );
            anyhow::Ok(())
        }
        .await;
        if let Err(error) = outcome {
            let _ = tokio::fs::remove_file(&incoming).await;
            // A part cut off, or bytes that came out wrong: read it again.
            return Err(Transfer::Again(error));
        }
        let _guard = self.lock.lock().await;
        self.admit(&incoming, hash).map_err(Transfer::Final)
    }

    /// Keep the cache under its budget, oldest use first. Every entry
    /// counts; only one no container links (`nlink == 1`) can go, since
    /// removing a linked one frees nothing.
    async fn evict(self: &Arc<Self>) {
        let store = self.clone();
        let _guard = self.lock.lock().await;
        let _ = tokio::task::spawn_blocking(move || {
            use std::os::unix::fs::MetadataExt;
            let Ok(entries) = std::fs::read_dir(store.root.join("cache")) else {
                return;
            };
            let mut files: Vec<(SystemTime, u64, u64, PathBuf)> = entries
                .filter_map(Result::ok)
                .filter_map(|entry| {
                    let meta = entry.metadata().ok()?;
                    Some((
                        meta.modified().ok()?,
                        meta.len(),
                        meta.nlink(),
                        entry.path(),
                    ))
                })
                .collect();
            let mut total: u64 = files.iter().map(|(_, size, _, _)| size).sum();
            if total <= store.budget {
                return;
            }
            files.sort();
            for (_, size, links, path) in files {
                if total <= store.budget {
                    break;
                }
                if links > 1 {
                    continue;
                }
                if std::fs::remove_file(&path).is_ok() {
                    total -= size;
                    tracing::info!(event = "pack_evicted", path = %path.display(), size);
                }
            }
        })
        .await;
    }
}

/// How a transfer failed: worth another attempt (a connection cut, a part
/// refused, a 5xx), or not (the object is not there, a local error).
enum Transfer {
    Again(anyhow::Error),
    Final(anyhow::Error),
}

/// Attempts a transfer takes before it fails, and the first pause between
/// two (doubling, up to `MAX_PAUSE`).
const ATTEMPTS: u32 = 6;
#[cfg(not(test))]
const FIRST_PAUSE: std::time::Duration = std::time::Duration::from_millis(250);
#[cfg(test)]
const FIRST_PAUSE: std::time::Duration = std::time::Duration::from_millis(1);
const MAX_PAUSE: std::time::Duration = std::time::Duration::from_secs(8);

/// Runs `attempt` until it succeeds, fails finally, or has failed
/// `ATTEMPTS` times, pausing between attempts.
async fn retrying<F, Fut>(what: &str, mut attempt: F) -> anyhow::Result<()>
where
    F: FnMut(u32) -> Fut,
    Fut: std::future::Future<Output = Result<(), Transfer>>,
{
    let mut pause = FIRST_PAUSE;
    for n in 1..=ATTEMPTS {
        match attempt(n).await {
            Ok(()) => return Ok(()),
            Err(Transfer::Final(error)) => return Err(error),
            Err(Transfer::Again(error)) if n == ATTEMPTS => {
                return Err(error.context(format!("{what}: failed {ATTEMPTS} times")));
            }
            Err(Transfer::Again(error)) => {
                tracing::warn!(event = "pack_transfer_retry", what, attempt = n, error = %format!("{error:#}"));
                tokio::time::sleep(pause).await;
                pause = (pause * 2).min(MAX_PAUSE);
            }
        }
    }
    unreachable!("the last attempt returns")
}

/// Upload a file to `key` unless the key holds it already, again after a
/// failure (each failed attempt's multipart upload is aborted). Read from
/// the open file it was checked through, from its start each attempt,
/// never reopened by its path.
async fn upload_file(storage: &Storage, key: &str, file: &std::fs::File) -> anyhow::Result<()> {
    retrying(&format!("upload {key}"), move |_| async move {
        // An attempt whose answer was lost may have landed.
        if storage.has(key).await.map_err(Transfer::Again)? {
            return Ok(());
        }
        let file = (|| -> std::io::Result<tokio::fs::File> {
            use std::io::Seek;
            let mut file = file.try_clone()?;
            file.seek(std::io::SeekFrom::Start(0))?;
            Ok(tokio::fs::File::from_std(file))
        })()
        .map_err(|error| Transfer::Final(error.into()))?;
        let parts = tokio_util::io::ReaderStream::with_capacity(file, 1 << 20)
            .map(|part| part.map_err(anyhow::Error::from))
            .boxed();
        storage
            .put_stream(key, parts)
            .await
            .map_err(Transfer::Again)
    })
    .await
}

/// The bytes of the regular files under a container's mount.
fn linked_bytes(mount: &Path) -> anyhow::Result<u64> {
    let mut total = 0u64;
    let mut pending = vec![mount.to_path_buf()];
    while let Some(dir) = pending.pop() {
        for entry in std::fs::read_dir(&dir)? {
            let entry = entry?;
            let meta = entry.metadata()?;
            if meta.is_dir() {
                pending.push(entry.path());
            } else if meta.is_file() {
                total += meta.len();
            }
        }
    }
    Ok(total)
}

/// The identity of a storage for admissions: the fleet's bucket under a
/// prefix, or an object store by the grant the host resolved it from
/// (`<deployment>/<store>`) and a hash of what reaches it (credentials,
/// endpoint, bucket). Nothing in it comes from the cell's process, so a
/// cell cannot claim another's.
pub fn identity_of(storage: &Storage, prefix: &str, store: Option<&serde_json::Value>) -> String {
    match (storage, store) {
        (Storage::Store(_), Some(store)) => {
            let field = |name: &str| {
                store
                    .get(name)
                    .and_then(serde_json::Value::as_str)
                    .unwrap_or_default()
            };
            let mut hasher = Sha256::new();
            for name in ["accessKeyId", "secretAccessKey", "endpoint", "bucket"] {
                hasher.update(field(name).as_bytes());
                hasher.update([0]);
            }
            format!("store:{}:{:x}", field("grant"), hasher.finalize())
        }
        _ => format!("fleet:{prefix}"),
    }
}

/// Refuse a pack store endpoint the node must not sign requests to: one
/// that is, or resolves to, a loopback, private, link-local (the metadata
/// service) or other non-public address, or one of the node's own.
/// (`CELLD_PACK_STORE_ALLOW_LOCAL=1`: a development node's local MinIO.)
pub async fn public_endpoint(endpoint: &str) -> anyhow::Result<()> {
    if std::env::var("CELLD_PACK_STORE_ALLOW_LOCAL").as_deref() == Ok("1") {
        return Ok(());
    }
    let url =
        url::Url::parse(endpoint).with_context(|| format!("pack store endpoint {endpoint:?}"))?;
    anyhow::ensure!(
        matches!(url.scheme(), "https" | "http"),
        "pack store endpoint {endpoint}: not http(s)"
    );
    let host = url
        .host_str()
        .ok_or_else(|| anyhow!("pack store endpoint {endpoint} has no host"))?
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    let lower = host.to_ascii_lowercase();
    anyhow::ensure!(
        lower != "localhost" && !lower.ends_with(".localhost"),
        "pack store endpoint {endpoint}: a local address is refused"
    );
    let port = url.port_or_known_default().unwrap_or(443);
    let addresses: Vec<std::net::IpAddr> = match host.parse::<std::net::IpAddr>() {
        Ok(ip) => vec![ip],
        Err(_) => tokio::net::lookup_host((host.as_str(), port))
            .await
            .with_context(|| format!("resolve pack store endpoint {endpoint}"))?
            .map(|address| address.ip())
            .collect(),
    };
    anyhow::ensure!(
        !addresses.is_empty(),
        "pack store endpoint {endpoint} resolves to nothing"
    );
    for ip in addresses {
        anyhow::ensure!(
            !crate::container_egress::is_fenced(ip)
                && !crate::container_egress::is_node_address(ip),
            "pack store endpoint {endpoint}: {ip} is not a public address: refused"
        );
    }
    Ok(())
}

/// The bucket prefix of a cell's packs: its deployment's and environment's,
/// from the scope (`cell:deployment$environment$name`).
pub fn prefix_of(scope: &str) -> String {
    let key = scope.split_once(':').map_or(scope, |(_, key)| key);
    let mut parts = key.split('$');
    match (parts.next(), parts.next(), parts.next()) {
        (Some(deployment), Some(environment), Some(_)) => {
            format!("packs/{deployment}/{environment}/")
        }
        _ => "packs/default/".to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use object_store::ObjectStore as _;

    fn bytes(
        text: &'static [u8],
    ) -> futures_util::stream::BoxStream<'static, anyhow::Result<Bytes>> {
        futures_util::stream::once(async move { Ok(Bytes::from_static(text)) }).boxed()
    }

    fn store(dir: &Path, budget: u64) -> Arc<PackStore> {
        Arc::new(PackStore {
            root: dir.join("packs"),
            budget,
            lock: tokio::sync::Mutex::new(()),
            fetching: Default::default(),
            adopt_limit: std::sync::atomic::AtomicU64::new(u64::MAX),
            attach_cap: std::sync::atomic::AtomicU64::new(u64::MAX),
        })
    }

    #[test]
    fn names_and_hashes_are_checked() {
        assert!(valid_name("objects/pack/pack-1.pack", true).is_ok());
        assert!(valid_name("../x", true).is_err());
        assert!(valid_name("a/../b", true).is_err());
        assert!(valid_name("/etc/passwd", true).is_err());
        assert!(valid_name("a/b", false).is_err());
        assert!(valid_hash(&"a".repeat(64)).is_ok());
        assert!(valid_hash(&"A".repeat(64)).is_err());
        assert_eq!(prefix_of("repo:arts$main-1$r1"), "packs/arts/main-1/");
    }

    #[test]
    fn a_hash_is_no_credential_and_a_failed_adopt_keeps_nothing() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let store = store(dir.path(), 1 << 30);
            let mount = store.prepare("c1").unwrap();
            let (hash, size) = store
                .adopt(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    bytes(b"pack bytes"),
                    None,
                    None,
                    false,
                )
                .await
                .unwrap();
            assert_eq!(
                (hash.as_str(), size),
                (format!("{:x}", Sha256::digest(b"pack bytes")).as_str(), 10)
            );
            // Its own storage links it from the cache, read-only.
            let request = |name: &str| AttachRequest {
                sha256: hash.clone(),
                name: name.into(),
                key: None,
            };
            let attached = store
                .attach(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    "c1",
                    &[request("objects/p.pack")],
                )
                .await
                .unwrap();
            assert_eq!(attached.files[0].from, "cache");
            let linked = mount.join("objects/p.pack");
            assert_eq!(std::fs::read(&linked).unwrap(), b"pack bytes");
            assert_eq!(
                std::fs::metadata(&linked).unwrap().permissions().mode() & 0o777,
                0o444
            );
            // Another tenant that names the hash gets nothing from the
            // cache: its own storage must hold the file (here it has none).
            store.prepare("c2").unwrap();
            assert!(store
                .attach(&Storage::None, "", "fleet:b/", "c2", &[request("p.pack")])
                .await
                .is_err());
            assert!(!store.mount("c2").join("p.pack").exists());
            assert!(store
                .adopted_again(&Storage::None, "", "fleet:b/", &hash, None, false)
                .await
                .unwrap()
                .is_none());
            assert!(store
                .adopted_again(&Storage::None, "", "fleet:a/", &hash, None, false)
                .await
                .unwrap()
                .is_some());
            // A file whose hash is not the one named: refused, nothing kept.
            let wrong = "f".repeat(64);
            assert!(store
                .adopt(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    bytes(b"other"),
                    Some(&wrong),
                    None,
                    false
                )
                .await
                .is_err());
            assert!(!store.cache(&wrong).exists());
            assert_eq!(
                std::fs::read_dir(dir.path().join("packs/incoming"))
                    .unwrap()
                    .count(),
                0
            );
        });
    }

    /// A store that fails as a link to R2 does: the next `fail_parts` parts
    /// put and the next `fail_gets` reads fail; it counts multipart uploads
    /// still open and those aborted.
    #[derive(Debug, Default)]
    struct Flaky {
        inner: object_store::memory::InMemory,
        counters: Arc<Counters>,
    }

    #[derive(Debug, Default)]
    struct Counters {
        fail_parts: std::sync::atomic::AtomicUsize,
        fail_gets: std::sync::atomic::AtomicUsize,
        open: std::sync::atomic::AtomicUsize,
        aborted: std::sync::atomic::AtomicUsize,
        completed: std::sync::atomic::AtomicUsize,
    }

    /// Takes one of `counter`'s failures, if it has any left.
    fn take(counter: &std::sync::atomic::AtomicUsize) -> bool {
        use std::sync::atomic::Ordering::SeqCst;
        counter
            .fetch_update(SeqCst, SeqCst, |left| left.checked_sub(1))
            .is_ok()
    }

    fn transient(what: &str) -> object_store::Error {
        object_store::Error::Generic {
            store: "flaky",
            source: format!("{what}: received fatal alert: BadRecordMac").into(),
        }
    }

    impl std::fmt::Display for Flaky {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "Flaky")
        }
    }

    #[derive(Debug)]
    struct FlakyUpload {
        inner: Box<dyn object_store::MultipartUpload>,
        counters: Arc<Counters>,
    }

    #[async_trait::async_trait]
    impl object_store::MultipartUpload for FlakyUpload {
        fn put_part(&mut self, data: object_store::PutPayload) -> object_store::UploadPart {
            if take(&self.counters.fail_parts) {
                return Box::pin(async { Err(transient("put part")) });
            }
            self.inner.put_part(data)
        }
        async fn complete(&mut self) -> object_store::Result<object_store::PutResult> {
            self.counters
                .open
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            self.counters
                .completed
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.complete().await
        }
        async fn abort(&mut self) -> object_store::Result<()> {
            self.counters
                .open
                .fetch_sub(1, std::sync::atomic::Ordering::SeqCst);
            self.counters
                .aborted
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            self.inner.abort().await
        }
    }

    #[async_trait::async_trait]
    impl object_store::ObjectStore for Flaky {
        async fn put_opts(
            &self,
            location: &object_store::path::Path,
            payload: object_store::PutPayload,
            opts: object_store::PutOptions,
        ) -> object_store::Result<object_store::PutResult> {
            self.inner.put_opts(location, payload, opts).await
        }
        async fn put_multipart_opts(
            &self,
            location: &object_store::path::Path,
            opts: object_store::PutMultipartOptions,
        ) -> object_store::Result<Box<dyn object_store::MultipartUpload>> {
            let inner = self.inner.put_multipart_opts(location, opts).await?;
            self.counters
                .open
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            Ok(Box::new(FlakyUpload {
                inner,
                counters: self.counters.clone(),
            }))
        }
        async fn get_opts(
            &self,
            location: &object_store::path::Path,
            options: object_store::GetOptions,
        ) -> object_store::Result<object_store::GetResult> {
            if !options.head && take(&self.counters.fail_gets) {
                return Err(transient("get"));
            }
            self.inner.get_opts(location, options).await
        }
        async fn delete(&self, location: &object_store::path::Path) -> object_store::Result<()> {
            self.inner.delete(location).await
        }
        fn list(
            &self,
            prefix: Option<&object_store::path::Path>,
        ) -> futures_util::stream::BoxStream<'static, object_store::Result<object_store::ObjectMeta>>
        {
            self.inner.list(prefix)
        }
        async fn list_with_delimiter(
            &self,
            prefix: Option<&object_store::path::Path>,
        ) -> object_store::Result<object_store::ListResult> {
            self.inner.list_with_delimiter(prefix).await
        }
        async fn copy(
            &self,
            from: &object_store::path::Path,
            to: &object_store::path::Path,
        ) -> object_store::Result<()> {
            self.inner.copy(from, to).await
        }
        async fn copy_if_not_exists(
            &self,
            from: &object_store::path::Path,
            to: &object_store::path::Path,
        ) -> object_store::Result<()> {
            self.inner.copy_if_not_exists(from, to).await
        }
    }

    /// A pack of `len` bytes (several upload parts' worth when large).
    fn body(
        len: usize,
    ) -> (
        Vec<u8>,
        futures_util::stream::BoxStream<'static, anyhow::Result<Bytes>>,
    ) {
        let data: Vec<u8> = (0..len).map(|i| (i * 7 % 251) as u8).collect();
        let chunks: Vec<anyhow::Result<Bytes>> = data
            .chunks(1 << 20)
            .map(|chunk| Ok(Bytes::copy_from_slice(chunk)))
            .collect();
        (data, futures_util::stream::iter(chunks).boxed())
    }

    #[test]
    fn a_failed_part_or_read_is_tried_again_and_no_upload_stays_open() {
        use std::sync::atomic::Ordering::SeqCst;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let flaky = Arc::new(Flaky::default());
            let storage = Storage::Store(flaky.clone());
            // Two parts fail (as a TLS alert cuts a PUT): the adopt still lands,
            // in three parts of 8 MiB, after two aborted attempts.
            flaky.counters.fail_parts.store(2, SeqCst);
            let store = store(dir.path(), 1 << 30);
            store.prepare("c1").unwrap();
            let (data, parts) = body(20 << 20);
            let (hash, size) = store
                .adopt(
                    &storage,
                    "packs/",
                    "store:x/b",
                    parts,
                    None,
                    Some("p/1.pack"),
                    true,
                )
                .await
                .unwrap();
            assert_eq!(size, data.len() as u64);
            assert_eq!(
                flaky.counters.aborted.load(SeqCst),
                2,
                "each failed attempt is aborted"
            );
            assert_eq!(
                flaky.counters.open.load(SeqCst),
                0,
                "no multipart upload stays open"
            );
            let stored = flaky
                .inner
                .get(&object_store::path::Path::from("packs/p/1.pack"))
                .await
                .unwrap()
                .bytes()
                .await
                .unwrap();
            assert_eq!(&stored[..], &data[..]);
            // Another node (an empty cache) reads it back through two failed reads.
            flaky.counters.fail_gets.store(2, SeqCst);
            let other = self::store(&dir.path().join("other"), 1 << 30);
            other.prepare("c2").unwrap();
            let attached = other
                .attach(
                    &storage,
                    "packs/",
                    "store:x/b",
                    "c2",
                    &[AttachRequest {
                        sha256: hash.clone(),
                        name: "pack-1.pack".into(),
                        key: Some("p/1.pack".into()),
                    }],
                )
                .await
                .unwrap();
            assert_eq!(attached.files[0].from, "storage");
            assert_eq!(
                std::fs::read(other.mount("c2").join("pack-1.pack")).unwrap(),
                data
            );
            assert_eq!(flaky.counters.fail_gets.load(SeqCst), 0);
        });
    }

    #[test]
    fn an_upload_that_keeps_failing_is_aborted_and_keeps_nothing() {
        use std::sync::atomic::Ordering::SeqCst;
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let flaky = Arc::new(Flaky::default());
            let storage = Storage::Store(flaky.clone());
            flaky.counters.fail_parts.store(usize::MAX, SeqCst);
            let store = store(dir.path(), 1 << 30);
            store.prepare("c1").unwrap();
            let (_, parts) = body(3 << 20);
            let failed = store
                .adopt(
                    &storage,
                    "packs/",
                    "store:x/b",
                    parts,
                    None,
                    Some("p/2.pack"),
                    true,
                )
                .await;
            assert!(
                format!("{:#}", failed.unwrap_err()).contains(&format!("failed {ATTEMPTS} times"))
            );
            assert_eq!(flaky.counters.aborted.load(SeqCst), ATTEMPTS as usize);
            assert_eq!(
                flaky.counters.open.load(SeqCst),
                0,
                "no multipart upload stays open"
            );
            assert_eq!(flaky.counters.completed.load(SeqCst), 0);
            assert!(flaky
                .inner
                .head(&object_store::path::Path::from("packs/p/2.pack"))
                .await
                .is_err());
            assert_eq!(
                std::fs::read_dir(dir.path().join("packs/incoming"))
                    .unwrap()
                    .count(),
                0
            );
            // A pack its storage does not hold fails at once, without retrying.
            let missing = store
                .attach(
                    &storage,
                    "packs/",
                    "store:x/b",
                    "c1",
                    &[AttachRequest {
                        sha256: "a".repeat(64),
                        name: "x.pack".into(),
                        key: Some("p/none.pack".into()),
                    }],
                )
                .await;
            assert!(format!("{:#}", missing.unwrap_err()).contains("is not in its storage"));
        });
    }

    #[test]
    fn eviction_keeps_linked_files_and_a_restart_clears_leftovers() {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            let dir = tempfile::tempdir().unwrap();
            let store = store(dir.path(), 12);
            store.prepare("c1").unwrap();
            let (first, _) = store
                .adopt(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    bytes(b"first pack"),
                    None,
                    None,
                    false,
                )
                .await
                .unwrap();
            let request = AttachRequest {
                sha256: first.clone(),
                name: "first.pack".into(),
                key: None,
            };
            store
                .attach(&Storage::None, "", "fleet:a/", "c1", &[request])
                .await
                .unwrap();
            // Over budget, but the first is linked: it stays in the cache.
            store
                .adopt(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    bytes(b"second pack"),
                    None,
                    None,
                    false,
                )
                .await
                .unwrap();
            assert!(store.cache(&first).exists(), "a linked pack was evicted");
            // Unlinked, it is the oldest that can go.
            store.detach("c1", &["first.pack".into()]).unwrap();
            store
                .adopt(
                    &Storage::None,
                    "",
                    "fleet:a/",
                    bytes(b"third pack"),
                    None,
                    None,
                    false,
                )
                .await
                .unwrap();
            assert!(!store.cache(&first).exists());
            // A node that starts again clears containers' directories and
            // half-written files.
            std::fs::create_dir_all(dir.path().join("packs/incoming")).unwrap();
            std::fs::write(dir.path().join("packs/incoming/half"), b"x").unwrap();
            let again = PackStore::new(dir.path());
            assert!(!again.root.join("containers").exists());
            assert!(!again.root.join("incoming/half").exists());
        });
    }

    #[tokio::test]
    async fn a_pack_is_stored_under_the_key_the_cell_named() {
        use object_store::ObjectStore;
        let memory = Arc::new(object_store::memory::InMemory::new());
        let storage = Storage::Store(memory.clone());
        let key = "cell-conf/packs/ab12/repo-one~u7.pack";
        storage.put_stream(key, bytes(b"pack")).await.unwrap();
        let stored: Vec<String> = memory
            .list(None)
            .map(|meta| meta.unwrap().location.to_string())
            .collect()
            .await;
        // The writer's `~` as written: no `%7E` for the sweep to misread.
        assert_eq!(stored, vec![key.to_string()]);
        assert!(storage.has(key).await.unwrap());
        assert!(storage.get_stream(key).await.unwrap().is_some());
        // A key no store could hold is refused, not rewritten.
        assert!(storage.has("cell-conf/packs/../x").await.is_err());
    }

    #[tokio::test]
    async fn an_adopt_stops_at_the_outbox_size_and_keeps_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let store = store(dir.path(), 1 << 30);
        store.set_adopt_limit(1024);
        // A reader that goes on (a file swapped for /dev/zero).
        let endless = futures_util::stream::repeat_with(|| Ok(Bytes::from(vec![0u8; 512]))).boxed();
        let refused = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            store.adopt(&Storage::None, "", "fleet:a/", endless, None, None, false),
        )
        .await
        .expect("it stops on its own");
        assert!(refused.unwrap_err().to_string().contains("outbox"));
        assert_eq!(
            std::fs::read_dir(dir.path().join("packs/incoming"))
                .unwrap()
                .count(),
            0
        );
        assert!(store
            .adopt(
                &Storage::None,
                "",
                "fleet:a/",
                bytes(b"small"),
                None,
                None,
                false
            )
            .await
            .is_ok());
    }

    #[tokio::test]
    async fn a_container_may_link_its_share_of_the_cache() {
        let dir = tempfile::tempdir().unwrap();
        // A node's store: a container may link a quarter of the budget.
        let budget = std::env::var("CELLD_PACK_CACHE_BYTES")
            .ok()
            .and_then(|value| value.parse().ok())
            .unwrap_or(DEFAULT_BUDGET);
        assert_eq!(PackStore::new(dir.path()).attached_cap(), budget / 4);
        let store = store(dir.path(), 1 << 30);
        store.set_attached_cap(16);
        store.prepare("c1").unwrap();
        let (small, _) = store
            .adopt(
                &Storage::None,
                "",
                "fleet:a/",
                bytes(b"0123456789"),
                None,
                None,
                false,
            )
            .await
            .unwrap();
        let (other, _) = store
            .adopt(
                &Storage::None,
                "",
                "fleet:a/",
                bytes(b"abcdefghij"),
                None,
                None,
                false,
            )
            .await
            .unwrap();
        let request = |hash: &str, name: &str| AttachRequest {
            sha256: hash.to_string(),
            name: name.into(),
            key: None,
        };
        store
            .attach(
                &Storage::None,
                "",
                "fleet:a/",
                "c1",
                &[request(&small, "one")],
            )
            .await
            .unwrap();
        // The same name again replaces it: still within the share.
        store
            .attach(
                &Storage::None,
                "",
                "fleet:a/",
                "c1",
                &[request(&small, "one")],
            )
            .await
            .unwrap();
        let past = store
            .attach(
                &Storage::None,
                "",
                "fleet:a/",
                "c1",
                &[request(&other, "two")],
            )
            .await;
        assert!(past.unwrap_err().to_string().contains("would pass"));
        assert!(!store.mount("c1").join("two").exists());
    }

    #[test]
    fn a_stores_identity_is_its_grant_and_its_credentials() {
        let settings = |grant: &str, secret: &str| {
            serde_json::json!({
                "grant": grant, "endpoint": "https://r2.example.com", "bucket": "packs",
                "accessKeyId": "id", "secretAccessKey": secret,
            })
        };
        let storage =
            Storage::s3("https://r2.example.com", "packs", "auto", "id", "secret").unwrap();
        let mine = identity_of(&storage, "", Some(&settings("tenant-a/packs", "secret")));
        // Another tenant naming the same endpoint and bucket.
        assert_ne!(
            mine,
            identity_of(&storage, "", Some(&settings("tenant-b/packs", "secret")))
        );
        // The same grant with other credentials.
        assert_ne!(
            mine,
            identity_of(&storage, "", Some(&settings("tenant-a/packs", "other")))
        );
        assert_eq!(
            mine,
            identity_of(&storage, "", Some(&settings("tenant-a/packs", "secret")))
        );
        assert!(!mine.contains("secret"));
    }

    #[tokio::test]
    async fn a_store_on_a_local_or_private_address_is_refused() {
        for endpoint in [
            "http://127.0.0.1:7001",
            "http://localhost:9000",
            "http://169.254.169.254/latest",
            "http://10.0.0.5",
            "http://[::1]:9000",
            "http://[fd00::1]",
            "file:///etc",
        ] {
            assert!(public_endpoint(endpoint).await.is_err(), "{endpoint}");
        }
        assert!(public_endpoint("https://93.184.216.34").await.is_ok());
    }
}
