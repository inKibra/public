//! Spike 9: the executor template. One sandboxed Bun process per host
//! imports the application bundle once (`executor/template.ts`) and forks a
//! child for each executor the host asks for. The children share the loaded
//! module graph copy-on-write; each is still its own process, with its own
//! host channel, cell view, Landlock domain beneath the template's, fence and
//! kill.
//!
//! Layout, in the host's mount namespace under `<run>/template/`:
//! `slots/` is a small shared tmpfs bound at `/slots` in the sandbox; slot
//! `N` holds `sock/host.sock` (the host's listener for that child) and
//! `view/` (the cell view, mounted beneath the shared root so the host's
//! later mounts propagate into the sandbox). `logs/N.log` is child N's
//! stdout and stderr.
//!
//! The host writes `fork N` on the template's stdin; the child connects to
//! `/slots/N/sock/host.sock`. The host accepts only a peer whose parent is
//! the template's Bun process, and holds a pidfd for it from then on.

use crate::ns;
use crate::sandbox::{self, Spec};
use anyhow::{bail, Context, Result};
use serde_json::Value;
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tokio::io::AsyncWriteExt;
use tokio::process::{Child, ChildStdin};
use tokio::sync::oneshot;

pub struct Template {
    /// The sandbox's PID 1.
    pub init: i32,
    /// The template's Bun process, in the host's PID namespace.
    pub zygote: i32,
    /// `<run>/template/slots` and `<run>/template/logs`, as the host sees them.
    pub slots: PathBuf,
    pub logs: PathBuf,
    /// The template's `template-ready` report (import time, threads).
    pub ready: Value,
    /// From the first byte of the sandbox to `template-ready`.
    pub ready_ms: f64,
    child: Mutex<Option<Child>>,
    stdin: tokio::sync::Mutex<ChildStdin>,
    dead: AtomicBool,
    /// Each fork's duration in the template, by slot (diagnostics).
    pub fork_ms: std::sync::Arc<Mutex<std::collections::HashMap<u64, f64>>>,
}

impl Template {
    /// Starts the template's sandbox and waits until it serves forks. The
    /// slots' tmpfs holds at most `slots_mib` MiB.
    pub async fn start(
        root: &Path,
        mut spec: Spec,
        within: Duration,
        slots_mib: u32,
    ) -> Result<std::sync::Arc<Self>> {
        let slots = root.join("slots");
        let logs = root.join("logs");
        std::fs::create_dir_all(&logs)?;
        if !slots.exists() || std::fs::read_dir(&slots)?.next().is_none() {
            ns::shared_tmpfs(&slots, slots_mib)?;
        }
        spec.slots = Some((slots.clone(), logs.clone()));
        spec.sock_dir = None;
        spec.view_root = None;
        let started = Instant::now();
        let sandboxed = sandbox::spawn(&spec).await?;
        let mut child = sandboxed.child;
        let stdin = child.stdin.take().context("template stdin")?;
        let reports_file = spec.log.with_extension("out");
        let (ready_tx, ready_rx) = oneshot::channel::<Value>();
        let fork_ms = std::sync::Arc::new(Mutex::new(std::collections::HashMap::new()));
        // The reader stops once the template is gone (ready or not).
        let reports_alive = std::sync::Arc::new(AtomicBool::new(true));
        let alive = reports_alive.clone();
        let init = sandboxed.pid;
        tokio::spawn(async move {
            while Path::new(&format!("/proc/{init}")).exists() {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            alive.store(false, Ordering::SeqCst);
        });
        let reports = fork_ms.clone();
        tokio::spawn(async move {
            let mut ready_tx = Some(ready_tx);
            // Follows the template's reports file.
            let mut offset = 0usize;
            let mut pending = String::new();
            loop {
                tokio::time::sleep(Duration::from_millis(20)).await;
                let Ok(bytes) = tokio::fs::read(&reports_file).await else {
                    continue;
                };
                if bytes.len() <= offset {
                    if reports_closed(&reports_alive) {
                        break;
                    }
                    continue;
                }
                pending.push_str(&String::from_utf8_lossy(&bytes[offset..]));
                offset = bytes.len();
                let mut lines: Vec<String> = pending.split('\n').map(str::to_string).collect();
                pending = lines.pop().unwrap_or_default();
                for line in lines {
                    let Ok(message) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    match message["t"].as_str() {
                        Some("template-ready") => {
                            if let Some(tx) = ready_tx.take() {
                                let _ = tx.send(message);
                            }
                        }
                        Some("forked") => {
                            if let (Some(slot), Some(ms)) = (
                                message["slot"].as_str().and_then(|s| s.parse::<u64>().ok()),
                                message["ms"].as_f64(),
                            ) {
                                reports.lock().unwrap().insert(slot, ms);
                            }
                        }
                        _ => {}
                    }
                }
            }
        });
        let ready = tokio::time::timeout(within, ready_rx)
            .await
            .with_context(|| {
                format!(
                    "the template did not become ready within {within:?}; see {}",
                    spec.log.display()
                )
            })?
            .with_context(|| format!("the template exited; see {}", spec.log.display()))?;
        let zygote = sandbox::bun_pid(sandboxed.pid).context("the template's Bun process")?;
        Ok(std::sync::Arc::new(Self {
            init: sandboxed.pid,
            zygote,
            slots,
            logs,
            ready,
            ready_ms: started.elapsed().as_secs_f64() * 1000.0,
            child: Mutex::new(Some(child)),
            stdin: tokio::sync::Mutex::new(stdin),
            dead: AtomicBool::new(false),
            fork_ms,
        }))
    }

    pub fn is_live(&self) -> bool {
        !self.dead.load(Ordering::SeqCst) && Path::new(&format!("/proc/{}", self.zygote)).exists()
    }

    /// Slot `n`'s directory as the host sees it.
    pub fn slot_dir(&self, slot: u64) -> PathBuf {
        self.slots.join(slot.to_string())
    }

    /// Asks the template for a child on slot `slot`.
    pub async fn fork(&self, slot: u64) -> Result<()> {
        let mut stdin = self.stdin.lock().await;
        if let Err(error) = stdin.write_all(format!("fork {slot}\n").as_bytes()).await {
            self.dead.store(true, Ordering::SeqCst);
            bail!("the template is gone: {error}");
        }
        stdin.flush().await?;
        Ok(())
    }

    /// Checks that `pid` is a child of this template and takes a pidfd for it.
    pub fn claim(&self, pid: i32) -> Result<OwnedFd> {
        let parent = |pid: i32| -> Option<i32> {
            std::fs::read_to_string(format!("/proc/{pid}/status"))
                .ok()?
                .lines()
                .find_map(|l| l.strip_prefix("PPid:"))
                .and_then(|v| v.trim().parse().ok())
        };
        if parent(pid) != Some(self.zygote) {
            bail!(
                "peer {pid} is not a child of the template ({})",
                self.zygote
            );
        }
        // SAFETY: pidfd_open takes a pid and flags.
        let fd = unsafe { libc::syscall(libc::SYS_pidfd_open, pid, 0) };
        if fd < 0 {
            bail!("pidfd_open {pid}: {}", std::io::Error::last_os_error());
        }
        // SAFETY: a fresh descriptor we own.
        let pidfd = unsafe { OwnedFd::from_raw_fd(fd as i32) };
        // The pid could have been reused between the check and the pidfd.
        if parent(pid) != Some(self.zygote) {
            bail!("peer {pid} exited before it was claimed");
        }
        Ok(pidfd)
    }

    /// Stops the template (its children are left to their own fences).
    pub async fn stop(&self) {
        self.dead.store(true, Ordering::SeqCst);
        // SAFETY: our own sandbox's PID 1.
        unsafe { libc::kill(self.init, libc::SIGKILL) };
        let child = self.child.lock().unwrap().take();
        if let Some(mut child) = child {
            let _ = tokio::time::timeout(Duration::from_secs(5), child.wait()).await;
        }
    }
}

fn reports_closed(alive: &AtomicBool) -> bool {
    !alive.load(Ordering::SeqCst)
}

/// SIGKILL through a pidfd, then waits (up to `within`) until the process is
/// gone. The template reaps its children.
pub async fn kill_and_wait(pidfd: &OwnedFd, within: Duration) -> bool {
    let fd = pidfd.as_raw_fd();
    // SAFETY: pidfd_send_signal on our own descriptor.
    unsafe {
        libc::syscall(
            libc::SYS_pidfd_send_signal,
            fd,
            libc::SIGKILL,
            std::ptr::null::<libc::siginfo_t>(),
            0,
        )
    };
    let ms = within.as_millis() as i32;
    tokio::task::spawn_blocking(move || {
        let mut pfd = libc::pollfd {
            fd,
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: one valid pollfd; a pidfd is readable once the process exits.
        unsafe { libc::poll(&mut pfd, 1, ms) == 1 }
    })
    .await
    .unwrap_or(false)
}
