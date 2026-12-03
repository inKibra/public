import { expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { drizzle } from 'drizzle-orm/pglite';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { defineCollection, discriminatorByType } from './collection-builder';
import type { TypedObjectBase } from './driver';
import { DrizzleDriver } from './drivers/drizzle-driver';
import { ReadBudget } from './read-safety';

type Document = TypedObjectBase & {
  type: 'DOCUMENT';
  flag: boolean;
  optional?: string;
  nullable: string | null;
  nested: { names: string[] };
  content: string;
};
const declaration = defineCollection('projection_contract')
  .addModel('DOCUMENT', {
    version: 1,
    indexes: {},
    discriminator: discriminatorByType<Document>('DOCUMENT'),
  })
  .build();
const logger = Logger.createLogger('projection-contract', {}, 'fatal');

test('projects only selected payloads while retaining JSON types, absence and transaction visibility', async () => {
  const client = new PGlite();
  const driver = DrizzleDriver.fromDb({
    db: drizzle(client),
    driverType: 'pglite',
  });
  try {
    await declaration.initialize(logger, driver, { createIfNotExists: true });
    const tx = await driver.beginTransaction();
    const documents = declaration.bind(tx).models.DOCUMENT;
    const inserted = await documents.insert(logger, {
      id: 'a',
      type: 'DOCUMENT',
      flag: false,
      nullable: null,
      nested: { names: ['a', '東京'] },
      content: 'x'.repeat(100_000),
    });
    if (inserted.isErr()) throw inserted.error;
    const budget = new ReadBudget({
      rowsRead: 10,
      returnedBytes: 2048,
      maxPageSize: 10,
    });
    const result = await budget.run(() =>
      documents.select(logger, {
        fields: ['id', 'flag', 'optional', 'nullable', 'nested'],
        filter: { id: { operator: Operators.EQUAL, value: 'a' } },
        limit: 1,
      }),
    );
    if (result.isErr()) throw result.error;
    expect(result.value.value).toEqual([
      {
        id: 'a',
        flag: false,
        nullable: null,
        nested: { names: ['a', '東京'] },
      },
    ]);
    expect(budget.usage.rowsReturned).toBe(1);
    const bodyBudget = new ReadBudget({
      rowsRead: 10,
      returnedBytes: 2048,
      maxPageSize: 10,
    });
    const body = await bodyBudget.run(() =>
      documents.select(logger, {
        fields: ['content'],
        limit: 1,
      }),
    );
    expect(body.isErr() && body.error.data?.kind).toBe('read-budget-exceeded');
    await tx.rollback();
  } finally {
    await client.close();
  }
});

async function projectionTypeProof(driver: DrizzleDriver) {
  const documents = declaration.bind(driver).models.DOCUMENT;
  const result = await documents.select(logger, {
    fields: ['id', 'flag'],
    limit: 1,
  });
  if (result.isOk()) {
    const selected: Pick<Document, 'id' | 'flag'>[] = result.value.value;
    // @ts-expect-error Excluded content is not part of the result model.
    const full: Document[] = result.value.value;
    void [selected, full];
  }
  // @ts-expect-error A projection cannot invent a model field.
  void documents.select(logger, { fields: ['unrelated'], limit: 1 });
  // @ts-expect-error A projection requires at least one selected field.
  void documents.select(logger, { fields: [], limit: 1 });
  type Variant = TypedObjectBase &
    (
      | { type: 'VARIANT'; kind: 'text'; value: string }
      | { type: 'VARIANT'; kind: 'count'; value: number }
    );
  const variants = defineCollection('projection_union_contract')
    .addModel('VARIANT', {
      version: 1,
      indexes: {},
      discriminator: discriminatorByType<Variant>('VARIANT'),
    })
    .build()
    .bind(driver).models.VARIANT;
  const projected = await variants.select(logger, {
    fields: ['kind', 'value'],
    limit: 1,
  });
  if (projected.isOk()) {
    for (const row of projected.value.value) {
      if (row.kind === 'text') {
        const text: string = row.value;
        // @ts-expect-error Projection preserves the discriminator/value correlation.
        const count: number = row.value;
        void [text, count];
      }
    }
  }
}
void projectionTypeProof;
