# Paging for Bun cells

Built, drilled locally (`drills/paging.ts`) and measured on GCP
(`soak/paging.ts`). The design below is as it was agreed; "Measured" has
what it does and where it does not pay.

## Why

A node that takes a cell it has no copy of downloads the whole cell before
the first call is answered. On GCP a 52 MiB cell took 1.5 to 4 s
(`docs/warm-handoff.md`); the time grows with the cell. Warm handoff
removes that from a planned move, by copying ahead. It cannot help:

- after a crash: there was no time to copy ahead;
- a cell too large to copy inside a drain's deadline.

Paging answers the first call after fetching only the pages it reads, and
fills in the rest behind it.

## What exists

celld already pages, for cells its own SQLite connection opens
(`crates/ltx/src/paged_vfs.rs`, `paged.rs`):

- the database is a sparse local file, sized to the cell;
- a SQLite VFS (the layer SQLite reads files through) fetches a page from
  the bucket on the first read of it, writes it into the file, and
  remembers it is there (the hydration set). It reads ahead along the
  b-tree, so a scan costs a round trip per level, not per page;
- a background task fills the remaining holes at a set rate
  (`CELLD_LTX_HYDRATE_MBPS`, 16 MiB/s);
- the epoch continues its chain, and the close uploads no image;
- a cell pages when its chain is at least `CELLD_LTX_PAGED_MIN_MB`
  (256 MiB), every node in the fleet can read such an epoch, and the
  caller allows it.

Our node never allows it (`runtime.rs`, `allow_paged`): the cell is opened
by Bun, in the executor's process, through SQLite's ordinary file layer,
which knows nothing of the holes. An earlier spike
(the storage handoff spike) read a part-fetched file from Bun and got
"database disk image is malformed".

Two things are already ours and make this smaller than it was:

- every cell's epoch continues its chain now, paged or not;
- the executor's connection never writes the database file itself. It
  turns SQLite's automatic checkpoint off and is never the last
  connection to close (`sqlite/restricted-sqlite.ts`), so it
  writes only the WAL; celld's capture connection, in the node, is the
  one that moves pages into the file, and it already goes through
  celld's paging layer. Bun only needs to _read_ through holes.

## The idea

The node keeps celld's paging exactly as it is: the page map, the bucket
reads, the read-ahead, the hydration set, the background fill. It stays the
one place that knows which pages the file holds and the only writer of
them. The executor gets a small file layer of its own whose only job is to
ask the node before it reads a page it has not seen.

1. **The node restores the cell paged** (celld's path, unchanged) and
   starts the executor at once.
2. **The executor's file layer.** A SQLite VFS, loaded into Bun's SQLite
   before the cell's database is opened, that passes everything through to
   the ordinary one except a read of the cell's database file: for a page
   it does not know to be present, it first asks the node.
3. **The page service.** A Unix socket per paged cell, served by the node:
   "make page P present". The node faults the page in through celld's own
   layer (the same code a read by its own connection runs: fetch the run,
   write it, mark it), and answers with which pages around P are now
   present. The executor's layer remembers, and reads the file.
4. **When the fill completes,** the node says so on the next answer and
   the executor's layer stops asking: the cell is an ordinary cell from
   then on.

A page is fetched from the bucket at most once, by the node, whoever
asked first. The executor never fetches, never writes the file, and holds
no state that matters: if it forgets, it asks again.

## Parts to build

| Part                   | Where                                   | What                                                                                                                                                                                                                                                                                                                                                                                  |
| ---------------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Executor file layer    | C, beside `cellguard` (`sqlite/guard/`) | A VFS shim over the default: registers the cell's path and socket; on a read of that file, asks for pages not known present (a blocking request on the socket); refuses memory-mapped reads, so every read passes through it; refuses any write to the database file (none is expected). Loaded once per process through a throwaway connection, before any cell's database is opened |
| Fault on request       | `crates/ltx/src/paged_vfs.rs`           | `fault(name, pgno)`: what the VFS's own read does before it reads, callable by the node. Returns the pages now present near it                                                                                                                                                                                                                                                        |
| Page service           | `crates/celld` (Bun engine)             | The socket, one per paged cell, in the cell's run directory where the sandbox sees it; answers from a blocking thread; closed with the cell                                                                                                                                                                                                                                           |
| Allowing it            | `runtime.rs`, `bun_engine.rs`           | `allow_paged` true for a Bun cell when its executor has the layer; the assignment tells the executor the socket; a paged cell gets an executor process of its own (below)                                                                                                                                                                                                             |
| The node's own readers | `bun_engine.rs`                         | The node reads a cell's file directly in a few places (the storage ledger before a migration, a pin's content digest, serialising for a restore). For a paged cell each must go through celld's layer by its registration name, or wait for the fill                                                                                                                                  |

## What a paged cell changes elsewhere

- **A fault blocks the executor's process.** bun:sqlite is synchronous: a
  read that waits for the bucket (tens of milliseconds a round trip on
  Cloud Storage) holds the whole process, and every other cell in it.
  Filling cells therefore run in a small fixed pool of processes of their
  own (Decisions, 1).
- **Migrations and the storage runner** open the database in a process of
  their own. Decided for the first version: a cell that is behind the
  head is restored whole, not paged (the migration reads all of it
  anyway).
- **Recovery pins** name earlier epochs and read no file: unchanged,
  except the content digest, which must be taken through celld's layer or
  left out for a paged cell (the restore then checks the version only).
- **Warm handoff:** a part-filled cell has no whole file to checksum, so
  it is handed off cold, which for it means paged at the next node. A
  filled cell is an ordinary cell and is prewarmed as now. Combining them
  for a planned move of a very large cell (copy what there is time for,
  page the rest) is not in this design.
- **The kept local image** (`.evicted`): celld never reuses a paged
  cell's file as one, so a large cell would be fetched again at every
  wake, on the node that just had it (a cell that sleeps stays owned by
  its node). To build: a cell whose fill completed is an ordinary cell,
  and its file is kept like any other's. A cell that sleeps before its
  fill completes starts it again; resuming a part-filled file is left
  until the drills show it matters.
- **Checkpoints, export and fork** copy a cell from the node's file when
  it is awake. For a part-filled cell they read the bucket instead
  (celld's `snapshot_active` already refuses such a file).
- **Errors:** a bucket read that fails surfaces in SQLite as an I/O error
  on that read. A call that ends with it is answered `UNAVAILABLE` (the
  caller tries again, and the page is asked for again); a start that ends
  with it fails at once and is started again. The cell is not reset:
  nothing of its file was written by the read that failed. Application
  code that catches the error itself sees it as any SQLite error.

## Verifying each page before it is served

Decided: a page fetched from the bucket is checked before it is served,
after a crash as much as after an orderly close.

What celld's files give today (`crates/ltx/src/codec.rs`, `paged.rs`):

- Every object ends with a page index: for each page, where its frame is
  in the object. A paged restore reads only that index from each object of
  its plan, and then single frames by range, from any of them: the image,
  compacted files and change files alike.
- A whole object has a checksum, which a whole download verifies and a
  ranged read cannot.
- A frame names its own page, so a wrong offset is caught. Whether its
  bytes are checked depends on how the page was encoded (next).

The format already has what is needed, and celld already uses it for most
of what it writes. LTX has two page encodings, chosen per page by a flag
in the page's header, and every celld reader decodes both:

- an LZ4 _frame_ that carries a checksum of the page's content
  (xxHash32), which the LZ4 library verifies when the frame is read to its
  end. celld writes change files and full images this way
  (`ltx::encode_file`);
- an LZ4 block with no checksum, which upstream is moving to. celld's
  compaction writes this way (`Compactor`), so compacted files are the
  ones whose pages nothing vouches for.

So no reader has to learn anything and nothing about the bucket's layout
changes:

1. **Writing (built).** Compaction writes the checksummed encoding too
   (`Compactor::with_page_checksums`; `CELLD_LTX_PAGE_CHECKSUMS=0` turns
   it off). Every object celld writes then has a checksum on each page.
2. **Reading (built).** A page decoded alone is read to its frame's end,
   so its checksum is verified: before, the ranged decode stopped at the
   page's length, just short of it, and verified nothing.
3. **Compacted files written before this** have no page checksums. A
   paged restore finds that out from the first page header in the part of
   the object it has already read; a cell whose plan has such an object
   is restored whole, not paged (to build, with paging). A chain's next
   image supersedes them.

What it costs, measured on a 52 MiB image of 13 312 pages
(`page_encodings_cost` in `ltx/src/replica.rs`, one core):

| Pages that      | Encoding           | Size     | Encode | Decode |
| --------------- | ------------------ | -------- | ------ | ------ |
| do not compress | frame, checksummed | 54.96 MB | 113 ms | 62 ms  |
| do not compress | block              | 55.00 MB | 77 ms  | 29 ms  |
| compress        | frame, checksummed | 4.79 MB  | 40 ms  | 51 ms  |
| compress        | block              | 4.73 MB  | 28 ms  | 32 ms  |

A third more time to encode and up to twice to decode, in tens of
milliseconds for a 52 MiB cell, off the request path; about 1 % more
bytes where pages compress, none where they do not.

This works against where upstream is going (the block encoding
everywhere, which has no checksum). If celld's own writers move to it,
this needs either to hold them back or a checksum added to the block
encoding, which is a format change.

What is still taken on trust: an object's page index, read by range. A
damaged entry that points at the wrong place is caught (the frame names
its page, and now its content is checked); an entry that is _missing_
would let an older object's version of that page through. The index is
covered only by the object's whole checksum. Closing that needs the
index's own checksum in the object, which is a format change, and is not
proposed here.

## Failure paths

| Event                                                      | Result                                                                                                                     |
| ---------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| The node dies                                              | Its executors die with it. The next owner pages the cell in from the bucket                                                |
| The executor dies mid-read                                 | Nothing of the file is lost or half-written: only the node writes it. The cell restarts on the same file and hydration set |
| A bucket read fails                                        | The read fails; the call is retried; repeated failure resets the cell                                                      |
| The cell is closed part-filled                             | No closing image; durability through its change files (celld's rule for paged cells). The next owner pages from the bucket |
| The executor has no file layer (an older runtime)          | The node restores the cell whole, as today                                                                                 |
| Not every node can read a paged epoch (a roll in progress) | celld's fleet gate keeps paging off until they can                                                                         |

## Limits

- **Reads are slower until the fill completes:** a page not yet local
  costs a bucket round trip the first time. A cell that reads widely on
  its first calls gains little.
- **A reader that walks the file has the fill ahead of it.** A reader
  asks the node for a page it lacks, and again to learn what has arrived
  (`Faulter::fault`). Three asks in a row, each a little past the last,
  are a walk (`paged::Lead`): the background fill leaves its place, fills
  from the reader on, 24 runs a fetch and unpaced, and goes back when the
  reader has been quiet for two seconds. A point read is one ask and
  changes nothing. (Before: the reader fetched eight runs, waited to be
  asked again, and read 22 MiB/s on Cloud Storage.) Not handled: the fill
  runs for one cell at a time on a node, so a second paged cell's reader
  gets no help until the first cell is full.
- **Filling cells delay one another** within their pool's processes.
- **Small cells do not page.** Below the threshold a whole restore is
  one download and is faster. The threshold (256 MiB today) should come
  from measurement; with warm handoff covering planned moves it may stay
  high.
- **An object's page index is taken on trust,** as above.

## Tests

- Unit: the executor's layer against a fake page service (a page asked
  once, a page already present, the fill completing, the service gone, a
  write refused, a memory-mapped read refused); `fault` against celld's
  own hydration set (a page faulted by request is not fetched again by a
  read, and the other way round).
- A local drill (`drills/`), with the threshold lowered so a 50 MiB cell
  pages: the owner is killed; the next owner answers a point read with
  only a few pages local; writes and a checkpoint land while the fill
  runs; the cell is put to sleep part-filled and woken elsewhere; a node
  is killed mid-fill; a full scan during the fill equals the source.
  Every acknowledged write there throughout.
- GCP: time from a kill to the first answer, paged against whole, for
  52 MiB and for a cell of a few hundred MiB; steady latency while the
  fill runs.

## Measured

### Locally (`drills/paging.ts`, the archived results)

Three nodes over one MinIO, the threshold lowered so a 50 MiB cell pages,
the background fill slowed to 2 MiB/s, the cell written to throughout:

- its owner killed, the node that takes it answers a read of one row with
  2 % of the file on disk; the restore takes 58 to 71 ms, against 289 to
  336 ms whole (`PAGING=0`, `paging-off.json`);
- that node killed mid-fill, the next pages the cell in again;
- a read of every byte during the fill has the digest taken where the cell
  was written (57 pages asked for, 52 fetched, each with its run);
- filled by that read, or left to fill in the background, the cell wakes
  from its kept file as an ordinary cell, fetching nothing; put to sleep
  part-filled, it wakes paged again;
- every acknowledged write is there.

### On GCP (`soak/paging.ts`, the archived results)

Three e2-medium spot nodes over Cloud Storage; six 52 MiB cells and one of
300 MiB, data that does not compress; the threshold lowered to 1 MiB so
all of them page. Each node's celld in turn killed (SIGKILL) and started
again by systemd, so its cells were restored from the bucket by their next
call. Timed from the operator's machine, through an IAP tunnel (about
0.1 s a call when nothing is restored). One run of each, on the same
fleet; every cell held what it held, by digest, after every kill.

|                                        | Paged          | Restored whole |
| -------------------------------------- | -------------- | -------------- |
| 52 MiB: first call, a read of one row  | 1.06 to 2.06 s | 1.73 to 2.88 s |
| 52 MiB: then a read of every byte      | 1.3 to 3.1 s   | 0.10 to 0.19 s |
| 300 MiB: first call, a read of one row | 1.71 to 1.76 s | 7.24 s         |
| 300 MiB: then a read of every byte     | 12.6 to 14.8 s | 0.25 s         |

What this says:

- **The first answer hardly grows with the cell:** 1 to 2 s at 52 MiB and
  1.7 s at 300 MiB, where a whole restore took 2 to 3 s and 7 s.
- **Reading widely through the pager is slower than a whole restore:**
  about 22 MiB/s against 45 to 60. A caller that reads all of a 300 MiB
  cell waits about 15 s paged and 7.5 s whole; of a 52 MiB cell, 3 to 5 s
  and 2 to 3 s.
- **So 52 MiB should not page,** and the threshold stays at 256 MiB: paging
  pays when the first calls read less than about half the cell, and by
  seconds only when the cell is large.
- **Both restores slow as a cell's history gains objects** (the cells here
  had 5 to 22, from the runs before): a paged restore took 0.7 s with five
  to seven and 1.5 to 1.7 s with eighteen; a whole restore of the 300 MiB
  cell 5.3 s with eleven and 7.0 s with twenty. A history is cut back at
  an orderly close that is due an image, which a cell that is only ever
  killed never reaches.

What the runs found, in order (`results/paging-1`, `paging-2` are the
earlier ones):

1. **The 300 MiB cell was not paged.** An object's page index is read
   from its last 256 KiB; a 300 MiB image's index is larger, no page was
   in hand to show how the object's pages are stored, and the cell was
   restored whole as unverifiable. One page's header is now read for such
   an object.
2. **A wide read ran at 11 to 13 MiB/s** (52 MiB in 3.9 to 5.1 s, 300 MiB
   in 23.4 s): one run of at most 1 MiB a fault, one after another. A
   reader walking the file now gets up to eight runs a fault
   (`WALK_RUNS`)...
3. **...which changed nothing on Cloud Storage** (300 MiB in 22.1 s). Every
   store but S3 is read through one helper thread, which took one read at
   a time, so the reads a fault asks for together still went out in
   series. They are now tasks on that thread's runtime
   (`StoreRangeReader`); local MinIO is read as S3 and never showed it.
   This also serves celld's own read-ahead along a b-tree.

Next, if large cells' wide reads matter: the 45 to 60 MiB/s of a whole
restore is the target, and what is left of the gap is not measured (the
fill's pace, eight runs a fault, or the node's writes).

## Order of work

0. Page checksums (built): compaction writes them; a page read alone is
   verified; the cost, measured.
1. `fault` in celld's layer, with its unit tests (built:
   `paged_vfs::Faulter`).
2. The executor's file layer and its unit tests, against a fake service
   (built: `sqlite/guard/cellpager.c`, `sqlite/__tests__/pager.test.ts`).
3. The page service; the pool of filling processes; `allow_paged`;
   keeping a filled cell's file (built: `celld/page_service.rs`, the
   `filling:<class>` processes in `executor/src/host.rs`,
   `BunEngine::pages`, `close_removed`).
4. The node's own readers; the first-version rules above (built: a cell
   behind the head is fetched whole first; a part-filled cell's copy for
   a checkpoint or an export is the bucket's).
5. The local drill, kills included (built: `drills/paging.ts`).
6. GCP measurement, then the threshold (done: it stays at 256 MiB).

## Decisions

1. **Decided:** filling cells run in a small fixed pool of processes
   (two a node, to be set from the drill), apart from every other cell. A
   fault stalls only other filling cells; the memory is fixed however many
   cells fill. A filled cell's file is kept when it sleeps, so it wakes on
   its node as an ordinary cell, in a shared process, without fetching
   again.
2. **Cells that are behind the head are restored whole** in the first
   version: decided, yes.
3. **Verification:** decided: each page is checked before it is served,
   by the page checksum the format already has (above). To confirm: a cell
   whose plan holds a large object written before this is restored whole.
4. **The threshold:** decided: 256 MiB until the drills give a better
   number; lowered only in drills.
