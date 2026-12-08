//! Starts a Bun executor under bubblewrap: new user, PID, network, IPC and
//! UTS namespaces; no capabilities; Landlock (see launch.rs); a filesystem
//! of read-only /usr, the Bun
//! binary, the runtime code and the application bundle; a private /tmp; the
//! host channel; and the cell view. The executor has no network interface
//! but loopback, so it reaches the outside world only through the host.
//!
//! A Worker's app process starts the same way with two differences
//! (`Spec::network`, `Spec::read_only`): it keeps the node's network, since
//! it makes its own outbound requests, and it sees the few files of `/etc`
//! that name resolution and TLS read.

use anyhow::{bail, Context, Result};
use std::os::fd::RawFd;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use tokio::process::{Child, Command};

pub struct Spec {
    /// Directory holding the `bun` binary.
    pub bun_dir: PathBuf,
    /// `packages/inkibra-cell`: the shim, its imports and libcellguard.
    pub app_dir: PathBuf,
    pub bundle_dir: PathBuf,
    /// Holds `host.sock`; bound at /run/cell (an executor of its own).
    pub sock_dir: Option<PathBuf>,
    /// The view root; bound at /cell (an executor of its own).
    pub view_root: Option<PathBuf>,
    /// Spike 9, the template: every slot (`/slots/<slot>`: its host socket
    /// and cell view) and every child's log (`/logs`).
    pub slots: Option<(PathBuf, PathBuf)>,
    pub env: Vec<(String, String)>,
    /// The node's network instead of none (an app process).
    pub network: bool,
    /// More to see, read-only: `(on the node, in the sandbox)`. What is not
    /// there on the node is left out. Landlock (launch.rs) allows reads
    /// beneath `/etc` and `/entry` only, of what this adds.
    pub read_only: Vec<(PathBuf, String)>,
    pub log: PathBuf,
    /// Runs first inside the sandbox: applies Landlock, then execs Bun.
    pub launcher: String,
    /// What the launcher executes: Bun and its script
    /// (`/opt/bun/bun /app/executor/shim.ts`; the template's is the shim
    /// built into one file, `/bundle/cell-shim.js`, after `--no-install`),
    /// or spike 10's bytecode executor (`/bundle/cell-executor`).
    pub entry: Vec<String>,
}

pub struct Sandboxed {
    pub child: Child,
    /// The sandbox's first process (PID 1 inside), in the host's PID space.
    pub pid: i32,
}

pub async fn spawn(spec: &Spec) -> Result<Sandboxed> {
    let mut fds: [RawFd; 2] = [0; 2];
    // SAFETY: fds is a valid two-element array.
    if unsafe { libc::pipe2(fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
        bail!("pipe2: {}", std::io::Error::last_os_error());
    }
    let (info_read, info_write) = (fds[0], fds[1]);
    let path = |p: &Path| p.to_string_lossy().into_owned();
    let mut args: Vec<String> = vec![
        "--unshare-all".into(),
        "--die-with-parent".into(),
        "--new-session".into(),
        "--uid".into(),
        "1000".into(),
        "--gid".into(),
        "1000".into(),
        "--cap-drop".into(),
        "ALL".into(),
        "--ro-bind".into(),
        "/usr".into(),
        "/usr".into(),
        "--symlink".into(),
        "usr/lib".into(),
        "/lib".into(),
        "--symlink".into(),
        "usr/lib64".into(),
        "/lib64".into(),
        "--symlink".into(),
        "usr/bin".into(),
        "/bin".into(),
        "--ro-bind".into(),
        path(&spec.bun_dir),
        "/opt/bun".into(),
        "--ro-bind".into(),
        path(&spec.app_dir),
        "/app".into(),
        "--ro-bind".into(),
        path(&spec.bundle_dir),
        "/bundle".into(),
    ];
    if spec.network {
        args.push("--share-net".into());
    }
    for (from, to) in &spec.read_only {
        if from.exists() {
            args.extend(["--ro-bind".into(), path(from), to.clone()]);
        }
    }
    if let Some(sock_dir) = &spec.sock_dir {
        args.extend(["--bind".into(), path(sock_dir), "/run/cell".into()]);
    }
    if let Some(view_root) = &spec.view_root {
        args.extend(["--bind".into(), path(view_root), "/cell".into()]);
    }
    if let Some((slots, logs)) = &spec.slots {
        args.extend(["--bind".into(), path(slots), "/slots".into()]);
        args.extend(["--bind".into(), path(logs), "/logs".into()]);
    }
    args.extend([
        "--proc".into(),
        "/proc".into(),
        "--dev".into(),
        "/dev".into(),
        "--tmpfs".into(),
        "/tmp".into(),
        "--clearenv".into(),
        "--setenv".into(),
        "HOME".into(),
        "/tmp".into(),
        "--setenv".into(),
        "PATH".into(),
        "/usr/bin".into(),
    ]);
    for (key, value) in &spec.env {
        args.extend(["--setenv".into(), key.clone(), value.clone()]);
    }
    args.extend(["--info-fd".into(), info_write.to_string()]);
    args.extend([spec.launcher.clone(), "launch".into()]);
    args.extend(spec.entry.iter().cloned());

    let log = std::fs::File::create(&spec.log)?;
    let mut command = Command::new("bwrap");
    command
        .args(&args)
        .stderr(log.try_clone()?)
        .kill_on_drop(true);
    if spec.slots.is_some() {
        // The template reads fork requests on stdin and reports on stdout,
        // a file (`<log>.out`): Bun writes regular files synchronously, so
        // its children inherit no output registered with the event loop.
        let reports = std::fs::File::create(spec.log.with_extension("out"))?;
        command.stdin(Stdio::piped()).stdout(reports);
    } else {
        command.stdin(Stdio::null()).stdout(log);
    }
    // SAFETY: only async-signal-safe fcntl, open, write and close between
    // fork and exec. The process joins the Workers' cgroup before it
    // allocates (crate::child_cgroup).
    unsafe {
        command.pre_exec(move || {
            crate::child_cgroup::enter();
            if libc::fcntl(info_write, libc::F_SETFD, 0) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
    let spawned = command.spawn();
    // SAFETY: the parent no longer needs the write end.
    unsafe { libc::close(info_write) };
    let child = match spawned {
        Ok(child) => child,
        Err(error) => {
            unsafe { libc::close(info_read) };
            return Err(error).context("spawn bwrap");
        }
    };
    let pid = tokio::task::spawn_blocking(move || read_child_pid(info_read)).await??;
    Ok(Sandboxed { child, pid })
}

/// Reads bwrap's `{"child-pid": N}` from the info descriptor.
fn read_child_pid(fd: RawFd) -> Result<i32> {
    let mut text = Vec::new();
    let mut buf = [0u8; 256];
    loop {
        // SAFETY: buf is valid for its length; fd is ours.
        let n = unsafe { libc::read(fd, buf.as_mut_ptr().cast(), buf.len()) };
        if n <= 0 {
            break;
        }
        text.extend_from_slice(&buf[..n as usize]);
        if text.contains(&b'}') {
            break;
        }
    }
    // SAFETY: fd is ours.
    unsafe { libc::close(fd) };
    let value: serde_json::Value = serde_json::from_slice(&text)
        .with_context(|| format!("bwrap info: {}", String::from_utf8_lossy(&text)))?;
    value["child-pid"]
        .as_i64()
        .map(|pid| pid as i32)
        .context("bwrap info has no child-pid")
}

/// The Bun process: the sandbox's PID 1 is bwrap's init, Bun its child.
pub fn bun_pid(init: i32) -> Option<i32> {
    let children = std::fs::read_to_string(format!("/proc/{init}/task/{init}/children")).ok()?;
    children.split_whitespace().next()?.parse().ok()
}

/// Resident and proportional set size of a process, in KiB.
pub fn memory_kib(pid: i32) -> (Option<u64>, Option<u64>) {
    let field = |text: &str, name: &str| {
        text.lines()
            .find(|line| line.starts_with(name))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|v| v.parse().ok())
    };
    let rollup = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).unwrap_or_default();
    (field(&rollup, "Rss:"), field(&rollup, "Pss:"))
}
