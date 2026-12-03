import { postgresIndexName } from '../postgres-identifier';
import { postgresScalarPath } from '../scalar-path';
import {
  partitionIndexFor,
  partitionKeySlots,
  partitionMembersSql,
  postgresPartitionKey,
} from '../partition-index';
import { seededOrderSql } from '../seeded-order';
import { trace } from '@inkibra/logger/tracing';
import type { Logger } from '@inkibra/logger';
import { Filter } from '@inkibra/observable-cache';
import { type SQL, sql } from 'drizzle-orm';
import type { BunSQLDatabase } from 'drizzle-orm/bun-sql';
import {
  type AnyPgTable,
  integer,
  jsonb,
  numeric,
  type PgColumnBuilderBase,
  pgTable,
  text,
  timestamp,
} from 'drizzle-orm/pg-core';
import type { PgliteDatabase } from 'drizzle-orm/pglite';
import { drizzle, type PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { err, ok } from 'neverthrow';
import postgres from 'postgres';
import type { DbResult } from '../db-result';
import { normalizeOrderBy } from '../driver';
import { decodeProjection } from '../projection';
import type {
  AggregateOperation,
  AggregateRequest,
  AggregateResult,
  BulkSelection,
  BulkUpdate,
  PurgeDeletedOptions,
  Cas,
  CollectionSchema,
  DalFilter,
  Driver,
  EnsureCollectionOptions,
  FindOptions,
  PartitionReadOptions,
  IndexConfig,
  MutationResult,
  PointReadOptions,
  ReplaceOptions,
  ReadOptions,
  RelationshipQuery,
  SearchOptions,
  RemoveResult,
  Transaction,
  TransactionIsolation,
  TransactionOptions,
  TypedObjectBase,
  UpsertOptions,
} from '../driver';
import { toThrowable } from '@inkibra/error-base';
import type { DbTransactionError } from '../error-codes';
import { DALErrors, TxBeginTimeoutErrorDescriptor } from '../error-codes';
import type { SchemaMaintenanceStep } from './postgres-schema-maintenance';
import {
  currentReadBudget,
  normalizeReadLimit,
  ReadBudget,
  ReadSafetyFailure,
  STANDALONE_READ_BUDGET,
} from '../read-safety';

export type DrizzleConfiguration = Readonly<
  {
    connectionString: string;
    schema?: string;
    maxConnections?: number;
    idleTimeout?: number;
    connectTimeout?: number;
    /** How long `beginTransaction()` waits for a pool connection and `BEGIN` (default 30 000 ms). */
    acquireTimeoutMs?: number;
    /** External migrations own schema validation and DDL; initialization only registers query metadata. */
    schemaManagement?: 'external';
  } & (
    | {
        /** Enable SSL (required for PlanetScale and most cloud providers) */
        ssl?: boolean | 'require' | 'prefer';
        pooler?: undefined;
      }
    | {
        /**
         * The connection string is a Cloudflare Hyperdrive binding's
         * (`env.HYPERDRIVE.connectionString`). Hyperdrive owns origin TLS,
         * pooling and the origin connection budget, so the client skips
         * postgres.js type discovery (an extra round trip per connection; the
         * driver binds arrays as JSON text) and holds at most the five
         * connections a Worker invocation may keep open.
         */
        pooler: 'hyperdrive';
        ssl?: undefined;
      }
  )
>;

/** A Worker invocation may hold six open connections; Cloudflare's postgres.js guidance keeps five. */
export const HYPERDRIVE_MAX_CLIENT_CONNECTIONS = 5;

/**
 * Drizzle runs every statement through postgres.js `unsafe`, which defaults
 * to unnamed statements: each parameterized query then describes its
 * parameters in a round trip of its own. Named prepared statements pay that
 * round trip once per statement and connection, so every postgres.js client
 * (and the transactions and savepoints it opens) prepares them. Hyperdrive's
 * transaction pooling does not reliably support the unnamed pattern at all;
 * PlanetScale's PgBouncer (transaction mode) carries named statements across
 * its server connections. A pooler that does not (PgBouncer before 1.21, or
 * `max_prepared_statements = 0`) needs `?prepare=false` on its connection
 * string, which postgres.js lets override these per-statement options.
 *
 * A schema change that alters a prepared statement's result type fails its
 * next execution with "cached plan must not change result type". postgres.js
 * re-prepares and retries it, but inside a transaction the failure has already
 * aborted the transaction. The driver's statements select explicit columns, so
 * adding columns (what schema pushes do) never changes their result type.
 */
function withPreparedStatements<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, property, receiver) {
      const value: unknown = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') return value;
      if (property === 'unsafe')
        return (query: string, parameters?: unknown, options?: object) =>
          Array.isArray(parameters)
            ? Reflect.apply(value, target, [
                query,
                parameters,
                { prepare: true, ...options },
              ])
            : Reflect.apply(value, target, [
                query,
                [],
                { prepare: true, ...(parameters ?? {}) },
              ]);
      if (property === 'begin' || property === 'savepoint')
        return (...args: unknown[]) => {
          const scope = args.at(-1);
          if (typeof scope !== 'function')
            return Reflect.apply(value, target, args);
          return Reflect.apply(value, target, [
            ...args.slice(0, -1),
            (transaction: object) =>
              Reflect.apply(scope, undefined, [
                withPreparedStatements(transaction),
              ]),
          ]);
        };
      return value;
    },
  });
}

type DrizzleDb = PostgresJsDatabase | PgliteDatabase | BunSQLDatabase;

/**
 * Supported database driver types.
 * Different drivers have different JSONB serialization behaviors:
 * - postgres-js: Requires JSON.stringify() for JSONB data
 * - pglite: Requires JSON.stringify() for JSONB data
 * - bun-sql: Auto-serializes objects, so pass raw objects to avoid double-encoding
 */
export type DrizzleDriverType = 'postgres-js' | 'bun-sql' | 'pglite';

/** PostgreSQL extensions providing the access methods of declared search indexes. */
export type PostgresExtension = 'pg_trgm' | 'tin';

type ClientWithEnd = {
  end: (options?: { timeout?: number }) => Promise<void>;
};

type RowObject = Record<string, unknown>;

const MAX_TRANSIENT_QUERY_ATTEMPTS = 2;

/** Circuit breaker: if this many connection errors occur within the window, fail fast. */
const CIRCUIT_BREAKER_THRESHOLD = 5;
const CIRCUIT_BREAKER_WINDOW_MS = 30_000;
const CIRCUIT_BREAKER_COOL_DOWN_MS = 10_000;

/** Columns whose values already have native SQL scalar types. */
const BASE_COLUMN_NAMES: readonly string[] = [
  'id',
  'type',
  'version',
  'created',
  'modified',
  'deleted',
];

/**
 * Model types are written into the SQL as literals, not bound. Per-type
 * indexes declare `WHERE type = '<model>'`, and PostgreSQL uses one only when it
 * can prove the query's type matches. Named prepared statements switch to a
 * cached generic plan after a few executions; that plan sees a bound `$1` as
 * any type, cannot use the per-type index and scans every row of the type.
 * Types come from collection declarations, never from caller values; they are
 * still quoted.
 */
function typeIs(type: string): SQL {
  return sql.raw(`type = '${type.replaceAll("'", "''")}'`);
}

/**
 * The single producer of the soft-delete read predicate. Every read path
 * that must hide soft-deleted rows — driver `find`/`get`/`getMany`/`exists`,
 * `findByPartition`, `listDistinctPartitionValues`, and their
 * transaction-scoped counterparts — routes through this function instead of
 * inlining `deleted IS NULL`. Do not reintroduce a second producer.
 */
function notDeletedCondition(): SQL {
  return sql`deleted IS NULL`;
}

/**
 * Escape Postgres `LIKE`/`ILIKE` wildcard characters (`%`, `_`) and the
 * escape character itself (`\`) so a `likeAnd`/`likeOr` term is always a
 * literal substring, never a pattern — matching the matcher's plain
 * `String.includes()` semantics (canonical: wildcard characters in a term
 * are literals). Paired with an explicit `ESCAPE '\'` clause at every call
 * site (Postgres defaults to `\` already; making it explicit documents the
 * contract rather than relying on the default).
 */
function escapeLikeTerm(term: string): string {
  return term.replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function sleepWithJitter(baseMs: number): Promise<void> {
  const jitter = Math.random() * baseMs;
  return sleep(baseMs + jitter);
}

function isRowObject(value: unknown): value is RowObject {
  return value !== null && typeof value === 'object';
}

function readObjectField(value: unknown): Record<string, unknown> {
  if (value === null || value === undefined) return {};
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown;
      return isRowObject(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return isRowObject(value) ? value : {};
}

function readNullableString(value: unknown): string | undefined {
  if (value === null || value === undefined) return undefined;
  if (typeof value === 'string') return value;
  if (
    typeof value === 'number' ||
    typeof value === 'bigint' ||
    value instanceof Date
  ) {
    return String(value);
  }
  return undefined;
}

/**
 * Convert data to a JSONB SQL fragment.
 * Different SQL drivers handle JSONB parameters differently:
 * - postgres-js/pglite: Need JSON.stringify + ::jsonb cast
 * - bun-sql: Auto-serializes objects, so pass raw objects to avoid double-encoding
 *
 * @param data - The object to convert to JSONB
 * @param driverType - The driver type to determine serialization behavior
 */
function toJsonbSql(
  data: Record<string, unknown>,
  driverType: DrizzleDriverType,
): SQL {
  if (driverType === 'bun-sql') {
    // Bun SQL auto-serializes objects to JSON, so pass raw object
    return sql`${data}::jsonb`;
  }
  // postgres-js and pglite need explicit JSON.stringify
  return sql`${JSON.stringify(data)}::jsonb`;
}

/**
 * Extract detailed error information from postgres-js errors.
 * The postgres-js library provides rich error details that are often lost
 * when converting to generic Error objects.
 *
 * Note: Drizzle/postgres-js often wraps the actual PostgresError inside
 * a `cause` property, so we check both the error itself and error.cause.
 */
/**
 * Renders a failed statement's SQLSTATE into the DAL error message.
 *
 * Without this, `extractPgErrorDetails` was computed, logged, and then thrown
 * away in favour of a fixed string — so a caller could not tell a serialization
 * failure (`40001`) or deadlock (`40P01`) from a permanent write error. Under
 * SERIALIZABLE, Postgres can raise `40001` from an `INSERT ... ON CONFLICT DO
 * UPDATE` itself rather than from `COMMIT`, and a caller that cannot see it
 * treats ordinary contention as fatal and skips its retry.
 */
function describePgFailure(operation: string, error: unknown): string {
  const details = extractPgErrorDetails(error);
  const parts = [details.code, details.message ?? details.detail].filter(
    (part): part is string => typeof part === 'string' && part.length > 0,
  );
  return parts.length > 0 ? `${operation}: ${parts.join(' ')}` : operation;
}

function extractPgErrorDetails(error: unknown): {
  code?: string;
  severity?: string;
  detail?: string;
  hint?: string;
  constraint?: string;
  table?: string;
  column?: string;
  message?: string;
} {
  if (error === null || typeof error !== 'object') {
    return {};
  }

  const err = error as Record<string, unknown>;

  // Check if the actual Postgres error is nested in 'cause' (common with Drizzle/postgres-js)
  // The cause often contains the PostgresError with code, severity, detail, etc.
  const cause = err['cause'];
  const pgError =
    cause !== null && typeof cause === 'object'
      ? (cause as Record<string, unknown>)
      : err;

  // Helper to get string value from either pgError (cause) or err (fallback)
  const getString = (key: string): string | undefined => {
    if (typeof pgError[key] === 'string') return pgError[key] as string;
    if (typeof err[key] === 'string') return err[key] as string;
    return undefined;
  };

  return {
    code: getString('code'),
    severity: getString('severity'),
    detail: getString('detail'),
    hint: getString('hint'),
    constraint: getString('constraint_name') ?? getString('constraint'),
    table: getString('table_name') ?? getString('table'),
    column: getString('column_name') ?? getString('column'),
    message: getString('message'),
  };
}

function isRetryablePgConnectionError(error: unknown): boolean {
  const details = extractPgErrorDetails(error);
  const code = details.code?.toUpperCase();
  const message = (details.message ?? '').toLowerCase();

  if (code === 'CONNECTION_ENDED' || code === 'CONNECTION_CLOSED') {
    return true;
  }

  return [
    'connection ended',
    'connection closed',
    'connection terminated',
    'connection reset',
    'broken pipe',
    'econnreset',
    'etimedout',
    'timeout',
  ].some((needle) => message.includes(needle));
}

/**
 * Configuration for creating a driver from an existing Drizzle database instance
 * Useful for PGlite, Bun SQL, and testing scenarios
 */
export type DrizzleFromDbConfiguration = Readonly<{
  /** Drizzle database instance (postgres.js, PGlite, or Bun SQL) */
  db: DrizzleDb;
  /** Optional mock client for disconnect() - defaults to no-op */
  client?: ClientWithEnd;
  /** Driver type for JSONB serialization behavior - defaults to 'pglite' */
  driverType?: DrizzleDriverType;
  schemaManagement?: DrizzleConfiguration['schemaManagement'];
  acquireTimeoutMs?: DrizzleConfiguration['acquireTimeoutMs'];
}>;

/**
 * postgres.js queues a query for a pool connection with no time limit
 * (`connect_timeout` bounds only opening one), so a pool whose connections
 * are all held, or lost without the client noticing, would make
 * `beginTransaction()` wait forever. The default is generous for a healthy
 * pool; hosts with tighter deadlines set their own.
 */
const DEFAULT_ACQUIRE_TIMEOUT_MS = 30_000;

// ============================================================================
// Transaction Implementation
// ============================================================================

/**
 * Maps our isolation level to PostgreSQL isolation level string
 */
function mapIsolationLevel(
  isolation: TransactionIsolation,
): 'read committed' | 'repeatable read' | 'serializable' {
  switch (isolation) {
    case 'read_committed':
      return 'read committed';
    case 'repeatable_read':
      return 'repeatable read';
    case 'serializable':
      return 'serializable';
  }
}

/**
 * Marker error for explicit rollback
 */
/**
 * Row decoding, identifier quoting, and filter-to-SQL translation shared by
 * `DrizzleTransaction` and `DrizzleDriver`.
 *
 * These lived twice — once per class — because the two implement separate
 * interfaces (`Transaction`, `Driver`) with no common base. The copies had
 * already drifted: `getFieldReference` inlined the base-column list on one side
 * and read `BASE_COLUMN_NAMES` on the other, and `buildWhereConditions` carried
 * its numeric-comparison rationale on only one of the two. Every operator
 * correction had to be applied twice, unenforced.
 */

function extractRows(result: unknown): unknown[] {
  if (Array.isArray(result)) {
    return result;
  }
  if (result && typeof result === 'object' && 'rows' in result) {
    const rows = (result as { rows?: unknown }).rows;
    return Array.isArray(rows) ? rows : [];
  }
  return [];
}

type QueryTimingDetails = Readonly<{
  scope: 'driver' | 'transaction';
  operation: string;
  collection?: string;
  modelType?: string;
}>;

async function executeMeasured(
  db: DrizzleDb,
  logger: Logger,
  query: SQL,
  details: QueryTimingDetails,
): Promise<unknown> {
  const budget = currentReadBudget() ?? new ReadBudget(STANDALONE_READ_BUDGET);
  budget.assertAvailable();
  const startedAt = performance.now();
  try {
    const result = await trace(
      `postgres.${details.scope}.${details.operation}.${details.collection ?? 'raw'}`,
      async () => db.execute(query),
    );
    budget.chargeReturned(details.operation, extractRows(result));
    logger.debug('db query timing', {
      ...details,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      rowCount: extractRows(result).length,
      outcome: 'success',
    });
    return result;
  } catch (error) {
    logger.debug('db query timing', {
      ...details,
      elapsedMs: Math.round((performance.now() - startedAt) * 100) / 100,
      outcome: 'failure',
    });
    throw error;
  }
}

function decodeCasFromRow(row: unknown): Cas {
  if (!isRowObject(row)) return { value: '0' };
  return { value: readNullableString(row['xmin']) ?? '0' };
}

function decodeTypedObjectRow<T extends TypedObjectBase>(
  row: unknown,
): T | undefined {
  if (!isRowObject(row)) return undefined;

  const id = readNullableString(row['id']);
  const type = readNullableString(row['type']);
  if (!id || !type) return undefined;

  const versionRaw = row['version'];
  const version =
    typeof versionRaw === 'number' ? versionRaw : Number(versionRaw ?? 0);

  const created = readNullableString(row['created']) ?? '';
  const modified = readNullableString(row['modified']) ?? '';
  const deleted = readNullableString(row['deleted']);
  const data = readObjectField(row['data']);

  const base: Record<string, unknown> = {
    ...data,
    id,
    type,
    version,
    created,
    modified,
  };
  if (deleted !== undefined) base['deleted'] = deleted;

  return base as T;
}

function ident(name: string): SQL {
  return sql`${sql.identifier(name)}`;
}

/**
 * Physical reference for a stored field. Generated value columns win; a
 * model's slot-0 partition mapping field resolves to the partition's indexed
 * column, since the partition is that field's declared access path. `type`
 * is `undefined` for multi-type partition reads.
 */
function getFieldReference(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string | undefined,
  field: string,
): SQL {
  if (BASE_COLUMN_NAMES.includes(field)) return ident(field);
  const schema = tableSchemas.get(collection);
  const model = schema?.dals?.find((dal) => dal.type === type);
  if (model?.indexes !== undefined) {
    return sql.raw(`NULLIF(${postgresScalarPath(field)}, 'null'::jsonb)`);
  }
  for (const dal of schema?.dals ?? []) {
    // Text and numeric value fields share the `val_` column name; the
    // numeric column's type is what makes ordering numeric.
    if (
      dal.valueIndexes?.includes(field) ||
      dal.numericIndexes?.includes(field)
    ) {
      return ident(`val_${field.toLowerCase()}`);
    }
  }
  for (const [partition, mapping] of Object.entries(
    model?.partitionMappings ?? {},
  )) {
    if (mapping?.[0] === field) return ident(`part_${partition}`);
  }
  return sql`data->>${field}`;
}

/**
 * Models that store generated columns: legacy (undeclared) ones only. Declared
 * models read partition keys and arrays from `data` through expression indexes.
 */
function generatedColumnDals(
  schema: CollectionSchema,
): NonNullable<CollectionSchema['dals']> {
  return (schema.dals ?? []).filter((dal) => dal.indexes === undefined);
}

/** Generated columns declared models used to store; dropped in place (catalog-only). */
function retiredGeneratedColumns(schema: CollectionSchema): string[] {
  const kept = new Set(
    generatedColumnDals(schema).flatMap((dal) => [
      ...(dal.partitions ?? []).map((partition) => `part_${partition.name}`),
      ...(dal.arrayIndexes ?? []).map((field) => `arr_${field.toLowerCase()}`),
    ]),
  );
  return [
    ...new Set(
      (schema.dals ?? [])
        .filter((dal) => dal.indexes !== undefined)
        .flatMap((dal) => [
          ...(dal.partitions ?? []).map(
            (partition) => `part_${partition.name}`,
          ),
          ...(dal.arrayIndexes ?? []).map(
            (field) => `arr_${field.toLowerCase()}`,
          ),
        ]),
    ),
  ].filter((column) => !kept.has(column));
}

function getArrayFieldReference(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  field: string,
): SQL {
  const schema = tableSchemas.get(collection);
  if (schema?.dals) {
    for (const dal of schema.dals) {
      if (!dal.arrayIndexes?.includes(field)) continue;
      // Declared arrays: the per-type partial GIN index is on this exact expression.
      if (dal.indexes !== undefined) return sql.raw(arrayExpression(field));
      return ident(`arr_${field.toLowerCase()}`);
    }
  }

  return sql`data->${field}`;
}

/** The JSONB array a declared `Index.array` field reads, as its GIN index spells it. */
function arrayExpression(field: string): string {
  return `(data -> '${field.replaceAll("'", "''")}')`;
}

/** Per-type partial GIN index for a declared array field; serves `@>` containment. */
function declaredArrayIndexName(
  collection: string,
  type: string,
  field: string,
) {
  return postgresIndexName(`${collection}_${type}_arr_${field.toLowerCase()}`);
}

/**
 * Extended statistics on each declared array expression. The planner ignores
 * the statistics of partial indexes, so without these it estimates any `@>`
 * at a fixed 1% of the table, prefers the scalar index, and filters every row
 * that index selects instead of probing the array's GIN index. Statistics
 * objects cost no writes; ANALYZE fills them.
 */
function arrayStatistics(
  schema: CollectionSchema,
): { name: string; sql: string }[] {
  const fields = new Set(
    (schema.dals ?? []).flatMap((dal) =>
      dal.indexes === undefined ? [] : (dal.arrayIndexes ?? []),
    ),
  );
  return [...fields].sort().map((field) => {
    const name = postgresIndexName(
      `${schema.name}_arr_${field.toLowerCase()}_stx`,
    );
    return {
      name,
      sql: `CREATE STATISTICS IF NOT EXISTS "${name}" ON ${arrayExpression(field)} FROM "${schema.name}";`,
    };
  });
}

function buildWhereConditions(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  filter?: DalFilter,
  includeDeleted = false,
): SQL[] {
  const conditions: SQL[] = [typeIs(type)];
  if (!includeDeleted) {
    conditions.push(notDeletedCondition());
  }

  if (!filter) return conditions;
  const nativeScalars =
    tableSchemas.get(collection)?.dals?.find((dal) => dal.type === type)
      ?.indexes !== undefined;

  // One array operand lets PostgreSQL probe an index once per value instead
  // of planning a BitmapOr branch for each OR term.
  const buildInOrExpression = (
    key: string,
    left: SQL,
    values: readonly (string | number | boolean)[],
    native = false,
  ) => {
    if (values.length === 0) return sql`false`;
    if (values.length > 1 && (native || key === 'id')) {
      return sql`${left} = ANY(${inOperandArraySql(values, native)})`;
    }
    const parts = values.map((value) =>
      native
        ? sql`${left} = ${JSON.stringify(value)}::text::jsonb`
        : sql`${left} = ${value}`,
    );
    return parts.length === 1
      ? parts[0]!
      : sql`(${sql.join(parts, sql` OR `)})`;
  };

  // Hand-written legacy schemas may still expose text-valued generated columns.
  const orderingRef = (
    field: string,
    left: SQL,
    native: boolean,
    ...operands: unknown[]
  ): SQL =>
    operands.every((operand) => typeof operand === 'number') &&
    !native &&
    !BASE_COLUMN_NAMES.includes(field)
      ? sql`(CASE WHEN ${typeIs(type)} THEN ${left} END)::numeric`
      : left;

  const buildNotInAndExpression = (
    left: SQL,
    values: readonly (string | number | boolean)[],
    native = false,
  ) => {
    // Empty operand array: canonical semantics is "matches every row with
    // the field present" — not unconditional `true`, which would also
    // match rows where the column is NULL. The non-empty case already
    // excludes NULL naturally (`NULL != v` is NULL, never true).
    if (values.length === 0) return sql`${left} IS NOT NULL`;
    const parts = values.map((value) =>
      native
        ? sql`${left} != ${JSON.stringify(value)}::text::jsonb`
        : sql`${left} != ${value}`,
    );
    return parts.length === 1
      ? parts[0]!
      : sql`(${sql.join(parts, sql` AND `)})`;
  };

  // SQL NULL and JSON null are both absent; only arrays contribute membership.
  const isJsonArray = (ref: SQL): SQL => sql`jsonb_typeof(${ref}) = 'array'`;

  // Bind serialized JSON as text first: Bun SQL otherwise JSON-encodes the
  // string again when PostgreSQL infers a jsonb parameter.
  const comparableValue = (
    value: string | number | boolean,
    native: boolean,
  ): SQL =>
    native
      ? sql`${JSON.stringify(value)}::text::jsonb`
      : sql`${typeof value === 'boolean' ? String(value) : value}`;

  const buildExpression = (expression: DalFilter): SQL | undefined => {
    const expressions: SQL[] = [];
    for (const [key, condition] of Object.entries(expression)) {
      if (condition === undefined) continue;
      if (key === '$or' || key === '$and') {
        const nested = (expression[key] ?? [])
          .map((child) => buildExpression(child))
          .filter((child): child is SQL => child !== undefined);
        if (nested.length === 0) {
          expressions.push(key === '$or' ? sql`false` : sql`true`);
        } else {
          expressions.push(
            nested.length === 1
              ? nested[0]!
              : sql`(${sql.join(nested, sql` ${sql.raw(key === '$or' ? 'OR' : 'AND')} `)})`,
          );
        }
        continue;
      }

      if (!('operator' in condition)) {
        throw new Error(`Invalid filter expression for ${key}`);
      }
      const native = nativeScalars && !BASE_COLUMN_NAMES.includes(key);
      const fieldRef = getFieldReference(tableSchemas, collection, type, key);
      const textRef = native
        ? sql.raw(postgresScalarPath(key, true))
        : fieldRef;
      switch (condition.operator) {
        case Filter.Operators.IS_NULL:
          expressions.push(sql`${fieldRef} IS NULL`);
          break;
        case Filter.Operators.EQUAL:
          expressions.push(
            sql`${fieldRef} = ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.NOT_EQUAL:
          expressions.push(
            sql`${fieldRef} != ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.GREATER_THAN:
          expressions.push(
            sql`${orderingRef(key, fieldRef, native, condition.value)} > ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.LESS_THAN:
          expressions.push(
            sql`${orderingRef(key, fieldRef, native, condition.value)} < ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.GREATER_THAN_OR_EQUAL:
          expressions.push(
            sql`${orderingRef(key, fieldRef, native, condition.value)} >= ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.LESS_THAN_OR_EQUAL:
          expressions.push(
            sql`${orderingRef(key, fieldRef, native, condition.value)} <= ${comparableValue(condition.value, native)}`,
          );
          break;
        case Filter.Operators.BETWEEN:
          expressions.push(
            sql`${orderingRef(key, fieldRef, native, condition.firstValue, condition.secondValue)} BETWEEN ${comparableValue(condition.firstValue, native)} AND ${comparableValue(condition.secondValue, native)}`,
          );
          break;
        case Filter.Operators.IN:
          expressions.push(
            buildInOrExpression(key, fieldRef, condition.values, native),
          );
          break;
        case Filter.Operators.NOT_IN:
          expressions.push(
            buildNotInAndExpression(fieldRef, condition.values, native),
          );
          break;
        case Filter.Operators.LIKE_AND:
          if (condition.values.length === 0) {
            expressions.push(sql`${textRef} IS NOT NULL`);
          } else {
            for (const term of condition.values) {
              expressions.push(
                sql`${textRef} ILIKE ${'%' + escapeLikeTerm(term) + '%'} ESCAPE '\\'`,
              );
            }
          }
          break;
        case Filter.Operators.LIKE_OR:
          if (condition.values.length === 0) {
            expressions.push(sql`false`);
          } else {
            expressions.push(
              sql`(${sql.join(
                condition.values.map(
                  (term) =>
                    sql`${textRef} ILIKE ${'%' + escapeLikeTerm(term) + '%'} ESCAPE '\\'`,
                ),
                sql` OR `,
              )})`,
            );
          }
          break;
        case Filter.Operators.ANY_IN:
        case Filter.Operators.EVERY_IN:
        case Filter.Operators.NOT_ANY_IN:
        case Filter.Operators.NOT_EVERY_IN: {
          const arrayRef = getArrayFieldReference(
            tableSchemas,
            collection,
            key,
          );
          const any =
            condition.operator === Filter.Operators.ANY_IN ||
            condition.operator === Filter.Operators.NOT_ANY_IN;
          const negative =
            condition.operator === Filter.Operators.NOT_ANY_IN ||
            condition.operator === Filter.Operators.NOT_EVERY_IN;
          const membership = any
            ? condition.values.length === 0
              ? sql`false`
              : sql`(${sql.join(
                  condition.values.map(
                    (value) =>
                      sql`${arrayRef} @> ${JSON.stringify([value])}::text::jsonb`,
                  ),
                  sql` OR `,
                )})`
            : sql`${arrayRef} @> ${JSON.stringify(condition.values)}::text::jsonb`;
          expressions.push(
            sql`(${isJsonArray(arrayRef)} AND ${negative ? sql`NOT (${membership})` : membership})`,
          );
          break;
        }
      }
    }
    return expressions.length === 0
      ? undefined
      : expressions.length === 1
        ? expressions[0]
        : sql`(${sql.join(expressions, sql` AND `)})`;
  };

  if (filter) {
    const filterExpression = buildExpression(filter);
    if (filterExpression) conditions.push(filterExpression);
  }

  return conditions;
}

/**
 * Mutation statement text shared by `DrizzleTransaction` and `DrizzleDriver`.
 *
 * Only the SQL is shared. Execution policy stays with each class and is a real
 * difference, not drift: the driver runs statements through `executeWithRetry`
 * (retry plus circuit breaker), while the transaction executes directly —
 * retrying inside an open transaction would be wrong. Error labels differ for
 * the same reason. What must never diverge is the column list and the
 * `RETURNING` clause, which is exactly what lives here.
 */

function baseColumnValuesSql<T extends TypedObjectBase>(
  value: T,
  driverType: DrizzleDriverType,
): SQL {
  const { id, type, version, created, modified, deleted, ...data } = value;
  return sql`(
          ${id},
          ${type},
          ${version ?? 0},
          ${created}::timestamptz,
          ${modified}::timestamptz,
          ${deleted ? sql`${deleted}::timestamptz` : sql`NULL`},
          ${toJsonbSql(data, driverType)}
        )`;
}

function insertSql<T extends TypedObjectBase>(
  collection: string,
  value: T,
  driverType: DrizzleDriverType,
): SQL {
  return sql`
        INSERT INTO ${sql.identifier(collection)}
          (id, type, version, created, modified, deleted, data)
        VALUES ${baseColumnValuesSql(value, driverType)}
        RETURNING xmin::text::bigint
      `;
}

function insertManySql<T extends TypedObjectBase>(
  collection: string,
  values: T[],
  driverType: DrizzleDriverType,
): SQL {
  const valueRows = values.map((value) =>
    baseColumnValuesSql(value, driverType),
  );
  return sql`
        INSERT INTO ${sql.identifier(collection)}
          (id, type, version, created, modified, deleted, data)
        VALUES ${sql.join(valueRows, sql`, `)}
        RETURNING xmin::text::bigint
      `;
}

function upsertSql<T extends TypedObjectBase>(
  collection: string,
  value: T,
  driverType: DrizzleDriverType,
  cas: Cas | undefined,
): SQL {
  return sql`
        INSERT INTO ${sql.identifier(collection)}
          (id, type, version, created, modified, deleted, data)
        VALUES ${baseColumnValuesSql(value, driverType)}
        ON CONFLICT (id) DO UPDATE SET
          type = EXCLUDED.type,
          version = EXCLUDED.version,
          modified = EXCLUDED.modified,
          deleted = EXCLUDED.deleted,
          data = EXCLUDED.data
        WHERE ${sql.identifier(collection)}.deleted IS NULL
        ${
          cas
            ? sql`AND ${sql.identifier(collection)}.xmin::text::bigint = ${cas.value}::bigint`
            : sql``
        }
        RETURNING xmin::text::bigint
      `;
}

/** DELETE with an optional CAS predicate. Four call sites — two per class —
 * that must agree on the predicate and the `RETURNING` clause. */
function removeSql(collection: string, id: string, cas: Cas | undefined): SQL {
  const match = cas
    ? sql`${id} AND xmin::text::bigint = ${cas.value}::bigint`
    : sql`${id}`;
  return sql`
        DELETE FROM ${sql.identifier(collection)}
        WHERE id = ${match}
        RETURNING xmin::text::bigint
      `;
}
function softRemoveSql(
  collection: string,
  type: string,
  id: string,
  cas: Cas | undefined,
  modified?: TypedObjectBase['modified'],
): SQL {
  const timestamp =
    modified === undefined
      ? sql`CURRENT_TIMESTAMP`
      : sql`${modified}::timestamptz`;
  return sql`
    UPDATE ${sql.identifier(collection)}
    SET deleted = ${timestamp}, modified = ${timestamp}
    WHERE id = ${id}
      AND type = ${type}
      AND deleted IS NULL
      ${cas ? sql`AND xmin::text::bigint = ${cas.value}::bigint` : sql``}
    RETURNING xmin::text::bigint
  `;
}
function restoreSql(
  collection: string,
  type: string,
  id: string,
  cas: Cas | undefined,
  modified?: TypedObjectBase['modified'],
): SQL {
  const timestamp =
    modified === undefined
      ? sql`CURRENT_TIMESTAMP`
      : sql`${modified}::timestamptz`;
  return sql`
    UPDATE ${sql.identifier(collection)}
    SET deleted = NULL, modified = ${timestamp}
    WHERE id = ${id}
      AND type = ${type}
      AND deleted IS NOT NULL
      ${cas ? sql`AND xmin::text::bigint = ${cas.value}::bigint` : sql``}
    RETURNING xmin::text::bigint
  `;
}
function bulkUpdateClauses<T extends TypedObjectBase>(
  updates: BulkUpdate<T>,
): SQL[] {
  const clauses: SQL[] = [];
  if (updates.type !== undefined)
    clauses.push(sql`${ident('type')} = ${updates.type}`);
  if (updates.version !== undefined)
    clauses.push(sql`${ident('version')} = ${updates.version}`);
  if (updates.created !== undefined)
    clauses.push(sql`${ident('created')} = ${updates.created}::timestamptz`);
  if (updates.modified !== undefined)
    clauses.push(sql`${ident('modified')} = ${updates.modified}::timestamptz`);
  if (updates.deleted !== undefined)
    clauses.push(sql`${ident('deleted')} = ${updates.deleted}::timestamptz`);
  let data = sql`${ident('data')}`;
  let changed = false;
  const values: Record<string, unknown> = {};
  for (const [field, value] of Object.entries(updates)) {
    if (BASE_COLUMN_NAMES.includes(field)) continue;
    changed = true;
    if (value === undefined) data = sql`(${data} - ${field})`;
    else values[field] = value;
  }
  if (Object.keys(values).length > 0)
    data = sql`(${data} || ${JSON.stringify(values)}::text::jsonb)`;
  if (changed) clauses.push(sql`${ident('data')} = ${data}`);
  return clauses;
}

/**
 * The ids of the first `limit` rows `conditions` select, in order: a bounded
 * bulk mutation's row set. The id is the final tie-break unless the order
 * names it.
 */
function selectedIdsSql(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  conditions: SQL[],
  selection: BulkSelection,
): SQL {
  const stated = normalizeOrderBy(selection.orderBy);
  // The caller's own id term stands, direction and position included.
  const orderBy = stated.some((term) => term.field === 'id')
    ? stated
    : [...stated, { field: 'id', direction: 'ASC' as const }];
  return sql`SELECT id FROM ${sql.identifier(collection)}
    WHERE ${sql.join(conditions, sql` AND `)}
    ${orderByClause<TypedObjectBase & Record<string, unknown>>(tableSchemas, collection, type, orderBy)}
    LIMIT ${selection.limit}`;
}

/**
 * The ORDER BY clause shared by find and partition reads. Both accept the
 * owner's single-or-composite ordering contract.
 */
function orderByClause<T extends TypedObjectBase>(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string | undefined,
  orderBy: Exclude<NonNullable<FindOptions<T>['orderBy']>, 'relevance'>,
): SQL {
  const orderings = normalizeOrderBy(orderBy);
  const clauses = orderings.map((ordering) => {
    const fieldRef = getFieldReference(
      tableSchemas,
      collection,
      type,
      String(ordering.field),
    );
    const direction = ordering.direction === 'ASC' ? sql` ASC` : sql` DESC`;
    return sql`${fieldRef}${direction}`;
  });
  return sql`ORDER BY ${sql.join(clauses, sql`, `)}`;
}

function fullTextSearchCondition(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  search: SearchOptions,
  terms: readonly string[],
): SQL {
  const dal = tableSchemas
    .get(collection)
    ?.dals?.find((entry) => entry.type === type);
  const declaration = dal?.indexes?.[search.index];
  if (!declaration || declaration.kind !== 'fullText') return sql`false`;
  const expressions = declaration.fields.map((field) =>
    sql.raw(`(data->>'${field.replaceAll("'", "''")}')`),
  );
  const searchTerms = search.mode === 'all' ? [...new Set(terms)] : [...terms];
  if (searchTerms.length === 0) return sql`false`;
  if (search.mode === 'phrase') {
    const phrase = `"${searchTerms.join(' ').replaceAll('"', '\\"')}"`;
    return sql`(${sql.join(
      expressions.map((expression) => sql`${expression} ==> ${phrase}`),
      sql` OR `,
    )})`;
  }
  const termConditions = searchTerms.map(
    (term) =>
      sql`(${sql.join(
        expressions.map((expression) => sql`${expression} ==> ${term}`),
        sql` OR `,
      )})`,
  );
  return sql`(${sql.join(
    termConditions,
    sql.raw(search.mode === 'all' ? ' AND ' : ' OR '),
  )})`;
}
async function analyzeTinTerms(
  db: DrizzleDb,
  logger: Logger,
  text: string,
  scope: QueryTimingDetails['scope'],
): Promise<string[]> {
  const result = await executeMeasured(
    db,
    logger,
    sql`SELECT * FROM tin.tokenize(${text})`,
    { scope, operation: 'search.tokenize' },
  );
  return extractRows(result).flatMap((row) => {
    if (typeof row === 'string') return [row];
    if (isRowObject(row) && typeof row['tokenize'] === 'string') {
      return [row['tokenize']];
    }
    return [];
  });
}
function representativeCondition(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  selection: NonNullable<FindOptions<TypedObjectBase>['distinctBy']>,
  includeDeleted: boolean,
): SQL {
  const field = getFieldReference(
    tableSchemas,
    collection,
    type,
    selection.field,
  );
  const conditions = buildWhereConditions(
    tableSchemas,
    collection,
    type,
    selection.within,
    includeDeleted,
  );
  return sql`id IN (
    WITH representatives AS MATERIALIZED (
      SELECT id, ROW_NUMBER() OVER (
        PARTITION BY ${field}, CASE WHEN ${field} IS NULL THEN id END ORDER BY id
      ) AS representative_rank
      FROM ${sql.identifier(collection)}
      WHERE ${sql.join(conditions, sql` AND `)}
    ) SELECT id FROM representatives WHERE representative_rank = 1
  )`;
}

/** Distinct `IN` operands as one array: JSON elements for native paths, text for `id`. */
function inOperandArraySql(
  values: readonly (string | number | boolean)[],
  native: boolean,
): SQL {
  const operands = JSON.stringify([...new Set(values)]);
  return native
    ? sql`ARRAY(SELECT jsonb_array_elements(${operands}::text::jsonb))`
    : sql`ARRAY(SELECT jsonb_array_elements_text(${operands}::text::jsonb))`;
}

type OrderedMerge = {
  readonly field: string;
  readonly values: readonly (string | number | boolean)[];
  /** The filter without the merged `IN`; each branch fixes that field instead. */
  readonly rest: DalFilter;
};

/**
 * A conjunctive multi-value `IN` on a declared value-index column whose
 * earlier columns are fixed by equality. Each value then reads one ordered
 * index range, and only `offset + limit` rows per value reach the final sort.
 */
function orderedMergeFor<T extends TypedObjectBase>(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  filter: DalFilter | undefined,
  orderBy: Exclude<NonNullable<FindOptions<T>['orderBy']>, 'relevance'>,
): OrderedMerge | undefined {
  const indexes = tableSchemas
    .get(collection)
    ?.dals?.find((dal) => dal.type === type)?.indexes;
  if (filter === undefined || indexes === undefined) return undefined;
  const equalities = new Set<string>();
  const candidates: {
    readonly node: DalFilter;
    readonly field: string;
    readonly values: readonly (string | number | boolean)[];
  }[] = [];
  const visit = (node: DalFilter): void => {
    for (const [field, condition] of Object.entries(node)) {
      if (condition === undefined || field === '$or') continue;
      if (field === '$and') {
        for (const child of node.$and ?? []) visit(child);
        continue;
      }
      if (!('operator' in condition)) continue;
      if (condition.operator === Filter.Operators.EQUAL) equalities.add(field);
      if (condition.operator === Filter.Operators.IN) {
        candidates.push({ node, field, values: condition.values });
      }
    }
  };
  visit(filter);
  const ordered = new Set(
    normalizeOrderBy(orderBy).map((term) => String(term.field)),
  );
  const target = candidates.find(
    (candidate) =>
      new Set(candidate.values).size > 1 &&
      !ordered.has(candidate.field) &&
      !BASE_COLUMN_NAMES.includes(candidate.field) &&
      Object.values(indexes).some((index) => {
        if (index.kind !== 'value') return false;
        const position = index.fields.indexOf(candidate.field);
        return (
          position >= 0 &&
          index.fields
            .slice(0, position)
            .every((field) => equalities.has(field))
        );
      }),
  );
  if (target === undefined) return undefined;
  const without = (node: DalFilter): DalFilter => {
    const copy: DalFilter = {};
    for (const [field, condition] of Object.entries(node)) {
      if (node === target.node && field === target.field) continue;
      copy[field] =
        field === '$and' ? (node.$and ?? []).map(without) : condition;
    }
    return copy;
  };
  return {
    field: target.field,
    values: [...new Set(target.values)],
    rest: without(filter),
  };
}

/**
 * One partition value across its member types, through the partition's
 * `(key, created, id)` expression index, in order and stopped at the limit.
 */
function partitionSql(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  partition: string,
  key: readonly string[],
  options: PartitionReadOptions,
): SQL {
  const schema = tableSchemas.get(collection);
  const index =
    schema === undefined ? undefined : partitionIndexFor(schema, partition);
  if (index === undefined)
    throw new Error(
      `Partition ${partition} has no partition index on ${collection}`,
    );
  if (key.length !== partitionKeySlots(index))
    throw new Error(
      `Partition ${partition} key requires ${partitionKeySlots(index)} values`,
    );
  const direction =
    options.direction === 'DESC' ? sql.raw('DESC') : sql.raw('ASC');
  const conditions: SQL[] = [
    sql.raw(`type IN (${partitionMembersSql(index)})`),
  ];
  if (options.includeDeleted !== true) conditions.push(notDeletedCondition());
  for (const [slot, value] of key.entries())
    conditions.push(
      sql`${sql.raw(`(${postgresPartitionKey(index, slot)})`)} = ${value}`,
    );
  if (options.types !== undefined)
    conditions.push(
      options.types.length === 0
        ? sql`false`
        : sql`(${sql.join(
            options.types.map((type) => typeIs(type)),
            sql` OR `,
          )})`,
    );
  if (options.after !== undefined)
    conditions.push(
      options.direction === 'DESC'
        ? sql`(created, id) < (${options.after.created}::timestamptz, ${options.after.id})`
        : sql`(created, id) > (${options.after.created}::timestamptz, ${options.after.id})`,
    );
  const limit =
    options.limit === undefined || options.limit === Infinity
      ? sql``
      : sql` LIMIT ${normalizeReadLimit(options.limit)}`;
  // Order by the stored columns: `created` in the select list is its text rendering.
  return sql`SELECT id, type, version, to_json(created)#>>'{}' as created,
    to_json(modified)#>>'{}' as modified, to_json(deleted)#>>'{}' as deleted, data
    FROM ${sql.identifier(collection)}
    WHERE ${sql.join(conditions, sql` AND `)}
    ORDER BY ${sql.identifier(collection)}.created ${direction}, ${sql.identifier(collection)}.id ${direction}${limit}`;
}

function findSql<T extends TypedObjectBase>(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  options: FindOptions<T>,
  searchTerms: readonly string[] = [],
  columns: SQL = sql`id, type, version, to_json(created)#>>'{}' as created,
    to_json(modified)#>>'{}' as modified, to_json(deleted)#>>'{}' as deleted, data`,
): SQL {
  const { offset, filter, orderBy, includeDeleted = false } = options;
  const limit = normalizeReadLimit(options.limit);
  const merge =
    orderBy === undefined ||
    orderBy === 'relevance' ||
    options.seededOrder !== undefined ||
    options.search !== undefined ||
    limit === Infinity
      ? undefined
      : orderedMergeFor<T>(tableSchemas, collection, type, filter, orderBy);
  const conditions = buildWhereConditions(
    tableSchemas,
    collection,
    type,
    merge?.rest ?? filter,
    includeDeleted,
  );
  if (options.distinctBy) {
    conditions.push(
      representativeCondition(
        tableSchemas,
        collection,
        type,
        options.distinctBy,
        includeDeleted,
      ),
    );
  }
  for (const relationship of options.having ?? []) {
    conditions.push(
      relationshipCondition(tableSchemas, collection, type, relationship),
    );
  }
  for (const relationship of options.lacking ?? []) {
    conditions.push(
      sql`NOT ${relationshipCondition(
        tableSchemas,
        collection,
        type,
        relationship,
      )}`,
    );
  }
  if (options.search) {
    conditions.push(
      fullTextSearchCondition(
        tableSchemas,
        collection,
        type,
        options.search,
        searchTerms,
      ),
    );
  }

  if (merge !== undefined && orderBy !== undefined && orderBy !== 'relevance') {
    const keys = normalizeOrderBy(orderBy).map((term, index) => ({
      expression: getFieldReference(
        tableSchemas,
        collection,
        type,
        String(term.field),
      ),
      alias: sql.identifier(`dal_order_${index}`),
      direction: term.direction === 'ASC' ? sql` ASC` : sql` DESC`,
    }));
    const branchField = getFieldReference(
      tableSchemas,
      collection,
      type,
      merge.field,
    );
    return sql`
        SELECT ${columns}
        FROM ${sql.identifier(collection)}
        WHERE id IN (
          SELECT dal_branch.id
          FROM jsonb_array_elements(${JSON.stringify(merge.values)}::text::jsonb) AS dal_merge(value)
          CROSS JOIN LATERAL (
            SELECT id, ${sql.join(
              keys.map((key) => sql`${key.expression} AS ${key.alias}`),
              sql`, `,
            )}
            FROM ${sql.identifier(collection)}
            WHERE ${sql.join(conditions, sql` AND `)}
              AND ${branchField} = dal_merge.value
            ORDER BY ${sql.join(
              keys.map((key) => sql`${key.expression}${key.direction}`),
              sql`, `,
            )}
            LIMIT ${limit + (offset ?? 0)}
          ) AS dal_branch
          ORDER BY ${sql.join(
            keys.map((key) => sql`dal_branch.${key.alias}${key.direction}`),
            sql`, `,
          )}
          LIMIT ${limit}${offset ? sql` OFFSET ${offset}` : sql``}
        )
        ${orderByClause<T>(tableSchemas, collection, type, orderBy)}
      `;
  }

  let query = sql`
        SELECT ${columns}
        FROM ${sql.identifier(collection)}
        WHERE ${sql.join(conditions, sql` AND `)}
      `;

  if (options.seededOrder !== undefined) {
    if (orderBy !== undefined) {
      throw new ReadSafetyFailure(
        DALErrors.dbQuery(
          'Choose seeded ordering or field ordering, not both',
          undefined,
          'invalid-query',
        ),
      );
    }
    query = sql`${query} ORDER BY ${seededOrderSql('postgres', options.seededOrder.seed, sql`id`)}, id`;
  } else if (orderBy === 'relevance' && options.search) {
    query = sql`${query} ORDER BY tin.score(ctid) DESC`;
  } else if (orderBy && orderBy !== 'relevance') {
    query = sql`${query} ${orderByClause<T>(
      tableSchemas,
      collection,
      type,
      orderBy,
    )}`;
  }
  if (limit !== Infinity) query = sql`${query} LIMIT ${limit}`;
  if (offset) query = sql`${query} OFFSET ${offset}`;
  return query;
}

async function selectProjection<
  T extends TypedObjectBase,
  K extends keyof T & string,
>(
  db: DrizzleDb,
  backend: DrizzleDriverType,
  tableSchemas: Map<string, CollectionSchema>,
  logger: Logger,
  collection: string,
  type: string,
  fields: readonly K[],
  options: FindOptions<T>,
  scope: QueryTimingDetails['scope'],
): Promise<DbResult<Pick<T, K>[]>> {
  try {
    if (fields.length === 0)
      return err(
        DALErrors.dbQuery('Select requires fields', undefined, 'invalid-query'),
      );
    let terms: readonly string[] = [];
    if (options.search) {
      if (backend === 'pglite')
        return err(
          DALErrors.dbQuery(
            'full-text search is unsupported by the PGlite PostgreSQL backend',
          ),
        );
      terms = await analyzeTinTerms(db, logger, options.search.text, scope);
      if (terms.length === 0)
        return err(
          DALErrors.dbQuery(
            'invalid full-text search query',
            undefined,
            'invalid-query',
          ),
        );
    }
    const columns = fields.map((key, index) => {
      const value =
        key === 'id' ||
        key === 'type' ||
        key === 'version' ||
        key === 'created' ||
        key === 'modified' ||
        key === 'deleted'
          ? sql`to_json(${sql.identifier(key)})::text`
          : sql`(data -> ${key})::text`;
      return sql`${value} AS ${sql.identifier(`f${index}`)}`;
    });
    const result = await executeMeasured(
      db,
      logger,
      findSql(
        tableSchemas,
        collection,
        type,
        options,
        terms,
        sql.join(columns, sql`, `),
      ),
      { scope, operation: 'select', collection, modelType: type },
    );
    const projected: Pick<T, K>[] = [];
    for (const row of extractRows(result)) {
      if (!isRowObject(row)) throw new Error('Invalid stored projection row');
      projected.push(decodeProjection<T, K>(row, fields));
    }
    return ok({ value: projected });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    logger.warn('select failed', {
      error,
      pgDetails: extractPgErrorDetails(error),
    });
    return err(
      DALErrors.dbQuery(
        'select operation failed',
        extractPgErrorDetails(error),
      ),
    );
  }
}
function relationshipCondition(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  outerType: string,
  relationship: RelationshipQuery,
): SQL {
  const schema = tableSchemas.get(collection);
  const target = schema?.dals?.find((dal) => dal.type === relationship.model);
  const outer = schema?.dals?.find((dal) => dal.type === outerType);
  const targetFields =
    target?.partitionMappings?.[relationship.partition] ??
    target?.partitions
      ?.filter((partition) => partition.name === relationship.partition)
      .map((partition) => partition.valueField) ??
    [];
  const outerFields =
    outer?.partitionMappings?.[relationship.partition] ??
    outer?.partitions
      ?.filter((partition) => partition.name === relationship.partition)
      .map((partition) => partition.valueField) ??
    [];
  if (
    targetFields.length === 0 ||
    outerFields.length !== targetFields.length ||
    targetFields.some((field) => field === undefined) ||
    outerFields.some((field) => field === undefined)
  ) {
    return sql`false`;
  }
  const conditions = buildWhereConditions(
    tableSchemas,
    collection,
    relationship.model,
    relationship.filter,
    relationship.includeDeleted ?? false,
  );
  // Declared partitions correlate through the partition's own index (one probe per outer row).
  const partitionIndex =
    schema === undefined
      ? undefined
      : partitionIndexFor(schema, relationship.partition);
  if (partitionIndex !== undefined) {
    const keys = outerFields.map((outerField, slot) => {
      const outerKey = BASE_COLUMN_NAMES.includes(outerField)
        ? `"${collection.replaceAll('"', '""')}"."${outerField}"::text`
        : `"${collection.replaceAll('"', '""')}".${postgresScalarPath(outerField, true)}`;
      return sql.raw(
        `(${postgresPartitionKey(partitionIndex, slot)}) = ${outerKey}`,
      );
    });
    return sql`
    EXISTS (
      SELECT 1
      FROM ${sql.identifier(collection)} AS rel
      WHERE ${sql.join(conditions, sql` AND `)}
        AND ${sql.raw(`type IN (${partitionMembersSql(partitionIndex)})`)}
        AND ${sql.join(keys, sql` AND `)}
    )
  `;
  }
  const comparisons = targetFields.map((targetField, index) => {
    const outerField = outerFields[index]!;
    if (BASE_COLUMN_NAMES.includes(targetField)) {
      const outerRef = BASE_COLUMN_NAMES.includes(outerField)
        ? sql`${ident(collection)}.${ident(outerField)}`
        : sql`${ident(collection)}.data->>${outerField}`;
      return sql`rel.${ident(targetField)} = ${outerRef}`;
    }
    const targetRef = sql`NULLIF(rel.data->${sql.raw(`'${targetField.replaceAll("'", "''")}'`)}, 'null'::jsonb)`;
    const outerRef = BASE_COLUMN_NAMES.includes(outerField)
      ? sql`to_jsonb(${ident(collection)}.${ident(outerField)})`
      : sql`NULLIF(${ident(collection)}.data->${sql.raw(`'${outerField.replaceAll("'", "''")}'`)}, 'null'::jsonb)`;
    return sql`${targetRef} = ${outerRef}`;
  });
  return sql`
    EXISTS (
      SELECT 1
      FROM ${sql.identifier(collection)} AS rel
      WHERE ${sql.join(conditions, sql` AND `)}
        AND ${sql.join(comparisons, sql` AND `)}
    )
  `;
}

/**
 * `COUNT(*)` over the same filter translation `find` uses, plus the decoder for
 * its result. The two belong together: the decoder reads the `total_size` alias
 * this query declares, so splitting them would let the alias drift.
 */
function countSql<T extends TypedObjectBase>(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  filter: Filter<T, keyof T | 'created' | 'modified' | 'deleted'>,
): SQL {
  const conditions = buildWhereConditions(
    tableSchemas,
    collection,
    type,
    filter,
  );
  return sql`
        SELECT COUNT(*) as total_size
        FROM ${sql.identifier(collection)}
        WHERE ${sql.join(conditions, sql` AND `)}
      `;
}

function decodeCount(result: unknown): number {
  const first = extractRows(result)[0];
  if (!isRowObject(first)) return 0;
  const totalRaw = first['total_size'];
  return typeof totalRaw === 'number' ? totalRaw : Number(totalRaw ?? 0);
}

function isArrayAggregateField(
  schema: CollectionSchema | undefined,
  type: string,
  field: string,
): boolean {
  const dal = schema?.dals?.find((entry) => entry.type === type);
  return Boolean(
    dal?.arrayIndexes?.includes(field) ||
    Object.values(dal?.indexes ?? {}).some(
      (declaration) =>
        declaration.kind === 'array' && declaration.fields.includes(field),
    ),
  );
}

function aggregateSql<T extends TypedObjectBase>(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  type: string,
  request: AggregateRequest<T>,
  searchTerms: readonly string[] = [],
): SQL {
  const { query, aggregate } = request;
  const conditions = buildWhereConditions(
    tableSchemas,
    collection,
    type,
    query.filter,
    query.includeDeleted ?? false,
  );
  if (query.distinctBy) {
    conditions.push(
      representativeCondition(
        tableSchemas,
        collection,
        type,
        query.distinctBy,
        query.includeDeleted ?? false,
      ),
    );
  }
  for (const relationship of query.having ?? []) {
    conditions.push(
      relationshipCondition(tableSchemas, collection, type, relationship),
    );
  }
  for (const relationship of query.lacking ?? []) {
    conditions.push(
      sql`NOT ${relationshipCondition(
        tableSchemas,
        collection,
        type,
        relationship,
      )}`,
    );
  }
  if (query.search) {
    conditions.push(
      fullTextSearchCondition(
        tableSchemas,
        collection,
        type,
        query.search,
        searchTerms,
      ),
    );
  }
  const schema = tableSchemas.get(collection);
  const arrayField =
    aggregate.operation === 'count'
      ? false
      : isArrayAggregateField(schema, type, aggregate.field);
  const scalarField =
    aggregate.operation === 'count'
      ? undefined
      : arrayField
        ? getArrayFieldReference(tableSchemas, collection, aggregate.field)
        : (() => {
            const dal = schema?.dals?.find((entry) => entry.type === type);
            const isNumeric = dal?.numericIndexes?.includes(aggregate.field);
            return isNumeric
              ? getFieldReference(
                  tableSchemas,
                  collection,
                  type,
                  aggregate.field,
                )
              : sql.raw(postgresScalarPath(aggregate.field));
          })();
  const field = scalarField;
  const where = sql`WHERE ${sql.join(conditions, sql` AND `)}`;
  if (aggregate.operation === 'count') {
    return sql`SELECT COUNT(*) AS value FROM ${sql.identifier(collection)} ${where}`;
  }
  const elements = arrayField
    ? sql`jsonb_array_elements_text(
        CASE WHEN jsonb_typeof(${field}) = 'array'
             THEN ${field} ELSE '[]'::jsonb END
      ) AS aggregate_element`
    : undefined;
  if (aggregate.operation === 'distinct') {
    if (arrayField) {
      return sql`
        SELECT DISTINCT value
        FROM (
          SELECT aggregate_element AS value
          FROM ${sql.identifier(collection)}, LATERAL ${elements}
          ${where}
          UNION ALL
          SELECT NULL::text AS value
          FROM ${sql.identifier(collection)}
          ${where} AND (
            NOT (data ? ${aggregate.field}) OR
            jsonb_typeof(data->${aggregate.field}) <> 'array'
          )
        ) AS aggregate_values
        ORDER BY value
      `;
    }
    return sql`
      SELECT DISTINCT ${field} AS value
      FROM ${sql.identifier(collection)}
      ${where}
      ORDER BY value
    `;
  }
  if (aggregate.operation === 'groupCount') {
    if (arrayField) {
      return sql`
        SELECT value, SUM(count)::bigint AS count
        FROM (
          SELECT aggregate_element AS value, ${aggregate.arrayMode === 'occurrences' ? sql`COUNT(*)` : sql`COUNT(DISTINCT id)`}::bigint AS count
          FROM ${sql.identifier(collection)}, LATERAL ${elements}
          ${where}
          GROUP BY aggregate_element
          UNION ALL
          SELECT NULL::text AS value, COUNT(*)::bigint AS count
          FROM ${sql.identifier(collection)}
          ${where} AND (
            NOT (data ? ${aggregate.field}) OR
            jsonb_typeof(data->${aggregate.field}) <> 'array'
          )
          HAVING COUNT(*) > 0
        ) AS aggregate_groups
        GROUP BY value
        ORDER BY value
      `;
    }
    return sql`
      SELECT ${field} AS value, COUNT(*) AS count
      FROM ${sql.identifier(collection)}
      ${where}
      GROUP BY ${field}
      ORDER BY value
    `;
  }
  const numericColumn = schema?.dals
    ?.find((entry) => entry.type === type)
    ?.numericIndexes?.includes(aggregate.field);
  const rangeField = arrayField
    ? sql`NULLIF(aggregate_element, '')::numeric`
    : numericColumn
      ? getFieldReference(tableSchemas, collection, type, aggregate.field)
      : sql`(CASE WHEN jsonb_typeof(${sql.raw(postgresScalarPath(aggregate.field))}) = 'number' THEN (${sql.raw(postgresScalarPath(aggregate.field, true))})::numeric END)`;
  if (aggregate.operation === 'quartiles') {
    const from = arrayField
      ? sql`${sql.identifier(collection)}, LATERAL ${elements}`
      : sql`${sql.identifier(collection)}`;
    return sql`
      WITH numeric_values AS (
        SELECT ${arrayField ? sql`DISTINCT id,` : sql``} ${rangeField} AS value FROM ${from} ${where}
      ), ranked_values AS (
        SELECT value, ROW_NUMBER() OVER (ORDER BY value) AS rank,
          COUNT(*) OVER () AS count
        FROM numeric_values WHERE value IS NOT NULL
      )
      SELECT MIN(value) AS min, MAX(value) AS max,
        MAX(CASE WHEN rank = ROUND((count - 1) * 0.25) + 1 THEN value END) AS lower_quartile,
        MAX(CASE WHEN rank = ROUND((count - 1) * 0.5) + 1 THEN value END) AS median,
        MAX(CASE WHEN rank = ROUND((count - 1) * 0.75) + 1 THEN value END) AS upper_quartile
      FROM ranked_values
    `;
  }
  if (aggregate.operation === 'sum') {
    if (arrayField) {
      return sql`
        SELECT SUM(value) AS value FROM (
          SELECT DISTINCT id, ${rangeField} AS value
          FROM ${sql.identifier(collection)}, LATERAL ${elements}
          ${where}
        ) AS numeric_values
      `;
    }
    return sql`
      SELECT SUM(${rangeField}) AS value
      FROM ${sql.identifier(collection)}
      ${where}
    `;
  }
  if (arrayField) {
    return sql`
      SELECT MIN(${rangeField}) AS min, MAX(${rangeField}) AS max
      FROM ${sql.identifier(collection)}, LATERAL ${elements}
      ${where}
    `;
  }
  return sql`
    SELECT MIN(${rangeField}) AS min, MAX(${rangeField}) AS max
    FROM ${sql.identifier(collection)}
    ${where}
  `;
}
function decodeAggregateResult(
  operation: AggregateOperation,
  rows: unknown[],
): AggregateResult {
  if (operation.operation === 'count') {
    const row = rows[0];
    return {
      operation: 'count',
      value: isRowObject(row) ? Number(row['value'] ?? 0) : 0,
    };
  }
  if (operation.operation === 'distinct') {
    return {
      operation: 'distinct',
      value: rows.flatMap((row) => (isRowObject(row) ? [row['value']] : [])),
    };
  }
  if (operation.operation === 'groupCount') {
    return {
      operation: 'groupCount',
      value: rows.flatMap((row) => {
        if (!isRowObject(row)) return [];
        return [{ value: row['value'], count: Number(row['count'] ?? 0) }];
      }),
    };
  }
  const row = rows[0];
  if (operation.operation === 'sum') {
    return {
      operation: 'sum',
      value: isRowObject(row) ? Number(row['value'] ?? 0) : 0,
    };
  }
  if (operation.operation === 'quartiles') {
    return {
      operation: 'quartiles',
      value:
        !isRowObject(row) || row['min'] == null
          ? null
          : {
              min: Number(row['min']),
              lowerQuartile: Number(row['lower_quartile']),
              median: Number(row['median']),
              upperQuartile: Number(row['upper_quartile']),
              max: Number(row['max']),
            },
    };
  }
  if (!isRowObject(row) || row['min'] == null || row['max'] == null) {
    return { operation: 'range', value: null };
  }
  return {
    operation: 'range',
    value: { min: Number(row['min']), max: Number(row['max']) },
  };
}
function getSql(
  tableSchemas: Map<string, CollectionSchema>,
  collection: string,
  id: string,
  options?: PointReadOptions,
): SQL {
  const conditions =
    options?.scope === undefined
      ? [options?.includeDeleted ? sql`TRUE` : notDeletedCondition()]
      : buildWhereConditions(
          tableSchemas,
          collection,
          options.scope.type,
          options.scope.filter,
          options.includeDeleted,
        );
  return sql`
        SELECT
          id,
          type,
          version,
          to_json(created)#>>'{}' as created,
          to_json(modified)#>>'{}' as modified,
          to_json(deleted)#>>'{}' as deleted,
          data,
          xmin::text::bigint
        FROM ${sql.identifier(collection)}
        WHERE id = ${id} AND ${sql.join(conditions, sql` AND `)}
        LIMIT 1
      `;
}

function getManySql(
  collection: string,
  ids: string[],
  includeDeleted = false,
): SQL {
  // OR-chained equality rather than ANY(array): PGlite's parameter handling
  // does not cope with the array form.
  const idConditions = ids.map((id) => sql`id = ${id}`);
  return sql`
        SELECT
          id,
          type,
          version,
          to_json(created)#>>'{}' as created,
          to_json(modified)#>>'{}' as modified,
          to_json(deleted)#>>'{}' as deleted,
          data,
          xmin::text::bigint
        FROM ${sql.identifier(collection)}
        WHERE (${sql.join(idConditions, sql` OR `)}) AND ${
          includeDeleted ? sql`TRUE` : notDeletedCondition()
        }
      `;
}

/**
 * The one thing `DrizzleTransaction` and `DrizzleDriver` genuinely do
 * differently for a mutation: how the statement runs, and how failures are
 * worded. Everything else about these operations — the statement, the row
 * decoding, the CAS-mismatch handling — is identical, and lives once in the
 * `perform*` functions below.
 *
 * The driver runs statements through `executeWithRetry` (retry plus circuit
 * breaker). A transaction MUST NOT retry — a retried statement inside an open
 * transaction would replay against a failed snapshot — so it executes
 * directly. Keeping that choice behind `run` is what lets the bodies be shared
 * without the transaction inheriting retry behaviour.
 */
type MutationSurface = {
  run(
    logger: Logger,
    operation: string,
    query: SQL,
    details?: Pick<QueryTimingDetails, 'collection' | 'modelType'>,
  ): Promise<unknown>;
  /** Prefix on operation-failure messages: `'transaction '` or `''`. */
  label: string;
  /** CAS-mismatch text. The two surfaces word this differently and callers may
   * match on the message, so it is carried rather than derived from `label`. */
  casMismatch: string;
};

async function performInsertMany<T extends TypedObjectBase>(
  surface: MutationSurface,
  logger: Logger,
  collection: string,
  values: T[],
  driverType: DrizzleDriverType,
): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
  try {
    if (values.length === 0) {
      return ok({ value: [] });
    }

    const result = await surface.run(
      logger,
      'insertMany',
      insertManySql(collection, values, driverType),
      {
        collection,
        modelType: values[0]?.type,
      },
    );

    // PromiseSettledResult shape is kept for backward compatibility.
    const settledResults: PromiseSettledResult<MutationResult>[] = extractRows(
      result,
    ).map((row) => ({
      status: 'fulfilled' as const,
      value: { cas: decodeCasFromRow(row) },
    }));

    return ok({ value: settledResults });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    const pgDetails = extractPgErrorDetails(error);
    logger.warn(`${surface.label}insertMany failed`, { error, pgDetails });
    return err(
      DALErrors.dbQuery(
        `${surface.label}insertMany operation failed`,
        pgDetails,
      ),
    );
  }
}

async function performUpsert<T extends TypedObjectBase>(
  surface: MutationSurface,
  logger: Logger,
  collection: string,
  value: T,
  driverType: DrizzleDriverType,
  cas: Cas | undefined,
): Promise<DbResult<MutationResult>> {
  try {
    const result = await surface.run(
      logger,
      'upsert',
      upsertSql(collection, value, driverType, cas),
      { collection, modelType: value.type },
    );

    const rows = extractRows(result);
    if (rows.length === 0) {
      // Only a CAS predicate can legitimately match zero rows here; without
      // one, an upsert's RETURNING is always non-empty, so say what we know.
      return err(
        DALErrors.dbQuery(
          cas ? surface.casMismatch : `${surface.label}upsert returned no row`,
        ),
      );
    }

    return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    const pgDetails = extractPgErrorDetails(error);
    logger.warn(`${surface.label}upsert failed`, { error, pgDetails });
    return err(
      DALErrors.dbQuery(`${surface.label}upsert operation failed`, pgDetails),
    );
  }
}

async function performRemove(
  surface: MutationSurface,
  logger: Logger,
  collection: string,
  id: string,
  cas: Cas | undefined,
): Promise<DbResult<RemoveResult>> {
  try {
    const result = await surface.run(
      logger,
      'remove',
      removeSql(collection, id, cas),
      { collection },
    );
    const rows = extractRows(result);

    if (cas) {
      // A CAS-guarded delete matching nothing is a lost race, not an absent
      // row, so it fails rather than reporting `removed: false`.
      if (rows.length === 0) {
        return err(DALErrors.dbQuery(surface.casMismatch));
      }
      return ok({ value: { cas: decodeCasFromRow(rows[0]), removed: true } });
    }

    return ok({
      value: { cas: decodeCasFromRow(rows[0]), removed: rows.length > 0 },
    });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    const pgDetails = extractPgErrorDetails(error);
    logger.warn(`${surface.label}remove failed`, { error, pgDetails });
    return err(
      DALErrors.dbQuery(`${surface.label}remove operation failed`, pgDetails),
    );
  }
}
async function performSoftRemove(
  surface: MutationSurface,
  logger: Logger,
  collection: string,
  type: string,
  id: string,
  cas: Cas | undefined,
  modified?: TypedObjectBase['modified'],
): Promise<DbResult<RemoveResult>> {
  try {
    const rows = extractRows(
      await surface.run(
        logger,
        'softRemove',
        softRemoveSql(collection, type, id, cas, modified),
        { collection },
      ),
    );
    if (rows.length === 0) {
      return cas
        ? err(DALErrors.dbQuery(surface.casMismatch))
        : ok({ value: { cas: { value: '0' }, removed: false } });
    }
    return ok({
      value: { cas: decodeCasFromRow(rows[0]), removed: true },
    });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    const pgDetails = extractPgErrorDetails(error);
    logger.warn(`${surface.label}softRemove failed`, { error, pgDetails });
    return err(
      DALErrors.dbQuery(
        `${surface.label}softRemove operation failed`,
        pgDetails,
      ),
    );
  }
}

async function performRestore(
  surface: MutationSurface,
  logger: Logger,
  collection: string,
  type: string,
  id: string,
  cas: Cas | undefined,
  modified?: TypedObjectBase['modified'],
): Promise<DbResult<MutationResult>> {
  try {
    const rows = extractRows(
      await surface.run(
        logger,
        'restore',
        restoreSql(collection, type, id, cas, modified),
        { collection },
      ),
    );
    if (rows.length === 0) {
      return err(DALErrors.dbQuery(surface.casMismatch));
    }
    return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
  } catch (error) {
    if (error instanceof ReadSafetyFailure) return err(error.error);
    const pgDetails = extractPgErrorDetails(error);
    logger.warn(`${surface.label}restore failed`, { error, pgDetails });
    return err(
      DALErrors.dbQuery(`${surface.label}restore operation failed`, pgDetails),
    );
  }
}
class TransactionRollbackError extends Error {
  constructor() {
    super('Transaction rolled back');
    this.name = 'TransactionRollbackError';
  }
}

/**
 * DrizzleTransaction implements the Transaction interface for PostgreSQL
 * using Drizzle's transaction callback internally, exposed as a non-callback API.
 *
 * Supports both `await using` and explicit commit/rollback patterns.
 */
class DrizzleTransaction implements Transaction {
  /** A transaction executes directly: retrying a statement inside an open
   * transaction would replay it against a failed snapshot. Arrow form so
   * `this.tx` is read at call time, not at field-initialisation time. */
  readonly #surface: MutationSurface = {
    run: (logger, operation, query, details) =>
      executeMeasured(this.tx, logger, query, {
        scope: 'transaction',
        operation,
        ...details,
      }),
    label: 'transaction ',
    casMismatch: 'transaction CAS mismatch',
  };

  private _isActive = true;
  private committed = false;
  private rolledBack = false;
  private commitSignal!: () => void;
  private rollbackSignal!: (error: Error) => void;
  private underlyingTransactionPromise: Promise<void> | undefined;
  /** Promise that the Drizzle transaction callback waits on */
  readonly completionPromise: Promise<void>;

  constructor(
    private tx: DrizzleDb,
    private tableSchemas: Map<string, CollectionSchema>,
    private driverType: DrizzleDriverType,
    readonly readViewIdentity: string,
    /** Describes a collection to the driver this transaction belongs to. */
    readonly describeCollection: (schema: CollectionSchema) => void,
  ) {
    // Create the completion promise that controls when the transaction ends
    this.completionPromise = new Promise<void>((resolve, reject) => {
      this.commitSignal = resolve;
      this.rollbackSignal = reject;
    });
  }

  /**
   * Attach the promise returned by Drizzle's `db.transaction(...)`.
   * This allows `commit()` / `rollback()` to await the actual transaction completion
   * (including serialization/commit-time errors) instead of returning immediately
   * after signaling the callback.
   */
  attachUnderlyingTransactionPromise(promise: Promise<void>): void {
    if (this.underlyingTransactionPromise) {
      throw new Error('Underlying transaction promise already attached');
    }
    this.underlyingTransactionPromise = promise;
  }

  private getUnderlyingTransactionPromise(): Promise<void> {
    if (!this.underlyingTransactionPromise) {
      throw new Error('Underlying transaction promise not attached');
    }
    return this.underlyingTransactionPromise;
  }

  get isActive(): boolean {
    return this._isActive;
  }

  // Helper methods for SQL operations (duplicated from driver for transaction context)

  private ensureActive(): void {
    if (!this._isActive) {
      throw DALErrors.dbQuery('transaction is no longer active');
    }
  }

  async get<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: T } | undefined>> {
    this.ensureActive();
    try {
      const result = await executeMeasured(
        this.tx,
        logger,
        getSql(this.tableSchemas, collection, id, options),
        { scope: 'transaction', operation: 'get', collection },
      );

      const rows = extractRows(result);
      if (rows.length === 0) {
        return ok({ value: undefined });
      }

      const row = rows[0];
      const value = decodeTypedObjectRow<T>(row);
      if (!value) return ok({ value: undefined });
      return ok({ value: { cas: decodeCasFromRow(row), value } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction get failed', { error, id, pgDetails });
      return err(
        DALErrors.dbQuery('transaction get operation failed', pgDetails),
      );
    }
  }

  async getMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    ids: string[],
    options?: ReadOptions,
  ): Promise<DbResult<{ value: T; cas: Cas }[]>> {
    this.ensureActive();
    try {
      if (ids.length === 0) {
        return ok({ value: [] });
      }

      const result = await executeMeasured(
        this.tx,
        logger,
        getManySql(collection, ids, options?.includeDeleted),
        { scope: 'transaction', operation: 'getMany', collection },
      );
      const rows = extractRows(result);
      const ret: { value: T; cas: Cas }[] = [];
      for (const row of rows) {
        const value = decodeTypedObjectRow<T>(row);
        if (!value) continue;
        ret.push({ cas: decodeCasFromRow(row), value });
      }

      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction getMany failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('transaction getMany operation failed', pgDetails),
      );
    }
  }

  async findPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options: PartitionReadOptions = {},
  ): Promise<DbResult<T[]>> {
    this.ensureActive();
    try {
      const result = await executeMeasured(
        this.tx,
        logger,
        partitionSql(this.tableSchemas, collection, partition, key, options),
        { scope: 'transaction', operation: 'findPartition', collection },
      );
      const ret: T[] = [];
      for (const row of extractRows(result)) {
        const decoded = decodeTypedObjectRow<T>(row);
        if (decoded) ret.push(decoded);
      }
      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('findPartition failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('findPartition operation failed', pgDetails),
      );
    }
  }

  async find<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): Promise<DbResult<T[]>> {
    this.ensureActive();
    try {
      let searchTerms: readonly string[] = [];
      if (options.search) {
        if (this.driverType === 'pglite') {
          return err(
            DALErrors.dbQuery(
              'full-text search is unsupported by the PGlite PostgreSQL backend',
            ),
          );
        }
        searchTerms = await analyzeTinTerms(
          this.tx,
          logger,
          options.search.text,
          'transaction',
        );
        if (searchTerms.length === 0) {
          return err(
            DALErrors.dbQuery(
              'invalid full-text search query',
              undefined,
              'invalid-query',
            ),
          );
        }
      }
      const result = await executeMeasured(
        this.tx,
        logger,
        findSql(this.tableSchemas, collection, type, options, searchTerms),
        {
          scope: 'transaction',
          operation: 'find',
          collection,
          modelType: type,
        },
      );
      const rows = extractRows(result);

      const ret: T[] = [];
      for (const row of rows) {
        const decoded = decodeTypedObjectRow<T>(row);
        if (decoded) ret.push(decoded);
      }

      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction find failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('transaction find operation failed', pgDetails),
      );
    }
  }

  async select<T extends TypedObjectBase, K extends keyof T & string>(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Promise<DbResult<Pick<T, K>[]>> {
    this.ensureActive();
    return selectProjection(
      this.tx,
      this.driverType,
      this.tableSchemas,
      logger,
      collection,
      type,
      fields,
      options,
      'transaction',
    );
  }

  async exists(
    logger: Logger,
    collection: string,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>> {
    this.ensureActive();
    try {
      const result = await executeMeasured(
        this.tx,
        logger,
        sql`
          SELECT EXISTS(
            SELECT 1 FROM ${sql.identifier(collection)}
            WHERE id = ${id} AND ${
              options?.includeDeleted ? sql`TRUE` : notDeletedCondition()
            }
          ) as exists
        `,
        { scope: 'transaction', operation: 'exists', collection },
      );
      const first = extractRows(result)[0];
      const exists = isRowObject(first) ? first['exists'] : undefined;
      if (typeof exists !== 'boolean')
        return err(
          DALErrors.dbQuery(
            'transaction exists returned an unexpected result shape',
          ),
        );
      return ok({ value: exists });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction exists failed', { error, id, pgDetails });
      return err(
        DALErrors.dbQuery('transaction exists operation failed', pgDetails),
      );
    }
  }

  async insert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
  ): Promise<DbResult<MutationResult>> {
    this.ensureActive();
    try {
      const result = await executeMeasured(
        this.tx,
        logger,
        insertSql(collection, value, this.driverType),
        {
          scope: 'transaction',
          operation: 'insert',
          collection,
          modelType: value.type,
        },
      );

      const rows = extractRows(result);
      return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction insert failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('transaction insert operation failed', pgDetails),
      );
    }
  }

  async insertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    this.ensureActive();
    return performInsertMany(
      this.#surface,
      logger,
      collection,
      values,
      this.driverType,
    );
  }

  async upsert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
    options?: UpsertOptions,
  ): Promise<DbResult<MutationResult>> {
    this.ensureActive();
    return performUpsert(
      this.#surface,
      logger,
      collection,
      value,
      this.driverType,
      options?.cas,
    );
  }

  async replace<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    cas: Cas | undefined,
    value: T,
    options?: ReplaceOptions,
  ): Promise<DbResult<{ cas: Cas }>> {
    this.ensureActive();
    try {
      const { id, type, version, created, modified, deleted, ...data } = value;

      // If CAS provided, use it for additional safety check
      // Otherwise, just update (transaction isolation handles concurrency)
      const result = await executeMeasured(
        this.tx,
        logger,
        sql`
        INSERT INTO ${sql.identifier(collection)}
          (id, type, version, created, modified, deleted, data)
        VALUES (
          ${id},
          ${type},
          ${version ?? 0},
          ${created}::timestamptz,
          ${modified}::timestamptz,
          ${deleted ? sql`${deleted}::timestamptz` : sql`NULL`},
          ${toJsonbSql(data, this.driverType)}
        )
        ON CONFLICT (id) DO UPDATE SET
          type = EXCLUDED.type,
          version = EXCLUDED.version,
          modified = EXCLUDED.modified,
          deleted = EXCLUDED.deleted,
          data = EXCLUDED.data
        WHERE ${options?.includeDeleted === true ? sql`true` : sql`${sql.identifier(collection)}.deleted IS NULL`}
        ${
          cas
            ? sql`AND ${sql.identifier(collection)}.xmin::text::bigint = ${cas.value}::bigint`
            : sql``
        }
        RETURNING xmin::text::bigint
      `,
        {
          scope: 'transaction',
          operation: 'replace',
          collection,
          modelType: type,
        },
      );

      const rows = extractRows(result);
      if (rows.length === 0) {
        return err(
          DALErrors.dbQuery('transaction CAS mismatch or record not found'),
        );
      }

      return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction replace failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery(
          describePgFailure('transaction replace operation failed', error),
          pgDetails,
        ),
      );
    }
  }

  async remove(
    logger: Logger,
    collection: string,
    id: string,
    cas?: Cas,
  ): Promise<DbResult<RemoveResult>> {
    this.ensureActive();
    return performRemove(this.#surface, logger, collection, id, cas);
  }
  async softRemove(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<RemoveResult>> {
    this.ensureActive();
    return performSoftRemove(
      this.#surface,
      logger,
      collection,
      type,
      id,
      cas,
      modified,
    );
  }

  async restore(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<MutationResult>> {
    this.ensureActive();
    return performRestore(
      this.#surface,
      logger,
      collection,
      type,
      id,
      cas,
      modified,
    );
  }

  async countFiltered<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: Filter<T, keyof T | 'created' | 'modified' | 'deleted'>,
  ): Promise<DbResult<number>> {
    this.ensureActive();
    try {
      const result = await executeMeasured(
        this.tx,
        logger,
        countSql(this.tableSchemas, collection, type, filter),
        {
          scope: 'transaction',
          operation: 'countFiltered',
          collection,
          modelType: type,
        },
      );
      return ok({ value: decodeCount(result) });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction countFiltered failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery(
          'transaction countFiltered operation failed',
          pgDetails,
        ),
      );
    }
  }

  async bulkUpdate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: Filter<T, keyof T | 'created' | 'modified' | 'deleted'>,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): Promise<DbResult<{ affected: number }>> {
    this.ensureActive();
    try {
      if (!filter || Object.keys(filter).length === 0) {
        return ok({ value: { affected: 0 } });
      }
      const conditions = buildWhereConditions(
        this.tableSchemas,
        collection,
        type,
        filter,
      );

      const updateClauses = bulkUpdateClauses(updates);

      if (updateClauses.length === 0) {
        return ok({ value: { affected: 0 } });
      }

      const result = await executeMeasured(
        this.tx,
        logger,
        sql`
        UPDATE ${sql.identifier(collection)}
        SET ${sql.join(updateClauses, sql`, `)}
        WHERE ${
          selection === undefined
            ? sql.join(conditions, sql` AND `)
            : // The conditions again on the row itself: one changed while
              // this statement waited on it is rechecked, where the subquery
              // still holds its first answer.
              sql`id IN (${selectedIdsSql(this.tableSchemas, collection, type, conditions, selection)}) AND ${sql.join(conditions, sql` AND `)}`
        }
        RETURNING id
      `,
        {
          scope: 'transaction',
          operation: 'bulkUpdate',
          collection,
          modelType: type,
        },
      );

      const rows = extractRows(result);
      return ok({ value: { affected: rows.length } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction bulkUpdate failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('transaction bulkUpdate operation failed', pgDetails),
      );
    }
  }

  async aggregate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<T>,
  ): Promise<DbResult<AggregateResult>> {
    this.ensureActive();
    try {
      let searchTerms: readonly string[] = [];
      if (request.query.search) {
        if (this.driverType === 'pglite') {
          return err(
            DALErrors.dbQuery(
              'full-text search is unsupported by the PGlite PostgreSQL backend',
            ),
          );
        }
        searchTerms = await analyzeTinTerms(
          this.tx,
          logger,
          request.query.search.text,
          'transaction',
        );
        if (searchTerms.length === 0) {
          return err(
            DALErrors.dbQuery(
              'invalid full-text search query',
              undefined,
              'invalid-query',
            ),
          );
        }
      }
      const result = await executeMeasured(
        this.tx,
        logger,
        aggregateSql(this.tableSchemas, collection, type, request, searchTerms),
        {
          scope: 'transaction',
          operation: `aggregate.${request.aggregate.operation}`,
          collection,
          modelType: type,
        },
      );
      return ok({
        value: decodeAggregateResult(request.aggregate, extractRows(result)),
      });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('transaction aggregate failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('transaction aggregate operation failed', pgDetails),
      );
    }
  }
  async commit(): Promise<DbResult<void, DbTransactionError>> {
    if (!this._isActive) {
      return err(DALErrors.txNotActive());
    }
    if (this.committed || this.rolledBack) {
      return err(DALErrors.txAlreadyCompleted());
    }
    const budgetFailure = currentReadBudget()?.exceeded;
    if (budgetFailure !== undefined) {
      const rolledBack = await this.rollback();
      return rolledBack.isErr()
        ? rolledBack
        : err(DALErrors.txCommitFailed(budgetFailure.message));
    }

    // Signal the Drizzle transaction callback to complete successfully
    this.commitSignal();

    this.committed = true;
    this._isActive = false;

    // Await the underlying Drizzle transaction completion so commit-time failures
    // (e.g. serialization errors, deferred constraint violations) are surfaced to callers.
    try {
      await this.getUnderlyingTransactionPromise();
      return ok({ value: undefined });
    } catch (error) {
      return err(
        DALErrors.txCommitFailed(
          describePgFailure('commit', error),
          extractPgErrorDetails(error),
          error,
        ),
      );
    }
  }

  async rollback(): Promise<DbResult<void, DbTransactionError>> {
    if (!this._isActive) {
      return err(DALErrors.txNotActive());
    }
    if (this.committed || this.rolledBack) {
      return err(DALErrors.txAlreadyCompleted());
    }

    // Signal the Drizzle transaction callback to throw and rollback
    this.rollbackSignal(new TransactionRollbackError());

    this.rolledBack = true;
    this._isActive = false;

    // Await completion; swallow our marker error but surface unexpected failures.
    try {
      await this.getUnderlyingTransactionPromise();
    } catch (error) {
      if (error instanceof TransactionRollbackError)
        return ok({ value: undefined });
      if (error instanceof Error && error.name === 'TransactionRollbackError')
        return ok({ value: undefined });
      const message =
        error instanceof Error ? error.message : 'Unknown rollback error';
      return err(DALErrors.txRollbackFailed(message));
    }
    return ok({ value: undefined });
  }

  /** Only an explicit `commit()` saves work; leaving the scope otherwise rolls back. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this._isActive) return;
    const result = await this.rollback();
    if (result.isErr()) throw result.error;
  }
}

/**
 * DrizzleDriver implements the Driver interface using Drizzle ORM for Postgres
 */
/** A double-quoted SQL identifier. */
function quoteIdent(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

export class DrizzleDriver implements Driver {
  /**
   * Continuation cursors cross processes, so a connected database's view is its
   * connection target (role, host, port, database; never the password): stable
   * across processes and reconnects, distinct per database and branch role.
   * Behind Hyperdrive it is the configuration's identity, which every isolate
   * shares. An existing in-process database instance has no identity beyond
   * this driver.
   */
  readonly readViewIdentity: string;
  /** The driver retries transient failures behind a circuit breaker. */
  readonly #surface: MutationSurface = {
    run: (logger, operation, query, details) =>
      this.executeWithRetry(logger, operation, query, details),
    label: '',
    casMismatch: 'CAS mismatch - document was modified by another process',
  };

  private client!: ClientWithEnd;
  private db!: DrizzleDb;
  private tables: Map<string, AnyPgTable>;
  private tableSchemas: Map<string, CollectionSchema>;
  private driverType: DrizzleDriverType;
  private connectionConfig?: DrizzleConfiguration;
  private reconnectPromise?: Promise<void>;
  private readonly externallyManagedSchema: boolean;
  private circuitBreakerErrors: number[] = [];
  private circuitBreakerOpenUntil = 0;
  readonly #acquireTimeoutMs: number;

  constructor(config: DrizzleConfiguration | DrizzleFromDbConfiguration) {
    this.externallyManagedSchema = config.schemaManagement === 'external';
    this.#acquireTimeoutMs =
      config.acquireTimeoutMs ?? DEFAULT_ACQUIRE_TIMEOUT_MS;
    this.reconnectPromise = undefined;
    this.tables = new Map();
    this.tableSchemas = new Map();
    if ('db' in config) {
      // Existing-instance path (PGlite, Bun SQL, migrations, tests): there is
      // no connection for us to open. This MUST stay a constructor call —
      // building the instance with Object.create skips every field
      // initializer below, which left circuitBreakerErrors undefined and made
      // the first transient error throw a TypeError instead of retrying.
      this.db = config.db;
      this.client = config.client ?? { end: async () => {} };
      this.driverType = config.driverType ?? 'pglite';
      this.connectionConfig = undefined;
      this.readViewIdentity = crypto.randomUUID();
      return;
    }
    this.connectionConfig = config;
    const target = new URL(config.connectionString);
    // A Hyperdrive connection string names a per-isolate host; its user and
    // database are the configuration's own stable identifiers.
    this.readViewIdentity =
      config.pooler === 'hyperdrive'
        ? `hyperdrive:${decodeURIComponent(target.username)}${target.pathname}`
        : `postgres:${decodeURIComponent(target.username)}@${target.hostname}:${target.port || '5432'}${target.pathname}`;
    this.driverType = 'postgres-js';
    this.initializePostgresClient(config);
  }

  private initializePostgresClient(config: DrizzleConfiguration): void {
    // Determine SSL configuration
    // PlanetScale and most cloud providers require SSL
    let sslConfig: boolean | 'require' | 'prefer' | undefined;
    if (config.ssl !== undefined) {
      sslConfig = config.ssl;
    } else if (
      config.connectionString.includes('pscale.') ||
      config.connectionString.includes('planetscale.')
    ) {
      // Auto-enable SSL for PlanetScale connections
      sslConfig = 'require';
    }

    const maxConnections = config.maxConnections || 10;
    const pgClient = postgres(config.connectionString, {
      max:
        config.pooler === 'hyperdrive'
          ? Math.min(maxConnections, HYPERDRIVE_MAX_CLIENT_CONNECTIONS)
          : maxConnections,
      idle_timeout: config.idleTimeout || 20,
      connect_timeout: config.connectTimeout || 10,
      ...(config.pooler === 'hyperdrive' ? { fetch_types: false } : {}),
      ...(sslConfig === undefined ? {} : { ssl: sslConfig }),
    });
    this.client = pgClient;
    this.db = drizzle(withPreparedStatements(pgClient));
  }

  /**
   * Create a DrizzleDriver from an existing Drizzle database instance
   * Useful for PGlite, Bun SQL, and testing scenarios where you already have a db instance
   */
  static fromDb(config: DrizzleFromDbConfiguration): DrizzleDriver {
    return new DrizzleDriver(config);
  }

  private async reconnectPostgresClient(
    logger: Logger,
    operation: string,
  ): Promise<void> {
    if (this.driverType !== 'postgres-js' || !this.connectionConfig) {
      return;
    }

    if (!this.reconnectPromise) {
      this.reconnectPromise = (async () => {
        try {
          await this.client.end({ timeout: 1 });
        } catch {
          // Best-effort cleanup only.
        }
        this.initializePostgresClient(this.connectionConfig!);
        // Warm the connection pool so subsequent queries don't pay connect cost
        try {
          await executeMeasured(this.db, logger, sql`SELECT 1`, {
            scope: 'driver',
            operation: 'reconnectWarmup',
          });
        } catch {
          currentReadBudget()?.assertAvailable();
          // Connection failure is best-effort; budget exhaustion is not.
        }
        logger.warn(
          'Recreated postgres client after transient connection error',
          {
            operation,
          },
        );
      })().finally(() => {
        this.reconnectPromise = undefined;
      });
    }

    await this.reconnectPromise;
  }

  /**
   * Execute raw SQL against the underlying database.
   * Primarily intended for tooling (e.g. migration reset) and tests.
   */
  async executeRaw(logger: Logger, statement: string): Promise<void> {
    logger = logger.child({
      component: 'dal-connection: DrizzleDriver',
      method: 'executeRaw',
    });
    logger.debug('Executing raw SQL', { sql: statement });
    await this.db.execute(sql.raw(statement));
  }

  /**
   * Snapshot pg_stat_activity to diagnose slow queries or lock contention.
   * Best-effort — failures are silently ignored.
   */
  private async snapshotPgStatActivity(
    logger: Logger,
    operation: string,
    elapsedMs: number,
  ): Promise<void> {
    try {
      const result = await this.db.execute(sql`
        SELECT pid, state, wait_event_type, wait_event,
               query_start, left(query, 120) as query_prefix
        FROM pg_stat_activity
        WHERE state != 'idle' AND pid != pg_backend_pid()
        ORDER BY query_start
        LIMIT 10
      `);
      const rows = extractRows(result);
      logger.warn('slow query pg_stat_activity snapshot', {
        operation,
        elapsedMs,
        activeBackends: rows.length,
        rows,
      });
    } catch {
      // Best-effort diagnostic — don't let this fail the real operation
    }
  }

  private inFlightOps = 0;
  private opsSubmitted = 0;
  private opsCompleted = 0;
  private lastPgStatSnapshotMs = 0;
  private lastOpStatsLogMs = 0;

  private async executeWithRetry(
    logger: Logger,
    operation: string,
    query: SQL,
    details: Pick<QueryTimingDetails, 'collection' | 'modelType'> = {},
  ): Promise<unknown> {
    const budget =
      currentReadBudget() ?? new ReadBudget(STANDALONE_READ_BUDGET);
    budget.assertAvailable();
    // Circuit breaker: fail fast if too many recent connection errors
    const now = Date.now();
    if (now < this.circuitBreakerOpenUntil) {
      throw new Error(
        `Circuit breaker open: too many connection errors in the last ${CIRCUIT_BREAKER_WINDOW_MS / 1000}s. Cooling down.`,
      );
    }

    let lastError: unknown;
    this.opsSubmitted += 1;
    this.inFlightOps += 1;
    if (now - this.lastOpStatsLogMs > 60_000) {
      this.lastOpStatsLogMs = now;
      logger.info('db op stats', {
        inFlightOps: this.inFlightOps,
        opsSubmitted: this.opsSubmitted,
        opsCompleted: this.opsCompleted,
      });
    }
    try {
      for (
        let attempt = 1;
        attempt <= MAX_TRANSIENT_QUERY_ATTEMPTS;
        attempt += 1
      ) {
        try {
          const startMs = Date.now();
          budget.assertAvailable();
          const result = await this.db.execute(query);
          budget.chargeReturned(operation, extractRows(result));
          const elapsedMs = Date.now() - startMs;
          logger.debug('db query timing', {
            scope: 'driver',
            ...details,
            operation,
            elapsedMs,
            rowCount: extractRows(result).length,
            outcome: 'success',
          });
          if (elapsedMs > 5000) {
            logger.warn('slow query detected', {
              operation,
              elapsedMs,
              inFlightOps: this.inFlightOps,
            });
            const snapshotNow = Date.now();
            // Rate-limit the diagnostic query: under sustained congestion one
            // snapshot per 30s window, not one per slow op.
            if (snapshotNow - this.lastPgStatSnapshotMs > 30_000) {
              this.lastPgStatSnapshotMs = snapshotNow;
              void this.snapshotPgStatActivity(logger, operation, elapsedMs);
            }
          }
          return result;
        } catch (error) {
          lastError = error;
          if (
            !isRetryablePgConnectionError(error) ||
            attempt >= MAX_TRANSIENT_QUERY_ATTEMPTS
          ) {
            throw error;
          }

          // Track connection error for circuit breaker
          const errorNow = Date.now();
          this.circuitBreakerErrors.push(errorNow);
          // Prune old errors outside the window
          this.circuitBreakerErrors = this.circuitBreakerErrors.filter(
            (t) => errorNow - t < CIRCUIT_BREAKER_WINDOW_MS,
          );
          if (this.circuitBreakerErrors.length >= CIRCUIT_BREAKER_THRESHOLD) {
            this.circuitBreakerOpenUntil =
              errorNow + CIRCUIT_BREAKER_COOL_DOWN_MS;
            logger.error(
              'Circuit breaker tripped: too many connection errors',
              {
                operation,
                recentErrors: this.circuitBreakerErrors.length,
                coolDownMs: CIRCUIT_BREAKER_COOL_DOWN_MS,
              },
            );
            throw error;
          }

          const pgDetails = extractPgErrorDetails(error);
          logger.warn('Retrying transient database query error', {
            operation,
            attempt,
            maxAttempts: MAX_TRANSIENT_QUERY_ATTEMPTS,
            pgDetails,
          });
          await this.reconnectPostgresClient(logger, operation);
          await sleepWithJitter(100 * attempt);
        }
      }

      throw lastError;
    } finally {
      this.inFlightOps -= 1;
      this.opsCompleted += 1;
    }
  }

  /**
   * Extract rows from query result
   * Handles both postgres driver format (returns array) and PGlite format (returns {rows: []})
   */

  /**
   * A field declared as both a TEXT value index and a NUMERIC index would
   * generate the same `val_<field>` column twice, and the three emitters
   * disagree about who wins: `generateCreateTableSQL` runs its numeric phase
   * first and creates the column NUMERIC, while `getExpectedColumns` and
   * `buildTableSchema` run their value-index loops first and describe it as
   * TEXT. `validateSchema` cannot catch the divergence — it only tests whether
   * a generated column is present, never what expression generated it — so the
   * result is a column whose real type disagrees with the schema every drift
   * check compares against, and queries routed at it silently return nothing.
   *
   * `CollectionBuilder.build()` rejects this, but a hand-written
   * `CollectionSchema` literal never passes through the builder, and that is
   * exactly what `DalWorkflowStorage.initialize()` hands the driver. So the
   * check has to live here, on the path the driver actually reads. Collection-
   * wide, because the collision is on the shared column name: model A
   * declaring `seq` as text and model B declaring it as numeric collide just
   * as surely as one model declaring both.
   */
  private assertNoIndexKindCollision(schema: CollectionSchema): void {
    // Keyed on the EMITTED column name, not the declared field name. Every
    // emitter builds `val_${field.toLowerCase()}`, so `Seq` declared text and
    // `seq` declared numeric are distinct declarations that collide on one
    // column — a guard comparing raw names would wave that through and leave
    // exactly the divergence it exists to prevent.
    const valueColumns = new Map<string, string>();
    const numericColumns = new Map<string, string>();
    for (const dal of schema.dals ?? []) {
      for (const field of dal.valueIndexes ?? []) {
        valueColumns.set(`val_${field.toLowerCase()}`, field);
      }
      for (const field of dal.numericIndexes ?? []) {
        const columnName = `val_${field.toLowerCase()}`;
        // Two numeric declarations differing only by case collapse into one
        // column, and the emitter's `generatedColumnNames.has(...) continue`
        // then drops the second declaration's CASE branch outright — the
        // column exists, but rows of that second type generate NULL. Silent,
        // and distinct from the cross-kind case below.
        const existing = numericColumns.get(columnName);
        if (existing !== undefined && existing !== field) {
          throw new Error(
            `Collection "${schema.name}": numericIndex fields "${existing}" and "${field}" would both generate the "${columnName}" column; one declaration's CASE branch would be silently dropped — rename one of them.`,
          );
        }
        numericColumns.set(columnName, field);
      }
    }
    for (const [columnName, numericField] of numericColumns) {
      const valueField = valueColumns.get(columnName);
      if (valueField !== undefined) {
        const spelling =
          valueField === numericField
            ? `field "${numericField}"`
            : `fields "${valueField}" (text) and "${numericField}" (numeric)`;
        throw new Error(
          `Collection "${schema.name}": ${spelling} would both generate the "${columnName}" column, declared as both a text valueIndex and a numericIndex — rename one of the declarations.`,
        );
      }
    }
  }

  /**
   * Build a dynamic pgTable schema for type safety
   * NOTE: Generated columns are created via raw SQL in ensureCollection, not in the pgTable definition
   * This is because Drizzle doesn't support generated columns in the schema builder API yet
   */
  /** Registers a collection's declared shape for query compilation; no I/O. */
  describeCollection(schema: CollectionSchema): void {
    if (this.tableSchemas.get(schema.name) !== schema)
      this.buildTableSchema(schema);
  }

  private buildTableSchema(schema: CollectionSchema) {
    // Chokepoint: `ensureCollection` calls this unconditionally before it
    // branches to create-or-validate, so both branches are covered by one
    // check, and any future direct caller inherits it.
    this.assertNoIndexKindCollision(schema);

    const tableName = schema.name;

    // Base columns that every table has
    const columns: Record<string, PgColumnBuilderBase> = {
      id: text('id').primaryKey(),
      type: text('type').notNull(),
      version: integer('version'),
      created: timestamp('created', {
        withTimezone: true,
        mode: 'string',
      }).notNull(),
      modified: timestamp('modified', {
        withTimezone: true,
        mode: 'string',
      }).notNull(),
      deleted: timestamp('deleted', { withTimezone: true, mode: 'string' }),
      data: jsonb('data').notNull(),
    };

    // Add column definitions for generated columns (for type reference only)
    // Actual columns are created via SQL in ensureCollection
    if (generatedColumnDals(schema)) {
      const generatedColumnNames = new Set<string>();

      // Add partition column definitions
      for (const dal of generatedColumnDals(schema)) {
        const partitions = dal.partitions ?? [];
        for (const partition of partitions) {
          const columnName = `part_${partition.name}`;
          if (!generatedColumnNames.has(columnName)) {
            columns[columnName] = text(columnName);
            generatedColumnNames.add(columnName);
          }
        }
      }

      // Add value index column definitions
      // NOTE: value columns are TEXT because an unguarded cast (`::integer`,
      // `::timestamp`) is not safe across every model sharing a field name —
      // it throws the moment a different document type's text lands in the
      // column. `numericIndexes` below is the guarded exception: its CASE
      // expression only casts for the type(s) that declared it.
      for (const dal of generatedColumnDals(schema)) {
        if (dal.valueIndexes) {
          for (const field of dal.valueIndexes) {
            const columnName = `val_${field.toLowerCase()}`;
            if (!generatedColumnNames.has(columnName)) {
              columns[columnName] = text(columnName);
              generatedColumnNames.add(columnName);
            }
          }
        }

        // Add numeric index column definitions (type reference only)
        if (dal.numericIndexes) {
          for (const field of dal.numericIndexes) {
            const columnName = `val_${field.toLowerCase()}`;
            if (!generatedColumnNames.has(columnName)) {
              columns[columnName] = numeric(columnName);
              generatedColumnNames.add(columnName);
            }
          }
        }

        // Add array index column definitions
        if (dal.arrayIndexes) {
          for (const field of dal.arrayIndexes) {
            const columnName = `arr_${field.toLowerCase()}`;
            if (!generatedColumnNames.has(columnName)) {
              columns[columnName] = jsonb(columnName);
              generatedColumnNames.add(columnName);
            }
          }
        }
      }
    }

    const table = pgTable(tableName, columns);

    this.tables.set(tableName, table);
    this.tableSchemas.set(tableName, schema);

    return table;
  }

  /**
   * Get expected column definitions from schema
   * Returns a map of column name -> column info (type, nullable, generated expression)
   */
  private getExpectedColumns(
    schema: CollectionSchema,
  ): Map<string, { type: string; nullable: boolean; generated?: string }> {
    const columns = new Map<
      string,
      { type: string; nullable: boolean; generated?: string }
    >();

    // Base columns
    columns.set('id', { type: 'text', nullable: false });
    columns.set('type', { type: 'text', nullable: false });
    columns.set('version', { type: 'integer', nullable: true });
    columns.set('created', {
      type: 'timestamp with time zone',
      nullable: false,
    });
    columns.set('modified', {
      type: 'timestamp with time zone',
      nullable: false,
    });
    columns.set('deleted', {
      type: 'timestamp with time zone',
      nullable: true,
    });
    columns.set('data', { type: 'jsonb', nullable: false });

    if (!generatedColumnDals(schema)) return columns;

    const baseColumns = [
      'id',
      'type',
      'version',
      'created',
      'modified',
      'deleted',
    ];
    const generatedColumnNames = new Set<string>();

    // Add partition generated columns
    const partitions = new Map<
      string,
      Array<{ type: string; valueField: string }>
    >();
    for (const dal of generatedColumnDals(schema)) {
      for (const partition of dal.partitions ?? []) {
        const existing = partitions.get(partition.name) ?? [];
        existing.push({ type: dal.type, valueField: partition.valueField });
        partitions.set(partition.name, existing);
      }
    }

    for (const [partitionName, mappings] of partitions) {
      const columnName = `part_${partitionName}`;
      if (generatedColumnNames.has(columnName)) continue;

      const caseWhenClauses = mappings.map((m) => {
        const isBaseColumn = baseColumns.includes(m.valueField);
        const expression = isBaseColumn
          ? m.valueField
          : postgresScalarPath(m.valueField, true);
        return `WHEN type = '${m.type}' THEN ${expression}`;
      });

      const caseExpression = `CASE ${caseWhenClauses.join(' ')} END`;
      columns.set(columnName, {
        type: 'text',
        nullable: true,
        generated: `(${caseExpression})`,
      });
      generatedColumnNames.add(columnName);
    }

    // Add value index generated columns
    for (const dal of generatedColumnDals(schema)) {
      if (dal.valueIndexes) {
        for (const field of dal.valueIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          if (!generatedColumnNames.has(columnName)) {
            columns.set(columnName, {
              type: 'text',
              nullable: true,
              generated: `(data->>'${field}')`,
            });
            generatedColumnNames.add(columnName);
          }
        }
      }

      // Add numeric index generated columns — accumulate CASE branches
      // across every dal that declares this field, mirroring the partition
      // columns above (only presence of `generated` is compared here, not
      // its exact text, so a representative expression is sufficient).
      if (dal.numericIndexes) {
        for (const field of dal.numericIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          if (!generatedColumnNames.has(columnName)) {
            columns.set(columnName, {
              type: 'numeric',
              nullable: true,
              generated: `(CASE WHEN type = '${dal.type}' THEN (data->>'${field}')::numeric END)`,
            });
            generatedColumnNames.add(columnName);
          }
        }
      }

      // Add array index generated columns
      if (dal.arrayIndexes) {
        for (const field of dal.arrayIndexes) {
          const columnName = `arr_${field.toLowerCase()}`;
          if (!generatedColumnNames.has(columnName)) {
            columns.set(columnName, {
              type: 'jsonb',
              nullable: true,
              generated: `(data->'${field}')`,
            });
            generatedColumnNames.add(columnName);
          }
        }
      }
    }

    return columns;
  }

  /**
   * Get expected indexes from schema
   * Returns a set of index names
   */
  private getExpectedIndexes(schema: CollectionSchema): Set<string> {
    const indexes = new Set<string>();
    const tableName = schema.name;

    // Base type index
    indexes.add(`${tableName}_type_version_created_idx`);
    for (const partition of schema.partitionIndexes ?? [])
      indexes.add(postgresIndexName(partition.name));
    for (const declaration of schema.indexes ?? []) {
      indexes.add(
        postgresIndexName(
          declaration.name ||
            `${tableName}_${declaration.fields.join('_')}_idx`,
        ),
      );
    }

    if (!schema.dals) return indexes;

    // Partition indexes
    const partitionNames = new Set<string>();
    for (const dal of schema.dals) {
      if (dal.indexes !== undefined) continue;
      for (const partition of dal.partitions ?? []) {
        partitionNames.add(partition.name);
      }
    }
    for (const partitionName of partitionNames) {
      const columnName = `part_${partitionName}`;
      indexes.add(`${tableName}_${columnName}_idx`);
    }

    // Value indexes
    for (const dal of schema.dals) {
      if (dal.valueIndexes) {
        for (const field of dal.valueIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          indexes.add(`${tableName}_${columnName}_idx`);
        }
      }

      // Numeric indexes (same btree naming as value indexes)
      if (dal.numericIndexes) {
        for (const field of dal.numericIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          indexes.add(`${tableName}_${columnName}_idx`);
        }
      }

      // Array indexes (GIN): per type and partial for declared models.
      if (dal.arrayIndexes) {
        for (const field of dal.arrayIndexes) {
          indexes.add(
            dal.indexes !== undefined
              ? declaredArrayIndexName(tableName, dal.type, field)
              : `${tableName}_arr_${field.toLowerCase()}_gin_idx`,
          );
        }
      }
    }

    for (const dal of schema.dals) {
      for (const [name, declaration] of Object.entries(dal.indexes ?? {})) {
        const base = `${tableName}_${String(dal.type)}_${name}_idx`;
        if (declaration.kind === 'fullText') {
          if (this.driverType === 'pglite') continue;
          for (const index of declaration.fields.keys())
            indexes.add(postgresIndexName(`${base}_${index}`));
        } else if (declaration.kind === 'substring') {
          indexes.add(postgresIndexName(base));
        }
      }
    }

    return indexes;
  }

  /**
   * Validate that the database schema matches our expected schema
   * Returns validation result with any mismatches found
   */
  async validateSchema(
    logger: Logger,
    schema: CollectionSchema,
  ): Promise<{ valid: boolean; mismatches: string[] }> {
    const tableName = schema.name;
    const mismatches: string[] = [];

    // Read one catalog snapshot rather than paying three remote round trips.
    const catalogResult = await this.db.execute(sql`
      SELECT 'table' AS kind, NULL::text AS column_name, NULL::text AS data_type,
        NULL::text AS is_nullable, NULL::text AS generation_expression,
        NULL::text AS indexname
      FROM information_schema.tables
      WHERE table_name = ${tableName}
      UNION ALL
      SELECT 'column', column_name, data_type, is_nullable, generation_expression, NULL::text
      FROM information_schema.columns
      WHERE table_name = ${tableName}
      UNION ALL
      SELECT 'index', NULL::text, NULL::text, NULL::text, NULL::text, indexname
      FROM pg_indexes
      WHERE tablename = ${tableName}
    `);
    const catalogRows = extractRows(catalogResult);
    const tableExists = catalogRows.some(
      (row) => isRowObject(row) && row['kind'] === 'table',
    );
    if (!tableExists) {
      return {
        valid: false,
        mismatches: [`Table "${tableName}" does not exist`],
      };
    }

    const actualColumns = new Map<
      string,
      { type: string; nullable: boolean; generated?: string }
    >();
    for (const row of catalogRows) {
      if (!isRowObject(row) || row['kind'] !== 'column') continue;
      const columnName = readNullableString(row['column_name']);
      const dataType = readNullableString(row['data_type']);
      const isNullable = readNullableString(row['is_nullable']);
      const generationExpression = readNullableString(
        row['generation_expression'],
      );
      if (!columnName || !dataType || !isNullable) continue;
      actualColumns.set(columnName, {
        type: dataType,
        nullable: isNullable === 'YES',
        generated: generationExpression || undefined,
      });
    }

    // Compare columns
    const expectedColumns = this.getExpectedColumns(schema);
    for (const [name, expected] of expectedColumns) {
      const actual = actualColumns.get(name);
      if (!actual) {
        mismatches.push(`Missing column: ${name}`);
        continue;
      }

      // Normalize type comparison (postgres returns slightly different type names)
      const normalizeType = (t: string) =>
        t.toLowerCase().replace('timestamp with time zone', 'timestamptz');
      if (
        normalizeType(actual.type) !== normalizeType(expected.type) &&
        !(
          expected.type === 'timestamp with time zone' &&
          actual.type === 'timestamp with time zone'
        )
      ) {
        mismatches.push(
          `Column "${name}" type mismatch: expected ${expected.type}, got ${actual.type}`,
        );
      }

      // Check generated expression (if expected)
      if (expected.generated && !actual.generated) {
        mismatches.push(`Column "${name}" should be generated but is not`);
      }
    }

    // Check for unexpected columns (not strictly an error, just log)
    for (const [name] of actualColumns) {
      if (!expectedColumns.has(name)) {
        logger.debug(`Extra column in database: ${name}`);
      }
    }

    const actualIndexes = new Set<string>();
    for (const row of catalogRows) {
      if (!isRowObject(row) || row['kind'] !== 'index') continue;
      const indexName = readNullableString(row['indexname']);
      if (indexName) actualIndexes.add(indexName);
    }

    // Compare indexes
    const expectedIndexes = this.getExpectedIndexes(schema);
    for (const indexName of expectedIndexes) {
      if (!actualIndexes.has(indexName)) {
        mismatches.push(`Missing index: ${indexName}`);
      }
    }

    return { valid: mismatches.length === 0, mismatches };
  }

  /**
   * Generate CREATE TABLE SQL from schema definition
   * Used when createIfNotExists option is true
   */
  private generateCreateTableSQL(schema: CollectionSchema): string {
    const tableName = schema.name;
    const columnDefs: string[] = [
      'id TEXT PRIMARY KEY',
      'type TEXT NOT NULL',
      'version INTEGER',
      'created TIMESTAMP WITH TIME ZONE NOT NULL',
      'modified TIMESTAMP WITH TIME ZONE NOT NULL',
      'deleted TIMESTAMP WITH TIME ZONE',
      'data JSONB NOT NULL',
      ...this.generateGeneratedColumnDefs(schema),
    ];
    return `CREATE TABLE IF NOT EXISTS "${tableName}" (\n  ${columnDefs.join(',\n  ')}\n);`;
  }

  /**
   * Generated-column DDL fragments (`<name> <type> GENERATED ALWAYS AS (…) STORED`)
   * derived from the schema's dals. Shared by CREATE TABLE and by the
   * ADD COLUMN reconciliation for tables that predate a newly declared index.
   */
  private generateGeneratedColumnDefs(schema: CollectionSchema): string[] {
    const columnDefs: string[] = [];
    if (!generatedColumnDals(schema)) {
      return columnDefs;
    }

    // Track generated columns to avoid duplicates
    const generatedColumnNames = new Set<string>();

    // Add partition generated columns
    const baseColumns = [
      'id',
      'type',
      'version',
      'created',
      'modified',
      'deleted',
    ];
    const partitions = new Map<
      string,
      Array<{ type: string; valueField: string }>
    >();
    for (const dal of generatedColumnDals(schema)) {
      for (const partition of dal.partitions ?? []) {
        const existing = partitions.get(partition.name) ?? [];
        existing.push({ type: dal.type, valueField: partition.valueField });
        partitions.set(partition.name, existing);
      }
    }

    for (const [partitionName, mappings] of partitions) {
      const columnName = `part_${partitionName}`;
      if (generatedColumnNames.has(columnName)) continue;

      const caseWhenClauses = mappings.map((m) => {
        const isBaseColumn = baseColumns.includes(m.valueField);
        const expression = isBaseColumn
          ? m.valueField
          : postgresScalarPath(m.valueField, true);
        return `WHEN type = '${m.type}' THEN ${expression}`;
      });
      const caseExpression = `CASE ${caseWhenClauses.join(' ')} END`;

      columnDefs.push(
        `"${columnName.replaceAll('"', '""')}" TEXT GENERATED ALWAYS AS (${caseExpression}) STORED`,
      );
      generatedColumnNames.add(columnName);
    }

    // Add numeric index generated columns — accumulate CASE branches across
    // every dal declaring the field (same shape as the partition columns
    // above), so two model types sharing a field name land in one combined,
    // type-guarded expression rather than two competing declarations.
    const numericFields = new Map<string, Array<{ type: string }>>();
    for (const dal of generatedColumnDals(schema)) {
      for (const field of dal.numericIndexes ?? []) {
        const existing = numericFields.get(field) ?? [];
        existing.push({ type: dal.type });
        numericFields.set(field, existing);
      }
    }
    for (const [field, mappings] of numericFields) {
      const columnName = `val_${field.toLowerCase()}`;
      if (generatedColumnNames.has(columnName)) continue;

      const caseWhenClauses = mappings.map(
        (m) => `WHEN type = '${m.type}' THEN (data->>'${field}')::numeric`,
      );
      const caseExpression = `CASE ${caseWhenClauses.join(' ')} END`;

      columnDefs.push(
        `${columnName} NUMERIC GENERATED ALWAYS AS (${caseExpression}) STORED`,
      );
      generatedColumnNames.add(columnName);
    }

    // Add value index generated columns
    for (const dal of generatedColumnDals(schema)) {
      if (dal.valueIndexes) {
        for (const field of dal.valueIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          if (!generatedColumnNames.has(columnName)) {
            columnDefs.push(
              `${columnName} TEXT GENERATED ALWAYS AS (data->>'${field}') STORED`,
            );
            generatedColumnNames.add(columnName);
          }
        }
      }

      // Add array index generated columns
      if (dal.arrayIndexes) {
        for (const field of dal.arrayIndexes) {
          const columnName = `arr_${field.toLowerCase()}`;
          if (!generatedColumnNames.has(columnName)) {
            columnDefs.push(
              `${columnName} JSONB GENERATED ALWAYS AS (data->'${field}') STORED`,
            );
            generatedColumnNames.add(columnName);
          }
        }
      }
    }

    return columnDefs;
  }

  /**
   * Generate CREATE INDEX SQL statements from schema definition
   * Used when createIfNotExists option is true
   */
  private generateIndexSQL(schema: CollectionSchema): string[] {
    const sqls: string[] = [];
    const tableName = schema.name;

    // Base type index
    sqls.push(
      // The one framework default; earlier defaults are dropped (catalog-only).
      `CREATE INDEX IF NOT EXISTS "${tableName}_type_version_created_idx" ON "${tableName}" (type, version, created);`,
      ...[
        'type_idx',
        'type_version_idx',
        'type_created_idx',
        'type_modified_idx',
      ].map((suffix) => `DROP INDEX IF EXISTS "${tableName}_${suffix}";`),
      // Per-type partition indexes from before each partition had one index.
      ...(schema.dals ?? [])
        .filter((dal) => dal.indexes !== undefined)
        .flatMap((dal) =>
          Object.entries(dal.partitionMappings ?? {}).flatMap(
            ([partition, mapping]) =>
              mapping === null
                ? []
                : [
                    `DROP INDEX IF EXISTS "${postgresIndexName(`${tableName}_${dal.type}_partition_${partition}`)}";`,
                  ],
          ),
        ),
      // One index per partition across its member types: (key slots, created, id).
      ...(schema.partitionIndexes ?? []).map((partition) => {
        const slots = (partition.members[0]?.fields ?? []).map(
          (_, slot) => `(${postgresPartitionKey(partition, slot)})`,
        );
        return `CREATE INDEX IF NOT EXISTS "${postgresIndexName(partition.name)}" ON "${tableName}" (${[...slots, 'created', 'id'].join(', ')}) WHERE type IN (${partitionMembersSql(partition)});`;
      }),
    );
    // Extensions precede every index, including a DAL-less schema's.
    for (const extension of this.requiredExtensions([schema]).toReversed()) {
      sqls.unshift(`CREATE EXTENSION IF NOT EXISTS ${extension};`);
    }

    if (!schema.dals) {
      return sqls;
    }

    // Track which indexes we've already created
    const createdIndexes = new Set<string>();

    // Partition indexes (composite: type + partition field)
    const partitionNames = new Set<string>();
    for (const dal of schema.dals) {
      if (dal.indexes !== undefined) continue;
      for (const partition of dal.partitions ?? []) {
        partitionNames.add(partition.name);
      }
    }
    for (const partitionName of partitionNames) {
      const columnName = `part_${partitionName}`;
      const indexName = `${tableName}_${columnName}_idx`;

      if (!createdIndexes.has(indexName)) {
        sqls.push(
          `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${tableName}" (type, "${columnName.replaceAll('"', '""')}");`,
        );
        createdIndexes.add(indexName);
      }
    }

    // Value indexes (composite: type + value field)
    for (const dal of schema.dals) {
      if (dal.valueIndexes) {
        for (const field of dal.valueIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          const indexName = `${tableName}_${columnName}_idx`;

          if (!createdIndexes.has(indexName)) {
            sqls.push(
              `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${tableName}" (type, ${columnName});`,
            );
            createdIndexes.add(indexName);
          }
        }
      }

      // Numeric indexes (composite: type + numeric field, same btree shape)
      if (dal.numericIndexes) {
        for (const field of dal.numericIndexes) {
          const columnName = `val_${field.toLowerCase()}`;
          const indexName = `${tableName}_${columnName}_idx`;

          if (!createdIndexes.has(indexName)) {
            sqls.push(
              `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${tableName}" (type, ${columnName});`,
            );
            createdIndexes.add(indexName);
          }
        }
      }

      // Array indexes (GIN)
      if (dal.arrayIndexes) {
        for (const field of dal.arrayIndexes) {
          const columnName = `arr_${field.toLowerCase()}`;
          if (dal.indexes !== undefined) {
            // Declared arrays: one partial expression index per type, no column.
            const indexName = declaredArrayIndexName(
              tableName,
              dal.type,
              field,
            );
            if (!createdIndexes.has(indexName)) {
              sqls.push(
                `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${tableName}" USING GIN (${arrayExpression(field)} jsonb_path_ops) WHERE type = '${dal.type.replaceAll("'", "''")}';`,
                `DROP INDEX IF EXISTS "${tableName}_${columnName}_gin_idx";`,
              );
              createdIndexes.add(indexName);
            }
            continue;
          }
          const indexName = `${tableName}_${columnName}_gin_idx`;

          if (!createdIndexes.has(indexName)) {
            sqls.push(
              `CREATE INDEX IF NOT EXISTS "${indexName}" ON "${tableName}" USING GIN (${columnName});`,
            );
            createdIndexes.add(indexName);
          }
        }
      }
    }

    sqls.push(...arrayStatistics(schema).map((statistic) => statistic.sql));

    const quoteIdent = (value: string): string =>
      `"${value.replaceAll('"', '""')}"`;
    const quoteLiteral = (value: string): string =>
      `'${value.replaceAll("'", "''")}'`;
    // Value and array access paths are the generated `val_`/`arr_` column
    // indexes above plus the builder's compound/unique `schema.indexes`;
    // declarations add only the search access methods those cannot express.
    for (const dal of schema.dals) {
      for (const [name, declaration] of Object.entries(dal.indexes ?? {})) {
        if (
          declaration.kind !== 'substring' &&
          declaration.kind !== 'fullText'
        ) {
          continue;
        }
        // PGlite rejects search explicitly; unsupported TIN must not prevent
        // initializing the collection's ordinary indexed operations.
        if (declaration.kind === 'fullText' && this.driverType === 'pglite')
          continue;
        const indexName = `${tableName}_${String(dal.type)}_${name}_idx`;
        const scope = ` WHERE type = ${quoteLiteral(String(dal.type))}`;
        const expressions = declaration.fields.map(
          (field) => `(data->>${quoteLiteral(field)})`,
        );
        if (declaration.kind === 'substring') {
          sqls.push(
            `CREATE INDEX IF NOT EXISTS ${quoteIdent(postgresIndexName(indexName))} ON ${quoteIdent(tableName)} USING GIN (${expressions
              .map((expression) => `${expression} gin_trgm_ops`)
              .join(', ')})${scope};`,
          );
        } else {
          expressions.forEach((expression, index) => {
            sqls.push(
              `CREATE INDEX IF NOT EXISTS ${quoteIdent(postgresIndexName(`${indexName}_${index}`))} ON ${quoteIdent(tableName)} USING tin (${expression})${scope};`,
            );
          });
        }
      }
    }
    return sqls;
  }

  /**
   * Access-method extensions the declared search indexes need: `pg_trgm` for
   * substring indexes and `tin` for full-text indexes. PGlite initializes
   * without TIN (it rejects full-text queries), so it never requires it.
   */
  private requiredExtensions(
    schemas: readonly CollectionSchema[],
  ): PostgresExtension[] {
    const kinds = new Set(
      schemas.flatMap((schema) => [
        // Top-level indexes are created by `ensureIndex` with the same access methods.
        ...(schema.indexes ?? []).map((index) => index.kind),
        ...(schema.dals ?? []).flatMap((dal) =>
          Object.values(dal.indexes ?? {}).map((index) => index.kind),
        ),
      ]),
    );
    const extensions: PostgresExtension[] = [];
    if (kinds.has('fullText') && this.driverType !== 'pglite')
      extensions.push('tin');
    if (kinds.has('substring')) extensions.push('pg_trgm');
    return extensions;
  }

  /**
   * Install the PostgreSQL extensions the given collections' declared search
   * indexes require. This is provisioning, not request-time work: it runs
   * even for externally managed schemas, where the external schema push
   * (drizzle-kit) creates those indexes and needs their access methods first.
   * Returns the extensions it ensured.
   */
  async ensureExtensions(
    logger: Logger,
    schemas: readonly CollectionSchema[],
  ): Promise<readonly PostgresExtension[]> {
    const extensions = this.requiredExtensions(schemas);
    for (const extension of extensions) {
      logger.info('Ensuring PostgreSQL extension', { extension });
      await this.db.execute(
        sql.raw(`CREATE EXTENSION IF NOT EXISTS ${extension}`),
      );
    }
    return extensions;
  }

  /**
   * External schema management (drizzle-kit) cannot declare statistics
   * objects, so the DAL provisions the extended statistics behind declared
   * array fields after the push, and analyzes a table once when it gains one.
   * Returns the statistics objects it created.
   */
  async ensureArrayStatistics(
    logger: Logger,
    schemas: readonly CollectionSchema[],
  ): Promise<readonly string[]> {
    const created: string[] = [];
    for (const schema of schemas) {
      const wanted = arrayStatistics(schema);
      if (wanted.length === 0) continue;
      const existing = new Set(
        extractRows(
          await this.db.execute(
            sql`SELECT stxname FROM pg_statistic_ext WHERE stxrelid = to_regclass(quote_ident(${schema.name}))`,
          ),
        ).flatMap((row) =>
          isRowObject(row) && typeof row['stxname'] === 'string'
            ? [row['stxname']]
            : [],
        ),
      );
      const missing = wanted.filter(({ name }) => !existing.has(name));
      for (const statistic of missing) {
        logger.info('Creating array statistics', { name: statistic.name });
        await this.db.execute(sql.raw(statistic.sql));
        created.push(statistic.name);
      }
      if (missing.length > 0)
        await this.db.execute(sql.raw(`ANALYZE "${schema.name}"`));
    }
    return created;
  }

  /**
   * Build an index without blocking writes (`CREATE INDEX CONCURRENTLY IF NOT
   * EXISTS`). A failed concurrent build leaves an invalid index that `IF NOT
   * EXISTS` would then skip, so the result is checked in `pg_index`; an
   * invalid index is dropped concurrently and built once more. An existing
   * index of the same name is taken as built: a definition change under the
   * same name is a `replace-index` step, never this one.
   */
  async buildIndexConcurrently(
    logger: Logger,
    step: Pick<
      Extract<SchemaMaintenanceStep, { kind: 'build-index' }>,
      'index' | 'table' | 'statement'
    >,
  ): Promise<'built' | 'rebuilt'> {
    for (const attempt of ['built', 'rebuilt'] as const) {
      const started = performance.now();
      await this.db.execute(sql.raw(step.statement));
      if ((await this.indexValidity(step.index)) === 'valid') {
        logger.info('Index built concurrently', {
          index: step.index,
          table: step.table,
          ms: Math.round(performance.now() - started),
        });
        return attempt;
      }
      logger.warn('Concurrent index build left an invalid index', {
        index: step.index,
      });
      await this.db.execute(
        sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(step.index)}`),
      );
    }
    throw new Error(`Index ${step.index} could not be built concurrently`);
  }

  /** Whether an index of the current schema exists, and whether it is valid. */
  private async indexValidity(
    index: string,
  ): Promise<'missing' | 'valid' | 'invalid'> {
    const row = extractRows(
      await this.db.execute(
        sql`SELECT indisvalid FROM pg_index WHERE indexrelid = to_regclass(quote_ident(${index}))`,
      ),
    )[0];
    if (!isRowObject(row)) return 'missing';
    return row['indisvalid'] === true ? 'valid' : 'invalid';
  }

  /**
   * Before the release: build a replaced index's new definition under its
   * staging name, next to the index the running code still uses. A staging
   * index left by an earlier attempt is rebuilt, since its definition may be
   * an older one.
   */
  async prepareIndexReplacement(
    logger: Logger,
    step: Extract<SchemaMaintenanceStep, { kind: 'replace-index' }>,
  ): Promise<void> {
    await this.db.execute(
      sql.raw(`DROP INDEX CONCURRENTLY IF EXISTS ${quoteIdent(step.staging)}`),
    );
    await this.buildIndexConcurrently(logger, {
      index: step.staging,
      table: step.table,
      statement: step.build,
    });
  }

  /**
   * After the release: drop the old index concurrently and rename the staging
   * index into its name (a catalog change, under a lock timeout, retried).
   * Builds the staging index first if the phase before the release did not.
   * Safe to re-run: an index already renamed is left as it is.
   */
  async completeIndexReplacement(
    logger: Logger,
    step: Extract<SchemaMaintenanceStep, { kind: 'replace-index' }>,
    options: { readonly lockTimeoutMs: number; readonly attempts: number },
  ): Promise<void> {
    if ((await this.indexValidity(step.staging)) !== 'valid') {
      if ((await this.indexValidity(step.index)) !== 'missing')
        await this.prepareIndexReplacement(logger, step);
      else
        throw new Error(
          `Index ${step.index} and its replacement are both missing`,
        );
    }
    await this.db.execute(sql.raw(step.drop));
    await this.withLockTimeout(logger, step.rename, options);
    logger.info('Index replaced', { index: step.index, table: step.table });
  }

  /**
   * Run one catalog statement that needs a brief lock: it waits at most
   * `lockTimeoutMs` behind other transactions, then gives up and retries, so
   * it never queues requests behind a long transaction.
   */
  private async withLockTimeout(
    logger: Logger,
    statement: string,
    options: { readonly lockTimeoutMs: number; readonly attempts: number },
  ): Promise<number> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.db.transaction(async (tx) => {
          await tx.execute(
            sql.raw(
              `SET LOCAL lock_timeout = '${Math.max(1, Math.floor(options.lockTimeoutMs))}ms'`,
            ),
          );
          await tx.execute(sql.raw(statement));
        });
        return attempt;
      } catch (error) {
        const code = extractPgErrorDetails(error)?.code;
        // 55P03: lock_not_available, the lock timeout.
        if (code !== '55P03' || attempt >= options.attempts) throw error;
        logger.warn('Schema statement timed out on its lock; retrying', {
          statement,
          attempt,
        });
        await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
      }
    }
  }

  /** Run a non-destructive statement of the push plan as drizzle-kit would. */
  async applySchemaStatement(
    logger: Logger,
    step: Extract<SchemaMaintenanceStep, { kind: 'push' }>,
  ): Promise<void> {
    await this.db.execute(sql.raw(step.statement));
    logger.info('Schema statement applied', { statement: step.statement });
  }

  /** Drop an index without blocking reads or writes on its table. */
  async dropIndexConcurrently(
    logger: Logger,
    step: Extract<SchemaMaintenanceStep, { kind: 'drop-index' }>,
  ): Promise<void> {
    await this.db.execute(sql.raw(step.statement));
    logger.info('Index dropped concurrently', { index: step.index });
  }

  /** The tables that own the named indexes (for leaving them out of a push). */
  async indexTables(
    indexes: readonly string[],
  ): Promise<ReadonlyMap<string, string>> {
    if (indexes.length === 0) return new Map();
    const rows = extractRows(
      await this.db.execute(
        sql`SELECT indexname, tablename FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN (${sql.join(
          indexes.map((index) => sql`${index}`),
          sql`, `,
        )})`,
      ),
    );
    return new Map(
      rows.flatMap((row) =>
        isRowObject(row) &&
        typeof row['indexname'] === 'string' &&
        typeof row['tablename'] === 'string'
          ? [[row['indexname'], row['tablename']] as const]
          : [],
      ),
    );
  }

  /**
   * Resolves the name as unqualified collection queries do, through the
   * session's `search_path`, and counts only tables (plain or partitioned).
   */
  async hasCollection(
    logger: Logger,
    collection: string,
  ): Promise<DbResult<boolean>> {
    try {
      const result = await executeMeasured(
        this.db,
        logger,
        sql`
          SELECT EXISTS(
            SELECT 1 FROM pg_class
            WHERE oid = to_regclass(quote_ident(${collection}))
              AND relkind IN ('r', 'p')
          ) as exists
        `,
        { scope: 'driver', operation: 'hasCollection', collection },
      );
      const first = extractRows(result)[0];
      const exists = isRowObject(first) ? first['exists'] : undefined;
      if (typeof exists !== 'boolean')
        return err(
          DALErrors.dbQuery(
            'hasCollection returned an unexpected result shape',
          ),
        );
      return ok({ value: exists });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('hasCollection failed', { error, collection, pgDetails });
      return err(
        DALErrors.dbQuery('hasCollection operation failed', pgDetails),
      );
    }
  }

  async ensureCollection(
    logger: Logger,
    schema: CollectionSchema,
    options?: EnsureCollectionOptions,
  ): Promise<void> {
    logger = logger.child({
      component: 'dal-connection: DrizzleDriver',
      method: 'ensureCollection',
    });

    const createIfNotExists = options?.createIfNotExists ?? false;

    logger.info('Ensuring collection', {
      collection: schema.name,
      createIfNotExists,
    });

    // Build pgTable schema (for type safety and Drizzle operations)
    this.buildTableSchema(schema);
    if (this.externallyManagedSchema) {
      if (createIfNotExists)
        throw new Error(
          'Externally managed schemas cannot be created during initialization',
        );
      return;
    }

    if (createIfNotExists) {
      // Create tables and indexes via raw SQL (for tests and development)
      const createTableSQL = this.generateCreateTableSQL(schema);
      logger.debug('Creating table', { sql: createTableSQL });
      await this.db.execute(sql.raw(createTableSQL));

      // A pre-existing table (CREATE TABLE IF NOT EXISTS no-op) may predate
      // newly declared partitions/indexes; add their generated columns so the
      // index creation below has real columns to target.
      for (const columnDef of this.generateGeneratedColumnDefs(schema)) {
        const alterSQL = `ALTER TABLE "${schema.name}" ADD COLUMN IF NOT EXISTS ${columnDef};`;
        logger.debug('Ensuring generated column', { sql: alterSQL });
        await this.db.execute(sql.raw(alterSQL));
      }
      // Declared models no longer store partition or array columns. PostgreSQL
      // drops a column in the catalog only; no row is rewritten.
      for (const column of retiredGeneratedColumns(schema)) {
        const dropSQL = `ALTER TABLE "${schema.name}" DROP COLUMN IF EXISTS "${column}";`;
        logger.debug('Dropping retired generated column', { sql: dropSQL });
        await this.db.execute(sql.raw(dropSQL));
      }

      const indexSQLs = this.generateIndexSQL(schema);
      for (const indexSQL of indexSQLs) {
        logger.debug('Creating index', { sql: indexSQL });
        await this.db.execute(sql.raw(indexSQL));
      }

      // Create any additional custom indexes from schema
      if (schema.indexes) {
        for (const idx of schema.indexes) {
          await this.ensureIndex(logger, schema.name, idx, idx.typeFilter);
        }
      }

      logger.info('Collection created', { collection: schema.name });
    } else {
      // Validate that the database schema matches what we expect
      const { valid, mismatches } = await this.validateSchema(logger, schema);

      if (!valid) {
        const message =
          `Schema mismatch for collection "${schema.name}". ` +
          `Run "bunx drizzle-kit push" to sync the schema.`;

        if (options?.strict) {
          // In strict mode (tests), throw an error
          logger.error(message, { collection: schema.name, mismatches });
          throw new Error(
            `${message}\nMismatches:\n  - ${mismatches.join('\n  - ')}`,
          );
        }
        // In normal mode (production), warn but continue
        logger.warn(message, { collection: schema.name, mismatches });
      } else {
        logger.info('Collection validated', { collection: schema.name });
      }
    }
  }

  async ensureIndex(
    logger: Logger,
    collection: string,
    index: IndexConfig,
    typeFilter?: string,
  ): Promise<void> {
    if (this.externallyManagedSchema) return;
    logger = logger.child({
      component: 'dal-connection: DrizzleDriver',
      method: 'ensureIndex',
    });

    const indexName = postgresIndexName(
      index.name || `${collection}_${index.fields.join('_')}_idx`,
    );

    logger.info(`Ensuring index ${indexName}`, { collection, index });

    try {
      if (index.fields.length === 0) {
        logger.warn('Index has no fields specified', { indexName });
        return;
      }
      const fieldExprs =
        index.physicalFields !== undefined
          ? index.physicalFields.map(
              (field) => `"${field.replaceAll('"', '""')}"`,
            )
          : index.fields.map((field) => {
              const isBaseColumn = [
                'id',
                'type',
                'version',
                'created',
                'modified',
                'deleted',
              ].includes(field);
              if (isBaseColumn)
                return index.presence === field ? `(${field} IS NULL)` : field;
              if (index.kind === 'value') {
                const scalar = `NULLIF(${postgresScalarPath(field)}, 'null'::jsonb)`;
                return index.presence === field
                  ? `((${scalar}) IS NULL)`
                  : `(${scalar})`;
              }
              return index.kind === 'array'
                ? `(data->'${field.replaceAll("'", "''")}')`
                : `(data->>'${field.replaceAll("'", "''")}')`;
            });
      const uniqueClause = index.unique ? ' UNIQUE' : '';
      const typeClause = typeFilter
        ? `type = '${typeFilter.replaceAll("'", "''")}'`
        : '';
      const liveClause =
        index.uniquenessScope === 'liveRecords' ? 'deleted IS NULL' : '';
      const whereParts = [typeClause, liveClause].filter(Boolean);
      const whereClause =
        whereParts.length > 0 ? ` WHERE ${whereParts.join(' AND ')}` : '';
      const usingClause =
        index.kind === 'substring'
          ? ' USING GIN'
          : index.kind === 'fullText'
            ? ' USING tin'
            : '';
      const operatorClass = index.kind === 'substring' ? ' gin_trgm_ops' : '';
      const createIndexSQL = `
        CREATE${uniqueClause} INDEX IF NOT EXISTS "${indexName}"
        ON "${collection}"${usingClause} (${fieldExprs
          .map((field) => `${field}${operatorClass}`)
          .join(', ')})${whereClause}
      `;
      await this.db.execute(sql.raw(createIndexSQL));

      logger.info('Index ensured', { indexName });
    } catch (error) {
      const pgDetails = extractPgErrorDetails(error);
      logger.error('Failed to create index', { error, indexName, pgDetails });
      throw error;
    }
  }

  /**
   * Get the generated column name for a field if it exists in the schema
   * Returns the column identifier or JSONB expression
   */

  async findPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options: PartitionReadOptions = {},
  ): Promise<DbResult<T[]>> {
    try {
      const result = await executeMeasured(
        this.db,
        logger,
        partitionSql(this.tableSchemas, collection, partition, key, options),
        { scope: 'driver', operation: 'findPartition', collection },
      );
      const ret: T[] = [];
      for (const row of extractRows(result)) {
        const decoded = decodeTypedObjectRow<T>(row);
        if (decoded) ret.push(decoded);
      }
      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('findPartition failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('findPartition operation failed', pgDetails),
      );
    }
  }

  async find<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): Promise<DbResult<T[]>> {
    try {
      let searchTerms: readonly string[] = [];
      if (options.search) {
        if (this.driverType === 'pglite') {
          return err(
            DALErrors.dbQuery(
              'full-text search is unsupported by the PGlite PostgreSQL backend',
            ),
          );
        }
        searchTerms = await analyzeTinTerms(
          this.db,
          logger,
          options.search.text,
          'driver',
        );
        if (searchTerms.length === 0) {
          return err(
            DALErrors.dbQuery(
              'invalid full-text search query',
              undefined,
              'invalid-query',
            ),
          );
        }
      }
      const result = await executeMeasured(
        this.db,
        logger,
        findSql(this.tableSchemas, collection, type, options, searchTerms),
        {
          scope: 'driver',
          operation: 'find',
          collection,
          modelType: type,
        },
      );
      const rows = extractRows(result);

      const ret: T[] = [];
      for (const row of rows) {
        const decoded = decodeTypedObjectRow<T>(row);
        if (decoded) ret.push(decoded);
      }

      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('find failed', { error, pgDetails });
      return err(DALErrors.dbQuery('find operation failed'));
    }
  }

  async select<T extends TypedObjectBase, K extends keyof T & string>(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Promise<DbResult<Pick<T, K>[]>> {
    return selectProjection(
      this.db,
      this.driverType,
      this.tableSchemas,
      logger,
      collection,
      type,
      fields,
      options,
      'driver',
    );
  }

  async get<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: T } | undefined>> {
    try {
      const result = await executeMeasured(
        this.db,
        logger,
        getSql(this.tableSchemas, collection, id, options),
        { scope: 'driver', operation: 'get', collection },
      );

      const rows = extractRows(result);
      if (rows.length === 0) {
        return ok({ value: undefined });
      }

      const row = rows[0];
      const value = decodeTypedObjectRow<T>(row);
      if (!value) return ok({ value: undefined });
      return ok({ value: { cas: decodeCasFromRow(row), value } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('get failed', { error, id, pgDetails });
      return err(DALErrors.dbQuery('get operation failed'));
    }
  }

  async getMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    ids: string[],
    options?: ReadOptions,
  ): Promise<DbResult<{ value: T; cas: Cas }[]>> {
    try {
      if (ids.length === 0) {
        return ok({ value: [] });
      }

      const result = await executeMeasured(
        this.db,
        logger,
        getManySql(collection, ids, options?.includeDeleted),
        { scope: 'driver', operation: 'getMany', collection },
      );

      const rows = extractRows(result);
      const ret: { value: T; cas: Cas }[] = [];
      for (const row of rows) {
        const value = decodeTypedObjectRow<T>(row);
        if (!value) continue;
        ret.push({ cas: decodeCasFromRow(row), value });
      }

      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('getMany failed', { error, pgDetails });
      return err(DALErrors.dbQuery('getMany operation failed'));
    }
  }
  async exists(
    logger: Logger,
    collection: string,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>> {
    try {
      const result = await executeMeasured(
        this.db,
        logger,
        sql`
          SELECT EXISTS(
            SELECT 1 FROM ${sql.identifier(collection)}
            WHERE id = ${id} AND ${
              options?.includeDeleted ? sql`TRUE` : notDeletedCondition()
            }
          ) as exists
        `,
        { scope: 'driver', operation: 'exists', collection },
      );
      const first = extractRows(result)[0];
      const exists = isRowObject(first) ? first['exists'] : undefined;
      if (typeof exists !== 'boolean')
        return err(
          DALErrors.dbQuery('exists returned an unexpected result shape'),
        );
      return ok({ value: exists });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('exists failed', { error, id, pgDetails });
      return err(DALErrors.dbQuery('exists operation failed', pgDetails));
    }
  }

  async insert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
  ): Promise<DbResult<MutationResult>> {
    try {
      const result = await this.executeWithRetry(
        logger,
        'insert',
        insertSql(collection, value, this.driverType),
      );

      const rows = extractRows(result);
      return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('insert failed', { error, pgDetails });
      return err(DALErrors.dbQuery('insert operation failed', pgDetails));
    }
  }

  async insertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    return performInsertMany(
      this.#surface,
      logger,
      collection,
      values,
      this.driverType,
    );
  }

  async upsert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
    options?: UpsertOptions,
  ): Promise<DbResult<MutationResult>> {
    return performUpsert(
      this.#surface,
      logger,
      collection,
      value,
      this.driverType,
      options?.cas,
    );
  }

  async upsertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    try {
      if (values.length === 0) return ok({ value: [] });

      const valueRows = values.map((value) =>
        baseColumnValuesSql(value, this.driverType),
      );
      const result = await this.executeWithRetry(
        logger,
        'upsertMany',
        sql`
      INSERT INTO ${sql.identifier(collection)}
        (id, type, version, created, modified, deleted, data)
      VALUES ${sql.join(valueRows, sql`, `)}
      ON CONFLICT (id) DO UPDATE SET
        type = EXCLUDED.type,
        version = EXCLUDED.version,
        modified = EXCLUDED.modified,
        deleted = EXCLUDED.deleted,
        data = EXCLUDED.data
      WHERE ${sql.identifier(collection)}.deleted IS NULL
      RETURNING xmin::text::bigint
    `,
      );

      const rows = extractRows(result);
      return ok({
        value: rows.map((row) => ({
          status: 'fulfilled' as const,
          value: { cas: decodeCasFromRow(row) },
        })),
      });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('upsertMany failed', { error, pgDetails });
      return err(DALErrors.dbQuery('upsertMany operation failed'));
    }
  }

  async replace<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    cas: Cas,
    value: T,
    options?: ReplaceOptions,
  ): Promise<DbResult<{ cas: Cas }>> {
    try {
      const { id, type, version, created, modified, deleted, ...data } = value;

      // Optimistic locking: check current xmin matches provided CAS
      const result = await this.executeWithRetry(
        logger,
        'replace',
        sql`
      INSERT INTO ${sql.identifier(collection)}
        (id, type, version, created, modified, deleted, data)
      VALUES (
        ${id},
        ${type},
        ${version ?? 0},
        ${created}::timestamptz,
        ${modified}::timestamptz,
        ${deleted ? sql`${deleted}::timestamptz` : sql`NULL`},
        ${toJsonbSql(data, this.driverType)}
      )
      ON CONFLICT (id) DO UPDATE SET
        type = EXCLUDED.type,
        version = EXCLUDED.version,
        modified = EXCLUDED.modified,
        deleted = EXCLUDED.deleted,
        data = EXCLUDED.data
      WHERE ${options?.includeDeleted === true ? sql`true` : sql`${sql.identifier(collection)}.deleted IS NULL`}
        AND ${sql.identifier(collection)}.xmin::text::bigint = ${cas.value}::bigint
      RETURNING xmin::text::bigint
    `,
      );

      const rows = extractRows(result);
      if (rows.length === 0) {
        return err(
          DALErrors.dbQuery(
            'CAS mismatch - document was modified by another process',
          ),
        );
      }
      return ok({ value: { cas: decodeCasFromRow(rows[0]) } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('replace failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery(describePgFailure('replace operation failed', error)),
      );
    }
  }

  async remove(
    logger: Logger,
    collection: string,
    id: string,
    cas?: Cas,
  ): Promise<DbResult<RemoveResult>> {
    return performRemove(this.#surface, logger, collection, id, cas);
  }
  async softRemove(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<RemoveResult>> {
    return performSoftRemove(
      this.#surface,
      logger,
      collection,
      type,
      id,
      cas,
      modified,
    );
  }

  async restore(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<MutationResult>> {
    return performRestore(
      this.#surface,
      logger,
      collection,
      type,
      id,
      cas,
      modified,
    );
  }

  async countFiltered<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: Filter<T, keyof T | 'created' | 'modified' | 'deleted'>,
  ): Promise<DbResult<number>> {
    try {
      const result = await executeMeasured(
        this.db,
        logger,
        countSql(this.tableSchemas, collection, type, filter),
        {
          scope: 'driver',
          operation: 'countFiltered',
          collection,
          modelType: type,
        },
      );
      return ok({ value: decodeCount(result) });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('countFiltered failed', { error, pgDetails });
      return err(DALErrors.dbQuery('countFiltered operation failed'));
    }
  }
  async aggregate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<T>,
  ): Promise<DbResult<AggregateResult>> {
    try {
      let searchTerms: readonly string[] = [];
      if (request.query.search) {
        if (this.driverType === 'pglite') {
          return err(
            DALErrors.dbQuery(
              'full-text search is unsupported by the PGlite PostgreSQL backend',
            ),
          );
        }
        searchTerms = await analyzeTinTerms(
          this.db,
          logger,
          request.query.search.text,
          'driver',
        );
        if (searchTerms.length === 0) {
          return err(
            DALErrors.dbQuery(
              'invalid full-text search query',
              undefined,
              'invalid-query',
            ),
          );
        }
      }
      const result = await executeMeasured(
        this.db,
        logger,
        aggregateSql(this.tableSchemas, collection, type, request, searchTerms),
        {
          scope: 'driver',
          operation: `aggregate.${request.aggregate.operation}`,
          collection,
          modelType: type,
        },
      );
      return ok({
        value: decodeAggregateResult(request.aggregate, extractRows(result)),
      });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('aggregate failed', { error, pgDetails });
      return err(DALErrors.dbQuery('aggregate operation failed', pgDetails));
    }
  }

  async bulkUpdate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: Filter<T, keyof T | 'created' | 'modified' | 'deleted'>,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): Promise<DbResult<{ affected: number }>> {
    try {
      if (!filter || Object.keys(filter).length === 0) {
        return ok({ value: { affected: 0 } });
      }
      const conditions = buildWhereConditions(
        this.tableSchemas,
        collection,
        type,
        filter,
      );

      const updateClauses = bulkUpdateClauses(updates);

      if (updateClauses.length === 0) {
        return ok({ value: { affected: 0 } });
      }

      const result = await executeMeasured(
        this.db,
        logger,
        sql`
        UPDATE ${sql.identifier(collection)}
        SET ${sql.join(updateClauses, sql`, `)}
        WHERE ${
          selection === undefined
            ? sql.join(conditions, sql` AND `)
            : // The conditions again on the row itself: one changed while
              // this statement waited on it is rechecked, where the subquery
              // still holds its first answer.
              sql`id IN (${selectedIdsSql(this.tableSchemas, collection, type, conditions, selection)}) AND ${sql.join(conditions, sql` AND `)}`
        }
        RETURNING id
      `,
        {
          scope: 'driver',
          operation: 'bulkUpdate',
          collection,
          modelType: type,
        },
      );

      const rows = extractRows(result);
      return ok({ value: { affected: rows.length } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('bulkUpdate failed', { error, pgDetails });
      return err(DALErrors.dbQuery('bulkUpdate operation failed'));
    }
  }

  async purgeDeleted(
    logger: Logger,
    collection: string,
    type: string,
    options: PurgeDeletedOptions,
  ): Promise<DbResult<{ readonly removed: number }>> {
    try {
      const conditions = [
        ...buildWhereConditions(
          this.tableSchemas,
          collection,
          type,
          options.filter,
          true,
        ),
        sql`deleted IS NOT NULL`,
        sql`deleted < ${options.deletedBefore}::timestamptz`,
      ];
      const result = await executeMeasured(
        this.db,
        logger,
        sql`
        DELETE FROM ${sql.identifier(collection)}
        WHERE id IN (${selectedIdsSql(this.tableSchemas, collection, type, conditions, options)})
          AND ${sql.join(conditions, sql` AND `)}
        RETURNING id
      `,
        {
          scope: 'driver',
          operation: 'purgeDeleted',
          collection,
          modelType: type,
        },
      );
      return ok({ value: { removed: extractRows(result).length } });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('purgeDeleted failed', { error, pgDetails });
      return err(DALErrors.dbQuery('purgeDeleted operation failed', pgDetails));
    }
  }

  async findByPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partitionName: string,
    partitionValue: string,
    types?: string[],
    options?: Omit<FindOptions<T>, 'filter'>,
  ): Promise<DbResult<T[]>> {
    try {
      const { offset, orderBy, includeDeleted } = options || {};
      const limit = normalizeReadLimit(options?.limit, 1000);

      // Build conditions for partition query.
      const conditions: SQL[] = [
        includeDeleted ? sql`TRUE` : notDeletedCondition(),
      ];

      // Declared partitions match on their index key; legacy ones on the stored column.
      const schema = this.tableSchemas.get(collection);
      const index =
        schema === undefined
          ? undefined
          : partitionIndexFor(schema, partitionName);
      conditions.push(
        index !== undefined && partitionKeySlots(index) === 1
          ? sql`${sql.raw(`(${postgresPartitionKey(index, 0)})`)} = ${partitionValue} AND ${sql.raw(`type IN (${partitionMembersSql(index)})`)}`
          : sql`${ident(`part_${partitionName}`)} = ${partitionValue}`,
      );

      // Add type filter if specified
      if (types && types.length > 0) {
        // Use IN instead of ANY for better compatibility with Drizzle + PGlite
        const typeConditions = types.map((t) => typeIs(t));
        conditions.push(sql`(${sql.join(typeConditions, sql` OR `)})`);
      }

      let query = sql`
        SELECT
          id,
          type,
          version,
          to_json(created)#>>'{}' as created,
          to_json(modified)#>>'{}' as modified,
          to_json(deleted)#>>'{}' as deleted,
          data
        FROM ${sql.identifier(collection)}
        WHERE ${sql.join(conditions, sql` AND `)}
      `;

      // Add ordering - use generated columns if available
      if (orderBy && orderBy !== 'relevance') {
        query = sql`${query} ${orderByClause<T>(
          this.tableSchemas,
          collection,
          types?.length === 1 ? types[0] : undefined,
          orderBy,
        )}`;
      }

      if (limit !== Infinity) {
        query = sql`${query} LIMIT ${limit}`;
      }
      if (offset) {
        query = sql`${query} OFFSET ${offset}`;
      }

      const result = await executeMeasured(this.db, logger, query, {
        scope: 'driver',
        operation: 'findByPartition',
        collection,
      });
      const rows = extractRows(result);

      const ret: T[] = [];
      for (const row of rows) {
        const decoded = decodeTypedObjectRow<T>(row);
        if (decoded) ret.push(decoded);
      }

      return ok({ value: ret });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('findByPartition failed', { error, pgDetails });
      return err(DALErrors.dbQuery('findByPartition operation failed'));
    }
  }

  async listDistinctPartitionValues(
    logger: Logger,
    collection: string,
    partitionName: string,
    options?: { types?: string[] },
  ): Promise<DbResult<string[]>> {
    const schema = this.tableSchemas.get(collection);
    const declared = schema?.dals?.some((dal) =>
      dal.partitions?.some((partition) => partition.name === partitionName),
    );
    if (!declared) {
      return err(
        DALErrors.dbQuery(
          `listDistinctPartitionValues requires a declared partition; unknown partition '${partitionName}' on collection '${collection}' (is the collection schema registered?)`,
        ),
      );
    }
    try {
      // Declared partitions read the key from their index expression; legacy ones from the column.
      const index =
        schema === undefined
          ? undefined
          : partitionIndexFor(schema, partitionName);
      const columnRef =
        index !== undefined && partitionKeySlots(index) === 1
          ? sql.raw(`(${postgresPartitionKey(index, 0)})`)
          : ident(`part_${partitionName}`);
      const conditions: SQL[] = [
        notDeletedCondition(),
        sql`${columnRef} IS NOT NULL`,
        ...(index === undefined
          ? []
          : [sql.raw(`type IN (${partitionMembersSql(index)})`)]),
      ];
      if (options?.types && options.types.length > 0) {
        const typeConditions = options.types.map((t) => typeIs(t));
        conditions.push(sql`(${sql.join(typeConditions, sql` OR `)})`);
      }
      const result = await executeMeasured(
        this.db,
        logger,
        sql`
        SELECT DISTINCT ${columnRef} AS value
        FROM ${sql.identifier(collection)}
        WHERE ${sql.join(conditions, sql` AND `)}
        ORDER BY value ASC
      `,
        {
          scope: 'driver',
          operation: 'listDistinctPartitionValues',
          collection,
        },
      );
      const rows = extractRows(result);
      const values: string[] = [];
      for (const row of rows) {
        if (row && typeof row === 'object' && 'value' in row) {
          const value = row.value;
          if (typeof value === 'string') {
            values.push(value);
          }
        }
      }
      return ok({ value: values });
    } catch (error) {
      if (error instanceof ReadSafetyFailure) return err(error.error);
      const pgDetails = extractPgErrorDetails(error);
      logger.warn('listDistinctPartitionValues failed', { error, pgDetails });
      return err(
        DALErrors.dbQuery('listDistinctPartitionValues operation failed'),
      );
    }
  }

  async disconnect(): Promise<void> {
    await this.client.end();
  }

  getDb(): DrizzleDb {
    return this.db;
  }

  /**
   * Get the underlying client (postgres.Sql for postgres.js, mock for PGlite)
   * Returns undefined if using PGlite (no direct client access needed)
   */
  getClient(): postgres.Sql | undefined {
    // Only return the client if it's a real postgres.Sql instance
    if ('CLOSE' in this.client) {
      return this.client as postgres.Sql;
    }
    return undefined;
  }

  /**
   * Begin a new transaction.
   * Use with `await using` for automatic commit/rollback, or explicit commit()/rollback().
   * Default isolation: `repeatable_read`.
   */
  async beginTransaction(options?: TransactionOptions): Promise<Transaction> {
    const isolation = options?.isolation ?? 'repeatable_read';
    const pgIsolation = mapIsolationLevel(isolation);

    // We need to create the transaction and wait for it to be ready
    let transaction: DrizzleTransaction;
    // Set when the caller stopped waiting: a connection that arrives later
    // must go straight back to the pool instead of holding an open BEGIN.
    let abandoned = false;
    let transactionReady: () => void;
    const readyPromise = new Promise<void>((resolve) => {
      transactionReady = resolve;
    });

    // Type assertion needed because DrizzleDb is a union type
    // All our supported DB types (postgres.js, PGlite, Bun SQL) support .transaction()
    const db = this.db as PostgresJsDatabase;

    // Start the Drizzle transaction - it runs until we signal completion
    const txPromise = db.transaction(
      async (drizzleTx) => {
        if (abandoned) throw new TransactionRollbackError();
        // Create our transaction wrapper with the Drizzle transaction context
        transaction = new DrizzleTransaction(
          drizzleTx,
          this.tableSchemas,
          this.driverType,
          this.readViewIdentity,
          (schema) => this.describeCollection(schema),
        );
        // Signal that the transaction is ready
        transactionReady!();
        // Wait for commit or rollback signal
        await transaction.completionPromise;
      },
      {
        isolationLevel: pgIsolation,
      },
    );

    // Handle the transaction promise in the background
    // It will complete when commit() or rollback() is called
    void txPromise.catch((error) => {
      // Mark rejection as handled to avoid unhandled rejection warnings.
      // Callers that await commit()/rollback() will observe the real failure there.
      if (error instanceof TransactionRollbackError) return;
    });

    // Wait for the transaction to be ready, or for it to end first: a
    // transaction that fails before its callback runs (BEGIN on a dropped
    // connection) never signals ready, and awaiting only readiness hung the
    // caller forever (inkibra-cell spike 13: construct alarms stuck until
    // their 15-minute deadline, nothing pending outside the process).
    const endedFirst = txPromise.then(
      () => {
        throw new Error('The transaction ended before it began');
      },
      (error: unknown) => {
        throw error;
      },
    );
    // Once ready, its later end is commit()/rollback()'s to report.
    endedFirst.catch(() => {});
    // And bound the wait for a pool connection: postgres.js queues for one
    // forever, and drizzle never exposes the queued query to cancel it.
    const timeoutMs = this.#acquireTimeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timedOut = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        abandoned = true;
        reject(
          toThrowable(TxBeginTimeoutErrorDescriptor.create({ timeoutMs })),
        );
      }, timeoutMs);
    });
    try {
      await Promise.race([readyPromise, endedFirst, timedOut]);
    } finally {
      clearTimeout(timer);
    }

    // Attach the underlying promise so commit()/rollback() can await completion and
    // rethrow commit-time failures to the caller.
    transaction!.attachUnderlyingTransactionPromise(txPromise);

    return transaction!;
  }
}
