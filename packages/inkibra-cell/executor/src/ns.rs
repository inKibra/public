//! The host's own user and mount namespace, and each executor's cell view.
//!
//! The host enters a user namespace (its uid mapped to root) with a private
//! mount namespace, so it can mount without privileges on the machine. Each
//! executor gets a view: a small read-only tmpfs, shared, with one empty
//! mountpoint. The sandbox binds the view, so mounts the host makes on that
//! mountpoint later propagate into the sandbox. On assignment the host binds
//! the cell's directory there; once the shim has opened the database, the
//! host detaches it again. The executor keeps its open descriptors, and the
//! path leads to an empty read-only directory.

use anyhow::{bail, Context, Result};
use std::ffi::CString;
use std::path::{Path, PathBuf};

fn cstring(text: &str) -> CString {
    CString::new(text).expect("no NUL in mount arguments")
}

fn path_cstring(path: &Path) -> CString {
    CString::new(path.as_os_str().as_encoded_bytes()).expect("no NUL in paths")
}

fn mount(
    source: Option<&str>,
    target: &Path,
    fstype: Option<&str>,
    flags: libc::c_ulong,
    data: Option<&str>,
) -> Result<()> {
    let source = source.map(cstring);
    let target_c = path_cstring(target);
    let fstype = fstype.map(cstring);
    let data = data.map(cstring);
    // SAFETY: every pointer is a valid NUL-terminated string or null.
    let rc = unsafe {
        libc::mount(
            source.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            target_c.as_ptr(),
            fstype.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
            flags,
            data.as_ref()
                .map_or(std::ptr::null(), |s| s.as_ptr().cast()),
        )
    };
    if rc != 0 {
        bail!(
            "mount {}: {}",
            target.display(),
            std::io::Error::last_os_error()
        );
    }
    Ok(())
}

fn bind(source: &Path, target: &Path) -> Result<()> {
    mount(
        Some(&source.to_string_lossy()),
        target,
        None,
        libc::MS_BIND,
        None,
    )
}

fn detach(target: &Path) -> Result<()> {
    let target_c = path_cstring(target);
    // SAFETY: valid NUL-terminated path.
    if unsafe { libc::umount2(target_c.as_ptr(), libc::MNT_DETACH) } != 0 {
        bail!(
            "umount {}: {}",
            target.display(),
            std::io::Error::last_os_error()
        );
    }
    Ok(())
}

/// Enters a new user namespace (this uid and gid mapped to root) and a
/// private mount namespace. Must run before the process starts any thread.
pub fn enter_host_namespace() -> Result<()> {
    // SAFETY: plain libc calls on the current, still single-threaded process.
    let (uid, gid) = unsafe { (libc::getuid(), libc::getgid()) };
    if unsafe { libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNS) } != 0 {
        bail!("unshare(user, mount): {}", std::io::Error::last_os_error());
    }
    std::fs::write("/proc/self/setgroups", "deny")?;
    std::fs::write("/proc/self/uid_map", format!("0 {uid} 1"))?;
    std::fs::write("/proc/self/gid_map", format!("0 {gid} 1"))?;
    // Mount events stay inside this namespace.
    mount(
        None,
        Path::new("/"),
        None,
        libc::MS_REC | libc::MS_PRIVATE,
        None,
    )
}

/// Spike 9: the template's slots root, a small tmpfs shared into the
/// template's sandbox. Each slot's view is mounted beneath it later, and the
/// mounts propagate into the sandbox (and so to the child forked for it).
pub fn shared_tmpfs(dir: &Path, size_mib: u32) -> Result<()> {
    std::fs::create_dir_all(dir)?;
    mount(
        Some("tmpfs"),
        dir,
        Some("tmpfs"),
        0,
        Some(&format!("size={size_mib}m,mode=0755")),
    )?;
    mount(None, dir, None, libc::MS_SHARED, None)
}

/// Detaches what `shared_tmpfs` mounted.
pub fn detach_tree(dir: &Path) -> Result<()> {
    detach(dir)
}

/// One executor's view of its cell: `root` is bound into the sandbox at
/// `/cell`; the cell's directory appears at `/cell/data` while assigned.
/// Spike 9: a process holding several cells has one mountpoint per slot,
/// `/cell/data0`, `/cell/data1`, ...
pub struct View {
    pub root: PathBuf,
    slots: Vec<(PathBuf, bool)>,
    destroyed: bool,
}

impl View {
    pub fn create(root: &Path) -> Result<Self> {
        Self::with_slots(root, 1)
    }

    pub fn with_slots(root: &Path, slots: usize) -> Result<Self> {
        std::fs::create_dir_all(root)?;
        mount(
            Some("tmpfs"),
            root,
            Some("tmpfs"),
            0,
            Some("size=64k,mode=0755"),
        )?;
        mount(None, root, None, libc::MS_SHARED, None)?;
        let mut dirs = Vec::new();
        for k in 0..slots.max(1) {
            let data = if slots <= 1 {
                root.join("data")
            } else {
                root.join(format!("data{k}"))
            };
            std::fs::create_dir(&data)?;
            dirs.push((data, false));
        }
        // Read-only underneath: once the cell is detached, nothing can be
        // created at its path (SQLite would otherwise make a fresh file).
        mount(
            Some("none"),
            root,
            Some("tmpfs"),
            libc::MS_REMOUNT | libc::MS_RDONLY,
            None,
        )?;
        Ok(Self {
            root: root.to_path_buf(),
            slots: dirs,
            destroyed: false,
        })
    }

    pub fn slots(&self) -> usize {
        self.slots.len()
    }

    /// Mounts the cell's directory into the view (and so into the sandbox).
    pub fn assign(&mut self, slot: usize, cell_dir: &Path) -> Result<()> {
        let (data, mounted) = self.slots.get_mut(slot).context("no such view slot")?;
        bind(cell_dir, data)?;
        *mounted = true;
        Ok(())
    }

    /// Detaches the cell's directory; open descriptors stay valid.
    pub fn revoke(&mut self, slot: usize) -> Result<()> {
        if let Some((data, mounted)) = self.slots.get_mut(slot) {
            if *mounted {
                detach(data)?;
                *mounted = false;
            }
        }
        Ok(())
    }

    pub fn is_mounted(&self, slot: usize) -> bool {
        self.slots.get(slot).is_some_and(|(_, m)| *m)
    }

    pub fn destroy(&mut self) {
        if self.destroyed {
            return;
        }
        for k in 0..self.slots.len() {
            let _ = self.revoke(k);
        }
        let _ = detach(&self.root);
        self.destroyed = true;
    }
}

impl Drop for View {
    fn drop(&mut self) {
        self.destroy();
    }
}

/// Fault injection: makes `dir` read-only for every process in the host's
/// namespace (the replicator's writes then fail with EROFS).
pub fn make_read_only(dir: &Path) -> Result<()> {
    bind(dir, dir)?;
    mount(
        None,
        dir,
        None,
        libc::MS_REMOUNT | libc::MS_BIND | libc::MS_RDONLY,
        None,
    )
}

/// Ends `make_read_only`.
pub fn make_writable(dir: &Path) -> Result<()> {
    detach(dir)
}

/// The longest path a Unix socket address holds (`sun_path`, less its NUL).
const SUN_PATH_MAX: usize = 107;

/// A Unix socket listening at `path`, however deep the node's directories
/// are: a path longer than `sun_path` holds is bound through the
/// directory's descriptor (`/proc/self/fd/<fd>/<name>`), which names the
/// same file. A node's run directory is the operator's (`--data`), and a
/// socket under it would otherwise fail once the path grew past 107 bytes
/// ("path must be shorter than SUN_LEN").
pub fn bind_unix(path: &Path) -> std::io::Result<tokio::net::UnixListener> {
    use std::os::unix::ffi::OsStrExt;
    if path.as_os_str().as_bytes().len() <= SUN_PATH_MAX {
        return tokio::net::UnixListener::bind(path);
    }
    let (Some(dir), Some(name)) = (path.parent(), path.file_name()) else {
        return tokio::net::UnixListener::bind(path);
    };
    let held = std::fs::File::open(dir)?;
    let short = Path::new("/proc/self/fd")
        .join(std::os::fd::AsRawFd::as_raw_fd(&held).to_string())
        .join(name);
    let listener = tokio::net::UnixListener::bind(&short);
    drop(held);
    listener
}

#[cfg(test)]
mod bind_unix_tests {
    use super::bind_unix;

    /// A socket deeper than `sun_path` holds binds, at its own path, and a
    /// client reaching the file through a short name connects to it.
    #[tokio::test]
    async fn binds_a_path_longer_than_sun_path() {
        let root = tempfile_dir();
        let deep = root.join("d".repeat(60)).join("e".repeat(60));
        std::fs::create_dir_all(&deep).unwrap();
        let file = deep.join("direct-123456.sock");
        assert!(std::os::unix::ffi::OsStrExt::as_bytes(file.as_os_str()).len() > 107);
        assert!(
            tokio::net::UnixListener::bind(&file).is_err(),
            "the plain bind fails at this length"
        );
        let listener = bind_unix(&file).unwrap();
        assert!(file.exists(), "the socket is at its own path");
        let held = std::fs::File::open(&deep).unwrap();
        let short = format!(
            "/proc/self/fd/{}/direct-123456.sock",
            std::os::fd::AsRawFd::as_raw_fd(&held)
        );
        let (client, accepted) =
            tokio::join!(tokio::net::UnixStream::connect(&short), listener.accept());
        client.unwrap();
        accepted.unwrap();
        std::fs::remove_dir_all(&root).unwrap();
    }

    fn tempfile_dir() -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("bind-unix-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }
}
