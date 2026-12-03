# Multi-host spike

Do cells keep spike 2's guarantees when there are two hosts? Ownership
handoff, call forwarding, fencing across hosts, output ordering across a
move, and call cycles across hosts. The answer, with numbers, is in
the multi-host spike.

This is a spike, not the node. Each host is spike 2's host
([`executor/src/host.rs`](../executor/src/host.rs): bubblewrap executors,
`bun:sqlite` with cellguard, celld-ltx capture, the output gate, fencing),
run as its own process with its own user and mount namespace, port and
local disk. The two share only a bucket directory and the loopback network.
On top of the host, [`src/node.rs`](src/node.rs) implements celld's
ownership protocol at the wire level (node leases, `own.json` with a
fencing epoch, LTX under an epoch prefix, the ownership re-read before
release) and peer routing with celld-logic's redispatch rule.

## Pieces

| File | Role |
| --- | --- |
| `src/bucket.rs` | the shared store: conditional create and compare-and-swap on an ETag, under `flock`, fsynced renames |
| `src/node.rs` | one host process: lease, acquire/restore/seize, planned handoff and adoption, the release authority, ingress and peer forwarding |
| `src/wire.rs` | JSON over HTTP/1.1 with kept-alive connections; failures say whether the request ever left |
| `src/orchestrator.rs` | starts two nodes, drives load through both ingresses, moves, kills and pauses nodes, faults replication, and verifies |
| `__tests__/fixtures/resources.ts` | the application: an idempotent ledger cell and three cells that call each other |

The executor crate is a library for this harness; its own spike still runs
unchanged (`bun run spike:smoke` in `executor/`).

## Running

Linux only, like spike 2: unprivileged user namespaces, bubblewrap and
Landlock; no root and no machine changes.

```sh
bun run spike        # release build, every scenario, writes ../docs/multihost-results.json
bun run spike:smoke  # debug build, small counts
```

The binary takes `--bun PATH` (record the version you use), `--only
forwarding,handoff,kill,pause,replication,cycles,ablation`, `--dir DIR`,
`--out FILE` and `--smoke`. It uses ports 19610–19611 (and 19630–19631 for
the ablation fleet). It exits non-zero and keeps its run directory when a
check fails; each node's `events.jsonl` (claims, releases of ownership,
fences, lease renewals, failure windows) and `releases.jsonl` (every output
release decision, written before the output leaves) are there.
