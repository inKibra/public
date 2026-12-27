//! paged_vfs.rs — a SQLite VFS that faults main-db pages in from the bucket.
//!
//! The fault-in model of paged restore. The main db is a real local file
//! that starts sparse, sized to the pinned cut. On a read of a page the
//! local file does not hold yet, the VFS fetches that page's run from the
//! bucket ([`PageSource`]), writes it into the local file, then lets SQLite
//! read it normally. SQLite otherwise runs as usual over the local file —
//! WAL, page-1 writes, checkpoint — and faulting is hydration.
//!
//! It is a thin wrapper over a base VFS (the host's named VFS, or SQLite's
//! default): every method forwards, except the main db's `xRead`, which
//! faults first, `xWrite` and `xTruncate`, which keep the hydration set
//! honest, and `xOpen`, which sizes the sparse file. The invariants:
//!
//! - One registration serves one database. The hydration set is per
//!   registration, shared by every connection to that file, so a checkpoint
//!   or an earlier fault by one connection is never overwritten by another
//!   connection re-faulting the older cut page.
//! - A page is faulted at most once, and only when the local file does not
//!   hold newer bytes: a page a connection wrote (a checkpoint) is marked
//!   hydrated, and a run that arrives with a fault only fills pages not yet
//!   hydrated.
//! - A page absent from the cut past the commit reads as
//!   the sparse file's zeros, and is marked resolved so it never faults again.
//! - Pages truncated away are forgotten, so a later regrowth faults or
//!   writes them afresh rather than trusting stale marks.
//! - A registration serves one file, the cell's database; any other main
//!   database opened by its name is a plain file, so no second sparse view
//!   can mark the cell's hydration set for bytes the cell never received.
//! - The fault runs on the calling thread and touches no runtime; a failure
//!   surfaces to SQLite as `SQLITE_IOERR_READ` on that read.
//! - Unregistering frees the registration; open files keep their own
//!   references to the reader and the hydration set, and SQLite opens
//!   nothing new through an unregistered VFS.

use crate::ltx::lock_pgno;
use crate::paged::PageSource;
use rusqlite::ffi;
use std::collections::HashSet;
use std::ffi::{c_void, CStr, CString};
use std::os::raw::{c_char, c_int};
use std::path::Path;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Mutex};

/// Says why a page could not be read. `eprintln!` would panic, and end the
/// process, when stderr takes no write (a log on a full disk).
fn log_read_error(why: std::fmt::Arguments<'_>) {
    use std::io::Write;
    let _ = writeln!(std::io::stderr(), "paged_vfs: {why}");
}

/// Type-erased page reader so one VFS registration can serve any client type.
pub trait PageReader: Send + Sync {
    fn page_size(&self) -> u32;
    fn commit(&self) -> u32;
    /// The cut's bytes for `pgno` and the pages stored right after it that
    /// came along in the same read (first entry is `pgno`); empty if the cut
    /// has no such page.
    fn read_run(&self, pgno: u32) -> crate::error::Result<Vec<(u32, Vec<u8>)>>;
    /// Faults served so far, for the hydration count.
    fn faults(&self) -> u64 {
        0
    }
    /// inKibra Cell: a reader outside this process asked for `pgno`; and
    /// where one that is walking the file last asked (`paged::Lead`).
    fn note_reader(&self, _pgno: u32) {}
    fn following(&self) -> Option<u32> {
        None
    }
}

impl PageReader for PageSource {
    fn page_size(&self) -> u32 {
        PageSource::page_size(self)
    }
    fn commit(&self) -> u32 {
        PageSource::commit(self)
    }
    fn read_run(&self, pgno: u32) -> crate::error::Result<Vec<(u32, Vec<u8>)>> {
        self.read_run_blocking(pgno)
    }
    fn faults(&self) -> u64 {
        PageSource::faults(self)
    }
    fn note_reader(&self, pgno: u32) {
        PageSource::note_reader(self, pgno);
    }
    fn following(&self) -> Option<u32> {
        PageSource::following(self)
    }
}

/// Per-registration state, hung off the VFS `pAppData`.
struct VfsAppData {
    base: *mut ffi::sqlite3_vfs,
    /// The cell's database, as the base VFS spells it: the one file the
    /// registration serves.
    path: CString,
    reader: Arc<dyn PageReader>,
    /// Files open through this registration. Unregistering with files still
    /// open used to free the VFS under them: the pager's close deletes the
    /// WAL through `xDelete`, which reads `pAppData` of the freed struct.
    /// The registration is freed by whichever comes last, the unregister or
    /// the final close.
    open_files: std::sync::atomic::AtomicUsize,
    retired: std::sync::atomic::AtomicBool,
    /// Pages whose newest bytes the local main-db file already holds, shared
    /// by every connection opened through this registration. Per-connection
    /// sets would let a later connection re-fault the older cut page over a
    /// page another connection already checkpointed — silent data rollback.
    /// One registration serves one database, so registration scope is
    /// database scope.
    hydrated: Arc<Mutex<HashSet<u32>>>,
}

/// Our `sqlite3_file` subclass: SQLite reads `methods` (first field); the rest is
/// ours. `base` is the underlying VFS's file; `state` its fault-in bookkeeping.
#[repr(C)]
struct PagedFile {
    methods: *const ffi::sqlite3_io_methods,
    base: *mut ffi::sqlite3_file,
    state: *mut FileState,
}

struct FileState {
    /// The registration, for the open-file count (see [`VfsAppData::open_files`]).
    vfs: *mut ffi::sqlite3_vfs,
    /// `Some` only for the main db; other files (WAL, journal) forward untouched.
    reader: Option<Arc<dyn PageReader>>,
    /// The registration's shared hydration set (see [`VfsAppData::hydrated`]).
    hydrated: Arc<Mutex<HashSet<u32>>>,
    page_size: u32,
}

unsafe fn base_vfs(vfs: *mut ffi::sqlite3_vfs) -> *mut ffi::sqlite3_vfs {
    (*((*vfs).pAppData as *mut VfsAppData)).base
}

unsafe fn base_methods(file: *mut ffi::sqlite3_file) -> *const ffi::sqlite3_io_methods {
    let paged = file as *mut PagedFile;
    (*(*paged).base).pMethods
}

// ── file methods ────────────────────────────────────────────────────────────

/// A panic here would unwind across `extern "C"` and abort the process; the
/// fault path spawns threads and locks a mutex, both of which can panic.
/// It is an I/O error to the query instead.
unsafe extern "C" fn x_read(
    file: *mut ffi::sqlite3_file,
    buf: *mut c_void,
    amt: c_int,
    ofst: ffi::sqlite3_int64,
) -> c_int {
    std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        x_read_inner(file, buf, amt, ofst)
    }))
    .unwrap_or(ffi::SQLITE_IOERR_READ)
}

unsafe fn x_read_inner(
    file: *mut ffi::sqlite3_file,
    buf: *mut c_void,
    amt: c_int,
    ofst: ffi::sqlite3_int64,
) -> c_int {
    let paged = file as *mut PagedFile;
    let state = &*(*paged).state;
    if let Some(reader) = &state.reader {
        let ps = state.page_size.max(1) as i64;
        let first = (ofst / ps) as u32 + 1;
        let last = ((ofst + amt as i64 - 1) / ps) as u32 + 1;
        for pgno in first..=last {
            if state.hydrated.lock().unwrap().contains(&pgno) {
                continue;
            }
            // The fetch runs without the lock, so a fault by one connection
            // never stalls another's read of a hydrated page, and a
            // background hydration step never stalls a foreground fault.
            // Two faults of one run both fetch; the loser writes nothing.
            let run = match reader.read_run(pgno) {
                Ok(run) => run,
                // The fill can complete while this fetch is in flight, and
                // then the owner's epoch GC may delete the objects the fetch
                // reads. The page is in the local file by then; read it there
                // instead of failing the query.
                Err(_) if state.hydrated.lock().unwrap().contains(&pgno) => continue,
                Err(err) => {
                    log_read_error(format_args!("read_run(pgno={pgno}) failed: {err}"));
                    return ffi::SQLITE_IOERR_READ;
                }
            };
            let mut hydrated = state.hydrated.lock().unwrap();
            if hydrated.contains(&pgno) {
                continue;
            }
            // Absent in the cut. Past the commit (or the lock page) the
            // sparse file's zeros stand; mark resolved so we do not re-fault.
            // Inside it the map is broken — a plan starts with a snapshot,
            // and a snapshot carries every page — and zeros would go out as
            // data (a 2 GB opener two thirds holes, fleet 2026-09-02): fail
            // the read instead.
            if run.is_empty() {
                if pgno <= reader.commit() && pgno != lock_pgno(ps as u32) {
                    // (Other readers go on, however long the write takes.)
                    drop(hydrated);
                    log_read_error(format_args!(
                        "missing page pgno={pgno} inside commit={}",
                        reader.commit()
                    ));
                    return ffi::SQLITE_IOERR_READ;
                }
                hydrated.insert(pgno);
                continue;
            }
            // Hydrate the whole run, except a page that already holds newer
            // bytes (a checkpoint, or an earlier run) — the cut is older.
            for (pgno_, page) in run {
                if pgno_ != pgno && hydrated.contains(&pgno_) {
                    continue;
                }
                let base = (*paged).base;
                let write = (*base_methods(file)).xWrite.unwrap();
                let rc = write(
                    base,
                    page.as_ptr() as *const c_void,
                    page.len() as c_int,
                    (pgno_ as i64 - 1) * ps,
                );
                if rc != ffi::SQLITE_OK {
                    return rc;
                }
                hydrated.insert(pgno_);
            }
        }
    }
    let read = (*base_methods(file)).xRead.unwrap();
    read((*paged).base, buf, amt, ofst)
}

unsafe extern "C" fn x_write(
    file: *mut ffi::sqlite3_file,
    buf: *const c_void,
    amt: c_int,
    ofst: ffi::sqlite3_int64,
) -> c_int {
    // A write (e.g. a checkpoint) establishes the newest bytes for its pages, so
    // mark them hydrated to keep a later read from faulting an older cut page
    // over them.
    let paged = file as *mut PagedFile;
    let state = &*(*paged).state;
    if state.reader.is_some() {
        let ps = state.page_size.max(1) as i64;
        let first = (ofst / ps) as u32 + 1;
        let last = ((ofst + amt as i64 - 1) / ps) as u32 + 1;
        let mut hydrated = state.hydrated.lock().unwrap();
        let write = (*base_methods(file)).xWrite.unwrap();
        let rc = write((*paged).base, buf, amt, ofst);
        // Only bytes that landed count: a mark on a failed write would turn
        // the page into a hole the fault path never fills.
        if rc == ffi::SQLITE_OK {
            hydrated.extend(first..=last);
        }
        return rc;
    }
    let write = (*base_methods(file)).xWrite.unwrap();
    write((*paged).base, buf, amt, ofst)
}

unsafe extern "C" fn x_close(file: *mut ffi::sqlite3_file) -> c_int {
    let paged = file as *mut PagedFile;
    let rc = match (*base_methods(file)).xClose {
        Some(close) => close((*paged).base),
        None => ffi::SQLITE_OK,
    };
    ffi::sqlite3_free((*paged).base as *mut c_void);
    let state = Box::from_raw((*paged).state);
    let vfs = state.vfs;
    drop(state);
    let app = &*((*vfs).pAppData as *mut VfsAppData);
    let last = app.open_files.fetch_sub(1, Ordering::AcqRel) == 1;
    if last && app.retired.load(Ordering::Acquire) {
        free_vfs(vfs);
    }
    rc
}

/// Frees a registration's allocations: after its unregister, once no file
/// is open through it.
unsafe fn free_vfs(vfs: *mut ffi::sqlite3_vfs) {
    drop(Box::from_raw((*vfs).pAppData as *mut VfsAppData));
    drop(CString::from_raw((*vfs).zName as *mut c_char));
    drop(Box::from_raw(vfs));
}

/// Forward an io-method to the base file verbatim.
macro_rules! forward_io {
    ($name:ident ( $($arg:ident : $ty:ty),* ) $(-> $ret:ty)? => $field:ident) => {
        unsafe extern "C" fn $name(file: *mut ffi::sqlite3_file $(, $arg: $ty)*) $(-> $ret)? {
            let paged = file as *mut PagedFile;
            let m = (*base_methods(file)).$field.unwrap();
            m((*paged).base $(, $arg)*)
        }
    };
}

unsafe extern "C" fn x_truncate(file: *mut ffi::sqlite3_file, size: ffi::sqlite3_int64) -> c_int {
    // Pages past the new size are gone from the local file; drop their marks
    // so a later regrowth faults or writes them afresh instead of reading
    // the base file's zeros as hydrated data.
    let paged = file as *mut PagedFile;
    let state = &*(*paged).state;
    if state.reader.is_some() {
        let ps = state.page_size.max(1) as i64;
        let keep = ((size + ps - 1) / ps).max(0) as u32;
        state.hydrated.lock().unwrap().retain(|pgno| *pgno <= keep);
    }
    let truncate = (*base_methods(file)).xTruncate.unwrap();
    truncate((*paged).base, size)
}
forward_io!(x_sync(flags: c_int) -> c_int => xSync);
forward_io!(x_file_size(size: *mut ffi::sqlite3_int64) -> c_int => xFileSize);
forward_io!(x_lock(lock: c_int) -> c_int => xLock);
forward_io!(x_unlock(lock: c_int) -> c_int => xUnlock);
forward_io!(x_check_reserved_lock(out: *mut c_int) -> c_int => xCheckReservedLock);
forward_io!(x_file_control(op: c_int, arg: *mut c_void) -> c_int => xFileControl);
forward_io!(x_sector_size() -> c_int => xSectorSize);
forward_io!(x_device_characteristics() -> c_int => xDeviceCharacteristics);
forward_io!(x_shm_map(pg: c_int, sz: c_int, ext: c_int, out: *mut *mut c_void) -> c_int => xShmMap);
forward_io!(x_shm_lock(ofst: c_int, n: c_int, flags: c_int) -> c_int => xShmLock);
forward_io!(x_shm_unmap(delete: c_int) -> c_int => xShmUnmap);

unsafe extern "C" fn x_shm_barrier(file: *mut ffi::sqlite3_file) {
    if let Some(barrier) = (*base_methods(file)).xShmBarrier {
        let paged = file as *mut PagedFile;
        barrier((*paged).base);
    }
}

static PAGED_IO_METHODS: ffi::sqlite3_io_methods = ffi::sqlite3_io_methods {
    iVersion: 2,
    xClose: Some(x_close),
    xRead: Some(x_read),
    xWrite: Some(x_write),
    xTruncate: Some(x_truncate),
    xSync: Some(x_sync),
    xFileSize: Some(x_file_size),
    xLock: Some(x_lock),
    xUnlock: Some(x_unlock),
    xCheckReservedLock: Some(x_check_reserved_lock),
    xFileControl: Some(x_file_control),
    xSectorSize: Some(x_sector_size),
    xDeviceCharacteristics: Some(x_device_characteristics),
    xShmMap: Some(x_shm_map),
    xShmLock: Some(x_shm_lock),
    xShmBarrier: Some(x_shm_barrier),
    xShmUnmap: Some(x_shm_unmap),
    xFetch: None,
    xUnfetch: None,
};

// ── vfs methods ───────────────────────────────────────────────────────────────

/// The path SQLite hands `xOpen` is the base VFS's full pathname (absolute,
/// symlinks resolved on unix), so the registered path is spelled the same
/// way, by the same VFS, before the comparison.
unsafe fn full_pathname(base: *mut ffi::sqlite3_vfs, path: &Path) -> Option<CString> {
    let raw = CString::new(path.as_os_str().as_encoded_bytes()).ok()?;
    let mut out = vec![0u8; (*base).mxPathname as usize + 1];
    let full = (*base).xFullPathname?;
    let rc = full(
        base,
        raw.as_ptr(),
        out.len() as c_int,
        out.as_mut_ptr().cast(),
    );
    // SQLITE_OK_SYMLINK (OK in the low byte) reports a resolved symlink.
    if rc & 0xff != ffi::SQLITE_OK {
        return None;
    }
    CStr::from_bytes_until_nul(&out).ok().map(CStr::to_owned)
}

unsafe extern "C" fn x_open(
    vfs: *mut ffi::sqlite3_vfs,
    name: *const c_char,
    file: *mut ffi::sqlite3_file,
    flags: c_int,
    out_flags: *mut c_int,
) -> c_int {
    let app = &*((*vfs).pAppData as *mut VfsAppData);
    let base = app.base;
    // A separate base file, sized as the base VFS expects.
    let base_file = ffi::sqlite3_malloc((*base).szOsFile) as *mut ffi::sqlite3_file;
    if base_file.is_null() {
        return ffi::SQLITE_NOMEM;
    }
    std::ptr::write_bytes(base_file as *mut u8, 0, (*base).szOsFile as usize);

    let open = (*base).xOpen.unwrap();
    let rc = open(base, name, base_file, flags, out_flags);
    if rc != ffi::SQLITE_OK {
        ffi::sqlite3_free(base_file as *mut c_void);
        return rc;
    }

    // The registration serves one file: the cell's database. Any other
    // main database opened by this VFS name (a backup destination, an
    // inspection copy, a neighbour's file) is a plain file, because a second
    // sparse view of the cut would share the hydration set and mark pages
    // the cell's file never received, so the cell reads holes
    // (CelldPagedVfs.tla, `BreakSecondFileShares`).
    let is_cell = flags & ffi::SQLITE_OPEN_MAIN_DB != 0
        && !name.is_null()
        && CStr::from_ptr(name) == app.path.as_c_str();
    let (reader, page_size) = if is_cell {
        (Some(app.reader.clone()), app.reader.page_size())
    } else {
        (None, 0)
    };
    let state = Box::into_raw(Box::new(FileState {
        vfs,
        reader,
        hydrated: app.hydrated.clone(),
        page_size,
    }));
    app.open_files.fetch_add(1, Ordering::AcqRel);

    let paged = file as *mut PagedFile;
    (*paged).methods = &PAGED_IO_METHODS;
    (*paged).base = base_file;
    (*paged).state = state;

    // Size an EMPTY local main-db file to the cut so its logical size is
    // right and un-faulted pages read as holes we intercept. A later open
    // (the actor's connection, an alarm read) finds a file a checkpoint may
    // have grown past the cut; sizing it again would cut those pages off
    // while their hydration marks survive (CelldPagedVfs.tla,
    // `BreakOpenTruncates`).
    if is_cell {
        let methods = &*base_methods(file);
        let mut size: ffi::sqlite3_int64 = 0;
        let rc = (methods.xFileSize.unwrap())(base_file, &mut size);
        if rc != ffi::SQLITE_OK {
            return rc;
        }
        if size == 0 {
            let bytes = i64::from(app.reader.page_size()) * i64::from(app.reader.commit());
            let rc = (methods.xTruncate.unwrap())(base_file, bytes);
            if rc != ffi::SQLITE_OK {
                return rc;
            }
        }
    }
    ffi::SQLITE_OK
}

macro_rules! forward_vfs {
    ($name:ident ( $($arg:ident : $ty:ty),* ) $(-> $ret:ty)? => $field:ident) => {
        unsafe extern "C" fn $name(vfs: *mut ffi::sqlite3_vfs $(, $arg: $ty)*) $(-> $ret)? {
            let base = base_vfs(vfs);
            let m = (*base).$field.unwrap();
            m(base $(, $arg)*)
        }
    };
}

forward_vfs!(x_delete(name: *const c_char, sync: c_int) -> c_int => xDelete);
forward_vfs!(x_access(name: *const c_char, flags: c_int, out: *mut c_int) -> c_int => xAccess);
forward_vfs!(x_full_pathname(name: *const c_char, n: c_int, out: *mut c_char) -> c_int => xFullPathname);
forward_vfs!(x_randomness(n: c_int, out: *mut c_char) -> c_int => xRandomness);
forward_vfs!(x_sleep(micros: c_int) -> c_int => xSleep);
forward_vfs!(x_current_time(out: *mut f64) -> c_int => xCurrentTime);
forward_vfs!(x_get_last_error(n: c_int, out: *mut c_char) -> c_int => xGetLastError);

/// A process-unique suffix for each registration, so re-activations never
/// collide on a name: SQLite finds a VFS by name, process-wide, and an
/// unregistered name may still have files open through it.
static REGISTRATION_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

/// The next registration's name, unique in this process.
pub fn next_registration_name() -> String {
    format!(
        "celld-paged-{}",
        REGISTRATION_SEQ.fetch_add(1, Ordering::SeqCst)
    )
}

/// Registers a paged VFS named `name` that faults the main db's pages in from
/// `reader`. celld opens the cell's database through this VFS name. Call
/// [`unregister_paged_vfs`] when the cell closes.
///
/// `base` names the VFS the paged one wraps; `None` is SQLite's default.
/// celld passes its own named VFS when it runs one, so the local file's I/O
/// stays under that host's control — the deterministic simulation in
/// particular, which cannot judge a crash image written past it.
pub fn register_paged_vfs(
    name: &str,
    base: Option<&str>,
    path: &Path,
    reader: Arc<dyn PageReader>,
) -> crate::error::Result<()> {
    let cname = CString::new(name).map_err(|_| crate::error::Error::LTXCorrupted)?;
    let base_name = base
        .map(CString::new)
        .transpose()
        .map_err(|_| crate::error::Error::LTXCorrupted)?;
    unsafe {
        let base =
            ffi::sqlite3_vfs_find(base_name.as_ref().map_or(std::ptr::null(), |n| n.as_ptr()));
        if base.is_null() {
            return Err(crate::error::Error::Other("no base sqlite VFS".into()));
        }
        let Some(path) = full_pathname(base, path) else {
            return Err(crate::error::Error::Other("paged vfs path".into()));
        };
        let app = Box::into_raw(Box::new(VfsAppData {
            base,
            path,
            reader,
            hydrated: Arc::new(Mutex::new(HashSet::new())),
            open_files: std::sync::atomic::AtomicUsize::new(0),
            retired: std::sync::atomic::AtomicBool::new(false),
        }));
        let vfs = Box::into_raw(Box::new(ffi::sqlite3_vfs {
            iVersion: 2,
            szOsFile: std::mem::size_of::<PagedFile>() as c_int,
            mxPathname: (*base).mxPathname,
            pNext: std::ptr::null_mut(),
            zName: cname.into_raw(),
            pAppData: app as *mut c_void,
            xOpen: Some(x_open),
            xDelete: Some(x_delete),
            xAccess: Some(x_access),
            xFullPathname: Some(x_full_pathname),
            xDlOpen: (*base).xDlOpen,
            xDlError: (*base).xDlError,
            xDlSym: (*base).xDlSym,
            xDlClose: (*base).xDlClose,
            xRandomness: Some(x_randomness),
            xSleep: Some(x_sleep),
            xCurrentTime: Some(x_current_time),
            xGetLastError: Some(x_get_last_error),
            xCurrentTimeInt64: None,
            xSetSystemCall: None,
            xGetSystemCall: None,
            xNextSystemCall: None,
        }));
        let rc = ffi::sqlite3_vfs_register(vfs, 0);
        if rc != ffi::SQLITE_OK {
            return Err(crate::error::Error::Other(
                format!("register vfs {name}: {rc}").into(),
            ));
        }
    }
    Ok(())
}

/// How much of the cut the cell's file holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Hydration {
    /// Pages of the cut the file holds (the lock page never counts).
    pub hydrated: u32,
    /// Pages the cut has, less the lock page.
    pub total: u32,
    /// Faults the registration served so far, foreground and background.
    pub faults: u64,
}

impl Hydration {
    pub fn complete(&self) -> bool {
        self.hydrated >= self.total
    }
}

/// The registration's hydration count, or `None` for an unknown name.
pub fn hydration(name: &str) -> Option<Hydration> {
    let cname = CString::new(name).ok()?;
    unsafe {
        let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
        if vfs.is_null() {
            return None;
        }
        let app = &*((*vfs).pAppData as *mut VfsAppData);
        let commit = app.reader.commit();
        let lock = lock_pgno(app.reader.page_size());
        let hydrated = app.hydrated.lock().unwrap();
        Some(Hydration {
            hydrated: (1..=commit)
                .filter(|p| *p != lock && hydrated.contains(p))
                .count() as u32,
            total: commit - u32::from(lock <= commit),
            faults: app.reader.faults(),
        })
    }
}

/// Faults the rest of the cut in, a run at a time, through the VFS's own
/// read path: a connection on the cell's file whose reads are issued below
/// the pager, so every page arrives the way a foreground fault brings it and
/// nothing else changes. The caller paces the steps and stops them; a
/// hydrated cell reads only its local file, and its faults are inert.
pub struct Hydrator {
    conn: rusqlite::Connection,
    name: String,
    cursor: u32,
    /// inKibra Cell: whether its faults bring one run each (the background
    /// fill, at the operator's rate) or as many as a walk does.
    paced: bool,
    /// inKibra Cell: where the fill was when it left to run ahead of a
    /// reader that is walking the file; it goes back there once the reader
    /// stops (see `paged::Lead`).
    resume: Option<u32>,
}

/// Runs the fill fetches with each of its faults while it is ahead of a
/// reader, beyond the fault's own. (A reader's own fault brings eight, and
/// then waits to be asked again: 22 MiB/s on Cloud Storage, against 45 to
/// 60 for a whole download.)
const AHEAD_RUNS: u32 = 23;

impl Hydrator {
    pub fn open(name: &str, path: &Path) -> crate::error::Result<Self> {
        let conn = rusqlite::Connection::open_with_flags_and_vfs(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            name,
        )
        .map_err(|error| crate::error::Error::Other(format!("hydrator open: {error}").into()))?;
        Ok(Self {
            conn,
            name: name.to_string(),
            cursor: 1,
            paced: true,
            resume: None,
        })
    }

    /// inKibra Cell: for a caller that wants the rest of the cut now (a
    /// cell about to be read whole), not at the background fill's rate.
    pub fn unpaced(mut self) -> Self {
        self.paced = false;
        self
    }

    /// Whether the last step ran ahead of a reader: the caller does not
    /// pace such a step.
    pub fn following(&self) -> bool {
        self.resume.is_some()
    }

    /// Faults in the next hole and the holes after it until at least `pages`
    /// pages arrived (a fault brings a run, so one read can bring many) or
    /// the cut is complete; returns the count afterwards.
    pub fn step(&mut self, pages: u32) -> crate::error::Result<Hydration> {
        let cname =
            CString::new(self.name.as_str()).map_err(|_| crate::error::Error::LTXCorrupted)?;
        let (page_size, commit, lock, reader_at) = unsafe {
            let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
            if vfs.is_null() {
                return Err(crate::error::Error::Other("hydrator: vfs is gone".into()));
            }
            let app = &*((*vfs).pAppData as *mut VfsAppData);
            let page_size = app.reader.page_size();
            let commit = app.reader.commit();
            (page_size, commit, lock_pgno(page_size), app.reader.following())
        };
        // inKibra Cell: a reader is walking the file: the fill leaves where
        // it was and fills from the reader on, so the pages are there when
        // the reader comes to them. (Pages already present cost a lookup.)
        // When the reader stops, the fill goes back.
        if self.paced {
            match reader_at {
                Some(page) => {
                    if self.resume.is_none() {
                        self.resume = Some(self.cursor);
                        self.cursor = page;
                    } else if self.cursor < page {
                        self.cursor = page;
                    }
                }
                None => {
                    if let Some(resume) = self.resume.take() {
                        self.cursor = resume;
                    }
                }
            }
        }
        let following = self.resume.is_some();
        let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
        // SAFETY: `conn` is open, and FILE_POINTER hands out its main file.
        let rc = unsafe {
            ffi::sqlite3_file_control(
                self.conn.handle(),
                c"main".as_ptr(),
                ffi::SQLITE_FCNTL_FILE_POINTER,
                (&mut file as *mut *mut ffi::sqlite3_file).cast(),
            )
        };
        if rc != ffi::SQLITE_OK || file.is_null() {
            return Err(crate::error::Error::Other("hydrator: no main file".into()));
        }
        let mut page = vec![0u8; page_size as usize];
        let gone = || crate::error::Error::Other("hydrator: vfs is gone".into());
        let start = hydration(&self.name).ok_or_else(gone)?.hydrated;
        // The count is recomputed only after a read that faulted: a page the
        // file already holds costs one set lookup, never a walk of the cut,
        // or a whale's step would be quadratic in its pages (the fleet's fill
        // made no progress in ten minutes).
        while self.cursor <= commit {
            let pgno = self.cursor;
            self.cursor += 1;
            if pgno == lock {
                continue;
            }
            let held = unsafe {
                let app = &*((*ffi::sqlite3_vfs_find(cname.as_ptr())).pAppData as *mut VfsAppData);
                let hydrated = app.hydrated.lock().unwrap();
                hydrated.contains(&pgno)
            };
            if held {
                continue;
            }
            // SAFETY: `file` is the live main file and `page` holds a page.
            // (Paced: the fill's rate is the operator's, a run a fault.)
            let buffer = page.as_mut_ptr();
            let read = || unsafe {
                let read = (*(*file).pMethods).xRead.expect("xRead");
                read(
                    file,
                    buffer.cast(),
                    page_size as c_int,
                    (i64::from(pgno) - 1) * i64::from(page_size),
                )
            };
            let rc = if following {
                crate::paged::ahead(AHEAD_RUNS, read)
            } else if self.paced {
                crate::paged::paced(read)
            } else {
                read()
            };
            if rc != ffi::SQLITE_OK {
                return Err(crate::error::Error::Other(
                    format!("hydrate page {pgno}: sqlite rc {rc}").into(),
                ));
            }
            if hydration(&self.name).ok_or_else(gone)?.hydrated - start >= pages {
                break;
            }
        }
        hydration(&self.name).ok_or_else(gone)
    }
}

/// inKibra Cell: the page size of the cut a registration serves.
pub fn page_size(name: &str) -> Option<u32> {
    let cname = CString::new(name).ok()?;
    unsafe {
        let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
        if vfs.is_null() {
            return None;
        }
        Some((*((*vfs).pAppData as *mut VfsAppData)).reader.page_size())
    }
}

/// inKibra Cell: pages a [`Window`] covers. A reader outside this process
/// learns of this many pages for each one it asks for.
pub const WINDOW_PAGES: u32 = 4096;

/// inKibra Cell: which pages of a stretch of the cell's file are present
/// (their newest bytes are in the local file).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Window {
    /// The first page the window covers (pages count from 1).
    pub first: u32,
    /// One bit a page, least significant first: bit `i` of the whole is
    /// page `first + i`. Pages past the cut's end and the lock page read as
    /// present: nothing is to be fetched for them.
    pub bits: Vec<u8>,
    /// Every page of the cut is present: nothing more is ever to be asked.
    pub complete: bool,
}

impl Window {
    pub fn has(&self, pgno: u32) -> bool {
        let Some(index) = pgno.checked_sub(self.first) else {
            return false;
        };
        self.bits.get((index / 8) as usize).is_some_and(|byte| byte & (1 << (index % 8)) != 0)
    }
}

/// inKibra Cell: makes pages of the cell's file present on request, for a
/// reader that is not this process: a Bun executor's own SQLite connection,
/// whose file layer asks before it reads a page it has not seen
/// (`docs/paging.md`). A fault here is the VFS's own: a read issued below
/// the pager, as [`Hydrator`] issues them, so the page and its run arrive
/// exactly as a read by a connection of this process brings them, are
/// written once, and are marked in the registration's one hydration set.
pub struct Faulter {
    conn: rusqlite::Connection,
    name: String,
}

impl Faulter {
    pub fn open(name: &str, path: &Path) -> crate::error::Result<Self> {
        let conn = rusqlite::Connection::open_with_flags_and_vfs(
            path,
            rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE | rusqlite::OpenFlags::SQLITE_OPEN_NO_MUTEX,
            name,
        )
        .map_err(|error| crate::error::Error::Other(format!("faulter open: {error}").into()))?;
        Ok(Self { conn, name: name.to_string() })
    }

    /// Makes `pgno` present and says which pages around it are.
    pub fn fault(&mut self, pgno: u32) -> crate::error::Result<Window> {
        let gone = || crate::error::Error::Other("faulter: vfs is gone".into());
        let cname = CString::new(self.name.as_str()).map_err(|_| crate::error::Error::LTXCorrupted)?;
        let (page_size, commit, lock, held) = unsafe {
            let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
            if vfs.is_null() {
                return Err(gone());
            }
            let app = &*((*vfs).pAppData as *mut VfsAppData);
            let page_size = app.reader.page_size();
            let held = app.hydrated.lock().unwrap().contains(&pgno);
            (page_size, app.reader.commit(), lock_pgno(page_size), held)
        };
        if pgno == 0 {
            return Err(crate::error::Error::Other("faulter: page 0".into()));
        }
        // (For the background fill: a reader that keeps asking further on
        // is walking the file.)
        unsafe {
            let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
            if !vfs.is_null() {
                (*((*vfs).pAppData as *mut VfsAppData)).reader.note_reader(pgno);
            }
        }
        if !held && pgno <= commit && pgno != lock {
            let mut file: *mut ffi::sqlite3_file = std::ptr::null_mut();
            // SAFETY: `conn` is open, and FILE_POINTER hands out its main file.
            let rc = unsafe {
                ffi::sqlite3_file_control(
                    self.conn.handle(),
                    c"main".as_ptr(),
                    ffi::SQLITE_FCNTL_FILE_POINTER,
                    (&mut file as *mut *mut ffi::sqlite3_file).cast(),
                )
            };
            if rc != ffi::SQLITE_OK || file.is_null() {
                return Err(crate::error::Error::Other("faulter: no main file".into()));
            }
            let mut page = vec![0u8; page_size as usize];
            // SAFETY: `file` is the live main file and `page` holds a page.
            let rc = unsafe {
                let read = (*(*file).pMethods).xRead.expect("xRead");
                read(file, page.as_mut_ptr().cast(), page_size as c_int, (i64::from(pgno) - 1) * i64::from(page_size))
            };
            if rc != ffi::SQLITE_OK {
                return Err(crate::error::Error::Other(format!("fault page {pgno}: sqlite rc {rc}").into()));
            }
        }
        let first = (pgno - 1) / WINDOW_PAGES * WINDOW_PAGES + 1;
        let mut bits = vec![0u8; (WINDOW_PAGES / 8) as usize];
        let complete = unsafe {
            let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
            if vfs.is_null() {
                return Err(gone());
            }
            let app = &*((*vfs).pAppData as *mut VfsAppData);
            let hydrated = app.hydrated.lock().unwrap();
            for index in 0..WINDOW_PAGES {
                let page = first + index;
                if page > commit || page == lock || hydrated.contains(&page) {
                    bits[(index / 8) as usize] |= 1 << (index % 8);
                }
            }
            (1..=commit).all(|page| page == lock || hydrated.contains(&page))
        };
        Ok(Window { first, bits, complete })
    }
}

/// Unregisters and frees a paged VFS registered by [`register_paged_vfs`].
pub fn unregister_paged_vfs(name: &str) -> crate::error::Result<()> {
    let cname = CString::new(name).map_err(|_| crate::error::Error::LTXCorrupted)?;
    unsafe {
        let vfs = ffi::sqlite3_vfs_find(cname.as_ptr());
        if vfs.is_null() {
            return Ok(());
        }
        ffi::sqlite3_vfs_unregister(vfs);
        let app = &*((*vfs).pAppData as *mut VfsAppData);
        app.retired.store(true, Ordering::Release);
        if app.open_files.load(Ordering::Acquire) == 0 {
            free_vfs(vfs);
        }
    }
    Ok(())
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod faulter_tests {
    use super::*;
    use std::sync::atomic::AtomicU32;

    /// A cut served from memory: every page of a real database, in runs of
    /// four from the page asked for, counting how often each page was the
    /// one asked for.
    struct Cut {
        page_size: u32,
        pages: Vec<Vec<u8>>,
        fetched: Vec<AtomicU32>,
        lead: Mutex<crate::paged::Lead>,
    }

    impl PageReader for Cut {
        fn page_size(&self) -> u32 {
            self.page_size
        }
        fn commit(&self) -> u32 {
            self.pages.len() as u32
        }
        fn read_run(&self, pgno: u32) -> crate::error::Result<Vec<(u32, Vec<u8>)>> {
            let mut run = Vec::new();
            self.fetched[pgno as usize - 1].fetch_add(1, Ordering::SeqCst);
            for page in pgno..(pgno + 4).min(self.pages.len() as u32 + 1) {
                run.push((page, self.pages[page as usize - 1].clone()));
            }
            Ok(run)
        }
        fn note_reader(&self, pgno: u32) {
            self.lead.lock().unwrap().note(pgno, std::time::Instant::now());
        }
        fn following(&self) -> Option<u32> {
            self.lead.lock().unwrap().following(std::time::Instant::now())
        }
    }

    /// A database of a few hundred pages, as its pages; and where the paged
    /// copy of it is to be.
    fn cut(name: &str) -> (Arc<Cut>, std::path::PathBuf, String) {
        let dir = std::env::temp_dir().join(format!("faulter-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let source = dir.join("source.sqlite");
        {
            let conn = rusqlite::Connection::open(&source).unwrap();
            conn.execute_batch("PRAGMA page_size = 4096; CREATE TABLE rows (id INTEGER PRIMARY KEY, body BLOB NOT NULL);").unwrap();
            for id in 0..300 {
                conn.execute("INSERT INTO rows (id, body) VALUES (?1, ?2)", rusqlite::params![id, vec![id as u8; 3000]]).unwrap();
            }
        }
        let bytes = std::fs::read(&source).unwrap();
        let pages: Vec<Vec<u8>> = bytes.chunks(4096).map(<[u8]>::to_vec).collect();
        assert!(pages.len() > 200, "{} pages", pages.len());
        let fetched = pages.iter().map(|_| AtomicU32::new(0)).collect();
        // celld starts a paged cell from an empty local file.
        std::fs::File::create(dir.join("db.sqlite")).unwrap();
        let registration = format!("faulter-test-{name}-{}", std::process::id());
        (Arc::new(Cut { page_size: 4096, pages, fetched, lead: Mutex::new(crate::paged::Lead::default()) }), dir.join("db.sqlite"), registration)
    }

    #[test]
    fn a_page_asked_for_is_fetched_once_and_is_in_the_file() {
        let (cut, path, name) = cut("once");
        register_paged_vfs(&name, None, &path, cut.clone()).unwrap();
        let mut faulter = Faulter::open(&name, &path).unwrap();
        let window = faulter.fault(9).unwrap();
        // The page and its run are present, their neighbours are not.
        assert_eq!(window.first, 1);
        assert!((9..=12).all(|page| window.has(page)), "the run came with it");
        assert!(!window.has(8) && !window.has(13) && !window.complete);
        // Past the cut's end there is nothing to fetch.
        assert!(window.has(cut.pages.len() as u32 + 1));
        // The file holds the page's bytes, for a reader that knows nothing
        // of this layer.
        let file = std::fs::read(&path).unwrap();
        assert_eq!(file.len(), cut.pages.len() * 4096);
        assert_eq!(&file[8 * 4096..9 * 4096], cut.pages[8].as_slice());
        assert!(file[12 * 4096..13 * 4096].iter().all(|byte| *byte == 0), "a hole");
        // Asked again, and by a read through the layer: not fetched again.
        faulter.fault(9).unwrap();
        faulter.fault(11).unwrap();
        let asked = |page: usize| cut.fetched[page - 1].load(Ordering::SeqCst);
        assert_eq!((asked(9), asked(10), asked(11), asked(12)), (1, 0, 0, 0));
        drop(faulter);
        unregister_paged_vfs(&name).unwrap();
    }

    #[test]
    fn the_fill_leaves_its_place_for_a_reader_that_walks_and_goes_back() {
        let (cut, path, name) = cut("follow");
        register_paged_vfs(&name, None, &path, cut.clone()).unwrap();
        let mut faulter = Faulter::open(&name, &path).unwrap();
        let mut fill = Hydrator::open(&name, &path).unwrap();
        let present = |page: u32| faulter_window(&name, page);
        fn faulter_window(name: &str, page: u32) -> bool {
            let cname = CString::new(name).unwrap();
            unsafe {
                let app = &*((*ffi::sqlite3_vfs_find(cname.as_ptr())).pAppData as *mut VfsAppData);
                let hydrated = app.hydrated.lock().unwrap();
                hydrated.contains(&page)
            }
        }
        // The fill alone starts at the file's first page.
        fill.step(4).unwrap();
        assert!(!fill.following());
        assert!(present(1) && !present(120));
        // A reader asks its way up the file from page 100: three asks, each
        // past the last.
        for page in [100, 104, 108] {
            faulter.fault(page).unwrap();
        }
        // The fill's next step is from the reader on, and is not the pages
        // after its own place.
        fill.step(8).unwrap();
        assert!(fill.following(), "the reader is walking");
        assert!((112..120).all(present), "the pages ahead of the reader");
        assert!(!present(20), "the fill's own place waits");
        // The reader stops: once its last ask is two seconds old the fill
        // is back where it was.
        std::thread::sleep(std::time::Duration::from_millis(2_100));
        fill.step(8).unwrap();
        assert!(!fill.following());
        assert!(present(12), "the fill went on from where it had been");
        drop((faulter, fill));
        unregister_paged_vfs(&name).unwrap();
    }

    #[test]
    fn requests_and_the_layers_own_reads_share_one_record() {
        let (cut, path, name) = cut("shared");
        register_paged_vfs(&name, None, &path, cut.clone()).unwrap();
        let mut faulter = Faulter::open(&name, &path).unwrap();
        faulter.fault(40).unwrap();
        // A connection of this process reads the whole database through the
        // layer: every row is there, and nothing is fetched twice.
        {
            let conn = rusqlite::Connection::open_with_flags_and_vfs(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE, name.as_str()).unwrap();
            let (rows, bytes): (i64, i64) = conn.query_row("SELECT count(*), sum(length(body)) FROM rows", [], |row| Ok((row.get(0)?, row.get(1)?))).unwrap();
            assert_eq!((rows, bytes), (300, 900_000));
        }
        assert!(cut.fetched.iter().all(|count| count.load(Ordering::SeqCst) <= 1), "a page that was present was fetched");
        // What the scan did not touch, a request brings; then the cut is
        // complete, the file is the source, and a request fetches nothing.
        let total = cut.pages.len() as u32;
        let mut last = None;
        for page in 1..=total {
            last = Some(faulter.fault(page).unwrap());
        }
        assert!(last.unwrap().complete);
        assert!(hydration(&name).unwrap().complete());
        assert!(cut.fetched.iter().all(|count| count.load(Ordering::SeqCst) <= 1), "a page that was present was fetched");
        assert_eq!(std::fs::read(&path).unwrap(), cut.pages.concat());
        let fetches: u32 = cut.fetched.iter().map(|count| count.load(Ordering::SeqCst)).sum();
        faulter.fault(1).unwrap();
        faulter.fault(total).unwrap();
        assert_eq!(fetches, cut.fetched.iter().map(|count| count.load(Ordering::SeqCst)).sum::<u32>(), "a complete cut fetches nothing");
        drop(faulter);
        unregister_paged_vfs(&name).unwrap();
    }

    #[test]
    fn a_window_is_the_stretch_the_page_is_in() {
        let window = Window { first: 4097, bits: vec![0b0000_0101], complete: false };
        assert!(window.has(4097) && !window.has(4098) && window.has(4099));
        assert!(!window.has(1) && !window.has(4097 + 8), "outside what it covers");
    }
}
