import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import { defineCollection, discriminatorByType } from '../collection-builder';
import { Index } from '../declarations';
import { DrizzleDriver } from './drizzle-driver';

type Entry = {
  id: string;
  type: 'ENTRY';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  ownerId: string;
  rank: number;
  kind: 'a' | 'b';
};

const logger = Logger.createLogger('ordered-merge', {}, 'fatal');
const declaration = defineCollection('ordered_merge')
  .addModel('ENTRY', {
    version: 1,
    indexes: {
      byOwnerRank: Index.value({ fields: ['ownerId', 'rank', 'id'] }),
      byKind: Index.value({ fields: ['kind'] }),
    },
    discriminator: discriminatorByType<Entry>('ENTRY'),
  })
  .build();
const client = new PGlite();
const driver = DrizzleDriver.fromDb({
  db: drizzle(client),
  driverType: 'pglite',
});
const entries = declaration.bind(driver).models.ENTRY;
const owners = Array.from({ length: 40 }, (_, index) => `owner-${index}`);
const rows = owners.flatMap((ownerId, ownerIndex) =>
  Array.from({ length: 150 }, (_, index) => ({
    id: `${ownerId}-${String(index).padStart(3, '0')}`,
    type: 'ENTRY' as const,
    ownerId,
    // Shared ranks across owners exercise the id tiebreak after the merge.
    rank: (index * 7 + ownerIndex) % 60,
    kind: index % 3 === 0 ? ('a' as const) : ('b' as const),
  })),
);

beforeAll(async () => {
  await declaration.initialize(logger, driver, { createIfNotExists: true });
  for (let start = 0; start < rows.length; start += 500) {
    const inserted = await entries.insertMany(
      logger,
      rows.slice(start, start + 500),
    );
    if (inserted.isErr()) throw inserted.error;
    for (const row of inserted.value.value)
      if (row.status === 'rejected') throw row.reason;
  }
  await client.exec('ANALYZE ordered_merge');
});
afterAll(async () => {
  await client.close();
});

/** Statements the driver sends while `run` executes, with their bound parameters. */
async function capturedStatements(run: () => Promise<unknown>) {
  const spy = spyOn(client, 'query');
  try {
    await run();
    return spy.mock.calls.map(([statement, params]) => ({
      statement,
      params: params ?? [],
    }));
  } finally {
    spy.mockRestore();
  }
}

async function planOf(statement: string, params: readonly unknown[]) {
  const explained = await client.query<{ 'QUERY PLAN': unknown }>(
    `EXPLAIN (FORMAT JSON) ${statement}`,
    [...params],
  );
  return JSON.stringify(explained.rows[0]?.['QUERY PLAN']);
}

test('a single IN merges ordered per-value index ranges and matches the full sort', async () => {
  const selected = ['owner-3', 'owner-11', 'owner-27'];
  const orderBy = [
    { field: 'rank', direction: 'DESC' },
    { field: 'id', direction: 'DESC' },
  ] as const;
  const query = {
    filter: { ownerId: { operator: Operators.IN, values: selected } },
    refine: { kind: { operator: Operators.EQUAL, value: 'b' } },
    orderBy,
    limit: 7,
    offset: 3,
  } as const;
  const page = await entries.find(logger, query);
  if (page.isErr()) throw page.error;
  const expected = rows
    .filter((row) => selected.includes(row.ownerId) && row.kind === 'b')
    .sort((a, b) => b.rank - a.rank || (a.id < b.id ? 1 : -1))
    .slice(3, 10)
    .map((row) => row.id);
  expect(page.value.value.map((row) => row.id)).toEqual(expected);
  const statements = await capturedStatements(async () => {
    const unrefined = await entries.find(logger, {
      filter: query.filter,
      orderBy,
      limit: 7,
    });
    if (unrefined.isErr()) throw unrefined.error;
  });
  const merged = statements.find(({ statement }) =>
    statement.includes('CROSS JOIN LATERAL'),
  );
  if (merged === undefined) throw new Error('Expected an ordered merge');
  await client.exec('SET enable_seqscan = off; SET enable_bitmapscan = off');
  try {
    const plan = await planOf(merged.statement, merged.params);
    // Each branch reads its owner's range already in index order.
    expect(plan).toContain('"Node Type":"Nested Loop"');
    expect(plan).toMatch(/"Index Name":"[^"]*byownerrank[^"]*"/i);
    expect(plan).toContain('"Scan Direction":"Backward"');
    // Only the candidate merge and the final page are sorted; branches are not.
    expect(plan.match(/"Node Type":"Sort"/g)).toHaveLength(2);
  } finally {
    await client.exec('RESET enable_seqscan; RESET enable_bitmapscan');
  }
});

test('an ordered page whose IN field is ordered on does not merge', async () => {
  const statements = await capturedStatements(async () => {
    const page = await entries.find(logger, {
      filter: {
        ownerId: { operator: Operators.IN, values: ['owner-1', 'owner-2'] },
      },
      orderBy: [
        { field: 'ownerId', direction: 'ASC' },
        { field: 'rank', direction: 'ASC' },
      ],
      limit: 3,
    });
    if (page.isErr()) throw page.error;
    expect(page.value.value.map((row) => row.ownerId)).toEqual([
      'owner-1',
      'owner-1',
      'owner-1',
    ]);
  });
  expect(
    statements.some(({ statement }) => statement.includes('LATERAL')),
  ).toBe(false);
});

test('a large unordered id IN is one array probe of the primary key', async () => {
  const ids = rows.slice(0, 500).map((row) => row.id);
  const statements = await capturedStatements(async () => {
    const found = await entries.find(logger, {
      filter: { id: { operator: Operators.IN, values: ids } },
      limit: 500,
    });
    if (found.isErr()) throw found.error;
    expect(found.value.value.map((row) => row.id).sort()).toEqual(
      [...ids].sort(),
    );
  });
  const read = statements.find(({ statement }) => statement.includes('= ANY('));
  if (read === undefined) throw new Error('Expected an array membership probe');
  expect(read.statement).not.toMatch(/ OR id = /);
  const plan = await planOf(read.statement, read.params);
  expect(plan).toMatch(/"Index Cond":"\(id = ANY/);
});
