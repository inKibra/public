// inKibra Cell: the page service of a cell that is being paged in
// (docs/paging.md).
//
// The node restores a large cell as a sparse file and fetches each page
// from the bucket the first time it is read (celld's paged VFS). The cell's
// code runs in an executor process, whose own SQLite connection reads the
// file through a small file layer (sqlite/guard/cellpager.c) that
// asks here before it reads a page it has not seen. The answer is celld's
// own fault, issued through the paged VFS (`celld_ltx::paged_vfs::Faulter`):
// the page and its run are fetched once, written by this process alone, and
// marked in the registration's one hydration set, whoever asked first.
//
// The socket is in the cell's directory, which an executor's sandbox shows
// only while the cell is opened; the executor connects then and keeps the
// connection. Requests, little-endian:
//
//   request   'P' pgno:u32
//   response  status:u8 (0 ok)  complete:u8  bytes:u16  first:u32  bits[bytes]

use std::io::{Read, Write};
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use celld_ltx::paged_vfs::Faulter;

pub use inkibra_cell_executor::host::PAGE_SOCKET;

/// One cell's page service: a listener and a thread for each connection.
pub struct PageService {
    stop: Arc<AtomicBool>,
    socket: PathBuf,
    threads: Mutex<Vec<std::thread::JoinHandle<()>>>,
    connections: Arc<Mutex<Vec<UnixStream>>>,
    /// Pages asked for, and those of them that were not present.
    pub asked: Arc<AtomicU64>,
    pub faulted: Arc<AtomicU64>,
}

impl PageService {
    /// Serves the cell whose database is `db`, registered with celld's paged
    /// VFS as `vfs`, at `pages.sock` in `dir`.
    pub fn start(dir: &Path, vfs: &str, db: &Path) -> Result<Arc<Self>> {
        let socket = dir.join(PAGE_SOCKET);
        let _ = std::fs::remove_file(&socket);
        // A Unix socket's path is at most 107 bytes, and a cell's directory
        // can be longer: bind through the directory's descriptor.
        let directory =
            std::fs::File::open(dir).with_context(|| format!("open {}", dir.display()))?;
        let listener = UnixListener::bind(format!(
            "/proc/self/fd/{}/{PAGE_SOCKET}",
            directory.as_raw_fd()
        ))
        .with_context(|| format!("bind {}", socket.display()))?;
        drop(directory);
        listener.set_nonblocking(true)?;
        let service = Arc::new(Self {
            stop: Arc::new(AtomicBool::new(false)),
            socket,
            threads: Mutex::new(Vec::new()),
            connections: Arc::new(Mutex::new(Vec::new())),
            asked: Arc::new(AtomicU64::new(0)),
            faulted: Arc::new(AtomicU64::new(0)),
        });
        let accepting = {
            let service = service.clone();
            let vfs = vfs.to_string();
            let db = db.to_path_buf();
            std::thread::Builder::new().name("cell-pages".into()).spawn(move || {
                while !service.stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _)) => {
                            let _ = stream.set_nonblocking(false);
                            if let Ok(kept) = stream.try_clone() {
                                service.connections.lock().unwrap().push(kept);
                            }
                            let (vfs, db) = (vfs.clone(), db.clone());
                            let (asked, faulted) = (service.asked.clone(), service.faulted.clone());
                            let serving = std::thread::Builder::new().name("cell-pages".into()).spawn(move || {
                                if let Err(error) = serve(stream, &vfs, &db, &asked, &faulted) {
                                    tracing::info!(event = "page_service_closed", %vfs, reason = format!("{error:#}"));
                                }
                            });
                            if let Ok(serving) = serving {
                                service.threads.lock().unwrap().push(serving);
                            }
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => std::thread::sleep(Duration::from_millis(20)),
                        Err(_) => break,
                    }
                }
            })?
        };
        service.threads.lock().unwrap().push(accepting);
        Ok(service)
    }

    /// Ends the service and waits for its threads: their connections on the
    /// cell's file are closed before the node closes the cell.
    pub fn stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        for connection in self.connections.lock().unwrap().drain(..) {
            let _ = connection.shutdown(std::net::Shutdown::Both);
        }
        let threads: Vec<_> = self.threads.lock().unwrap().drain(..).collect();
        for thread in threads {
            let _ = thread.join();
        }
        let _ = std::fs::remove_file(&self.socket);
    }
}

impl Drop for PageService {
    fn drop(&mut self) {
        self.stop();
    }
}

static REFUSED: Mutex<std::collections::BTreeSet<u32>> =
    Mutex::new(std::collections::BTreeSet::new());

fn fail_every() -> Option<u64> {
    static EVERY: std::sync::OnceLock<Option<u64>> = std::sync::OnceLock::new();
    *EVERY.get_or_init(|| {
        std::env::var("INKIBRA_CELL_PAGE_FAIL_EVERY")
            .ok()
            .and_then(|value| value.parse().ok())
            .filter(|every| *every > 0)
    })
}

fn serve(
    mut stream: UnixStream,
    vfs: &str,
    db: &Path,
    asked: &AtomicU64,
    faulted: &AtomicU64,
) -> Result<()> {
    let mut faulter = Faulter::open(vfs, db).map_err(|error| anyhow::anyhow!("{error}"))?;
    loop {
        let mut request = [0u8; 5];
        if let Err(error) = stream.read_exact(&mut request) {
            // The executor closed the cell.
            if error.kind() == std::io::ErrorKind::UnexpectedEof {
                return Ok(());
            }
            return Err(error.into());
        }
        anyhow::ensure!(request[0] == b'P', "an unknown request");
        let pgno = u32::from_le_bytes([request[1], request[2], request[3], request[4]]);
        asked.fetch_add(1, Ordering::Relaxed);
        let held = celld_ltx::paged_vfs::hydration(vfs).map_or(0, |hydration| hydration.hydrated);
        let mut response = Vec::with_capacity(8 + 512);
        // A drill's aid: the first request this node gets for every Nth
        // page is refused, as when the bucket cannot be read
        // (`INKIBRA_CELL_PAGE_FAIL_EVERY`); asked for again, it is served.
        let refused = fail_every().is_some_and(|every| {
            u64::from(pgno) % every == 0 && REFUSED.lock().unwrap().insert(pgno)
        });
        let fault = if refused {
            Err(celld_ltx::error::Error::Other("refused for a drill".into()))
        } else {
            faulter.fault(pgno)
        };
        match fault {
            Ok(window) => {
                if celld_ltx::paged_vfs::hydration(vfs)
                    .is_some_and(|hydration| hydration.hydrated > held)
                {
                    faulted.fetch_add(1, Ordering::Relaxed);
                }
                response.push(0);
                response.push(u8::from(window.complete));
                response.extend_from_slice(&u16::try_from(window.bits.len())?.to_le_bytes());
                response.extend_from_slice(&window.first.to_le_bytes());
                response.extend_from_slice(&window.bits);
            }
            Err(error) => {
                tracing::warn!(event = "page_fault_failed", %vfs, pgno, %error, "a page could not be made present");
                response.extend_from_slice(&[1, 0, 0, 0, 0, 0, 0, 0]);
            }
        }
        stream.write_all(&response)?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use celld_ltx::paged_vfs::{register_paged_vfs, unregister_paged_vfs, PageReader};

    struct Cut {
        pages: Vec<Vec<u8>>,
    }

    impl PageReader for Cut {
        fn page_size(&self) -> u32 {
            4096
        }
        fn commit(&self) -> u32 {
            self.pages.len() as u32
        }
        fn read_run(&self, pgno: u32) -> celld_ltx::error::Result<Vec<(u32, Vec<u8>)>> {
            Ok(vec![(pgno, self.pages[pgno as usize - 1].clone())])
        }
    }

    /// The service speaks what the executor's file layer does: a page asked
    /// for over the socket is in the file when the answer comes, and the
    /// answer says so.
    #[test]
    fn a_page_asked_for_over_the_socket_is_present_when_the_answer_comes() {
        // A cell's directory with a long name, as an environment's cells have.
        let dir = std::env::temp_dir().join(format!(
            "page-service-{}-{}",
            std::process::id(),
            "x".repeat(120)
        ));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let db = dir.join("db.sqlite");
        std::fs::File::create(&db).unwrap();
        let pages: Vec<Vec<u8>> = (0..40u8).map(|fill| vec![fill + 1; 4096]).collect();
        let name = format!("page-service-test-{}", std::process::id());
        register_paged_vfs(
            &name,
            None,
            &db,
            Arc::new(Cut {
                pages: pages.clone(),
            }),
        )
        .unwrap();
        let service = PageService::start(&dir, &name, &db).unwrap();

        let directory = std::fs::File::open(&dir).unwrap();
        let mut stream = UnixStream::connect(format!(
            "/proc/self/fd/{}/{PAGE_SOCKET}",
            directory.as_raw_fd()
        ))
        .unwrap();
        let mut ask = |pgno: u32| {
            let mut request = vec![b'P'];
            request.extend_from_slice(&pgno.to_le_bytes());
            stream.write_all(&request).unwrap();
            let mut header = [0u8; 8];
            stream.read_exact(&mut header).unwrap();
            let mut bits = vec![0u8; u16::from_le_bytes([header[2], header[3]]) as usize];
            stream.read_exact(&mut bits).unwrap();
            (
                header[0],
                header[1],
                u32::from_le_bytes([header[4], header[5], header[6], header[7]]),
                bits,
            )
        };
        let (status, complete, first, bits) = ask(7);
        assert_eq!((status, complete, first), (0, 0, 1));
        assert_ne!(bits[0] & (1 << 6), 0, "page 7 is present");
        assert_eq!(bits[0] & (1 << 5), 0, "page 6 is not");
        let file = std::fs::read(&db).unwrap();
        assert_eq!(&file[6 * 4096..7 * 4096], pages[6].as_slice());
        // Every page, then the answer says the cut is complete.
        let mut last = 0;
        for pgno in 1..=40 {
            last = ask(pgno).1;
        }
        assert_eq!(last, 1);
        assert_eq!(std::fs::read(&db).unwrap(), pages.concat());
        assert_eq!(service.asked.load(Ordering::Relaxed), 41);
        // No page was fetched twice (the first may have come with the
        // service's own connection opening the file).
        let faulted = service.faulted.load(Ordering::Relaxed);
        assert!(
            (39..=40).contains(&faulted),
            "{faulted} faults for 40 pages"
        );
        // A page that does not exist is an error, not a hang.
        assert_eq!(ask(0).0, 1);
        drop(stream);
        service.stop();
        unregister_paged_vfs(&name).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}
