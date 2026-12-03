import { expect, test } from 'bun:test';
import initLogger from '@inkibra/logger';
import { Operators } from '@inkibra/filters';
import {
  defineCollection,
  discriminatorByType,
  Index,
  type ModelBase,
} from '../index';
import { createTestDriver } from '../create-driver';

type SearchRecord = ModelBase & {
  type: 'searchrecord';
  key: string;
  title: string;
};
const collection = defineCollection('pglite_search_capability')
  .addModel('searchrecord', {
    version: 1,
    discriminator: discriminatorByType<SearchRecord>('searchrecord'),
    indexes: {
      byKey: Index.value({
        fields: ['key'],
        unique: true,
        uniquenessScope: 'allRecords',
      }),
      content: Index.fullText({ fields: ['title'] }),
    },
  })
  .build();

test('PGlite initializes ordinary indexes while full-text remains an explicit unsupported query', async () => {
  const logger = initLogger('pglite-search-capability');
  const driver = await createTestDriver();
  try {
    await collection.initialize(logger, driver, { createIfNotExists: true });
    const records = collection.bind(driver).models.searchrecord;
    (
      await records.insert(logger, {
        id: 'record-one',
        type: 'searchrecord',
        key: 'reserved',
        title: 'Readable content',
      })
    )._unsafeUnwrap();
    const found = (
      await records.findOne(logger, {
        filter: { key: { operator: Operators.EQUAL, value: 'reserved' } },
      })
    )._unsafeUnwrap().value;
    expect(found?.id).toBe('record-one');
    (await records.remove(logger, 'record-one'))._unsafeUnwrap();
    const collision = await records.insert(logger, {
      id: 'record-two',
      type: 'searchrecord',
      key: 'reserved',
      title: 'Other content',
    });
    expect(collision.isErr()).toBe(true);
    const search = await records.find(logger, {
      search: { index: 'content', text: 'Readable', mode: 'all' },
    });
    expect(search.isErr()).toBe(true);
    if (search.isOk()) throw new Error('Expected unsupported full-text query');
    expect(search.error.message).toContain('unsupported');
    await using tx = await driver.beginTransaction();
    const transactionalSearch = await collection
      .bind(tx)
      .models.searchrecord.find(logger, {
        search: { index: 'content', text: 'Readable', mode: 'all' },
      });
    expect(transactionalSearch.isErr()).toBe(true);
    if (transactionalSearch.isOk())
      throw new Error('Expected unsupported transaction full-text query');
    expect(transactionalSearch.error.message).toContain('unsupported');
  } finally {
    await driver.disconnect();
  }
});
