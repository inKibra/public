import { afterAll, describe, expect, test } from 'bun:test';
import type { Logger } from '@inkibra/logger';
import { stub } from '@inkibra/test-support';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import { Index, Key } from '../declarations';
import type { DrizzleDriver } from '../drivers/drizzle-driver';

export type DriverContractTier = 'pglite' | 'postgres-container';

export type DriverContractFixture = {
  driver: DrizzleDriver;
  close: () => Promise<void>;
};

export type DriverContractHarness = {
  tier: DriverContractTier;
  create: () => Promise<DriverContractFixture>;
};

type ContractItem = ModelBase & {
  type: 'CONTRACT_ITEM';
  value: string;
};

type OracleCommand = {
  kind: 'upsert';
  id: string;
  value: string;
};

type DriverContractCase = {
  id: string;
  tiers: readonly [DriverContractTier, ...DriverContractTier[]];
  run: (
    fixture: DriverContractFixture,
    collectionName: string,
  ) => Promise<void>;
};

const logger: Logger = stub<Logger>()({
  used: {
    child: () => logger,
    debug: () => {},
    error: () => {},
    info: () => {},
    warn: () => {},
  },
  unused: { addStream: true, trace: true, fatal: true },
});

function applyOracle(
  commands: readonly OracleCommand[],
): ReadonlyMap<string, string> {
  const state = new Map<string, string>();
  for (const command of commands) state.set(command.id, command.value);
  return state;
}

function createContractCollection<TName extends string>(collectionName: TName) {
  return defineCollection(collectionName)
    .addModel('CONTRACT_ITEM', {
      version: 1,
      indexes: { byValue: Index.value({ fields: ['value'] }) },
      discriminator: discriminatorByType<ContractItem>('CONTRACT_ITEM'),
    })
    .build();
}

async function initializeContractCollection<TName extends string>(
  fixture: DriverContractFixture,
  collectionName: TName,
) {
  const collection = createContractCollection(collectionName);
  await collection.initialize(logger, fixture.driver, {
    createIfNotExists: true,
  });
  return collection.bind(fixture.driver).models;
}

const contractCases = [
  {
    id: 'camel-case partition names survive creation, strict validation, and reads',
    tiers: ['pglite', 'postgres-container'],
    run: async (fixture, collectionName) => {
      const collection = defineCollection(collectionName)
        .addPartition('valueGroup', { key: [Key.text<string>()] })
        .addModel('CONTRACT_ITEM', {
          version: 1,
          partitions: { valueGroup: ['value'] },
          indexes: {},
          discriminator: discriminatorByType<ContractItem>('CONTRACT_ITEM'),
        })
        .build();
      await collection.initialize(logger, fixture.driver, {
        createIfNotExists: true,
      });
      await collection.initialize(logger, fixture.driver, { strict: true });
      const items = collection.bind(fixture.driver).models.CONTRACT_ITEM;
      for (const [id, value] of [
        ['wanted', 'shared'],
        ['other', 'unrelated'],
      ] as const) {
        const result = await items.insert(logger, {
          id,
          type: 'CONTRACT_ITEM',
          value,
        });
        if (result.isErr()) throw result.error;
      }
      const result = await fixture.driver.findByPartition(
        logger,
        collectionName,
        'valueGroup',
        'shared',
        ['CONTRACT_ITEM'],
      );
      if (result.isErr()) throw result.error;
      expect(result.value.value.map((row) => row.id)).toEqual(['wanted']);
    },
  },
  {
    id: 'successful upsert matches the semantic oracle',
    tiers: ['pglite', 'postgres-container'],
    run: async (fixture, collectionName) => {
      const commands = [
        { kind: 'upsert', id: 'item_success', value: 'created' },
      ] as const;
      const expected = applyOracle(commands);
      const collection = await initializeContractCollection(
        fixture,
        collectionName,
      );

      const result = await collection.CONTRACT_ITEM.upsert(logger, {
        id: commands[0].id,
        type: 'CONTRACT_ITEM',
        value: commands[0].value,
      });
      if (result.isErr()) throw result.error;

      const stored = await collection.CONTRACT_ITEM.get(logger, commands[0].id);
      if (stored.isErr()) throw stored.error;
      expect(stored.value.value?.value.value).toBe(
        expected.get(commands[0].id),
      );
    },
  },
  {
    id: 'retrying the same upsert is idempotent',
    tiers: ['pglite', 'postgres-container'],
    run: async (fixture, collectionName) => {
      const commands = [
        { kind: 'upsert', id: 'item_retry', value: 'stable' },
        { kind: 'upsert', id: 'item_retry', value: 'stable' },
      ] as const;
      const expected = applyOracle(commands);
      const collection = await initializeContractCollection(
        fixture,
        collectionName,
      );

      for (const command of commands) {
        const result = await collection.CONTRACT_ITEM.upsert(logger, {
          id: command.id,
          type: 'CONTRACT_ITEM',
          value: command.value,
        });
        if (result.isErr()) throw result.error;
      }

      const stored = await collection.CONTRACT_ITEM.find(logger);
      if (stored.isErr()) throw stored.error;
      expect(stored.value.value).toHaveLength(expected.size);
      const expectedValue = expected.get('item_retry');
      if (expectedValue === undefined)
        throw new Error('Retry oracle has no expected value');
      expect(stored.value.value[0]?.value).toBe(expectedValue);
    },
  },
  {
    id: 'duplicate insert is rejected as invalid input',
    tiers: ['pglite', 'postgres-container'],
    run: async (fixture, collectionName) => {
      const collection = await initializeContractCollection(
        fixture,
        collectionName,
      );
      const item = {
        id: 'item_duplicate',
        type: 'CONTRACT_ITEM' as const,
        value: 'original',
      };

      const first = await collection.CONTRACT_ITEM.insert(logger, item);
      if (first.isErr()) throw first.error;
      const duplicate = await collection.CONTRACT_ITEM.insert(logger, item);

      expect(duplicate.isErr()).toBe(true);
      if (duplicate.isErr()) {
        expect(duplicate.error.code).toBe('DB_QUERY');
        expect(duplicate.error.data.pgCode).toBe('23505');
      }
      const stored = await collection.CONTRACT_ITEM.find(logger);
      if (stored.isErr()) throw stored.error;
      expect(stored.value.value).toHaveLength(1);
      expect(stored.value.value[0]?.value).toBe('original');
    },
  },
  {
    id: 'injected schema failure is returned without a fabricated result',
    tiers: ['pglite', 'postgres-container'],
    run: async (fixture, collectionName) => {
      const collection = await initializeContractCollection(
        fixture,
        collectionName,
      );
      await fixture.driver.executeRaw(logger, `DROP TABLE "${collectionName}"`);

      const result = await collection.CONTRACT_ITEM.get(
        logger,
        'missing_after_drop',
      );
      expect(result.isErr()).toBe(true);
    },
  },
] as const satisfies readonly DriverContractCase[];

export function runDriverContractSuite(harness: DriverContractHarness): void {
  const eligibleCases = contractCases.filter((contractCase) =>
    contractCase.tiers.some((tier) => tier === harness.tier),
  );
  type ContractCaseId = (typeof contractCases)[number]['id'];
  const executedCases = new Set<ContractCaseId>();

  describe(`driver contract: ${harness.tier}`, () => {
    for (const [index, contractCase] of eligibleCases.entries()) {
      test(contractCase.id, async () => {
        const fixture = await harness.create();
        try {
          await contractCase.run(
            fixture,
            `driver_contract_${harness.tier.replace('-', '_')}_${index}`,
          );
          executedCases.add(contractCase.id);
        } finally {
          await fixture.close();
        }
      });
    }

    afterAll(() => {
      expect(eligibleCases.length).toBeGreaterThan(0);
      for (const contractCase of eligibleCases) {
        expect(executedCases.has(contractCase.id)).toBe(true);
      }
    });
  });
}
