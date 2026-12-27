# inKibra Cell

A Bun-native distributed application runtime built from celld. This scope
holds the vendored celld code and, as it is built, the Cell packages
described in the design (inKibra Cell design proposal v0.5).

## Boundary

The boundary is one-way. **Nothing under `packages/inkibra-cell` may depend on
`@inkibra/*`**, inKibra's foundation packages included. inKibra packages may
depend on `@inkibra-cell/*`. Cell keeps its own small conventions for errors,
logging and configuration. Repository-wide rules still apply.
`bun run lint:inkibra-cell-boundary` enforces the boundary for imports
(static, type-only, re-exports, `require`, dynamic `import`) and for any
`@inkibra/*` key in a manifest or config. It runs as part of `bun run lint`.

The existing `@inkibra/cell`, `@inkibra/cell-runtime` and
`recordless.web-cells` packages are separate and unaffected.

## Layout

| Path                  | Contents                                                                                                                                                                                                                |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `crates/celld`        | the trusted node, imported from celld                                                                                                                                                                                   |
| `crates/logic`        | `celld-logic`: the pure, I/O-free decision core (upstream's deterministic simulator that drives it is not published)                                                                                                    |
| `crates/ltx`          | `celld-ltx`: WAL capture, LTX, replication, restore, paged restore                                                                                                                                                      |
| `crates/package.json` | `@inkibra-cell/celld`: the Bun package that drives the crates through cargo                                                                                                                                             |
| `spec/`               | reserved for celld's TLA+ specifications (not published upstream; see the note there)                                                                                                                                   |
| `sqlite/`             | `@inkibra-cell/sqlite`: a Bun cell's SQLite: cellguard, cellpager, sqlite-vec, the executor's connection, and WAL capture ([sqlite/README.md](sqlite/README.md))                                                        |
| `cell/`               | `@inkibra-cell/cell`: the native API applications import (spike 11, [docs/native-api.md](docs/native-api.md))                                                                                                           |
| `cloudflare/`         | `@inkibra-cell/cloudflare`: Workers and Durable Object APIs as an adapter over the native API                                                                                                                           |
| `artifacts/`          | `@inkibra-cell/artifacts`: Cloudflare Artifacts on Cell: repository cells, git in their containers, packs in object storage ([docs/artifacts.md](docs/artifacts.md))                                                    |
| `cli/`                | `@inkibra-cell/cli`: `bunx cell`: releases, the rollout controller, live values, checkpoints and copies                                                                                                                 |
| `drills/`             | `@inkibra-cell/drills`: the runtime's local drills (a fleet of real nodes on one machine, MinIO and Postgres), and the fleet harness inKibra's drills use (`./fleet`); they write under `/tmp/inkibra-cell/` by default |
| `ops/`                | the corp fleet's operations: build and publish a runtime artifact, roll the nodes, GCP credentials from SOPS ([deployments/01-inkibra-cell](../../deployments/01-inkibra-cell/README.md))                               |
| `images/`             | `@inkibra-cell/images`: the node's image helper (libvips, libheif) behind the Images binding                                                                                                                            |
| `loader/`             | what Workers load at runtime runs in: the script helper (`cell-loaderd`, on djs), and `loader/bun`, a sandboxed Bun process for each loaded Worker |
| `embed/`              | `@inkibra-cell/embed`: the embeddings helper (`cell-embedd`), static embedding models compiled in, behind `env.AI`'s `@inkibra/encoders/…` ids ([docs/embeddings.md](docs/embeddings.md)) |
| `executor/`           | `@inkibra-cell/executor-spike`: the executor spike harness (sandbox, output gate, fencing, `Bun.serve()` adapter, call cycles); also a library the multi-host spike runs                                                |
| `celld-node/`         | `@inkibra-cell/celld-node-spike`: celld's own node driving Bun cells (`crates/celld/bun_engine.rs`), with spike 3's fault suite against two nodes on MinIO                                                              |
| `multihost/`          | `@inkibra-cell/multihost-spike`: two of those hosts as separate processes on one bucket (ownership handoff, forwarding, fencing across hosts, ordering across moves, cycles across hosts)                               |
| `docs/`               | design notes and spike write-ups; their measured results are archived in the workspace drive (`inkibra-cell-results-2026-11-20.tar.gz`)                                                                                 |

inKibra's own Workers run on Cell from their packages: each Worker's
Cell deployment is `entrypoints/X.cell.ts` beside its `X.worker.ts`
(`recordless.web-cells`, `recordless.web-workers`), reading its wrangler
file (`cloudflare/wrangler.ts`), and the drills that run them are in
`recordless.web-workers/__tests__/cell/` ([docs/web-compatibility.md](docs/web-compatibility.md)).

The scope has its own Cargo workspace and `Cargo.lock`; the repository's
root Cargo workspace excludes it. Bun stays the package manager: package
scripts call cargo, and nothing is published to crates.io or npm.
[UPSTREAM.md](UPSTREAM.md) records the vendored baseline, the local changes
and what upstream does not publish.

## Commands

From `packages/inkibra-cell/crates`:

```sh
bun run build        # celld-logic and celld-ltx
bun run test         # their tests (quick; oracle halves may skip)
bun run test:oracle  # their tests against pinned Litestream and sqlite3; no skips (CI)
bun run lint:rust    # clippy -D warnings, upstream's gate, plus the spike harness
bun run check:celld  # type-check the full node crate (downloads rusty_v8)
```

From `packages/inkibra-cell/sqlite`:

```sh
bun run test:native    # build (incl. cellguard), policy and gate tests, the capture check's smoke run
bun run capture-check  # the full capture check; writes results/capture-check.json
```

CI's `rust` check runs `lint:rust`, `test:oracle`, and the sqlite package's `test:native`.

## Spikes

Cell was built through a series of spikes (storage handoff, executor,
multi-host, celld node, construct workload, interleaving, construct port
and composition, shared code, operating, native API, a local pilot and a
GCP soak). Their reports are kept internally; what they settled is
described in `docs/`.
