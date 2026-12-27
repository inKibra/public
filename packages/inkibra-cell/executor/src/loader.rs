//! The Worker Loader's processes (docs/environments.md, "Worker Loader"):
//! code nobody has vouched for, each loaded Worker in a Bun process of its
//! own. An environment has one sandbox (sandbox.rs, launch.rs: no network,
//! no secret, a read-only `/usr` and the loader), whose template
//! (template.rs) is forked for each load. A fork reaches its own slot and
//! nothing of its siblings, runs nothing but itself, and makes only the
//! system calls a Worker needs (loader/bun/confine.ts).
//!
//! The caller names its load (`LOAD_HEADER`); `/load` starts its process,
//! `/drop` ends it, and every other request goes to the process's socket.
//! One the node does not know is answered 410: the caller loads it again.

use crate::http::over_unix;
use crate::sandbox::Spec;
use crate::template::{kill_and_wait, Template};
use anyhow::{Context, Result};
use bytes::Bytes;
use std::collections::HashMap;
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, Weak};
use std::time::{Duration, Instant};
use tokio::sync::{OwnedSemaphorePermit, Semaphore};

/// Which load a request is for (cloudflare/bun-loader.ts).
pub const LOAD_HEADER: &str = "x-cell-load";
/// What the node's requests to a load carry (loader/bun/entry.ts).
const KEY_HEADER: &str = "x-cell-key";
/// The status of a request whose load the node ended for using too much.
const EXCEEDED: u16 = 507;
/// A load nobody has asked anything of for this long ends.
const IDLE: Duration = Duration::from_secs(300);
/// How often each load's use of the machine is read.
const WATCH: Duration = Duration::from_millis(250);
/// The most loads one environment holds on a node.
const MAX_LOADS: usize = 256;
/// What all of an environment's loads may keep in files.
const FILES_MIB: u32 = 256;

pub type Answer = (u16, Vec<(String, String)>, Bytes);

pub struct Config {
    /// This environment's directory on the node.
    pub run: PathBuf,
    pub bun: PathBuf,
    /// `packages/inkibra-cell`: the loader's source (loader/bun) and the template's.
    pub app_dir: PathBuf,
    /// The program that applies Landlock and starts Bun (launch.rs).
    pub launcher: PathBuf,
    /// Processor time a load may use without a word from its caller.
    pub cpu: Duration,
    /// Memory of its own a load may hold.
    pub memory: u64,
}

struct Load {
    /// None once it has been ended.
    process: Mutex<Option<OwnedFd>>,
    pid: i32,
    slot: PathBuf,
    key: String,
    asked: Mutex<Asked>,
    in_flight: AtomicUsize,
    /// Its place among the environment's `MAX_LOADS`; the spare has none.
    room: Mutex<Option<OwnedSemaphorePermit>>,
    /// Why the node ended it.
    ended: Mutex<Option<&'static str>>,
}

struct Asked {
    at: Instant,
    /// The processor time it had used by then.
    cpu: Duration,
}

pub struct Loader {
    config: Config,
    template: tokio::sync::Mutex<Option<Arc<Template>>>,
    loads: Mutex<HashMap<String, Arc<Load>>>,
    rooms: Arc<Semaphore>,
    /// Forked before it is asked for, so a load does not wait for one.
    spare: Mutex<Option<Arc<Load>>>,
    next: AtomicU64,
}

impl Loader {
    pub fn new(config: Config) -> Arc<Self> {
        let loader = Arc::new(Self {
            config,
            template: tokio::sync::Mutex::new(None),
            loads: Mutex::new(HashMap::new()),
            rooms: Arc::new(Semaphore::new(MAX_LOADS)),
            spare: Mutex::new(None),
            next: AtomicU64::new(0),
        });
        tokio::spawn(watch(Arc::downgrade(&loader)));
        loader
    }

    pub async fn request(
        self: &Arc<Self>,
        method: &str,
        path: &str,
        headers: &[(String, String)],
        body: Bytes,
    ) -> Result<Answer> {
        let refused = |status: u16, why: &str| {
            Ok((status, Vec::new(), Bytes::copy_from_slice(why.as_bytes())))
        };
        let Some(name) = headers
            .iter()
            .find(|(name, _)| name.eq_ignore_ascii_case(LOAD_HEADER))
            .map(|(_, value)| value.clone())
        else {
            return refused(400, "which load?");
        };
        if path == "/drop" {
            let load = self.loads.lock().unwrap().remove(&name);
            if let Some(load) = load {
                load.end().await;
            }
            return refused(200, "{}");
        }
        let (load, in_flight) = if path == "/load" {
            let Ok(room) = self.rooms.clone().try_acquire_owned() else {
                return refused(429, "this environment holds too many loaded Workers");
            };
            let load = self.take().await?;
            *load.room.lock().unwrap() = Some(room);
            let in_flight = InFlight::of(&load);
            let before = self
                .loads
                .lock()
                .unwrap()
                .insert(name.clone(), load.clone());
            // (Loaded again under its name: the first process is nobody's.)
            if let Some(before) = before {
                before.end().await;
            }
            (load, in_flight)
        } else {
            // (Counted under the lock: one found idle there has no request.)
            let loads = self.loads.lock().unwrap();
            let Some(load) = loads.get(&name) else {
                return refused(410, "the loaded Worker is gone");
            };
            (load.clone(), InFlight::of(load))
        };
        load.used();
        let sent: Vec<_> = headers
            .iter()
            .filter(|(name, _)| !name.eq_ignore_ascii_case(KEY_HEADER))
            .cloned()
            .chain([(KEY_HEADER.to_string(), load.key.clone())])
            .collect();
        let answered = over_unix(&load.socket(), method, path, &sent, body).await;
        load.used();
        drop(in_flight);
        match answered {
            Ok(answer) => Ok(answer),
            Err(error) => {
                // It may still run: loaded code can delete its own socket.
                // Once forgotten, nothing would hold it to its limits.
                self.forget(&name, &load);
                load.end().await;
                let ended = *load.ended.lock().unwrap();
                match ended {
                    Some(why) => refused(EXCEEDED, why),
                    None => Err(error.context("the loaded Worker's process ended")),
                }
            }
        }
    }

    /// Takes `load` off the list, unless its name is another's by now.
    fn forget(&self, name: &str, load: &Arc<Load>) {
        let mut loads = self.loads.lock().unwrap();
        if loads.get(name).is_some_and(|held| Arc::ptr_eq(held, load)) {
            loads.remove(name);
        }
    }

    /// Takes `load` off the list if nobody has used it for `IDLE`; whether it did.
    fn forget_idle(&self, name: &str, load: &Arc<Load>) -> bool {
        let mut loads = self.loads.lock().unwrap();
        let idle = loads.get(name).is_some_and(|held| Arc::ptr_eq(held, load))
            && load.in_flight.load(Ordering::SeqCst) == 0
            && load.asked.lock().unwrap().at.elapsed() > IDLE;
        if idle {
            loads.remove(name);
        }
        idle
    }

    /// Ends every load, and the sandbox.
    pub async fn stop(&self) {
        let loads: Vec<_> = self.loads.lock().unwrap().drain().collect();
        for (_, load) in loads {
            load.end().await;
        }
        let spare = self.spare.lock().unwrap().take();
        if let Some(spare) = spare {
            spare.end().await;
        }
        if let Some(template) = self.template.lock().await.take() {
            template.stop().await;
            let _ = crate::ns::detach_tree(&template.slots);
        }
    }

    /// A process for a load: the spare one if it is there, and another is forked for the next.
    async fn take(self: &Arc<Self>) -> Result<Arc<Load>> {
        let spare = self.spare.lock().unwrap().take();
        let load = match spare {
            Some(spare) if Path::new(&format!("/proc/{}", spare.pid)).exists() => spare,
            _ => self.fork().await?,
        };
        let next = Arc::downgrade(self);
        tokio::spawn(async move {
            let Some(loader) = next.upgrade() else { return };
            if loader.spare.lock().unwrap().is_some() {
                return;
            }
            if let Ok(spare) = loader.fork().await {
                let extra = loader.spare.lock().unwrap().replace(spare);
                if let Some(extra) = extra {
                    extra.end().await;
                }
            }
        });
        Ok(load)
    }

    async fn fork(&self) -> Result<Arc<Load>> {
        let template = self.template().await?;
        let slot = self.next.fetch_add(1, Ordering::SeqCst);
        let dir = template.slot_dir(slot);
        std::fs::create_dir_all(&dir)?;
        let key = hex::encode(rand::random::<[u8; 32]>());
        std::fs::write(dir.join("key"), &key)?;
        template.fork(slot).await?;
        let socket = dir.join("loader.sock");
        let deadline = Instant::now() + Duration::from_secs(15);
        let pid = loop {
            // Who listens there, as the kernel says: a fork of the template's, or nobody.
            if let Ok(stream) = tokio::net::UnixStream::connect(&socket).await {
                break stream.peer_cred()?.pid().context("the fork's pid")?;
            }
            anyhow::ensure!(
                Instant::now() < deadline,
                "a load's process did not start; see {}",
                template.logs.join(format!("{slot}.log")).display()
            );
            tokio::time::sleep(Duration::from_millis(1)).await;
        };
        Ok(Arc::new(Load {
            process: Mutex::new(Some(template.claim(pid)?)),
            pid,
            slot: dir,
            key,
            asked: Mutex::new(Asked {
                at: Instant::now(),
                cpu: cpu_of(pid),
            }),
            in_flight: AtomicUsize::new(0),
            room: Mutex::new(None),
            ended: Mutex::new(None),
        }))
    }

    async fn template(&self) -> Result<Arc<Template>> {
        let mut held = self.template.lock().await;
        if let Some(template) = held.as_ref().filter(|template| template.is_live()) {
            return Ok(template.clone());
        }
        if let Some(gone) = held.take() {
            gone.stop().await;
        }
        let started = self.start_template().await?;
        *held = Some(started.clone());
        Ok(started)
    }

    async fn start_template(&self) -> Result<Arc<Template>> {
        let Config {
            run, bun, app_dir, ..
        } = &self.config;
        let bundle_dir = run.join("bundle");
        // What the sandbox sees of the runtime: the loader as one file, and the fork loop.
        let app = run.join("app");
        std::fs::create_dir_all(app.join("executor"))?;
        std::fs::create_dir_all(&bundle_dir)?;
        std::fs::copy(
            app_dir.join("executor/template-fork.c"),
            app.join("executor/template-fork.c"),
        )?;
        // A runtime ships the loader built (ops/artifact.sh); a checkout builds it.
        let bundle = bundle_dir.join("loader.js");
        let shipped = app_dir.join("loader/bun/loader.js");
        if shipped.exists() {
            std::fs::copy(shipped, bundle)?;
        } else {
            let built = tokio::process::Command::new(bun)
                .arg("build")
                .arg(app_dir.join("loader/bun/entry.ts"))
                .args(["--target", "bun", "--outfile"])
                .arg(bundle)
                .stdout(std::process::Stdio::null())
                .status()
                .await?;
            anyhow::ensure!(built.success(), "bun build loader/bun/entry.ts failed");
        }
        // (Why the sandbox before this one ended is in its log.)
        let log = run.join("loader.log");
        let _ = std::fs::rename(&log, run.join("loader.log.prev"));
        let spec = Spec {
            bun_dir: bun.parent().context("bun has a directory")?.to_path_buf(),
            app_dir: app,
            bundle_dir,
            sock_dir: None,
            view_root: None,
            slots: None,
            env: vec![
                ("CELL_TEMPLATE".into(), "1".into()),
                // JavaScriptCore's threads do not survive a fork. Its JIT's stay
                // for ten seconds after their last work, so the template had to
                // wait that long: here it compiles on the thread that runs.
                ("BUN_JSC_numberOfGCMarkers".into(), "1".into()),
                ("BUN_JSC_useConcurrentJIT".into(), "0".into()),
                ("BUN_JSC_useConcurrentGC".into(), "0".into()),
            ],
            network: false,
            read_only: vec![(self.config.launcher.clone(), "/entry/launcher".into())],
            log,
            launcher: "/entry/launcher".into(),
            entry: vec![
                "/opt/bun/bun".into(),
                "--no-install".into(),
                "/bundle/loader.js".into(),
            ],
        };
        Template::start(run, spec, Duration::from_secs(60), FILES_MIB).await
    }
}

impl Load {
    fn socket(&self) -> PathBuf {
        self.slot.join("loader.sock")
    }

    fn used(&self) {
        *self.asked.lock().unwrap() = Asked {
            at: Instant::now(),
            cpu: cpu_of(self.pid),
        };
    }

    async fn end(&self) {
        let process = self.process.lock().unwrap().take();
        if let Some(process) = process {
            kill_and_wait(&process, Duration::from_secs(5)).await;
            let _ = std::fs::remove_dir_all(&self.slot);
            self.room.lock().unwrap().take();
        }
    }
}

/// A request a load is answering, counted until it is over or its caller is gone.
struct InFlight(Arc<Load>);

impl InFlight {
    fn of(load: &Arc<Load>) -> Self {
        load.in_flight.fetch_add(1, Ordering::SeqCst);
        Self(load.clone())
    }
}

impl Drop for InFlight {
    fn drop(&mut self) {
        self.0.in_flight.fetch_sub(1, Ordering::SeqCst);
    }
}

/// Serves a loader on a socket of its own, for tests and drills: what celld
/// does for the environments it holds.
pub async fn serve(socket: &Path, config: Config) -> Result<()> {
    use http_body_util::{BodyExt, Full};
    use hyper::service::service_fn;
    let loader = Loader::new(config);
    let _ = std::fs::remove_file(socket);
    let listener = tokio::net::UnixListener::bind(socket)?;
    loop {
        let (stream, _) = listener.accept().await?;
        let loader = loader.clone();
        tokio::spawn(async move {
            let answer = service_fn(move |request: hyper::Request<hyper::body::Incoming>| {
                let loader = loader.clone();
                async move {
                    let (parts, body) = request.into_parts();
                    let headers: Vec<_> = parts
                        .headers
                        .iter()
                        .filter_map(|(k, v)| Some((k.to_string(), v.to_str().ok()?.to_string())))
                        .collect();
                    let body = body.collect().await?.to_bytes();
                    let (status, body) = match loader
                        .request(parts.method.as_str(), parts.uri.path(), &headers, body)
                        .await
                    {
                        Ok((status, _, body)) => (status, body),
                        Err(error) => (502, Bytes::from(format!("{error:#}"))),
                    };
                    let mut response = hyper::Response::new(Full::new(body));
                    *response.status_mut() = hyper::StatusCode::from_u16(status)
                        .unwrap_or(hyper::StatusCode::BAD_GATEWAY);
                    Ok::<_, hyper::Error>(response)
                }
            });
            let _ = hyper::server::conn::http1::Builder::new()
                .serve_connection(hyper_util::rt::TokioIo::new(stream), answer)
                .await;
        });
    }
}

/// Ends the loads that use too much, or that nobody uses.
async fn watch(loader: Weak<Loader>) {
    loop {
        tokio::time::sleep(WATCH).await;
        let Some(loader) = loader.upgrade() else {
            return;
        };
        let loads: Vec<_> = loader
            .loads
            .lock()
            .unwrap()
            .iter()
            .map(|(name, load)| (name.clone(), load.clone()))
            .collect();
        for (name, load) in loads {
            let asked = load.asked.lock().unwrap().cpu;
            let cpu = cpu_of(load.pid).saturating_sub(asked);
            let why = if cpu > loader.config.cpu {
                Some("Worker exceeded CPU time limit.")
            } else if own_memory(load.pid) > loader.config.memory {
                Some("Worker exceeded memory limit.")
            } else {
                None
            };
            if why.is_none() {
                if loader.forget_idle(&name, &load) {
                    load.end().await;
                }
            } else {
                *load.ended.lock().unwrap() = why;
                loader.forget(&name, &load);
                load.end().await;
            }
        }
    }
}

/// Processor time a process has used.
fn cpu_of(pid: i32) -> Duration {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
    // After the name, which may hold anything: utime and stime are the 12th and 13th.
    let ticks: u64 = stat
        .rsplit_once(") ")
        .map(|(_, rest)| {
            rest.split_whitespace()
                .skip(11)
                .take(2)
                .filter_map(|field| field.parse::<u64>().ok())
                .sum()
        })
        .unwrap_or(0);
    // SAFETY: asks for a constant of the system's.
    let per_second = unsafe { libc::sysconf(libc::_SC_CLK_TCK) }.max(1) as u64;
    Duration::from_millis(ticks * 1000 / per_second)
}

/// Memory a process shares with nobody (what a fork has of its template's is not its own).
fn own_memory(pid: i32) -> u64 {
    std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup"))
        .unwrap_or_default()
        .lines()
        .filter(|line| line.starts_with("Private_") || line.starts_with("Swap:"))
        .filter_map(|line| line.split_whitespace().nth(1)?.parse::<u64>().ok())
        .sum::<u64>()
        * 1024
}
