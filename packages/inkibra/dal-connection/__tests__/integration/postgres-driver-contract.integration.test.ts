import { describe, expect, test } from 'bun:test';
import { SQL } from 'bun';
import { drizzle } from 'drizzle-orm/bun-sql';
import { Operators } from '@inkibra/filters';
import { init } from '@inkibra/logger';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../../collection-builder';
import { Index, Key } from '../../declarations';
import { createBunSqlConnectionDriver } from '../../bun-sql-driver';
import {
  type DrizzleConfiguration,
  DrizzleDriver,
} from '../../drivers/drizzle-driver';
import { runDriverContractSuite } from '../driver-contract-suite';
import { exerciseModelUpgrades } from '../model-upgrade-contract';

const connectionString = process.env.DAL_POSTGRES_INTEGRATION_URL;
if (
  connectionString !== undefined &&
  !connectionString.startsWith('postgres://') &&
  !connectionString.startsWith('postgresql://')
) {
  throw new Error(
    'DAL_POSTGRES_INTEGRATION_URL must be a PostgreSQL connection URL',
  );
}

describe.skipIf(connectionString === undefined)(
  'PostgreSQL container contracts',
  () => {
    if (connectionString === undefined) return;

    runDriverContractSuite({
      tier: 'postgres-container',
      create: async () => {
        const driver = new DrizzleDriver({
          connectionString,
          maxConnections: 4,
        });
        return {
          driver,
          close: () => driver.disconnect(),
        };
      },
    });

    test('stored model upgrades step, resume and complete over PostgreSQL', async () => {
      const driver = new DrizzleDriver({ connectionString, maxConnections: 4 });
      try {
        const facts = await exerciseModelUpgrades(
          driver,
          init('model-upgrade-contract'),
        );
        // The same facts as PGlite and Durable Object SQLite (model-upgrade.test.ts).
        expect(facts.steps.map((step) => step.state)).toEqual([
          'in-progress',
          'in-progress',
          'in-progress',
          'stalled',
          'complete',
          'complete',
        ]);
        expect(facts.status).toEqual({
          state: 'complete',
          converted: 8,
          remaining: 0,
          completed: true,
        });
        expect(facts.calls.versionlessUpsertRefused).toBe(true);
        // Racing steps lose no conversions from the marker's count.
        expect(facts.concurrent).toEqual({
          state: 'complete',
          remaining: 0,
          converted: 6,
          stepsConverted: 6,
        });
        // The tombstone converted in place and is still found.
        expect(facts.tombstones).toEqual([{ id: 'n0', body: 'deleted' }]);
        expect(facts.calls.fragments).toEqual([
          ['c1:0', 'hello'],
          ['c1:1', 'world'],
        ]);
      } finally {
        await driver.disconnect();
      }
    });

    test('reports provisioning and ensures search-index extensions for externally managed schemas', async () => {
      const logger = init('provisioning-contract');
      const managed = new DrizzleDriver({
        connectionString,
        maxConnections: 1,
      });
      const external = new DrizzleDriver({
        connectionString,
        maxConnections: 1,
        schemaManagement: 'external',
      });
      type Doc = ModelBase & { type: 'doc'; title: string };
      const collection = defineCollection('provisioning_contract')
        .addModel('doc', {
          version: 0,
          indexes: { titleFragments: Index.substring({ fields: ['title'] }) },
          discriminator: discriminatorByType<Doc>('doc'),
        })
        .build();
      try {
        const before = await collection.isProvisioned(logger, external);
        expect(before.isOk() && before.value.value).toBe(false);
        expect(
          await external.ensureExtensions(logger, [collection.schema]),
        ).toEqual(['pg_trgm']);
        const client = new SQL(connectionString, { max: 1 });
        try {
          const installed =
            await client`SELECT extname FROM pg_extension WHERE extname = 'pg_trgm'`;
          expect([...installed]).toEqual([{ extname: 'pg_trgm' }]);
        } finally {
          await client.close();
        }
        await collection.initialize(logger, managed, {
          createIfNotExists: true,
        });
        const after = await collection.isProvisioned(logger, external);
        expect(after.isOk() && after.value.value).toBe(true);
      } finally {
        await managed.disconnect();
        await external.disconnect();
      }
    });

    test('Bun SQL preserves declared scalar and array operands and bulk JSON updates', async () => {
      type Item = ModelBase & {
        type: 'native_item';
        label: string;
        active: boolean;
        rank: number;
        tags: string[];
      };
      const client = new SQL(connectionString, { max: 1 });
      const driver = DrizzleDriver.fromDb({
        db: drizzle(client),
        client,
        driverType: 'bun-sql',
      });
      const logger = init('native-json-contract');
      const collection = defineCollection('native_json_contract')
        .addModel('native_item', {
          version: 0,
          indexes: {
            byLabel: Index.value({ fields: ['label', 'active', 'rank'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          discriminator: discriminatorByType<Item>('native_item'),
        })
        .build();
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        const model = collection.bind(driver).models.native_item;
        const inserted = await model.insert(logger, {
          id: 'native-json-item',
          type: 'native_item',
          label: 'member"quoted',
          active: true,
          rank: 7,
          tags: ['blue', 'green'],
        });
        if (inserted.isErr()) throw inserted.error;
        const equal = await model.findOne(logger, {
          filter: {
            label: { operator: Operators.EQUAL, value: 'member"quoted' },
            active: { operator: Operators.EQUAL, value: true },
            rank: { operator: Operators.EQUAL, value: 7 },
          },
        });
        if (equal.isErr()) throw equal.error;
        expect(equal.value.value?.id).toBe('native-json-item');
        for (const operator of [Operators.IN, Operators.NOT_IN] as const) {
          const found = await model.findOne(logger, {
            filter: {
              label: {
                operator,
                values:
                  operator === Operators.IN ? ['member"quoted'] : ['other'],
              },
            },
          });
          if (found.isErr()) throw found.error;
          expect(found.value.value?.id).toBe('native-json-item');
        }
        for (const operator of [
          Operators.ANY_IN,
          Operators.EVERY_IN,
        ] as const) {
          const found = await model.findOne(logger, {
            filter: {
              label: { operator: Operators.EQUAL, value: 'member"quoted' },
            },
            refine: { tags: { operator, values: ['blue'] } },
          });
          if (found.isErr()) throw found.error;
          expect(found.value.value?.id).toBe('native-json-item');
        }
        const updated = await driver.bulkUpdate<Item>(
          logger,
          'native_json_contract',
          'native_item',
          { id: { operator: Operators.EQUAL, value: 'native-json-item' } },
          { label: 'updated', active: false, rank: 9, tags: ['red'] },
        );
        if (updated.isErr()) throw updated.error;
        const stored = await model.get(logger, 'native-json-item');
        if (stored.isErr()) throw stored.error;
        expect(stored.value.value?.value).toMatchObject({
          label: 'updated',
          active: false,
          rank: 9,
          tags: ['red'],
        });
      } finally {
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS native_json_contract',
        );
        await driver.disconnect();
      }
    });

    test('drops the generated columns declared models used to store, without rewriting the table', async () => {
      type Post = ModelBase & {
        type: 'retired_post';
        postId: string;
        tags: string[];
      };
      const logger = init('retired-columns-contract');
      const driver = new DrizzleDriver({ connectionString, maxConnections: 1 });
      const collection = defineCollection('retired_columns_pg')
        .addPartition('post', { key: [Key.text()] })
        .addModel('retired_post', {
          version: 0,
          indexes: { byTags: Index.array({ fields: ['tags'] }) },
          partitions: { post: ['postId'] },
          discriminator: discriminatorByType<Post>('retired_post'),
        })
        .build();
      const inspector = new SQL(connectionString, { max: 1 });
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        // The columns an earlier release stored for this declaration.
        await inspector.unsafe(
          `ALTER TABLE retired_columns_pg ADD COLUMN part_post text GENERATED ALWAYS AS (CASE WHEN type = 'retired_post' THEN data->>'postId' END) STORED, ADD COLUMN arr_tags jsonb GENERATED ALWAYS AS (data->'tags') STORED`,
        );
        const inserted = await collection
          .bind(driver)
          .models.retired_post.insert(logger, {
            id: 'post-1',
            type: 'retired_post',
            postId: 'p1',
            tags: ['blue'],
          });
        if (inserted.isErr()) throw inserted.error;
        const before = Number(
          (
            await inspector.unsafe(
              `SELECT pg_relation_filenode('retired_columns_pg') AS node`,
            )
          )[0].node,
        );
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        const columns = (await inspector.unsafe(
          `SELECT column_name FROM information_schema.columns WHERE table_name = 'retired_columns_pg' ORDER BY ordinal_position`,
        )) as { column_name: string }[];
        expect(columns.map((row) => row.column_name)).not.toContain(
          'part_post',
        );
        expect(columns.map((row) => row.column_name)).not.toContain('arr_tags');
        expect(
          Number(
            (
              await inspector.unsafe(
                `SELECT pg_relation_filenode('retired_columns_pg') AS node`,
              )
            )[0].node,
          ),
        ).toBe(before);
        const bundle = await collection
          .bind(driver)
          .partition('post')
          .get(logger, { key: ['p1'] });
        if (bundle.isErr()) throw bundle.error;
        expect(bundle.value.value.retired_post.map((row) => row.id)).toEqual([
          'post-1',
        ]);
        const values = await collection
          .bind(driver)
          .listDistinctPartitionValues(logger, 'post');
        if (values.isErr()) throw values.error;
        expect(values.value.value).toEqual(['p1']);
      } finally {
        await inspector.close();
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS retired_columns_pg',
        );
        await driver.disconnect();
      }
    });

    test('declared arrays get a partial GIN index the containment predicate can use', async () => {
      type Tagged = ModelBase & {
        type: 'gin_tagged';
        label: string;
        tags: string[];
      };
      const client = new SQL(connectionString, { max: 1 });
      const driver = DrizzleDriver.fromDb({
        db: drizzle(client),
        client,
        driverType: 'bun-sql',
      });
      const logger = init('array-gin-contract');
      const collection = defineCollection('array_gin_contract')
        .addModel('gin_tagged', {
          version: 0,
          indexes: {
            byLabel: Index.value({ fields: ['label'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          discriminator: discriminatorByType<Tagged>('gin_tagged'),
        })
        .build();
      const inspector = new SQL(connectionString, { max: 1 });
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        await inspector.unsafe(`
          INSERT INTO array_gin_contract (id, type, version, created, modified, data)
          SELECT 'row-' || x, 'gin_tagged', 0, now(), now(),
            jsonb_build_object('label', 'l' || x, 'tags', jsonb_build_array('t' || (x % 50), CASE WHEN x = 7 THEN 'blue' ELSE 'red' END))
          FROM generate_series(1, 3000) AS x`);
        await inspector.unsafe('ANALYZE array_gin_contract');
        const indexes = (await inspector.unsafe(
          `SELECT indexname FROM pg_indexes WHERE tablename = 'array_gin_contract' ORDER BY indexname`,
        )) as { indexname: string }[];
        expect(indexes.map((row) => row.indexname)).toContain(
          'array_gin_contract_gin_tagged_arr_tags',
        );
        expect(indexes.map((row) => row.indexname)).not.toContain(
          'array_gin_contract_arr_tags_gin_idx',
        );
        // Small tables favour a sequential scan; this asks only whether the index can serve.
        await inspector.unsafe('SET enable_seqscan = off');
        const plan = await inspector.unsafe(
          `EXPLAIN SELECT id FROM array_gin_contract WHERE type = 'gin_tagged' AND (data -> 'tags') @> '["blue"]'::jsonb`,
        );
        await inspector.unsafe('RESET enable_seqscan');
        expect(
          plan
            .map((row: Record<string, string>) => Object.values(row)[0])
            .join('\n'),
        ).toContain('array_gin_contract_gin_tagged_arr_tags');
        const found = await collection
          .bind(driver)
          .models.gin_tagged.find(logger, {
            filter: { label: { operator: Operators.GREATER_THAN, value: '' } },
            refine: { tags: { operator: Operators.ANY_IN, values: ['blue'] } },
          });
        if (found.isErr()) throw found.error;
        expect(found.value.value.map((row) => row.id)).toEqual(['row-7']);
      } finally {
        await inspector.close();
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS array_gin_contract',
        );
        await driver.disconnect();
      }
    });

    test('the planner probes an array index rather than filter a broad scalar path', async () => {
      // The scalar filter selects every row of the owner; the array value is on
      // one. Without statistics on the array expression the planner prices any
      // containment at 1% of the table and filters the owner's rows instead.
      type Tagged = ModelBase & {
        type: 'stx_tagged';
        owner: string;
        tags: string[];
      };
      const statements: { query: string; params: unknown[] }[] = [];
      const client = new SQL(connectionString, { max: 1 });
      const driver = DrizzleDriver.fromDb({
        db: drizzle(client, {
          logger: {
            logQuery: (query, params) => statements.push({ query, params }),
          },
        }),
        client,
        driverType: 'bun-sql',
      });
      const external = new DrizzleDriver({
        connectionString,
        maxConnections: 1,
        schemaManagement: 'external',
      });
      const logger = init('array-statistics-contract');
      const collection = defineCollection('array_stx_contract')
        .addModel('stx_tagged', {
          version: 0,
          indexes: {
            byOwner: Index.value({ fields: ['owner'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          discriminator: discriminatorByType<Tagged>('stx_tagged'),
        })
        .build();
      const inspector = new SQL(connectionString, { max: 1 });
      const planFor = async (statement: {
        query: string;
        params: unknown[];
      }) => {
        await inspector.unsafe('DEALLOCATE ALL');
        await inspector.unsafe(`PREPARE stx_find AS ${statement.query}`);
        const rows = await inspector.unsafe(
          `EXPLAIN EXECUTE stx_find(${statement.params
            .map((param) =>
              typeof param === 'number'
                ? String(param)
                : `'${String(param).replaceAll("'", "''")}'`,
            )
            .join(', ')})`,
        );
        return rows
          .map((row: Record<string, string>) => Object.values(row)[0])
          .join('\n');
      };
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        await inspector.unsafe(`
          INSERT INTO array_stx_contract (id, type, version, created, modified, data)
          SELECT 'row-' || x, 'stx_tagged', 0, now(), now(),
            jsonb_build_object('owner', CASE WHEN x % 10 = 0 THEN 'big' ELSE 'other-' || x END, 'tags', jsonb_build_array('tag-' || x))
          FROM generate_series(1, 20000) AS x`);
        // As autovacuum would: merges the GIN pending list the inserts filled,
        // which the planner otherwise prices as a full scan of that list.
        await inspector.unsafe('VACUUM ANALYZE array_stx_contract');
        const model = collection.bind(driver).models.stx_tagged;
        statements.length = 0;
        const found = await model.find(logger, {
          filter: { owner: { operator: Operators.EQUAL, value: 'big' } },
          refine: { tags: { operator: Operators.ANY_IN, values: ['tag-70'] } },
        });
        if (found.isErr()) throw found.error;
        expect(found.value.value.map((row) => row.id)).toEqual(['row-70']);
        const read = statements.find((statement) =>
          /FROM "array_stx_contract"/.test(statement.query),
        );
        if (read === undefined) throw new Error('find statement not captured');
        expect(await planFor(read)).toContain(
          'array_stx_contract_stx_tagged_arr_tags',
        );

        // drizzle-kit manages deployed schemas and cannot declare statistics.
        await inspector.unsafe(
          'DROP STATISTICS IF EXISTS array_stx_contract_arr_tags_stx',
        );
        await inspector.unsafe('ANALYZE array_stx_contract');
        expect(await planFor(read)).not.toContain(
          'array_stx_contract_stx_tagged_arr_tags',
        );
        expect(
          await external.ensureArrayStatistics(logger, [collection.schema]),
        ).toEqual(['array_stx_contract_arr_tags_stx']);
        expect(
          await external.ensureArrayStatistics(logger, [collection.schema]),
        ).toEqual([]);
        expect(await planFor(read)).toContain(
          'array_stx_contract_stx_tagged_arr_tags',
        );
      } finally {
        await inspector.close();
        await external.disconnect();
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS array_stx_contract',
        );
        await driver.disconnect();
      }
    });

    test('a partition page is one ordered scan of the partition index', async () => {
      type Post = ModelBase & { type: 'page_post'; postId: string };
      type Reply = ModelBase & {
        type: 'page_reply';
        target: { postId: string };
      };
      const statements: { query: string; params: unknown[] }[] = [];
      const client = new SQL(connectionString, { max: 1 });
      const driver = DrizzleDriver.fromDb({
        db: drizzle(client, {
          logger: {
            logQuery: (query, params) => statements.push({ query, params }),
          },
        }),
        client,
        driverType: 'bun-sql',
      });
      const logger = init('partition-page-contract');
      const collection = defineCollection('partition_page_pg')
        .addPartition('post', { key: [Key.text()] })
        .addModel('page_post', {
          version: 0,
          indexes: { byPost: Index.value({ fields: ['postId'] }) },
          partitions: { post: ['postId'] },
          discriminator: discriminatorByType<Post>('page_post'),
        })
        .addModel('page_reply', {
          version: 0,
          indexes: {},
          partitions: { post: ['target.postId'] },
          discriminator: discriminatorByType<Reply>('page_reply'),
        })
        .build();
      const inspector = new SQL(connectionString, { max: 1 });
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        let tick = 0;
        const bound = collection.bind(driver, {
          now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
        });
        const posted = await bound.models.page_post.insert(logger, {
          id: 'post-hot',
          type: 'page_post',
          postId: 'hot',
        });
        if (posted.isErr()) throw posted.error;
        await inspector.unsafe(`
          INSERT INTO partition_page_pg (id, type, version, created, modified, data)
          SELECT 'reply-' || x, 'page_reply', 0, timestamptz '2026-02-01' + x * interval '1 second',
            timestamptz '2026-02-01' + x * interval '1 second',
            jsonb_build_object('target', jsonb_build_object('postId', CASE WHEN x % 10 = 0 THEN 'hot' ELSE 'cold-' || x END))
          FROM generate_series(1, 5000) AS x`);
        await inspector.unsafe('ANALYZE partition_page_pg');
        statements.length = 0;
        const page = await bound
          .partition('post')
          .page(logger, { key: ['hot'], limit: 3 });
        if (page.isErr()) throw page.error;
        expect(page.value.value.rows.map((row) => row.id)).toEqual([
          'reply-5000',
          'reply-4990',
          'reply-4980',
        ]);
        const read = statements.find((statement) =>
          /FROM "partition_page_pg"/.test(statement.query),
        );
        if (read === undefined) throw new Error('page statement not captured');
        const plan = await inspector.unsafe(
          `EXPLAIN ${read.query.replace(/\$(\d+)/g, (_, position: string) => {
            const value = read.params[Number(position) - 1];
            return typeof value === 'number'
              ? String(value)
              : `'${String(value).replaceAll("'", "''")}'`;
          })}`,
        );
        const text = plan
          .map((row: Record<string, string>) => Object.values(row)[0])
          .join('\n');
        expect(text).toContain('partition_page_pg_partition_post');
        expect(text).not.toContain('Sort');
        // A relationship correlates through the same index: one probe per candidate.
        statements.length = 0;
        const withReplies = await bound.models.page_post.find(logger, {
          filter: { postId: { operator: Operators.EQUAL, value: 'hot' } },
          having: [{ partition: 'post', model: 'page_reply' }],
        });
        if (withReplies.isErr()) throw withReplies.error;
        expect(withReplies.value.value.map((row) => row.id)).toEqual([
          'post-hot',
        ]);
        const related = statements.find((statement) =>
          /EXISTS/.test(statement.query),
        );
        if (related === undefined)
          throw new Error('relationship statement not captured');
        const relatedPlan = await inspector.unsafe(
          `EXPLAIN ${related.query.replace(
            /\$(\d+)/g,
            (_, position: string) => {
              const value = related.params[Number(position) - 1];
              return typeof value === 'number'
                ? String(value)
                : `'${String(value).replaceAll("'", "''")}'`;
            },
          )}`,
        );
        expect(
          relatedPlan
            .map((row: Record<string, string>) => Object.values(row)[0])
            .join('\n'),
        ).toContain('partition_page_pg_partition_post');
      } finally {
        await inspector.close();
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS partition_page_pg',
        );
        await driver.disconnect();
      }
    });

    test('per-type indexes stay usable when PostgreSQL caches a generic plan', async () => {
      // Named prepared statements switch to a value-independent plan after a few
      // executions. A bound `type = $1` cannot prove a partial index's
      // `WHERE type = 'x'`, so a generic plan would scan every row of the type.
      type Item = ModelBase & { type: 'generic_item'; label: string };
      type Other = ModelBase & { type: 'generic_other'; label: string };
      const statements: { query: string; params: unknown[] }[] = [];
      const client = new SQL(connectionString, { max: 1 });
      const driver = DrizzleDriver.fromDb({
        db: drizzle(client, {
          logger: {
            logQuery: (query, params) => statements.push({ query, params }),
          },
        }),
        client,
        driverType: 'bun-sql',
      });
      const logger = init('generic-plan-contract');
      const collection = defineCollection('generic_plan_contract')
        .addModel('generic_item', {
          version: 0,
          indexes: { byLabel: Index.value({ fields: ['label'] }) },
          discriminator: discriminatorByType<Item>('generic_item'),
        })
        .addModel('generic_other', {
          version: 0,
          indexes: {},
          discriminator: discriminatorByType<Other>('generic_other'),
        })
        .build();
      const inspector = new SQL(connectionString, { max: 1 });
      try {
        await collection.initialize(logger, driver, {
          createIfNotExists: true,
        });
        await inspector.unsafe(`
          INSERT INTO generic_plan_contract (id, type, version, created, modified, data)
          SELECT 'other-' || x, 'generic_other', 0, now(), now(), jsonb_build_object('label', 'label-' || x)
          FROM generate_series(1, 5000) AS x`);
        const model = collection.bind(driver).models.generic_item;
        for (const label of ['wanted', 'other-a', 'other-b']) {
          const inserted = await model.insert(logger, {
            id: `item-${label}`,
            type: 'generic_item',
            label,
          });
          if (inserted.isErr()) throw inserted.error;
        }
        await inspector.unsafe('ANALYZE generic_plan_contract');
        statements.length = 0;
        const found = await model.find(logger, {
          filter: { label: { operator: Operators.EQUAL, value: 'wanted' } },
        });
        if (found.isErr()) throw found.error;
        expect(found.value.value.map((item) => item.id)).toEqual([
          'item-wanted',
        ]);
        const read = statements.find((statement) =>
          /FROM "generic_plan_contract"/.test(statement.query),
        );
        if (read === undefined) throw new Error('find statement not captured');
        await inspector.unsafe('SET plan_cache_mode = force_generic_plan');
        await inspector.unsafe(`PREPARE generic_find AS ${read.query}`);
        const plan = await inspector.unsafe(
          `EXPLAIN EXECUTE generic_find(${read.params
            .map((param) => `'${String(param).replaceAll("'", "''")}'`)
            .join(', ')})`,
        );
        const text = plan
          .map((row: Record<string, string>) => Object.values(row)[0])
          .join('\n');
        expect(text).toContain('generic_plan_contract_generic_item_byLabel');
      } finally {
        await inspector.close();
        await driver.executeRaw(
          logger,
          'DROP TABLE IF EXISTS generic_plan_contract',
        );
        await driver.disconnect();
      }
    });
  },
);

describe.skipIf(connectionString === undefined)(
  'PostgreSQL container: beginTransaction failures',
  () => {
    // A transaction that fails before its callback runs must reject, on the
    // postgres.js client production uses as on PGlite: it used to wait
    // forever for a readiness signal the failed transaction never sent.
    test('rejects on a disconnected postgres.js client instead of hanging', async () => {
      if (connectionString === undefined) return;
      const driver = new DrizzleDriver({ connectionString, maxConnections: 1 });
      await driver.disconnect();
      const outcome = await Promise.race([
        driver.beginTransaction().then(
          () => 'began',
          () => 'rejected',
        ),
        Bun.sleep(5_000).then(() => 'hung'),
      ]);
      expect(outcome).toBe('rejected');
    });

    // #1446: a client pool queues for a connection with no limit. With the
    // pool's only connection held, the next begin must fail within the
    // bound, and the connection it gets later must not stay in a transaction.
    // postgres.js is the Workers client; Bun's own is an inKibra Cell's
    // (`recordless.web-cells/postgres-driver.bun.ts`).
    test.each([
      [
        'postgres.js',
        (configuration: DrizzleConfiguration) =>
          new DrizzleDriver(configuration),
      ],
      ['Bun SQL', createBunSqlConnectionDriver],
    ] as const)(
      '%s: rejects with TX_BEGIN_TIMEOUT when the pool has no free connection, and releases the late one',
      async (_client, createDriver) => {
        if (connectionString === undefined) return;
        const driver = createDriver({
          connectionString,
          maxConnections: 1,
          acquireTimeoutMs: 300,
        });
        const inspector = new SQL(connectionString);
        try {
          // Rolls back on a failed assertion, so disconnect() never waits on it.
          await using holder = await driver.beginTransaction();
          const started = performance.now();
          const waiting = await Promise.race([
            driver.beginTransaction().then(
              () => 'began',
              (error: unknown) => error,
            ),
            Bun.sleep(5_000).then(() => 'hung'),
          ]);
          expect(waiting).toMatchObject({
            code: 'TX_BEGIN_TIMEOUT',
            data: { timeoutMs: 300 },
          });
          expect(performance.now() - started).toBeLessThan(2_000);

          expect((await holder.commit()).isOk()).toBe(true);
          const next = await driver.beginTransaction();
          expect((await next.commit()).isOk()).toBe(true);
          const stuck = await inspector.unsafe(
            `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'`,
          );
          expect(stuck[0].n).toBe(0);
        } finally {
          await inspector.close();
          await driver.disconnect();
        }
      },
    );
  },
);
