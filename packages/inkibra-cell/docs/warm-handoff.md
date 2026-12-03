# Warm handoff

Part of inKibra/core#1488. Built for drains and runtime rolls, drilled locally (`drills/handoff.ts`)
and measured on GCP (`soak/handoff.ts`).

## Why

When a node gives a cell up (a drain, a runtime roll, rebalancing), requests to
that cell wait through the whole move:

1. the outgoing owner quiesces the cell (in-flight calls end; a running alarm
   gets up to `CELLD_ALARM_HANDOFF_GRACE_MS`, 10 s);
2. it builds the closed database's full image, LZ4-compresses it and uploads
   it (`evict`, `prepare_handoff_snapshot`);
3. it releases ownership;
4. the new owner takes the next epoch, downloads the image, rebuilds the
   SQLite file and starts the cell's executor (`activate_with`);
5. the new owner serves.

In runtime-roll drill 3 (the archived results), with 52 MB cells,
nothing failed, but requests to moving cells waited: p99 up to 11 s for about
two minutes per drained node. Steps 2 and 4 move the full image twice, and
both are on the waiting path.

### Measured locally (`drills/handoff.ts`, the archived results)

Three nodes over one MinIO on the same machine, so the times are floors and
the sizes are what matters. Four 50 MiB cells of data that does not
compress, each written to every 100 ms; one node stopped with SIGTERM. For
each cell that moved:

|                                                    | Bytes        | Time                                       |
| -------------------------------------------------- | ------------ | ------------------------------------------ |
| The old owner's closing image (step 2)             | 52.9 MB up   | 0.45 s                                     |
| The new owner's restore (step 4)                   | 52.9 MB down | 0.25 to 0.29 s                             |
| The new owner's first transaction of its epoch     | 53.0 MB up   | within the first write                     |
| Compaction of that into the next level, afterwards | 52.9 MB up   | not waited for                             |
| Longest a write waited                             |              | 0.92 to 0.99 s (0.17 s when nothing moves) |

Two things this design did not have:

- **Every epoch opened with the whole cell.** celld's first sync in an
  epoch is a full image (`verify`, "first sync"), also on a wake with no
  move: the same cells woken on their own node from their own file uploaded
  52.9 MB each, and the first write took 0.72 to 0.75 s against 0.27 s.
  Fixed below ("Epochs continue").
- **celld's change files carry no database checksum.** They are written
  with `HEADER_FLAG_NO_CHECKSUM` and a zero pre-apply checksum
  (`ltx/src/db.rs`), so "The proof at the switch" below cannot be built as
  written. Decided instead: the destination checks that the tail's
  transaction numbers follow its copy in the same epoch and that each file
  passes its own integrity check, and then both nodes hash the final
  database and compare.

## Epochs continue (built)

celld opened an epoch without the whole cell only for paged cells: a
zero-page marker at the transaction after the chain's last, then changes
only (`seed_continuation`), with restores reading across epochs
(`EpochChain`). Paging itself is off for every cell here, because a Bun
executor's own connection cannot read through celld's fault-in VFS
(`runtime.rs`, `allow_paged`). The marker does not need it, so every cell
restored whole now opens its epoch the same way (`CELLD_LTX_CONTINUE=0`
turns it off; like paging, it waits until every live node reads such
epochs):

- **A move:** the new owner restores the chain and continues it.
- **A wake on the same node:** the kept file's position is beside it
  (`db.cut`), and the epoch continues from there.
- **A close** uploads a full image only when the chain is due a new base:
  it spans 8 epochs (`CELLD_LTX_REBASE_EPOCHS`), or its changes since the
  base reach half the cell (`CELLD_LTX_REBASE_PERCENT`). Otherwise the
  close proves durability through the change files, as it already did for
  a paged cell. A restore therefore reads one image and at most that much
  more. An image in any epoch is the chain's new base, and celld's cleanup
  deletes what is below it (unless a recovery pin holds it).

The same drill, same machine:

| A 50 MiB cell                            | Before         | Now            |
| ---------------------------------------- | -------------- | -------------- |
| Woken where it slept: uploaded           | 52.9 MB        | 2 KB           |
| Woken where it slept: first write        | 0.72 to 0.75 s | 0.29 to 0.31 s |
| Moved by a drain: uploaded, in all       | 159 MB         | 70 KB          |
| Moved by a drain: downloaded             | 52.9 MB        | 52.9 MB        |
| Moved by a drain: longest a write waited | 0.92 to 0.99 s | 0.50 to 0.56 s |

Put to sleep 12 times while written to, a cell uploaded one image (at its
eighth epoch), where each sleep and each wake uploaded one before.

The drill then kills a node that holds cells (SIGKILL) and has a node with
an empty disk take every cell from the bucket, all while the cells are
written to: every acknowledged write was there (1 352 of them), in both
durability postures (`CELLD_DURABILITY=bucket` and `fleet`).

What it costs:

- A restore depends on earlier epochs' files until the next base, where
  before it depended on them only until the new owner's first write. A
  fenced owner that compacts across the cut after losing the cell breaks
  the link, and the restore then fails rather than serving less (the
  exposure paged cells already have; upstream models it for them only).
- The image a chain is due is still uploaded at a close, which on a drain
  is on the waiting path. Warm handoff moves it.
- **A cell above the snapshot budget (80 MiB) gets its base after the
  close.** A close uploads an image only if it fits the durability
  deadline, so such a cell was never given a new base: measured on GCP, a
  112 MiB cell's chain reached 11 epochs with both rules due
  (`docs/roadmap.md`). The close now goes through the change files as
  before, and the node makes the base a few seconds later from what the
  bucket holds (`LtxRepl::rebase_from_bucket`): it downloads the chain,
  builds the image, and publishes it as the closed epoch's snapshot, for
  transactions 1 through the chain's last. Nothing local is read, so the
  cell may be awake again meanwhile; later epochs continue from that last
  transaction or after it, and a restore's chain stops at the new base. A
  paged cell is cut back the same way. `drills/rebase.ts`: a 96 MiB cell
  gets a base after its first close (it had none) and again at eight
  epochs, no close uploads the cell, and a restore after the cell had
  moved on reads the base and what followed.
  Limits: the image is built in memory (about twice the cell at its peak),
  so a chain above `CELLD_LTX_REBASE_MAX_MB` (512) is skipped; a node that
  dies before making it leaves it to the cell's next close.
- Not run on a real bucket yet.

## How it works (built)

`crates/celld/warm.rs`, with the copy and its proof in `ltx_repl.rs`
(`prewarm`, `adopt_warm`) and `ltx/src/replica.rs` (`apply_tail`,
`database_checksum`). `CELLD_WARM_HANDOFF=0` turns it off.

1. **Prewarm.** A node told to stop (SIGTERM, `/shutdown`) first asks, for
   each cell it holds, a peer that could adopt it to build a copy
   (`/peer/prewarm`, signed like every peer request): the largest cells
   first, one after another across the eligible peers. A peer restores
   the cell from the bucket into a directory of its own (`.warm-<cell>`),
   two at a time, the image built off the request path's threads, and
   notes the epoch and transaction the copy reached. The node goes on
   accepting and serving calls meanwhile, for at most `CELLD_PREWARM_MS`
   (10 s; never more than half its shutdown time). A cell whose copy was
   not built in time is handed off cold.
2. **Close.** The drain goes on as before: calls end, the cell's last
   writes are made durable in the bucket through its change files. A cell
   with a copy uploads no closing image, even when its chain is due one
   (a later idle close uploads it). The closed database file's checksum
   is taken: one pass, the XOR of its pages' CRC64s (LTX's own database
   checksum).
3. **Handoff.** The release is offered first to the peer that holds the
   copy, and carries the closed database's epoch, last transaction and
   checksum.
4. **Switch.** When the peer starts the cell, it takes the copy only if
   the proof holds; otherwise it removes the copy and restores from the
   bucket, as before.

## The proof at the switch

The one unacceptable outcome is serving a copy that is missing an
acknowledged write. celld's change files carry no database checksum, so
the proof is not the one first designed. The copy is served only if:

- it is of the epoch the outgoing owner closed the cell in, and that is
  the bucket's newest epoch of the cell;
- the bucket's change files after the copy's position start at the next
  transaction, follow one another without a gap, each passes its own
  integrity check, and they end at the transaction the owner closed at;
- after applying them, the whole copy's checksum is the closed
  database's.

The last one is the proof; the others say why it would fail. The checksum
was SHA-256 of the file at first; on GCP that pass cost 1.5 s a cell on a
shared core. The page checksum costs 20 to 50 ms there, is read from the
whole file each time (so a damaged copy is still caught), and is the one
paging will need for each page it fetches.

## Failure paths

| Event                                                              | Result                                                                                                              | Drilled            |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- | ------------------ |
| The peer does not build a copy (refuses, dies, too slow)           | Cold handoff                                                                                                        | too slow: on GCP   |
| The copy is damaged                                                | The checksum differs; the copy is removed; cold restore; nothing lost                                               | `MODE=damage`      |
| The outgoing node dies after its peers built copies                | Crash recovery as before. A copy has no final state to be proven against, and is removed                            | `MODE=kill`        |
| The cell goes to a node other than the one with the copy           | Cold restore there; the unused copy is removed after 5 minutes                                                      | seen, not asserted |
| The close left frames in the WAL                                   | No checksum is sent; cold                                                                                           | no                 |
| The bucket's per-cell files end short of where the cell was closed | Cold. In the fleet durability posture a cell's last writes can be in the nodes' bundles: about 2 cells in 15 on GCP | on GCP             |
| A change file spans the copy's position (compaction)               | The tail does not follow; cold                                                                                      | no                 |

## Measured locally

Same drill and machine as above: 50 MiB cells, local MinIO; calls enter
through every node, the stopping one included.

| A cell moved by a drain       | At the start   | Epochs continue | Warm handoff                               |
| ----------------------------- | -------------- | --------------- | ------------------------------------------ |
| Uploaded, in all              | 159 MB         | 70 KB           | 72 KB                                      |
| Downloaded while callers wait | 52.9 MB        | 52.9 MB         | 1 KB                                       |
| The new owner's restore       | 0.23 to 0.29 s | 0.28 to 0.31 s  | 0.06 s, 0.01 s of it the proof             |
| Longest a write waited        | 0.92 to 0.99 s | 0.50 to 0.56 s  | 0.25 to 0.31 s (0.17 s when nothing moves) |

## Measured on GCP (`soak/handoff.ts`, the archived results)

Three e2-medium spot nodes (2 shared vCPUs, 4 GB) over Cloud Storage, in
the fleet durability posture; nine 52 MiB cells, each written to four
times a second through every node. Each node's celld in turn was stopped
with SIGTERM (it drains) and started again, with all three nodes on the
same switches. Every acknowledged write was there after every run.

| Longest a write waited, in each of a run's three drains    |                |
| ---------------------------------------------------------- | -------------- |
| Both off (3 runs; one drain moved no cell and is left out) | 12.3 to 16.5 s |
| Epochs continue (4 runs)                                   | 2.1 to 7.4 s   |
| Warm handoff too (2 runs, the build as it is now)          | 1.8 to 2.7 s   |

With warm handoff as it is now, in those two runs:

- every copy asked for was built (30 of 30), in 3.1 to 6.1 s a node,
  while the node served;
- 26 of the 30 cells were taken from their copies: 0.5 to 0.7 s at the
  median from the first call to serving, 20 to 50 ms of it applying the
  tail and checking the proof (a cold restore of the same cells: 1.5 to
  4.0 s). The other 4 fell back, for the per-cell files ending short
  (above), and were restored cold;
- the outgoing node's part of a handoff (stop, checksum, release,
  adoption) took 0.4 to 0.6 s a cell.

What it took to get there, each found by a GCP run that warm handoff did
not win:

1. **The proof was a SHA-256 of the whole file,** 1.5 s a cell on these
   cores. Now the page checksum.
2. **A node did not accept connections while its peers built their
   copies.** celld accepts connections in its main loop, and the first
   version waited for the copies after leaving it: every call that
   entered through the stopping node hung for the whole phase, and with
   it every cell in the fleet. The local drill sent no call through the
   stopping node and could not see it; it does now.
3. **Copies were built one at a time on one peer,** about 2 s each, so 5 s
   reached two or three cells. Now across the peers, two at a time on
   each, the largest first, for up to 10 s.

The harness's first version also blocked its own writers while it
restarted a node (a synchronous `ssh`); those numbers were discarded.

## Limits

- **Drains and rolls only.** A rebalancing move of one cell does not
  prewarm.
- **A stop takes longer:** up to 10 s more before the drain begins, inside
  the node's shutdown time (25 s here, against a spot VM's 30 s notice).
- **Copies are sized against nothing but the move budget.** A node with
  more large cells than its peers can copy in the time hands the rest off
  cold.
- **A cell whose last writes are only in the nodes' bundles** goes cold
  (fleet posture).
- **About a second is left that this does not touch:** a call that enters
  through the stopping node as it exits waits to be retried elsewhere,
  whether its cell moved or not (0.7 to 1.5 s on GCP in every variant).
- **Paged cells** are not prewarmed (no cell is paged today).
