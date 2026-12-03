# Cell migrations and housekeeping

inKibra/core#1481. Built on [`deployment-graph.md`](deployment-graph.md).
The section "What is built" at the end says which parts exist and where
they differ from this design.

## Scope

How a cell brings **its own data** up to what the current code expects,
however long it has been idle. Shared databases are out of scope.

## The model

1. **A storage version has** a `create`, the migrations into it, and its
   housekeeping. Together they are its storage artifact.
2. **A migration** is the work that must finish before the cell serves.
3. **Housekeeping** is everything else, in small batches, while the cell
   serves.
4. **To move a cell forward:** settle the old version's housekeeping, run
   the migration, serve on the new code.
5. **Storage artifacts are kept** until no cell needs them.

## What a developer writes

Storage lives in its own module. It imports only the storage interface, so
it can be extracted and run without the application.

```ts
// agents.storage.ts
import { housekeeping, migration, storage } from '@inkibra-cell/cell/storage';

const fillModel = housekeeping('fill-model', {
  step(db, { budget, cursor }) {
    const rows = db
      .query(
        `SELECT id, metadata FROM messages
              WHERE model IS NULL AND id > ? ORDER BY id LIMIT ?`,
      )
      .all(cursor ?? '', budget.rows);
    for (const { id, metadata } of rows) {
      db.query(`UPDATE messages SET model = ? WHERE id = ?`).run(
        JSON.parse(metadata).model ?? 'unknown',
        id,
      );
    }
    return { cursor: rows.at(-1)?.id, settled: rows.length < budget.rows };
  },
});

const pruneOldRuns = housekeeping('prune-old-runs', {
  every: '6h',
  step(db, { budget, now }) {
    const { changes } = db
      .query(
        `DELETE FROM runs WHERE id IN (
                SELECT id FROM runs WHERE settled_at < ? LIMIT ?)`,
      )
      .run(now - 7 * 86_400_000, budget.rows);
    return { settled: changes < budget.rows };
  },
});

export const agentsStorage = storage({
  version: 'agents-v6',
  create: (db) => db.exec(SCHEMA_V6),
  migrations: [
    migration({
      from: 'agents-v5',
      up: (db) => db.exec(`ALTER TABLE messages ADD COLUMN model TEXT`),
    }),
  ],
  housekeeping: [fillModel, pruneOldRuns],
});
```

```ts
// agents.ts
export const agents = cell((ctx) => ({/* methods */}), {
  id: 'agents',
  storage: agentsStorage,
});
```

The next release drops the column `fillModel` reads:

```ts
export const agentsStorage = storage({
  version: 'agents-v7',
  create: (db) => db.exec(SCHEMA_V7),
  migrations: [
    migration({
      from: 'agents-v6',
      up: (db) => db.exec(`ALTER TABLE messages DROP COLUMN metadata`),
    }),
  ],
  housekeeping: [pruneOldRuns],
});
```

A cell at v6 that wakes under v7 first settles `fillModel` from v6's
artifact, then drops the column. The order takes care of itself.

### Storage versions

- **The developer supplies the id.** It covers whatever matters to them,
  including the shape of JSON stored in columns. A helper,
  `storageVersion(...)`, hashes what it is given.
- **The runtime keeps a fingerprint** of the version's tables, columns and
  indexes. It ignores column order and the runtime's own tables. It is
  bound to the id at deploy, from `create` run on an empty database. The
  same id with another fingerprint is refused at deploy and at wake. A
  reused id for a different JSON shape can't be detected.

### Migrations

- `migration({ from, up })`. The target is always this artifact's version.
- `up(db)` runs in one transaction that the runtime opens. Schema and data
  changes may both go in it.
- **A large migration is a list of steps.** Each step is its own
  transaction. A step that returns `{ done: false, cursor }` is called
  again. The runtime keeps the step number and cursor in the cell's ledger,
  committed with each transaction.
  ```ts
  migration({ from: 'agents-v5', up: [addModel, fillModelInBatches] });
  ```
- An artifact may carry migrations from several older versions. A direct
  one shortens a long path.
- A table rebuild that needs foreign keys off asks for it
  (`foreignKeys: 'off'`), because SQLite ignores that setting inside a
  transaction.
- There is no `down`. A cell goes back by its recovery point.

### Housekeeping

- `housekeeping(name, { every?, step })`. A step does a small batch and
  returns `{ settled, cursor? }`. **Settled** means nothing to do right now.
- The runtime runs each step in a transaction with its cursor, within a
  budget (rows, bytes, time).
- Conversions and retention are the same thing here. A fill settles when no
  rows are left. Retention settles when nothing is old enough.
- A step must be safe to repeat. Its cursor is reset when the task's code
  changes.
- Only the cell's current version's housekeeping runs.

### What neither may do

Migrations and housekeeping are **local only**: no calls to other cells, no
`fetch`, no sockets, no alarms. The storage interface doesn't offer them.

## Where it runs

- **At the head, housekeeping runs inside the cell's executor,** between
  calls, in small batches: after a migration, then on each task's `every`
  interval while the cell is resident.
- **Everything else runs in the storage runner:** one process per cell that
  is catching up, separate from the shared executor processes. It runs
  `create`, settles an old version's housekeeping, and runs migrations.
  - A long transaction there can't stall other cells.
  - It needs no old application code, and no host for an old release.
  - The cell isn't open anywhere else while the runner has it.

## The cell's ledger

A table in the cell's own SQLite, `__cell_ledger`, which application code
can't read or write:

- the cell's storage version, and a row written with `create` or the seed,
  which is what "already stored" means;
- the migration in progress: its artifact hash, step and cursor;
- each housekeeping task's cursor and last-settled time;
- attempts and failures.

A ledger row commits in the same transaction as the work it records.
**"Attempt started" is written in its own transaction before each step,** so
an attempt that is killed still counts.

## Waking a cell

1. **Never stored:** run the head's `create`. Serve.
2. **At the head's version:** serve.
3. **Behind:** take a migration slot from the node's budget, then follow
   the shortest path. For each edge:
   1. settle the current version's housekeeping, from its artifact;
   2. take the recovery point, at the first edge;
   3. run the migration.

   Then serve on the head.

The cell doesn't serve while it is behind. A caller waits up to the wake
limit, then gets a retryable `UPGRADING` answer. The work continues, so a
retry may succeed.

**A cell that is awake when a release lands** keeps serving on the old code
until its turn. Then it is closed, the runner settles and migrates it, and
it reopens on the new code. Settling always ends, because a closed cell
receives no writes.

**Alarms** that fall due while a cell is catching up are held and delivered
after it serves. They are never counted as failed.

**Workflows** resume on the current code. Their state is cell storage, so
it migrates like everything else. Steps are named and their results stored,
and a run records the workflow version it started with, for code that has
to branch on it.

## Limits

| Limit                                                         | Default (proposed)              | On reaching it                                  |
| ------------------------------------------------------------- | ------------------------------- | ----------------------------------------------- |
| One migration step's transaction                              | 30 s, overridable per migration | rolled back; a failed attempt                   |
| Wake limit: how long a caller waits for a cell that is behind | 10 s                            | the caller gets `UPGRADING`; the work continues |
| No progress: the cursor doesn't move                          | 3 steps                         | a failed attempt                                |
| The same failure                                              | 3 attempts                      | the cell is refused                             |
| A retire sweep                                                | given at the command            | cells left behind are refused                   |

Time alone never fails a cell whose cursor is advancing.

A migration that rewrites a large table in one transaction (SQLite's
`DROP COLUMN` does) also sends one large write through replication. Large
changes should be written as steps.

## Failure

- **A failed migration is undone:** one transaction by SQLite, several
  steps by restoring the recovery point. The cell is back at `from`.
- **It is retried** at the next wake, with backoff kept in its ledger.
- **After the same failure 3 times, the cell is refused**
  (`MIGRATION_REQUIRED`). Its data is kept, the census lists it, and its
  alarms are parked.
- **A repair** is a later artifact carrying another migration with the same
  `from`.
- **Failures across many cells pause the rollout**
  (`deployment-graph.md`).
- **Housekeeping that fails at the head** doesn't stop the cell serving,
  but it will stop the cell's next migration. The census reports it, and
  `cell deploy` warns when cells have failing housekeeping.

## Checks at deploy

`cell deploy` runs these before it writes anything:

1. **Every version a cell may be at has a path to the new head:** the
   census, the cells with no census entry, and the checkpoints that forks
   depend on.
2. **The storage module is self-contained:** it imports only the storage
   interface.
3. **Each migration produces the declared schema.** On an empty database:
   build `from` with that version's `create`, run `up`, and compare the
   fingerprint with the new `create`'s.
4. **Each housekeeping task prepares against its version's schema.** SQLite
   rejects a statement that names a missing column, even with no rows.
5. **Each migration is classified** as additive or destructive, from the
   schema difference, for `cell rollback --dry-run`.
6. **The version's fingerprint** matches what the environment has bound to
   that id.

`cell migrations test` runs checks 2 to 4 locally.

## Commands

```
cell migrations status --env E                 cells per version; moving, refused
cell migrations pause|resume --env E
cell migrations run --env E [--type T] --nodes A,B,C      wake every cell so it reaches the head now
cell migrations retire VERSION --type T [--force] --nodes A,B,C
cell rollback --restore --nodes A,B,C          the head goes back; the cells the release migrated go back to their copies
cell restore SCOPE ... [--checkpoint ID | --version V] --nodes A,B,C
cell recovery list | prune [--older-than-days N]
cell env set --recovery-points on|off
```

(As built; "What is built" below says how each works. A run or a retire is
not recorded when it begins: run it again to resume it.)

## With environments

Each environment has its own graph, census and retirement. A preview forked
from another environment starts with that environment's graph as of the
fork. Its cells start at the checkpoint's versions and move through the
graph when first used, so the preview rehearses its PR's migrations on real
data.

## Idle cells

A cell nobody calls is left alone. Housekeeping runs while a cell is in
use. An idle cell is woken only when something it still needs is being
retired.

## Storage libraries

Nothing here is specific to a storage library. inKibra's DAL (#1487's
resumable, budget-bounded upgrades and index replacement) fits as one
implementation: its layout changes are migrations, and its model upgrades
and retention are housekeeping tasks.

## Tests

- A crash, and a kill, at every point of a stepped migration: the attempt
  is counted, the cell is back at `from`, nothing is lost.
- A cell several versions behind settles and migrates edge by edge in the
  runner, without serving, then serves.
- A cell asleep with unsettled housekeeping wakes under a release that
  drops what the housekeeping reads: it settles first.
- A direct migration is preferred to a longer path.
- A failing migration: retried, refused, repaired by a later artifact.
- An alarm due during a long catch-up is delivered afterwards; a refused
  cell's alarm survives until the repair.
- A long migration doesn't delay other cells on the node.
- The census: a node killed between a migration's commit and its
  durability; a fenced owner publishing late; a cell with no entry.
- A retire sweep moves the cells it can and refuses one that fails; its
  data is kept, and restoring the path brings it back.
- On the fleet: a storage-changing release across many cells, paced, with a
  forced failure that pauses it.

## Open questions

1. The limits' defaults above.
2. Whether a caller's wait counts against the cell's own request deadline.

## What is built

Built and exercised on a local three-node fleet (`drills/migrations.ts`,
the archived results):

| Part                                                                                                                                 | Where                                                                                    |
| ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------- |
| `storage()`, `migration()` (one step or several), `housekeeping()`, `UNVERSIONED`                                                    | `cell/storage.ts`                                                                        |
| The cell's ledger, `create`, the shortest path, settle then migrate, resuming at a step and cursor, attempts, the schema fingerprint | `executor/storage-runner.ts`                                                             |
| The storage artifact, its checks on empty databases, `cell deploy --storage`, `cell migrations test`                                 | `cli/storage.ts`, `cli/release.ts`                                                       |
| The environment's storage graph, in its state; rollback moves it with the code                                                       | `cli/ledger.ts`, `cli/release.ts`                                                        |
| A new cell created at the head; the head's housekeeping between calls                                                                | `executor/shim.ts`                                                                       |
| A cell behind the head caught up before it starts, in a process of its own                                                           | `crates/celld/bun_engine.rs` (`prepare_storage`, `caught_up`), `crates/celld/runtime.rs` |
| A cell awake when a release lands: closed, caught up, reopened                                                                       | `bun_engine.rs` (`switch_release`)                                                       |
| Refusing a cell without a restore; the census; `cell migrations status`                                                              | `bun_engine.rs`, `cli/release.ts`                                                        |
| Recovery points, `cell restore`, `cell rollback --restore`, `cell recovery list\|prune`                                              | `bun_engine.rs` (`recovery_point`, `to_head`), `cli/migrations.ts`                       |
| `cell migrations pause\|resume`, a node's own pause after failures                                                                   | `bun_engine.rs` (`migrations_paused`, `note_catch_up`), `cli/migrations.ts`              |
| `cell migrations run`, `cell migrations retire`                                                                                      | `cli/migrations.ts`, `/cell-wake/` on a node's internal listener                         |

The drill's results: a cell awake at a deploy, a cell asleep two versions
behind under a release that drops what the middle version's housekeeping
reads, a cell put to sleep with its housekeeping unfinished, a migration
that fails on real data and is then repaired, and a node killed during a
migration in steps. Every acknowledged entry was in its cell at the end.

### Recovery points and restore

Drilled by `drills/recovery.ts` (the archived results).

Before a node migrates a cell, it takes a recovery point: a **pin**. A pin
copies nothing. It is a record
(`envs/<env>/recovery/<scope>/<version>.json`) that names a point in the
history the bucket already holds, "this cell as it was before epoch N",
with a digest of what the cell held then; and a mark on the cell
(`cells/<cell>/ltx/pinned.json`) that keeps celld's cleanup from deleting
the epochs before N. If the record cannot be written, the migration does
not start.

Where the point is:

- **A cell that wakes behind the head** was just restored from the bucket
  into a new epoch. "Before this epoch" is the cell as the node found it,
  before the old version's housekeeping is settled and before any step of
  the migration.
- **A cell that is awake when the release lands** has no such boundary, so
  one is made. The switch closes it where it is, without a full image
  (what it wrote is made durable through its change files), and wakes it
  again on the same node, which opens its next epoch from its local file.
  It is then a cell that woke behind, and the pin is the same kind. Calls
  that arrive in between are told to retry.
- **One pin for one move.** A cell that comes back partway through the
  same move (its node died; an attempt failed and was undone) keeps the
  pin it has.

A restore to a pin rebuilds the cell from its epochs below N (celld's
ordinary restore, bounded), checks it is at the pinned version and that
its content digest is the pinned one, and replaces the cell's tables with
it as any restore does. It costs something only when it is used.

An awake cell reopened for its pin uploads no image either way: its
close proves durability through its change files, and its next epoch
continues the chain (`docs/warm-handoff.md`, "Epochs continue").

In `drills/recovery.ts` all 20 recovery points were pins (6 of them cells
that were awake, reopened in a new epoch with no image uploaded), and the
3 restores to a version came from pins. In `drills/migrations.ts` all 11
were pins.

Recovery points taken before this were whole copies
(`<version>.sqlite` beside the record); a restore still reads those.

Not done:

- The mark on a cell is not removed when its last recovery point is
  pruned. It keeps old epochs, which costs space and only matters once
  celld's cleanup is turned on (`CELLD_LTX_RETENTION_SECS`; it is off in
  every fleet here).
- Not run in the fleet durability posture (the GCP soak's), where a
  cell's last writes can be in a node's shared bundles and not yet in the
  cell's own files. A pin taken then would fail its restore's digest
  check until they are folded, and not restore something else.
- A node killed in the middle of a migration, with the pin then used by
  the next owner, is not drilled.
- A paged cell is not handled apart.

Turn recovery points off:

- for one migration: `migration({ from, up, recoveryPoint: false })`. A
  cell gets a point unless every migration on its way to the head opts out;
- for an environment: `cell env set --recovery-points off`.

`cell restore SCOPE ...` brings cells back to a copy: each cell's newest
recovery point (or the one at `--version`), or its copy in a checkpoint
(`--checkpoint ID`, a checkpoint of the same environment). What a cell
holds gives way to the copy, so **what it wrote since the copy is lost**.
How far back a cell can go is therefore how often it is checkpointed;
there is no restore to an arbitrary moment.

The command leaves a request beside the cell's recovery points and writes
a ledger entry (which lifts the cells' refusals), then asks the cell's
owner (`/cell-restore/<scope>` on a node's internal listener):

- a cell that is not at the head is restored as it starts;
- a cell running at the head is closed, restored and reopened in place,
  on the same node and ownership epoch. Calls wait and then see the
  restored cell.

Either way the copy's tables replace the cell's in one transaction through
the cell's own connection (so it is replicated like any write), and a copy
behind the head is then migrated to it like any cell. A cell type that
declares no storage is restored the same way, from a checkpoint. Restoring
a 60 KiB cell took about 45 ms in the drills.

`cell rollback --restore` moves the head back and restores the cells the
rolled-back release migrated: those with a point taken under that release,
from the version that is the head again. A cell that slept through the
release has no such point and is left alone. Without `--restore`, a cell
that migrated is ahead of the head and refused, as before. A cell created
under the rolled-back release has no point: it stays refused.

Points are kept until `cell recovery prune` removes those older than 7
days (`--older-than-days`). Nothing prunes them by itself.

### Pause

`cell migrations pause` stops nodes starting migrations for the
environment; `resume` starts them again. While paused, a cell behind the
head is refused (`MIGRATION_REQUIRED: PAUSED`) as it is; that does not
count against the cell. A cell awake on the old release stays on it.

A node also pauses by itself: when 5 of its last 10 catch-ups for an
environment failed (`INKIBRA_CELL_MIGRATION_PAUSE_FAILURES`,
`INKIBRA_CELL_MIGRATION_PAUSE_WINDOW`), it starts no more until the
environment's state changes (a release, a rollback, `resume`). It says so
in its events (`migrations-paused`) and its health report. In the drill,
with the limit at 2, a migration that failed on four cells' data was tried
four times across the fleet, not twelve, and the three healthy cells that
landed on a paused node waited untried. The pause is each node's own: the
count is not shared.

### Run and retire

`cell migrations run --nodes A,B,C` wakes every cell of the types that
declare storage, four at a time (`--concurrency`), through a node's
`/cell-wake/<scope>`; each reaches the head as it would when next used,
and is put back to sleep if its owner will. It stops when it meets a
pause. It lists the fleet's whole cell store to find the cells. After a
run the census lists every cell, at the head only.

`cell migrations retire VERSION --type T` runs, and when no cell of the
type is left behind, removes the version from the graph: nothing leads
from it any more. `--force` retires it with cells left behind: they are
refused, data kept, until a release gives them a way forward.

**Differences from the design above:**

- **A stepped migration that failed partway resumes at its step;**
  `cell restore` is what undoes it.
- **A failed catch-up's writes are not kept.** The node drops a cell whose
  start fails, and the next restore starts from the bucket again. So a
  cell's failed attempts are counted per node, in memory: three, then the
  node refuses the cell until the environment's state changes.
- **A caller of a refused cell gets `MIGRATION_REQUIRED` with the reason.**
  A cell that is migrating right now answers `UNAVAILABLE` ("being
  migrated; retry"), not `UPGRADING`.
- **The census is incomplete until a run.** A cell is listed when a node
  restores it: at the head once it is there, at both versions while it is
  on its way. A cell that has not woken since the census began is not in
  it; `cell migrations run` wakes them all. `cell deploy` checks paths
  against every version the environment still has, not against the census.
- **Pacing is by use, and by the pause.** Cells migrate as they are used
  (a release moves a node's awake cells four at a time); nothing meters
  migrations per second.
- **Limits:** a catch-up has `INKIBRA_CELL_CATCH_UP_S` (900 s) in all. One
  step's budget is rows only (`INKIBRA_CELL_STORAGE_STEP_ROWS`, 500). A step
  that holds its process for 30 s is killed by the stall watchdog.
- **A cell seeded from a checkpoint** (a fork, or `cell import`) is seeded
  before its code runs and brought to the head like any cell behind it
  ([`environments.md`](environments.md), "Lazy fork"). A copy with tables
  but no storage ledger, under a head that declares storage, is not
  handled: the head's `create` would run on it.
