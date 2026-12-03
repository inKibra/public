import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { defineCollection, discriminatorByType } from './collection-builder';
import { Index } from './declarations';
import type { TypedObjectBase } from './driver';
import { DrizzleDriver } from './drivers/drizzle-driver';
import { validatePageContinuation } from './pagination.schemas';

const logger = Logger.createLogger('pagination-contract', {}, 'fatal');
type Entry = TypedObjectBase & {
  type: 'ENTRY';
  version: 1;
  group: string;
  rank: number;
  eligibleAt?: number | null;
};
const declaration = defineCollection('pagination_contract')
  .addModel('ENTRY', {
    version: 1,
    indexes: {
      byGroupRank: Index.value({ fields: ['group', 'rank', 'id'] }),
      byGroupCreated: Index.value({ fields: ['group', 'created', 'id'] }),
      byEligibility: Index.value({ fields: ['eligibleAt', 'id'] }),
      byGroupEligibility: Index.value({
        fields: ['group', 'eligibleAt', 'id'],
      }),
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
const orderBy = [
  { field: 'rank', direction: 'ASC' },
  { field: 'id', direction: 'ASC' },
] as const;
const selection = {
  filter: { group: { operator: Operators.EQUAL, value: 'a' } },
  orderBy,
} as const;

beforeAll(async () => {
  await declaration.initialize(logger, driver, { createIfNotExists: true });
  const inserted = await entries.insertMany(logger, [
    { id: 'a', type: 'ENTRY', group: 'a', rank: 1 },
    { id: 'b', type: 'ENTRY', group: 'a', rank: 1 },
    { id: 'c', type: 'ENTRY', group: 'a', rank: 2 },
    { id: 'd', type: 'ENTRY', group: 'a', rank: 2 },
    { id: 'e', type: 'ENTRY', group: 'a', rank: 3 },
    { id: 'foreign', type: 'ENTRY', group: 'b', rank: 1 },
  ]);
  if (inserted.isErr()) throw new Error(inserted.error.message);
  for (const row of inserted.value.value)
    if (row.status === 'rejected') throw row.reason;
});
afterAll(async () => {
  await client.close();
});

test('keyset pages retain ties and selection across new transactions without collecting history', async () => {
  const first = await entries.findPage(logger, {
    ...selection,
    page: { size: 2 },
  });
  if (first.isErr()) throw new Error(first.error.message);
  expect(first.value.value.items.map((row) => row.id)).toEqual(['a', 'b']);
  const cursor = first.value.value.nextCursor;
  if (cursor === undefined) throw new Error('Expected continuation');
  const tx = await driver.beginTransaction();
  const second = await declaration.bind(tx).models.ENTRY.findPage(logger, {
    ...selection,
    page: { size: 2, after: cursor },
  });
  if (second.isErr()) throw new Error(second.error.message);
  expect(second.value.value.items.map((row) => row.id)).toEqual(['c', 'd']);
  const committed = await tx.commit();
  if (committed.isErr()) throw new Error(committed.error.message);
  const last = await entries.findPage(logger, {
    ...selection,
    page: { size: 2, after: second.value.value.nextCursor },
  });
  if (last.isErr()) throw new Error(last.error.message);
  expect(last.value.value.items.map((row) => row.id)).toEqual(['e']);
  expect(last.value.value.nextCursor).toBeUndefined();
  const wrongQuery = await entries.findPage(logger, {
    filter: { group: { operator: Operators.EQUAL, value: 'b' } },
    orderBy,
    page: { size: 2, after: cursor },
  });
  expect(wrongQuery.isErr() && wrongQuery.error.data.kind).toBe(
    'invalid-query',
  );
});

test('a transported cursor resumes its own query and is rejected by another', async () => {
  const first = await entries.findPage(logger, {
    ...selection,
    page: { size: 2 },
  });
  if (first.isErr()) throw new Error(first.error.message);
  const transported = first.value.value.nextCursor;
  if (transported === undefined) throw new Error('Expected continuation');
  const resumed = await entries.findPage(logger, {
    ...selection,
    page: { size: 2, after: { untrusted: `${transported}` } },
  });
  if (resumed.isErr()) throw new Error(resumed.error.message);
  expect(resumed.value.value.items.map((row) => row.id)).toEqual(['c', 'd']);
  for (const untrusted of [
    'not json',
    JSON.stringify({ fingerprint: 'forged', position: ['b'] }),
  ]) {
    const rejected = await entries.findPage(logger, {
      ...selection,
      page: { size: 2, after: { untrusted } },
    });
    expect(rejected.isErr() && rejected.error.data.kind).toBe('invalid-query');
  }
  const otherQuery = await entries.findPage(logger, {
    filter: { group: { operator: Operators.EQUAL, value: 'b' } },
    orderBy,
    page: { size: 2, after: { untrusted: `${transported}` } },
  });
  expect(otherQuery.isErr() && otherQuery.error.data.kind).toBe(
    'invalid-query',
  );
});

test('a recomputed cursor with a mistyped base-column position is an invalid query', async () => {
  const byCreated = [
    { field: 'created', direction: 'DESC' },
    { field: 'id', direction: 'DESC' },
  ] as const;
  const first = await entries.findPage(logger, {
    filter: selection.filter,
    orderBy: byCreated,
    page: { size: 2 },
  });
  if (first.isErr()) throw new Error(first.error.message);
  const cursor = validatePageContinuation(
    JSON.parse(`${first.value.value.nextCursor}`),
  );
  if (!cursor.success) throw new Error('Expected a continuation cursor');
  const [created, id] = cursor.data.position;
  for (const position of [
    ['not a timestamp', id],
    [7, id],
    [created, 7],
  ]) {
    const forged = await entries.findPage(logger, {
      filter: selection.filter,
      orderBy: byCreated,
      page: {
        size: 2,
        after: {
          untrusted: JSON.stringify({ ...cursor.data, position }),
        },
      },
    });
    expect(forged.isErr() && forged.error.data.kind).toBe('invalid-query');
  }
});

test('descending pages and exact-full termination use the same stable keyset contract', async () => {
  const descending = [
    { field: 'rank', direction: 'DESC' },
    { field: 'id', direction: 'DESC' },
  ] as const;
  const first = await entries.findPage(logger, {
    ...selection,
    orderBy: descending,
    page: { size: 5 },
  });
  if (first.isErr()) throw new Error(first.error.message);
  expect(first.value.value.items.map((row) => row.id)).toEqual([
    'e',
    'd',
    'c',
    'b',
    'a',
  ]);
  const next = await entries.findPage(logger, {
    ...selection,
    orderBy: descending,
    page: { size: 5, after: first.value.value.nextCursor },
  });
  if (next.isErr()) throw new Error(next.error.message);
  expect(next.value.value.items).toEqual([]);
  expect(next.value.value.nextCursor).toBeUndefined();
  for (const size of [0, -1, 1.5, Infinity, 10001]) {
    const rejected = await entries.findPage(logger, {
      ...selection,
      page: { size },
    });
    expect(rejected.isErr() && rejected.error.data.kind).toBe('invalid-query');
  }
});

test('a scalar predicate proves nullable cursor values present across tied pages', async () => {
  const inserted = await entries.insertMany(logger, [
    {
      id: 'nullable-null',
      type: 'ENTRY',
      group: 'eligibility',
      rank: 0,
      eligibleAt: null,
    },
    {
      id: 'nullable-a',
      type: 'ENTRY',
      group: 'eligibility',
      rank: 0,
      eligibleAt: 1,
    },
    {
      id: 'nullable-b',
      type: 'ENTRY',
      group: 'eligibility',
      rank: 0,
      eligibleAt: 1,
    },
    {
      id: 'nullable-c',
      type: 'ENTRY',
      group: 'eligibility',
      rank: 0,
      eligibleAt: 2,
    },
  ]);
  if (inserted.isErr()) throw inserted.error;
  for (const row of inserted.value.value)
    if (row.status === 'rejected') throw row.reason;
  const query = {
    filter: {
      group: { operator: Operators.EQUAL, value: 'eligibility' },
      eligibleAt: { operator: Operators.GREATER_THAN, value: 0 },
    },
    orderBy: [
      { field: 'eligibleAt', direction: 'ASC' },
      { field: 'id', direction: 'ASC' },
    ],
  } as const;
  const first = await entries.findPage(logger, { ...query, page: { size: 2 } });
  if (first.isErr()) throw first.error;
  expect(first.value.value.items.map((row) => row.id)).toEqual([
    'nullable-a',
    'nullable-b',
  ]);
  const second = await entries.findPage(logger, {
    ...query,
    page: { size: 2, after: first.value.value.nextCursor },
  });
  if (second.isErr()) throw second.error;
  expect(second.value.value.items.map((row) => row.id)).toEqual(['nullable-c']);
  expect(second.value.value.nextCursor).toBeUndefined();
});

test('null-presence equality pages missing and explicit null without matching zero', async () => {
  const inserted = await entries.insertMany(logger, [
    { id: 'null-presence-a', type: 'ENTRY', group: 'null-presence', rank: 0 },
    {
      id: 'null-presence-b',
      type: 'ENTRY',
      group: 'null-presence',
      rank: 0,
      eligibleAt: null,
    },
    {
      id: 'null-presence-c',
      type: 'ENTRY',
      group: 'null-presence',
      rank: 0,
      eligibleAt: 0,
    },
    {
      id: 'null-presence-d',
      type: 'ENTRY',
      group: 'null-presence',
      rank: 0,
      eligibleAt: 1,
    },
  ]);
  if (inserted.isErr()) throw inserted.error;
  for (const row of inserted.value.value)
    if (row.status === 'rejected') throw row.reason;
  const query = {
    filter: {
      group: { operator: Operators.EQUAL, value: 'null-presence' },
      eligibleAt: { operator: Operators.IS_NULL },
    },
    orderBy: [{ field: 'id', direction: 'ASC' }],
  } as const;
  const first = await entries.findPage(logger, { ...query, page: { size: 1 } });
  if (first.isErr()) throw first.error;
  expect(first.value.value.items.map((row) => row.id)).toEqual([
    'null-presence-a',
  ]);
  const second = await entries.findPage(logger, {
    ...query,
    page: { size: 1, after: first.value.value.nextCursor },
  });
  if (second.isErr()) throw second.error;
  expect(second.value.value.items.map((row) => row.id)).toEqual([
    'null-presence-b',
  ]);
  const last = await entries.findPage(logger, {
    ...query,
    page: { size: 1, after: second.value.value.nextCursor },
  });
  if (last.isErr()) throw last.error;
  expect(last.value.value.items).toEqual([]);
  expect(last.value.value.nextCursor).toBeUndefined();
});

async function provePageContracts() {
  const result = await entries.findPage(logger, {
    ...selection,
    page: { size: 2 },
  });
  if (result.isOk()) {
    const rows: Entry[] = result.value.value.items;
    // @ts-expect-error The model-inferred page is not an unrelated or any-typed row array.
    const unrelated: { unrelated: string }[] = result.value.value.items;
    void [rows, unrelated];
    void entries.findPage(logger, {
      ...selection,
      orderBy: [
        { field: 'rank', direction: 'DESC' },
        { field: 'id', direction: 'DESC' },
      ],
      // @ts-expect-error A cursor retains its ordering identity.
      page: { size: 2, after: result.value.value.nextCursor },
    });
  }
  // @ts-expect-error Rank alone is not a unique stable ordering.
  void entries.findPage(logger, {
    ...selection,
    orderBy: [{ field: 'rank', direction: 'ASC' }],
    page: { size: 2 },
  });
  // @ts-expect-error The caller cannot choose a result model generic.
  void entries.findPage<{ unrelated: string }>(logger, {
    ...selection,
    page: { size: 2 },
  });
}
void provePageContracts;
