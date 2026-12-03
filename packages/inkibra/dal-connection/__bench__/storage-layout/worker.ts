/**
 * Storage-layout measurements inside a local Durable Object (Miniflare/workerd).
 * Every statement the driver or the harness issues goes through a metered
 * `storage.sql`, so rowsRead/rowsWritten are the numbers Cloudflare bills.
 * Raw SQL here is measurement scaffolding inside the DAL package itself.
 */
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '../../drivers/durable-sqlite-driver';
import {
  buildShape,
  layoutBench,
  SHAPE_VARIANTS,
  type ShapeVariant,
} from './shape';
import { seedCounts, type SeedCounts } from './counts';
import { partitionIndexFor, sqlitePartitionKey } from '../../partition-index';

/** The audience partition's key expression, as its index and queries spell it. */
function audienceKey(): string {
  const index = partitionIndexFor(layoutBench.schema, 'audience');
  if (index === undefined) throw new Error('audience partition index missing');
  return sqlitePartitionKey(index, 0);
}
import {
  cursorQuery,
  globalPage,
  LAYOUT_NAMES,
  layoutDdl,
  newestPosts,
  partitionIndex,
  postWithActivity,
  seedStatements,
  socialCounts,
  typePage,
} from './social';

const logger = Logger.createLogger('layout-bench', {}, 'fatal');
const TABLE = 'layout_bench';
/** Fillers spread over the stand-in type and the three schema-change types. */
const FILLER_TYPE_SQL = `CASE x % 10 WHEN 0 THEN 'FILLER_A' WHEN 1 THEN 'FILLER_B' WHEN 2 THEN 'FILLER_C' ELSE 'FILLER' END`;
const AUDIENCE_TYPES = ['PERSON', 'ENDPOINT', 'LANE', 'GRANT'] as const;

type Cursorish = { rowsRead: number; rowsWritten: number };
type Statement = { sql: string; bindings: unknown[] };
type Meter = { cursors: Cursorish[]; statements: Statement[]; record: boolean };

export type Measurement = {
  label: string;
  rowsRead: number;
  rowsWritten: number;
  statements: number;
  result?: unknown;
  plans?: { sql: string; plan: string[] }[];
  error?: string;
};

function metered(storage: DurableObjectStorage, meter: Meter) {
  const sql = new Proxy(storage.sql, {
    get(target, property) {
      if (property === 'exec')
        return (query: string, ...bindings: unknown[]) => {
          const cursor = target.exec(query, ...bindings);
          meter.cursors.push(cursor);
          if (meter.record) meter.statements.push({ sql: query, bindings });
          return cursor;
        };
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  const wrapped = new Proxy(storage, {
    get(target, property) {
      if (property === 'sql') return sql;
      const value = Reflect.get(target, property);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { storage: wrapped, sql };
}

export class BenchObject {
  private readonly storage: DurableObjectStorage;
  private readonly meter: Meter = {
    cursors: [],
    statements: [],
    record: false,
  };
  private readonly meteredStorage: DurableObjectStorage;
  private readonly sql: SqlStorage;
  constructor(state: DurableObjectState) {
    this.storage = state.storage;
    const wrapped = metered(state.storage, this.meter);
    this.meteredStorage = wrapped.storage;
    this.sql = wrapped.sql;
  }

  private declared: DurableSqliteDriver | undefined;
  private driver(): DurableSqliteDriver {
    this.declared ??= this.freshDriver();
    return this.declared;
  }
  private freshDriver(): DurableSqliteDriver {
    return DurableSqliteDriver.fromStorage(this.meteredStorage, logger, {
      indexSelection: 'declared',
    });
  }

  /**
   * Runs `work`, then charges every statement it issued. No duration: inside
   * workerd the clock advances only across I/O, and Durable Object SQLite is
   * synchronous, so a timer around a query reads 0 (#1477). `run.ts` times
   * each whole request from outside.
   */
  private async measure(
    label: string,
    work: () => unknown,
    options: { explain?: boolean } = {},
  ): Promise<Measurement> {
    const first = this.meter.cursors.length;
    this.meter.statements = [];
    this.meter.record = true;
    let result: unknown;
    let error: string | undefined;
    try {
      result = await work();
    } catch (cause) {
      error =
        cause instanceof Error
          ? cause.message
          : typeof cause === 'object' && cause !== null
            ? JSON.stringify(cause).slice(0, 600)
            : String(cause);
    }
    this.meter.record = false;
    const cursors = this.meter.cursors.slice(first);
    this.meter.cursors.length = 0;
    const statements = this.meter.statements;
    const measurement: Measurement = {
      label,
      rowsRead: cursors.reduce((sum, cursor) => sum + cursor.rowsRead, 0),
      rowsWritten: cursors.reduce((sum, cursor) => sum + cursor.rowsWritten, 0),
      statements: statements.length,
      ...(result === undefined ? {} : { result }),
      ...(error === undefined ? {} : { error }),
    };
    if (options.explain)
      measurement.plans = statements
        .filter((statement) => /^\s*(SELECT|WITH)/i.test(statement.sql))
        .map((statement) => ({
          sql: statement.sql.replace(/\s+/g, ' ').slice(0, 400),
          plan: this.explain(statement.sql, statement.bindings),
        }));
    return measurement;
  }

  private explain(query: string, bindings: unknown[]): string[] {
    return [
      ...this.storage.sql.exec<{ detail: string }>(
        `EXPLAIN QUERY PLAN ${query}`,
        ...bindings,
      ),
    ].map((row) => row.detail);
  }

  /** Raw statement through the meter; consumes the cursor so its counters are final. */
  private run(query: string, ...bindings: unknown[]) {
    return this.sql.exec(query, ...bindings).toArray();
  }

  /** Billing counts rows, not bytes; transcript text is kept short so large shapes fit local disk. */
  private async seed(size: number) {
    await layoutBench.initialize(logger, this.driver(), {
      createIfNotExists: true,
    });
    const counts = seedCounts(size);
    const insert = (count: number, type: string, data: string, id: string) =>
      count > 0 &&
      this.storage.sql.exec(`
        INSERT INTO ${TABLE} (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas)
        WITH RECURSIVE n(x) AS (VALUES(0) UNION ALL SELECT x + 1 FROM n WHERE x + 1 < ${count})
        SELECT ${id}, 1, NULL, 0, 1, ${type === 'FILLER' ? FILLER_TYPE_SQL : `'${type}'`}, 1,
          strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || x || ' seconds'),
          strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || x || ' seconds'),
          NULL, ${data}, 1
        FROM n`);
    const p = counts.people;
    insert(
      p,
      'PERSON',
      `json_object('displayLabel', 'Person ' || x)`,
      `'person-' || x`,
    );
    insert(
      counts.endpoints,
      'ENDPOINT',
      `json_object('endpointKey', 'key-' || x, 'personId', 'person-' || (x % ${p}))`,
      `'endpoint-' || x`,
    );
    insert(
      counts.lanes,
      'LANE',
      `CASE WHEN x % 2 = 0 THEN json_object('pattern', 'lane-' || x, 'preparedPersonId', 'person-' || (x % ${p})) ELSE json_object('pattern', 'lane-' || x) END`,
      `'lane-' || x`,
    );
    insert(
      counts.grants,
      'GRANT',
      `json_object('sourceKey', 'person:person-' || (x % ${p}), 'audienceKey', 'person-' || (x % ${p}), 'state', CASE WHEN x % 5 = 0 THEN 'revoked' ELSE 'active' END, 'grantKey', 'grant-' || x)`,
      `'grant-' || x`,
    );
    insert(
      counts.conversations,
      'CONVERSATION',
      `json_object('lane', 'lane-' || x,
        'memberEndpointIds', json_array('endpoint-' || ((x * 3) % ${counts.endpoints}), 'endpoint-' || ((x * 3 + 1) % ${counts.endpoints}), 'endpoint-' || ((x * 3 + 2) % ${counts.endpoints})),
        'memberPersonIds', json_array('person-' || ((x * 3) % ${p}), 'person-' || ((x * 3 + 1) % ${p}), 'person-' || ((x * 3 + 2) % ${p})))`,
      `'conversation-' || x`,
    );
    insert(
      counts.fillers,
      'FILLER',
      `json_object('name', 'filler-' || x, 'tags', json_array('t' || (x % 7), 't' || (x % 11)))`,
      `'filler-' || x`,
    );
    insert(
      counts.logs,
      'LOG',
      `json_object('lane', 'lane-' || (x % ${counts.lanes}), 'seq', x, 'ts', strftime('%Y-%m-%dT%H:%M:%fZ', '2026-01-01', '+' || x || ' seconds'),
        'kind', CASE x % 4 WHEN 0 THEN 'message' WHEN 1 THEN 'tool' WHEN 2 THEN 'note' ELSE 'event' END,
        'conversationId', 'conversation-' || (x % ${counts.conversations}),
        'text', printf('%.100c', 'x'))`,
      `'log-' || x`,
    );
    this.storage.sql.exec(
      `INSERT INTO _dal_cas (collection, id, cas, created) SELECT '${TABLE}', id, 1, created FROM ${TABLE}`,
    );
    this.storage.sql.exec('UPDATE _dal_revision SET revision = 1');
    return counts;
  }

  private indexStatements(table: string) {
    return [
      ...this.storage.sql.exec<{ name: string; sql: string }>(
        `SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql IS NOT NULL`,
        table,
      ),
    ];
  }

  private tableSql(table: string) {
    return (
      [
        ...this.storage.sql.exec<{ sql: string }>(
          `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
          table,
        ),
      ][0]?.sql ?? ''
    );
  }

  private pages() {
    return {
      bytes: this.storage.sql.databaseSize,
    };
  }

  /** Today's layout, through the DAL, as the construct cell runs it. */
  private async baseline(counts: SeedCounts) {
    const driver = this.driver();
    const models = layoutBench.bind(driver).models;
    const results: Measurement[] = [];
    const person = 'person-3';
    const endpoint = 'endpoint-7';
    results.push(
      await this.measure('insert LOG (DAL)', async () => {
        const inserted = await models.LOG.insert(logger, {
          id: 'log-new',
          type: 'LOG',
          lane: 'lane-1',
          seq: 10_000_000,
          ts: '2027-01-01T00:00:00.000Z',
          kind: 'message',
          conversationId: 'conversation-1',
          text: 'x'.repeat(300),
        });
        if (inserted.isErr()) throw inserted.error;
      }),
      await this.measure('insert ENDPOINT (DAL)', async () => {
        const inserted = await models.ENDPOINT.insert(logger, {
          id: 'endpoint-new',
          type: 'ENDPOINT',
          endpointKey: 'key-new',
          personId: person,
        });
        if (inserted.isErr()) throw inserted.error;
      }),
      await this.measure('insert CONVERSATION (DAL)', async () => {
        const inserted = await models.CONVERSATION.insert(logger, {
          id: 'conversation-new',
          type: 'CONVERSATION',
          lane: 'lane-new',
          memberEndpointIds: ['endpoint-1', 'endpoint-2', 'endpoint-3'],
          memberPersonIds: ['person-1', 'person-2'],
        });
        if (inserted.isErr()) throw inserted.error;
      }),
      await this.measure('insert FILLER (DAL)', async () => {
        const inserted = await models.FILLER.insert(logger, {
          id: 'filler-new',
          type: 'FILLER',
          name: 'new',
        });
        if (inserted.isErr()) throw inserted.error;
      }),
      await this.measure(
        'replace ENDPOINT, partition key changes (DAL)',
        async () => {
          const found = await models.ENDPOINT.get(logger, 'endpoint-new');
          if (found.isErr() || found.value.value === undefined)
            throw new Error('endpoint-new missing');
          const replaced = await models.ENDPOINT.replace(
            logger,
            { ...found.value.value.value, personId: 'person-4' },
            { cas: found.value.value.cas },
          );
          if (replaced.isErr()) throw replaced.error;
        },
      ),
      await this.measure(
        'replace LOG, no indexed field changes (DAL)',
        async () => {
          const found = await models.LOG.get(logger, 'log-new');
          if (found.isErr() || found.value.value === undefined)
            throw new Error('log-new missing');
          const replaced = await models.LOG.replace(
            logger,
            { ...found.value.value.value, text: 'y'.repeat(300) },
            { cas: found.value.value.cas },
          );
          if (replaced.isErr()) throw replaced.error;
        },
      ),
      await this.measure(
        'partition read audience=person (DAL, all types)',
        async () => {
          const bundle = await layoutBench
            .bind(driver)
            .partition('audience')
            .get(logger, { key: [person] });
          if (bundle.isErr()) throw bundle.error;
          return Object.fromEntries(
            Object.entries(bundle.value.value).map(([type, rows]) => [
              type,
              rows.length,
            ]),
          );
        },
        { explain: true },
      ),
      await this.measure(
        'ENDPOINT by personId (DAL, declared)',
        async () => {
          const found = await models.ENDPOINT.find(logger, {
            filter: { personId: { operator: Operators.EQUAL, value: person } },
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
      await this.measure(
        'CONVERSATION memberEndpointIds ANY_IN, unnarrowed (DAL)',
        async () => {
          // Array membership only refines: the widest narrowing is every lane.
          const found = await models.CONVERSATION.find(logger, {
            filter: { lane: { operator: Operators.GREATER_THAN, value: '' } },
            refine: {
              memberEndpointIds: {
                operator: Operators.ANY_IN,
                values: [endpoint],
              },
            },
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
      await this.measure(
        'CONVERSATION by lane, refine ANY_IN (DAL)',
        async () => {
          const found = await models.CONVERSATION.find(logger, {
            filter: { lane: { operator: Operators.EQUAL, value: 'lane-2' } },
            refine: {
              memberEndpointIds: {
                operator: Operators.ANY_IN,
                values: ['endpoint-6'],
              },
            },
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
      await this.measure(
        'LOG page by lane order seq desc limit 50 (DAL, declared)',
        async () => {
          const found = await models.LOG.find(logger, {
            filter: { lane: { operator: Operators.EQUAL, value: 'lane-1' } },
            orderBy: [
              { field: 'seq', direction: 'DESC' },
              { field: 'id', direction: 'DESC' },
            ],
            limit: 50,
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
      await this.measure(
        'GRANT active by sourceKey (DAL, declared)',
        async () => {
          const found = await models.GRANT.find(logger, {
            filter: {
              sourceKey: {
                operator: Operators.EQUAL,
                value: `person:${person}`,
              },
              state: { operator: Operators.EQUAL, value: 'active' },
            },
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
      await this.measure(
        'all ENDPOINT rows, filter {} limit Infinity (DAL)',
        async () => {
          const found = await models.ENDPOINT.find(logger, {
            filter: {},
            limit: Infinity,
          });
          if (found.isErr()) throw found.error;
          return found.value.value.length;
        },
        { explain: true },
      ),
    );
    return { counts, results };
  }

  /**
   * Access paths on the current layout, in raw SQL: the partition index walked
   * in order, partial-index use with a literal or bound type, and array
   * membership read from the JSON (declared arrays have no column or index).
   */
  private candidates() {
    const person = 'person-3';
    const endpoint = 'endpoint-7';
    const results: Measurement[] = [];
    const key = audienceKey();
    const members = AUDIENCE_TYPES.map((type) => `'${type}'`).join(', ');
    const explainAndRun = async (
      label: string,
      query: string,
      ...bindings: unknown[]
    ) => {
      const measurement = await this.measure(
        label,
        () => this.run(query, ...bindings).length,
      );
      measurement.plans = [
        {
          sql: query.replace(/\s+/g, ' ').slice(0, 400),
          plan: this.explain(query, bindings),
        },
      ];
      return measurement;
    };
    return (async () => {
      results.push(
        await explainAndRun(
          'partition index: newest 5 across types, one pinned walk',
          `SELECT id, type FROM ${TABLE} AS r INDEXED BY "${TABLE}_partition_audience_head" WHERE r.type IN (${members}) AND r.is_head = 1 AND r.purged = 0 AND (${key}) = ? ORDER BY r.created DESC, r.id DESC LIMIT 5`,
          person,
        ),
        await explainAndRun(
          'partial index, literal type',
          `SELECT id FROM ${TABLE} WHERE type = 'ENDPOINT' AND is_head = 1 AND json_extract(data, '$.personId') = ?`,
          person,
        ),
        await explainAndRun(
          'partial index, bound type',
          `SELECT id FROM ${TABLE} WHERE type = ? AND is_head = 1 AND json_extract(data, '$.personId') = ?`,
          'ENDPOINT',
          person,
        ),
        await explainAndRun(
          'array contains, json_each over data',
          `SELECT id FROM ${TABLE} WHERE type = 'CONVERSATION' AND is_head = 1 AND EXISTS (SELECT 1 FROM json_each(json_extract(data, '$.memberEndpointIds')) WHERE value = ?)`,
          endpoint,
        ),
      );
      return results;
    })();
  }

  /** Per-insert write cost of today's table versus layouts without generated columns. */
  private writeLayouts() {
    const results: Measurement[] = [];
    const base = this.tableSql(TABLE)
      .replace(/, "part_[a-z_]+" TEXT GENERATED ALWAYS AS \(.*?\) STORED/g, '')
      .replace(/, "arr_[a-z_]+" TEXT GENERATED ALWAYS AS \(.*?\) STORED/g, '');
    const indexes = this.indexStatements(TABLE);
    const create = (
      table: string,
      keep: (name: string) => boolean,
      extra: string[] = [],
    ) => {
      this.storage.sql.exec(base.replace(`"${TABLE}"`, `"${table}"`));
      for (const index of indexes)
        if (keep(index.name))
          this.storage.sql.exec(
            index.sql
              .replaceAll(`"${TABLE}_`, `"${table}_`)
              .replace(`ON "${TABLE}"`, `ON "${table}"`),
          );
      for (const statement of extra)
        this.storage.sql.exec(statement.replaceAll('{t}', table));
    };
    const partSql = audienceKey();
    const members = AUDIENCE_TYPES.map((type) => `'${type}'`).join(', ');
    const layouts: Record<string, () => void> = {
      today: () => {},
      'no generated columns': () =>
        create('l_nogen', (name) => !name.includes('_arr_')),
      'no generated columns, no type_idx': () =>
        create(
          'l_notype',
          (name) => !name.includes('_arr_') && !/_type_idx(_head)?$/.test(name),
        ),
      'no generated columns, F-case instead of per-type partition indexes':
        () =>
          create(
            'l_fcase',
            (name) => !name.includes('_arr_') && !name.includes('_partition_'),
            [
              `CREATE INDEX "{t}_f_audience_head" ON "{t}" ((${partSql}), created) WHERE is_head = 1 AND type IN (${members})`,
            ],
          ),
      'proposed defaults: (type, version, created) + (type, version, modified)':
        () =>
          create(
            'l_defaults',
            (name) =>
              !name.includes('_arr_') &&
              !/_type_(created_|modified_|version_)?idx(_head)?$/.test(name),
            [
              'CREATE INDEX IF NOT EXISTS "{t}_type_version_created_idx" ON "{t}" ("type", "version", "created")',
              'CREATE INDEX IF NOT EXISTS "{t}_type_version_created_idx_head" ON "{t}" ("type", "version", "created") WHERE "is_head" = 1',
              'CREATE INDEX "{t}_type_version_modified_idx" ON "{t}" ("type", "version", "modified")',
              'CREATE INDEX "{t}_type_version_modified_idx_head" ON "{t}" ("type", "version", "modified") WHERE "is_head" = 1',
            ],
          ),
      'no generated columns, no base whole-table type indexes': () =>
        create(
          'l_lean',
          (name) =>
            !name.includes('_arr_') &&
            !/_type_(created_|modified_|version_)?idx(_head)?$/.test(name),
        ),
    };
    const tables: Record<string, string> = {
      today: TABLE,
      'no generated columns': 'l_nogen',
      'no generated columns, no type_idx': 'l_notype',
      'no generated columns, F-case instead of per-type partition indexes':
        'l_fcase',
      'proposed defaults: (type, version, created) + (type, version, modified)':
        'l_defaults',
      'no generated columns, no base whole-table type indexes': 'l_lean',
    };
    return (async () => {
      for (const [name, setup] of Object.entries(layouts)) {
        setup();
        const table = tables[name] ?? TABLE;
        for (const [type, data] of [
          [
            'LOG',
            JSON.stringify({
              lane: 'lane-1',
              seq: 1,
              ts: '2027',
              kind: 'message',
              conversationId: 'c',
              text: 'x'.repeat(300),
            }),
          ],
          [
            'ENDPOINT',
            JSON.stringify({ endpointKey: 'k-w', personId: 'person-1' }),
          ],
          [
            'CONVERSATION',
            JSON.stringify({
              lane: 'l-w',
              memberEndpointIds: ['a', 'b', 'c'],
              memberPersonIds: ['p'],
            }),
          ],
          ['FILLER', JSON.stringify({ name: 'w' })],
        ] as const) {
          results.push(
            await this.measure(`${name}: raw insert ${type}`, () =>
              this.run(
                `INSERT INTO "${table}" (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas) VALUES (?, 1, NULL, 0, 1, ?, 1, '2027', '2027', NULL, ?, 1)`,
                `w-${type}-${table}`,
                type,
                data,
              ),
            ),
          );
        }
      }
      return results;
    })();
  }

  /** One-time conversion cost: copy today's rows into a table without generated columns. */
  private async conversion() {
    const base = this.tableSql(TABLE)
      .replace(/, "part_[a-z_]+" TEXT GENERATED ALWAYS AS \(.*?\) STORED/g, '')
      .replace(/, "arr_[a-z_]+" TEXT GENERATED ALWAYS AS \(.*?\) STORED/g, '');
    this.storage.sql.exec(base.replace(`"${TABLE}"`, '"l_convert"'));
    for (const index of this.indexStatements(TABLE))
      if (!index.name.includes('_arr_'))
        this.storage.sql.exec(
          index.sql
            .replaceAll(`"${TABLE}_`, '"l_convert_')
            .replace(`ON "${TABLE}"`, 'ON "l_convert"'),
        );
    const columns =
      'id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas';
    return [
      await this.measure(
        'conversion: copy every row into a table without generated columns',
        () =>
          this.run(
            `INSERT INTO l_convert (${columns}) SELECT ${columns} FROM ${TABLE}`,
          ),
      ),
    ];
  }

  /** Schema changes applied by the DAL's own initialization to a populated table. */
  private async schemaChange(variant: ShapeVariant) {
    const changed = buildShape(variant);
    return [
      await this.measure(
        `DAL initialize after change: ${variant}`,
        async () => {
          await changed.initialize(logger, this.freshDriver(), {
            createIfNotExists: true,
          });
        },
      ),
    ];
  }

  /** A post and its activity across types: per-type indexes (d) vs one partition index (f, fs). */
  private async social(size: number) {
    const counts = socialCounts(size);
    const results: Measurement[] = [];
    const timed = async (
      label: string,
      query: { query: string; bindings: unknown[] },
    ) => {
      const measurement = await this.measure(
        label,
        () => this.run(query.query, ...query.bindings).length,
      );
      const plan = this.explain(query.query, query.bindings);
      measurement.plans = [
        { sql: query.query.replace(/\s+/g, ' ').slice(0, 300), plan },
      ];
      return measurement;
    };
    for (const layout of LAYOUT_NAMES) {
      const table = `social_${layout}`;
      for (const statement of layoutDdl(layout, table))
        this.storage.sql.exec(statement);
      for (const statement of seedStatements(table, counts))
        this.storage.sql.exec(statement);
      for (const [type, data] of [
        ['POST', { author: 'u', text: 'new' }],
        ['COMMENT', { postId: 'post-1', by: 'u', text: 'hi' }],
        ['REACTION', { postId: 'post-1', by: 'u' }],
        ['REPOST', { originalPostId: 'post-1', by: 'u' }],
        ['FEED_EVENT', { kind: 'impression' }],
      ] as const)
        results.push(
          await this.measure(`${layout}: insert ${type}`, () =>
            this.run(
              `INSERT INTO "${table}" (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas) VALUES (?, 1, NULL, 0, 1, ?, 1, '2027-01-01T00:00:00.000Z', '2027-01-01T00:00:00.000Z', NULL, ?, 1)`,
              `new-${type}`,
              type,
              JSON.stringify(data),
            ),
          ),
        );
      for (const post of ['post-0', 'post-7']) {
        results.push(
          await timed(
            `${layout}: ${post} latest 20 across types`,
            globalPage(layout, table, post, { limit: 20 }),
          ),
        );
        if (layout === 'f')
          results.push(
            await timed(
              `${layout}: ${post} the post + latest 20, id seek + partition walk`,
              postWithActivity(table, post, 20),
            ),
          );
        if (layout === 'fs')
          results.push(
            await timed(
              `${layout}: ${post} the post + latest 20, one walk`,
              globalPage(layout, table, post, { limit: 20, includePost: true }),
            ),
          );
      }
      for (const page of [10, 100]) {
        const cursor = cursorQuery(table, 'post-0', page, 20);
        const start = [
          ...this.storage.sql.exec<{ sort: string; id: string }>(
            cursor.query,
            ...cursor.bindings,
          ),
        ][0];
        if (start === undefined) continue;
        results.push(
          await timed(
            `${layout}: post-0 page ${page} by keyset`,
            globalPage(layout, table, 'post-0', { limit: 20, after: start }),
          ),
        );
        results.push(
          await timed(
            `${layout}: post-0 page ${page} by offset`,
            globalPage(layout, table, 'post-0', {
              limit: 20,
              offset: (page - 1) * 20,
            }),
          ),
        );
      }
      results.push(
        await timed(
          `${layout}: post-0 latest 20 comments only`,
          typePage(layout, table, 'post-0', 'COMMENT', 20),
        ),
      );
      results.push(
        await timed(
          `${layout}: post-0 latest 20 reposts only`,
          typePage(layout, table, 'post-0', 'REPOST', 20),
        ),
      );
      results.push(
        await timed(
          `${layout}: newest 20 posts (default index)`,
          newestPosts(table),
        ),
      );
      if (layout === 'f') {
        const [create, createHead] = partitionIndex(
          table,
          'post_v2',
          ['POST', 'COMMENT', 'REACTION', 'REPOST', 'QUOTE'],
          'created',
        );
        results.push(
          await this.measure(
            'f: a type joins the partition (build both new indexes)',
            () => {
              this.run(create ?? '');
              this.run(createHead ?? '');
            },
          ),
          await this.measure('f: drop the old partition indexes', () => {
            this.run(`DROP INDEX "${table}_post"`);
            this.run(`DROP INDEX "${table}_post_head"`);
          }),
        );
      }
      this.storage.sql.exec(`DROP TABLE "${table}"`);
    }
    return { counts, results };
  }

  /**
   * Branch (pinned) views: what the non-head index copies buy. Reads run through
   * a checkpoint with the copies (declared mode, as the construct cell runs), then
   * with them dropped (optimizer mode, since declared mode refuses a missing index).
   */
  private async branchViews(size: number) {
    const counts = await this.seed(size);
    const main = this.driver();
    const models = layoutBench.bind(main).models;
    // History: some identities have several committed revisions.
    for (let index = 0; index < Math.min(200, counts.endpoints); index++) {
      for (const personId of ['person-1', 'person-2']) {
        const found = await models.ENDPOINT.get(logger, `endpoint-${index}`);
        if (found.isErr() || found.value.value === undefined)
          throw new Error('endpoint missing');
        const replaced = await models.ENDPOINT.replace(
          logger,
          { ...found.value.value.value, personId },
          { cas: found.value.value.cas },
        );
        if (replaced.isErr()) throw replaced.error;
      }
    }
    const reads = async (
      label: string,
      source: Parameters<typeof layoutBench.bind>[0],
    ) => {
      const bound = layoutBench.bind(source).models;
      const results: Measurement[] = [];
      results.push(
        await this.measure(
          `${label}: ENDPOINT by personId`,
          async () => {
            const found = await bound.ENDPOINT.find(logger, {
              filter: {
                personId: { operator: Operators.EQUAL, value: 'person-3' },
              },
            });
            if (found.isErr()) throw found.error;
            return found.value.value.length;
          },
          { explain: true },
        ),
        await this.measure(
          `${label}: GRANT active by sourceKey`,
          async () => {
            const found = await bound.GRANT.find(logger, {
              filter: {
                sourceKey: {
                  operator: Operators.EQUAL,
                  value: 'person:person-3',
                },
                state: { operator: Operators.EQUAL, value: 'active' },
              },
            });
            if (found.isErr()) throw found.error;
            return found.value.value.length;
          },
          { explain: true },
        ),
        await this.measure(
          `${label}: LOG page by lane, 50`,
          async () => {
            const found = await bound.LOG.find(logger, {
              filter: { lane: { operator: Operators.EQUAL, value: 'lane-1' } },
              orderBy: [
                { field: 'seq', direction: 'DESC' },
                { field: 'id', direction: 'DESC' },
              ],
              limit: 50,
            });
            if (found.isErr()) throw found.error;
            return found.value.value.length;
          },
          { explain: true },
        ),
        await this.measure(
          `${label}: all ENDPOINT rows`,
          async () => {
            const found = await bound.ENDPOINT.find(logger, {
              filter: {},
              limit: Infinity,
            });
            if (found.isErr()) throw found.error;
            return found.value.value.length;
          },
          { explain: true },
        ),
        await this.measure(
          `${label}: get one ENDPOINT by id`,
          async () => {
            const found = await bound.ENDPOINT.get(logger, 'endpoint-5');
            if (found.isErr()) throw found.error;
            return found.value.value === undefined ? 0 : 1;
          },
          { explain: true },
        ),
      );
      return results;
    };
    const results: Measurement[] = [];
    results.push(...(await reads('main, with copies', main)));
    const withCopies = await main.openBranch();
    if (withCopies.isErr()) throw withCopies.error;
    const pinned = await withCopies.value.value.checkpoint();
    if (pinned.isErr()) throw pinned.error;
    results.push(
      ...(await reads(
        'branch, with copies (declared)',
        pinned.value.value.source,
      )),
    );
    await pinned.value.value.discard();
    await withCopies.value.value.retire();
    // Drop every non-head copy of a type-prefixed or declared index.
    const dropped: string[] = [];
    for (const index of this.indexStatements(TABLE)) {
      const headTwin = this.indexStatements(TABLE).some(
        (other) => other.name === `${index.name}_head`,
      );
      if (headTwin) {
        this.storage.sql.exec(`DROP INDEX "${index.name}"`);
        dropped.push(index.name);
      }
    }
    const optimizer = DurableSqliteDriver.fromStorage(
      this.meteredStorage,
      logger,
      { indexSelection: 'optimizer' },
    );
    await layoutBench.initialize(logger, optimizer);
    const withoutCopies = await optimizer.openBranch();
    if (withoutCopies.isErr()) throw withoutCopies.error;
    const bare = await withoutCopies.value.value.checkpoint();
    if (bare.isErr()) throw bare.error;
    results.push(
      ...(await reads(
        'branch, without copies (optimizer)',
        bare.value.value.source,
      )),
    );
    await bare.value.value.discard();
    await withoutCopies.value.value.retire();
    results.push(
      await this.measure('insert ENDPOINT, raw, without copies', () =>
        this.run(
          `INSERT INTO ${TABLE} (id, revision, branch, purged, is_head, type, version, created, modified, deleted, data, cas) VALUES ('endpoint-nocopies', 999999, NULL, 0, 1, 'ENDPOINT', 1, '2027', '2027', NULL, ?, 1)`,
          JSON.stringify({ endpointKey: 'k-nc', personId: 'person-1' }),
        ),
      ),
    );
    return { counts, dropped: dropped.length, results };
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const path = url.pathname;
    const size = Number(url.searchParams.get('size') ?? '10000');
    try {
      if (path === '/ddl') {
        await layoutBench.initialize(logger, this.driver(), {
          createIfNotExists: true,
        });
        return Response.json(this.indexStatements(TABLE));
      }
      if (path === '/social') return Response.json(await this.social(size));
      if (path === '/branch')
        return Response.json(await this.branchViews(size));
      const counts = await this.seed(size);
      const seeded = { counts, size: this.pages() };
      if (path === '/baseline') {
        const baseline = await this.baseline(counts);
        return Response.json({
          seeded,
          ...baseline,
          candidates: await this.candidates(),
        });
      }
      if (path === '/writes')
        return Response.json({
          seeded,
          results: [
            ...(await this.writeLayouts()),
            ...(await this.conversion()),
          ],
        });
      if (path === '/schema-change') {
        const requested = url.searchParams.get('variant') ?? 'none';
        const variant = SHAPE_VARIANTS.find((name) => name === requested);
        if (variant === undefined)
          throw new Error(`Unknown variant ${requested}`);
        return Response.json({
          seeded,
          results: await this.schemaChange(variant),
        });
      }
      return new Response('not found', { status: 404 });
    } catch (cause) {
      return new Response(
        cause instanceof Error
          ? `${cause.message}\n${cause.stack}`
          : String(cause),
        { status: 500 },
      );
    }
  }
}

export default {
  fetch(request: Request, env: { BENCH: DurableObjectNamespace }) {
    const url = new URL(request.url);
    const run = url.searchParams.get('run') ?? 'default';
    return env.BENCH.get(env.BENCH.idFromName(run)).fetch(request);
  },
};
