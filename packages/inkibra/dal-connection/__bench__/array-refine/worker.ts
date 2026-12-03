/**
 * Durable Object SQLite side of the array-refine measurements (Miniflare/workerd).
 * Every statement goes through a metered `storage.sql`, so rowsRead and
 * rowsWritten are the units Cloudflare bills. Raw SQL is seeding and
 * measurement scaffolding inside the DAL package itself.
 */
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '../../drivers/durable-sqlite-driver';
import {
  QUERIES,
  refineBench,
  returned,
  seedRows,
  TABLE,
  type BenchQuery,
  type SeedRow,
  type UntypedHandle,
} from './shape';

const logger = Logger.createLogger('refine-bench', {}, 'fatal');
type Cursorish = { rowsRead: number; rowsWritten: number };
type Statement = { sql: string; bindings: unknown[] };

export class BenchObject {
  private readonly storage: DurableObjectStorage;
  private readonly cursors: Cursorish[] = [];
  private statements: Statement[] = [];
  private readonly metered: DurableObjectStorage;
  constructor(state: DurableObjectState) {
    this.storage = state.storage;
    const sql = new Proxy(state.storage.sql, {
      get: (target, property) => {
        if (property === 'exec')
          return (query: string, ...bindings: unknown[]) => {
            const cursor = target.exec(query, ...bindings);
            this.cursors.push(cursor);
            this.statements.push({ sql: query, bindings });
            return cursor;
          };
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    this.metered = new Proxy(state.storage, {
      get: (target, property) => {
        if (property === 'sql') return sql;
        const value = Reflect.get(target, property);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  private async measure(work: () => Promise<unknown>) {
    this.cursors.length = 0;
    this.statements = [];
    const started = performance.now();
    const value = await work();
    const ms = performance.now() - started;
    const statements = this.statements;
    return {
      value,
      rowsRead: this.cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
      rowsWritten: this.cursors.reduce(
        (sum, cursor) => sum + cursor.rowsWritten,
        0,
      ),
      statements: statements.length,
      ms: Math.round(ms * 100) / 100,
      plans: statements
        .filter((statement) => /^\s*(SELECT|WITH)/i.test(statement.sql))
        .map((statement) =>
          [
            ...this.storage.sql.exec<{ detail: string }>(
              `EXPLAIN QUERY PLAN ${statement.sql}`,
              ...statement.bindings,
            ),
          ].map((row) => row.detail),
        ),
    };
  }

  private seed(scale: number) {
    let batch: SeedRow[] = [];
    const flush = () => {
      if (batch.length === 0) return;
      this.storage.sql.exec(
        `INSERT INTO ${TABLE} (id, type, version, created, modified, deleted, data, cas)
         SELECT json_extract(value, '$.id'), json_extract(value, '$.type'), 1,
           json_extract(value, '$.created'), json_extract(value, '$.created'), NULL,
           json_extract(value, '$.data'), 1
         FROM json_each(?)`,
        JSON.stringify(batch),
      );
      batch = [];
    };
    for (const row of seedRows(scale)) {
      batch.push(row);
      if (batch.length === 1000) flush();
    }
    flush();
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const scale = Number(url.searchParams.get('scale') ?? '1');
    const shapes = (url.searchParams.get('shapes') ?? 'before,after').split(
      ',',
    ) as ('before' | 'after')[];
    const drivers = {
      declared: DurableSqliteDriver.fromStorage(this.metered, logger, {
        indexSelection: 'declared',
      }),
      optimizer: DurableSqliteDriver.fromStorage(this.metered, logger, {
        indexSelection: 'optimizer',
      }),
    };
    const driver = (indexSelection: keyof typeof drivers) =>
      drivers[indexSelection];
    for (const each of Object.values(drivers))
      await refineBench.initialize(logger, each, { createIfNotExists: true });
    const seeded = performance.now();
    this.seed(scale);
    const layout = {
      seedMs: Math.round(performance.now() - seeded),
      columns: [
        ...this.storage.sql.exec<{ name: string }>(
          `SELECT name FROM pragma_table_xinfo('${TABLE}')`,
        ),
      ].map((row) => row.name),
      indexes: [
        ...this.storage.sql.exec<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = '${TABLE}' ORDER BY name`,
        ),
      ].map((row) => row.name),
    };

    // Rows written by one DAL insert per model: every index entry is billed.
    const writes: Record<string, number> = {};
    const sample = new Map<string, SeedRow>();
    for (const row of seedRows(1))
      if (!sample.has(row.type)) sample.set(row.type, row);
    for (const [type, row] of sample) {
      const handle = refineBench.bind(driver('optimizer')).models[
        type as BenchQuery['model']
      ] as unknown as {
        insert(logger: unknown, value: object): Promise<{ isErr(): boolean }>;
      };
      const measured = await this.measure(() =>
        handle.insert(logger, { ...row.data, id: `write-${type}`, type }),
      );
      const inserted = measured.value as { isErr(): boolean; error?: unknown };
      if (inserted.isErr())
        throw new Error(`insert ${type}: ${JSON.stringify(inserted.error)}`);
      writes[type] = measured.rowsWritten;
    }

    const reads = [];
    for (const shape of shapes)
      for (const indexSelection of ['declared', 'optimizer'] as const)
        for (const query of QUERIES) {
          const handle = refineBench.bind(driver(indexSelection)).models[
            query.model
          ] as unknown as UntypedHandle;
          const measured = await this.measure(() =>
            handle[query.method](logger, query[shape]),
          );
          const result = measured.value as Awaited<
            ReturnType<UntypedHandle['find']>
          >;
          reads.push({
            shape,
            indexSelection,
            name: query.name,
            site: query.site,
            returned: result.isErr()
              ? undefined
              : returned(result.value?.value),
            error: result.isErr()
              ? JSON.stringify(result.error).slice(0, 400)
              : undefined,
            rowsRead: measured.rowsRead,
            statements: measured.statements,
            ms: measured.ms,
            plans: measured.plans,
          });
        }
    return Response.json({ scale, layout, writes, reads });
  }
}

export default {
  fetch(request: Request, env: { BENCH: DurableObjectNamespace }) {
    return env.BENCH.get(env.BENCH.idFromName('bench')).fetch(request);
  },
};
