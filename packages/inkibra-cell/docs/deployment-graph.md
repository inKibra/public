# The deployment graph and ledger (design, for review)

The foundation for inKibra/core#1481 (cell migrations) and #1483
(environments and previews). Not built. For review before code.

## The model in brief

A deployment's history is a **graph**, and the runtime moves each cell along
it.

- **Code moves all at once.** An environment has one current release, its
  _head_. There are no code canaries.
- **Behaviour moves by configuration:** flags and settings, staged by
  percentage and reverted without a deploy.
- **Storage moves per cell,** when the cell is next used: settle the old
  version's housekeeping, migrate, serve on the new code.
- **Everything that changed an environment is in its ledger.**

[`cell-migrations.md`](cell-migrations.md) covers how a cell moves.
[`environments.md`](environments.md) covers many environments on one fleet.

## Boundaries

inKibra Cell is a generic runtime. inKibra is its first user.

- **The core has no inKibra hooks:** no inKibra imports (a lint rule
  enforces this today), domains, accounts or data layer.
- **Provider-specific steps sit behind adapters:**
  - the edge (registering a hostname and its certificate);
  - delivering the fleet's secret key to a node;
  - defining machines.
- **A storage library plugs into the storage interface.** inKibra's DAL is
  one implementation.
- **Monitoring is separate.** The core produces the ledger, census, health
  and events that an operations layer reads.

Nothing in this package is inKibra's. inKibra's own Workers run on Cell
from their packages (`recordless.web-cells`, `recordless.web-workers`,
whose `__tests__/cell/` holds the drills); `soak/` and `drills/` are the
runtime's evidence.

## Artifacts

Immutable and content-addressed, under `deployments/<d>/`:

| Artifact             | Holds                                                                        |
| -------------------- | ---------------------------------------------------------------------------- |
| Bundle               | a release's code (cells and app)                                             |
| **Storage artifact** | one storage version's `create`, the migrations into it, and its housekeeping |
| Release record       | the bundle, the manifest, and the storage artifact of each cell type         |
| Config set           | an environment's flags, settings and namespace limits                        |
| Secret set           | an environment's secrets, each sealed                                        |
| Checkpoint           | a copy of an environment's cells, with each cell's storage version           |

Bundles, release records and checkpoints exist today (`cli/store.ts`,
`cli/checkpoint.ts`). Config sets are today's live values. Storage
artifacts and secret sets are new.

**A storage artifact is extracted at deploy** from a self-contained module
(see [`cell-migrations.md`](cell-migrations.md)). It uses only a small,
versioned storage interface. The runtime keeps every interface version that
any graph still references, so an old migration stays runnable long after
the application SDK has moved on. A runtime roll that would drop a
referenced interface version is refused.

## The graph

- **Nodes** are storage versions, per cell type. A node's storage artifact
  is the newest one deployed for that version (several releases can share a
  version).
- **Edges** are migrations: `from` an older version, into the version whose
  artifact carries them.
- The environment's graph is the union of the storage artifacts it retains.

**The runtime picks the shortest path** from a cell's version to the head's.

**A later release amends the graph:**

| Amendment                  | How                                                                                                                    |
| -------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Shorten a long path        | the new artifact carries a direct migration from the old version                                                       |
| Replace a broken migration | the new artifact carries another migration with the same `from`; cells that haven't taken the old one take the new one |
| Repair stuck cells         | the same: a stuck cell is at `from` (a failed migration is undone, see Going back)                                     |

**The invariant:** every version some cell may be at has a path to the head.
`cell deploy` checks it and refuses a release that breaks it, naming the
version, the number of cells and the missing `from`.

## The census

Each cell records its position in its own ledger and publishes it to
`deployments/<d>/envs/<id>/census/`. The census decides what may be
deleted, so it must never miss a version a cell is at:

- **An entry carries the cell's epoch and transaction id,** and is written
  only after that write is durable. It is written conditionally and never
  goes backwards, so a fenced old owner can't overwrite a newer entry.
- **Before a migration, the cell publishes that it is moving.** The census
  may then list a version the cell has left, but never miss the one it is
  at.
- **A cell with no entry counts as being at any version.** Retention and
  retire reconcile the census against celld's ownership records. An
  unknown cell keeps everything until it is woken and publishes.
- **A fork's checkpoint counts** as holding cells at the versions its
  manifest lists, until every one of them has been forked or the fork is
  deleted.
- **Aggregates per node** keep `cell deploy` and `cell status` from reading
  every cell's entry.

## Retention is reachability

| Artifact                  | Kept while                                                                                                                 |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Bundle and release record | the release is the head or a rollback target                                                                               |
| Storage artifact          | a cell may be at its version, or is partway through one of its migrations, or one of its migrations is on some cell's path |
| Config or secret set      | it is current or a rollback target                                                                                         |
| Checkpoint                | an environment forks from it                                                                                               |
| Recovery point            | see Going back                                                                                                             |

**Retiring** removes a reference that cells still need. The rule is always
the same: wake those cells and move them forward. A cell that can't move by
the deadline has no path left, so it is **refused** until a path is
restored. Its data is kept. Retired artifacts are archived for a period
before deletion.

## The environment ledger

`deployments/<d>/envs/<id>/ledger/<n>`: an append-only log. Each entry has
its sequence number, the hash of the previous entry, an operation id, who,
when, why, and one transition:

| Transition                           | Changes                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------- |
| `deploy`                             | the head                                                                          |
| `rollback`                           | the head, to an earlier release; names the entry it reverts                       |
| `config`                             | the config set                                                                    |
| `secrets`                            | the secret set, or a grant to copy a secret in                                    |
| `retire`                             | a version or a migration: begun, then its outcome                                 |
| `fork`                               | the environment's origin: another environment at a ledger entry, and a checkpoint |
| `domain`                             | a hostname added or removed                                                       |
| `stop`, `start`, `delete`, `restore` | the environment's lifecycle                                                       |
| `protect`, `pause`, `effects`        | the environment's settings                                                        |

- **The only commit is creating `ledger/<n>` if it doesn't exist.** Two
  writers can't both create it. A writer whose write was retried
  recognises its own entry by the operation id, so nothing applies twice.
- **`state.json` is a cache** of the fold, with the sequence number it
  reflects. Any reader or writer that finds `ledger/<seq+1>` rolls it
  forward. A crash between the two objects loses nothing.
- **A long operation writes its intent first** (`retire` begun, `delete`
  marked). Anyone can resume it from the ledger; it doesn't depend on the
  process that started it.
- **Today's pieces become entries:** the release pointer, the live-values
  history, and `cell env set`.

`cell log` prints the ledger. `cell diff <n> <m>` compares two states: code,
storage versions, migrations, config, and secret names (never values).

### How nodes follow it

- Each node reads every listed environment's state every 5 s, as it reads
  the release pointer and live values today.
- **A node that meets a cell written under a newer ledger entry than it
  holds rereads the state before deciding anything.**
- `cell deploy` and `cell rollback` wait until every node reports the new
  sequence number, then report done.

### Writing a release fast (`cell dev push`)

A deploy pays for store round trips, not for work. `deploy()` keeps them
off the critical path:

- **It reads while it validates:** the environment's state (and, with a
  fleet, its route: a deploy to a deleted or unknown environment id is
  refused before anything is written) while the manifest compiles.
- **Everything the entry names goes up at once:** the bundle, the app (a
  Worker's bundle and app are the same object, stored once), the storage
  artifact, the assets and the release record. Then the entry.
- **A writer may build on the state it already knows** (`basis`: the
  previous deploy's `after`). The entry goes straight to `ledger/<seq+1>`;
  if another writer took that number, the deploy reads the ledger and
  decides again, as any writer does.
- **The fleet is nudged as soon as the entry exists,** while the
  `state.json` cache catches up. A cache that lags costs a node one more
  read, never a wrong state.

`cell dev push` (`cli/dev.ts`) is that path for one unprotected
environment: it resolves the environment once, builds the entry here
(`--worker-entry`, `--entry`) or takes built files (`--worker`, `--bundle`),
and nudges the environment's own hostname. `--watch` pushes again once the
files the bundle was built from have been quiet for 300 ms, building each
push on the state the last one left. It is a real release: the same record
and entry as `cell deploy`, so history and rollback see it.

Measured on the corp fleet (2026-12-01, a 0.58 MB Worker with a Durable
Object, from a home connection): saving a file to the new version
answering took 1.64–1.87 s (median 1.72 s, the 300 ms quiet spell
included). The same edit through `deploy()` before this, with a separate
nudge, took 2.98–4.21 s (median 3.3 s).

## Rollouts

- **A deploy flips the head.**
- **New behaviour ships behind a flag at 0%.** The rollout controller
  (#1484) stages the flag, watches health per flag cohort, and reverts the
  flag on a breach.
- **Previews rehearse a release,** migrations included, on forked real
  data, before it reaches a shared environment.

**A release that changes storage is paced:**

1. Each node switches and migrates only a few cells at a time, within a
   budget by count and by bytes. The budget starts small and grows as
   migrations succeed.
2. A cell that is awake keeps serving on the old code until its turn. A
   sleeping cell that wakes takes a slot, or its caller gets a retryable
   `UPGRADING` answer.
3. **If failures cross a threshold, migrations pause.** Pausing loses
   nothing: unmigrated cells are untouched.
4. A person then ships a fix or rolls back.

The controller rolls back automatically only a release that doesn't change
storage. It never rolls back across a storage change.

A release that doesn't change storage is paced by the same per-node budget,
so a deploy never switches every resident cell at once.

The code canary in today's release pointer (`Canary { candidate, percent }`,
`canary_place`) is removed. So is the fallback in today's release switch,
which reinstalls a cell on the old release when its new start fails: a cell
never runs old code on migrated storage.

## Going back

There are no `down` migrations. A cell goes back by its **files**.

**A recovery point is a reference, not a copy.**

- A cell migrates at the start of a new epoch. A cell that is awake is
  closed and reopened for it.
- Its durable state below that epoch is exactly its state before the
  migration. The recovery point pins that state against celld's cleanup,
  and records the epoch in the census.
- **Restoring is a lazy fork of the cell from its own pinned state** into a
  new epoch. It runs on the node that owns the cell, under celld's fencing,
  using the seed path that previews use.
- A recovery point is kept until the release that migrated the cell is no
  longer a rollback target, and for at least 7 days.

**A failed migration is always undone.**

- One transaction: SQLite rolls it back.
- Several steps: the cell is restored to its recovery point automatically.
  This loses nothing, because a cell that is behind hasn't served since
  that point.

**Rolling back a release** moves the head back and doesn't touch any cell's
data. After a deploy only the cells used since have migrated.

- **No storage change:** always safe.
- **A storage change:** the cells that migrated are ahead of the head and
  can't reach it. `cell rollback --dry-run` counts them from the census.
  The choices are to fix forward, or `cell rollback --restore`, which
  restores them to their recovery points and discards what they wrote
  since. Pacing keeps that number small.

**A restore has a cost beyond the cell.** Other cells and any shared
database keep what the restored cell told them, and effects already sent
can't be recalled. It is for cells a migration damaged.

**A cell that can't reach the head is refused** with `MIGRATION_REQUIRED`:
one whose migration keeps failing, one ahead of the head, or one whose path
was retired. Its data is kept and the census lists it.

- **Its alarms are parked, not dropped.** celld abandons an alarm after 6
  failed attempts. `UPGRADING` and `MIGRATION_REQUIRED` are excused
  failures that never count toward that, and a refused cell's alarms wait
  until a release or a restore changes its status.

## Secrets

Built, except `secrets copy` ([`environments.md`](environments.md), "Built
so far").

- **A secret set** holds an environment's values, each sealed to the
  fleet's public key, with its deployment, environment id and name bound
  into the seal. A value copied into another environment's set doesn't
  open.
- **Writing needs only the public key:** `cell secrets set NAME --env E`.
  Someone who can write the bucket can't read a value back, and can't move
  one between environments.
- **Nodes hold the private key.** Delivering that key to a node is an
  adapter: a file, instance metadata, or a wrapped key. There is no
  dependence on a provider's secret service.
- **Copying is done by a node.** `cell secrets copy NAME --from dev --env
pr-123` records a grant in the target's ledger; a node opens the value
  and seals it again for the target.
- **Rotation** is a new secret set and a ledger entry. The host swaps the
  set in place: new connections use the new values, database pools are
  rebuilt lazily, and old ones drain. Processes aren't restarted.
- A release refers to secrets by name (`secret('NAME')`, as today). The
  host resolves values; they are never placed in a process's globals.

## To verify before building

1. That celld's epoch cleanup can be made to honour a pin, and that a
   cell's state below an epoch is always restorable from the objects that
   pin keeps (a restore chain can span epochs).
2. That closing and reopening an awake cell to migrate it is cheap enough
   under the per-node budget.

## Open questions

1. How long retired artifacts are archived before deletion.
2. The pause threshold and the starting size of the migration budget.
