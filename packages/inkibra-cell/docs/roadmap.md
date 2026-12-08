# inKibra Cell roadmap

After spike 13, a soak on GCP spot VMs: the runtime held through six failover drills
on GCP spot VMs with no acknowledged message lost. This is what stands
between that and a production pilot, compared against design v0.5. Each item
reuses celld where celld already has the machinery.

## Where the build stands against design v0.5

| Design v0.5                                                                      | Built                                                                                                                                                                                                                                                                                                                                                                                                    |
| -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| celld vendored at v0.6.3, Bun engine behind `CellHost`                           | As designed                                                                                                                                                                                                                                                                                                                                                                                              |
| The cell host starts and supervises every Bun process (app processes, executors) | As designed (`executor/app-entry.ts`, executors)                                                                                                                                                                                                                                                                                                                                                         |
| One process per cell; pooling later                                              | Many cells per process, with a noisy-neighbour policy (throttle, fence, quarantine to solo processes), pulled forward in spikes 9–10                                                                                                                                                                                                                                                                     |
| Sandbox; every output through the gate                                           | User and mount namespaces; mediated fetch and sockets (no TLS sockets yet)                                                                                                                                                                                                                                                                                                                               |
| Wire protocol defined in Rust, TypeScript generated                              | Done (item 1): `executor/src/protocol.rs`, generated schema and types, version handshake                                                                                                                                                                                                                                                                                                                 |
| Native SDK                                                                       | Built, plus the Cloudflare adapter, kept on purpose (spike 11)                                                                                                                                                                                                                                                                                                                                           |
| Checkpoints, backups, environment copies with effects off                        | Spike 12 (`cli/checkpoint.ts`)                                                                                                                                                                                                                                                                                                                                                                           |
| Live flags, settings, namespace policy                                           | Spike 11                                                                                                                                                                                                                                                                                                                                                                                                 |
| Application releases and the rollout controller                                  | Releases, rollback and the environment's ledger are built (`cli/release.ts`, `cli/ledger.ts`): code moves at once, behaviour by flags. The flag rollout controller is item 6                                                                                                                                                                                                                             |
| Runtime releases                                                                 | Published content-addressed; spreads opportunistically or by `ops/roll.sh`; moving cells in bulk fails requests (items 2, 2a)                                                                                                                                                                                                                                                                            |
| Migration registry, schema ranges                                                | Cell storage is built ([`cell-migrations.md`](cell-migrations.md)): versions, migrations, housekeeping, a graph per environment, cells catching up when next used. Recovery points, pacing and retirement are not (item 3)                                                                                                                                                                               |
| Preview fleets                                                                   | Environments on a shared fleet are built ([`environments.md`](environments.md)): one celld runs many environments of many deployments, routed by hostname; previews forked lazily from a checkpoint; secrets sealed per environment; an idle environment has no process; stop, delete, restore, purge. Drilled locally and on the hosted fleet. Quotas, an edge adapter and `secrets copy` are not built |

## Target topology

- **Fleet = runtime unit = one Pulumi stack.** The stack defines the fleet
  and declares its runtime version. The group's rolling update rolls it.
- **Prod account:** a `main` (production) fleet, and a small `staging`
  fleet so runtime rolls reach staging first.
- **Dev account:** one fleet hosting `main`, `dev` and the previews `pr-N`.
- Runtimes are promoted dev fleet → staging fleet → main fleet, one PR each.
- The account is the security boundary: separate buckets, Postgres, tunnels,
  budgets and kill switches. Data crosses from prod to dev only by an
  explicit, sanitised, audited copy.

## Order

1. **Wire protocol in Rust (#1479).** `serde` types are the source;
   `schemars` produces JSON Schema; the TypeScript types and validator are
   generated from that; the `ready` handshake carries a protocol version,
   and celld supports N and N−1. JSON stays the encoding. MessagePack
   (`rmp-serde`, `msgpackr`) is an option for socket data if profiles show
   base64 costs.
2. **Runtime per fleet (#1480).** Pulumi defines each fleet and declares
   its runtime version (a content-addressed artifact, `ops/publish-runtime.sh`).
   The group's updates are opportunistic, so a less urgent runtime reaches
   nodes as they are recreated; `ops/roll.sh` is the optional push, one node
   at a time (add a node, wait for it to serve, settle, then drain an old
   one). Rollback is the same with the previous artifact. A proactive update
   was tried and set aside: a regional group's fixed surge is 0 or at least
   its zone count, so a small fleet is replaced all at once
   (the archived results). Needs N/N−1 protocol support (item 1) and
   item 2a: the second drill showed that any mass cell movement (a cold start
   or a node joining) broke the fleet (the archived results).
   Still to do: gate each step on fleet health (event-loop lag), and a node
   takes cells only once its executors are warm.
   2a. **Large cells move safely (#1488).** Cells may be large; moving them
   must not fail requests. Spike 13's cells were about 52 MB, and a cold
   start or a node joining caused failures, OOM kills (3 GB on 4 GB nodes)
   and autohealing that made it worse. Every cost grew with cell size:
   - **Memory:** a handoff builds the whole image in memory, and nothing
     limits how many run at once. Stream snapshots in chunks, and admit
     handoffs and restores against a byte budget per node.
   - **CPU:** compression and hashing run on the serving cores (1.7 s
     event-loop lag). Bulk transfer work runs at lower priority and never
     takes the last core.
   - **Hashing:** follower batch files and peer request bodies are
     SHA-256'd (encode, sign, verify, decode), in software on CPUs without
     SHA instructions. Use CRC32C (hardware on every x86-64 and ARM server)
     for local batch integrity, and keyed BLAKE3 or peer TLS (hardware AES,
     and it encrypts peer traffic) for authentication. Algorithms are
     negotiated, not per machine: each batch and signed request names its
     algorithm, and nodes advertise what they support, because a fleet mixes
     machine types.
   - **Placement:** rebalancing prices moves in bytes (a rate limit,
     preferring small cells). Cells above a threshold restore lazily
     (celld's paged mode) and serve while the rest fills in.
   - **Health:** `/healthz` reports alive, not idle, so a busy node is not
     autohealed. Load is reported separately.
   - **Deadlines** scale with bytes (extending `snapshot_budget_bytes`).

   First, profile a cold start with frame pointers to rank these by
   measured cost. The gate is a soak with 50 MB, 500 MB and 1 GB cells
   through a cold start, a roll and a node loss, with no failed request.
   #1438 (smaller cells) is an optimisation, not the fix.

3. **Migration registry (#1481).** The app (the DAL, #1468) owns the
   transforms. The runtime owns a per-cell ledger (schema version,
   revisions executed), retained chains checked at deploy, a recovery point
   before migrating, an activation range that makes rollback safe, and
   `cell migrate status/run/retry/reconcile`.
4. **Operator tools (#1482).** `export` and `import` are the base. `copy`
   is export then import into a new cell in another environment (held,
   effects off). `move` also holds the source first and tombstones it after.
   Same key only, until there's an app rekey hook. Across accounts, copy
   only, sanitised. Plus per-cell `inspect`, `evict`, `quarantine`, `hold`,
   `reset`, `cancel`, `restore` and `retire`: thin CLI over celld's
   machinery, audited. Node placement stays with celld (handoff, drain,
   balancing).
5. **Several environments per fleet, previews and forking (#1483).** The
   core requirement for both accounts: a node serves several environments,
   processes never mix them, ingress routes by hostname, and each
   environment has quotas. Then preview lifecycle in place of per-PR Pulumi
   stacks, sanitised seeding, Postgres only when needed, and copy-on-write
   forks later.
6. **Rollout hardening (#1484).** The agreed canary policy, a durable
   controller, executor prewarm at boot, and manifest compatibility checks.

Items 1 and 2 let runtimes and releases move independently, so they come
first; item 2a is what lets item 2 roll a fleet without failing requests.
Item 6 can run alongside any of them.

## Related application work

- #1460: nap retries without limit when its summary is unusable (model spend
  is not bounded).
- #1440: transcript re-scans; DAL aggregates.
- #1438 (merged): index trimming. Spike 13 measured 62 B-trees updated per log
  entry and about 2.8 MB of inter-zone peer-log traffic per message on the
  old layout; re-measure on a bundle built after it.
- #1446: bound the driver's wait for a pool connection.

## Follow-ups, measured but not started

Written down 15 Nov 2026, after paging (`docs/paging.md`) and warm
handoff (`docs/warm-handoff.md`). Neither is urgent: no cell in production
is above the paging threshold. Both start by measuring, because each has a
suspect and no proof.

### History growth: a restore slows as a cell's history gains objects

Seen on GCP: a whole restore of a 300 MiB cell took 5.3 s with 11 objects
in its history and 7.0 s with 20; a paged restore 0.7 s with five to seven
and 1.5 to 1.7 s with eighteen.

**Measured, and the growing part fixed (17 Nov 2026).** `soak/history.ts`
on the soak fleet (three nodes, 52 MiB cells; the archived results):

1. **In ordinary use a history is bounded, for a cell under 80 MiB**
   (below: a larger one is never cut back). A cell written to and put to
   sleep, 24 times over: its chain grows by an epoch a sleep and is cut
   back at the seventh (a new base), so a restore reads at most 14 to 21
   objects, then 2 or 3 again. A cell that is only ever killed is not cut
   back: its chain grew every round, for as long as the run went on.
   Also seen: a cell that slept is woken where it slept, from its own
   file, even when called through another node. None of the 24 wakes
   restored from the bucket.
2. **The part that grew was finding the objects.** A restore listed its
   epochs one after another, newest first, and each epoch's ten levels
   four at a time: about 100 ms an epoch on Cloud Storage. Downloading and
   applying did not grow.

   | Objects in the chain | Finding them, before | After         |
   | -------------------- | -------------------- | ------------- |
   | 3                    | 212 ms               | 63 ms         |
   | 5                    | 283 ms               | 56 ms         |
   | 7                    | 388 ms               | (not reached) |
   | 9                    | 520 ms               | (not reached) |

   (Medians of four restores. The second run's chains were shorter: 2 to
   5 objects.)

3. **The fix:** an epoch is one listing of its whole path, and a chain
   lists eight epochs together (`crates/ltx/src/client/epochs.rs`,
   `ReplicaClient::ltx_levels`). The walk over the listings is the walk
   it was. A window may list epochs below the chain's base; their
   listings are not used.

Left, and smaller now:

- **A cell that never closes in order** (awake for days, or crashing) is
  never cut back. Finding its objects no longer grows with it, but the
  downloads do, a small object an epoch. A new base on a timer is the
  answer; celld can already take an image of an awake cell.
- The rebase numbers (8 epochs, half the cell) and the compaction
  thresholds are as they were: nothing here says to move them.

**The first numbers again, after the fix** (`soak/paging.ts`, the same
cells, their histories longer still; the archived results):

| Restore                         | Before                                | After                          |
| ------------------------------- | ------------------------------------- | ------------------------------ |
| 300 MiB, whole                  | 7.0 s with 20 objects (5.3 s with 11) | 5.2 s with 23                  |
| 300 MiB, paged                  | 1.2 s with 16 to 17                   | 0.53 s with 26                 |
| 52 MiB, whole, 18 to 25 objects | 2.5 to 2.7 s                          | 1.3 to 1.8 s, and one of 3.1 s |
| 52 MiB, paged, 2 to 7 objects   | 0.67 to 0.84 s                        | 0.32 to 0.49 s                 |

Finding the objects took 55 to 205 ms in every restore, at 2 objects and
at 26. What varies now is the download: two 52 MiB restores of 2 objects
took 1.5 and 2.6 s, their downloads 0.8 and 1.9 s.

**The two rules nobody had measured** (`soak/thresholds.ts`, three cells a
run, 17 Nov 2026; the archived results).

_A new base at half the cell_ (`CELLD_LTX_REBASE_PERCENT`). Cells of 52
MiB, grown 6 MiB a round for ten rounds, put to sleep and restored from
the bucket each round, at 25, 50 and 100:

| Percent | New bases a cell       | Uploaded a cell | Restore, median (max) |
| ------- | ---------------------- | --------------- | --------------------- |
| 25      | 1 (round 3, at 70 MiB) | 125 MiB         | 1.54 s (2.17 s)       |
| 50      | 0                      | 61 MiB          | 1.41 s (1.88 s)       |
| 100     | 0                      | 61 MiB          | 1.32 s (1.72 s)       |

A restore reads the cell's bytes whether they are one image or an image
and its changes, so a base sooner bought nothing here and cost a second
upload of the cell. The rule exists for a cell that rewrites itself
(changes larger than the cell), which this did not test.

**Found by it: a cell above 80 MiB is never given a new base.** A close
uploads an image only if it fits the durability deadline
(`SNAPSHOT_BYTES_PER_MS`: 80 MiB at the default). At 50 the rule came due
at round 10 (61 MiB of changes, a 112 MiB cell) and at 25 again at round
7, and the 8-epoch rule at round 7: none made a base, and the chains went
on to 11 epochs and 21 objects. So "a history is cut back at its seventh
epoch" holds for cells under 80 MiB only. A larger cell's chain grows by
an epoch at every wake on another node, for good. Restores stayed flat
through 21 objects here; the open question is hundreds.

**Fixed (17 Nov 2026):** the base is made after the close, from the
bucket ([`warm-handoff.md`](warm-handoff.md), "Epochs continue";
`drills/rebase.ts`). On GCP (`thresholds/p50-base.json`, three cells
grown from 52 to 124 MiB): at the eighth epoch each cell got a base,
made in 5.7 to 8.4 s from 15 objects, and its chain went from 13 objects
in 7 epochs to 3 in 1. One thing it did not buy: the restores after the
base were slower, about 2.0 s against 1.4 to 1.6 s before it (downloads
0.66 to 0.74 s against 0.43 to 0.46 s). One 100 MiB object downloads as
one stream; thirteen smaller ones download together. So a base bounds a
chain's length, which is what it is for, and does not make a restore of
a short chain faster.

_Folding change files_ (`CELLD_LTX_COMPACTION_MIN_TXIDS`). Cells kept
awake through 1,500 one-row writes, at 64, 256 and 1024:

| Fold every | Objects in the epoch after 1,500 writes | Restore after a kill |
| ---------- | --------------------------------------- | -------------------- |
| 64         | 20                                      | 1.15 to 1.21 s       |
| 256        | 5                                       | 1.11 to 1.19 s       |
| 1024       | 2                                       | 1.11 to 1.34 s       |

The number sets how many objects an awake cell leaves, one a fold, and a
lower number leaves more. Restores did not differ. 256 stays.

**A process that dies is not a node that dies** (`drills/process-crash.ts`,
local). A cell's process killed twelve times: the cell answered again in
about 220 ms each time, on the same node, in the same epoch, from its
own file. The epoch gained one change file a kill. An exception in a
handler is not a death at all. What adds an epoch is a wake after a
sleep, a move, or the node's celld restarting.

### The wide read: 22 MiB/s through the pager against 45 to 60 whole

Only for cells above the threshold (256 MiB).

1. **Measure one wide read on GCP, split four ways:** waiting on the
   bucket; decoding and checking pages; writing them into the file; the
   executor asking and waiting.
2. **Suspects, in order:**
   - each fetch waits for the one before: the reader asks, the node
     fetches eight runs, answers, and only then is asked again, where a
     whole restore keeps downloads in flight. The node would fetch ahead
     of a reader that is walking the file;
   - a run is at most 1 MiB and a fetch at most eight runs (`WALK_RUNS`,
     `READAHEAD_BYTES`): constants to raise if the bucket is the limit;
   - the background fill and the reader fetch at once, the fill paced at
     16 MiB/s: it could stand aside while a reader is active;
   - pages are written into the file one at a time.
3. **Stop at about 1.5 times a whole restore.** Parity is the ceiling, and
   at parity paging still wins only when a call does not need the whole
   cell.

Cost of the measuring: two short sessions of the soak fleet, under a
dollar.

**Built and measured (17 Nov 2026): the fill runs ahead of a reader**
([`paging.md`](paging.md), "Limits"), without the four-way timing first.
the archived results against `paged-listed.json`:

| Reading every byte, paged   | Before              | After               |
| --------------------------- | ------------------- | ------------------- |
| 300 MiB                     | 15.3 s (19.6 MiB/s) | 10.8 s (27.7 MiB/s) |
| 52 MiB, median of the cells | 3.2 s (16 MiB/s)    | 1.5 s (35 MiB/s)    |

One 300 MiB read each side, seven and nine of 52 MiB. It helped, by
about 1.4 times on the large cell, and is still short of a whole
download (45 to 60 MiB/s). So the reader waiting between fetches was
part of the gap and not all of it. What is left is unmeasured: the
four-way timing (bucket, decode, write, ask) is still the next step.

### sqlite-vec for Bun cells: built (20 Nov 2026)

A cell type asks for it (`CellOptions.sqliteVec`; a Durable Object through
its class's options), and its cells get `vec0` tables on their
connection. See [`environments.md`](environments.md), "Vector search".
What was built:

1. `libcellvec`, built beside cellguard from the pinned crate's C source
   (`sqlite/build.rs`, without its file functions);
2. the manifest carries the type's choice. The node sends the library's
   path in the cell's `assign` (`vecPath`), and the shim loads it before
   the guard;
3. cellguard allows `vec0` only on a connection that loaded it first;
4. the node's own connections (a fork's or a restore's seed, a recovery
   pin's content digest) register `vec0` (`register_vec0_extension`). The
   deploy's migration check loads it for such a release.

**Does vec0 copy through itself as FTS5 does? Not as the code stood.**
The seed's shadow-table filter knew only FTS5's names, so vec0's shadow
tables were exported as ordinary tables and the import refused them
(`may not be modified`). vec0's `_vector_chunksNN` tables are not even
in its own `xShadowName` list, so had they got through, nothing would
have stopped them overwriting the rebuilt chunks. A vec0 table with a
declared primary key has no `rowid`, and selecting one failed. With the
filter per module and such a table copied by its key, the copy gives
identical KNN answers.

**Drill** (`drills/vectors.ts`, three local nodes): a Durable Object's
vec0 tables through a migration with a recovery point, a checkpoint, an
export, a fork and two restores on another node, with the same answers
each time. Before the node side was changed it failed at the first move:
the recovery point's digest could not read the table (`no such module:
vec0`), so the cell never migrated (the archived results;
after: the archived results).

Left: sqlite-vec is pre-1.0 (pinned at 0.1.9). Moving the pin means a
fork of real cells rehearsed first. Nothing has been rolled to a fleet.

### Projections: not designed

Still as `docs/native-api.md` lists it: deferred, "a change feed from cell
revisions into shared Postgres: new work". Nothing has been decided or
built.

### gRPC: Bun speaks it, the node does not pass it

Written down 6 Dec 2026, against Cloudflare's gRPC for Workers (private
beta: inbound `connect(socket)` through Spectrum, sockets passed to Durable
Objects and Containers, and gRPC translated to gRPC-web at the edge).

Bun's `node:http2` serves and calls gRPC (`@grpc/grpc-js`), but none of it
reaches the network on Cell today:

- **Inbound is HTTP/1.1 at each hop.** The tunnel delivers to celld's
  listener, which is hyper's `http1::Builder` (`crates/celld/main.rs`), and
  celld proxies to the app's `Bun.serve()` on a unix socket
  (`executor/app-entry.ts`). gRPC needs HTTP/2 and trailers.
- **Outbound, the app process has no network.** `fetch` leaves through the
  egress proxy and raw TCP only through `connect()`; `node:net`,
  `node:http2` and `Bun.connect` reach nothing (`docs/native-api.md`).

What should work already, untested: gRPC-web and Connect over `fetch`, both
ways (plain HTTP/1.1 POSTs).

To match Cloudflare:

1. HTTP/2 at the node: celld's listener on hyper's auto builder (HTTP/1 and
   HTTP/2), and the tunnel's origin set to HTTP/2 (cloudflared
   `http2Origin`), so gRPC and its trailers arrive.
2. Translation in celld, as Cloudflare's edge does: gRPC in becomes gRPC-web
   on the app's existing socket; the answer goes back as gRPC frames and
   trailers; an outgoing gRPC-web `fetch` leaves as gRPC. The app does not
   change.
3. Later: `node:net` and `node:http2` sockets through the host's `connect()`
   path (the open work above), so `@grpc/grpc-js` runs as is; and inbound
   raw TCP (`connect(socket)` handlers) with an ingress for it (Spectrum to a
   TCP load balancer, or a bridge Worker that carries the bytes over a
   WebSocket, as the mail bridge does).

First, a Connect / gRPC-web round trip on cell-dev, to confirm what already
works. Wait for Cloudflare's API to leave beta before matching its shape.

## The soak fleet as a standby

The GCP soak fleet (`soak/`) is kept as a ready alternative to Cloudflare.
To keep it ready rather than just running:

- Budget and kill switch: at about $4 a day it trips the $25 alert in about
  a week, and the kill switch scales it to 0 at $50. Either keep it at 0
  nodes (resize to 3 to start; about 4 minutes; cells restore from the
  bucket) or raise the budget.
- The PlanetScale role lapsed on 13 Nov, and the branch `cell-soak-s13`
  has no roles: one is made (that branch only, read and write, 7 days)
  when a constructs soak next needs it. The branch is a copy of production
  data.
- The Pulumi stack needs re-keying: its passphrase was lost, so export the
  state, rotate the HMAC key, re-import with a passphrase in SOPS.
- Revoke the dead deployer key `54977971…`.
