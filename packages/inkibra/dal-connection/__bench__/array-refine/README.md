# Array-refine measurements

Before and after "array membership only refines" (#1438), for the shapes of
the production call sites that moved an array predicate from `filter` to
`refine`. `shape.ts` mirrors their index declarations (workflow instances,
Tempo exercises, memberships and trainer articles, mail messages, usage
completions) and gives each query its develop shape (`before`) and its current
shape (`after`).

Local only: Durable Object SQLite in Miniflare/workerd, PostgreSQL in a
throwaway container. No Cloudflare resources.

## Durable Object SQLite

```sh
cd packages/inkibra/dal-connection
BENCH_PERSIST_DIR=/tmp/refine-bench bun __bench__/array-refine/run.ts 1 after > sqlite.json
rm -rf /tmp/refine-bench
```

Rows written by one DAL insert per model, then each query under the driver's
`declared` (the construct cell's setting) and `optimizer` index selection:
rows read (billed), statements, returned rows and `EXPLAIN QUERY PLAN`.

## PostgreSQL

```sh
docker run -d --name refine-bench-pg -e POSTGRES_PASSWORD=bench -e POSTGRES_DB=bench \
  -p 127.0.0.1:55432:5432 postgres:18-alpine \
  -c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track=all
bun __bench__/array-refine/pg.ts 1 after > pg.json
docker rm -f -v refine-bench-pg
```

Each query runs 20 times through the DAL on one connection with named prepared
statements. pg_stat_statements reports per-call execution time and buffers;
the captured statement is planned with `EXPLAIN (ANALYZE, BUFFERS)` under a
custom and a forced generic plan.

## Before

Run the same files against the parent revision: a detached `git worktree` of
the merge base with this checkout's `node_modules` linked in, Typia's cache
warmed for its `dal-connection`, and `run.ts`'s build-pack imports pointed at
the worktree's own build-pack. `before,after` as the shapes argument measures
both query shapes on the old layout.
