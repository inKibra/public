/**
 * PostgreSQL side of the array-refine measurements. Local only: point
 * BENCH_PG_URL at a throwaway container started with pg_stat_statements
 * (see README.md here).
 *
 *   bun __bench__/array-refine/pg.ts [scale] [shapes] > pg.json
 *
 * Each query runs through the DAL `RUNS` times on one connection with named
 * prepared statements, so later runs may use PostgreSQL's cached generic plan.
 * pg_stat_statements gives the per-call execution time and buffers of exactly
 * those statements; the captured SQL is then planned with EXPLAIN (ANALYZE,
 * BUFFERS) under a custom and a forced generic plan.
 */
import { SQL } from 'bun';
import { drizzle } from 'drizzle-orm/bun-sql';
import { Logger } from '@inkibra/logger';
import { DrizzleDriver } from '../../drivers/drizzle-driver';
import {
  QUERIES,
  refineBench,
  returned,
  seedRows,
  TABLE,
  type SeedRow,
  type UntypedHandle,
} from './shape';

const url =
  process.env.BENCH_PG_URL ?? 'postgres://postgres:bench@127.0.0.1:55432/bench';
const [scaleArg = '1', shapesArg = 'before,after'] = process.argv.slice(2);
const scale = Number(scaleArg);
const shapes = shapesArg.split(',') as ('before' | 'after')[];
const RUNS = 20;
const logger = Logger.createLogger('refine-bench-pg', {}, 'fatal');
const admin = new SQL(url, { max: 1 });

const captured: { query: string; params: unknown[] }[] = [];
const client = new SQL(url, { max: 1 });
const driver = DrizzleDriver.fromDb({
  db: drizzle(client, {
    logger: { logQuery: (query, params) => captured.push({ query, params }) },
  }),
  client,
  driverType: 'bun-sql',
});

await admin.unsafe('CREATE EXTENSION IF NOT EXISTS pg_stat_statements');
await admin.unsafe(`DROP TABLE IF EXISTS ${TABLE} CASCADE`);
await refineBench.initialize(logger, driver, { createIfNotExists: true });

const seedStarted = performance.now();
let batch: SeedRow[] = [];
const flush = async () => {
  if (batch.length === 0) return;
  await admin.unsafe(
    `INSERT INTO ${TABLE} (id, type, version, created, modified, data)
     SELECT r.id, r.type, 1, r.created::timestamptz, r.created::timestamptz, r.data
     FROM jsonb_to_recordset($1::text::jsonb) AS r(id text, type text, created text, data jsonb)`,
    [JSON.stringify(batch)],
  );
  batch = [];
};
for (const row of seedRows(scale)) {
  batch.push(row);
  if (batch.length === 2000) await flush();
}
await flush();
await admin.unsafe(`VACUUM ANALYZE ${TABLE}`);

const layout = {
  seedMs: Math.round(performance.now() - seedStarted),
  tableBytes: Number(
    (await admin.unsafe(`SELECT pg_table_size('${TABLE}') AS b`))[0].b,
  ),
  indexes: (
    await admin.unsafe(
      `SELECT indexrelname AS name, pg_relation_size(indexrelid) AS bytes
       FROM pg_stat_user_indexes WHERE relname = '${TABLE}' ORDER BY indexrelname`,
    )
  ).map((row: { name: string; bytes: string }) => ({
    name: row.name,
    bytes: Number(row.bytes),
  })),
};

/** A bound parameter as a SQL literal, for EXPLAIN EXECUTE. */
const literal = (value: unknown) =>
  value === null
    ? 'NULL'
    : typeof value === 'number'
      ? String(value)
      : `'${(typeof value === 'string' ? value : JSON.stringify(value)).replaceAll("'", "''")}'`;

async function plan(statement: { query: string; params: unknown[] }) {
  const out: Record<string, string[]> = {};
  for (const mode of ['auto', 'force_generic_plan'] as const) {
    await admin.unsafe(`SET plan_cache_mode = ${mode}`);
    await admin.unsafe('DEALLOCATE ALL');
    await admin.unsafe(`PREPARE bench_q AS ${statement.query}`);
    const rows = await admin.unsafe(
      `EXPLAIN (ANALYZE, BUFFERS, TIMING OFF, SUMMARY OFF) EXECUTE bench_q(${statement.params.map(literal).join(', ')})`,
    );
    out[mode === 'auto' ? 'custom' : 'generic'] = rows.map(
      (row: Record<string, string>) => Object.values(row)[0] ?? '',
    );
  }
  await admin.unsafe('SET plan_cache_mode = auto');
  await admin.unsafe('DEALLOCATE ALL');
  return out;
}

const reads = [];
for (const shape of shapes)
  for (const query of QUERIES) {
    const handle = refineBench.bind(driver).models[
      query.model
    ] as unknown as UntypedHandle;
    await admin.unsafe('SELECT pg_stat_statements_reset()');
    captured.length = 0;
    let rowsReturned: number | undefined;
    let error: string | undefined;
    const wall: number[] = [];
    for (let run = 0; run < RUNS; run++) {
      const started = performance.now();
      const result = await handle[query.method](logger, query[shape]);
      wall.push(performance.now() - started);
      if (result.isErr()) error = JSON.stringify(result.error).slice(0, 400);
      else rowsReturned = returned(result.value?.value);
    }
    const stats = await admin.unsafe(
      `SELECT calls, mean_exec_time, shared_blks_hit + shared_blks_read AS blocks, rows
       FROM pg_stat_statements
       WHERE query ILIKE '%${TABLE}%' AND query NOT ILIKE '%pg_stat_statements%'
       ORDER BY total_exec_time DESC`,
    );
    const select = captured.find((statement) =>
      new RegExp(`FROM "?${TABLE}"?`).test(statement.query),
    );
    wall.sort((a, b) => a - b);
    reads.push({
      shape,
      name: query.name,
      site: query.site,
      returned: rowsReturned,
      error,
      statementsPerCall: captured.length / RUNS,
      statements: stats.map(
        (row: {
          calls: string;
          mean_exec_time: number;
          blocks: string;
          rows: string;
        }) => ({
          calls: Number(row.calls),
          meanExecMs: Math.round(row.mean_exec_time * 1000) / 1000,
          blocksPerCall:
            Math.round((Number(row.blocks) / Number(row.calls)) * 10) / 10,
          rowsPerCall: Number(row.rows) / Number(row.calls),
        }),
      ),
      wallMedianMs: Math.round((wall[RUNS >> 1] ?? 0) * 1000) / 1000,
      sql: select?.query.replace(/\s+/g, ' ').slice(0, 600),
      plans: select === undefined ? undefined : await plan(select),
    });
  }

console.log(JSON.stringify({ scale, layout, reads }, null, 2));
await driver.disconnect();
await admin.close();
