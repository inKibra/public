import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import type { Logger } from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import type { CollectionSchema, Driver, TypedObjectBase } from '../driver';
import { DrizzleDriver } from './drizzle-driver';

type DebugCall = { msg: string; meta?: Record<string, unknown> };

function createCapturingLogger(calls: DebugCall[]): Logger {
  let base: Pick<Logger, 'child' | 'info' | 'warn' | 'debug' | 'error'>;
  base = {
    child: () => base as unknown as Logger,
    info: () => {},
    warn: () => {},
    debug: (msg: string, meta?: Record<string, unknown>) =>
      calls.push({ msg, meta }),
    error: () => {},
  };
  return base as unknown as Logger;
}

function createPGliteDriver(pglite: PGlite): Driver {
  return DrizzleDriver.fromDb({ db: drizzle(pglite), driverType: 'pglite' });
}

interface NumericItem extends TypedObjectBase {
  type: 'ITEM';
  id: string;
  seq: number;
}

describe('numericIndexes evidence', () => {
  let pglite: PGlite;
  let driver: Driver;
  const loggerCalls: DebugCall[] = [];
  const logger = createCapturingLogger(loggerCalls);

  beforeAll(async () => {
    pglite = new PGlite();
    driver = createPGliteDriver(pglite);
  });

  afterAll(async () => {
    await pglite.close();
  });

  test('emits numeric DDL and orders numeric indexes on both paths', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_order_test',
      dals: [{ type: 'ITEM', numericIndexes: ['seq'] }],
    };
    await driver.ensureCollection(logger, schema, { createIfNotExists: true });

    const tableSQL = loggerCalls.find((call) => call.msg === 'Creating table')
      ?.meta?.sql;
    const indexSQL = loggerCalls.find(
      (call) =>
        call.msg === 'Creating index' &&
        String(call.meta?.sql).includes('val_seq'),
    )?.meta?.sql;
    expect(typeof tableSQL).toBe('string');
    expect(typeof indexSQL).toBe('string');
    console.log('createTableSQL:', tableSQL);
    console.log('indexSQL:', indexSQL);
    expect(String(tableSQL)).toContain(
      "val_seq NUMERIC GENERATED ALWAYS AS (CASE WHEN type = 'ITEM' THEN (data->>'seq')::numeric END) STORED",
    );
    expect(String(indexSQL).replace(/\\s+/g, ' ')).toContain(
      'CREATE INDEX IF NOT EXISTS "numeric_order_test_val_seq_idx" ON "numeric_order_test" (type, val_seq);',
    );

    const columns = await pglite.query(
      `SELECT column_name, data_type, is_generated
       FROM information_schema.columns
       WHERE table_name = $1 AND column_name = $2`,
      ['numeric_order_test', 'val_seq'],
    );
    const row = columns.rows[0] as { data_type: string; is_generated: string };
    console.log('val_seq column:', {
      data_type: row?.data_type,
      is_generated: row?.is_generated,
    });
    expect(row?.data_type).toBe('numeric');
    expect(row?.is_generated).toBe('ALWAYS');

    for (const seq of [10, 2, 100]) {
      const result = await driver.insert<NumericItem>(
        logger,
        'numeric_order_test',
        {
          id: `item-${seq}`,
          type: 'ITEM',
          seq,
          created: '2024-01-01T00:00:00.000Z',
          modified: '2024-01-01T00:00:00.000Z',
        },
      );
      expect(result.isOk()).toBe(true);
    }

    // As TEXT, 2, 10, 100 would sort as 10, 100, 2; this numeric assertion catches that bug.
    const unbound = await driver.find<NumericItem>(
      logger,
      'numeric_order_test',
      'ITEM',
      {
        orderBy: { field: 'seq', direction: 'ASC' },
      },
    );
    expect(unbound.isOk()).toBe(true);
    if (unbound.isErr()) return;
    const unboundOrder = unbound.value.value.map((item) => item.seq);
    console.log('unbound seq order:', unboundOrder);
    expect(unboundOrder).toEqual([2, 10, 100]);

    await using tx = await driver.beginTransaction();
    const bound = await tx.find<NumericItem>(
      logger,
      'numeric_order_test',
      'ITEM',
      {
        orderBy: { field: 'seq', direction: 'ASC' },
      },
    );
    expect(bound.isOk()).toBe(true);
    if (bound.isErr()) return;
    const boundOrder = bound.value.value.map((item) => item.seq);
    console.log('bound seq order:', boundOrder);
    expect(boundOrder).toEqual([2, 10, 100]);
  });

  test('rejects a raw schema with a cross-model value/numeric index collision', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_cross_model_collision',
      dals: [
        { type: 'TEXT_ITEM', valueIndexes: ['seq'] },
        { type: 'NUMBER_ITEM', numericIndexes: ['seq'] },
      ],
    };

    await expect(
      driver.ensureCollection(logger, schema, { createIfNotExists: true }),
    ).rejects.toThrow('declared as both a text valueIndex and a numericIndex');
  });

  test('rejects case-folded cross-model value/numeric index collisions with both declarations named', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_case_fold_collision',
      dals: [
        { type: 'TEXT_ITEM', valueIndexes: ['Seq'] },
        { type: 'NUMBER_ITEM', numericIndexes: ['seq'] },
      ],
    };

    await expect(
      driver.ensureCollection(logger, schema, { createIfNotExists: true }),
    ).rejects.toThrow(
      'fields "Seq" (text) and "seq" (numeric) would both generate the "val_seq" column',
    );
  });
  test('rejects same-column numeric index spellings across models', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_same_column_collision',
      dals: [
        { type: 'UPPER_ITEM', numericIndexes: ['Seq'] },
        { type: 'LOWER_ITEM', numericIndexes: ['seq'] },
      ],
    };

    await expect(
      driver.ensureCollection(logger, schema, { createIfNotExists: true }),
    ).rejects.toThrow(
      'numericIndex fields "Seq" and "seq" would both generate the "val_seq" column',
    );
  });

  test('accepts distinct numeric fields and emits both NUMERIC columns', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_distinct_fields',
      dals: [{ type: 'PAIR_ITEM', numericIndexes: ['seq', 'rank'] }],
    };
    await driver.ensureCollection(logger, schema, { createIfNotExists: true });

    const columns = await pglite.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_name = $1 AND column_name IN ($2, $3)
       ORDER BY column_name`,
      ['numeric_distinct_fields', 'val_rank', 'val_seq'],
    );
    expect(columns.rows).toEqual([
      { column_name: 'val_rank', data_type: 'numeric' },
      { column_name: 'val_seq', data_type: 'numeric' },
    ]);
  });

  test('accepts same-spelling numeric indexes and emits one CASE branch per model', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_shared_spelling',
      dals: [
        { type: 'SHARED_SEQUENCE_ITEM', numericIndexes: ['sequence'] },
        { type: 'SHARED_SEQUENCE_COMMENT', numericIndexes: ['sequence'] },
      ],
    };
    await driver.ensureCollection(logger, schema, { createIfNotExists: true });

    const tableSQL = loggerCalls.find(
      (call) =>
        call.msg === 'Creating table' &&
        String(call.meta?.sql).includes('"numeric_shared_spelling"'),
    )?.meta?.sql;
    expect(String(tableSQL)).toContain(
      "WHEN type = 'SHARED_SEQUENCE_ITEM' THEN (data->>'sequence')::numeric",
    );
    expect(String(tableSQL)).toContain(
      "WHEN type = 'SHARED_SEQUENCE_COMMENT' THEN (data->>'sequence')::numeric",
    );
  });

  test('allows distinct numeric and text index fields and creates the numeric column', async () => {
    const schema: CollectionSchema = {
      name: 'numeric_negative_control',
      dals: [
        { type: 'NUMBER_ITEM', numericIndexes: ['seq'] },
        { type: 'TEXT_ITEM', valueIndexes: ['label'] },
      ],
    };
    await driver.ensureCollection(logger, schema, { createIfNotExists: true });

    const columns = await pglite.query(
      `SELECT column_name, data_type, is_generated
       FROM information_schema.columns
       WHERE table_name = $1 AND column_name IN ($2, $3)
       ORDER BY column_name`,
      ['numeric_negative_control', 'val_label', 'val_seq'],
    );
    expect(columns.rows).toEqual([
      { column_name: 'val_label', data_type: 'text', is_generated: 'ALWAYS' },
      { column_name: 'val_seq', data_type: 'numeric', is_generated: 'ALWAYS' },
    ]);
  });
});
