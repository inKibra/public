/**
 * PostgreSQL side of the storage-layout measurements. Local only: point
 * BENCH_PG_URL at a throwaway local container started with auto_explain
 * (see README.md in this folder). Plans of DAL statements come from the
 * container log; candidate layouts are measured with EXPLAIN and WAL bytes.
 */
import { SQL } from 'bun';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { DrizzleDriver } from '../../drivers/drizzle-driver';
import { layoutBench } from './shape';
import { seedCounts } from './counts';

const url =
  process.env.BENCH_PG_URL ?? 'postgres://postgres:bench@127.0.0.1:55432/bench';
const size = Number(process.argv[2] ?? '10000');
const logger = Logger.createLogger('layout-bench-pg', {}, 'fatal');
const sql = new SQL(url, { max: 1 });
const TABLE = 'layout_bench';
const out: Record<string, unknown> = { size };

await sql.unsafe(
  `DROP TABLE IF EXISTS ${TABLE}, l_nogen, l_notype, l_lean, l_fcase, l_gin CASCADE`,
);
const driver = new DrizzleDriver({ connectionString: url, maxConnections: 1 });
await layoutBench.initialize(logger, driver, { createIfNotExists: true });

const counts = seedCounts(size);
out.counts = counts;
const p = counts.people;
const seed = async (count: number, type: string, data: string, id: string) => {
  if (count === 0) return;
  await sql.unsafe(`
    INSERT INTO ${TABLE} (id, type, version, created, modified, data)
    SELECT ${id}, ${type === 'FILLER' ? `CASE x % 10 WHEN 0 THEN 'FILLER_A' WHEN 1 THEN 'FILLER_B' WHEN 2 THEN 'FILLER_C' ELSE 'FILLER' END` : `'${type}'`}, 1,
      timestamptz '2026-01-01' + x * interval '1 second', timestamptz '2026-01-01' + x * interval '1 second', ${data}
    FROM generate_series(0, ${count - 1}) AS x`);
};
await seed(
  p,
  'PERSON',
  `jsonb_build_object('displayLabel', 'Person ' || x)`,
  `'person-' || x`,
);
await seed(
  counts.endpoints,
  'ENDPOINT',
  `jsonb_build_object('endpointKey', 'key-' || x, 'personId', 'person-' || (x % ${p}))`,
  `'endpoint-' || x`,
);
await seed(
  counts.lanes,
  'LANE',
  `CASE WHEN x % 2 = 0 THEN jsonb_build_object('pattern', 'lane-' || x, 'preparedPersonId', 'person-' || (x % ${p})) ELSE jsonb_build_object('pattern', 'lane-' || x) END`,
  `'lane-' || x`,
);
await seed(
  counts.grants,
  'GRANT',
  `jsonb_build_object('sourceKey', 'person:person-' || (x % ${p}), 'audienceKey', 'person-' || (x % ${p}), 'state', CASE WHEN x % 5 = 0 THEN 'revoked' ELSE 'active' END, 'grantKey', 'grant-' || x)`,
  `'grant-' || x`,
);
await seed(
  counts.conversations,
  'CONVERSATION',
  `jsonb_build_object('lane', 'lane-' || x,
  'memberEndpointIds', jsonb_build_array('endpoint-' || ((x * 3) % ${counts.endpoints}), 'endpoint-' || ((x * 3 + 1) % ${counts.endpoints}), 'endpoint-' || ((x * 3 + 2) % ${counts.endpoints})),
  'memberPersonIds', jsonb_build_array('person-' || ((x * 3) % ${p}), 'person-' || ((x * 3 + 1) % ${p})))`,
  `'conversation-' || x`,
);
await seed(
  counts.fillers,
  'FILLER',
  `jsonb_build_object('name', 'filler-' || x, 'tags', jsonb_build_array('t' || (x % 7), 't' || (x % 11)))`,
  `'filler-' || x`,
);
await seed(
  counts.logs,
  'LOG',
  `jsonb_build_object('lane', 'lane-' || (x % ${counts.lanes}), 'seq', x, 'ts', 'ts-' || x,
  'kind', (ARRAY['message','tool','note','event'])[x % 4 + 1], 'conversationId', 'conversation-' || (x % ${counts.conversations}), 'text', repeat('x', 100))`,
  `'log-' || x`,
);
await sql.unsafe(`ANALYZE ${TABLE}`);

/** auto_explain writes each DAL statement's plan to the server log, between markers. */
const marked = async (label: string, work: () => Promise<unknown>) => {
  await sql.unsafe(`SELECT 'BENCH-START ${label}'`);
  const started = performance.now();
  let result: unknown;
  for (let attempt = 0; attempt < 7; attempt++) result = await work();
  const ms = performance.now() - started;
  await sql.unsafe(`SELECT 'BENCH-END ${label}'`);
  return { label, ms: Math.round((ms / 7) * 10) / 10, result };
};

const models = layoutBench.bind(driver).models;
const person = 'person-3';
const dal = [];
dal.push(
  await marked('partition read audience=person (DAL)', async () => {
    const bundle = await layoutBench
      .bind(driver)
      .partition('audience')
      .get(logger, { key: [person] });
    if (bundle.isErr()) throw bundle.error;
    return Object.fromEntries(
      Object.entries(bundle.value.value).map(([type, rows]) => [
        type,
        rows.length,
      ]),
    );
  }),
  await marked('ENDPOINT by personId (DAL)', async () => {
    const found = await models.ENDPOINT.find(logger, {
      filter: { personId: { operator: Operators.EQUAL, value: person } },
    });
    if (found.isErr()) throw found.error;
    return found.value.value.length;
  }),
  await marked('CONVERSATION ANY_IN unnarrowed (DAL)', async () => {
    const found = await models.CONVERSATION.find(logger, {
      filter: { lane: { operator: Operators.GREATER_THAN, value: '' } },
      refine: {
        memberEndpointIds: {
          operator: Operators.ANY_IN,
          values: ['endpoint-7'],
        },
      },
    });
    if (found.isErr()) throw found.error;
    return found.value.value.length;
  }),
  await marked('CONVERSATION by lane, refine ANY_IN (DAL)', async () => {
    const found = await models.CONVERSATION.find(logger, {
      filter: { lane: { operator: Operators.EQUAL, value: 'lane-2' } },
      refine: {
        memberEndpointIds: {
          operator: Operators.ANY_IN,
          values: ['endpoint-6'],
        },
      },
    });
    if (found.isErr()) throw found.error;
    return found.value.value.length;
  }),
  await marked('LOG page by lane order seq desc limit 50 (DAL)', async () => {
    const found = await models.LOG.find(logger, {
      filter: { lane: { operator: Operators.EQUAL, value: 'lane-1' } },
      orderBy: [
        { field: 'seq', direction: 'DESC' },
        { field: 'id', direction: 'DESC' },
      ],
      limit: 50,
    });
    if (found.isErr()) throw found.error;
    return found.value.value.length;
  }),
  await marked('all ENDPOINT rows filter {} limit Infinity (DAL)', async () => {
    const found = await models.ENDPOINT.find(logger, {
      filter: {},
      limit: Infinity,
    });
    if (found.isErr()) throw found.error;
    return found.value.value.length;
  }),
);
out.dal = dal;

const explain = async (label: string, query: string) => {
  const rows = await sql.unsafe(
    `EXPLAIN (ANALYZE, BUFFERS, COSTS OFF, TIMING OFF, SUMMARY OFF) ${query}`,
  );
  return {
    label,
    plan: rows.map((row: Record<string, string>) => Object.values(row)[0]),
  };
};
const partExpression = (
  await sql.unsafe(
    `SELECT generation_expression FROM information_schema.columns WHERE table_name = '${TABLE}' AND column_name = 'part_audience'`,
  )
)[0].generation_expression as string;
const members = `'PERSON','ENDPOINT','LANE','GRANT'`;
const candidates = [];
candidates.push(
  await explain(
    'D: UNION ALL of per-type partition indexes',
    [
      `SELECT id, type FROM ${TABLE} WHERE type = 'PERSON' AND id = '${person}'`,
      `SELECT id, type FROM ${TABLE} WHERE type = 'ENDPOINT' AND NULLIF(data -> 'personId', 'null'::jsonb) = to_jsonb('${person}'::text)`,
      `SELECT id, type FROM ${TABLE} WHERE type = 'LANE' AND NULLIF(data -> 'preparedPersonId', 'null'::jsonb) = to_jsonb('${person}'::text)`,
      `SELECT id, type FROM ${TABLE} WHERE type = 'GRANT' AND NULLIF(data -> 'audienceKey', 'null'::jsonb) = to_jsonb('${person}'::text)`,
    ].join(' UNION ALL '),
  ),
  await explain(
    'today: part_audience column (no index on it in declared layouts)',
    `SELECT id, type FROM ${TABLE} WHERE part_audience = '${person}' AND type IN (${members})`,
  ),
);
let started = performance.now();
await sql.unsafe(
  `CREATE INDEX f_audience ON ${TABLE} ((${partExpression}), created) WHERE type IN (${members})`,
);
candidates.push({
  label: 'F-case: CREATE INDEX',
  ms: Math.round(performance.now() - started),
});
await sql.unsafe(`ANALYZE ${TABLE}`);
candidates.push(
  await explain(
    'F-case: one expression index on the CASE',
    `SELECT id, type FROM ${TABLE} WHERE type IN (${members}) AND (${partExpression}) = '${person}' ORDER BY (${partExpression}), created`,
  ),
);
await sql.unsafe('DROP INDEX f_audience');
candidates.push(
  await explain(
    'array: GIN on arr_ column, @>',
    `SELECT id FROM ${TABLE} WHERE arr_memberendpointids @> '["endpoint-7"]'`,
  ),
);
started = performance.now();
await sql.unsafe(
  `CREATE INDEX g_members ON ${TABLE} USING gin ((data -> 'memberEndpointIds') jsonb_path_ops) WHERE type = 'CONVERSATION'`,
);
candidates.push({
  label: 'array: CREATE partial GIN expression index',
  ms: Math.round(performance.now() - started),
});
await sql.unsafe(`ANALYZE ${TABLE}`);
candidates.push(
  await explain(
    'array: partial GIN expression index, @>',
    `SELECT id FROM ${TABLE} WHERE type = 'CONVERSATION' AND data -> 'memberEndpointIds' @> '["endpoint-7"]'`,
  ),
);
await sql.unsafe('DROP INDEX g_members');

// A bound type through a reused prepared statement: does the generic plan keep the partial index?
await sql.unsafe(
  `PREPARE by_person(text, text) AS SELECT id FROM ${TABLE} WHERE type = $1 AND NULLIF(data -> 'personId', 'null'::jsonb) = to_jsonb($2)`,
);
for (let attempt = 0; attempt < 6; attempt++)
  await sql.unsafe(`EXECUTE by_person('ENDPOINT', '${person}')`);
candidates.push(
  await explain(
    'prepared, bound type, after 6 executions (plan cache auto)',
    `EXECUTE by_person('ENDPOINT', '${person}')`,
  ),
);
await sql.unsafe('SET plan_cache_mode = force_generic_plan');
candidates.push(
  await explain(
    'prepared, bound type, forced generic plan',
    `EXECUTE by_person('ENDPOINT', '${person}')`,
  ),
);
await sql.unsafe('RESET plan_cache_mode');
await sql.unsafe('DEALLOCATE by_person');
out.candidates = candidates;

// Write amplification per insert, as WAL bytes, for layouts with and without generated columns.
const baseColumns =
  'id text NOT NULL PRIMARY KEY, type text NOT NULL, version integer NOT NULL DEFAULT 0, created timestamptz NOT NULL, modified timestamptz NOT NULL, deleted timestamptz, data jsonb NOT NULL';
const declared = (await sql.unsafe(
  `SELECT indexname, indexdef FROM pg_indexes WHERE tablename = '${TABLE}' AND indexname NOT LIKE '%pkey'`,
)) as { indexname: string; indexdef: string }[];
const copyIndexes = async (
  table: string,
  keep: (name: string) => boolean,
  extra: string[] = [],
) => {
  await sql.unsafe(`CREATE TABLE ${table} (${baseColumns})`);
  for (const index of declared)
    if (keep(index.indexname))
      await sql.unsafe(
        index.indexdef
          .replace(`INDEX "${TABLE}_`, `INDEX "${table}_`)
          .replace(`INDEX ${TABLE}_`, `INDEX ${table}_`)
          .replace(`ON public.${TABLE} `, `ON public.${table} `),
      );
  for (const statement of extra)
    await sql.unsafe(statement.replaceAll('{t}', table));
};
await copyIndexes('l_nogen', (name) => !name.includes('_arr_'));
await copyIndexes(
  'l_notype',
  (name) => !name.includes('_arr_') && !/_type_idx$/.test(name),
);
await copyIndexes(
  'l_lean',
  (name) =>
    !name.includes('_arr_') &&
    !/_type_(created_|modified_|version_)?idx$/.test(name),
);
await copyIndexes('l_gin', (name) => !name.includes('_arr_'), [
  `CREATE INDEX {t}_members ON {t} USING gin ((data -> 'memberEndpointIds') jsonb_path_ops) WHERE type = 'CONVERSATION'`,
]);
const wal = async () =>
  (await sql.unsafe('SELECT pg_current_wal_insert_lsn()::text AS lsn'))[0]
    .lsn as string;
const walBytes = async (from: string, to: string) =>
  Number(
    (await sql.unsafe(`SELECT pg_wal_lsn_diff('${to}', '${from}') AS bytes`))[0]
      .bytes,
  );
const writes = [];
for (const table of [TABLE, 'l_nogen', 'l_notype', 'l_lean', 'l_gin']) {
  for (const [type, data] of [
    [
      'LOG',
      {
        lane: 'lane-1',
        seq: 1,
        ts: '2027',
        kind: 'message',
        conversationId: 'c',
        text: 'x'.repeat(100),
      },
    ],
    ['ENDPOINT', { endpointKey: 'k', personId: 'person-1' }],
    [
      'CONVERSATION',
      { lane: 'l', memberEndpointIds: ['a', 'b', 'c'], memberPersonIds: ['p'] },
    ],
    ['FILLER', { name: 'w' }],
  ] as const) {
    const samples: number[] = [];
    for (let attempt = 0; attempt < 20; attempt++) {
      const before = await wal();
      await sql.unsafe(
        `INSERT INTO ${table} (id, type, version, created, modified, data) VALUES ($1, $2, 1, now(), now(), $3::jsonb)`,
        [
          `w-${table}-${type}-${attempt}`,
          type,
          JSON.stringify({
            ...data,
            endpointKey: `k-${table}-${attempt}`,
            pattern: `p-${attempt}`,
          }),
        ],
      );
      samples.push(await walBytes(before, await wal()));
    }
    samples.sort((left, right) => left - right);
    writes.push({ table, type, medianWalBytes: samples[10] });
  }
}
out.writes = writes;

// Dropping a column in place: catalog-only, or a rewrite?
const sizeBefore = Number(
  (await sql.unsafe(`SELECT pg_relation_filenode('${TABLE}') AS node`))[0].node,
);
const walBefore = await wal();
started = performance.now();
await sql.unsafe(
  `ALTER TABLE ${TABLE} DROP COLUMN arr_memberendpointids, DROP COLUMN part_audience`,
);
out.dropColumns = {
  ms: Math.round(performance.now() - started),
  walBytes: await walBytes(walBefore, await wal()),
  rewritten:
    Number(
      (await sql.unsafe(`SELECT pg_relation_filenode('${TABLE}') AS node`))[0]
        .node,
    ) !== sizeBefore,
};

console.log(JSON.stringify(out, null, 2));
await sql.end();
await driver.disconnect();
