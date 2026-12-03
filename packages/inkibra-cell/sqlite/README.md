# @inkibra-cell/sqlite

A Bun cell's SQLite, below the executor:

- **cellguard** (`guard/cellguard.c`): the authorizer on every cell's
  connection (celld's policy), `cell_txn_state()` for the output gate, and
  the virtual-table allowlist (FTS5, and `vec0` on a connection that loaded
  sqlite-vec).
- **cellpager** (`guard/cellpager.c`): the file layer a paged cell reads
  through.
- **libcellvec**: sqlite-vec (the pinned crate's C source), built without
  file access, for a cell type that opts in (`CellOptions.sqliteVec`).
- **`restricted-sqlite.ts`**: how the executor opens a cell's connection
  (WAL owned by the host, cellguard and sqlite-vec loaded).
- **The Rust library** (`src/capture.rs`, `verify.rs`, `stats.rs`): WAL
  capture through celld-ltx with host-chosen checkpoints, restore
  verification and latency summaries; the executor's replicator is built on
  it.

`build.rs` compiles the three libraries against rusqlite's bundled SQLite
headers into `target/<profile>/`.

The capture check (`src/main.rs`, `capture-check`) drives a real Bun writer
(`writer.ts`) through workloads, SIGKILLs, the output gate and paged restore,
and verifies every restore; CI runs it at small sizes (`test:native`). Its
first, full run is the storage handoff spike
(the storage handoff spike).

## Pieces

| File                   | Role                                                                                                                                         |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/capture.rs`       | the host: `celld_ltx::Db` with every automatic checkpoint disabled, a `Replica` over a local file replica, host-chosen checkpoints           |
| `writer.ts`            | the Bun process: one text command per stdin line, one JSON reply per line on stdout                                                          |
| `restricted-sqlite.ts` | the executor-style connection: WAL owned by the host, `wal_autocheckpoint=0`, cellguard loaded, and the output gate's unfinished-write check |
| `guard/cellguard.c`    | cellguard, a SQLite extension: celld's authorizer policy and `cell_txn_state()`, which bun:sqlite does not expose                            |
| `build.rs`             | compiles cellguard against rusqlite's bundled SQLite headers into `target/<profile>/libcellguard.{so,dylib}`                                 |
| `src/writer.rs`        | spawns, drives and SIGKILLs the Bun process                                                                                                  |
| `src/verify.rs`        | restore equality: schema and every row hashed canonically, `integrity_check`, L0 chain continuity                                            |
| `src/ctx.rs`           | one scenario's database, replica and verified-step log, including point-in-time restores                                                     |
| `src/scenarios.rs`     | workloads, faults, contention, and the policy bypassed                                                                                       |
| `src/gate.rs`          | the output gate's storage half: tickets by capture before release, and executor deaths around commit, request and release                    |
| `src/paged.rs`         | paged restore through celld's fault-in VFS versus a plain Bun connection, and a paged takeover handed to Bun after hydration                 |
| `src/measure.rs`       | commit latency, capture cost and lag, WAL growth, and an in-process control                                                                  |

## Running

```sh
bun run capture-check        # release build, every scenario, writes results/capture-check.json
bun run capture-check:smoke  # debug build, correctness + faults + paged at small sizes (CI)
bun run test:native          # build (incl. cellguard), policy and gate tests, then the smoke run
```

The binary takes `--only correctness,faults,gate,paged,contention,unguarded,measure`,
`--commits N`, `--kills N` (random SIGKILLs in F4), `--dir DIR` and `--bun PATH`. It exits non-zero and keeps its
run directory when any check fails.
