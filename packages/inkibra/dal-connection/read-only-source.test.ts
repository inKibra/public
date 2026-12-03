import { expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import initLogger from '@inkibra/logger';
import { DrizzleDriver } from './drivers/drizzle-driver';
import type { TypedObjectBase } from './driver';
import { readOnlyViewSource } from './read-only-source';

test('read-only sources preserve reads and deny mutations before storage, including nested transactions', async () => {
  const database = new PGlite();
  const driver = DrizzleDriver.fromDb({
    db: drizzle(database),
    driverType: 'pglite',
  });
  const logger = initLogger('read-only-source-test');
  const collection = 'read_only_source_test';
  const row: TypedObjectBase = {
    id: 'retained',
    type: 'READ_ONLY_TEST',
    created: '2026-09-30T00:00:00.000Z',
    modified: '2026-09-30T00:00:00.000Z',
  };
  try {
    await driver.ensureCollection(
      logger,
      { name: collection, dals: [{ type: row.type }] },
      { createIfNotExists: true },
    );
    const inserted = await driver.insert(logger, collection, row);
    if (inserted.isErr()) throw new Error(inserted.error.message);
    const original = await driver.get(logger, collection, row.id);
    if (original.isErr()) throw new Error(original.error.message);
    const source = readOnlyViewSource(driver);
    for (const useTransaction of [false, true]) {
      const transaction = useTransaction
        ? await source.beginTransaction()
        : undefined;
      const view = transaction ?? source;
      try {
        const found = await view.get(logger, collection, row.id);
        if (found.isErr()) throw new Error(found.error.message);
        expect(found.value.value?.value.id).toBe('retained');
        for (const outcome of [
          await view.insert(logger, collection, { ...row, id: 'forbidden' }),
          await view.insertMany(logger, collection, [
            { ...row, id: 'forbidden' },
          ]),
          await view.upsert(logger, collection, { ...row, id: 'forbidden' }),
          await view.replace(logger, collection, inserted.value.value.cas, {
            ...row,
            deleted: row.modified,
          }),
          await view.remove(logger, collection, row.id),
          await view.softRemove(logger, collection, row.type, row.id),
          await view.restore(logger, collection, row.type, row.id),
          await view.bulkUpdate(
            logger,
            collection,
            row.type,
            {},
            { deleted: row.modified },
          ),
        ]) {
          expect(outcome.isErr()).toBe(true);
          if (outcome.isErr())
            expect(outcome.error.data.kind).toBe('read-only');
        }
        if (transaction !== undefined) {
          const committed = await transaction.commit();
          if (committed.isErr()) throw new Error(committed.error.message);
          expect(transaction.isActive).toBe(false);
        }
      } finally {
        if (transaction?.isActive) await transaction.rollback();
      }
    }
    const retained = await driver.get(logger, collection, row.id);
    if (retained.isErr()) throw new Error(retained.error.message);
    expect(retained.value).toEqual(original.value);
    expect(
      (await driver.exists(logger, collection, 'forbidden'))._unsafeUnwrap()
        .value,
    ).toBe(false);
  } finally {
    await database.close();
  }
});
