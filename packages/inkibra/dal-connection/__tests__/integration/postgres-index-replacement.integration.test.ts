import { describe, expect, test } from 'bun:test';
import { Logger } from '@inkibra/logger';
import { sql, type SQLWrapper } from 'drizzle-orm';
import { jsonb, pgTable, text, uniqueIndex } from 'drizzle-orm/pg-core';
import { pushSchema } from 'drizzle-kit/api';
import { DrizzleDriver } from '../../drivers/drizzle-driver';
import {
  planSchemaMaintenance,
  type SchemaMaintenanceStep,
} from '../../drivers/postgres-schema-maintenance';

const connectionString = process.env.DAL_POSTGRES_INTEGRATION_URL;
const logger = Logger.createLogger('index-replacement', {}, 'fatal');
const columns = { id: text('id').primaryKey(), data: jsonb('data').notNull() };
/** The release before: unique by code. */
const before = pgTable('replace_probe', columns, () => [
  uniqueIndex('replace_probe_code_idx').on(sql`(data->>'code')`),
]);
/** The release after: the same name, unique by tenant and code. */
const after = pgTable('replace_probe', columns, () => [
  uniqueIndex('replace_probe_code_idx').on(
    sql`(data->>'tenant')`,
    sql`(data->>'code')`,
  ),
]);

type Rows = { rows: Record<string, unknown>[] };
type Db = { execute(query: string | SQLWrapper): Promise<Rows> };
type Pushable = Parameters<typeof pushSchema>[1];

/** What drizzle-kit's push would run for `table`. */
async function statements(db: Db, table: typeof before) {
  const { statementsToExecute } = await pushSchema(
    { table },
    // drizzle-kit uses only `execute` and reads `result.rows`, which `Db` is.
    db as unknown as Pushable,
    undefined,
    ['replace_probe'],
  );
  return statementsToExecute;
}

async function indexes(db: Db) {
  const result = await db.execute(
    sql`SELECT indexname, indexdef FROM pg_indexes WHERE tablename = 'replace_probe' AND indexname <> 'replace_probe_pkey' ORDER BY indexname`,
  );
  return result.rows.map((row) => [
    row['indexname'],
    String(row['indexdef']).includes("'tenant'") ? 'tenant, code' : 'code',
  ]);
}

const insert = (db: Db, id: string, tenant: string, code: string) =>
  db
    .execute(
      sql`INSERT INTO replace_probe (id, data) VALUES (${id}, ${JSON.stringify({ tenant, code })}::jsonb)`,
    )
    .then(
      () => 'inserted',
      () => 'rejected',
    );

describe.skipIf(connectionString === undefined)(
  'online replacement of an index whose definition changes under the same name (#1471)',
  () => {
    test('builds the new definition beside the old one before the release and swaps it in after, never leaving the table without it', async () => {
      if (connectionString === undefined) return;
      const driver = new DrizzleDriver({
        connectionString,
        maxConnections: 2,
        schemaManagement: 'external',
      });
      const raw = driver.getDb();
      // postgres.js answers an array; drizzle-kit reads `result.rows`.
      const db: Db = {
        execute: async (query) => {
          const result: unknown = await raw.execute(
            typeof query === 'string' ? sql.raw(query) : query,
          );
          return {
            rows: Array.isArray(result) ? result : (result as Rows).rows,
          };
        },
      };
      const plan = async (table: typeof before) =>
        planSchemaMaintenance(await statements(db, table));
      try {
        await db.execute('DROP TABLE IF EXISTS replace_probe');
        // The release before is deployed, as push creates it.
        for (const statement of await statements(db, before))
          await db.execute(statement);
        expect(await indexes(db)).toEqual([['replace_probe_code_idx', 'code']]);
        expect(await insert(db, 'a', 'one', 'x')).toBe('inserted');

        // db:push before the release: one replacement, prepared.
        const pre = await plan(after);
        expect(pre.map((step) => step.kind)).toEqual(['replace-index']);
        for (const step of pre)
          if (step.kind === 'replace-index')
            await driver.prepareIndexReplacement(logger, step);
        expect(await indexes(db)).toEqual([
          ['replace_probe_code_idx', 'code'],
          ['replace_probe_code_idx__next', 'tenant, code'],
        ]);
        // The running release's rule still holds.
        expect(await insert(db, 'b', 'two', 'x')).toBe('rejected');

        // db:maintain --phase post after the release: the plan, computed
        // again, still names the one replacement, staging index included.
        const post = await plan(after);
        expect(post.map((step) => step.kind)).toEqual(['replace-index']);
        for (const step of post)
          if (step.kind === 'replace-index')
            await driver.completeIndexReplacement(logger, step, {
              lockTimeoutMs: 2000,
              attempts: 3,
            });
        expect(await indexes(db)).toEqual([
          ['replace_probe_code_idx', 'tenant, code'],
        ]);
        // The new rule: the same code in another tenant, but not twice in one.
        expect(await insert(db, 'c', 'two', 'x')).toBe('inserted');
        expect(await insert(db, 'd', 'two', 'x')).toBe('rejected');
        // Nothing left to change.
        const settled: SchemaMaintenanceStep[] = await plan(after);
        expect(settled).toEqual([]);
      } finally {
        await db.execute('DROP TABLE IF EXISTS replace_probe').catch(() => {});
        await driver.disconnect();
      }
    }, 120_000);

    test('a swap interrupted after the old index was dropped resumes on the next plan instead of dropping the staging index', async () => {
      if (connectionString === undefined) return;
      const driver = new DrizzleDriver({
        connectionString,
        maxConnections: 2,
        schemaManagement: 'external',
      });
      const raw = driver.getDb();
      const db: Db = {
        execute: async (query) => {
          const result: unknown = await raw.execute(
            typeof query === 'string' ? sql.raw(query) : query,
          );
          return {
            rows: Array.isArray(result) ? result : (result as Rows).rows,
          };
        },
      };
      const plan = async (table: typeof before) =>
        planSchemaMaintenance(await statements(db, table));
      try {
        await db.execute('DROP TABLE IF EXISTS replace_probe');
        for (const statement of await statements(db, before))
          await db.execute(statement);
        for (const step of await plan(after))
          if (step.kind === 'replace-index')
            await driver.prepareIndexReplacement(logger, step);
        // The post phase dropped the old index and stopped before the rename.
        await db.execute('DROP INDEX replace_probe_code_idx');
        expect(await indexes(db)).toEqual([
          ['replace_probe_code_idx__next', 'tenant, code'],
        ]);

        const resumed = await plan(after);
        expect(resumed.map((step) => step.kind)).toEqual(['replace-index']);
        for (const step of resumed)
          if (step.kind === 'replace-index')
            await driver.completeIndexReplacement(logger, step, {
              lockTimeoutMs: 2000,
              attempts: 3,
            });
        expect(await indexes(db)).toEqual([
          ['replace_probe_code_idx', 'tenant, code'],
        ]);
        expect(await plan(after)).toEqual([]);
      } finally {
        await db.execute('DROP TABLE IF EXISTS replace_probe').catch(() => {});
        await driver.disconnect();
      }
    }, 120_000);
  },
);
