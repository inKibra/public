//! A TCP proxy between one node and the bucket (MinIO): every byte of the
//! node's replication, proofs, leases and ownership records passes through
//! it, so the harness can delay, fail and cut that traffic for real.
//!
//! - **delay**: each chunk the bucket sends back waits `delay_ms`.
//! - **failing**: for `down_ms` of every `period_ms`, open connections are
//!   cut and new ones are closed as soon as they arrive.
//! - **crash**: each connection is cut, with probability `crash_rate`, at a
//!   random point within its first 64 KiB of traffic.
//!
//! The windows are recorded so verification can find outputs released
//! inside one.

use rand::Rng;
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::watch;

#[derive(Clone, Copy, Default, Serialize, Debug)]
pub struct Faults {
    pub delay_ms: u64,
    pub failing: bool,
    pub crash_rate: f64,
}

#[derive(Default, Serialize, Clone)]
pub struct Stats {
    pub connections: u64,
    pub refused: u64,
    pub cut_by_window: u64,
    pub cut_by_crash: u64,
    /// `(start_us, end_us)` of each failure window.
    pub windows: Vec<(f64, f64)>,
}

pub struct Proxy {
    pub port: u16,
    faults: Arc<Mutex<Faults>>,
    down: Arc<AtomicBool>,
    /// Bumped at each window start: open connections watch it and close.
    cut: watch::Sender<u64>,
    stats: Arc<Mutex<Stats>>,
    generation: Arc<AtomicU64>,
}

const PERIOD_MS: u64 = 400;
const DOWN_MS: u64 = 150;

impl Proxy {
    pub async fn start(upstream: String) -> anyhow::Result<Arc<Self>> {
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let (cut, _) = watch::channel(0u64);
        let proxy = Arc::new(Proxy {
            port,
            faults: Arc::default(),
            down: Arc::default(),
            cut,
            stats: Arc::default(),
            generation: Arc::default(),
        });
        let accept = proxy.clone();
        tokio::spawn(async move {
            while let Ok((client, _)) = listener.accept().await {
                let proxy = accept.clone();
                let upstream = upstream.clone();
                tokio::spawn(async move { proxy.serve(client, &upstream).await });
            }
        });
        let windows = proxy.clone();
        tokio::spawn(async move { windows.failing_loop().await });
        Ok(proxy)
    }

    pub fn set(&self, faults: Faults) {
        *self.faults.lock().unwrap() = faults;
    }

    pub fn stats(&self) -> Stats {
        self.stats.lock().unwrap().clone()
    }

    async fn failing_loop(self: Arc<Self>) {
        loop {
            tokio::time::sleep(Duration::from_millis(PERIOD_MS - DOWN_MS)).await;
            if !self.faults.lock().unwrap().failing {
                continue;
            }
            let start = inkibra_cell_executor::now_us();
            self.down.store(true, Ordering::SeqCst);
            let generation = self.generation.fetch_add(1, Ordering::SeqCst) + 1;
            let _ = self.cut.send(generation);
            tokio::time::sleep(Duration::from_millis(DOWN_MS)).await;
            self.down.store(false, Ordering::SeqCst);
            let end = inkibra_cell_executor::now_us();
            self.stats.lock().unwrap().windows.push((start, end));
        }
    }

    async fn serve(self: Arc<Self>, mut client: TcpStream, upstream: &str) {
        self.stats.lock().unwrap().connections += 1;
        if self.down.load(Ordering::SeqCst) {
            self.stats.lock().unwrap().refused += 1;
            return;
        }
        let Ok(mut server) = TcpStream::connect(upstream).await else {
            return;
        };
        let _ = client.set_nodelay(true);
        let _ = server.set_nodelay(true);
        let faults = *self.faults.lock().unwrap();
        let crash_after = (faults.crash_rate > 0.0
            && rand::thread_rng().gen_bool(faults.crash_rate.min(1.0)))
        .then(|| rand::thread_rng().gen_range(1..65_536usize));
        let mut cut = self.cut.subscribe();
        let (mut client_read, mut client_write) = client.split();
        let (mut server_read, mut server_write) = server.split();
        let mut moved = 0usize;
        let mut up = [0u8; 16 * 1024];
        let mut down = [0u8; 16 * 1024];
        loop {
            tokio::select! {
                _ = cut.changed() => {
                    self.stats.lock().unwrap().cut_by_window += 1;
                    return;
                }
                read = client_read.read(&mut up) => {
                    let Ok(n) = read else { return };
                    if n == 0 || server_write.write_all(&up[..n]).await.is_err() {
                        return;
                    }
                    moved += n;
                }
                read = server_read.read(&mut down) => {
                    let Ok(n) = read else { return };
                    if n == 0 {
                        return;
                    }
                    let delay = self.faults.lock().unwrap().delay_ms;
                    if delay > 0 {
                        tokio::time::sleep(Duration::from_millis(delay)).await;
                    }
                    if client_write.write_all(&down[..n]).await.is_err() {
                        return;
                    }
                    moved += n;
                }
            }
            if crash_after.is_some_and(|limit| moved >= limit) {
                self.stats.lock().unwrap().cut_by_crash += 1;
                return;
            }
        }
    }
}
