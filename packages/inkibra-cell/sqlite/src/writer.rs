//! The Bun side, seen from the host: a child process running `writer.ts`,
//! driven by one text command per line, answering one JSON reply per command.

use anyhow::{anyhow, bail, Context, Result};
use serde::Deserialize;
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Mutex};
use std::thread::JoinHandle;
use std::time::Duration;

/// How to start a Bun writer.
#[derive(Debug, Clone)]
pub struct WriterConfig {
    pub bun: String,
    pub script: PathBuf,
    pub busy_timeout_ms: u64,
    pub synchronous: &'static str,
    /// The cellguard extension the executor connection loads; `None` opens
    /// without a policy (the unguarded probes only).
    pub guard: Option<PathBuf>,
}

impl WriterConfig {
    pub fn unguarded(&self) -> Self {
        Self {
            guard: None,
            ..self.clone()
        }
    }

    pub fn with_busy_timeout(&self, busy_timeout_ms: u64) -> Self {
        Self {
            busy_timeout_ms,
            ..self.clone()
        }
    }
}

/// One reply line. Fields a command does not produce default to empty.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Reply {
    pub op: String,
    #[serde(default)]
    pub ok: bool,
    #[serde(default)]
    pub error: Option<String>,
    #[serde(default)]
    pub commit_us: Vec<f64>,
    #[serde(default)]
    pub read_us: Vec<f64>,
    #[serde(default)]
    pub busy: u64,
    #[serde(default)]
    pub busy_wait_us: f64,
    #[serde(default)]
    pub last_id: Option<i64>,
    #[serde(default)]
    pub reads: u64,
    #[serde(default)]
    pub errors: u64,
    #[serde(default)]
    pub denied: Vec<String>,
    #[serde(default)]
    pub leaked: Vec<String>,
    #[serde(default)]
    pub refused: Vec<String>,
    #[serde(default)]
    pub result: Option<serde_json::Value>,
    /// `output`: what the work did, the rows it wrote, the write-position
    /// fingerprint, whether the shim refused while a RETURNING cursor was
    /// open, and the wall-clock microsecond of the request.
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub ids: Vec<i64>,
    #[serde(default)]
    pub fingerprint: Option<i64>,
    #[serde(default)]
    pub refused_while_open: bool,
    #[serde(default)]
    pub t_us: Option<f64>,
    /// Everything else the command reported (connection state, versions).
    #[serde(flatten)]
    pub rest: serde_json::Map<String, serde_json::Value>,
}

/// A commit the writer acknowledged during `stream`: the row it inserted
/// and the wall-clock microsecond at which the commit returned.
#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CommitEvent {
    pub id: i64,
    pub t_us: f64,
}

#[derive(Deserialize)]
struct Probe {
    ev: Option<String>,
}

pub struct BunWriter {
    child: Child,
    stdin: Option<ChildStdin>,
    replies: Receiver<Reply>,
    commits: Arc<Mutex<Vec<CommitEvent>>>,
    reader: Option<JoinHandle<()>>,
    pub pid: i32,
}

impl BunWriter {
    pub fn spawn(config: &WriterConfig, db: &Path) -> Result<Self> {
        let mut child = Command::new(&config.bun)
            .arg(&config.script)
            .arg(db)
            .arg(format!("--busy-timeout={}", config.busy_timeout_ms))
            .arg(format!("--synchronous={}", config.synchronous))
            .arg(match &config.guard {
                Some(path) => format!("--guard={}", path.display()),
                None => "--guard=none".to_string(),
            })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .with_context(|| format!("spawn {} {}", config.bun, config.script.display()))?;
        let pid = i32::try_from(child.id()).context("writer pid")?;
        let stdout = child.stdout.take().context("writer stdout")?;
        let stdin = child.stdin.take();
        let (tx, replies) = mpsc::channel();
        let commits = Arc::new(Mutex::new(Vec::new()));
        let events = commits.clone();
        let reader = std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines() {
                let Ok(line) = line else { break };
                match serde_json::from_str::<Probe>(&line) {
                    Ok(Probe { ev: Some(_) }) => {
                        if let Ok(event) = serde_json::from_str::<CommitEvent>(&line) {
                            events.lock().unwrap().push(event);
                        }
                    }
                    Ok(Probe { ev: None }) => match serde_json::from_str::<Reply>(&line) {
                        Ok(reply) => {
                            if tx.send(reply).is_err() {
                                break;
                            }
                        }
                        Err(error) => eprintln!("writer {pid}: unparsable reply {error}: {line}"),
                    },
                    Err(_) => eprintln!("writer {pid}: {line}"),
                }
            }
        });
        let mut writer = Self {
            child,
            stdin,
            replies,
            commits,
            reader: Some(reader),
            pid,
        };
        let ready = writer.recv(Duration::from_secs(60))?;
        if ready.op != "ready" {
            bail!("writer {pid} did not report ready: {ready:?}");
        }
        Ok(writer)
    }

    pub fn send(&mut self, command: &str) -> Result<()> {
        let stdin = self.stdin.as_mut().context("writer stdin closed")?;
        stdin.write_all(command.as_bytes())?;
        stdin.write_all(b"\n")?;
        stdin.flush()?;
        Ok(())
    }

    pub fn recv(&mut self, timeout: Duration) -> Result<Reply> {
        match self.replies.recv_timeout(timeout) {
            Ok(reply) => Ok(reply),
            Err(RecvTimeoutError::Timeout) => Err(anyhow!("writer {} timed out", self.pid)),
            Err(RecvTimeoutError::Disconnected) => Err(anyhow!("writer {} exited", self.pid)),
        }
    }

    /// Sends a command and returns its reply, failed or not.
    pub fn request(&mut self, command: &str) -> Result<Reply> {
        self.send(command)?;
        self.recv(Duration::from_secs(900))
    }

    /// Sends a command and fails unless the writer reports success.
    pub fn ok(&mut self, command: &str) -> Result<Reply> {
        let reply = self.request(command)?;
        if !reply.ok {
            bail!("writer `{command}` failed: {:?}", reply.error);
        }
        Ok(reply)
    }

    /// The commits acknowledged by `stream` so far.
    pub fn commits(&self) -> Vec<CommitEvent> {
        self.commits.lock().unwrap().clone()
    }

    pub fn clear_commits(&self) {
        self.commits.lock().unwrap().clear();
    }

    /// SIGKILL: the fence the design uses on ownership loss.
    pub fn kill(mut self) -> Result<Vec<CommitEvent>> {
        kill_pid(self.pid);
        self.child.wait()?;
        self.stdin = None;
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        Ok(self.commits())
    }

    pub fn quit(mut self) -> Result<()> {
        self.ok("quit")?;
        self.stdin = None;
        self.child.wait()?;
        if let Some(reader) = self.reader.take() {
            let _ = reader.join();
        }
        Ok(())
    }
}

impl Drop for BunWriter {
    fn drop(&mut self) {
        if let Ok(None) = self.child.try_wait() {
            kill_pid(self.pid);
            let _ = self.child.wait();
        }
    }
}

pub fn kill_pid(pid: i32) {
    // SAFETY: plain kill(2) on a child this harness spawned.
    unsafe {
        libc::kill(pid, libc::SIGKILL);
    }
}
