# Storage-layout measurements

Local-only measurements of the DAL's physical layout: what each write and read
costs in the units Cloudflare bills (Durable Object SQLite `rowsRead` /
`rowsWritten`), the plans SQLite and PostgreSQL choose, and what schema changes
cost on a populated table. Results feed issue #1420.

Nothing here touches a cloud resource. Durable Object SQLite runs in
Miniflare/workerd in-process; `run.ts` deletes `CLOUDFLARE*`/`CF_*` variables
before starting. PostgreSQL is a throwaway local container.

## Shape

`shape.ts` declares one versioned collection shaped like a construct's runtime
state: transcript rows (`LOG`) dominate; people, channels (`ENDPOINT`), waiting
lanes (`LANE`) and grants share an `audience` partition keyed by a different
field per type; conversations carry an array of member endpoints; filler types
stand in for the many small models. `counts.ts` sets the row mix for a size.
`ShapeVariant` applies one schema change to a populated table.

## Durable Object SQLite

```sh
cd packages/inkibra/dal-connection
BENCH_PERSIST_DIR=/tmp/layout-bench bun __bench__/storage-layout/run.ts baseline 10000
bun __bench__/storage-layout/run.ts writes 10000
bun __bench__/storage-layout/run.ts schema-change 10000 joins-partition   # or array-index, value-index
```

- `baseline`: DAL inserts, replaces and reads as the construct cell runs them
  (declared index selection), with `EXPLAIN QUERY PLAN`, then candidate access
  paths in raw SQL on the same table (pinned per-type union, a per-partition
  `CASE` expression index, literal vs bound type, arrays with and without the
  generated column).
- `writes`: rows written per insert for today's table and for layouts without
  generated columns, without `type_idx`, with a `CASE` partition index, and
  without the whole-table `type_*` indexes; plus the one-time copy that drops
  the generated columns.
- `schema-change`: the DAL's own initialization after a declaration change.

Every statement goes through a metered `storage.sql`, so counts include the
driver's bookkeeping (revision, CAS allocator). Measurements carry rows, not
durations: inside workerd (locally as in production) the clock advances only
across I/O, and Durable Object SQLite calls are synchronous, so a timer around
a query reads 0 (#1477). `run.ts` reports `requestMs`, the wall time of the
whole request measured from outside it. No figure from this harness relied on
the removed per-measurement `ms`. Sizes above roughly 50k rows
exceed Miniflare's in-memory storage; `BENCH_PERSIST_DIR` puts them on local
disk. Delete that directory afterwards.

## PostgreSQL

```sh
docker run -d --name layout-bench-pg -e POSTGRES_PASSWORD=bench -e POSTGRES_DB=bench \
  -p 127.0.0.1:55432:5432 postgres:18-alpine \
  -c shared_preload_libraries=auto_explain -c auto_explain.log_min_duration=0 \
  -c auto_explain.log_analyze=on -c auto_explain.log_buffers=on
bun __bench__/storage-layout/pg.ts 10000 > pg.json
docker logs layout-bench-pg > pg.log        # plans of the DAL's own statements, between BENCH markers
docker rm -f -v layout-bench-pg
```

Each DAL query runs seven times so the log shows whether the prepared
statement moves from custom to generic plans. Candidates are measured with
`EXPLAIN (ANALYZE, BUFFERS)`; per-insert write amplification as median WAL
bytes; `DROP COLUMN` checks whether the table is rewritten.
