# Executor spike

Does a sandboxed Bun cell executor keep the guarantees design v0.5 asks of
it ("How processes start", "Write state, then use ordinary fetch")? The
answer, with numbers, is in
the executor spike.

This is a spike, not the executor. It runs a real Rust host, real
bubblewrap sandboxes, real `bun:sqlite` with cellguard, real celld-ltx
capture into a local replica, and an application bundle with an npm SDK.

## Pieces

| File | Role |
| --- | --- |
| `src/host.rs` | the host: processes, cells, activation, the output gate, the broker, call routing, fencing |
| `src/ns.rs` | the host's user and mount namespace; each executor's cell view (mount on assignment, detach after open) |
| `src/sandbox.rs` | starts an executor under bubblewrap |
| `src/launch.rs` | runs first inside the sandbox: Landlock, then exec Bun |
| `src/replicator.rs` | spike 1's capture as a separate process, with injected delays, failures and crashes |
| `src/sink.rs` | the outside world: records every request that reaches the network |
| `src/http.rs` | the broker's outbound HTTP (HTTPS too, for a real model provider) |
| `src/proxy.rs` | the `Bun.serve()` adapter's host half |
| `src/verify.rs` | restores at release TXIDs |
| `src/scenarios.rs` | isolation, ordering, shutdown, serve, cycles, costs |
| `shim.ts` | the executor entry: mediated fetch, cell runtime, open-then-revoke activation, the async start hook |
| `input-gate.ts` | when application code runs: one delivery at a time, events interleaved at mediated I/O, nothing else while a storage transaction is open (spike 6) |
| `context.ts` | spike 11: the native `CellContext` (`ctx.sqlite`, `ctx.transaction`, `ctx.alarms`, `ctx.loader`, `env`, `release`) |
| `alarms.ts` | the cell's named, transactional alarms (spike 11; one alarm, spike 7): `_cf_ALARMS` on the cell's connection, with celld's `_cf_ALARM` and `_cf_WAKE` kept at the earliest; fired by celld's core as the `__alarm` invocation through the input gate; the `onDeploy` record (`_cf_DEPLOY`) |
| `loader.ts` | spike 11: `ctx.loader`: runtime-loaded code in a `node:vm` context or a Worker thread, with only the capabilities passed |
| `loader-bench.ts` | spike 11: what each loader mode costs |
| `app-entry.ts` | the app process entry: `Bun.serve()` on the host's private socket, graceful SIGTERM |
| `cell.ts`, `channel.ts`, `protocol.ts` | the native API (re-exported from `../cell`), and the host channel |
| `src/manifest.rs` | spike 11: the release manifest and its enforcement (outbound hosts, callers, services, databases, object stores, limits) |
| `src/service.rs` | spike 11: `service()` between deployments: signing and the node-to-node request |
| `src/dbproxy.rs` | spike 11: the host-pooled database: the local socket, Postgres authentication and pooling, gating each chunk |
| `src/template.rs`, `template.ts`, `template-fork.c` | spike 9: the executor template, one Bun process per host that imports the bundle once and forks an executor per warm slot (`Config::template`) |
| `__tests__/fixtures/` | the application: cells, isolation probes, an HTTP entry |
| `__tests__/serve-client.ts` | drives the adapter from outside |

## As a library

The crate is also a library. The multi-host spike runs two hosts with an
`Authority` (who may release) and a `Router` (where an executor's calls go).
celld's Bun engine (`crates/celld/bun_engine.rs`) runs one with
`external_storage`: celld owns restore, capture and replication, so the host
runs no capture pass and hands every output to celld's gate with its ticket
(the fingerprint, the invocation's starting fingerprint, the activation's
baseline and whether the invocation itself wrote). A successful answer is
handed back ungated, carrying its ticket, for celld to gate on the
request's own ticket.

`Config::cells_per_executor` (spike 9) lets one executor process hold
several cells: the host splits a process (`Proc`) from the executor of
each cell bound to a slot of it, every message about a cell names its
slot, and fencing a cell drops it from the process (its transaction rolled
back, its connection closed) instead of killing the process
(the shared code spike). `--template`
and `--cells-per-executor N` run spike 2's suite that way.

`Config::policy` (spike 10, `src/policy.rs`) is the operating policy for
shared processes. Each knob is read from `INKIBRA_CELL_<KNOB>`:

- **Placement:** cells are grouped by class, and a process is sized by
  cells, memory and CPU (`PROC_MAX_RSS_MIB` 1536, `PROC_MAX_CPU` 0.75); an
  empty process is stopped after `PROC_IDLE_S` 60.
- **CPU:** a cell above `CELL_CPU_SOFT` 0.5 cores is throttled to
  `CELL_CPU_THROTTLE` 0.2 while the process is busy (`PROC_BUSY_CPU` 0.6),
  and fenced after `CELL_CPU_EVICT_S` 15 at its cap.
- **Stalls:** a delivery that holds the thread for `STALL_MS` 3000 gets its
  cell quarantined and its process killed (a watchdog worker in `shim.ts`).
- **Memory:** past `PROC_HEAP_SOFT_MIB` 2048, the host collects garbage,
  ranks cells by a heap snapshot, and drops one; if that frees 32 MiB, the
  cell is quarantined. `PROC_RSS_HARD_MIB` 4096 and `SOLO_RSS_HARD_MIB`
  1024 kill a process.
- **Overload and quarantine:** a cell with `CELL_MAX_IN_FLIGHT` 32 calls in
  flight refuses more (`OVERLOADED`). A quarantined cell runs alone for
  `QUARANTINE_S` 600.

Every decision goes to `<run>/policy.jsonl`.

`Config::bytecode` (`INKIBRA_CELL_BYTECODE=1`, `--bytecode`) builds one
`cell-executor` per bundle with `bun build --compile --bytecode` and runs
it in place of `bun shim.ts`. A new process with the ConstructCell bundle
is ready in about 0.17 s
(the operating spike).

Spike 11 (`set_manifest`, `set_secrets`, `set_services`): with a release
manifest the host enforces each namespace's policy, issues each cell its
identity on the database socket, routes `service()` calls and serves
`/svc/` for other deployments (`crates/celld/bun_engine.rs`). The
Cloudflare surface (Durable Object state and storage, bindings, the
Worker Loader) moved to [`../cloudflare`](../cloudflare/workers.ts) as an
adapter over the native API ([docs/native-api.md](../docs/native-api.md)).

`Config::interleave` admits other invocations of a cell while one awaits a
mediated fetch or a call, as a Durable Object does
(the interleaving spike). The spike 2
harness runs with it off, one handler at a time; celld's Bun engine and the
multi-host spike run with it on.

## Running

Linux only. Needs unprivileged user namespaces, bubblewrap (`bwrap`) and
Landlock; no root and no machine changes.

```sh
bun run spike        # release build, every scenario, writes ../docs/executor-results.json
bun run spike:smoke  # debug build, small sizes
```

The binary takes `--bun PATH` (record the version you use), `--only
isolation,ordering,shutdown,serve,cycles`, `--cells-per-executor N`, `--bytecode`, `--kills N`, `--ops N`, `--dir
DIR` and `--out FILE`. It exits non-zero and keeps its run directory when
a check fails. Isolation assertions that do not hold are reported, not
failed: the write-up decides what they mean.
