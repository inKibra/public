//! Where the node's child processes belong: celld's memory split
//! (`crates/celld/memory_split.rs`) keeps celld in its own cgroup and every
//! process it starts in `workers`. A child joins `workers` between fork and
//! exec, before it allocates anything: the kernel charges memory to the
//! cgroup a process was in when it allocated, and moving a process later does
//! not move those charges, so a child that started in celld's cgroup would
//! keep its startup heap outside `workers/memory.high`. The split's sweep stays
//! as recovery for a child started some other way.
//!
//! A child also gives up the OOM protection the unit gives celld
//! (`OOMScoreAdjust=-900`, which children inherit), split or not: the kernel
//! should pick a Worker before celld.

use std::ffi::CString;
use std::path::Path;
use std::sync::OnceLock;

/// `<split>/workers/cgroup.procs`, once celld has split its cgroup.
static WORKERS_PROCS: OnceLock<CString> = OnceLock::new();

/// Called by celld once its cgroup is split: children join `procs`.
pub fn set_workers(procs: &Path) {
    use std::os::unix::ffi::OsStrExt as _;
    if let Ok(path) = CString::new(procs.as_os_str().as_bytes()) {
        let _ = WORKERS_PROCS.set(path);
    }
}

/// Writes `value` to the file at `path`, ignoring failure: only open, write
/// and close, which are async-signal-safe (this runs between fork and exec).
fn write_quietly(path: &std::ffi::CStr, value: &[u8]) {
    // SAFETY: a valid C string path; the descriptor is closed before return.
    unsafe {
        let fd = libc::open(path.as_ptr(), libc::O_WRONLY | libc::O_CLOEXEC);
        if fd >= 0 {
            let _ = libc::write(fd, value.as_ptr().cast(), value.len());
            libc::close(fd);
        }
    }
}

/// The calling process (a child between fork and exec) joins `workers`, when
/// celld split its cgroup, and takes OOM score 0. Async-signal-safe.
pub fn enter() {
    if let Some(procs) = WORKERS_PROCS.get() {
        // "0" names the writing process itself.
        write_quietly(procs, b"0");
    }
    write_quietly(c"/proc/self/oom_score_adj", b"0");
}

/// A command whose process starts in `workers` (see the module's doc).
pub trait IntoWorkers {
    // A builder step, as `Command`'s own (`arg`, `env`) are: it takes and
    // gives back `&mut Command`.
    #[allow(clippy::wrong_self_convention)]
    fn into_workers(&mut self) -> &mut Self;
}

impl IntoWorkers for std::process::Command {
    fn into_workers(&mut self) -> &mut Self {
        use std::os::unix::process::CommandExt as _;
        // SAFETY: `enter` only opens, writes and closes files.
        unsafe {
            self.pre_exec(|| {
                enter();
                Ok(())
            })
        }
    }
}

impl IntoWorkers for tokio::process::Command {
    fn into_workers(&mut self) -> &mut Self {
        // SAFETY: `enter` only opens, writes and closes files.
        unsafe {
            self.pre_exec(|| {
                enter();
                Ok(())
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_child_starts_with_oom_score_zero() {
        // A parent the OOM killer protects, as the unit protects celld (-900;
        // lowering a score needs privilege, so an unprivileged run gives the
        // parent a score other than 0 instead) …
        if std::fs::write("/proc/self/oom_score_adj", "-900").is_err() {
            std::fs::write("/proc/self/oom_score_adj", "100")
                .expect("raising a score needs no privilege");
        }
        let parent = std::fs::read_to_string("/proc/self/oom_score_adj").unwrap();
        assert_ne!(parent.trim(), "0");
        let out = std::process::Command::new("cat")
            .arg("/proc/self/oom_score_adj")
            .into_workers()
            .output()
            .expect("cat runs");
        // … starts a child at 0. (Without a split, no cgroup is written.)
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "0");
    }
}
