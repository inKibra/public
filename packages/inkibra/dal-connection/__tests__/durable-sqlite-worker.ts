import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { Result } from 'neverthrow';
import {
  isIndexedUpgradeV1,
  isIndexedUpgradeV2,
} from './durable-sqlite-worker.schemas';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import { Index, Key } from '../declarations';
import type { TypedObjectBase } from '../driver';
import { DurableSqliteDriver } from '../drivers/durable-sqlite-driver';
import { createDriverTransactionRuntime } from '../transaction-runtime';
import type { ModelPage, PageCursor } from '../pagination';
import type { DbResult } from '../db-result';
import {
  exerciseOwnerReads,
  exerciseOwnerReadViews,
} from './owner-read-contract';
import { ReadBudget } from '../read-safety';
import {
  exerciseAlfredSizedUpgrade,
  exerciseModelUpgrades,
} from './model-upgrade-contract';
type Item = TypedObjectBase & {
  name: string;
  rank: number;
  tags: string[];
  ownerId: string;
};
type MigrationItem = Item & { ruleKey?: string };
type NestedItem = ModelBase & {
  type: 'NESTED';
  providerIds?: { checkoutId?: string; sequence?: number };
  content?: string;
  flag?: boolean;
  nullable?: string | null;
  labels?: string[];
};

type BooleanItem = TypedObjectBase & {
  hasReadyWake?: boolean;
  jsonHasReadyWake?: boolean;
};

const booleanSchema = {
  name: 'boolean_filters',
  dals: [{ type: 'item', valueIndexes: ['hasReadyWake'] }],
};

const booleanBase = (
  id: string,
  fields: Pick<BooleanItem, 'hasReadyWake' | 'jsonHasReadyWake'>,
): BooleanItem => ({
  id,
  type: 'item',
  version: 1,
  created: '2026-08-27T00:00:00.000Z',
  modified: '2026-08-27T00:00:00.000Z',
  ...fields,
});

const logger = Logger.createLogger('durable-sqlite-test', {}, 'fatal');
const schema = {
  name: 'items',
  dals: [
    {
      type: 'item',
      version: 1,
      valueIndexes: ['name'],
      numericIndexes: ['rank'],
      arrayIndexes: ['tags'],
      partitions: [{ name: 'owner', valueField: 'ownerId' }],
    },
    {
      type: 'other',
      version: 1,
      valueIndexes: ['name'],
      numericIndexes: ['rank'],
      arrayIndexes: ['tags'],
      partitions: [{ name: 'owner', valueField: 'ownerId' }],
    },
  ],
};
const limitsSchema = {
  name: 'limits',
  dals: [
    {
      type: 'item',
      version: 1,
      valueIndexes: ['name'],
      numericIndexes: ['rank'],
      arrayIndexes: ['tags'],
      partitions: [{ name: 'owner', valueField: 'ownerId' }],
    },
  ],
};
const uniqueSchema = {
  name: 'unique_contract',
  indexes: [
    {
      name: 'typed_name_created_unique',
      fields: ['type', 'name', 'created'],
      unique: true,
    },
  ],
  dals: [
    { type: 'item', valueIndexes: ['name'] },
    { type: 'other', valueIndexes: ['name'] },
  ],
};

const base = (id: string, rank: number, ownerId = 'owner-1'): Item => ({
  id,
  type: 'item',
  version: 1,
  created: '2026-08-27T00:00:00.000Z',
  modified: '2026-08-27T00:00:00.000Z',
  name: id,
  rank,
  tags: ['x'],
  ownerId,
});

export type IndexedUpgradeV1 = ModelBase & {
  type: 'AUTHORIZATION';
  version: 1;
  state: 'active' | 'revoked';
};

export type IndexedUpgradeV2 = Omit<IndexedUpgradeV1, 'version'> & {
  version: 2;
  status: 'enabled' | 'disabled';
};

type PageEvent = TypedObjectBase & {
  type: 'EVENT';
  version: 1;
  group: string;
  sequence: number;
};

const pageAscending = [
  { field: 'sequence', direction: 'ASC' },
  { field: 'id', direction: 'ASC' },
] as const;
const pageDescending = [
  { field: 'sequence', direction: 'DESC' },
  { field: 'id', direction: 'DESC' },
] as const;
type PageAscending = typeof pageAscending;
type EventCursor = PageCursor<PageEvent, PageAscending>;
type PageFetch = (
  after: EventCursor | undefined,
) => Promise<DbResult<ModelPage<PageEvent, PageAscending>>>;

type PageRow = Pick<PageEvent, 'id' | 'type' | 'group' | 'sequence'>;

type MeasuredPage = {
  ids: string[];
  nextCursor: EventCursor | undefined;
  rowsRead: number;
  rowsReturned: number;
  selects: number;
  plans: string[];
};

export class DurableTestObject {
  private readonly driver: DurableSqliteDriver;
  private readonly storage: DurableObjectStorage;
  constructor(state: DurableObjectState) {
    this.storage = state.storage;
    this.driver = DurableSqliteDriver.fromStorage(state.storage);
  }
  /** A populated table whose columns change is never copied implicitly; maintenance copies it. */
  private async evolveByRebuild(
    schema: Parameters<DurableSqliteDriver['rebuildCollection']>[1],
    driver: DurableSqliteDriver = this.driver,
  ) {
    let refused = false;
    try {
      await driver.ensureCollection(logger, schema, {
        createIfNotExists: true,
        strict: true,
      });
    } catch (error) {
      refused = String(error).includes('needs a full table copy');
      if (!refused) throw error;
    }
    if (!refused)
      throw new Error(
        `${schema.name} was evolved without its explicit rebuild`,
      );
    const rebuilt = await driver.rebuildCollection(logger, schema);
    if (rebuilt.isErr()) throw rebuilt.error;
  }
  private async declaredIndexContract() {
    type Queue = ModelBase & {
      type: 'QUEUE';
      readiness: 'settled' | 'immediate';
      group: string;
      rank: number;
      label: string;
    };
    const collection = defineCollection('declared_index_contract')
      .addPartition('group_partition', { key: [Key.text()] })
      .addModel('QUEUE', {
        version: 1,
        discriminator: discriminatorByType<Queue>('QUEUE'),
        partitions: { group_partition: ['group'] },
        indexes: {
          byReadinessId: Index.value({ fields: ['readiness', 'id'] }),
          byGroupRankId: Index.value({ fields: ['group', 'rank', 'id'] }),
          byLabelId: Index.value({ fields: ['label', 'id'] }),
        },
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    await collection.initialize(logger, driver, { createIfNotExists: true });
    await collection.initialize(logger, this.driver);
    const rows = collection.bind(driver).models.QUEUE;
    this.storage.sql.exec(`
      INSERT INTO declared_index_contract (id, type, version, created, modified, data)
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 2000)
      SELECT 'history-' || x, 'QUEUE', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        json_object('readiness', 'settled', 'group', 'history', 'rank', x, 'label', 'old')
      FROM n
    `);
    for (const rank of [1, 2, 3]) {
      const inserted = await rows.insert(logger, {
        id: `active-${rank}`,
        type: 'QUEUE',
        readiness: 'immediate',
        group: 'active',
        rank,
        label: rank === 2 ? "x' OR 1=1 --" : 'plain',
      });
      if (inserted.isErr()) throw inserted.error;
    }
    const bounded = async <T>(work: () => Promise<DbResult<T>>) => {
      const budget = new ReadBudget({
        rowsRead: 16,
        returnedBytes: 16_384,
        maxPageSize: 100,
      });
      const result = await budget.run(work);
      if (result.isErr()) throw result.error;
      return { value: result.value.value, rowsRead: budget.usage.rowsRead };
    };
    const ready = {
      filter: { readiness: { operator: Operators.EQUAL, value: 'immediate' } },
      orderBy: { field: 'id', direction: 'ASC' },
      limit: 1,
    } as const;
    const first = await bounded(() =>
      rows.select(logger, { ...ready, fields: ['id'] }),
    );
    const overridden = await bounded(() =>
      collection.bind(this.driver).models.QUEUE.select(logger, {
        ...ready,
        fields: ['id'],
        sqliteIndexSelection: 'declared',
      }),
    );
    const ranged = await bounded(() =>
      rows.find(logger, {
        filter: {
          $and: [
            { group: { operator: Operators.EQUAL, value: 'active' } },
            { rank: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 2 } },
          ],
        },
        orderBy: [
          { field: 'rank', direction: 'DESC' },
          { field: 'id', direction: 'DESC' },
        ],
      }),
    );
    const quoted = await bounded(() =>
      rows.find(logger, {
        filter: { label: { operator: Operators.EQUAL, value: "x' OR 1=1 --" } },
      }),
    );
    const count = await bounded(() =>
      rows.count(logger, { filter: ready.filter }),
    );
    const pageQuery = {
      filter: { group: { operator: Operators.EQUAL, value: 'active' } },
      orderBy: [
        { field: 'rank', direction: 'ASC' },
        { field: 'id', direction: 'ASC' },
      ],
      page: { size: 2 },
    } as const;
    const pageOne = await bounded(() => rows.findPage(logger, pageQuery));
    const pageTwo = await bounded(() =>
      rows.findPage(logger, {
        ...pageQuery,
        page: { size: 2, after: pageOne.value.nextCursor },
      }),
    );
    // The narrowing filter selects (group, rank, id); refinements, including
    // operators a declared path cannot seek, only test the selected rows.
    const refined = await bounded(() =>
      rows.find(logger, {
        filter: { group: { operator: Operators.EQUAL, value: 'active' } },
        refine: {
          label: { operator: Operators.NOT_EQUAL, value: "x' OR 1=1 --" },
          rank: { operator: Operators.LESS_THAN_OR_EQUAL, value: 3 },
        },
        orderBy: [
          { field: 'rank', direction: 'ASC' },
          { field: 'id', direction: 'ASC' },
        ],
        sqliteIndexSelection: 'declared',
      }),
    );
    const alternatives = {
      filter: {
        $or: [
          { id: { operator: Operators.EQUAL, value: 'active-1' } },
          { id: { operator: Operators.EQUAL, value: 'active-2' } },
        ],
      },
      orderBy: { field: 'id', direction: 'ASC' },
    } as const;
    const defaultOrResult = await rows.find(logger, alternatives);
    if (defaultOrResult.isErr()) throw defaultOrResult.error;
    const defaultOr = defaultOrResult.value.value;
    const strictOr = await rows.find(logger, {
      ...alternatives,
      sqliteIndexSelection: 'declared',
    });
    const optimizer = await rows.find(logger, {
      ...alternatives,
      sqliteIndexSelection: 'optimizer',
    });
    if (optimizer.isErr()) throw optimizer.error;
    const membership = {
      filter: {
        id: { operator: Operators.IN, values: ['active-1', 'active-3'] },
      },
      orderBy: { field: 'id', direction: 'ASC' },
    } as const;
    const defaultInResult = await rows.find(logger, membership);
    if (defaultInResult.isErr()) throw defaultInResult.error;
    const defaultIn = defaultInResult.value.value;
    const strictIn = await rows.find(logger, {
      ...membership,
      sqliteIndexSelection: 'declared',
    });
    const rankTwo = {
      filter: { rank: { operator: Operators.EQUAL, value: 2 } },
    } as const;
    const defaultWrongPrefixResult = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      rankTwo,
    );
    if (defaultWrongPrefixResult.isErr()) throw defaultWrongPrefixResult.error;
    const defaultWrongPrefix = defaultWrongPrefixResult.value.value;
    const strictWrongPrefix = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        ...rankTwo,
        sqliteIndexSelection: 'declared',
      },
    );
    const separate = {
      filter: {
        group: { operator: Operators.EQUAL, value: 'active' },
        label: { operator: Operators.EQUAL, value: 'plain' },
      },
      orderBy: { field: 'id', direction: 'ASC' },
    } as const;
    const defaultSeparatePathsResult = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      separate,
    );
    if (defaultSeparatePathsResult.isErr())
      throw defaultSeparatePathsResult.error;
    const defaultSeparatePaths = defaultSeparatePathsResult.value.value;
    const strictSeparatePaths = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        ...separate,
        sqliteIndexSelection: 'declared',
      },
    );
    const mismatchedOrder = {
      filter: { group: { operator: Operators.EQUAL, value: 'active' } },
      orderBy: [
        { field: 'rank', direction: 'ASC' },
        { field: 'id', direction: 'DESC' },
      ],
    } as const;
    const defaultWrongOrderResult = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      mismatchedOrder,
    );
    if (defaultWrongOrderResult.isErr()) throw defaultWrongOrderResult.error;
    const defaultWrongOrder = defaultWrongOrderResult.value.value;
    const strictWrongOrder = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        ...mismatchedOrder,
        sqliteIndexSelection: 'declared',
      },
    );
    const modelListing = {
      orderBy: { field: 'id', direction: 'ASC' },
      limit: 3,
    } as const;
    const defaultListing = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      modelListing,
    );
    if (defaultListing.isErr()) throw defaultListing.error;
    const strictListing = await driver.find<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        ...modelListing,
        sqliteIndexSelection: 'declared',
      },
    );
    const groups = { filter: ready.filter };
    const defaultGroupCountResult = await driver.aggregate<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        query: groups,
        aggregate: { operation: 'groupCount', field: 'group' },
      },
    );
    if (defaultGroupCountResult.isErr()) throw defaultGroupCountResult.error;
    const defaultGroupCount = defaultGroupCountResult.value.value;
    const strictGroupCount = await driver.aggregate<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        query: { ...groups, sqliteIndexSelection: 'declared' },
        aggregate: { operation: 'groupCount', field: 'group' },
      },
    );
    // Range and sum walk (group, rank, id), the path ordering by rank takes:
    // range seeks each end, so 2,000 history rows cost two index entries.
    const inGroup = (group: string) =>
      ({
        filter: { group: { operator: Operators.EQUAL, value: group } },
        field: 'rank',
        sqliteIndexSelection: 'declared',
      }) as const;
    const activeRange = await bounded(() =>
      rows.range(logger, inGroup('active')),
    );
    const historyRange = await bounded(() =>
      rows.range(logger, inGroup('history')),
    );
    const emptyRange = await bounded(() =>
      rows.range(logger, inGroup('nobody')),
    );
    const activeSum = await bounded(() => rows.sum(logger, inGroup('active')));
    const emptySum = await bounded(() => rows.sum(logger, inGroup('nobody')));
    // (readiness, id) cannot order by rank after the readiness equality.
    const uncoveredRange = await driver.aggregate<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        query: { ...groups, sqliteIndexSelection: 'declared' },
        aggregate: { operation: 'range', field: 'rank' },
      },
    );
    const uncoveredSum = await driver.aggregate<Queue>(
      logger,
      'declared_index_contract',
      'QUEUE',
      {
        query: { ...groups, sqliteIndexSelection: 'declared' },
        aggregate: { operation: 'sum', field: 'rank' },
      },
    );
    const defaultPartitionResult = await driver.findByPartition<Queue>(
      logger,
      'declared_index_contract',
      'group_partition',
      'active',
      ['QUEUE'],
    );
    if (defaultPartitionResult.isErr()) throw defaultPartitionResult.error;
    const defaultPartition = defaultPartitionResult.value.value;
    const strictPartition = await driver.findByPartition<Queue>(
      logger,
      'declared_index_contract',
      'group_partition',
      'active',
      ['QUEUE'],
      { sqliteIndexSelection: 'declared' },
    );
    this.storage.sql.exec('ANALYZE');
    const analyzed = await bounded(() =>
      rows.select(logger, { ...ready, fields: ['id'] }),
    );
    this.storage.sql.exec(
      `UPDATE declared_index_contract SET data = json_set(data, '$.readiness', 'settled')`,
    );
    this.storage.sql.exec('ANALYZE');
    const empty = await bounded(() =>
      rows.select(logger, { ...ready, fields: ['id'] }),
    );
    this.storage.sql.exec(
      'DROP INDEX declared_index_contract_QUEUE_byReadinessId',
    );
    const missingIndex = await rows.select(logger, {
      ...ready,
      fields: ['id'],
      sqliteIndexSelection: 'declared',
    });
    return Response.json({
      first,
      overridden,
      ranged: {
        ids: ranged.value.map((row) => row.id),
        rowsRead: ranged.rowsRead,
      },
      quoted: quoted.value.map((row) => row.id),
      refined: {
        ids: refined.value.map((row) => row.id),
        rowsRead: refined.rowsRead,
      },
      count: count.value,
      pages: [...pageOne.value.items, ...pageTwo.value.items].map(
        (row) => row.id,
      ),
      defaultOr: defaultOr.map((row) => row.id),
      strictOr: strictOr.isErr()
        ? strictOr.error.data.kind
        : 'unexpected-success',
      optimizer: optimizer.value.value.map((row) => row.id),
      defaultIn: defaultIn.map((row) => row.id),
      strictIn: strictIn.isErr()
        ? strictIn.error.data.kind
        : 'unexpected-success',
      defaultWrongPrefix: defaultWrongPrefix.map((row) => row.id).sort(),
      strictWrongPrefix: strictWrongPrefix.isErr()
        ? strictWrongPrefix.error.data.kind
        : 'unexpected-success',
      defaultSeparatePaths: defaultSeparatePaths.map((row) => row.id),
      strictSeparatePaths: strictSeparatePaths.isErr()
        ? strictSeparatePaths.error.data.kind
        : 'unexpected-success',
      defaultWrongOrder: defaultWrongOrder.map((row) => row.id),
      strictWrongOrder: strictWrongOrder.isErr()
        ? strictWrongOrder.error.data.kind
        : 'unexpected-success',
      defaultListing: defaultListing.value.value.map((row) => row.id),
      strictListing: strictListing.isErr()
        ? strictListing.error.data.kind
        : 'unexpected-success',
      defaultGroupCount: defaultGroupCount,
      strictGroupCount: strictGroupCount.isErr()
        ? strictGroupCount.error.data.kind
        : 'unexpected-success',
      activeRange,
      historyRange,
      emptyRange,
      activeSum,
      emptySum,
      uncoveredRange: uncoveredRange.isErr()
        ? uncoveredRange.error.data.kind
        : 'unexpected-success',
      uncoveredSum: uncoveredSum.isErr()
        ? uncoveredSum.error.data.kind
        : 'unexpected-success',
      defaultPartition: defaultPartition.map((row) => row.id).sort(),
      strictPartition: strictPartition.isErr()
        ? strictPartition.error.data.kind
        : 'unexpected-success',
      analyzed,
      empty,
      missingIndex: missingIndex.isErr()
        ? missingIndex.error.data.kind
        : 'unexpected-success',
    });
  }
  private async declaredIndexViewsContract() {
    type Revision = ModelBase & { type: 'REV'; owner: string; state: string };
    const collection = defineCollection('declared_index_views', {
      versioned: true,
    })
      .addModel('REV', {
        version: 1,
        discriminator: discriminatorByType<Revision>('REV'),
        indexes: {
          byOwnerStateId: Index.value({ fields: ['owner', 'state', 'id'] }),
        },
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    await collection.initialize(logger, driver, { createIfNotExists: true });
    const rows = collection.bind(driver).models.REV;
    const inserted = await rows.insert(logger, {
      id: 'retained',
      type: 'REV',
      owner: 'a',
      state: 'before',
    });
    if (inserted.isErr()) throw inserted.error;
    const opened = await driver.openBranch();
    if (opened.isErr()) throw opened.error;
    const branch = opened.value.value;
    try {
      const checkpoint = await branch.checkpoint();
      if (checkpoint.isErr()) throw checkpoint.error;
      for (let revision = 0; revision < 40; revision++) {
        const updated = await rows.upsert(logger, {
          id: 'retained',
          type: 'REV',
          owner: 'a',
          state: 'after',
        });
        if (updated.isErr()) throw updated.error;
      }
      const query = {
        filter: {
          owner: { operator: Operators.EQUAL, value: 'a' },
          state: { operator: Operators.EQUAL, value: 'before' },
        },
        fields: ['id', 'state'],
      } as const;
      const budget = new ReadBudget({
        rowsRead: 8,
        returnedBytes: 4096,
        maxPageSize: 100,
      });
      const current = await budget.run(() => rows.select(logger, query));
      const pinned = await collection
        .bind(checkpoint.value.value.source)
        .models.REV.select(logger, query);
      if (current.isErr()) throw current.error;
      if (pinned.isErr()) throw pinned.error;
      const tx = await driver.beginTransaction();
      try {
        const selected = await collection.bind(tx).models.REV.select(logger, {
          ...query,
          filter: {
            ...query.filter,
            state: { operator: Operators.EQUAL, value: 'after' },
          },
        });
        if (selected.isErr()) throw selected.error;
        return Response.json({
          current: current.value.value,
          currentRowsRead: budget.usage.rowsRead,
          pinned: pinned.value.value,
          transaction: selected.value.value,
        });
      } finally {
        await tx.rollback();
      }
    } finally {
      await branch.retire();
    }
  }
  private async presenceIndexContract() {
    type Record = ModelBase & {
      type: 'PRESENCE';
      owner: string;
      payload?: string | null;
    };
    const collection = defineCollection('presence_contract', {
      versioned: true,
    })
      .addModel('PRESENCE', {
        version: 1,
        discriminator: discriminatorByType<Record>('PRESENCE'),
        indexes: {
          pending: Index.presence({
            fields: ['owner', 'payload', 'id'],
            field: 'payload',
          }),
        },
      })
      .build();
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    const records = collection.bind(this.driver).models.PRESENCE;
    for (const value of [
      { id: 'absent', owner: 'a' },
      { id: 'null', owner: 'a', payload: null },
      { id: 'empty', owner: 'a', payload: '' },
      { id: 'foreign', owner: 'b' },
      ...Array.from({ length: 250 }, (_, i) => ({
        id: `filled-${i}`,
        owner: 'a',
        payload: 'x'.repeat(4096),
      })),
    ]) {
      const inserted = await records.insert(logger, {
        ...value,
        type: 'PRESENCE',
      });
      if (inserted.isErr()) throw inserted.error;
    }
    const query = {
      filter: {
        owner: { operator: Operators.EQUAL, value: 'a' },
        payload: { operator: Operators.IS_NULL },
      },
      orderBy: [{ field: 'id', direction: 'ASC' }],
      page: { size: 1 },
    } as const;
    const first = await records.findPage(logger, query);
    if (first.isErr()) throw first.error;
    const second = await records.findPage(logger, {
      ...query,
      page: { size: 1, after: first.value.value.nextCursor },
    });
    if (second.isErr()) throw second.error;
    const updated = await records.upsert(logger, {
      id: 'absent',
      type: 'PRESENCE',
      owner: 'a',
      payload: 'now present',
    });
    if (updated.isErr()) throw updated.error;
    const current = await records.findPage(logger, {
      ...query,
      page: { size: 10 },
    });
    if (current.isErr()) throw current.error;
    // Reopening validates the expression index, including its head-only sibling.
    await collection.initialize(
      logger,
      DurableSqliteDriver.fromStorage(this.storage),
    );
    return Response.json({
      first: first.value.value.items.map((row) => row.id),
      second: second.value.value.items.map((row) => row.id),
      current: current.value.value.items.map((row) => row.id),
    });
  }
  private async readBudgetContract() {
    await this.driver.ensureCollection(logger, limitsSchema, {
      createIfNotExists: true,
    });
    const inserted = await this.driver.insertMany(
      logger,
      'limits',
      Array.from({ length: 150 }, (_, index) => base(`budget-${index}`, index)),
    );
    if (inserted.isErr()) throw new Error(inserted.error.message);
    const nullPage = await this.driver.find<Item>(logger, 'limits', 'item', {
      limit: null,
    });
    const unlimited = await this.driver.find<Item>(logger, 'limits', 'item', {
      limit: Infinity,
    });
    const oversized = await this.driver.find<Item>(logger, 'limits', 'item', {
      limit: 10_001,
    });
    let triggers = 0;
    const budget = new ReadBudget(
      { rowsRead: 110, returnedBytes: 1_000_000, maxPageSize: 1000 },
      () => {
        triggers++;
      },
    );
    const scan = await budget.run(async () => {
      const first = await this.driver.find<Item>(logger, 'limits', 'item', {
        limit: 75,
      });
      const tx = await this.driver.beginTransaction();
      const changed = await tx.insert(
        logger,
        'limits',
        base('rolled-back-budget', 151),
      );
      if (changed.isErr()) throw new Error(changed.error.message);
      const second = await tx.find<Item>(logger, 'limits', 'item', {
        limit: 75,
      });
      const subsequent = await tx.get<Item>(logger, 'limits', 'budget-0');
      await tx.rollback();
      return {
        firstPage: first.isOk() ? first.value.value.length : first.error,
        scanFailure: second.isErr()
          ? second.error.data.kind
          : 'unexpected-success',
        subsequentFailure: subsequent.isErr()
          ? subsequent.error.data.kind
          : 'unexpected-success',
      };
    });
    const byteResult = await new ReadBudget({
      rowsRead: 1000,
      returnedBytes: 1,
      maxPageSize: 1000,
    }).run(() => this.driver.get<Item>(logger, 'limits', 'budget-0'));
    // Removal reads a row's identity, never its payload (#1452): a row whose
    // full read is over budget can still be deleted.
    const removedUnderBudget = await new ReadBudget({
      rowsRead: 1000,
      returnedBytes: 120,
      maxPageSize: 1000,
    }).run(() => this.driver.remove(logger, 'limits', 'budget-1'));
    const afterRemoval = await this.driver.get<Item>(
      logger,
      'limits',
      'budget-1',
    );
    const rolledBack = await this.driver.get<Item>(
      logger,
      'limits',
      'rolled-back-budget',
    );
    return Response.json({
      nullCount: nullPage.isOk() ? nullPage.value.value.length : nullPage.error,
      unlimitedCount: unlimited.isOk()
        ? unlimited.value.value.length
        : unlimited.error,
      oversized: oversized.isErr()
        ? oversized.error.data.kind
        : 'unexpected-success',
      ...scan,
      byteFailure: byteResult.isErr()
        ? byteResult.error.data.kind
        : 'unexpected-success',
      triggers,
      rolledBack: rolledBack.isOk() && rolledBack.value.value === undefined,
      removedUnderBudget: removedUnderBudget.isOk()
        ? removedUnderBudget.value.value.removed
        : removedUnderBudget.error.data.kind,
      removed: afterRemoval.isOk() && afterRemoval.value.value === undefined,
    });
  }
  private async setupFailureContract() {
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    const runtime = createDriverTransactionRuntime({
      driver: this.driver,
      logger,
      participant: () => {
        throw new Error('setup-failure-sentinel');
      },
    });
    let setupFailed = false;
    try {
      await runtime.begin({ mode: 'commit' });
    } catch (error) {
      setupFailed =
        error instanceof Error && error.message === 'setup-failure-sentinel';
    }
    const successor = await this.driver.beginTransaction();
    const inserted = await successor.insert(
      logger,
      'items',
      base('setup-successor', 8),
    );
    const committed = await successor.commit();
    const visible = await this.driver.get<Item>(
      logger,
      'items',
      'setup-successor',
    );
    return Response.json({
      setupFailed,
      successorReleased:
        inserted.isOk() &&
        committed.isOk() &&
        visible.isOk() &&
        visible.value.value?.value.id === 'setup-successor',
    });
  }
  private async acquisitionFailureContract() {
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    let failNext = true;
    const faultyStorage = new Proxy(this.storage, {
      get: (target, property) => {
        if (property === 'transaction' && failNext) {
          failNext = false;
          return async () => {
            throw new Error('acquisition-failure-sentinel');
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const faultyDriver = DurableSqliteDriver.fromStorage(faultyStorage);
    await faultyDriver.ensureCollection(logger, schema, { strict: true });
    let acquisitionFailed = false;
    try {
      await faultyDriver.beginTransaction();
    } catch (error) {
      acquisitionFailed =
        error instanceof Error &&
        error.message === 'acquisition-failure-sentinel';
    }
    const successor = await faultyDriver.beginTransaction();
    const inserted = await successor.insert(
      logger,
      'items',
      base('acquisition-successor', 9),
    );
    const committed = await successor.commit();
    const visible = await faultyDriver.get<Item>(
      logger,
      'items',
      'acquisition-successor',
    );
    return Response.json({
      acquisitionFailed,
      successorReleased:
        inserted.isOk() &&
        committed.isOk() &&
        visible.isOk() &&
        visible.value.value?.value.id === 'acquisition-successor',
    });
  }

  private async rollbackQueueContract() {
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    const active = await this.driver.beginTransaction();
    const successorPromise = this.driver.beginTransaction();
    const rollback = await active.rollback();
    const successor = await successorPromise;
    const inserted = await successor.insert(
      logger,
      'items',
      base('rollback-successor', 10),
    );
    const committed = await successor.commit();
    const visible = await this.driver.get<Item>(
      logger,
      'items',
      'rollback-successor',
    );
    return Response.json({
      rollbackReleased: rollback.isOk(),
      successorReleased:
        inserted.isOk() &&
        committed.isOk() &&
        visible.isOk() &&
        visible.value.value?.value.id === 'rollback-successor',
    });
  }
  private async deferredTransactionContract() {
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    await this.driver.ensureCollection(logger, limitsSchema, {
      createIfNotExists: true,
      strict: true,
    });
    await this.driver.insert(logger, 'items', base('deferred-existing', 1));
    this.storage.sql.exec('DROP TABLE limits');

    const rollbackTx = await this.driver.beginTransaction();
    const staged = await rollbackTx.insert(
      logger,
      'items',
      base('deferred-rollback', 2),
    );
    const readYourWrites = await rollbackTx.get<Item>(
      logger,
      'items',
      'deferred-rollback',
    );
    const rollback = await rollbackTx.rollback();
    const outsideAfterRollback = await this.driver.get(
      logger,
      'items',
      'deferred-rollback',
    );

    const commitTx = await this.driver.beginTransaction();
    const committedInsert = await commitTx.insert(
      logger,
      'items',
      base('deferred-commit', 3),
    );
    const commit = await commitTx.commit();
    const committed = await this.driver.get(logger, 'items', 'deferred-commit');

    return Response.json({
      readYourWrites:
        staged.isOk() &&
        readYourWrites.isOk() &&
        readYourWrites.value.value?.value.id === 'deferred-rollback',
      rolledBack:
        rollback.isOk() &&
        outsideAfterRollback.isOk() &&
        outsideAfterRollback.value.value === undefined,
      unrelatedCollectionIgnored: committedInsert.isOk() && commit.isOk(),
      committed:
        commit.isOk() &&
        committed.isOk() &&
        committed.value.value?.value.id === 'deferred-commit',
    });
  }
  private async booleanFilterContract() {
    await this.driver.ensureCollection(logger, booleanSchema, {
      createIfNotExists: true,
      strict: true,
    });
    for (const row of [
      booleanBase('indexed-true-json-false', {
        hasReadyWake: true,
        jsonHasReadyWake: false,
      }),
      booleanBase('indexed-false-json-true', {
        hasReadyWake: false,
        jsonHasReadyWake: true,
      }),
      booleanBase('indexed-absent-json-absent', {}),
    ]) {
      const inserted = await this.driver.insert(
        logger,
        booleanSchema.name,
        row,
      );
      if (inserted.isErr()) {
        return Response.json(
          { error: inserted.error.message },
          { status: 500 },
        );
      }
    }

    const matches = [
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: { hasReadyWake: { operator: Operators.EQUAL, value: true } },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: { hasReadyWake: { operator: Operators.EQUAL, value: false } },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          hasReadyWake: { operator: Operators.NOT_EQUAL, value: true },
        },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          hasReadyWake: { operator: Operators.NOT_EQUAL, value: false },
        },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          jsonHasReadyWake: { operator: Operators.EQUAL, value: true },
        },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          jsonHasReadyWake: { operator: Operators.EQUAL, value: false },
        },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          jsonHasReadyWake: { operator: Operators.NOT_EQUAL, value: true },
        },
      }),
      await this.driver.find<BooleanItem>(logger, booleanSchema.name, 'item', {
        filter: {
          jsonHasReadyWake: { operator: Operators.NOT_EQUAL, value: false },
        },
      }),
    ].map((result) => result.map(({ value }) => value.map((row) => row.id)));
    const combined = Result.combine(matches);
    if (combined.isErr()) {
      return Response.json({ error: combined.error.message }, { status: 500 });
    }
    const [
      indexedEqualTrue,
      indexedEqualFalse,
      indexedNotEqualTrue,
      indexedNotEqualFalse,
      jsonEqualTrue,
      jsonEqualFalse,
      jsonNotEqualTrue,
      jsonNotEqualFalse,
    ] = combined.value;
    return Response.json({
      indexed: {
        equalTrue: indexedEqualTrue,
        equalFalse: indexedEqualFalse,
        notEqualTrue: indexedNotEqualTrue,
        notEqualFalse: indexedNotEqualFalse,
      },
      json: {
        equalTrue: jsonEqualTrue,
        equalFalse: jsonEqualFalse,
        notEqualTrue: jsonNotEqualTrue,
        notEqualFalse: jsonNotEqualFalse,
      },
    });
  }
  private async schemaMigrationContract() {
    const collection = 'legacy_migration';
    const failureCollection = 'legacy_migration_failure';
    const migrationSchema = {
      name: collection,
      indexes: [
        { name: 'rule_key_unique', fields: ['type', 'ruleKey'], unique: true },
      ],
      dals: [
        {
          type: 'item',
          numericIndexes: ['rank'],
          valueIndexes: ['ruleKey'],
          partitions: [{ name: 'owner', valueField: 'ownerId' }],
        },
        {
          type: 'other',
          numericIndexes: ['rank'],
          valueIndexes: ['ruleKey'],
          partitions: [{ name: 'owner', valueField: 'ownerId' }],
        },
      ],
    };
    await this.storage.put('migration-marker', 'retained');
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS "${collection}" ("id" TEXT PRIMARY KEY NOT NULL, "type" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 0, "created" TEXT NOT NULL, "modified" TEXT NOT NULL, "deleted" TEXT, "data" TEXT NOT NULL, "cas" INTEGER NOT NULL DEFAULT 1, "val_rank" REAL GENERATED ALWAYS AS (CASE WHEN "type" = 'item' THEN json_extract("data", '$.rank') END) STORED)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS "${collection}_val_rulekey_idx" ON "${collection}" ("type", "val_rulekey")`,
    );
    this.storage.sql.exec(
      `CREATE UNIQUE INDEX IF NOT EXISTS legacy_live_name
       ON ${collection}(type, json_extract(data, '$.name')) WHERE deleted IS NULL`,
    );
    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS _dal_cas (
        collection TEXT NOT NULL, id TEXT NOT NULL, cas INTEGER NOT NULL,
        created TEXT NOT NULL, PRIMARY KEY (collection, id)
      )`,
    );
    const seeded = this.storage.sql
      .exec(`SELECT COUNT(*) AS count FROM ${collection}`)
      .toArray();
    if (Number(seeded[0]?.count ?? 0) === 0) {
      this.storage.sql.exec(
        `INSERT INTO ${collection}
         (id, type, version, created, modified, deleted, data, cas)
         VALUES
         ('legacy-live', 'item', 3, '2026-01-01T00:00:00.000Z',
          '2026-01-02T00:00:00.000Z', NULL,
          '{"name":"legacy-live","rank":7,"ruleKey":"alpha","ownerId":"owner-a","tags":["raw"]}', 4),
         ('legacy-deleted', 'item', 2, '2026-01-03T00:00:00.000Z',
          '2026-01-04T00:00:00.000Z', '2026-01-05T00:00:00.000Z',
          '{"name":"legacy-deleted","rank":8,"ruleKey":"beta","ownerId":"owner-a","tags":["gone"]}', 6),
         ('legacy-other', 'other', 1, '2026-01-07T00:00:00.000Z',
          '2026-01-07T00:00:00.000Z', NULL,
          '{"name":"legacy-other","rank":9,"ruleKey":"gamma","ownerId":"owner-b","tags":["other"]}', 1)`,
      );
      this.storage.sql.exec(
        `INSERT OR REPLACE INTO _dal_cas ("collection", "id", "cas", "created")
         VALUES ('${collection}', 'allocator-deleted', 9, '2026-01-06T00:00:00.000Z')`,
      );
    }
    const beforeDdl = this.storage.sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = '${collection}' AND sql IS NOT NULL ORDER BY type, name`,
      )
      .toArray();
    const beforeRows = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${collection} ORDER BY id`,
      )
      .toArray();
    const legacyValueIndexInfoBefore = this.storage.sql
      .exec(`PRAGMA index_info("${collection}_val_rulekey_idx")`)
      .toArray();
    const legacyValueIndexExpression = legacyValueIndexInfoBefore.find(
      (row) => row.seqno === 1,
    );
    const legacyValueIndexWasExpression =
      legacyValueIndexExpression?.cid === -2 &&
      legacyValueIndexExpression.name === null;
    await this.evolveByRebuild(migrationSchema);
    const reopenedDriver = DurableSqliteDriver.fromStorage(this.storage);
    await reopenedDriver.ensureCollection(logger, migrationSchema, {
      createIfNotExists: true,
      strict: true,
    });
    const legacyValueIndexInfoAfter = this.storage.sql
      .exec(`PRAGMA index_info("${collection}_val_rulekey_idx")`)
      .toArray();
    const migrationMarker = await this.storage.get<string>('migration-marker');
    const live = await reopenedDriver.get<MigrationItem>(
      logger,
      collection,
      'legacy-live',
    );
    const originalRowsAfter = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${collection} WHERE id IN ('legacy-deleted', 'legacy-live', 'legacy-other')
       ORDER BY id`,
      )
      .toArray();
    const partialDuplicate = await reopenedDriver.insert(logger, collection, {
      ...base('partial-duplicate', 7),
      name: 'legacy-live',
      ruleKey: 'new-key',
    });
    const newUniqueDuplicate = await reopenedDriver.insert(logger, collection, {
      ...base('unique-duplicate', 7),
      name: 'distinct-name',
      ruleKey: 'alpha',
    });
    const deleted = await reopenedDriver.get<MigrationItem>(
      logger,
      collection,
      'legacy-deleted',
    );
    const queried = await reopenedDriver.find<MigrationItem>(
      logger,
      collection,
      'item',
      {
        filter: { rank: { operator: Operators.EQUAL, value: 7 } },
      },
    );
    const otherQueried = await reopenedDriver.find<MigrationItem>(
      logger,
      collection,
      'other',
      {
        filter: { rank: { operator: Operators.EQUAL, value: 9 } },
      },
    );
    const ruleKeyQueried = await reopenedDriver.find<MigrationItem>(
      logger,
      collection,
      'item',
      {
        filter: { ruleKey: { operator: Operators.EQUAL, value: 'alpha' } },
      },
    );
    const allocatorInsert = await reopenedDriver.insert(
      logger,
      collection,
      base('allocator-deleted', 11),
    );
    const destructiveBeforeDdl = this.storage.sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = '${collection}'
       AND sql IS NOT NULL ORDER BY type, name`,
      )
      .toArray();
    const destructiveBeforeRows = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${collection} ORDER BY id`,
      )
      .toArray();
    const destructiveBeforeMarker = this.storage.sql
      .exec(
        `SELECT collection, version, definition FROM _dal_schema WHERE collection = '${collection}'`,
      )
      .toArray();
    const destructiveSchema = {
      name: collection,
      dals: [
        {
          type: 'item',
          numericIndexes: ['rank'],
          partitions: [{ name: 'owner', valueField: 'ownerId' }],
        },
        {
          type: 'other',
          numericIndexes: ['rank'],
          partitions: [{ name: 'owner', valueField: 'ownerId' }],
        },
      ],
    };
    let destructiveChangeRejected = false;
    try {
      await reopenedDriver.ensureCollection(logger, destructiveSchema, {
        createIfNotExists: true,
        strict: true,
      });
    } catch (error) {
      destructiveChangeRejected = /remove|drop|destructive|generated/i.test(
        error instanceof Error ? error.message : String(error),
      );
    }
    const destructiveAfterDdl = this.storage.sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master WHERE tbl_name = '${collection}'
       AND sql IS NOT NULL ORDER BY type, name`,
      )
      .toArray();
    const destructiveAfterRows = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${collection} ORDER BY id`,
      )
      .toArray();
    const destructiveAfterMarker = this.storage.sql
      .exec(
        `SELECT collection, version, definition FROM _dal_schema WHERE collection = '${collection}'`,
      )
      .toArray();
    const columns = this.storage.sql
      .exec(`PRAGMA table_xinfo(${collection})`)
      .toArray();
    const migratedDdl = this.storage.sql
      .exec(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = '${collection}'`,
      )
      .toArray();

    this.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS "${failureCollection}" ("id" TEXT PRIMARY KEY NOT NULL, "type" TEXT NOT NULL, "version" INTEGER NOT NULL DEFAULT 0, "created" TEXT NOT NULL, "modified" TEXT NOT NULL, "deleted" TEXT, "data" TEXT NOT NULL, "cas" INTEGER NOT NULL DEFAULT 1, "val_rank" REAL GENERATED ALWAYS AS (CASE WHEN "type" = 'item' THEN json_extract("data", '$.rank') END) STORED)`,
    );
    const marker = this.storage.sql
      .exec(
        `SELECT collection, version, definition FROM _dal_schema
       WHERE collection = '${collection}'`,
      )
      .toArray();
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS ${failureCollection}_type_version_created_idx ON ${failureCollection}(type, version, created)`,
    );
    this.storage.sql.exec(
      `CREATE INDEX IF NOT EXISTS ${failureCollection}_val_rank_idx ON ${failureCollection}(type, val_rank)`,
    );
    this.storage.sql.exec(
      `INSERT OR IGNORE INTO ${failureCollection}
       (id, type, version, created, modified, deleted, data, cas) VALUES
       ('failure-a', 'item', 1, '2026-01-01', '2026-01-01', NULL,
        '{"name":"same","rank":1,"ruleKey":"duplicate"}', 1),
       ('failure-b', 'item', 1, '2026-01-02', '2026-01-02', NULL,
        '{"name":"same","rank":2,"ruleKey":"duplicate"}', 1)`,
    );
    const failureBeforeDdl = this.storage.sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = '${failureCollection}' AND sql IS NOT NULL ORDER BY type, name`,
      )
      .toArray();
    const failureBeforeRows = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${failureCollection} ORDER BY id`,
      )
      .toArray();
    const failureSchema = {
      name: failureCollection,
      indexes: [
        {
          name: 'failure_rule_unique',
          fields: ['type', 'ruleKey'],
          unique: true,
        },
      ],
      dals: [
        { type: 'item', numericIndexes: ['rank'], valueIndexes: ['ruleKey'] },
      ],
    };
    const failureBeforeCas = this.storage.sql
      .exec(
        `SELECT collection, id, cas, created FROM _dal_cas
       WHERE collection = '${failureCollection}' ORDER BY id`,
      )
      .toArray();
    const failureBeforeMarker = this.storage.sql
      .exec(
        `SELECT collection, version, definition FROM _dal_schema
       WHERE collection = '${failureCollection}'`,
      )
      .toArray();
    let failed = false;
    let failureMessage = '';
    let failureCauseMessage = '';
    try {
      // Copying the populated table is explicit maintenance; its failure must roll back whole.
      const rebuilt = await this.driver.rebuildCollection(
        logger,
        failureSchema,
      );
      if (rebuilt.isErr()) throw new Error(rebuilt.error.message);
    } catch (error) {
      failed = true;
      failureMessage = error instanceof Error ? error.message : String(error);
      let cause: unknown = error;
      const seen = new Set<unknown>();
      while (
        cause instanceof Error &&
        cause.cause !== undefined &&
        !seen.has(cause)
      ) {
        seen.add(cause);
        cause = cause.cause;
      }
      failureCauseMessage =
        cause instanceof Error ? cause.message : String(cause);
    }
    const failureAfterDdl = this.storage.sql
      .exec(
        `SELECT type, name, sql FROM sqlite_master
       WHERE tbl_name = '${failureCollection}' AND sql IS NOT NULL ORDER BY type, name`,
      )
      .toArray();
    const failureAfterRows = this.storage.sql
      .exec(
        `SELECT id, type, version, created, modified, deleted, data, cas
       FROM ${failureCollection} ORDER BY id`,
      )
      .toArray();
    const failureAfterCas = this.storage.sql
      .exec(
        `SELECT collection, id, cas, created FROM _dal_cas
       WHERE collection = '${failureCollection}' ORDER BY id`,
      )
      .toArray();
    const failureAfterMarker = this.storage.sql
      .exec(
        `SELECT collection, version, definition FROM _dal_schema
       WHERE collection = '${failureCollection}'`,
      )
      .toArray();
    const oldFailureSchema = {
      name: failureCollection,
      dals: [{ type: 'item', numericIndexes: ['rank'] }],
    };
    let oldDriverStillWorks = false;
    try {
      await this.driver.ensureCollection(logger, oldFailureSchema, {
        strict: true,
      });
      const oldValue = await this.driver.get<Item>(
        logger,
        failureCollection,
        'failure-a',
      );
      oldDriverStillWorks =
        oldValue.isOk() && oldValue.value.value?.value.name === 'same';
    } catch {
      oldDriverStillWorks = false;
    }
    const failureChecks = {
      threw: failed,
      uniqueFailure: /UNIQUE constraint failed/i.test(failureCauseMessage),
      ddlRestored:
        JSON.stringify(failureBeforeDdl) === JSON.stringify(failureAfterDdl),
      rowsRestored:
        JSON.stringify(failureBeforeRows) === JSON.stringify(failureAfterRows),
      casRestored:
        JSON.stringify(failureBeforeCas) === JSON.stringify(failureAfterCas),
      markerRestored:
        JSON.stringify(failureBeforeMarker) ===
        JSON.stringify(failureAfterMarker),
    };
    return Response.json({
      markerPublished:
        marker.length === 1 &&
        marker[0]?.collection === collection &&
        marker[0]?.version === 1 &&
        typeof marker[0]?.definition === 'string',
      generatedFieldAdded: columns.some(
        (row) => row.name === 'val_rulekey' && row.hidden === 3,
      ),
      generatedExpressionChanged:
        String(migratedDdl[0]?.sql).includes(`WHEN "type" = 'other'`) &&
        !String(beforeDdl[0]?.sql).includes(`WHEN "type" = 'other'`),
      legacyValueIndexExpression: legacyValueIndexWasExpression,
      generatedValueIndexRebuilt: legacyValueIndexInfoAfter.some(
        (row) => row.seqno === 1 && row.name === 'val_rulekey',
      ),
      liveReadPreserved:
        live.isOk() &&
        live.value.value?.value.name === 'legacy-live' &&
        live.value.value.value.rank === 7 &&
        live.value.value.value.tags[0] === 'raw' &&
        JSON.stringify(beforeRows) === JSON.stringify(originalRowsAfter),
      softDeletedHidden: deleted.isOk() && deleted.value.value === undefined,
      generatedQueryWorks:
        queried.isOk() &&
        queried.value.value.length === 1 &&
        queried.value.value[0]?.id === 'legacy-live' &&
        otherQueried.isOk() &&
        otherQueried.value.value.length === 1 &&
        otherQueried.value.value[0]?.id === 'legacy-other',
      generatedValueQueryWorks:
        ruleKeyQueried.isOk() &&
        ruleKeyQueried.value.value.length === 1 &&
        ruleKeyQueried.value.value[0]?.id === 'legacy-live',
      storageMarkerPreserved: migrationMarker === 'retained',
      allocatorFloorRetained:
        allocatorInsert.isOk() &&
        allocatorInsert.value.value.cas.value === '10',
      partialUniqueRetained:
        partialDuplicate.isErr() &&
        partialDuplicate.error.data.pgCode === '23505',
      newUniqueEnforced:
        newUniqueDuplicate.isErr() &&
        newUniqueDuplicate.error.data.pgCode === '23505',
      failureRejectedAtomically:
        failureChecks.threw &&
        failureChecks.uniqueFailure &&
        failureChecks.ddlRestored &&
        failureChecks.rowsRestored &&
        failureChecks.casRestored &&
        failureChecks.markerRestored,
      ...(failureChecks.threw &&
      failureChecks.uniqueFailure &&
      failureChecks.ddlRestored &&
      failureChecks.rowsRestored &&
      failureChecks.casRestored &&
      failureChecks.markerRestored
        ? {}
        : {
            failureDiagnostic: {
              ...failureChecks,
              failureMessage,
              failureCauseMessage,
            },
          }),
      destructiveChangeRejected:
        destructiveChangeRejected &&
        JSON.stringify(destructiveBeforeDdl) ===
          JSON.stringify(destructiveAfterDdl) &&
        JSON.stringify(destructiveBeforeRows) ===
          JSON.stringify(destructiveAfterRows) &&
        JSON.stringify(destructiveBeforeMarker) ===
          JSON.stringify(destructiveAfterMarker),
      oldDriverStillWorks,
    });
  }
  private async collectionBuilderUpgradeIndexContract() {
    const oldCollection = {
      name: 'authorization_records',
      dals: [{ type: 'AUTHORIZATION', version: 1, valueIndexes: ['state'] }],
    };
    await this.driver.ensureCollection(logger, oldCollection, {
      createIfNotExists: true,
      strict: true,
    });
    const legacy: IndexedUpgradeV1 = {
      id: 'authorization-legacy',
      type: 'AUTHORIZATION',
      version: 1,
      created: '2026-08-27T00:00:00.000Z',
      modified: '2026-08-27T00:00:00.000Z',
      state: 'active',
    };
    const inserted = await this.driver.insert(
      logger,
      oldCollection.name,
      legacy,
    );
    if (inserted.isErr()) throw inserted.error;
    const before = await this.driver.get<IndexedUpgradeV1>(
      logger,
      oldCollection.name,
      legacy.id,
    );
    if (before.isErr() || before.value.value === undefined)
      throw new Error('Legacy authorization was not persisted');

    const indexes = { stateText: Index.fullText({ fields: ['state'] }) };
    const collection = defineCollection('authorization_records')
      .addModel<
        IndexedUpgradeV2,
        typeof indexes,
        Record<never, never>,
        IndexedUpgradeV1,
        readonly ['state']
      >('AUTHORIZATION', {
        version: 2,
        indexes,
        discriminator: isIndexedUpgradeV2,
        upgrade: {
          fromVersion: 1,
          fromValueIndexes: ['state'] as const,
          fromDiscriminator: isIndexedUpgradeV1,
          transformFilter: (filter) => filter,
          transform: (old: IndexedUpgradeV1): IndexedUpgradeV2 => ({
            ...old,
            version: 2,
            status: old.state === 'active' ? 'enabled' : 'disabled',
          }),
        },
      })
      .build();
    await this.evolveByRebuild(collection.schema);
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
      strict: true,
    });
    const preserved = await this.driver.get<IndexedUpgradeV1>(
      logger,
      oldCollection.name,
      legacy.id,
    );

    const indexed = await this.driver.find<IndexedUpgradeV1>(
      logger,
      oldCollection.name,
      'AUTHORIZATION',
      { filter: { state: { operator: Operators.EQUAL, value: 'active' } } },
    );
    const upgraded = await collection
      .bind(this.driver)
      .models.AUTHORIZATION.get(logger, legacy.id);
    const handle = collection.bind(this.driver).models.AUTHORIZATION;
    const current = await handle.insert(logger, {
      id: 'authorization-current',
      type: 'AUTHORIZATION',
      state: 'revoked',
      status: 'disabled',
    });
    if (current.isErr()) throw new Error(current.error.message);
    const matched = await handle.find(logger, {
      search: { index: 'stateText', text: 'active', mode: 'all' },
      orderBy: 'relevance',
    });
    const missing = await handle.find(logger, {
      search: { index: 'stateText', text: 'absent', mode: 'all' },
      orderBy: 'relevance',
    });
    if (matched.isErr()) throw new Error(matched.error.message);
    if (missing.isErr()) throw new Error(missing.error.message);
    const numericLegacy = {
      name: 'numeric_projection_upgrade',
      dals: [
        { type: 'item', numericIndexes: ['rank'] },
        { type: 'other', numericIndexes: ['rank'] },
      ],
    };
    await this.driver.ensureCollection(logger, numericLegacy, {
      createIfNotExists: true,
      strict: true,
    });
    for (const row of [
      base('numeric-ten', 10),
      base('numeric-two', 2),
      { ...base('numeric-other', 1), type: 'other' },
    ]) {
      const result = await this.driver.insert(logger, numericLegacy.name, row);
      if (result.isErr()) throw result.error;
    }
    const numericBefore = await this.driver.get<Item>(
      logger,
      numericLegacy.name,
      'numeric-ten',
    );
    if (numericBefore.isErr() || !numericBefore.value.value)
      throw new Error('Legacy numeric row was not persisted');
    const numericDeclared = defineCollection(numericLegacy.name)
      .addModel('item', {
        version: 1,
        discriminator: discriminatorByType<Item & { type: 'item' }>('item'),
        indexes: { byRank: Index.value({ fields: ['rank'] }) },
      })
      .addModel('other', {
        version: 1,
        discriminator: discriminatorByType<Item & { type: 'other' }>('other'),
        indexes: { byRank: Index.value({ fields: ['rank'] }) },
      })
      .build();
    await this.evolveByRebuild(numericDeclared.schema);
    await numericDeclared.initialize(logger, this.driver, {
      createIfNotExists: true,
      strict: true,
    });
    const numericAfter = await this.driver.get<Item>(
      logger,
      numericLegacy.name,
      'numeric-ten',
    );
    const ordered = await this.driver.find<Item>(
      logger,
      numericLegacy.name,
      'item',
      { orderBy: { field: 'rank', direction: 'ASC' } },
    );
    if (numericAfter.isErr() || !numericAfter.value.value || ordered.isErr())
      throw new Error('Declared numeric index could not read retained rows');
    const numericReplaced = await this.driver.replace(
      logger,
      numericLegacy.name,
      numericBefore.value.value.cas,
      { ...numericAfter.value.value.value, rank: 11 },
    );
    return Response.json({
      numericOrder: ordered.value.value.map((row) => row.rank),
      numericDocumentPreserved:
        JSON.stringify(numericAfter.value.value.value) ===
        JSON.stringify(numericBefore.value.value.value),
      numericCasPreserved:
        numericAfter.value.value.cas.value ===
        numericBefore.value.value.cas.value,
      numericOriginalCasStillWritable: numericReplaced.isOk(),
      searchHits: matched.value.value.map((row) => ({
        id: row.id,
        status: row.status,
        version: row.version,
      })),
      searchMissing: missing.value.value,
      documentPreserved:
        preserved.isOk() &&
        JSON.stringify(preserved.value.value?.value) ===
          JSON.stringify(before.value.value.value),
      casPreserved:
        preserved.isOk() &&
        preserved.value.value?.cas.value === inserted.value.value.cas.value,
      indexedQueryPreserved:
        indexed.isOk() &&
        indexed.value.value.length === 1 &&
        indexed.value.value[0]?.id === legacy.id,
      upgradedReadPreserved:
        upgraded.isOk() &&
        upgraded.value.value?.value.id === legacy.id &&
        upgraded.value.value.value.version === 2 &&
        upgraded.value.value.value.status === 'enabled',
    });
  }

  /** Schema work is not charged to a request's read budget; queries still are. */
  private async schemaMaintenanceBudgetContract() {
    type Row = ModelBase & { type: 'ROW'; group: string; label: string };
    const plain = defineCollection('maintenance_budget')
      .addModel('ROW', {
        version: 1,
        discriminator: discriminatorByType<Row>('ROW'),
        indexes: { byGroup: Index.value({ fields: ['group'] }) },
      })
      .build();
    await plain.initialize(logger, this.driver, { createIfNotExists: true });
    this.storage.sql.exec(`
      INSERT INTO maintenance_budget (id, type, version, created, modified, data)
      WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 500)
      SELECT 'row-' || x, 'ROW', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
        json_object('group', 'g' || (x % 10), 'label', 'l' || x)
      FROM n`);
    const budget = new ReadBudget({
      rowsRead: 50,
      returnedBytes: 1_000_000,
      maxPageSize: 100,
    });
    const indexed = defineCollection('maintenance_budget')
      .addModel('ROW', {
        version: 1,
        discriminator: discriminatorByType<Row>('ROW'),
        indexes: {
          byGroup: Index.value({ fields: ['group'] }),
          byLabel: Index.value({ fields: ['label'] }),
        },
      })
      .build();
    // Building the new index reads all 500 rows; the budget allows 50.
    let built = false;
    let buildError = '';
    try {
      await budget.run(() =>
        indexed.initialize(logger, this.driver, { createIfNotExists: true }),
      );
      built = true;
    } catch (error) {
      buildError = String(error);
    }
    const indexExists =
      this.storage.sql
        .exec(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'maintenance_budget_ROW_byLabel'`,
        )
        .toArray().length === 1;
    const chargedForSchema = budget.usage.rowsRead;
    // A query over every row in the same scope still trips the budget.
    const scan = await budget.run(() =>
      indexed.bind(this.driver).models.ROW.find(logger, {
        filter: {},
        limit: Infinity,
      }),
    );
    return Response.json({
      built,
      buildError,
      indexExists,
      chargedForSchema,
      queryStillBudgeted: scan.isErr(),
    });
  }

  /** Earlier framework default indexes give way to `(type, version, created)` without a table copy. */
  private async defaultIndexesContract() {
    type Row = ModelBase & { type: 'ROW'; group: string };
    const collection = defineCollection('default_indexes', { versioned: true })
      .addModel('ROW', {
        version: 1,
        discriminator: discriminatorByType<Row>('ROW'),
        indexes: { byGroup: Index.value({ fields: ['group'] }) },
      })
      .build();
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    const rows = collection.bind(this.driver).models.ROW;
    for (let index = 0; index < 30; index++) {
      const inserted = await rows.insert(logger, {
        id: `row-${index}`,
        type: 'ROW',
        group: `g${index % 3}`,
      });
      if (inserted.isErr()) throw inserted.error;
    }
    // Recreate the previous defaults, as an existing table has them.
    this.storage.sql.exec(
      'DROP INDEX "default_indexes_type_version_created_idx"',
    );
    this.storage.sql.exec(
      'DROP INDEX "default_indexes_type_version_created_idx_head"',
    );
    for (const [suffix, columns] of [
      ['type_idx', '"type"'],
      ['type_version_idx', '"type", "version"'],
      ['type_created_idx', '"type", "created"'],
      ['type_modified_idx', '"type", "modified"'],
    ] as const) {
      this.storage.sql.exec(
        `CREATE INDEX "default_indexes_${suffix}" ON "default_indexes" (${columns})`,
      );
      this.storage.sql.exec(
        `CREATE INDEX "default_indexes_${suffix}_head" ON "default_indexes" (${columns}) WHERE "is_head" = 1`,
      );
    }
    const tableBefore = this.storage.sql
      .exec(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'default_indexes'`,
      )
      .toArray()[0]?.sql;
    const reopened = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    await collection.initialize(logger, reopened, { createIfNotExists: true });
    const indexes = this.storage.sql
      .exec(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'default_indexes' AND name LIKE 'default_indexes_type%' ORDER BY name`,
      )
      .toArray()
      .map((row) => String(row.name));
    const tableAfter = this.storage.sql
      .exec(
        `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'default_indexes'`,
      )
      .toArray()[0]?.sql;
    const newest = await collection.bind(reopened).models.ROW.find(logger, {
      orderBy: { field: 'created', direction: 'DESC' },
      limit: 3,
      sqliteIndexSelection: 'declared',
    });
    return Response.json({
      indexes,
      tableUnchanged: tableBefore === tableAfter,
      newest: newest.isOk()
        ? newest.value.value.length
        : String(newest.error.message),
    });
  }

  /** One ordered walk on the partition index: across types, by keyset, in main and in a branch. */
  private async partitionPageContract() {
    type Post = ModelBase & { type: 'POST'; postId: string };
    type Reply = ModelBase & { type: 'REPLY'; parentPostId: string };
    type Reaction = ModelBase & {
      type: 'REACTION';
      target: { postId: string };
    };
    const collection = defineCollection('partition_pages', { versioned: true })
      .addPartition('post', { key: [Key.text()] })
      .addModel('POST', {
        version: 1,
        discriminator: discriminatorByType<Post>('POST'),
        partitions: { post: ['postId'] },
        indexes: {},
      })
      .addModel('REPLY', {
        version: 1,
        discriminator: discriminatorByType<Reply>('REPLY'),
        partitions: { post: ['parentPostId'] },
        indexes: {},
      })
      .addModel('REACTION', {
        version: 1,
        discriminator: discriminatorByType<Reaction>('REACTION'),
        partitions: { post: ['target.postId'] },
        indexes: {},
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    await collection.initialize(logger, driver, { createIfNotExists: true });
    let tick = 0;
    const bound = collection.bind(driver, {
      now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
    });
    for (const postId of ['hot', 'cold']) {
      const posted = await bound.models.POST.insert(logger, {
        id: `post-${postId}`,
        type: 'POST',
        postId,
      });
      if (posted.isErr()) throw posted.error;
    }
    for (let index = 0; index < 200; index++) {
      const postId = index % 4 === 0 ? 'cold' : 'hot';
      const inserted =
        index % 2 === 0
          ? await bound.models.REPLY.insert(logger, {
              id: `reply-${index}`,
              type: 'REPLY',
              parentPostId: postId,
            })
          : await bound.models.REACTION.insert(logger, {
              id: `reaction-${index}`,
              type: 'REACTION',
              target: { postId },
            });
      if (inserted.isErr()) throw inserted.error;
    }
    const partition = bound.partition('post');
    const budget = new ReadBudget({
      rowsRead: 1_000_000,
      returnedBytes: 10_000_000,
      maxPageSize: 1_000,
    });
    const first = await budget.run(() =>
      partition.page(logger, { key: ['hot'], limit: 5 }),
    );
    if (first.isErr()) throw first.error;
    const firstRead = budget.usage.rowsRead;
    const next = first.value.value.next;
    const second =
      next === undefined
        ? undefined
        : await partition.page(logger, { key: ['hot'], limit: 5, after: next });
    if (second !== undefined && second.isErr()) throw second.error;
    const secondPage =
      second === undefined || second.isErr()
        ? undefined
        : second.value.value.rows.map((row) => row.id);
    const all: string[] = [];
    let after = first.value.value.next;
    all.push(...first.value.value.rows.map((row) => row.id));
    for (let pages = 0; after !== undefined && pages < 100; pages++) {
      const page = await partition.page(logger, {
        key: ['hot'],
        limit: 25,
        after,
      });
      if (page.isErr()) throw page.error;
      all.push(...page.value.value.rows.map((row) => row.id));
      after = page.value.value.next;
    }
    const opened = await driver.openBranch();
    if (opened.isErr()) throw opened.error;
    const checkpoint = await opened.value.value.checkpoint();
    if (checkpoint.isErr()) throw checkpoint.error;
    const branchWrite = await collection
      .bind(checkpoint.value.value.source, {
        now: () => new Date(Date.UTC(2027, 0, 1)),
      })
      .models.REPLY.insert(logger, {
        id: 'reply-branch',
        type: 'REPLY',
        parentPostId: 'hot',
      });
    if (branchWrite.isErr()) throw branchWrite.error;
    const inBranch = await collection
      .bind(checkpoint.value.value.source)
      .partition('post')
      .page(logger, { key: ['hot'], limit: 2 });
    const onMain = await partition.page(logger, { key: ['hot'], limit: 1 });
    await checkpoint.value.value.discard();
    await opened.value.value.retire();
    return Response.json({
      firstPage: first.value.value.rows.map((row) => row.id),
      firstRead,
      secondPage,
      walked: all.length,
      ordered: all.every((id, index) => index === 0 || id !== all[index - 1]),
      endsWithPost: all.at(-1),
      branch: inBranch.isOk()
        ? inBranch.value.value.rows.map((row) => row.id)
        : inBranch.error.message,
      main: onMain.isOk()
        ? onMain.value.value.rows.map((row) => row.id)
        : onMain.error.message,
    });
  }

  /** Declared models store no generated columns; old tables keep working until a deliberate rebuild. */
  private generatedColumnRetirementContract() {
    type Post = ModelBase & { type: 'POST'; postId: string; tags: string[] };
    type Reply = ModelBase & { type: 'REPLY'; parentPostId: string };
    const build = () =>
      defineCollection('retired_columns', { versioned: true })
        .addPartition('post', { key: [Key.text()] })
        .addModel('POST', {
          version: 1,
          discriminator: discriminatorByType<Post>('POST'),
          partitions: { post: ['postId'] },
          indexes: {
            byPost: Index.value({ fields: ['postId'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
        })
        .addModel('REPLY', {
          version: 1,
          discriminator: discriminatorByType<Reply>('REPLY'),
          partitions: { post: ['parentPostId'] },
          indexes: {},
        })
        .build();
    const tableSql = () =>
      String(
        this.storage.sql
          .exec(
            `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'retired_columns'`,
          )
          .toArray()[0]?.sql,
      );
    return (async () => {
      const collection = build();
      await collection.initialize(logger, this.driver, {
        createIfNotExists: true,
      });
      const fresh = tableSql();
      // Recreate the table as earlier releases stored it, with STORED partition and array columns,
      // including one for a partition the declarations no longer have.
      const legacy = fresh.replace(
        ', PRIMARY KEY ("id", "revision")',
        `, "part_post" TEXT GENERATED ALWAYS AS (CASE WHEN "type" = 'POST' THEN json_extract("data", '$.postId') WHEN "type" = 'REPLY' THEN json_extract("data", '$.parentPostId') END) STORED, "arr_tags" TEXT GENERATED ALWAYS AS (json_extract("data", '$.tags')) STORED, "part_retired" TEXT GENERATED ALWAYS AS (CASE WHEN "type" = 'POST' THEN json_extract("data", '$.retiredKey') END) STORED, PRIMARY KEY ("id", "revision")`,
      );
      const indexes = this.storage.sql
        .exec(
          `SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'retired_columns' AND sql IS NOT NULL`,
        )
        .toArray()
        .map((row) => String(row.sql));
      this.storage.sql.exec('DROP TABLE "retired_columns"');
      this.storage.sql.exec(legacy);
      for (const index of indexes) this.storage.sql.exec(index);
      // An access path a release no longer declares, and an owned constraint.
      this.storage.sql.exec(
        'CREATE INDEX "retired_columns_stale_idx" ON "retired_columns" ("type", "created")',
      );
      this.storage.sql.exec(
        'CREATE UNIQUE INDEX "retired_columns_kept_unique" ON "retired_columns" ("type", "id", "revision")',
      );
      const indexExists = (name: string) =>
        this.storage.sql
          .exec(
            `SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = '${name}'`,
          )
          .toArray().length > 0;
      this.storage.sql.exec(
        `UPDATE "_dal_schema" SET definition = (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'retired_columns') WHERE collection = 'retired_columns'`,
      );
      const writer = collection.bind(this.driver).models;
      let tick = 0;
      const timed = collection.bind(this.driver, {
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
      }).models;
      const posted = await timed.POST.insert(logger, {
        id: 'post-1',
        type: 'POST',
        postId: 'p1',
        tags: ['blue'],
      });
      if (posted.isErr()) throw posted.error;
      for (const index of [1, 2])
        await timed.REPLY.insert(logger, {
          id: `reply-${index}`,
          type: 'REPLY',
          parentPostId: 'p1',
        });
      // An old table no longer starts: its layout is gone from production
      // (release 10.1.0 converted it), so one left over is a decision, not a copy.
      const reopened = DurableSqliteDriver.fromStorage(this.storage, logger, {
        indexSelection: 'declared',
      });
      let oldLayoutRefused: string | false = false;
      try {
        await build().initialize(logger, reopened, { createIfNotExists: true });
      } catch (error) {
        // Only the old-layout refusal counts; anything else is a failure.
        const message = error instanceof Error ? error.message : String(error);
        if (!/would remove or retype column/.test(message)) throw error;
        oldLayoutRefused = message;
      }
      const report = await reopened.storageReport(logger, [build().schema]);
      void writer;
      void indexExists;
      return Response.json({
        freshHasGenerated: fresh.includes('GENERATED'),
        oldLayoutRefused,
        layout: report.isOk()
          ? report.value.value.collections.map((c) => [
              c.layout,
              c.types.map((t) => [t.type, t.version, t.rows, t.headRows]),
            ])
          : report.error.message,
        reportsBytes: report.isOk()
          ? report.value.value.databaseBytes > 0 &&
            (report.value.value.collections[0]?.types[0]?.payloadBytes ?? 0) > 0
          : false,
      });
    })();
  }

  /**
   * On a versioned table, head indexes carry `is_head = 1 AND purged = 0`, so
   * main reads answer visibility from the index: `range` reads one entry per
   * end and `count` never visits a row. A table whose head indexes predate
   * `purged = 0` gets them rebuilt, one index per step, by the conversion.
   */
  private headVisibilityContract() {
    type Queue = ModelBase & {
      type: 'QUEUE';
      group: string;
      rank: number;
    };
    const collection = defineCollection('head_visibility', { versioned: true })
      .addModel('QUEUE', {
        version: 1,
        discriminator: discriminatorByType<Queue>('QUEUE'),
        indexes: {
          byGroupRankId: Index.value({ fields: ['group', 'rank', 'id'] }),
        },
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    const exec = (statement: string) => this.storage.sql.exec(statement);
    return (async () => {
      await collection.initialize(logger, driver, { createIfNotExists: true });
      const rows = collection.bind(driver).models.QUEUE;
      for (const rank of [1, 2, 3]) {
        const inserted = await rows.insert(logger, {
          id: `active-${rank}`,
          type: 'QUEUE',
          group: 'active',
          rank,
        });
        if (inserted.isErr()) throw inserted.error;
      }
      // 2,000 heads, each with a superseded revision, and one purged head.
      exec(`
        INSERT INTO head_visibility (id, type, version, created, modified, data, cas, revision, branch, purged, is_head)
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 2000), r(v) AS (VALUES(0) UNION ALL VALUES(1))
        SELECT 'history-' || x, 'QUEUE', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          json_object('group', 'history', 'rank', x, 'pad', hex(zeroblob(2000))), 1, 1000000 + x * 2 + v, NULL,
          CASE WHEN x = 2000 AND v = 1 THEN 1 ELSE 0 END, v
        FROM n, r`);
      const bounded = async <T>(work: () => Promise<DbResult<T>>) => {
        const budget = new ReadBudget({
          rowsRead: 100_000,
          returnedBytes: 1_000_000,
          maxPageSize: 100,
        });
        const result = await budget.run(work);
        if (result.isErr()) throw result.error;
        return { value: result.value.value, rowsRead: budget.usage.rowsRead };
      };
      const history = {
        filter: { group: { operator: Operators.EQUAL, value: 'history' } },
        field: 'rank',
        sqliteIndexSelection: 'declared',
      } as const;
      // The main-view predicate on the default head index. A read over base
      // columns is answered from the index alone once it carries purged = 0.
      // (A filter on a declared JSON field still visits each matching row: its
      // expression refers to data, so SQLite never treats that index as covering.)
      const plan = () =>
        exec(
          `EXPLAIN QUERY PLAN SELECT COUNT(*) FROM head_visibility AS r INDEXED BY head_visibility_type_version_created_idx_head
            WHERE r.type = 'QUEUE' AND r.is_head = 1 AND r.purged = 0`,
        )
          .toArray()
          .map((row) => String(row.detail))
          .join(' | ');
      const measure = async () => ({
        range: await bounded(() => rows.range(logger, history)),
        sum: await bounded(() => rows.sum(logger, history)),
        count: await bounded(() =>
          rows.count(logger, { filter: history.filter }),
        ),
        coveringCount: plan().includes('COVERING INDEX'),
      });
      // The head indexes as releases before `purged = 0` stored them.
      const heads = exec(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'head_visibility' AND name LIKE '%\\_head' ESCAPE '\\' AND sql LIKE '% AND "purged" = 0'`,
      )
        .toArray()
        .map((row) => ({ name: String(row.name), sql: String(row.sql) }));
      for (const index of heads) {
        exec(`DROP INDEX "${index.name}"`);
        exec(index.sql.replace(' AND "purged" = 0', ''));
      }
      const before = await measure();
      const converted = await driver.evolveIndexes(logger, collection.schema);
      if (converted.isErr()) throw converted.error;
      // Strict initialization accepts the rebuilt indexes.
      await collection.initialize(logger, driver, { strict: true });
      const after = await measure();
      const again = await driver.evolveIndexes(logger, collection.schema);
      return Response.json({
        oldHeadIndexes: heads.length,
        rebuilt: converted.value.value?.steps.map((step) => step.step) ?? [],
        convertedOnce: again.isOk() && again.value.value === undefined,
        before,
        after,
      });
    })();
  }

  /**
   * Order B: the conversion purges superseded revisions of the named id
   * prefixes first, in bounded batches, so the index rebuilds and builds that
   * follow read head rows only. Other ids keep their history.
   */
  private purgeBeforeIndexesContract() {
    type Call = ModelBase & { type: 'CALL'; state: string; owner: string };
    type Note = ModelBase & { type: 'NOTE'; owner: string };
    const collection = defineCollection('purge_first', { versioned: true })
      .addModel('CALL', {
        version: 1,
        discriminator: discriminatorByType<Call>('CALL'),
        indexes: {
          byStateId: Index.value({ fields: ['state', 'id'] }),
          byOwnerId: Index.value({ fields: ['owner', 'id'] }),
        },
      })
      .addModel('NOTE', {
        version: 1,
        discriminator: discriminatorByType<Note>('NOTE'),
        indexes: {},
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    const exec = (statement: string) => this.storage.sql.exec(statement);
    const scalar = (statement: string) =>
      Number(exec(statement).toArray()[0]?.n ?? -1);
    return (async () => {
      await collection.initialize(logger, driver, { createIfNotExists: true });
      // 12 calls x 5 revisions (4 superseded each), 3 notes x 2 revisions.
      exec(`
        INSERT INTO purge_first (id, type, version, created, modified, data, cas, revision, branch, purged, is_head)
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 12),
          r(v) AS (VALUES(1) UNION ALL SELECT v+1 FROM r WHERE v < 5)
        SELECT 'voice-call:' || printf('%02d', x), 'CALL', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          json_object('state', CASE WHEN v = 5 THEN 'ended' ELSE 'active' END, 'owner', 'o' || (x % 3), 'pad', hex(zeroblob(4000))),
          v, x * 10 + v, NULL, 0, v = 5
        FROM n, r`);
      exec(`
        INSERT INTO purge_first (id, type, version, created, modified, data, cas, revision, branch, purged, is_head)
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 3), r(v) AS (VALUES(1) UNION ALL VALUES(2))
        SELECT 'note:' || x, 'NOTE', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z',
          json_object('owner', 'o1'), v, 1000 + x * 10 + v, NULL, 0, v = 2
        FROM n, r`);
      // The store's revision counter is past every inserted revision, as the
      // writes that made them would have left it.
      exec(
        `UPDATE "_dal_revision" SET "revision" = MAX("revision", 2000) WHERE "id" = 1`,
      );
      // As a production construct stores them: head indexes without
      // purged = 0, and a declared index this release adds.
      for (const row of exec(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'purge_first' AND sql LIKE '% AND "purged" = 0'`,
      ).toArray()) {
        exec(`DROP INDEX "${String(row.name)}"`);
        exec(String(row.sql).replace(' AND "purged" = 0', ''));
      }
      exec('DROP INDEX "purge_first_CALL_byOwnerId"');
      exec('DROP INDEX "purge_first_CALL_byOwnerId_head"');
      const before = scalar('SELECT COUNT(*) AS n FROM purge_first');
      const options = {
        purgeSuperseded: ['voice-call:'],
        purgeBatch: 20,
      } as const;
      const converted = await driver.evolveIndexes(
        logger,
        collection.schema,
        options,
      );
      if (converted.isErr()) throw converted.error;
      const steps = converted.value.value?.steps ?? [];
      const firstIndexStep = steps.findIndex((step) =>
        step.step.includes(' index '),
      );
      const lastPurgeStep = steps.reduce(
        (last, step, at) => (step.step.startsWith('purge ') ? at : last),
        -1,
      );
      await collection.initialize(logger, driver, { strict: true });
      const again = await driver.evolveIndexes(
        logger,
        collection.schema,
        options,
      );
      return Response.json({
        before,
        after: scalar('SELECT COUNT(*) AS n FROM purge_first'),
        purges: steps
          .filter((step) => step.step.startsWith('purge '))
          .map((step) => step.rows),
        purgeBeforeIndexWork:
          lastPurgeStep >= 0 && lastPurgeStep < firstIndexStep,
        built: steps
          .filter((step) => step.step.startsWith('build index'))
          .map((step) => step.step),
        rebuiltIndexes: steps.filter((step) =>
          step.step.startsWith('rebuild index'),
        ).length,
        // The new full-history index was built over head rows only: one
        // entry per call.
        builtFullIndexEntries: scalar(
          `SELECT COUNT(*) AS n FROM purge_first INDEXED BY purge_first_CALL_byOwnerId WHERE type = 'CALL' AND json_extract(data, '$.owner') IS NOT NULL`,
        ),
        callRows: scalar(
          "SELECT COUNT(*) AS n FROM purge_first WHERE type = 'CALL'",
        ),
        noteRows: scalar(
          "SELECT COUNT(*) AS n FROM purge_first WHERE type = 'NOTE'",
        ),
        convertedOnce: again.isOk() && again.value.value === undefined,
      });
    })();
  }

  /** `having` correlates through the partition index: a seek per candidate, not a scan of the related type. */
  private async partitionRelationshipContract() {
    type Post = ModelBase & { type: 'POST'; postId: string; authorId: string };
    type Reply = ModelBase & { type: 'REPLY'; parentPostId: string };
    const collection = defineCollection('partition_relationships', {
      versioned: true,
    })
      .addPartition('post', { key: [Key.text()] })
      .addModel('POST', {
        version: 1,
        discriminator: discriminatorByType<Post>('POST'),
        partitions: { post: ['postId'] },
        indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
      })
      .addModel('REPLY', {
        version: 1,
        discriminator: discriminatorByType<Reply>('REPLY'),
        partitions: { post: ['parentPostId'] },
        indexes: {},
      })
      .build();
    const driver = DurableSqliteDriver.fromStorage(this.storage, logger, {
      indexSelection: 'declared',
    });
    await collection.initialize(logger, driver, { createIfNotExists: true });
    const models = collection.bind(driver).models;
    for (let index = 0; index < 20; index++) {
      const posted = await models.POST.insert(logger, {
        id: `post-${index}`,
        type: 'POST',
        postId: `p${index}`,
        authorId: 'author',
      });
      if (posted.isErr()) throw posted.error;
    }
    // 2,000 replies, all on two posts.
    this.storage.sql.exec(`
      INSERT INTO partition_relationships (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas)
      WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM n WHERE x + 1 < 2000)
      SELECT 'reply-' || x, 100 + x, NULL, 0, 1, 'REPLY', 1, '2026-02-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z', NULL,
        json_object('parentPostId', CASE WHEN x % 2 = 0 THEN 'p3' ELSE 'p7' END), 1
      FROM n`);
    const budget = new ReadBudget({
      rowsRead: 1_000_000,
      returnedBytes: 10_000_000,
      maxPageSize: 1_000,
    });
    const found = await budget.run(() =>
      models.POST.find(logger, {
        filter: { authorId: { operator: Operators.EQUAL, value: 'author' } },
        having: [{ partition: 'post', model: 'REPLY' }],
      }),
    );
    if (found.isErr()) throw found.error;
    const lacking = await models.POST.find(logger, {
      filter: { authorId: { operator: Operators.EQUAL, value: 'author' } },
      lacking: [{ partition: 'post', model: 'REPLY' }],
    });
    if (lacking.isErr()) throw lacking.error;
    return Response.json({
      having: found.value.value.map((row) => row.id).sort(),
      lacking: lacking.value.value.length,
      rowsRead: budget.usage.rowsRead,
    });
  }

  private async additiveSchemaContract() {
    const oldSchema = {
      name: 'schema_upgrade',
      dals: [{ type: 'item', version: 1, valueIndexes: ['name'] }],
    };
    await this.driver.ensureCollection(logger, oldSchema, {
      createIfNotExists: true,
      strict: true,
    });
    const original = base('retained', 42);
    const inserted = await this.driver.insert(logger, oldSchema.name, original);
    const before = await this.driver.get<Item>(
      logger,
      oldSchema.name,
      original.id,
    );
    if (inserted.isErr() || before.isErr() || !before.value.value) {
      throw new Error('Failed to create pre-upgrade document');
    }
    const newSchema = {
      ...oldSchema,
      dals: [
        {
          ...oldSchema.dals[0],
          type: 'item',
          version: 1,
          valueIndexes: ['name', 'ownerId'],
          numericIndexes: ['rank'],
        },
      ],
    };
    await this.evolveByRebuild(newSchema);
    await this.driver.ensureCollection(logger, newSchema, {
      createIfNotExists: true,
      strict: true,
    });
    const declaredCollection = defineCollection(oldSchema.name)
      .addModel('item', {
        version: 1,
        discriminator: discriminatorByType<Item>('item'),
        indexes: {
          byName: Index.value({ fields: ['name'] }),
          byOwnerRank: Index.value({ fields: ['ownerId', 'rank'] }),
        },
      })
      .build();
    await this.evolveByRebuild(declaredCollection.schema);
    await declaredCollection.initialize(logger, this.driver, {
      createIfNotExists: true,
      strict: true,
    });
    const after = await this.driver.get<Item>(
      logger,
      oldSchema.name,
      original.id,
    );
    const found = await this.driver.find<Item>(logger, oldSchema.name, 'item', {
      filter: {
        ownerId: { operator: Operators.EQUAL, value: original.ownerId },
        rank: { operator: Operators.GREATER_THAN, value: 40 },
      },
      orderBy: { field: 'rank', direction: 'DESC' },
    });
    if (after.isErr() || !after.value.value || found.isErr()) {
      throw new Error('Upgraded schema could not read existing document');
    }
    const replaced = await this.driver.replace(
      logger,
      oldSchema.name,
      before.value.value.cas,
      { ...after.value.value.value, rank: 43 },
    );
    const updated = await this.driver.find<Item>(
      logger,
      oldSchema.name,
      'item',
      {
        filter: { rank: { operator: Operators.EQUAL, value: 43 } },
      },
    );
    if (updated.isErr())
      throw new Error('Upgraded numeric index could not query replacement');
    return Response.json({
      documentPreserved:
        JSON.stringify(after.value.value.value) ===
        JSON.stringify(before.value.value.value),
      casPreserved:
        after.value.value.cas.value === before.value.value.cas.value,
      matches: found.value.value.map((entry) => ({
        id: entry.id,
        rank: entry.rank,
      })),
      originalCasStillWritable: replaced.isOk(),
      updatedMatches: updated.value.value.map((entry) => ({
        id: entry.id,
        rank: entry.rank,
      })),
    });
  }

  private async versionedBranchContract() {
    const branchSchema = {
      name: 'versioned_branch_contract',
      versioned: true,
      dals: [{ type: 'item', valueIndexes: ['name'] }],
    };
    await this.driver.ensureCollection(logger, branchSchema, {
      createIfNotExists: true,
      strict: true,
    });
    const row = (id: string, name: string): Item => ({
      ...base(id, 1),
      name,
    });
    const initial = row('branch-initial', 'before');
    const inserted = await this.driver.insert(
      logger,
      branchSchema.name,
      initial,
    );
    if (inserted.isErr()) throw inserted.error;

    const opened = await this.driver.openBranch();
    if (opened.isErr()) throw opened.error;
    const branch = opened.value.value;
    const sourceCheckpoint = await branch.checkpoint();
    if (sourceCheckpoint.isErr()) throw sourceCheckpoint.error;
    const checkpoint = sourceCheckpoint.value.value;

    const updated = await this.driver.upsert(
      logger,
      branchSchema.name,
      row('branch-initial', 'after'),
    );
    if (updated.isErr()) throw updated.error;

    const pinnedRead = await checkpoint.source.get<Item>(
      logger,
      branchSchema.name,
      'branch-initial',
    );
    const branchWrites = await checkpoint.source.insertMany(
      logger,
      branchSchema.name,
      [
        row('branch-a', 'a'),
        row('branch-b', 'b'),
        row('branch-initial', 'duplicate'),
      ],
    );
    const settled = branchWrites.isOk()
      ? branchWrites.value.value.map((result) => result.status)
      : [];

    const beforeGc = await this.driver.collectHistory(logger);
    const retired = await branch.retire();
    const afterGc = await this.driver.collectHistory(logger);
    const retiredWrite = await checkpoint.source.insert(
      logger,
      branchSchema.name,
      row('branch-retired', 'retired'),
    );

    return Response.json({
      delayedFirstRead:
        pinnedRead.isOk() && pinnedRead.value.value?.value.name === 'before',
      branchWrites: settled,
      oldestPinRetained: beforeGc.isOk() && beforeGc.value.value.removed === 0,
      retired: retired.isOk(),
      historyCollected: afterGc.isOk() && afterGc.value.value.removed > 0,
      retiredViewTypedError: retiredWrite.isErr(),
    });
  }

  /** #1452: superseded revisions leave by id, under a payload-sized budget. */
  /**
   * Retention's two steps on a nonversioned collection: a bounded soft delete
   * of the oldest matching rows, then a bounded physical purge of tombstones
   * past their grace, keeping CAS floors.
   */
  private async boundedRemovalPurgeContract() {
    type Event = ModelBase & {
      type: 'EVENT';
      streamKey: string;
      timestamp: string;
      payload: string;
    };
    const collection = defineCollection('bounded_removal_purge')
      .addModel('EVENT', {
        version: 1,
        indexes: {
          byStreamTimestamp: Index.value({
            fields: ['streamKey', 'timestamp'],
          }),
        },
        discriminator: discriminatorByType<Event>('EVENT'),
      })
      .build();
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    const events = collection.bind(this.driver).models.EVENT;
    for (let index = 0; index < 10; index += 1)
      for (const streamKey of ['a', 'b']) {
        const inserted = await events.insert(logger, {
          id: `${streamKey}:${index}`,
          type: 'EVENT',
          streamKey,
          timestamp: `2026-08-27T00:00:0${index}.000Z`,
          payload: 'x'.repeat(1_000),
        });
        if (inserted.isErr()) throw inserted.error;
      }
    const expired = {
      streamKey: { operator: Operators.EQUAL, value: 'a' },
      timestamp: {
        operator: Operators.LESS_THAN,
        value: '2026-08-27T00:00:08.000Z',
      },
    } as const;
    const marked = [];
    for (let pass = 0; pass < 4; pass += 1) {
      const removed = await events.removeWhere(logger, {
        filter: expired,
        orderBy: { field: 'timestamp', direction: 'ASC' },
        limit: 3,
      });
      if (removed.isErr()) throw removed.error;
      marked.push(removed.value.value.affected);
    }
    const live = await events.find(logger, {
      filter: { streamKey: { operator: Operators.EQUAL, value: 'a' } },
    });
    if (live.isErr()) throw live.error;
    const physical = () =>
      this.storage.sql
        .exec<{ rows: number }>(
          'SELECT count(*) AS "rows" FROM "bounded_removal_purge"',
        )
        .one().rows;
    // A tombstone in another stream: the purge's filter must leave it.
    const other = await events.removeWhere(logger, {
      filter: {
        streamKey: { operator: Operators.EQUAL, value: 'b' },
        timestamp: {
          operator: Operators.LESS_THAN,
          value: '2026-08-27T00:00:01.000Z',
        },
      },
      orderBy: { field: 'timestamp', direction: 'ASC' },
      limit: 1,
    });
    if (other.isErr()) throw other.error;
    const otherTombstones = () =>
      this.storage.sql
        .exec<{ rows: number }>(
          `SELECT count(*) AS "rows" FROM "bounded_removal_purge" WHERE "id" = 'b:0' AND "deleted" IS NOT NULL`,
        )
        .one().rows;
    const beforePurge = physical();
    const purge = (deletedBefore: string) =>
      this.driver.purgeDeleted(logger, 'bounded_removal_purge', 'EVENT', {
        filter: { streamKey: { operator: Operators.EQUAL, value: 'a' } },
        deletedBefore,
        orderBy: { field: 'timestamp', direction: 'ASC' },
        limit: 5,
      });
    // Tombstones inside their grace window stay.
    const graced = await purge('2000-01-01T00:00:00.000Z');
    if (graced.isErr()) throw graced.error;
    const purged = [];
    for (let pass = 0; pass < 3; pass += 1) {
      const removed = await purge('2999-01-01T00:00:00.000Z');
      if (removed.isErr()) throw removed.error;
      purged.push(removed.value.value.removed);
    }
    // A purged identity keeps its CAS floor: a new row never reuses a token.
    const reinserted = await events.insert(logger, {
      id: 'a:0',
      type: 'EVENT',
      streamKey: 'a',
      timestamp: '2026-08-27T00:00:00.000Z',
      payload: 'again',
    });
    if (reinserted.isErr()) throw reinserted.error;
    // An order that names the id is kept: the highest id goes, not the lowest.
    // A stamp no earlier removal can share, even within the same millisecond.
    const stamp = '2030-01-01T00:00:00.000Z';
    const highest = await this.driver.bulkUpdate(
      logger,
      'bounded_removal_purge',
      'EVENT',
      { streamKey: { operator: Operators.EQUAL, value: 'b' } },
      { deleted: stamp, modified: stamp },
      { orderBy: { field: 'id', direction: 'DESC' }, limit: 1 },
    );
    if (highest.isErr()) throw highest.error;
    const highestRemoved = this.storage.sql
      .exec<{ id: string }>(
        `SELECT "id" FROM "bounded_removal_purge" WHERE "deleted" = ?`,
        stamp,
      )
      .toArray()
      .map((row) => row.id);
    // A limit that is not a positive integer is refused, not read as "all".
    const unbounded = await events.removeWhere(logger, {
      filter: expired,
      orderBy: { field: 'timestamp', direction: 'ASC' },
      limit: Number.POSITIVE_INFINITY,
    });
    return {
      highestRemoved,
      infiniteLimitRefused: unbounded.isErr(),
      marked,
      liveTimestamps: live.value.value.map((row) => row.timestamp).sort(),
      beforePurge,
      gracedRemoved: graced.value.value.removed,
      purged,
      afterPurge: physical() - 1,
      otherStreamMarked: other.value.value.affected,
      otherStreamTombstones: otherTombstones(),
      reinsertedCasAboveOne: Number(reinserted.value.value.cas.value) > 1,
    };
  }

  /**
   * Background upkeep runs from an alarm beside the cell's other work. With a
   * transaction open, both purges wait their turn; they do not refuse.
   */
  private async branchBehindTransactionContract() {
    await this.driver.ensureCollection(
      logger,
      { name: 'branch_wait', versioned: true, dals: [{ type: 'item' }] },
      { createIfNotExists: true, strict: true },
    );
    const order: string[] = [];
    const transaction = await this.driver.beginTransaction();
    const opening = this.driver.openBranch().then((result) => {
      order.push('branch');
      return result;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push('commit');
    const committed = await transaction.commit();
    if (committed.isErr()) throw committed.error;
    const opened = await opening;
    if (opened.isErr()) throw opened.error;
    const retired = await opened.value.value.retire();
    return Response.json({
      opened: true,
      order,
      retired: retired.isOk(),
    });
  }

  private async upkeepBehindTransactionContract() {
    const versioned = {
      name: 'upkeep_versioned',
      versioned: true,
      dals: [{ type: 'item' }],
    };
    type Event = ModelBase & {
      type: 'EVENT';
      streamKey: string;
      timestamp: string;
    };
    const plain = defineCollection('upkeep_plain')
      .addModel('EVENT', {
        version: 1,
        indexes: {
          byStreamTimestamp: Index.value({
            fields: ['streamKey', 'timestamp'],
          }),
        },
        discriminator: discriminatorByType<Event>('EVENT'),
      })
      .build();
    await plain.initialize(logger, this.driver, { createIfNotExists: true });
    await this.driver.ensureCollection(logger, versioned, {
      createIfNotExists: true,
      strict: true,
    });
    const events = plain.bind(this.driver).models.EVENT;
    const stream = {
      streamKey: { operator: Operators.EQUAL, value: 'a' },
    } as const;
    const inserted = await this.driver.insert(
      logger,
      versioned.name,
      base('kept:a', 0),
    );
    if (inserted.isErr()) throw inserted.error;
    const replaced = await this.driver.replace(
      logger,
      versioned.name,
      inserted.value.value.cas,
      base('kept:a', 1),
    );
    if (replaced.isErr()) throw replaced.error;
    const added = await events.insert(logger, {
      id: 'gone',
      type: 'EVENT',
      streamKey: 'a',
      timestamp: '2026-08-27T00:00:00.000Z',
    });
    if (added.isErr()) throw added.error;
    const removed = await events.removeWhere(logger, { filter: stream });
    if (removed.isErr()) throw removed.error;

    const transaction = await this.driver.beginTransaction();
    const order: string[] = [];
    const superseded = this.driver
      .purgeSupersededRevisions(logger, versioned.name, { idPrefix: 'kept:' })
      .then((result) => {
        order.push('superseded');
        return result;
      });
    const deleted = this.driver
      .purgeDeleted(logger, plain.name, 'EVENT', {
        filter: stream,
        deletedBefore: '2999-01-01T00:00:00.000Z',
        orderBy: { field: 'timestamp', direction: 'ASC' },
        limit: 10,
      })
      .then((result) => {
        order.push('deleted');
        return result;
      });
    // Other direct operations still refuse beside an open transaction.
    const direct = await this.driver
      .get<Item>(logger, versioned.name, 'kept:a')
      .then(
        () => 'ran',
        (error: unknown) => (error instanceof Error ? error.message : 'threw'),
      );
    await scheduler.wait(20);
    const waited = order.length === 0;
    const written = await transaction.insert(
      logger,
      versioned.name,
      base('during', 0),
    );
    if (written.isErr()) throw written.error;
    order.push('commit');
    const committed = await transaction.commit();
    if (committed.isErr()) throw committed.error;
    const [supersededResult, deletedResult] = await Promise.all([
      superseded,
      deleted,
    ]);
    if (supersededResult.isErr()) throw supersededResult.error;
    if (deletedResult.isErr()) throw deletedResult.error;
    // Admission is free again once the queue drains.
    const after = await this.driver.get<Item>(logger, versioned.name, 'during');
    return Response.json({
      direct,
      // Neither purge ran until the transaction committed.
      waited,
      first: order[0],
      supersededRemoved: supersededResult.value.value.removed,
      deletedRemoved: deletedResult.value.value.removed,
      directAfter: after.isOk() && after.value.value !== undefined,
    });
  }

  /** A runtime driver (external schema management) registers collections
   * while another transaction holds storage: nothing to touch, so no refusal. */
  private async externalSchemaBehindTransactionContract() {
    const schema = {
      name: 'external_behind',
      dals: [{ type: 'item' }],
    };
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    const runtime = DurableSqliteDriver.fromStorage(this.storage, logger, {
      schemaManagement: 'external',
    });
    const transaction = await runtime.beginTransaction();
    const outcome = (work: Promise<unknown>) =>
      work.then(
        () => 'ran',
        (error: unknown) => (error instanceof Error ? error.message : 'threw'),
      );
    const collection = await outcome(
      runtime.ensureCollection(logger, schema, { createIfNotExists: true }),
    );
    const index = await outcome(
      runtime.ensureIndex(logger, schema.name, { fields: ['id'] }),
    );
    // A read that touches storage still refuses beside the open transaction.
    const read = await outcome(
      runtime.get<Item>(logger, schema.name, 'missing'),
    );
    const committed = await transaction.commit();
    if (committed.isErr()) throw committed.error;
    return Response.json({ collection, index, read });
  }

  private async supersededRevisionsContract() {
    const schema = {
      name: 'superseded_revisions_contract',
      versioned: true,
      dals: [{ type: 'item' }],
    };
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    const large = 'x'.repeat(200_000);
    const row = (id: string, rank: number): Item => ({
      ...base(id, rank),
      name: large,
    });
    const write = async (id: string, revisions: number) => {
      const inserted = await this.driver.insert(
        logger,
        schema.name,
        row(id, 0),
      );
      if (inserted.isErr()) throw inserted.error;
      let cas = inserted.value.value.cas;
      for (let rank = 1; rank < revisions; rank++) {
        const replaced = await this.driver.replace(
          logger,
          schema.name,
          cas,
          row(id, rank),
        );
        if (replaced.isErr()) throw replaced.error;
        cas = replaced.value.value.cas;
      }
    };
    await write('kept:a', 5);
    await write('kept:b', 5);
    await write('other:c', 3);
    // A removed identity leaves a tombstone, which the purge also clears;
    // the removal itself reads no payload.
    await write('kept:gone', 2);
    const tinyBudget = {
      rowsRead: 1000,
      returnedBytes: 4_096,
      maxPageSize: 1000,
    };
    const removedUnderBudget = await new ReadBudget(tinyBudget).run(() =>
      this.driver.remove(logger, schema.name, 'kept:gone'),
    );
    const count = (prefix: string) =>
      this.storage.sql
        .exec<{ rows: number }>(
          `SELECT count(*) AS "rows" FROM "superseded_revisions_contract" WHERE "id" >= ? AND "id" < ?`,
          prefix,
          `${prefix}\uffff`,
        )
        .one().rows;
    const before = count('kept:');
    // An open branch pins what it can see: kept:a's head at the pin stays
    // while the branch is open, even once a newer revision supersedes it.
    const opened = await this.driver.openBranch();
    if (opened.isErr()) throw opened.error;
    const afterPin = await this.driver.upsert(
      logger,
      schema.name,
      row('kept:a', 5),
    );
    if (afterPin.isErr()) throw afterPin.error;
    const pinned = await this.driver.purgeSupersededRevisions(
      logger,
      schema.name,
      { idPrefix: 'kept:', tombstones: true },
    );
    const retired = await opened.value.value.retire();
    if (retired.isErr()) throw retired.error;
    const purge = () =>
      new ReadBudget(tinyBudget).run(() =>
        this.driver.purgeSupersededRevisions(logger, schema.name, {
          idPrefix: 'kept:',
          limit: 3,
          tombstones: true,
        }),
      );
    const removed: number[] = [];
    for (;;) {
      const batch = await purge();
      if (batch.isErr()) throw batch.error;
      removed.push(batch.value.value.removed);
      if (batch.value.value.removed < 3) break;
    }
    const current = await this.driver.get<Item>(logger, schema.name, 'kept:a');
    // The superseded-revision search never touches the row (its payload sits
    // before `branch`): SQLite answers it from the covering identity index.
    const plan = this.storage.sql
      .exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN SELECT "r"."id", "r"."revision" FROM "superseded_revisions_contract" AS "r" INDEXED BY "superseded_revisions_contract_identity_revision_idx"
         WHERE "r"."id" >= ? AND "r"."id" < ? AND "r"."branch" IS NULL AND "r"."revision" < ?
           AND EXISTS (SELECT 1 FROM "superseded_revisions_contract" AS "newer" INDEXED BY "superseded_revisions_contract_identity_revision_idx"
             WHERE "newer"."id" = "r"."id" AND "newer"."branch" IS NULL AND "newer"."revision" > "r"."revision" AND "newer"."revision" <= ?)`,
        'kept:',
        'kept:\uffff',
        1_000_000,
        1_000_000,
      )
      .toArray()
      .map((row) => row.detail);
    return Response.json({
      // Every table access is a covering-index search: no row is read.
      coveringPlan: plan
        .filter((detail) => /^(SEARCH|SCAN) /.test(detail))
        .every((detail) => detail.includes('USING COVERING INDEX'))
        ? true
        : plan,
      removedUnderBudget: removedUnderBudget.isOk(),
      before,
      pinnedRemoved: pinned.isOk() ? pinned.value.value.removed : -1,
      batches: removed,
      after: count('kept:'),
      untouched: count('other:'),
      currentRank: current.isOk() ? current.value.value?.value.rank : null,
    });
  }

  private async nestedScalarContract() {
    const collection = defineCollection('nested_scalars')
      .addModel('NESTED', {
        version: 1,
        indexes: {
          checkout: Index.value({
            fields: ['providerIds.checkoutId'],
            unique: true,
          }),
          sequence: Index.value({ fields: ['providerIds.sequence'] }),
          sequencePresence: Index.value({
            fields: ['providerIds.sequence', 'id'],
          }),
          nullablePresence: Index.value({ fields: ['nullable', 'id'] }),
          flag: Index.value({ fields: ['flag'] }),
          labels: Index.array({ fields: ['labels'] }),
        },
        partitions: {},
        discriminator: discriminatorByType<NestedItem>('NESTED'),
      })
      .build();
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    const rows = collection.bind(this.driver).models.NESTED;
    for (const [id, providerIds] of [
      ['one', { checkoutId: 'cs_one', sequence: 2 }],
      ['two', { checkoutId: 'cs_two', sequence: 10 }],
      ['missing-parent', undefined],
      ['missing-leaf', {}],
    ] as const) {
      const inserted = await rows.insert(logger, {
        id,
        type: 'NESTED',
        providerIds,
        content: 'x'.repeat(100_000),
        flag: false,
        nullable: null,
        labels: ['red', 'red', 'blue'],
      });
      if (inserted.isErr()) throw inserted.error;
    }
    // Reopening retained expression indexes must not reinterpret JSON paths as
    // physical column identifiers. The following reads still prove retained data.
    await collection.initialize(
      logger,
      DurableSqliteDriver.fromStorage(this.storage),
      { createIfNotExists: true, strict: true },
    );
    const found = await rows.find(logger, {
      filter: {
        'providerIds.checkoutId': {
          operator: Operators.EQUAL,
          value: 'cs_two',
        },
      },
    });
    if (found.isErr()) throw found.error;
    const ordered = await rows.find(logger, {
      filter: {
        'providerIds.sequence': { operator: Operators.GREATER_THAN, value: 1 },
      },
      orderBy: { field: 'providerIds.sequence', direction: 'ASC' },
    });
    if (ordered.isErr()) throw ordered.error;
    const range = await rows.range(logger, { field: 'providerIds.sequence' });
    if (range.isErr()) throw range.error;
    const sum = await rows.sum(logger, { field: 'providerIds.sequence' });
    if (sum.isErr()) throw sum.error;
    const quartiles = await rows.quartiles(logger, {
      field: 'providerIds.sequence',
    });
    if (quartiles.isErr()) throw quartiles.error;
    const emptyQuartiles = await rows.quartiles(logger, {
      field: 'providerIds.sequence',
      filter: {
        'providerIds.sequence': { operator: Operators.GREATER_THAN, value: 10 },
      },
    });
    if (emptyQuartiles.isErr()) throw emptyQuartiles.error;
    const representatives = await rows.find(logger, {
      distinctBy: { field: 'flag' },
    });
    if (representatives.isErr()) throw representatives.error;
    const independentNulls = await rows.count(logger, {
      distinctBy: { field: 'providerIds.sequence' },
    });
    if (independentNulls.isErr()) throw independentNulls.error;
    const noFallback = await rows.count(logger, {
      distinctBy: { field: 'flag' },
      filter: {
        'providerIds.sequence': { operator: Operators.GREATER_THAN, value: 5 },
      },
    });
    if (noFallback.isErr()) throw noFallback.error;
    const population = await rows.quartiles(logger, {
      field: 'providerIds.sequence',
      distinctBy: {
        field: 'flag',
        within: {
          'providerIds.sequence': {
            operator: Operators.GREATER_THAN,
            value: 1,
          },
        },
      },
    });
    if (population.isErr()) throw population.error;
    const seeded = await rows.select(logger, {
      fields: ['id'],
      seededOrder: { seed: '\u{1F3B6}-room' },
      limit: 2,
      offset: 1,
    });
    if (seeded.isErr()) throw seeded.error;
    const occurrences = await rows.groupCount(logger, {
      field: 'labels',
      arrayMode: 'occurrences',
    });
    if (occurrences.isErr()) throw occurrences.error;
    const duplicate = await rows.insert(logger, {
      id: 'duplicate',
      type: 'NESTED',
      providerIds: { checkoutId: 'cs_one' },
    });
    const projectionBudget = new ReadBudget({
      rowsRead: 100,
      returnedBytes: 2048,
      maxPageSize: 10,
    });
    const projected = await projectionBudget.run(() =>
      rows.select(logger, {
        fields: ['id', 'providerIds', 'flag', 'nullable'],
        orderBy: { field: 'id', direction: 'ASC' },
        limit: 10,
      }),
    );
    if (projected.isErr()) throw projected.error;
    const missing = await rows.select(logger, {
      fields: ['id'],
      filter: { 'providerIds.sequence': { operator: Operators.IS_NULL } },
      orderBy: { field: 'id', direction: 'ASC' },
      limit: 10,
    });
    if (missing.isErr()) throw missing.error;
    const explicitNull = await rows.select(logger, {
      fields: ['id'],
      filter: { nullable: { operator: Operators.IS_NULL } },
      orderBy: { field: 'id', direction: 'ASC' },
      limit: 10,
    });
    if (explicitNull.isErr()) throw explicitNull.error;
    return Response.json({
      found: found.value.value.map((row) => row.id),
      ordered: ordered.value.value.map((row) => row.id),
      range: range.value.value,
      sum: sum.value.value,
      quartiles: quartiles.value.value,
      emptyQuartiles: emptyQuartiles.value.value,
      representatives: representatives.value.value.map((row) => row.id),
      independentNulls: independentNulls.value.value,
      noFallback: noFallback.value.value,
      population: population.value.value,
      seeded: seeded.value.value,
      occurrences: occurrences.value.value,
      duplicateRejected: duplicate.isErr(),
      projected: projected.value.value,
      missing: missing.value.value.map((row) => row.id),
      explicitNull: explicitNull.value.value.map((row) => row.id),
    });
  }

  /**
   * Walks a (group, sequence, id) keyset index through real Durable Object
   * SQLite with large unrelated rows and superseded revisions, recording what
   * each continuation physically read and the SQLite plan of every SELECT it ran.
   */
  private async findPageReadCostContract() {
    const issued: { sql: string; params: unknown[] }[] = [];
    const rawSql = this.storage.sql;
    const instrumentedSql = new Proxy(rawSql, {
      get: (target, property) => {
        if (property === 'exec')
          return (query: string, ...params: unknown[]) => {
            issued.push({ sql: query, params });
            return target.exec(query, ...params);
          };
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const instrumentedStorage = new Proxy(this.storage, {
      get: (target, property) => {
        if (property === 'sql') return instrumentedSql;
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const driver = DurableSqliteDriver.fromStorage(instrumentedStorage);
    const collection = defineCollection('page_read_cost', { versioned: true })
      .addModel('EVENT', {
        version: 1,
        indexes: {
          byGroupSequenceId: Index.value({
            fields: ['group', 'sequence', 'id'],
          }),
        },
        discriminator: discriminatorByType<PageEvent>('EVENT'),
      })
      .build();
    await collection.initialize(logger, driver, {
      createIfNotExists: true,
      strict: true,
    });
    const events = collection.bind(driver).models.EVENT;

    const letters = ['a', 'b', 'c', 'd', 'e'];
    const hotSequences = 40;
    const hotRows = (offset: number) =>
      Array.from({ length: hotSequences }, (_, sequence) =>
        letters.map((letter) => ({
          id: `${letter}-${sequence}`,
          type: 'EVENT' as const,
          group: 'hot',
          sequence: sequence + offset,
        })),
      )
        .flat()
        .reverse();
    const insertAll = async (rows: PageRow[]) => {
      for (let start = 0; start < rows.length; start += 250) {
        const inserted = await events.insertMany(
          logger,
          rows.slice(start, start + 250),
        );
        if (inserted.isErr()) throw inserted.error;
        for (const row of inserted.value.value)
          if (row.status === 'rejected') throw row.reason;
      }
    };
    const upsertAll = async (rows: PageRow[]) => {
      for (const row of rows) {
        const upserted = await events.upsert(logger, row);
        if (upserted.isErr()) throw upserted.error;
      }
    };
    // Hot rows leave superseded revisions at sequences beyond every live row.
    await insertAll(hotRows(1000));
    await upsertAll(hotRows(2000));
    await upsertAll(hotRows(0));
    // Unrelated cardinality shares the hot sequence numbers but not the group.
    const coldRows = Array.from({ length: 3000 }, (_, index) => ({
      id: `cold-${index}`,
      type: 'EVENT' as const,
      group: 'cold',
      sequence: index % hotSequences,
    }));
    await insertAll(coldRows);
    await upsertAll(
      coldRows.slice(0, 200).map((row) => ({ ...row, sequence: 500 })),
    );

    const size = 7;
    const hot = { group: { operator: Operators.EQUAL, value: 'hot' } } as const;
    const fetchMain: PageFetch = (after) =>
      events.findPage(logger, {
        filter: hot,
        orderBy: pageAscending,
        page: after === undefined ? { size } : { size, after },
      });

    const explain = (sql: string, params: unknown[]) => {
      try {
        return rawSql
          .exec(`EXPLAIN QUERY PLAN ${sql}`, ...params)
          .toArray()
          .map((row) => String(row.detail));
      } catch (error) {
        return [
          `explain-failed: ${error instanceof Error ? error.message : String(error)}`,
        ];
      }
    };
    const measure = async (
      fetch: PageFetch,
      after?: EventCursor,
    ): Promise<MeasuredPage> => {
      issued.length = 0;
      const budget = new ReadBudget({
        rowsRead: 1_000_000,
        returnedBytes: 64 * 1024 * 1024,
        maxPageSize: 10_000,
      });
      const result = await budget.run(() => fetch(after));
      const selects = issued
        .splice(0)
        .filter(
          (entry) =>
            /^\s*select/i.test(entry.sql) &&
            entry.sql.includes('page_read_cost'),
        );
      if (result.isErr()) throw result.error;
      const page = result.value.value;
      return {
        ids: page.items.map((item) => item.id),
        nextCursor: page.nextCursor,
        rowsRead: budget.usage.rowsRead,
        rowsReturned: budget.usage.rowsReturned,
        selects: selects.length,
        plans: selects.map((entry) => explain(entry.sql, entry.params)).flat(),
      };
    };
    const walk = async (fetch: PageFetch, first: MeasuredPage) => {
      const pages = [first];
      let after = first.nextCursor;
      while (after !== undefined && pages.length < 100) {
        const page = await measure(fetch, after);
        pages.push(page);
        after = page.nextCursor;
      }
      return pages.map(({ nextCursor, ...page }) => ({
        ...page,
        hasNext: nextCursor !== undefined,
      }));
    };
    const rejection = async (
      pending: Promise<DbResult<{ items: readonly unknown[] }>>,
    ) => {
      const result = await pending;
      return result.isErr() ? result.error.data.kind : 'unexpected-success';
    };

    const opened = await driver.openBranch();
    if (opened.isErr()) throw opened.error;
    const branch = opened.value.value;
    const sourceCheckpoint = await branch.checkpoint();
    if (sourceCheckpoint.isErr()) throw sourceCheckpoint.error;
    const retainedBefore = await events.get(logger, 'a-0');
    if (retainedBefore.isErr()) throw retainedBefore.error;
    // Recreate the previous versioned physical layout while retaining every
    // revision and the open pin. Reopening must derive heads, not discard history.
    const headIndexes = rawSql
      .exec(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'page_read_cost' AND sql LIKE '%"is_head"%'`,
      )
      .toArray();
    for (const index of headIndexes) {
      const name = String(index.name).replaceAll('"', '""');
      rawSql.exec(`DROP INDEX "${name}"`);
    }
    rawSql.exec('ALTER TABLE "page_read_cost" DROP COLUMN "is_head"');
    rawSql.exec(
      `UPDATE "_dal_schema" SET version = 2, definition = (SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'page_read_cost') WHERE collection = 'page_read_cost'`,
    );
    await this.evolveByRebuild(collection.schema, driver);
    await collection.initialize(logger, driver, {
      createIfNotExists: true,
      strict: true,
    });
    const retainedAfter = await events.get(logger, 'a-0');
    if (retainedAfter.isErr()) throw retainedAfter.error;
    const retainedRecordPreserved =
      JSON.stringify(retainedBefore.value.value) ===
      JSON.stringify(retainedAfter.value.value);
    const branchEvents = collection.bind(sourceCheckpoint.value.value.source)
      .models.EVENT;
    const fetchBranch: PageFetch = (after) =>
      branchEvents.findPage(logger, {
        filter: hot,
        orderBy: pageAscending,
        page: after === undefined ? { size } : { size, after },
      });

    const mainFirst = await measure(fetchMain);
    const branchFirst = await measure(fetchBranch);
    // Both cursors sit inside sequence 1; each view then gains a later tie row
    // that must be found on continuation but never leak into the other view.
    const mainWrite = await events.insert(logger, {
      id: 'zz-main',
      type: 'EVENT',
      group: 'hot',
      sequence: 1,
    });
    if (mainWrite.isErr()) throw mainWrite.error;
    const branchWrite = await branchEvents.insert(logger, {
      id: 'zz-branch',
      type: 'EVENT',
      group: 'hot',
      sequence: 1,
    });
    if (branchWrite.isErr()) throw branchWrite.error;

    const mainPages = await walk(fetchMain, mainFirst);
    const branchPages = await walk(fetchBranch, branchFirst);
    const resized = await events.findPage(logger, {
      filter: hot,
      orderBy: pageAscending,
      page:
        mainFirst.nextCursor === undefined
          ? { size: 3 }
          : { size: 3, after: mainFirst.nextCursor },
    });
    if (resized.isErr()) throw resized.error;
    const otherFilter = events.findPage(logger, {
      filter: { group: { operator: Operators.EQUAL, value: 'cold' } },
      orderBy: pageAscending,
      page:
        mainFirst.nextCursor === undefined
          ? { size }
          : { size, after: mainFirst.nextCursor },
    });
    const otherOrder = events.findPage(logger, {
      filter: hot,
      orderBy: pageDescending,
      // @ts-expect-error A cursor retains its ordering identity.
      page:
        mainFirst.nextCursor === undefined
          ? { size }
          : { size, after: mainFirst.nextCursor },
    });
    const rejections = {
      mainCursorOnBranch: await rejection(fetchBranch(mainFirst.nextCursor)),
      branchCursorOnMain: await rejection(fetchMain(branchFirst.nextCursor)),
      otherFilter: await rejection(otherFilter),
      otherOrder: await rejection(otherOrder),
    };
    await upsertAll(
      mainPages
        .flatMap((page) => page.ids)
        .map((id, sequence) => ({
          id,
          type: 'EVENT',
          group: 'settled',
          sequence,
        })),
    );
    const settledMain = await measure(fetchMain);
    const pinnedAfterSettlement = await measure(fetchBranch);
    const retired = await branch.retire();
    return Response.json({
      mainPages,
      branchPages,
      retainedRecordPreserved,
      settledMain,
      pinnedAfterSettlement,
      resizedIds: resized.value.value.items.map((item) => item.id),
      rejections,
      retired: retired.isOk(),
    });
  }

  private async partialUpdateContract(): Promise<Response> {
    const collection = 'partial_updates';
    const declaration = defineCollection(collection)
      .addModel('NESTED', {
        version: 1,
        indexes: { owner: Index.value({ fields: ['providerIds.checkoutId'] }) },
        partitions: {},
        discriminator: discriminatorByType<NestedItem>('NESTED'),
      })
      .build();
    await declaration.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    const original: NestedItem = {
      id: 'leased',
      type: 'NESTED',
      version: 1,
      created: '2026-10-01T00:00:00.000Z',
      modified: '2026-10-01T00:00:00.000Z',
      content: 'retained payload'.repeat(16_384),
      providerIds: { checkoutId: 'owner-1', sequence: 1 },
      nullable: 'present',
    };
    const inserted = await this.driver.insert(logger, collection, original);
    if (inserted.isErr()) throw inserted.error;
    const budget = new ReadBudget({
      rowsRead: 32,
      returnedBytes: 1024,
      maxPageSize: 100,
    });
    const changed = await budget.run(() =>
      this.driver.bulkUpdate<NestedItem>(
        logger,
        collection,
        'NESTED',
        {
          id: { operator: Operators.EQUAL, value: original.id },
          'providerIds.checkoutId': {
            operator: Operators.EQUAL,
            value: 'owner-1',
          },
        },
        {
          providerIds: { checkoutId: 'owner-2', sequence: 2 },
          nullable: null,
          flag: true,
        },
      ),
    );
    if (changed.isErr()) throw changed.error;
    const stale = await budget.run(() =>
      this.driver.bulkUpdate<NestedItem>(
        logger,
        collection,
        'NESTED',
        {
          id: { operator: Operators.EQUAL, value: original.id },
          'providerIds.checkoutId': {
            operator: Operators.EQUAL,
            value: 'owner-1',
          },
        },
        { providerIds: undefined },
      ),
    );
    if (stale.isErr()) throw stale.error;
    const cas = await this.driver.replace(
      logger,
      collection,
      inserted.value.value.cas,
      original,
    );
    const released = await budget.run(() =>
      this.driver.bulkUpdate<NestedItem>(
        logger,
        collection,
        'NESTED',
        {
          id: { operator: Operators.EQUAL, value: original.id },
          'providerIds.checkoutId': {
            operator: Operators.EQUAL,
            value: 'owner-2',
          },
        },
        { providerIds: undefined },
      ),
    );
    if (released.isErr()) throw released.error;
    const stored = await this.driver.get<NestedItem>(
      logger,
      collection,
      original.id,
    );
    if (stored.isErr()) throw stored.error;
    const value = stored.value.value?.value;
    return Response.json({
      changed: changed.value.value.affected,
      stale: stale.value.value.affected,
      released: released.value.value.affected,
      staleCasRejected: cas.isErr(),
      payloadPreserved: value?.content === original.content,
      ownerRemoved: value !== undefined && !Object.hasOwn(value, 'providerIds'),
      explicitNullPreserved: value?.nullable === null,
      booleanPreserved: value?.flag === true,
      usage: budget.usage,
    });
  }

  private async provisioningStateContract() {
    type Provisioned = ModelBase & { type: 'PROVISIONED'; label: string };
    const collection = defineCollection('provisioning_state')
      .addModel('PROVISIONED', {
        version: 1,
        discriminator: discriminatorByType<Provisioned>('PROVISIONED'),
        indexes: {},
      })
      .build();
    const external = DurableSqliteDriver.fromStorage(this.storage, logger, {
      schemaManagement: 'external',
    });
    const value = (result: DbResult<boolean>) =>
      result.isOk() ? result.value.value : result.error.message;
    // Registering an externally managed schema does not provision it.
    await collection.initialize(logger, external);
    const registered = value(await collection.isProvisioned(logger, external));
    await collection.initialize(logger, this.driver, {
      createIfNotExists: true,
    });
    return Response.json({
      registered,
      provisioned: value(await collection.isProvisioned(logger, external)),
      viaDriver: value(
        await this.driver.hasCollection(logger, 'provisioning_state'),
      ),
      missing: value(await this.driver.hasCollection(logger, 'never_created')),
    });
  }

  async fetch(request: Request = new Request('https://do/')) {
    const pathname = new URL(request.url).pathname;
    if (pathname === '/provisioning-state')
      return this.provisioningStateContract();
    if (pathname === '/model-upgrades')
      return Response.json(
        await exerciseModelUpgrades(this.driver, logger, {
          concurrentSteps: false,
        }),
      );
    if (pathname === '/model-upgrade-alfred')
      return Response.json(
        await exerciseAlfredSizedUpgrade(this.driver, logger),
      );
    if (pathname === '/owner-reads') {
      return Response.json({
        reads: await exerciseOwnerReads(this.driver, logger),
        views: await exerciseOwnerReadViews(this.driver, logger),
      });
    }
    if (pathname === '/declared-index') return this.declaredIndexContract();
    if (pathname === '/default-indexes') return this.defaultIndexesContract();
    if (pathname === '/partition-pages') return this.partitionPageContract();
    if (pathname === '/partition-relationships')
      return this.partitionRelationshipContract();
    if (pathname === '/retired-columns')
      return this.generatedColumnRetirementContract();
    if (pathname === '/head-visibility') return this.headVisibilityContract();
    if (pathname === '/purge-before-indexes')
      return this.purgeBeforeIndexesContract();
    if (pathname === '/schema-maintenance-budget')
      return this.schemaMaintenanceBudgetContract();
    if (pathname === '/declared-index-views')
      return this.declaredIndexViewsContract();
    if (pathname === '/presence-index') return this.presenceIndexContract();
    if (pathname === '/partial-updates') return this.partialUpdateContract();
    if (pathname === '/find-page-read-cost') {
      return this.findPageReadCostContract().catch((error: unknown) =>
        Response.json(
          error instanceof Error
            ? { message: error.message, stack: error.stack }
            : error,
          { status: 500 },
        ),
      );
    }
    if (pathname === '/read-budget') return this.readBudgetContract();
    if (pathname === '/nested-scalars') return this.nestedScalarContract();
    if (pathname === '/setup-failure') {
      return this.setupFailureContract();
    }
    if (pathname === '/superseded-revisions')
      return this.supersededRevisionsContract();
    if (pathname === '/upkeep-behind-transaction')
      return this.upkeepBehindTransactionContract();
    if (pathname === '/branch-behind-transaction')
      return this.branchBehindTransactionContract();
    if (pathname === '/external-schema-behind-transaction')
      return this.externalSchemaBehindTransactionContract();
    if (pathname === '/bounded-removal-purge')
      return Response.json(await this.boundedRemovalPurgeContract());
    if (pathname === '/versioned-branch') {
      return this.versionedBranchContract();
    }
    if (pathname === '/acquisition-failure') {
      return this.acquisitionFailureContract();
    }
    if (pathname === '/rollback-queue') {
      return this.rollbackQueueContract();
    }
    if (pathname === '/boolean-filters') {
      return this.booleanFilterContract();
    }
    if (pathname === '/additive-schema') {
      return this.additiveSchemaContract();
    }
    if (pathname === '/deferred-transaction') {
      return this.deferredTransactionContract();
    }
    if (pathname === '/schema-migration') {
      return this.schemaMigrationContract();
    }
    if (pathname === '/collection-builder-upgrade-index') {
      return this.collectionBuilderUpgradeIndexContract();
    }
    await this.driver.ensureCollection(logger, schema, {
      createIfNotExists: true,
      strict: true,
    });
    this.storage.sql.exec(
      'CREATE TABLE bad_items (id TEXT PRIMARY KEY, type TEXT, version INTEGER, created TEXT, modified TEXT, deleted TEXT, data TEXT, cas INTEGER)',
    );
    let strictRejected = false;
    try {
      await this.driver.ensureCollection(
        logger,
        { name: 'bad_items', dals: [{ type: 'item', valueIndexes: ['name'] }] },
        { strict: true },
      );
    } catch {
      strictRejected = true;
    }
    await this.driver.ensureCollection(logger, schema, { strict: true });
    await this.driver.ensureCollection(logger, limitsSchema, {
      createIfNotExists: true,
      strict: true,
    });
    let arrayCollisionRejected = false;
    try {
      await this.driver.ensureCollection(
        logger,
        {
          name: 'array_collision',
          dals: [{ type: 'item', arrayIndexes: ['Tags', 'tags'] }],
        },
        { createIfNotExists: true, strict: true },
      );
    } catch {
      arrayCollisionRejected = true;
    }
    const indexSchema = {
      name: 'index_contract',
      indexes: [{ name: 'contract_idx', fields: ['id'], unique: true }],
      dals: [{ type: 'item' }],
    };
    await this.driver.ensureCollection(logger, indexSchema, {
      createIfNotExists: true,
      strict: true,
    });
    this.storage.sql.exec('DROP INDEX contract_idx');
    this.storage.sql.exec('CREATE INDEX contract_idx ON index_contract (type)');
    let incompatibleIndexRejected = false;
    try {
      await this.driver.ensureCollection(logger, indexSchema, { strict: true });
    } catch {
      incompatibleIndexRejected = true;
    }
    await this.driver.ensureCollection(logger, uniqueSchema, {
      createIfNotExists: true,
      strict: true,
    });
    const uniqueBase = (
      id: string,
      type: 'item' | 'other',
      created: string,
    ) => ({
      id,
      type,
      version: 1,
      created,
      modified: created,
      name: 'same-name',
    });
    const uniqueFirst = await this.driver.insert(
      logger,
      'unique_contract',
      uniqueBase('unique-item-1', 'item', '2026-08-27T01:00:00.000Z'),
    );
    const uniqueDifferentKey = await this.driver.insert(
      logger,
      'unique_contract',
      uniqueBase('unique-item-2', 'item', '2026-08-27T01:00:01.000Z'),
    );
    const uniqueDifferentType = await this.driver.insert(
      logger,
      'unique_contract',
      uniqueBase('unique-other-1', 'other', '2026-08-27T01:00:00.000Z'),
    );
    const uniqueDuplicate = await this.driver.insert(
      logger,
      'unique_contract',
      uniqueBase('unique-item-duplicate', 'item', '2026-08-27T01:00:00.000Z'),
    );
    const customUniqueIndexContract =
      uniqueFirst.isOk() &&
      uniqueDifferentKey.isOk() &&
      uniqueDifferentType.isOk() &&
      uniqueDuplicate.isErr();

    const limitRows = Array.from({ length: 1001 }, (_, index) =>
      base(`limit-${index}`, index, 'limit-owner'),
    );
    await this.driver.insertMany(logger, 'limits', limitRows);
    const directFiltered = await this.driver.find<Item>(
      logger,
      'limits',
      'item',
      {
        filter: {
          rank: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 500 },
        },
        orderBy: { field: 'rank', direction: 'ASC' },
        limit: 3,
        offset: 2,
      },
    );
    const directCount = await this.driver.countFiltered(
      logger,
      'limits',
      'item',
      { rank: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 500 } },
    );
    const directBulk = await this.driver.bulkUpdate<Item>(
      logger,
      'limits',
      'item',
      { rank: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 999 } },
      { modified: '2026-08-27T03:00:00.000Z' },
    );
    await this.driver.insert(
      logger,
      'index_contract',
      base('remove-direct', 1),
    );
    const directRemoveTarget = await this.driver.get<Item>(
      logger,
      'index_contract',
      'remove-direct',
    );
    const directRemoveCas =
      directRemoveTarget.isOk() && directRemoveTarget.value.value
        ? directRemoveTarget.value.value.cas
        : undefined;
    const directRemoveWrongCas = await this.driver.remove(
      logger,
      'index_contract',
      'remove-direct',
      { value: '999' },
    );
    const directRemoved = directRemoveCas
      ? await this.driver.remove(
          logger,
          'index_contract',
          'remove-direct',
          directRemoveCas,
        )
      : null;
    const directRemoveAbsent = await this.driver.remove(
      logger,
      'index_contract',
      'limit-absent',
    );
    const directRemovedGet = await this.driver.get<Item>(
      logger,
      'index_contract',
      'remove-direct',
    );
    const directRemoveRow = this.storage.sql
      .exec(`SELECT id FROM index_contract WHERE id = 'remove-direct'`)
      .toArray();
    await this.driver.insert(logger, 'index_contract', base('remove-tx', 1));
    const transactionContract = await this.driver.beginTransaction();
    const txFiltered = await transactionContract.find<Item>(
      logger,
      'limits',
      'item',
      {
        filter: { rank: { operator: Operators.LESS_THAN_OR_EQUAL, value: 10 } },
        orderBy: { field: 'rank', direction: 'DESC' },
        limit: 3,
        offset: 2,
      },
    );
    const txCount = await transactionContract.countFiltered(
      logger,
      'limits',
      'item',
      { rank: { operator: Operators.LESS_THAN_OR_EQUAL, value: 10 } },
    );
    const txBulk = await transactionContract.bulkUpdate<Item>(
      logger,
      'limits',
      'item',
      { rank: { operator: Operators.LESS_THAN_OR_EQUAL, value: 3 } },
      { modified: '2026-08-27T04:00:00.000Z' },
    );
    const txRemoveTarget = await transactionContract.get<Item>(
      logger,
      'index_contract',
      'remove-tx',
    );
    const txRemoveCas =
      txRemoveTarget.isOk() && txRemoveTarget.value.value
        ? txRemoveTarget.value.value.cas
        : undefined;
    const txRemoveWrongCas = await transactionContract.remove(
      logger,
      'index_contract',
      'remove-tx',
      { value: '999' },
    );
    const txRemoved = txRemoveCas
      ? await transactionContract.remove(
          logger,
          'index_contract',
          'remove-tx',
          txRemoveCas,
        )
      : null;
    const txRemoveAbsent = await transactionContract.remove(
      logger,
      'index_contract',
      'limit-absent',
    );
    const txRemoveCommit = await transactionContract.commit();
    const txRemovedGet = await this.driver.get<Item>(
      logger,
      'index_contract',
      'remove-tx',
    );
    const txRemoveRow = this.storage.sql
      .exec(`SELECT id FROM index_contract WHERE id = 'remove-tx'`)
      .toArray();
    const planSchema = {
      name: 'query_plan_contract',
      indexes: [{ name: 'type_rank_replay_idx', fields: ['type', 'rank'] }],
      dals: [{ type: 'item', numericIndexes: ['rank'] }],
    };
    await this.driver.ensureCollection(logger, planSchema, {
      createIfNotExists: true,
      strict: true,
    });
    await this.driver.insertMany(logger, 'query_plan_contract', [
      base('plan-1', 1),
      base('plan-2', 2),
      base('plan-3', 3),
    ]);
    const queryPlan = this.storage.sql
      .exec(
        `EXPLAIN QUERY PLAN SELECT id FROM query_plan_contract
       WHERE type = 'item' AND val_rank >= 1 ORDER BY val_rank ASC LIMIT 2 OFFSET 1`,
      )
      .toArray();
    const limitFind = await this.driver.find<Item>(
      logger,
      'limits',
      'item',
      {},
    );
    const limitPartition = await this.driver.findByPartition<Item>(
      logger,
      'limits',
      'owner',
      'limit-owner',
    );
    const emptyFilter = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      {},
      { modified: '2026-08-27T01:00:00.000Z' },
    );
    const emptyUpdates = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'a' } },
      {},
    );
    const emptyTx = await this.driver.beginTransaction();
    const emptyTxFilter = await emptyTx.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      {},
      { modified: '2026-08-27T01:00:00.000Z' },
    );
    const emptyTxUpdates = await emptyTx.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'a' } },
      {},
    );
    await emptyTx.rollback();
    const arrayColumns = this.storage.sql
      .exec('PRAGMA table_xinfo(items)')
      .toArray();
    const arrayIndexes = this.storage.sql
      .exec('PRAGMA index_list(items)')
      .toArray();
    const arraySchemaReady =
      arrayColumns.some((row) => row.name === 'arr_tags') &&
      arrayIndexes.some((row) => row.name === 'items_arr_tags_idx');
    const a = { ...base('a', 2), name: 'Alpha' };
    const b = { ...base('b', 10), name: 'Bravo' };
    const inserted = await this.driver.insert(logger, 'items', a);
    const duplicate = await this.driver.insert(logger, 'items', a);
    const many = await this.driver.insertMany(logger, 'items', [
      b,
      b,
      { ...base('c', 1), ownerId: 'owner-2' },
    ]);
    await this.driver.insert(logger, 'items', {
      ...base('other-row', 99),
      type: 'other',
    });
    const unfilteredPartition = await this.driver.findByPartition<Item>(
      logger,
      'items',
      'owner',
      'owner-1',
      [],
    );
    const originalB = await this.driver.get<Item>(logger, 'items', 'b');
    const upsertMany = await this.driver.upsertMany(logger, 'items', [
      { ...b, rank: 11, created: '2099-01-01T00:00:00.000Z' },
      { ...base('d', 20), ownerId: 'owner-2' },
    ]);
    const afterUpsertManyB = await this.driver.get<Item>(logger, 'items', 'b');
    const filtered = await this.driver.find<Item>(logger, 'items', 'item', {
      filter: { rank: { operator: Operators.GREATER_THAN, value: 1 } },
      orderBy: { field: 'rank', direction: 'DESC' },
    });
    const bulk = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'a' } },
      { deleted: '2026-08-27T01:00:00.000Z' },
    );
    const orderedMany = await this.driver.getMany<Item>(logger, 'items', [
      'b',
      'a',
      'd',
    ]);
    const directCreatedBefore = await this.driver.get<Item>(
      logger,
      'items',
      'b',
    );
    const directCreatedBulk = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'b' } },
      { created: '2099-04-04T00:00:00.000Z' },
    );
    const directCreatedAfter = await this.driver.get<Item>(
      logger,
      'items',
      'b',
    );
    const active = await this.driver.find<Item>(logger, 'items', 'item', {});
    const hiddenGet = await this.driver.get<Item>(logger, 'items', 'a');
    const hiddenMany = await this.driver.getMany<Item>(logger, 'items', ['a']);
    const hiddenExists = await this.driver.exists(logger, 'items', 'a');
    const hiddenTx = await this.driver.beginTransaction();
    const hiddenTxGet = await hiddenTx.get<Item>(logger, 'items', 'a');
    const hiddenTxMany = await hiddenTx.getMany<Item>(logger, 'items', ['a']);
    const hiddenTxExists = await hiddenTx.exists(logger, 'items', 'a');
    await hiddenTx.rollback();
    const bulkDeletedSkip = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'a' } },
      { modified: '2026-08-27T02:00:00.000Z' },
    );
    const txCreatedBefore = await this.driver.get<Item>(logger, 'items', 'd');
    const txCreated = await this.driver.beginTransaction();
    const txCreatedBulk = await txCreated.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'd' } },
      { created: '2099-05-05T00:00:00.000Z' },
    );
    const txCreatedCommit = await txCreated.commit();
    const txCreatedAfter = await this.driver.get<Item>(logger, 'items', 'd');
    const deletedTx = await this.driver.beginTransaction();
    const txDeletedSkip = await deletedTx.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'a' } },
      { modified: '2026-08-27T02:00:00.000Z' },
    );
    await deletedTx.rollback();

    const originalC = await this.driver.get<Item>(logger, 'items', 'c');
    const replacedC =
      originalC.isOk() && originalC.value.value
        ? await this.driver.replace(
            logger,
            'items',
            originalC.value.value.cas,
            {
              ...originalC.value.value.value,
              name: 'replaced',
              created: '2098-01-01T00:00:00.000Z',
            },
          )
        : null;
    const replacedCGet = await this.driver.get<Item>(logger, 'items', 'c');
    const staleReplace = await this.driver.replace(
      logger,
      'items',
      { value: '1' },
      { ...base('c', 1), name: 'stale' },
    );
    const removedC = await this.driver.remove(
      logger,
      'items',
      'c',
      replacedC?.isOk() ? replacedC.value.value.cas : undefined,
    );
    const removedCGet = await this.driver.get<Item>(logger, 'items', 'c');
    await this.driver.insert(logger, 'items', {
      ...base('direct-upsert', 1),
      created: '2020-02-02T00:00:00.000Z',
    });
    const directBefore = await this.driver.get<Item>(
      logger,
      'items',
      'direct-upsert',
    );
    const directUpsertResult = await this.driver.upsert(logger, 'items', {
      ...base('direct-upsert', 2),
      created: '2099-02-02T00:00:00.000Z',
    });
    const directAfter = await this.driver.get<Item>(
      logger,
      'items',
      'direct-upsert',
    );
    await this.driver.insert(logger, 'items', {
      ...base('direct-aba', 1),
      created: '2020-06-06T00:00:00.000Z',
    });
    const directAbaBefore = await this.driver.get<Item>(
      logger,
      'items',
      'direct-aba',
    );
    const directAbaRemove = await this.driver.remove(
      logger,
      'items',
      'direct-aba',
    );
    const directAbaUpsert = await this.driver.upsert(
      logger,
      'items',
      {
        ...base('direct-aba', 2),
        created: '2099-06-06T00:00:00.000Z',
      },
      { cas: { value: '999' } },
    );
    const directAbaAfter = await this.driver.get<Item>(
      logger,
      'items',
      'direct-aba',
    );
    await this.driver.insert(logger, 'items', {
      ...base('aba', 1),
      created: '2020-03-03T00:00:00.000Z',
    });
    const abaTx = await this.driver.beginTransaction();
    const abaBefore = await abaTx.get<Item>(logger, 'items', 'aba');
    const abaRemoved = await abaTx.remove(logger, 'items', 'aba');
    const abaUpsert = await abaTx.upsert(logger, 'items', {
      ...base('aba', 2),
      created: '2099-03-03T00:00:00.000Z',
    });
    const abaCommit = await abaTx.commit();
    const abaAfter = await this.driver.get<Item>(logger, 'items', 'aba');
    await this.driver.insertMany(logger, 'items', [
      base('e', 30),
      base('f', 31),
    ]);
    const atomicTx = await this.driver.beginTransaction();
    const atomicEWrite = await atomicTx.replace(
      logger,
      'items',
      { value: '1' },
      base('e', 33),
    );
    const atomicFWrite = await atomicTx.replace(
      logger,
      'items',
      { value: '1' },
      base('f', 33),
    );
    const atomicLimitWrite = await atomicTx.upsert(
      logger,
      'limits',
      base('atomic-limit', 36),
    );
    const atomicCommit = await atomicTx.commit();
    const atomicE = await this.driver.get<Item>(logger, 'items', 'e');
    const atomicLimit = await this.driver.get<Item>(
      logger,
      'limits',
      'atomic-limit',
    );
    const atomicRollbackTx = await this.driver.beginTransaction();
    const atomicRollbackInsert = await atomicRollbackTx.insert(
      logger,
      'items',
      base('atomic-rollback', 34),
    );
    const atomicRollbackLimit = await atomicRollbackTx.upsert(
      logger,
      'limits',
      base('atomic-rollback-limit', 34),
    );
    const atomicMultiCollectionRollback = await atomicRollbackTx.rollback();
    const atomicRollbackResult = await this.driver.get(
      logger,
      'items',
      'atomic-rollback',
    );
    const atomicRollbackLimitResult = await this.driver.get(
      logger,
      'limits',
      'atomic-rollback-limit',
    );
    let uncommittedInsertSucceeded = false;
    {
      await using uncommittedTx = await this.driver.beginTransaction();
      const uncommittedInsert = await uncommittedTx.insert(
        logger,
        'items',
        base('uncommitted', 35),
      );
      uncommittedInsertSucceeded = uncommittedInsert.isOk();
    }
    const uncommitted = await this.driver.get<Item>(
      logger,
      'items',
      'uncommitted',
    );
    const partition = await this.driver.findByPartition<Item>(
      logger,
      'items',
      'owner',
      'owner-1',
    );
    const partitions = await this.driver.listDistinctPartitionValues(
      logger,
      'items',
      'owner',
    );
    const undeclared = await this.driver.findByPartition<Item>(
      logger,
      'items',
      'missing',
      'owner-1',
    );
    const txRollback = await this.driver.beginTransaction();
    await txRollback.insert(logger, 'items', base('rollback', 4));
    const readYourWrites = await txRollback.get(logger, 'items', 'rollback');
    await txRollback.rollback();
    const rolledBackResult = await this.driver.get(logger, 'items', 'rollback');
    const txCommit = await this.driver.beginTransaction();
    await txCommit.insert(logger, 'items', base('commit', 5));
    const commit = await txCommit.commit();
    const inactiveInsertMany = await txCommit.insertMany(logger, 'items', [
      base('inactive', 99),
    ]);
    const activeTx = await this.driver.beginTransaction();
    let directAccessRejected = false;
    try {
      await this.driver.get<Item>(logger, 'items', 'b');
    } catch (error) {
      directAccessRejected =
        error instanceof Error &&
        error.message ===
          'Direct driver operations are unavailable while a transaction is active';
    }
    let directWriteRejected = false;
    try {
      await this.driver.insert(
        logger,
        'items',
        base('direct-write-while-active', 98),
      );
    } catch (error) {
      directWriteRejected =
        error instanceof Error &&
        error.message ===
          'Direct driver operations are unavailable while a transaction is active';
    }
    const queuedFirstPromise = this.driver.beginTransaction();
    const queuedSecondPromise = this.driver.beginTransaction();
    await activeTx.rollback();
    const queuedFirst = await queuedFirstPromise;
    await queuedFirst.insert(logger, 'items', base('queued-first', 6));
    const queuedFirstCommit = await queuedFirst.commit();
    const queuedSecond = await queuedSecondPromise;
    const queuedSecondSeesFirst = await queuedSecond.get<Item>(
      logger,
      'items',
      'queued-first',
    );
    await queuedSecond.insert(logger, 'items', base('queued-second', 7));
    const queuedSecondCommit = await queuedSecond.commit();
    const directWriteAfter = await this.driver.get(
      logger,
      'items',
      'direct-write-while-active',
    );
    await this.driver.insert(logger, 'items', {
      ...base('tx-replace', 1),
      created: '2020-01-01T00:00:00.000Z',
    });
    const txReplace = await this.driver.beginTransaction();
    const txReplaceBefore = await txReplace.get<Item>(
      logger,
      'items',
      'tx-replace',
    );
    const txReplaceResult =
      txReplaceBefore.isOk() && txReplaceBefore.value.value
        ? await txReplace.replace(
            logger,
            'items',
            txReplaceBefore.value.value.cas,
            {
              ...base('tx-replace', 2),
              created: '2099-01-01T00:00:00.000Z',
            },
          )
        : null;
    const txReplaceCommit = await txReplace.commit();
    const txReplaceAfter = await this.driver.get<Item>(
      logger,
      'items',
      'tx-replace',
    );
    const committedResult = await this.driver.get(logger, 'items', 'commit');
    await this.driver.insert(logger, 'items', {
      ...base('bulk-replace-direct', 41),
      created: '2020-07-07T00:00:00.000Z',
    });
    const directBulkReplaceBefore = await this.driver.get<Item>(
      logger,
      'items',
      'bulk-replace-direct',
    );
    const directBulkReplaceUpdate = await this.driver.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'bulk-replace-direct' } },
      { modified: '2026-08-27T03:00:00.000Z' },
    );
    const directBulkReplaceAfterBulk = await this.driver.get<Item>(
      logger,
      'items',
      'bulk-replace-direct',
    );
    const directBulkReplaceResult =
      directBulkReplaceAfterBulk.isOk() &&
      directBulkReplaceAfterBulk.value.value
        ? await this.driver.replace(
            logger,
            'items',
            directBulkReplaceAfterBulk.value.value.cas,
            {
              ...base('bulk-replace-direct', 42),
              created: '2099-07-07T00:00:00.000Z',
            },
          )
        : null;
    const directBulkReplaceStale =
      directBulkReplaceBefore.isOk() && directBulkReplaceBefore.value.value
        ? await this.driver.replace(
            logger,
            'items',
            directBulkReplaceBefore.value.value.cas,
            base('bulk-replace-direct', 43),
          )
        : null;
    const directBulkReplaceFinal = await this.driver.get<Item>(
      logger,
      'items',
      'bulk-replace-direct',
    );
    await this.driver.insert(logger, 'items', {
      ...base('bulk-replace-tx', 44),
      created: '2020-08-08T00:00:00.000Z',
    });
    const bulkReplaceTx = await this.driver.beginTransaction();
    const txBulkReplaceBefore = await bulkReplaceTx.get<Item>(
      logger,
      'items',
      'bulk-replace-tx',
    );
    const txBulkReplaceUpdate = await bulkReplaceTx.bulkUpdate<Item>(
      logger,
      'items',
      'item',
      { id: { operator: Operators.EQUAL, value: 'bulk-replace-tx' } },
      { modified: '2026-08-27T04:00:00.000Z' },
    );
    const txBulkReplaceAfterBulk = await bulkReplaceTx.get<Item>(
      logger,
      'items',
      'bulk-replace-tx',
    );
    const txBulkReplaceResult =
      txBulkReplaceAfterBulk.isOk() && txBulkReplaceAfterBulk.value.value
        ? await bulkReplaceTx.replace(
            logger,
            'items',
            txBulkReplaceAfterBulk.value.value.cas,
            {
              ...base('bulk-replace-tx', 45),
              created: '2099-08-08T00:00:00.000Z',
            },
          )
        : null;
    const txBulkReplaceCommit = await bulkReplaceTx.commit();
    const txBulkReplaceFinal = await this.driver.get<Item>(
      logger,
      'items',
      'bulk-replace-tx',
    );
    const txBulkReplaceStale =
      txBulkReplaceBefore.isOk() && txBulkReplaceBefore.value.value
        ? await this.driver.replace(
            logger,
            'items',
            txBulkReplaceBefore.value.value.cas,
            base('bulk-replace-tx', 46),
          )
        : null;
    return Response.json({
      insertCas: inserted.isOk() ? inserted.value.value.cas.value : null,
      duplicateCode: duplicate.isErr() ? duplicate.error.data.pgCode : null,
      settled: many.isOk() ? many.value.value.map((x) => x.status) : [],
      emptyFilter: emptyFilter.isOk() && emptyFilter.value.value.affected === 0,
      emptyUpdates:
        emptyUpdates.isOk() && emptyUpdates.value.value.affected === 0,
      emptyTxFilter:
        emptyTxFilter.isOk() && emptyTxFilter.value.value.affected === 0,
      emptyTxUpdates:
        emptyTxUpdates.isOk() && emptyTxUpdates.value.value.affected === 0,
      bulkDeletedSkip:
        bulkDeletedSkip.isOk() && bulkDeletedSkip.value.value.affected === 0,
      txDeletedSkip:
        txDeletedSkip.isOk() && txDeletedSkip.value.value.affected === 0,
      arrayCollisionRejected,
      incompatibleIndexRejected,
      upsertSettled: upsertMany.isOk()
        ? upsertMany.value.value.map((x) => x.status)
        : [],
      ordered: filtered.isOk() ? filtered.value.value.map((x) => x.id) : [],
      directFindPage:
        directFiltered.isOk() &&
        directFiltered.value.value.map((x) => x.id).join(',') ===
          'limit-502,limit-503,limit-504',
      directCount: directCount.isOk() && directCount.value.value === 501,
      directBulkAffected:
        directBulk.isOk() && directBulk.value.value.affected === 2,
      directRemoveCasRejected: directRemoveWrongCas.isErr(),
      customUniqueIndexContract,
      directRemoveAbsent:
        directRemoveAbsent.isOk() && !directRemoveAbsent.value.value.removed,
      txFindPage:
        txFiltered.isOk() &&
        txFiltered.value.value.map((x) => x.id).join(',') ===
          'limit-8,limit-7,limit-6',
      directBulkReplaceAdvanced:
        directBulkReplaceUpdate.isOk() &&
        directBulkReplaceUpdate.value.value.affected === 1 &&
        directBulkReplaceBefore.isOk() &&
        directBulkReplaceBefore.value.value &&
        directBulkReplaceAfterBulk.isOk() &&
        directBulkReplaceAfterBulk.value.value &&
        directBulkReplaceResult?.isOk() &&
        directBulkReplaceFinal.isOk() &&
        directBulkReplaceFinal.value.value?.value.created ===
          '2020-07-07T00:00:00.000Z' &&
        Number(directBulkReplaceResult.value.value.cas.value) >
          Number(directBulkReplaceAfterBulk.value.value.cas.value),
      directBulkReplaceStaleRejected: directBulkReplaceStale?.isErr() ?? false,
      txBulkReplaceAdvanced:
        txBulkReplaceUpdate.isOk() &&
        txBulkReplaceUpdate.value.value.affected === 1 &&
        txBulkReplaceBefore.isOk() &&
        txBulkReplaceBefore.value.value &&
        txBulkReplaceAfterBulk.isOk() &&
        txBulkReplaceAfterBulk.value.value &&
        txBulkReplaceResult?.isOk() &&
        txBulkReplaceCommit.isOk() &&
        txBulkReplaceFinal.isOk() &&
        txBulkReplaceFinal.value.value?.value.created ===
          '2020-08-08T00:00:00.000Z' &&
        Number(txBulkReplaceResult.value.value.cas.value) >
          Number(txBulkReplaceAfterBulk.value.value.cas.value),
      txBulkReplaceStaleRejected: txBulkReplaceStale?.isErr() ?? false,
      txCount: txCount.isOk() && txCount.value.value === 11,
      txBulkAffected: txBulk.isOk() && txBulk.value.value.affected === 4,
      txRemoveCasRejected: txRemoveWrongCas.isErr(),
      txRemoveAbsent:
        txRemoveAbsent.isOk() && !txRemoveAbsent.value.value.removed,
      txRemovePhysical:
        txRemoved?.isOk() &&
        txRemoved.value.value.removed &&
        txRemoveCommit.isOk() &&
        txRemovedGet.isOk() &&
        txRemovedGet.value.value === undefined &&
        txRemoveRow.length === 0,
      compositeIndexUsed: queryPlan.some(
        (row) =>
          typeof row.detail === 'string' &&
          row.detail.includes('type_rank_replay_idx') &&
          row.detail.includes('type=?') &&
          row.detail.includes('val_rank>?'),
      ),
      affected: bulk.isOk() ? bulk.value.value.affected : -1,
      active: active.isOk() ? active.value.value.map((x) => x.id).sort() : [],
      hiddenGet: hiddenGet.isOk() && hiddenGet.value.value === undefined,
      hiddenMany: hiddenMany.isOk() && hiddenMany.value.value.length === 0,
      hiddenExists: hiddenExists.isOk() && !hiddenExists.value.value,
      hiddenTxGet: hiddenTxGet.isOk() && hiddenTxGet.value.value === undefined,
      hiddenTxMany:
        hiddenTxMany.isOk() && hiddenTxMany.value.value.length === 0,
      hiddenTxExists: hiddenTxExists.isOk() && !hiddenTxExists.value.value,
      unfilteredPartition:
        unfilteredPartition.isOk() &&
        unfilteredPartition.value.value.some((x) => x.id === 'other-row'),
      arraySchemaReady,
      findDefault: limitFind.isOk() && limitFind.value.value.length === 100,
      partitionDefault:
        limitPartition.isOk() && limitPartition.value.value.length === 1000,
      partition: partition.isOk()
        ? partition.value.value.map((x) => x.id).sort()
        : [],
      partitions: partitions.isOk() ? partitions.value.value : [],
      undeclared: undeclared.isErr(),
      strictRejected,
      readYourWrites: readYourWrites.isOk() && !!readYourWrites.value.value,
      replaceAdvanced:
        replacedC?.isOk() && replacedC.value.value.cas.value === '2',
      removeUpsertNoAba:
        abaBefore.isOk() &&
        abaBefore.value.value &&
        abaRemoved.isOk() &&
        abaUpsert.isOk() &&
        abaCommit.isOk() &&
        abaUpsert.value.value.cas.value === '2' &&
        abaAfter.isOk() &&
        abaAfter.value.value?.value.created === '2020-03-03T00:00:00.000Z',
      directUpsertManyPreservedCreated:
        originalB.isOk() &&
        originalB.value.value &&
        afterUpsertManyB.isOk() &&
        afterUpsertManyB.value.value?.value.created ===
          originalB.value.value.value.created,
      directUpsertPreservedCreated:
        directBefore.isOk() &&
        directBefore.value.value &&
        directUpsertResult.isOk() &&
        directAfter.isOk() &&
        directAfter.value.value?.value.created === '2020-02-02T00:00:00.000Z',
      getManyOrder:
        orderedMany.isOk() &&
        orderedMany.value.value.every((x) => x.cas.value.length > 0) &&
        orderedMany.value.value.map((x) => x.value.id).join(',') === 'b,d',
      directBulkCreatedPreserved:
        directCreatedBefore.isOk() &&
        directCreatedBefore.value.value &&
        directCreatedBulk.isOk() &&
        directCreatedAfter.isOk() &&
        directCreatedAfter.value.value?.value.created ===
          directCreatedBefore.value.value.value.created,
      txBulkCreatedPreserved:
        txCreatedBefore.isOk() &&
        txCreatedBefore.value.value &&
        txCreatedBulk.isOk() &&
        txCreatedCommit.isOk() &&
        txCreatedAfter.isOk() &&
        txCreatedAfter.value.value?.value.created ===
          txCreatedBefore.value.value.value.created,
      staleReplaceRejected: staleReplace.isErr(),
      replacePreservedCreated:
        originalC.isOk() &&
        originalC.value.value &&
        replacedCGet.isOk() &&
        replacedCGet.value.value?.value.created ===
          originalC.value.value.value.created,
      txReplacePreservedCreated:
        txReplaceCommit.isOk() &&
        txReplaceResult?.isOk() &&
        txReplaceAfter.isOk() &&
        txReplaceAfter.value.value?.value.created ===
          '2020-01-01T00:00:00.000Z',
      removed:
        removedC.isOk() &&
        removedC.value.value.removed &&
        removedCGet.isOk() &&
        removedCGet.value.value === undefined,
      directRemovePhysical:
        directRemoved?.isOk() &&
        directRemoved.value.value.removed &&
        directRemovedGet.isOk() &&
        directRemovedGet.value.value === undefined &&
        directRemoveRow.length === 0,
      directAbaNoAba:
        directAbaBefore.isOk() &&
        directAbaBefore.value.value &&
        directAbaRemove.isOk() &&
        directAbaUpsert.isOk() &&
        directAbaUpsert.value.value.cas.value === '2' &&
        directAbaAfter.isOk() &&
        directAbaAfter.value.value?.value.created ===
          '2020-06-06T00:00:00.000Z',
      inactiveInsertMany: inactiveInsertMany.isErr(),
      atomicMultiCollectionCommit:
        atomicEWrite.isOk() &&
        atomicFWrite.isOk() &&
        atomicLimitWrite.isOk() &&
        atomicCommit.isOk() &&
        atomicE.isOk() &&
        atomicE.value.value?.value.rank === 33 &&
        atomicLimit.isOk() &&
        atomicLimit.value.value?.value.id === 'atomic-limit',
      atomicMultiCollectionRollback:
        atomicRollbackInsert.isOk() &&
        atomicRollbackLimit.isOk() &&
        atomicMultiCollectionRollback.isOk() &&
        atomicRollbackResult.isOk() &&
        atomicRollbackResult.value.value === undefined &&
        atomicRollbackLimitResult.isOk() &&
        atomicRollbackLimitResult.value.value === undefined,
      directAccessRejected,
      directWriteRejected:
        directWriteRejected &&
        directWriteAfter.isOk() &&
        directWriteAfter.value.value === undefined,
      queuedTransactionsFifo:
        queuedFirstCommit.isOk() &&
        queuedSecondCommit.isOk() &&
        queuedSecondSeesFirst.isOk() &&
        queuedSecondSeesFirst.value.value?.value.id === 'queued-first' &&
        (await this.driver.get<Item>(logger, 'items', 'queued-first')).isOk() &&
        (await this.driver.get<Item>(logger, 'items', 'queued-second')).isOk(),
      rolledBack:
        rolledBackResult.isOk() && rolledBackResult.value.value === undefined,
      committed:
        commit.isOk() &&
        committedResult.isOk() &&
        committedResult.value.value !== undefined,
      disposeRolledBack:
        uncommittedInsertSucceeded &&
        uncommitted.isOk() &&
        uncommitted.value.value === undefined,
    });
  }
}
export default {
  fetch(request: Request, env: { DURABLE: DurableObjectNamespace }) {
    const path = new URL(request.url).pathname;
    return env.DURABLE.get(env.DURABLE.idFromName(path)).fetch(
      new Request(`https://do${path}`),
    );
  },
};
