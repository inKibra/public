//! paged.rs — read-on-demand paging from replica objects.
//!
//! The read path of paged restore, ported from Litestream's
//! VFS. A cold cell serves a page by fetching only that page's frame from the
//! bucket instead of downloading its whole restore chain: build a page map from
//! each planned object's trailing page index, then range-read and decode one
//! frame per demanded page.
//!
//! An LTX file ends with `[page index][8-byte index length][16-byte trailer]`,
//! and every object celld writes carries the index (`codec::Encoder::close`),
//! so the map reads the index tail-first and never downloads the frames it does
//! not need.

use crate::client::ReplicaClient;
use crate::codec::{decode_page_frame_of, decode_page_index};
use crate::error::{Error, Result};
use crate::ltx::{FileInfo, Header, HEADER_SIZE, TRAILER_SIZE};
use crate::ltx_file_path;
use crate::TXID;
use futures_util::StreamExt;
use std::collections::BTreeSet;
use std::collections::HashMap;
use std::io::Read;
use std::io::Seek;
use std::sync::Mutex;

/// Bytes fetched from the object tail first, sized to hold the whole page index
/// of an ordinary object in one read; a larger index needs a second read. A
/// fold of thirty 1 MB rows indexes ~8,000 pages in ~70 KiB, so 32 KiB cost
/// every object of the 5 GB whale a second round trip: its map took 12 s on
/// the node. Bytes are cheap on a ranged read; rounds are the cost.
const TAIL_FETCH_BYTES: u64 = 256 * 1024;

/// Width of the big-endian page-index-length field, between the index and the
/// trailer.
const INDEX_LEN_FIELD: u64 = 8;

/// The most frame bytes one fault fetches. A fault brings its page's whole
/// run — the consecutive pages stored as adjacent frames of the same object,
/// which is how a snapshot or compaction lays a b-tree's leaves and a blob's
/// overflow chain out — so a sequential read costs one round-trip per run
/// instead of one per 4KiB page. 64 pages caps the waste on a scattered
/// point lookup, whose interior pages sit in runs it will not read.
pub const READAHEAD_BYTES: u64 = 1024 * 1024;

/// Object page indexes fetched at once while building a map: a whale's plan
/// of ~200 objects in a few rounds.
const INDEX_FETCH_CONCURRENCY: usize = 32;

/// Fetches and decodes one object's page index with ranged reads, without
/// downloading the object. It reads the tail, takes the index length from the
/// 8-byte field before the trailer, and decodes the index — a second exact
/// read only when the index is larger than the tail fetch.
///
/// Returns the `(pgno, frame_offset, frame_size)` entries: each page's whole
/// frame lives at `frame_offset` in the file, `frame_size` bytes long.
pub async fn fetch_page_index<C: ReplicaClient>(
    client: &C,
    info: &FileInfo,
) -> Result<Vec<(u32, u64, u64)>> {
    Ok(fetch_page_index_vouched(client, info).await?.0)
}

/// inKibra Cell: [`fetch_page_index`], and whether a page read alone from
/// the object can be verified (`docs/paging.md`). True when the read of the
/// tail returned the whole object, which was then decoded and checked
/// against its own checksum, or when its pages are stored with a content
/// checksum (the LZ4-frame encoding); false for the block encoding, whose
/// pages nothing vouches for, and for an object whose encoding the tail
/// does not show.
pub async fn fetch_page_index_vouched<C: ReplicaClient>(
    client: &C,
    info: &FileInfo,
) -> Result<(Vec<(u32, u64, u64)>, bool)> {
    let size = u64::try_from(info.size).map_err(|_| Error::LTXCorrupted)?;
    let footer = INDEX_LEN_FIELD + TRAILER_SIZE as u64;
    if size < footer {
        return Err(Error::LTXCorrupted);
    }

    let tail_len = TAIL_FETCH_BYTES.min(size);
    let tail_start = size - tail_len;
    let tail = client
        .read_range(
            info.level,
            info.min_txid,
            info.max_txid,
            tail_start,
            tail_len,
        )
        .await?;
    if (tail.len() as u64) < footer {
        return Err(Error::LTXCorrupted);
    }

    // The index-length field sits just before the trailer; the index precedes
    // it. Compute the index's file range from the object size, so a partial
    // tail read still locates it.
    let field_at = tail.len() - TRAILER_SIZE - INDEX_LEN_FIELD as usize;
    let index_len = u64::from_be_bytes(
        tail[field_at..field_at + INDEX_LEN_FIELD as usize]
            .try_into()
            .map_err(|_| Error::LTXCorrupted)?,
    );
    let index_end = size - footer;
    let index_start = index_end
        .checked_sub(index_len)
        .ok_or(Error::LTXCorrupted)?;

    if index_start >= tail_start {
        let lo = (index_start - tail_start) as usize;
        let hi = (index_end - tail_start) as usize;
        let entries = decode_page_index(&tail[lo..hi])?;
        let vouched = if tail_start == 0 {
            // The whole object is here: its own checksum covers every page.
            crate::ltx::decode_file(&tail)?;
            true
        } else {
            // One page's header says how the object's pages are stored.
            match entries.iter().find(|(_, offset, _)| *offset >= tail_start) {
                Some((_, offset, _)) => {
                    let at = (*offset - tail_start) as usize;
                    let header = tail.get(at..at + crate::ltx::PAGE_HEADER_SIZE).ok_or(Error::LTXCorrupted)?;
                    crate::ltx::PageHeader::parse(header)?.flags & crate::ltx::PAGE_HEADER_FLAG_SIZE == 0
                }
                None => page_checksummed(client, info, &entries).await?,
            }
        };
        Ok((entries, vouched))
    } else {
        let index_bytes = client
            .read_range(
                info.level,
                info.min_txid,
                info.max_txid,
                index_start,
                index_len,
            )
            .await?;
        // An index larger than the tail (a few hundred MiB of pages): no
        // page of the object is in hand, so one page's header is read.
        let entries = decode_page_index(&index_bytes)?;
        let vouched = page_checksummed(client, info, &entries).await?;
        Ok((entries, vouched))
    }
}

/// inKibra Cell: whether the object's pages are stored with a content
/// checksum, from the header of its first page (one small ranged read). An
/// object is written by one encoder, so one page speaks for all.
async fn page_checksummed<C: ReplicaClient>(client: &C, info: &FileInfo, entries: &[(u32, u64, u64)]) -> Result<bool> {
    let Some((_, offset, _)) = entries.first() else {
        return Ok(true);
    };
    let header = client
        .read_range(info.level, info.min_txid, info.max_txid, *offset, crate::ltx::PAGE_HEADER_SIZE as u64)
        .await?;
    Ok(crate::ltx::PageHeader::parse(&header)?.flags & crate::ltx::PAGE_HEADER_FLAG_SIZE == 0)
}

/// Where one page's frame lives: the object that holds it and the byte range of
/// its frame within that object.
#[derive(Debug, Clone)]
pub struct PageLocator {
    pub info: FileInfo,
    pub offset: u64,
    pub size: u64,
}

/// An immutable per-activation view of a restore cut: which object serves each
/// page, plus the page size and the database's page count at the cut. Built
/// once from a plan and never updated in place, so a faulted page always comes
/// from the pinned cut even as newer objects land.
#[derive(Debug)]
pub struct PageMap {
    pub page_size: u32,
    pub commit: u32,
    pub pages: HashMap<u32, PageLocator>,
    /// inKibra Cell: objects of the plan whose pages cannot be verified
    /// when read alone (`fetch_page_index_vouched`).
    pub unverified: Vec<FileInfo>,
}

/// Builds a page map over a restore `plan` (as [`crate::replica::calc_restore_plan`]
/// returns it, oldest object first) without downloading the objects. It fetches
/// each object's page index and inserts its pages, so a later object in the
/// chain overrides an earlier one — last-writer-wins, the newest version of
/// each page. The page size and commit come from the newest object's header.
pub async fn build_page_map<C: ReplicaClient>(client: &C, plan: &[FileInfo]) -> Result<PageMap> {
    let newest = plan.last().ok_or(Error::TxNotAvailable)?;
    let mut pages: HashMap<u32, PageLocator> = HashMap::new();
    // The indexes are independent reads, so fetch them concurrently; a whale's
    // plan of two dozen objects otherwise costs two round-trips each, in
    // series, on the activation path. `buffered` keeps plan order for the
    // last-writer-wins insertion below.
    // Built as a Vec first: a closure held inside this future's state would
    // make it higher-ranked over the plan's borrow and unspawnable.
    let header_bytes = client
        .read_range(
            newest.level,
            newest.min_txid,
            newest.max_txid,
            0,
            HEADER_SIZE as u64,
        )
        .await?;
    let header = Header::parse(&header_bytes)?;
    let fetches: Vec<_> = plan
        .iter()
        .map(|info| fetch_page_index_vouched(client, info))
        .collect();
    let mut unverified = Vec::new();
    let mut indexes = futures_util::stream::iter(fetches).buffered(INDEX_FETCH_CONCURRENCY);
    let mut planned = plan.iter();
    while let Some(index) = indexes.next().await {
        let info = planned.next().expect("one index per planned object");
        let (index, vouched) = index?;
        if !vouched {
            unverified.push(info.clone());
        }
        // An older object can hold pages past the newest commit (the
        // database shrank since); they are not part of the cut.
        for (pgno, offset, size) in index.into_iter().filter(|(p, _, _)| *p <= header.commit) {
            pages.insert(
                pgno,
                PageLocator {
                    info: info.clone(),
                    offset,
                    size,
                },
            );
        }
    }
    Ok(PageMap {
        page_size: header.page_size,
        commit: header.commit,
        pages,
        unverified,
    })
}

impl PageMap {
    /// Serves one page: range-reads its frame from the object the map points to
    /// and decodes it. `None` when the cut has no such page (a page above the
    /// commit, or one never written).
    pub async fn read_page<C: ReplicaClient>(
        &self,
        client: &C,
        pgno: u32,
    ) -> Result<Option<Vec<u8>>> {
        let Some(loc) = self.pages.get(&pgno) else {
            return Ok(None);
        };
        let frame = client
            .read_range(
                loc.info.level,
                loc.info.min_txid,
                loc.info.max_txid,
                loc.offset,
                loc.size,
            )
            .await?;
        Ok(Some(decode_page_frame_of(
            &frame,
            self.page_size as usize,
            pgno,
        )?))
    }

    /// The VFS fault path, on whatever thread SQLite called `xRead` from:
    /// `pgno`'s page plus its run (see [`READAHEAD_BYTES`]), in one ranged
    /// read of the object that holds them. Empty when the cut has no such
    /// page; otherwise the first entry is `pgno`.
    /// inKibra Cell: how many pages [`PageMap::read_run_sync`] would bring
    /// for `pgno`, without reading: 0 when the cut has no such page.
    pub fn run_pages(&self, pgno: u32, max_bytes: u64) -> u32 {
        let Some(first) = self.pages.get(&pgno) else {
            return 0;
        };
        let max_pages = (max_bytes / u64::from(self.page_size)).max(1) as u32;
        let mut end = first.offset + first.size;
        let mut last = pgno;
        while let Some(next) = self.pages.get(&(last + 1)) {
            if next.info != first.info || next.offset != end || last + 1 - pgno >= max_pages {
                break;
            }
            end += next.size;
            last += 1;
        }
        last - pgno + 1
    }

    pub fn read_run_sync(
        &self,
        reader: &dyn RangeReader,
        pgno: u32,
        max_bytes: u64,
    ) -> Result<Vec<(u32, Vec<u8>)>> {
        let Some(first) = self.pages.get(&pgno) else {
            return Ok(Vec::new());
        };
        // The cap is in decoded page bytes: frames are LZ4-compressed, and a
        // cap on frame bytes let one fault of a compressible file bring the
        // whole database (a 13MB fixture in a single 1MiB "run").
        let max_pages = (max_bytes / u64::from(self.page_size)).max(1) as u32;
        let mut end = first.offset + first.size;
        let mut last = pgno;
        while let Some(next) = self.pages.get(&(last + 1)) {
            let adjacent = next.info == first.info && next.offset == end;
            if !adjacent || last + 1 - pgno >= max_pages {
                break;
            }
            end += next.size;
            last += 1;
        }
        let bytes = reader.read_range(&first.info, first.offset, end - first.offset)?;
        let mut run = Vec::with_capacity((last - pgno + 1) as usize);
        let mut at = 0;
        if (bytes.len() as u64) < end - first.offset {
            return Err(Error::LTXCorrupted);
        }
        for pgno_ in pgno..=last {
            let size = self.pages[&pgno_].size as usize;
            let page = decode_page_frame_of(&bytes[at..at + size], self.page_size as usize, pgno_)?;
            run.push((pgno_, page));
            at += size;
        }
        Ok(run)
    }
}

/// A blocking ranged read of one replica object: the fault path's I/O.
///
/// SQLite's `xRead` is synchronous and runs on whichever thread entered the
/// connection — a blocking thread for the managed Db, but a tokio task's
/// thread for the actor's own queries, since isolates are entered from tasks.
/// Every bridge from that thread into the async client failed in one context
/// (`block_on` on a worker, `block_in_place` on a current-thread runtime, a
/// same-runtime spawn stuck in the worker's LIFO slot). So the fault path does
/// its own I/O on the calling thread with a plain socket and never touches a
/// runtime, which is correct from any thread by construction.
pub trait RangeReader: Send + Sync {
    /// `len` bytes of `info`'s object starting at `offset`.
    fn read_range(&self, info: &FileInfo, offset: u64, len: u64) -> Result<Vec<u8>>;
}

/// A [`RangeReader`] over the file replica layout (`ltx_file_path`).
pub struct FileRangeReader {
    root: String,
}

impl FileRangeReader {
    pub fn new(root: impl Into<String>) -> Self {
        Self { root: root.into() }
    }
}

// The file replica is a development and test backend, not node storage:
// it reads the same directory the file client writes with tokio::fs, outside
// the injected node filesystem the lint guards.
#[allow(clippy::disallowed_methods)]
impl RangeReader for FileRangeReader {
    fn read_range(&self, info: &FileInfo, offset: u64, len: u64) -> Result<Vec<u8>> {
        let path = ltx_file_path(&self.root, info.level as u32, info.min_txid, info.max_txid);
        let mut file = std::fs::File::open(path)?;
        file.seek(std::io::SeekFrom::Start(offset))?;
        let mut out = vec![0; len as usize];
        file.read_exact(&mut out)?;
        Ok(out)
    }
}

/// Children a fault should bring along, read off the faulted page's b-tree
/// structure. Round-trips are the whole cost of a fault (a 4KiB and a 1MiB
/// range cost about the same), and SQLite asks for pages one at a time, so
/// the only way below one round-trip per page is to read the structure: an
/// interior page names every child. Fetching the children concurrently makes
/// a scan cost one round per tree level instead of one per leaf. A misparse
/// can only waste bytes: every served page still comes from the map.
///
/// A leaf's overflow chains are deliberately not here: a chain is stored as
/// a run, so the sequential walk SQLite does gets it in one read after the
/// first overflow fault, while fetching every cell's chain at the leaf fault
/// pulls the neighbours' megabytes for a single-row read.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct Prefetch {
    /// Child pages of an interior page, in cell order.
    pub children: Vec<u32>,
}

/// Children fetched ahead of a fault on a child page, along the tree in
/// page order: a scan then costs one round per window of leaves, and a
/// point read pays for one window at most.
const SCAN_AHEAD: usize = 64;

/// Concurrent range reads while fetching ahead.
const PREFETCH_WORKERS: usize = 64;

/// Parses a decoded b-tree page for what to prefetch; page 1 carries the
/// 100-byte file header. Anything malformed yields an empty plan.
pub fn prefetch_plan(pgno: u32, page: &[u8]) -> Prefetch {
    let mut plan = Prefetch::default();
    let base = if pgno == 1 { 100 } else { 0 };
    let Some(head) = page.get(base..base + 12) else {
        return plan;
    };
    // 0x05 interior table, 0x02 interior index; leaves have no children.
    if head[0] != 0x05 && head[0] != 0x02 {
        return plan;
    }
    let cells = u16::from_be_bytes([head[3], head[4]]) as usize;
    let ptrs = base + 12;
    for i in 0..cells {
        let Some(at) = page.get(ptrs + 2 * i..ptrs + 2 * i + 2) else {
            break;
        };
        let at = u16::from_be_bytes([at[0], at[1]]) as usize;
        let Some(child) = page.get(at..at + 4) else {
            break;
        };
        plan.children
            .push(u32::from_be_bytes([child[0], child[1], child[2], child[3]]));
    }
    plan.children
        .push(u32::from_be_bytes([head[8], head[9], head[10], head[11]]));
    plan
}

/// A synchronous page reader over a [`PageMap`] for the paged SQLite VFS:
/// the pinned cut's map plus a blocking [`RangeReader`] for its objects.
///
/// celld's VFS faults a missing page into a local sparse main-db file, so
/// SQLite then runs entirely normally over that file (WAL, page-1 writes,
/// checkpoint) and the local file is the cache. This source therefore holds no
/// cache and does not rewrite page 1: it just serves the pinned cut's bytes for
/// a page the local file does not have yet.
pub struct PageSource {
    map: PageMap,
    reader: Box<dyn RangeReader>,
    /// B-tree child pages named by an interior page this source has decoded
    /// and not yet delivered, and the last one that faulted: a fault on one
    /// fetches it alone, and a fault that continues along the tree looks
    /// ahead (see [`PageSource::read_run_blocking`]).
    scan: Mutex<Scan>,
    /// Faults served: every `read_run_blocking`, foreground or hydration.
    faults: std::sync::atomic::AtomicU64,
    /// inKibra Cell: where the last run ended, and how many faults in a row
    /// began there: a reader walking the file (a large value's overflow
    /// chain, a fill) gets the runs after its own with it, fetched at once.
    walk: Mutex<(u32, u32)>,
    /// inKibra Cell: where a reader outside this process last asked, for
    /// the background fill to run ahead of (see [`Lead`]).
    lead: Mutex<Lead>,
}

/// inKibra Cell: a reader that is reading the file through (a scan, a
/// digest, a copy) asks for pages in rising order, each ask a little past
/// the last: for a page it lacks, or to learn what has arrived since it
/// last looked (`paged_vfs::Faulter::fault`). Three such asks in a row are
/// a reader the fill should be ahead of; a point read is one ask, or asks
/// that jump about.
#[derive(Default)]
pub struct Lead {
    page: u32,
    at: Option<std::time::Instant>,
    streak: u32,
}

/// How far past its last ask a reader's next may be and still be the same
/// walk (a reader learns of `paged_vfs::WINDOW_PAGES` pages an ask), and
/// for how long after an ask the reader is taken to be going on.
const LEAD_GAP_PAGES: u32 = 4 * 4096;
const LEAD_FRESH: std::time::Duration = std::time::Duration::from_millis(2_000);

impl Lead {
    pub fn note(&mut self, pgno: u32, now: std::time::Instant) {
        let fresh = self.at.is_some_and(|at| now.duration_since(at) < LEAD_FRESH);
        if pgno == self.page && fresh {
            self.at = Some(now);
            return;
        }
        let forward = fresh && pgno > self.page && pgno - self.page <= LEAD_GAP_PAGES;
        self.streak = if forward { self.streak + 1 } else { 0 };
        self.page = pgno;
        self.at = Some(now);
    }

    /// The page the reader last asked for, while it is walking.
    pub fn following(&self, now: std::time::Instant) -> Option<u32> {
        (self.streak >= 2 && self.at.is_some_and(|at| now.duration_since(at) < LEAD_FRESH)).then_some(self.page)
    }
}

thread_local! {
    /// inKibra Cell: this thread's faults bring this many runs after their
    /// own, at once, and are not taken for a reader's (see [`ahead`]).
    static AHEAD: std::cell::Cell<u32> = const { std::cell::Cell::new(0) };
    /// inKibra Cell: this thread's faults are the background fill's, which
    /// the operator paces (`CELLD_LTX_HYDRATE_MBPS`): they bring one run
    /// each, as before.
    static PACED: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Runs `faults` with this thread's faults bringing one run each (see
/// [`WALK_RUNS`]): for the background fill, whose rate is the operator's.
pub fn paced<T>(faults: impl FnOnce() -> T) -> T {
    let before = PACED.with(|paced| paced.replace(true));
    let out = faults();
    PACED.with(|paced| paced.set(before));
    out
}

/// Runs `faults` with this thread's faults bringing `runs` more runs each,
/// fetched together: for the background fill while it runs ahead of a
/// reader (`paged_vfs::Hydrator`).
pub fn ahead<T>(runs: u32, faults: impl FnOnce() -> T) -> T {
    let before = AHEAD.with(|ahead| ahead.replace(runs));
    let out = faults();
    AHEAD.with(|ahead| ahead.set(before));
    out
}

/// inKibra Cell: the most runs one fault fetches when the reader is walking
/// the file: its own and those after it, concurrently. A walk doubles what
/// it brings each fault up to this. Measured on Cloud Storage, one run a
/// fault read 11 to 13 MiB/s (`docs/paging.md`).
const WALK_RUNS: u32 = 8;

#[derive(Default)]
struct Scan {
    children: BTreeSet<u32>,
    last: Option<u32>,
}

impl PageSource {
    pub fn new(map: PageMap, reader: Box<dyn RangeReader>) -> Self {
        Self {
            map,
            reader,
            scan: Mutex::new(Scan::default()),
            faults: std::sync::atomic::AtomicU64::new(0),
            walk: Mutex::new((0, 0)),
            lead: Mutex::new(Lead::default()),
        }
    }

    /// A reader outside this process asked for `pgno`. (The clock only
    /// orders the fill: a hint, never a decision about what is served.)
    #[allow(clippy::disallowed_methods)]
    pub fn note_reader(&self, pgno: u32) {
        self.lead.lock().unwrap().note(pgno, std::time::Instant::now());
    }

    /// Where a reader that is walking the file last asked.
    #[allow(clippy::disallowed_methods)]
    pub fn following(&self) -> Option<u32> {
        self.lead.lock().unwrap().following(std::time::Instant::now())
    }

    /// Faults served so far. A hydrated cell's reads leave it unchanged.
    pub fn faults(&self) -> u64 {
        self.faults.load(std::sync::atomic::Ordering::Relaxed)
    }

    /// The database page size at the pinned cut.
    pub fn page_size(&self) -> u32 {
        self.map.page_size
    }

    /// The database's page count at the pinned cut. The VFS sizes the local file
    /// to `page_size * commit`.
    pub fn commit(&self) -> u32 {
        self.map.commit
    }

    /// Reads `pgno`'s run on the calling thread ([`PageMap::read_run_sync`]),
    /// then what the faulted page's structure says comes next
    /// ([`prefetch_plan`]), concurrently: every page returned is hydrated by
    /// the VFS, so a scan or a big-row read pays one round-trip per level.
    pub fn read_run_blocking(&self, pgno: u32) -> Result<Vec<(u32, Vec<u8>)>> {
        self.faults
            .fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        // A page an interior page named is a b-tree child. Its run is its
        // neighbours in page order — for a leaf of a big-row table, the rows'
        // overflow chains, megabytes a scan never reads (the whale's
        // count(*) faulted 700 MB). Fetch it alone. When the fault continues
        // along the tree (the last child fault was the nearest one below),
        // it is a scan: bring the next children with it, a window at a time.
        // A point read walks one path, so it never looks ahead: its cost
        // stays one request per level.
        let ahead = {
            let mut scan = self.scan.lock().unwrap();
            scan.children.remove(&pgno).then(|| {
                let sequential = scan.last.is_some_and(|last| {
                    last < pgno && scan.children.range(last + 1..pgno).next().is_none()
                });
                scan.last = Some(pgno);
                let next: Vec<u32> = if sequential {
                    scan.children
                        .range(pgno + 1..)
                        .take(SCAN_AHEAD)
                        .copied()
                        .collect()
                } else {
                    Vec::new()
                };
                for p in &next {
                    scan.children.remove(p);
                }
                next
            })
        };
        let page = u64::from(self.map.page_size);
        let mut run = self.map.read_run_sync(
            &*self.reader,
            pgno,
            if ahead.is_some() {
                page
            } else {
                READAHEAD_BYTES
            },
        )?;
        if run.is_empty() {
            return Ok(run);
        }
        // A fault that begins where the last run ended (or within a page or
        // two of it: a chain's next page, past a leaf between two values) is
        // a walk. It brings the following runs too, twice as many each time.
        let filling_ahead = AHEAD.with(std::cell::Cell::get);
        if ahead.is_none() && (filling_ahead > 0 || !PACED.with(std::cell::Cell::get)) {
            let end = run.last().map_or(pgno, |(last, _)| *last);
            let more = if filling_ahead > 0 {
                filling_ahead
            } else {
                let mut walk = self.walk.lock().unwrap();
                let walking = walk.0 != 0 && pgno >= walk.0 && pgno <= walk.0 + 2;
                walk.1 = if walking { (walk.1 + 1).min(WALK_RUNS.ilog2()) } else { 0 };
                (1u32 << walk.1) - 1
            };
            let mut starts = Vec::new();
            let mut next = end + 1;
            for _ in 0..more {
                let length = self.map.run_pages(next, READAHEAD_BYTES);
                if length == 0 {
                    break;
                }
                starts.push(next);
                next += length;
            }
            if !starts.is_empty() {
                let fetched = std::thread::scope(|scope| {
                    let workers: Vec<_> = starts
                        .iter()
                        .map(|start| scope.spawn(move || self.map.read_run_sync(&*self.reader, *start, READAHEAD_BYTES).unwrap_or_default()))
                        .collect();
                    workers.into_iter().filter_map(|worker| worker.join().ok()).collect::<Vec<_>>()
                });
                // In order, and only up to the first that failed: the walk
                // resumes at the page after what arrived.
                for pages in fetched {
                    if pages.is_empty() {
                        break;
                    }
                    run.extend(pages);
                }
            }
            if filling_ahead == 0 {
                self.walk.lock().unwrap().0 = run.last().map_or(end, |(last, _)| *last) + 1;
            }
        }
        if let Some(wanted) = ahead.filter(|w| !w.is_empty()) {
            let fetched = std::thread::scope(|scope| {
                let workers: Vec<_> = wanted
                    .chunks(wanted.len().div_ceil(PREFETCH_WORKERS).max(1))
                    .map(|chunk| {
                        scope.spawn(move || {
                            // Consecutive children (a small-row table's
                            // leaves) come as one run; the rest one by one.
                            let mut pages = Vec::new();
                            let mut i = 0;
                            while i < chunk.len() {
                                let first = chunk[i];
                                let mut len = 1;
                                while i + len < chunk.len() && chunk[i + len] == first + len as u32
                                {
                                    len += 1;
                                }
                                let got = self
                                    .map
                                    .read_run_sync(&*self.reader, first, len as u64 * page)
                                    .unwrap_or_default();
                                i += got.len().max(1);
                                pages.extend(got);
                            }
                            pages
                        })
                    })
                    .collect();
                workers
                    .into_iter()
                    .filter_map(|w| w.join().ok())
                    .flatten()
                    .collect::<Vec<_>>()
            });
            // A child a failed fetch did not deliver goes back on the list;
            // dropped, its own fault would come as a run of its rows.
            let delivered: std::collections::HashSet<u32> =
                fetched.iter().map(|(p, _)| *p).collect();
            let mut scan = self.scan.lock().unwrap();
            scan.children
                .extend(wanted.iter().copied().filter(|p| !delivered.contains(p)));
            drop(scan);
            run.extend(fetched);
        }
        // Every page delivered is off the list; every interior page among
        // them names the children the next faults fetch alone and ahead.
        let mut scan = self.scan.lock().unwrap();
        for (p, page) in &run {
            scan.children.remove(p);
            scan.children.extend(prefetch_plan(*p, page).children);
        }
        Ok(run)
    }

    /// Reads one page on the calling thread. `None` when the cut has no such
    /// page.
    pub fn read_page_blocking(&self, pgno: u32) -> Result<Option<Vec<u8>>> {
        Ok(self
            .read_run_blocking(pgno)?
            .into_iter()
            .next()
            .map(|(_, page)| page))
    }
}

/// Routes a fault to the epoch that holds the object, by the object's first
/// txid, as [`crate::client::epochs::EpochChain`] routes the async reads.
pub struct EpochChainReader {
    spans: Vec<(TXID, Box<dyn RangeReader>)>,
}

impl EpochChainReader {
    /// `spans` ascending by the first txid each reader serves.
    pub fn new(spans: Vec<(TXID, Box<dyn RangeReader>)>) -> Self {
        assert!(!spans.is_empty(), "an epoch chain has a span");
        Self { spans }
    }
}

impl RangeReader for EpochChainReader {
    fn read_range(&self, info: &FileInfo, offset: u64, len: u64) -> Result<Vec<u8>> {
        let (_, reader) = self
            .spans
            .iter()
            .rev()
            .find(|(lo, _)| *lo <= info.min_txid)
            .unwrap_or(&self.spans[0]);
        reader.read_range(info, offset, len)
    }
}

#[cfg(test)]
mod walk_tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    const PAGE: u32 = 4096;
    /// Pages in a run of `READAHEAD_BYTES`.
    const RUN: u32 = (READAHEAD_BYTES / PAGE as u64) as u32;

    struct Object {
        bytes: Vec<u8>,
        reads: AtomicU32,
    }

    impl RangeReader for Arc<Object> {
        fn read_range(&self, _: &FileInfo, offset: u64, len: u64) -> Result<Vec<u8>> {
            self.reads.fetch_add(1, Ordering::SeqCst);
            Ok(self.bytes[offset as usize..(offset + len) as usize].to_vec())
        }
    }
    use std::sync::Arc;

    /// A cut of `runs` megabytes in one object: pages of noise that are no
    /// b-tree's (so nothing is fetched for what they name).
    fn source(runs: u32) -> (PageSource, Arc<Object>) {
        let count = runs * RUN;
        let mut state = 0x9e37_79b9_7f4a_7c15u64;
        let pages: Vec<(u32, Vec<u8>)> = (1..=count)
            .map(|pgno| {
                let mut data = vec![0u8; PAGE as usize];
                for chunk in data.chunks_mut(8).skip(1) {
                    state ^= state << 13;
                    state ^= state >> 7;
                    state ^= state << 17;
                    chunk.copy_from_slice(&state.to_le_bytes());
                }
                (pgno, data)
            })
            .collect();
        let header = Header {
            version: crate::ltx::VERSION,
            flags: crate::ltx::HEADER_FLAG_NO_CHECKSUM,
            page_size: PAGE,
            commit: count,
            min_txid: TXID(2),
            max_txid: TXID(2),
            timestamp: 0,
            pre_apply_checksum: 0,
            wal_offset: 0,
            wal_size: 0,
            wal_salt1: 0,
            wal_salt2: 0,
            node_id: 0,
        };
        let bytes = crate::ltx::encode_file(&header, &pages, 0).unwrap();
        let info = FileInfo {
            level: 0,
            min_txid: TXID(2),
            max_txid: TXID(2),
            pre_apply_checksum: 0,
            post_apply_checksum: 0,
            size: bytes.len() as i64,
            created_at: None,
        };
        let footer = INDEX_LEN_FIELD as usize + TRAILER_SIZE;
        let length_at = bytes.len() - footer;
        let index_len = u64::from_be_bytes(bytes[length_at..length_at + 8].try_into().unwrap()) as usize;
        let locators = decode_page_index(&bytes[length_at - index_len..length_at])
            .unwrap()
            .into_iter()
            .map(|(pgno, offset, size)| (pgno, PageLocator { info: info.clone(), offset, size }))
            .collect();
        let object = Arc::new(Object { bytes, reads: AtomicU32::new(0) });
        let map = PageMap { page_size: PAGE, commit: count, pages: locators, unverified: Vec::new() };
        (PageSource::new(map, Box::new(object.clone())), object)
    }

    /// A reader walking the file gets more with each fault, up to
    /// `WALK_RUNS` runs at once; everything arrives once and in order.
    #[test]
    fn a_walk_brings_the_runs_after_its_own() {
        let (source, object) = source(40);
        let mut next = 1;
        let mut faults = Vec::new();
        while next <= 40 * RUN {
            let run = source.read_run_blocking(next).unwrap();
            assert_eq!(run.first().map(|(pgno, _)| *pgno), Some(next));
            assert!(run.windows(2).all(|pair| pair[1].0 == pair[0].0 + 1), "in order, none twice");
            faults.push(run.len() as u32 / RUN);
            next += run.len() as u32;
        }
        assert_eq!(&faults[..5], &[1, 2, 4, 8, 8], "one run, then twice as many each fault");
        assert!(faults.len() <= 8, "{} faults for 40 runs", faults.len());
        assert_eq!(object.reads.load(Ordering::SeqCst), 40, "each run was read once");
    }

    /// The background fill walks the file too, at the operator's rate: its
    /// faults bring one run each.
    #[test]
    fn the_paced_fill_brings_one_run_a_fault() {
        let (source, object) = source(12);
        let mut next = 1;
        while next <= 12 * RUN {
            let run = paced(|| source.read_run_blocking(next).unwrap());
            assert_eq!(run.len() as u32, RUN);
            next += RUN;
        }
        assert_eq!(object.reads.load(Ordering::SeqCst), 12);
    }

    /// A reader that jumps about gets its own run each time.
    #[test]
    fn reads_here_and_there_bring_one_run_each() {
        let (source, object) = source(40);
        for start in [1, 20 * RUN + 1, 5 * RUN + 1, 33 * RUN + 1, 9 * RUN + 1] {
            let run = source.read_run_blocking(start).unwrap();
            assert_eq!(run.len() as u32, RUN);
        }
        assert_eq!(object.reads.load(Ordering::SeqCst), 5);
        // And a walk that is broken off starts small again.
        let run = source.read_run_blocking(9 * RUN + 1 + RUN).unwrap();
        assert_eq!(run.len() as u32, 2 * RUN, "the fault after a run continues it");
        let run = source.read_run_blocking(1).unwrap();
        assert_eq!(run.len() as u32, RUN);
    }
}

#[cfg(test)]
#[allow(clippy::disallowed_methods)]
mod lead_tests {
    use super::Lead;
    use std::time::{Duration, Instant};

    #[test]
    fn three_rising_asks_are_a_walk_and_a_point_read_is_not() {
        let start = Instant::now();
        let at = |ms: u64| start + Duration::from_millis(ms);
        let mut lead = Lead::default();
        lead.note(10, at(0));
        assert_eq!(lead.following(at(1)), None, "one ask");
        lead.note(2_000, at(100));
        assert_eq!(lead.following(at(101)), None, "two");
        lead.note(6_000, at(200));
        assert_eq!(lead.following(at(201)), Some(6_000), "three, each a little past the last");
        // The same page again keeps it alive without counting.
        lead.note(6_000, at(1_500));
        assert_eq!(lead.following(at(1_600)), Some(6_000));
        // It goes quiet.
        assert_eq!(lead.following(at(4_000)), None, "no ask for two seconds");
        // A read somewhere else, or back at the start, is not the walk.
        lead.note(7_000, at(4_100));
        lead.note(900_000, at(4_200));
        lead.note(5, at(4_300));
        assert_eq!(lead.following(at(4_301)), None, "asks that jump about");
    }
}
