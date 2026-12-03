import { expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { Operators } from '@inkibra/filters';
import initLogger from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import {
  defineCollection,
  defineCollectionSchema,
  type ModelBase,
} from './collection-builder';
import {
  isCurrentRow,
  isLegacyRow,
} from './collection-builder.schema-runtime.test.schemas';
import type { DbResult } from './db-result';
import { Index } from './declarations';
import type { DalFilter } from './driver';
import { DrizzleDriver } from './drivers/drizzle-driver';

export type LegacyRow = ModelBase & {
  type: 'ROW';
  version: 1;
  legacyKey: string;
};
export type CurrentRow = ModelBase & {
  type: 'ROW';
  version: 2;
  currentKey: string;
};

const indexes = {
  byCurrentKey: Index.value({ fields: ['currentKey'] }),
} as const;
const declaration = defineCollectionSchema('schema_runtime_contract').addModel<
  CurrentRow,
  typeof indexes,
  Record<never, never>,
  LegacyRow,
  readonly ['legacyKey']
>('ROW', {
  version: 2,
  indexes,
  upgrade: { fromVersion: 1, fromValueIndexes: ['legacyKey'] },
});

const rowBinding = {
  discriminator: isCurrentRow,
  upgrade: {
    fromDiscriminator: isLegacyRow,
    transform: (old: LegacyRow): CurrentRow => {
      const { legacyKey, ...base } = old;
      return { ...base, version: 2, currentKey: legacyKey };
    },
    transformFilter: (filter: DalFilter): DalFilter => {
      const { currentKey, ...rest } = filter;
      return currentKey === undefined
        ? rest
        : { ...rest, legacyKey: currentKey };
    },
  },
};

function unwrap<T, E>(result: DbResult<T, E>): T {
  if (result.isErr()) throw result.error;
  return result.value.value;
}

// Not invoked: these negative proofs are checked by the package typecheck.
function bindingRequirements() {
  // @ts-expect-error Every declared model requires a binding.
  declaration.buildRuntime({});
  // @ts-expect-error Upgrade callbacks cannot replace a missing current validator.
  declaration.buildRuntime({ ROW: { upgrade: rowBinding.upgrade } });
  // @ts-expect-error Declared upgrades require their runtime callbacks.
  declaration.buildRuntime({ ROW: { discriminator: isCurrentRow } });
  declaration.buildRuntime({
    ROW: {
      discriminator: isCurrentRow,
      // @ts-expect-error Old-row validation cannot be omitted.
      upgrade: {
        transform: rowBinding.upgrade.transform,
        transformFilter: rowBinding.upgrade.transformFilter,
      },
    },
  });
  declaration.buildRuntime({
    ROW: {
      discriminator: isCurrentRow,
      // @ts-expect-error Conversion cannot be omitted.
      upgrade: {
        fromDiscriminator: isLegacyRow,
        transformFilter: rowBinding.upgrade.transformFilter,
      },
    },
  });
  declaration.buildRuntime({
    ROW: {
      discriminator: isCurrentRow,
      // @ts-expect-error Legacy filter mapping cannot be omitted.
      upgrade: {
        fromDiscriminator: isLegacyRow,
        transform: rowBinding.upgrade.transform,
      },
    },
  });
  const overridingVersion = {
    ...rowBinding,
    upgrade: { ...rowBinding.upgrade, fromVersion: 9 },
  };
  // @ts-expect-error Runtime bindings cannot override declaration-owned versions, even through a variable.
  declaration.buildRuntime({ ROW: overridingVersion });
  const overridingIndexes = {
    ...rowBinding,
    upgrade: { ...rowBinding.upgrade, fromValueIndexes: ['currentKey'] },
  };
  // @ts-expect-error Runtime bindings cannot override declaration-owned legacy indexes.
  declaration.buildRuntime({ ROW: overridingIndexes });
  const currentOnly = defineCollectionSchema('current_only').addModel<
    CurrentRow,
    typeof indexes,
    Record<never, never>
  >('ROW', { version: 2, indexes });
  currentOnly.buildRuntime({ ROW: { discriminator: isCurrentRow } });
  // @ts-expect-error No upgrade callbacks without declaration-owned upgrade metadata.
  currentOnly.buildRuntime({ ROW: rowBinding });
  const schema = declaration.buildSchema();
  // @ts-expect-error Schema discovery cannot expose runtime DAL handles.
  void schema.ROW;
  // @ts-expect-error Schema discovery cannot initialize persistence.
  void schema.initialize;
}
void bindingRequirements;

test('runtime binding validates stored rows, maps legacy indexed queries, and persists upgrades', async () => {
  const pglite = new PGlite();
  const driver = DrizzleDriver.fromDb({ db: drizzle(pglite) });
  const logger = initLogger('schema-runtime-contract');
  const runtime = declaration.buildRuntime({ ROW: rowBinding });
  const legacy = defineCollection('schema_runtime_contract')
    .addModel('ROW', {
      version: 1,
      indexes: { byLegacyKey: Index.value({ fields: ['legacyKey'] }) },
      discriminator: isLegacyRow,
    })
    .build()
    .bind(driver).models;
  try {
    await runtime.initialize(logger, driver, { createIfNotExists: true });
    unwrap(
      await legacy.ROW.insert(logger, {
        id: 'legacy-match',
        type: 'ROW',
        legacyKey: 'wanted',
      }),
    );
    unwrap(
      await legacy.ROW.insert(logger, {
        id: 'legacy-other',
        type: 'ROW',
        legacyKey: 'other',
      }),
    );
    const valid = unwrap(
      await driver.get<LegacyRow>(
        logger,
        'schema_runtime_contract',
        'legacy-match',
      ),
    );
    if (!valid) throw new Error('Legacy fixture was not persisted');
    // Named mutations of the real DAL-created row model malformed persisted payloads.
    const invalidLegacy = {
      ...valid.value,
      id: 'invalid-legacy',
      legacyKey: 42,
    };
    const invalidCurrent = {
      ...valid.value,
      id: 'invalid-current',
      version: 2,
      currentKey: 42,
    };
    unwrap(
      await driver.insert(logger, 'schema_runtime_contract', invalidLegacy),
    );
    unwrap(
      await driver.insert(logger, 'schema_runtime_contract', invalidCurrent),
    );

    const matching = unwrap(
      await runtime.bind(driver).models.ROW.find(logger, {
        filter: { currentKey: { operator: Operators.EQUAL, value: 'wanted' } },
      }),
    );
    expect(
      matching.map((row) => ({
        id: row.id,
        version: row.version,
        key: row.currentKey,
      })),
    ).toEqual([{ id: 'legacy-match', version: 2, key: 'wanted' }]);
    expect(
      unwrap(
        await runtime.bind(driver).models.ROW.get(logger, 'invalid-current'),
      ),
    ).toBeUndefined();
    const visible = unwrap(await runtime.bind(driver).models.ROW.find(logger));
    expect(visible.map((row) => row.id).sort()).toEqual([
      'legacy-match',
      'legacy-other',
    ]);

    const result = unwrap(
      await runtime
        .bind(driver)
        .models.ROW.upgrade.step(logger, { maxRows: 10, maxBytes: 1 << 20 }),
    );
    // The invalid legacy row is reported and stays; it holds completion back.
    expect(result).toMatchObject({
      state: 'in-progress',
      converted: 2,
      rejected: [{ id: 'invalid-legacy' }],
      remaining: 1,
    });
    const persisted = unwrap(
      await driver.get<CurrentRow>(
        logger,
        'schema_runtime_contract',
        'legacy-match',
      ),
    );
    expect(persisted?.value).toMatchObject({
      id: 'legacy-match',
      version: 2,
      currentKey: 'wanted',
    });
    const rejected = unwrap(
      await driver.get<LegacyRow>(
        logger,
        'schema_runtime_contract',
        'invalid-legacy',
      ),
    );
    expect(rejected?.value.version).toBe(1);
    const transaction = await driver.beginTransaction();
    try {
      const rows = unwrap(
        await runtime.bind(transaction).models.ROW.find(logger, {
          filter: {
            currentKey: { operator: Operators.EQUAL, value: 'wanted' },
          },
        }),
      );
      expect(rows.map((row) => row.id)).toEqual(['legacy-match']);
    } finally {
      await transaction.rollback();
    }
  } finally {
    await pglite.close();
  }
});
