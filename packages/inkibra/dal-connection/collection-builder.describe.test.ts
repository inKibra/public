import { afterEach, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { Operators } from '@inkibra/filters';
import initLogger from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import {
  defineCollectionSchema,
  discriminatorByType,
  type ModelBase,
} from './collection-builder';
import { Index } from './declarations';
import { DrizzleDriver } from './drivers/drizzle-driver';

type Completion = ModelBase & {
  type: 'COMPLETION';
  version: 1;
  kind: string;
  operation: { scope: string; id: string };
};

const indexes = {
  byOperation: Index.value({
    fields: ['operation.scope', 'kind', 'operation.id'],
  }),
} as const;
const collection = defineCollectionSchema('describe_contract')
  .addModel<Completion, typeof indexes, Record<never, never>>('COMPLETION', {
    version: 1,
    indexes,
  })
  .buildRuntime({
    COMPLETION: {
      discriminator: discriminatorByType<Completion>('COMPLETION'),
    },
  });

const logger = initLogger('collection-builder.describe');
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

describe('binding a collection to a source that never initialized it', () => {
  test('nested-path filters match as they do on an initialized driver', async () => {
    const db = new PGlite();
    cleanups.push(() => db.close());
    // The deployment provisions the table (schema push)...
    const provisioning = DrizzleDriver.fromDb({ db: drizzle(db) });
    await collection.initialize(logger, provisioning, {
      createIfNotExists: true,
    });
    const now = new Date().toISOString();
    const row: Completion = {
      id: 'COMPLETION_1',
      type: 'COMPLETION',
      version: 1,
      created: now,
      modified: now,
      kind: 'turn',
      operation: { scope: 'construct', id: 'op-1' },
    };
    (
      await collection.bind(provisioning).models.COMPLETION.insert(logger, row)
    )._unsafeUnwrap();

    // ...and a Worker's per-request driver binds it without initializing.
    const request = DrizzleDriver.fromDb({
      db: drizzle(db),
      schemaManagement: 'external',
    });
    const found = await collection
      .bind(request)
      .models.COMPLETION.find(logger, {
        filter: {
          'operation.scope': { operator: Operators.EQUAL, value: 'construct' },
          kind: { operator: Operators.EQUAL, value: 'turn' },
          'operation.id': { operator: Operators.EQUAL, value: 'op-1' },
        },
        limit: 1,
      });
    expect(found._unsafeUnwrap().value.map(({ id }) => id)).toEqual([
      'COMPLETION_1',
    ]);

    // Inside a transaction, the same lookup and the read by id agree.
    const tx = await request.beginTransaction({ isolation: 'serializable' });
    const models = collection.bind(tx).models;
    const inTx = (
      await models.COMPLETION.find(logger, {
        filter: {
          'operation.scope': { operator: Operators.EQUAL, value: 'construct' },
          kind: { operator: Operators.EQUAL, value: 'turn' },
          'operation.id': { operator: Operators.EQUAL, value: 'op-1' },
        },
        limit: 1,
      })
    )
      ._unsafeUnwrap()
      .value.map(({ id }) => id);
    const byId = (await models.COMPLETION.get(logger, row.id))._unsafeUnwrap()
      .value?.value.id;
    await tx.commit();
    expect({ inTx, byId }).toEqual({
      inTx: ['COMPLETION_1'],
      byId: 'COMPLETION_1',
    });
  });
});
