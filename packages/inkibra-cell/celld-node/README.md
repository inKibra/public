# celld node spike

Spike 4: celld's own node (`crates/celld`) drives Bun cells. Ownership,
leases, fencing epochs, restore, LTX capture and replication, routing, peer
forwarding, redispatch and the output gate are celld's; the cells run in
spike 2's sandboxed Bun executors. The answer, with numbers, is in
the celld node spike.

## Pieces

| File | Role |
| --- | --- |
| [`../crates/celld/bun_engine.rs`](../crates/celld/bun_engine.rs) | the Bun engine inside celld: starts, serves and stops executors behind `RuntimeManager`, takes a ticket on celld's output gate for every output, routes calls between cells through celld's dispatch |
| [`../executor/`](../executor/README.md) | spike 2's host, as a library, with an external storage owner (`external_storage`) |
| `app/` | the deployment celld needs to know the cell classes; its V8 placeholders never run |
| `__tests__/fixtures/native-*.ts` | spike 11: the two deployments, native API only |
| `__tests__/fixtures/resources.ts` | the Bun application (spike 3's ledger and cycle cells, and spike 10's `tenant` cell that leaks, spins, burns and has a stuck alarm on demand) |
| `src/main.rs` | MinIO, two celld nodes, load, drains, kills, pauses, bucket faults, cycles, verification |
| `src/native.rs` | spike 11: the native API, two deployments (`web`, `billing`) of two nodes each: `onDeploy` and named alarms, the manifest's policy, `service()` under kills and drains, the host-pooled database, `ctx.loader` |
| `src/noisy.rs` | spike 10: noisy neighbours (100 cells in one process, one misbehaving at a time) and eviction round trips |
| `src/proxy.rs` | a TCP proxy between each node and the bucket: delay, failure windows, cut connections |
| `src/wire.rs` | the harness's HTTP client |

## Running

Linux only, as spikes 2 and 3 (bubblewrap, Landlock, unprivileged user
namespaces), plus a MinIO binary (see [the fleet test](../fleet/README.md)
for building one). The node runs under `unshare --user --map-root-user
--mount`: celld's allocator starts threads before `main`, and the executor
host needs its own user and mount namespace.

```sh
MINIO_BIN=/path/to/minio bun run spike   # release builds; writes ../docs/celld-node-results.json
MINIO_BIN=/path/to/minio bun run spike:smoke
```

The binary takes `--bun PATH`, `--minio PATH`, `--esbuild PATH`, `--dir DIR`,
`--out FILE`, `--smoke` and `--only
forwarding,moves,kill,pause,cycles,replication,takeover,noisy,evictions,native`
(`noisy` and `evictions` are spike 10's, `native` spike 11's (with
`SPIKE_DATABASE_URL`, a Postgres the host's pool connects to); they set
their own knobs,
see the operating spike). It uses ports
19800–19841, and from 19850 for spike 10's and 11's fleets. It keeps its run directory when a check fails: each node's
`node.log`, and its Bun engine's `events.jsonl` (restores, executor starts,
fences) and `releases.jsonl` (every release, written before the output
leaves).
