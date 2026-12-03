/// <reference types="@cloudflare/workers-types" />
import { scalarPathSegments } from '../scalar-path';
import { partitionMembersSql, sqlitePartitionKey } from '../partition-index';
import { trace } from '@inkibra/logger/tracing';
import { toThrowable } from '@inkibra/error-base';
import type { Logger } from '@inkibra/logger';
import { sql, type SQL } from 'drizzle-orm';
import { SQLiteSyncDialect } from 'drizzle-orm/sqlite-core';
import {
  currentReadBudget,
  ReadBudget,
  STANDALONE_READ_BUDGET,
  utf8ByteLength,
} from '../read-safety';
import { err, ok } from 'neverthrow';
import type { DbResult } from '../db-result';
import type {
  CollectionStorage,
  IndexEvolution,
  StorageReport,
  StoredTypeStorage,
} from '../storage-maintenance';
import type {
  CollectionSchema,
  DalBranch,
  DalCheckpoint,
  EnsureCollectionOptions,
  IndexConfig,
  FindOptions,
  PurgeDeletedOptions,
  SqliteIndexSelection,
  Transaction,
  TransactionOptions,
  TypedObjectBase,
  VersionedDriver,
  ViewSource,
} from '../driver';
import type { DbTransactionError } from '../error-codes';
import { DALErrors } from '../error-codes';
import {
  BASE_FIELDS,
  CAS_ALLOCATOR_TABLE,
  REVISION_TABLE,
  FTS_ANALYZER_TABLE,
  SqliteStore,
  StoreError,
  identifier,
  IDENTIFIER,
  decodeRow,
  textIndexes,
  textIndexTable,
  nextRevision,
  currentRevision,
  type StoredRow,
  type View,
  type SqlExecutor,
} from './durable-sqlite-store';
import {
  SqliteOperations,
  sqliteErrorMessage as errorMessage,
  sqliteQueryError as queryError,
} from './durable-sqlite-operations';
/**
 * The part of a Durable Object's storage the driver uses: SQL whose cursor
 * reports scanned rows, synchronous transactions, and one asynchronous
 * transaction that the caller can mark rolled back. `DurableObjectStorage`
 * satisfies it; so can another host's SQLite connection (inKibra Cell's Bun
 * cells), provided it gives the same single-writer, one-event-at-a-time
 * guarantees.
 */
export type DurableSqliteCursor = {
  [Symbol.iterator](): IterableIterator<Record<string, SqlStorageValue>>;
  readonly rowsRead: number;
};
export type DurableSqliteTransactionHandle = { rollback(): void };
export type DurableSqliteStorage = {
  readonly sql: {
    exec(query: string, ...bindings: unknown[]): DurableSqliteCursor;
    /** The database's size on disk, in bytes. */
    readonly databaseSize: number;
  };
  transactionSync<T>(closure: () => T): T;
  transaction<T>(
    closure: (transaction: DurableSqliteTransactionHandle) => Promise<T>,
  ): Promise<T>;
};

export type DurableSqliteDriverOptions = {
  schemaManagement?: 'external';
  /** Default for scalar reads; queries can explicitly opt back into the optimizer. */
  indexSelection?: SqliteIndexSelection;
  /** Host shutdown gate, checked again for every statement and queued transaction. */
  admit?: () => void;
};

type ExpectedIndex = {
  columns: string[];
  expressions?: string[];
  unique: boolean;
  where?: string;
};
const SCHEMA_TABLE = '_dal_schema';
const BASE_COLUMN_DEFINITIONS = [
  '"id" TEXT PRIMARY KEY NOT NULL',
  '"type" TEXT NOT NULL',
  '"version" INTEGER NOT NULL DEFAULT 0',
  '"created" TEXT NOT NULL',
  '"modified" TEXT NOT NULL',
  '"deleted" TEXT',
  '"data" TEXT NOT NULL',
  '"cas" INTEGER NOT NULL DEFAULT 1',
];
const BRANCH_TABLE = '_dal_branch';

// Split only the owner's CREATE TABLE grammar, preserving quoted literals and
// nested expressions verbatim. Unknown table grammar is never rebuilt.
type DeclaredIndex = {
  columns: string[];
  expressions?: string[];
  unique: boolean;
  where?: string;
};

function indexDefinitionSql(
  table: string,
  name: string,
  index: DeclaredIndex,
): string {
  return `CREATE ${index.unique ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS ${identifier(name, 'index')} ON ${table} (${(index.expressions ?? index.columns.map((column) => identifier(column, 'column'))).join(', ')})${index.where ? ` WHERE ${index.where}` : ''}`;
}

function tableDefinitions(definition: string): string[] {
  const start = definition.indexOf('(');
  if (start < 0 || !definition.endsWith(')')) {
    throw new Error('Unsupported collection table definition');
  }
  const definitions: string[] = [];
  let depth = 0;
  let quote = '';
  let offset = start + 1;
  for (let index = offset; index < definition.length - 1; index++) {
    const character = definition.charAt(index);
    if (quote) {
      if (character === quote) {
        if (definition.charAt(index + 1) === quote) index++;
        else quote = '';
      }
    } else if (character === '"' || character === "'") {
      quote = character;
    } else if (character === '(') {
      depth++;
    } else if (character === ')') {
      depth--;
    } else if (character === ',' && depth === 0) {
      definitions.push(definition.slice(offset, index).trim());
      offset = index + 1;
    }
    if (depth < 0) throw new Error('Unsupported collection table definition');
  }
  if (quote || depth !== 0) {
    throw new Error('Unsupported collection table definition');
  }
  definitions.push(definition.slice(offset, -1).trim());
  return definitions;
}
/**
 * Explicit DAL transactions execute inside an asynchronous Durable Object
 * storage transaction without eagerly scanning registered collections first.
 */
/** Per-type partition indexes from before each partition had one index across its members. */
function retiredPartitionIndexes(schema: CollectionSchema): Set<string> {
  return new Set(
    (schema.dals ?? [])
      .filter((dal) => dal.indexes !== undefined)
      .flatMap((dal) =>
        Object.entries(dal.partitionMappings ?? {}).flatMap(
          ([partition, mapping]) =>
            mapping === null
              ? []
              : [
                  `${schema.name}_${dal.type}_partition_${partition}`,
                  `${schema.name}_${dal.type}_partition_${partition}_head`,
                ],
        ),
      ),
  );
}

/** Framework default indexes from before the single `(type, version, created)` default. */
function retiredBaseIndex(collection: string, index: string): boolean {
  // Whole-table indexes over generated array columns serve no membership lookup.
  if (
    /_arr_[a-z0-9_]+_idx(_head)?$/.test(index) &&
    index.startsWith(`${collection}_arr_`)
  )
    return true;
  return [
    'type_idx',
    'type_version_idx',
    'type_created_idx',
    'type_modified_idx',
  ].some(
    (suffix) =>
      index === `${collection}_${suffix}` ||
      index === `${collection}_${suffix}_head`,
  );
}

export class DurableSqliteDriver
  extends SqliteOperations
  implements VersionedDriver
{
  private readonly schemas = new Map<string, CollectionSchema>();
  private activeTransaction: DurableSqliteTransaction | undefined;
  private admissionTail: Promise<void> | undefined;
  private readonly incarnation = crypto.randomUUID();
  readonly readViewIdentity = `${this.incarnation}:main`;
  private readonly dialect = new SQLiteSyncDialect();
  readonly database: SqlExecutor = {
    all: <T>(statement: SQL): T[] => {
      this.options.admit?.();
      const budget = this.statementBudget();
      budget?.assertAvailable();
      const query = this.dialect.sqlToQuery(statement);
      // Schema maintenance runs unbudgeted; it counts no statements either.
      budget?.countStatement(query.sql);
      const cursor = this.storage.sql.exec(query.sql, ...query.params);
      const rows: Record<string, SqlStorageValue>[] = [];
      const iterator = cursor[Symbol.iterator]();
      let chargedReads = 0;
      try {
        for (const row of iterator) {
          if (budget) {
            let bytes = 0;
            for (const value of Object.values(row)) {
              if (typeof value === 'string') bytes += utf8ByteLength(value);
              else if (value instanceof ArrayBuffer) bytes += value.byteLength;
              else bytes += 8;
            }
            const reads = cursor.rowsRead;
            budget.charge(query.sql, reads - chargedReads, bytes, 1);
            chargedReads = reads;
          }
          rows.push(row);
        }
        budget?.charge(query.sql, cursor.rowsRead - chargedReads, 0);
      } finally {
        // A stopped iterator releases its SQLite statement, including on budget failure.
        iterator.return?.();
      }
      // This executor produces the row shape requested by the owning SQL builder.
      return rows as T[];
    },
    run: (statement) => {
      this.options.admit?.();
      const budget = this.statementBudget();
      budget?.assertAvailable();
      const query = this.dialect.sqlToQuery(statement);
      // Schema maintenance runs unbudgeted; it counts no statements either.
      budget?.countStatement(query.sql);
      const cursor = this.storage.sql.exec(query.sql, ...query.params);
      let chargedReads = 0;
      for (const _row of cursor) {
        const reads = cursor.rowsRead;
        budget?.charge(query.sql, reads - chargedReads, 0);
        chargedReads = reads;
      }
      budget?.charge(query.sql, cursor.rowsRead - chargedReads, 0);
    },
  };

  /**
   * Schema work (catalog checks, index builds, explicit table rebuilds) is not
   * charged to a request's read budget: building any index reads the whole
   * table, so a budget sized for queries would fail every large collection on
   * activation. What schema work may do is bounded instead: ordinary evolution
   * never copies a populated table (see `evolveCollection`).
   */
  private schemaMaintenance = false;
  private statementBudget(): ReadBudget | undefined {
    if (this.schemaMaintenance) return undefined;
    return currentReadBudget() ?? new ReadBudget(STANDALONE_READ_BUDGET);
  }
  private maintainSchema<T>(work: () => T): T {
    const previous = this.schemaMaintenance;
    this.schemaMaintenance = true;
    try {
      return work();
    } finally {
      this.schemaMaintenance = previous;
    }
  }

  constructor(
    private readonly storage: DurableSqliteStorage,
    private readonly logger?: Logger,
    private readonly options: DurableSqliteDriverOptions = {},
  ) {
    super();
  }

  static fromStorage(
    storage: DurableSqliteStorage,
    logger?: Logger,
    options?: DurableSqliteDriverOptions,
  ): DurableSqliteDriver {
    return new DurableSqliteDriver(storage, logger, options);
  }

  private requireDirectAccess(): void {
    if (this.admissionTail !== undefined || this.activeTransaction) {
      throw new Error(
        'Direct driver operations are unavailable while a transaction is active',
      );
    }
  }

  protected override execute<T>(
    logger: Logger,
    operation: string,
    work: (store: SqliteStore) => T,
  ): DbResult<T> {
    this.requireDirectAccess();
    return super.execute(logger, operation, work);
  }
  protected withStore<T>(work: (store: SqliteStore) => T): T {
    return this.runAtomic({ kind: 'main' }, work);
  }

  runAtomic<T>(view: View, work: (store: SqliteStore) => T): T {
    this.options.admit?.();
    this.requireDirectAccess();
    return this.storage.transactionSync(() => work(this.createStore(view)));
  }

  private createStore(view: View): SqliteStore {
    return new SqliteStore(
      this.database,
      this.schemas,
      view,
      {
        syncCurrentTextIndexes: (schema, row) =>
          this.syncTextIndexes(schema, row),
        syncVersionTextIndexes: (schema, row, revision) =>
          this.syncTextIndexes(schema, row, revision),
        purgeCurrentTextIndexes: (schema, id) => {
          for (const index of textIndexes(schema)) {
            this.database.run(
              sql`DELETE FROM ${sql.raw(textIndexTable(schema.name, index))} WHERE "id" = ${id}`,
            );
          }
        },
      },
      this.options.indexSelection,
    );
  }

  async ensureCollection(
    logger: Logger,
    schema: CollectionSchema,
    options: EnsureCollectionOptions = {},
  ): Promise<void> {
    identifier(schema.name, 'collection');
    this.validateSchemaIdentifiers(schema);
    if (schema.name === CAS_ALLOCATOR_TABLE || schema.name === SCHEMA_TABLE) {
      throw new Error(`Reserved collection name ${schema.name}`);
    }
    // Externally managed storage only records the schema in this isolate, so
    // it never touches storage and needs no direct access (as `ensureIndex`).
    if (this.options.schemaManagement === 'external') {
      this.schemas.set(schema.name, schema);
      return;
    }
    this.requireDirectAccess();
    this.storage.transactionSync(() =>
      this.maintainSchema(() => {
        if (options.createIfNotExists) {
          this.evolveCollection(schema);
          this.ensureCasAllocator();
        }
        this.validateCollection(
          logger,
          schema,
          options.createIfNotExists ? { ...options, strict: true } : options,
        );
        if (schema.versioned) this.ensureVersionedMetadata();
        this.ensureTextIndexes(schema, options.createIfNotExists === true);
      }),
    );
    this.schemas.set(schema.name, schema);
  }

  async hasCollection(
    logger: Logger,
    collection: string,
  ): Promise<DbResult<boolean>> {
    return this.execute(
      logger,
      'hasCollection',
      () =>
        this.database.all<{ name: string }>(
          sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${collection}`,
        ).length > 0,
    );
  }
  private ensureCasAllocator(): void {
    this.database.run(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS ${identifier(CAS_ALLOCATOR_TABLE, 'CAS allocator')} ("collection" TEXT NOT NULL, "id" TEXT NOT NULL, "cas" INTEGER NOT NULL, "created" TEXT NOT NULL, PRIMARY KEY ("collection", "id"))`,
      ),
    );
    const allocatorColumns = this.database.all<{ name: string }>(
      sql.raw(
        `PRAGMA table_info(${identifier(CAS_ALLOCATOR_TABLE, 'CAS allocator')})`,
      ),
    );
    if (!allocatorColumns.some((column) => column.name === 'created')) {
      this.database.run(
        sql.raw(
          `ALTER TABLE ${identifier(CAS_ALLOCATOR_TABLE, 'CAS allocator')} ADD COLUMN "created" TEXT`,
        ),
      );
    }
  }

  private ensureTextIndexes(
    schema: CollectionSchema,
    backfill = false,
    rebuild = false,
  ): void {
    const declarations = textIndexes(schema);
    if (declarations.some((index) => index.kind === 'fullText')) {
      this.database.run(
        sql.raw(
          `CREATE VIRTUAL TABLE IF NOT EXISTS "${FTS_ANALYZER_TABLE}" USING fts5("text", tokenize = 'unicode61 remove_diacritics 2')`,
        ),
      );
      this.database.run(
        sql.raw(
          `CREATE VIRTUAL TABLE IF NOT EXISTS "${FTS_ANALYZER_TABLE}_vocab" USING fts5vocab("${FTS_ANALYZER_TABLE}", 'instance')`,
        ),
      );
    }
    for (const declaration of declarations) {
      const table = textIndexTable(schema.name, declaration);
      const fields = declaration.fields.map((field, position) =>
        identifier(`f${position}_${field}`, 'text index field'),
      );
      const existing = this.database.all<{ name: string }>(
        sql`SELECT "name" FROM sqlite_master WHERE "name" = ${table.slice(1, -1)}`,
      );
      if (existing.length > 0 && !rebuild) {
        const columns = this.database.all<{ name: string }>(
          sql.raw(`PRAGMA table_info(${table})`),
        );
        const expected = ['"id"', '"revision"', ...fields];
        if (
          columns.length !== expected.length ||
          columns.some(
            (column, position) => `"${column.name}"` !== expected[position],
          )
        ) {
          throw new Error(
            `Text index ${declaration.name} requires explicit migration`,
          );
        }
        continue;
      }
      if (existing.length > 0)
        this.database.run(sql.raw(`DROP TABLE ${table}`));
      if (!backfill) {
        const occupied = this.database.all<{ id: string }>(
          sql`SELECT "id" FROM ${sql.identifier(schema.name)} WHERE "type" = ${declaration.type} LIMIT 1`,
        );
        if (occupied.length > 0)
          throw new Error(
            `Text index ${declaration.name} requires explicit migration`,
          );
      }
      this.database.run(
        sql.raw(
          `CREATE VIRTUAL TABLE ${table} USING fts5("id" UNINDEXED, "revision" UNINDEXED, ${fields.join(', ')}, tokenize = '${declaration.kind === 'fullText' ? 'unicode61 remove_diacritics 2' : 'trigram'}')`,
        ),
      );
      if (backfill) {
        const values = declaration.fields.map((field) =>
          Object.hasOwn(BASE_FIELDS, field)
            ? sql.identifier(field)
            : sql`json_extract("data", ${`$.${field}`})`,
        );
        this.database
          .run(sql`INSERT INTO ${sql.raw(table)} ("id", "revision", ${sql.raw(fields.join(', '))})
          SELECT "id", ${schema.versioned ? sql`"revision"` : sql`0`}, ${sql.join(values, sql`, `)}
          FROM ${sql.identifier(schema.name)} WHERE "type" = ${declaration.type}
          ${schema.versioned ? sql`AND "purged" = 0` : sql``}`);
      }
    }
  }

  private syncTextIndexes(
    schema: CollectionSchema,
    row: StoredRow,
    revision = 0,
  ): void {
    for (const declaration of textIndexes(schema)) {
      const table = sql.raw(textIndexTable(schema.name, declaration));
      if (schema.versioned !== true)
        this.database.run(sql`DELETE FROM ${table} WHERE "id" = ${row.id}`);
      if (row.type !== declaration.type) continue;
      const columns = declaration.fields.map((field, position) =>
        sql.identifier(`f${position}_${field}`),
      );
      const values = declaration.fields.map((field) =>
        field === 'id' ||
        field === 'type' ||
        field === 'created' ||
        field === 'modified' ||
        field === 'deleted'
          ? sql`${row[field]}`
          : sql`json_extract(${row.data}, ${`$.${field}`})`,
      );
      this.database
        .run(sql`INSERT INTO ${table} ("id", "revision", ${sql.join(columns, sql`, `)})
        VALUES (${row.id}, ${revision}, ${sql.join(values, sql`, `)})`);
    }
  }
  private ensureVersionedMetadata(): void {
    this.database.run(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${REVISION_TABLE}" ("id" INTEGER PRIMARY KEY CHECK ("id" = 1), "revision" INTEGER NOT NULL)`,
      ),
    );
    this.database.run(
      sql.raw(
        `INSERT OR IGNORE INTO "${REVISION_TABLE}" ("id", "revision") VALUES (1, 0)`,
      ),
    );
    this.database.run(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS "${BRANCH_TABLE}" ("branch" TEXT PRIMARY KEY NOT NULL, "pinned" INTEGER NOT NULL, "owner" TEXT NOT NULL, "state" TEXT NOT NULL)`,
      ),
    );
  }

  /**
   * The table a collection declares, and whether the stored table is it.
   */
  private declaredLayout(schema: CollectionSchema) {
    const table = identifier(schema.name, 'collection');
    const base = schema.versioned
      ? [
          '"id" TEXT NOT NULL',
          ...BASE_COLUMN_DEFINITIONS.slice(1),
          '"revision" INTEGER NOT NULL',
          '"branch" TEXT',
          '"purged" INTEGER NOT NULL DEFAULT 0',
          '"is_head" INTEGER NOT NULL DEFAULT 0',
        ]
      : BASE_COLUMN_DEFINITIONS;
    const definitions = [
      ...base,
      ...this.generatedColumnDefinitions(schema),
      ...(schema.versioned ? ['PRIMARY KEY ("id", "revision")'] : []),
    ];
    const definition = `CREATE TABLE ${table} (${definitions.join(', ')})`;
    const current = this.database.all<{ sql: string }>(
      sql`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ${schema.name}`,
    )[0];
    const layout: 'missing' | 'current' | 'other' =
      current === undefined
        ? 'missing'
        : current.sql === definition
          ? 'current'
          : 'other';
    return { table, base, definitions, definition, current, layout };
  }

  private evolveCollection(schema: CollectionSchema, migrate = false): void {
    const { table, base, definitions, definition, current } =
      this.declaredLayout(schema);
    const changed = current !== undefined && current.sql !== definition;
    const markerExists =
      this.database.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${SCHEMA_TABLE}`,
      ).length > 0;
    const marker = markerExists
      ? this.database.all<{ version: number; definition: string }>(
          sql`SELECT version, definition FROM ${sql.identifier(SCHEMA_TABLE)} WHERE collection = ${schema.name}`,
        )[0]
      : undefined;
    if (
      marker &&
      ((marker.version !== 1 && marker.version !== 2 && marker.version !== 3) ||
        !current ||
        marker.definition !== current.sql)
    ) {
      throw new Error(
        `Collection ${schema.name} has unsupported or inconsistent schema metadata`,
      );
    }
    const existingIndexes = this.database.all<{ name: string; sql: string }>(
      sql`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ${schema.name} AND sql IS NOT NULL`,
    );
    const converting =
      schema.versioned === true &&
      current !== undefined &&
      !tableDefinitions(current.sql).includes('"revision" INTEGER NOT NULL');
    const addingHeads =
      schema.versioned === true &&
      current !== undefined &&
      !converting &&
      !tableDefinitions(current.sql).includes(
        '"is_head" INTEGER NOT NULL DEFAULT 0',
      );
    if (converting && !migrate)
      throw new Error(
        `Collection ${schema.name} requires explicit versioned migration`,
      );
    const expectedIndexes = this.expectedIndexes(schema);
    const undeclaredAccessPath = (index: { name: string; sql: string }) =>
      !expectedIndexes.has(index.name) && /^CREATE INDEX /i.test(index.sql);
    const retiredValueIndexes = new Set<string>();
    for (const index of existingIndexes) {
      const expected = expectedIndexes.get(index.name);
      const ownerNonUniqueDefinition =
        expected &&
        !expected.unique &&
        expected.columns.every((column) => IDENTIFIER.test(column))
          ? `CREATE INDEX ${identifier(index.name, 'index')} ON ${table} (${expected.columns.map((column) => identifier(column, 'column')).join(', ')})`
          : undefined;
      if (
        !converting &&
        expected &&
        !this.indexMatches(index.name, index.sql, expected) &&
        !(changed && index.sql === ownerNonUniqueDefinition)
      ) {
        // Explicit maintenance may rebuild an owned non-unique access path.
        // Ordinary initialization still rejects drift; uniqueness is never
        // removed implicitly, even when the desired index is non-unique.
        if (migrate && !expected.unique && /^CREATE INDEX /i.test(index.sql)) {
          this.database.run(
            sql.raw(`DROP INDEX ${identifier(index.name, 'index')}`),
          );
          retiredValueIndexes.add(index.name);
          continue;
        }
        throw new Error(
          `Collection ${schema.name} index ${index.name} has an incompatible definition`,
        );
      }
    }
    if (current && changed) {
      const previous = tableDefinitions(current.sql);
      const previousBase = converting
        ? BASE_COLUMN_DEFINITIONS
        : addingHeads
          ? base.slice(0, -1)
          : base;
      for (const [index, column] of previousBase.entries()) {
        if (previous[index] !== column) {
          throw new Error(
            `Collection ${schema.name} has an unsupported base column or constraint`,
          );
        }
      }
      for (const previousColumn of previous.slice(previousBase.length)) {
        if (
          schema.versioned &&
          previousColumn === 'PRIMARY KEY ("id", "revision")'
        )
          continue;
        const column = previousColumn.replace(/ VIRTUAL$/, ' STORED');
        const name =
          /^"([A-Za-z_][A-Za-z0-9_]*)" (TEXT|REAL) GENERATED ALWAYS AS \(/.exec(
            column,
          );
        if (!name || !column.endsWith(' STORED')) {
          throw new Error(
            `Collection ${schema.name} has an unsupported column or constraint`,
          );
        }
        if (converting) continue;
        const desired = definitions.find((item) =>
          item.startsWith(`"${name[1]}" `),
        );
        // The declaration-based layout indexes JSON directly. Retire only the
        // old, mechanically derived value column when its path is still indexed;
        // authoritative JSON, CAS, and independently owned constraints survive.
        if (!desired) {
          const numericBranches =
            name[2] === 'REAL'
              ? column.match(
                  /WHEN "type" = '(?:[^']|'')*' THEN json_extract\("data", '\$\.[A-Za-z_][A-Za-z0-9_]*'\)/g,
                )
              : null;
          let replacementField: string | undefined;
          for (const index of expectedIndexes.values()) {
            for (const expression of index.expressions ?? []) {
              const field =
                /^json_extract\(data, '\$\.([A-Za-z_][A-Za-z0-9_]*)'\)$/.exec(
                  expression,
                )?.[1];
              if (
                field !== undefined &&
                name[1] === `val_${field.toLowerCase()}` &&
                (column ===
                  `"${name[1]}" TEXT GENERATED ALWAYS AS (json_extract("data", '$.${field}')) STORED` ||
                  (numericBranches !== null &&
                    column ===
                      `"${name[1]}" REAL GENERATED ALWAYS AS (CASE ${numericBranches.join(' ')} END) STORED` &&
                    numericBranches.every((branch) =>
                      branch.endsWith(
                        `THEN json_extract("data", '$.${field}')`,
                      ),
                    )))
              ) {
                replacementField = field;
                break;
              }
            }
            if (replacementField !== undefined) break;
          }
          if (replacementField !== undefined) {
            const legacyIndexName = `${schema.name}_${name[1]}_idx`;
            const legacyIndex = existingIndexes.find(
              (index) => index.name === legacyIndexName,
            );
            const legacyDefinition = `CREATE INDEX ${identifier(legacyIndexName, 'index')} ON ${table} ("type", "${name[1]}")`;
            if (
              legacyIndex !== undefined &&
              legacyIndex.sql !== legacyDefinition
            ) {
              throw new Error(
                `Collection ${schema.name} has an incompatible legacy value index ${legacyIndexName}`,
              );
            }
            retiredValueIndexes.add(legacyIndexName);
            continue;
          }
        }
        if (
          !desired ||
          !desired.startsWith(`"${name[1]}" ${name[2]} GENERATED ALWAYS AS (`)
        ) {
          throw new Error(
            `Collection ${schema.name} would remove or retype column ${name[1]}`,
          );
        }
        if (column !== desired) {
          const branches = column.match(
            /WHEN "type" = '(?:[^']|'')*' THEN (?:json_extract\("data", '\$\.[A-Za-z_][A-Za-z0-9_]*'\)|"[A-Za-z_][A-Za-z0-9_]*")/g,
          );
          const prefix = `"${name[1]}" ${name[2]} GENERATED ALWAYS AS (CASE `;
          if (
            !branches ||
            column !== `${prefix}${branches.join(' ')} END) STORED` ||
            !desired.startsWith(prefix) ||
            branches.some((branch) => !desired.includes(`${branch} `))
          ) {
            throw new Error(
              `Collection ${schema.name} would change an existing generated-column binding`,
            );
          }
        }
      }
      // DROP TABLE can fire FK actions or discard triggers. These objects are
      // outside the collection grammar and require an explicit migration.
      const dependencies = this.database.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE (type = 'trigger' AND tbl_name = ${schema.name}) OR type = 'view'`,
      );
      if (dependencies.length > 0) {
        throw new Error(
          `Collection ${schema.name} has unsupported triggers or views`,
        );
      }
      const tables = this.database.all<{ name: string }>(
        sql`SELECT name FROM sqlite_master WHERE type = 'table' AND lower(name) NOT GLOB '_cf_*'`,
      );
      for (const other of tables) {
        const foreignKeys = this.database.all<{ table: string }>(
          sql`SELECT "table" FROM pragma_foreign_key_list(${other.name})`,
        );
        if (
          foreignKeys.some(
            (key) => other.name === schema.name || key.table === schema.name,
          )
        ) {
          throw new Error(
            `Collection ${schema.name} has unsupported foreign keys`,
          );
        }
      }
    }
    // All schema compatibility checks precede mutation. The surrounding
    // transaction also rolls back late failures (notably UNIQUE conflicts).
    if (!current) {
      this.database.run(sql.raw(definition));
    } else if (changed) {
      // Copying a table writes every row and every index entry again, billed
      // even when it rolls back, and on activation every request would retry it.
      // Ordinary evolution never does it; an operator runs `rebuildCollection`.
      if (!migrate) {
        const rows =
          this.database.all<{ rows: number }>(
            sql.raw(`SELECT COUNT(*) AS "rows" FROM ${table}`),
          )[0]?.rows ?? 0;
        if (rows > 0) {
          const entries = existingIndexes.length + 1;
          throw new Error(
            `Collection ${schema.name} needs a full table copy to change its columns: ${rows} rows, up to ${rows * entries} rows written. It is never done implicitly; run rebuildCollection as maintenance.`,
          );
        }
      }
      const replacement = identifier(
        `_dal_rebuild_${schema.name}`,
        'replacement',
      );
      this.database.run(
        sql.raw(`CREATE TABLE ${replacement} (${definitions.join(', ')})`),
      );
      const columns =
        '"id", "type", "version", "created", "modified", "deleted", "data", "cas"';
      const versionColumns = schema.versioned
        ? ', "revision", "branch", "purged", "is_head"'
        : '';
      const versionValues = converting
        ? `, ${nextRevision(this.database)}, NULL, 0, 1`
        : addingHeads
          ? `, "revision", "branch", "purged", CASE WHEN retained."branch" IS NULL AND NOT EXISTS (SELECT 1 FROM ${table} AS newer WHERE newer."id" = retained."id" AND newer."branch" IS NULL AND newer."revision" > retained."revision") THEN 1 ELSE 0 END`
          : versionColumns;
      this.database.run(
        sql.raw(
          `INSERT INTO ${replacement} (${columns}${versionColumns}) SELECT ${columns}${versionValues} FROM ${table} AS retained`,
        ),
      );
      this.database.run(sql.raw(`DROP TABLE ${table}`));
      this.database.run(
        sql.raw(`ALTER TABLE ${replacement} RENAME TO ${table}`),
      );
      if (!converting)
        for (const index of existingIndexes) {
          if (
            !retiredValueIndexes.has(index.name) &&
            !retiredBaseIndex(schema.name, index.name) &&
            !retiredPartitionIndexes(schema).has(index.name) &&
            !undeclaredAccessPath(index)
          )
            this.database.run(sql.raw(index.sql));
        }
    }
    // Earlier framework defaults, superseded by `type_version_created_idx`,
    // and any non-unique access path the declarations no longer include.
    // Dropping an index frees pages and writes no rows. Uniqueness is never
    // removed implicitly.
    for (const index of existingIndexes)
      if (
        (retiredBaseIndex(schema.name, index.name) ||
          retiredPartitionIndexes(schema).has(index.name) ||
          undeclaredAccessPath(index)) &&
        !expectedIndexes.has(index.name)
      )
        this.database.run(
          sql.raw(`DROP INDEX IF EXISTS ${identifier(index.name, 'index')}`),
        );
    for (const [name, index] of expectedIndexes) {
      if (index.columns.length === 0) {
        throw new Error(
          `Index for collection ${schema.name} must declare fields`,
        );
      }
      this.database.run(sql.raw(indexDefinitionSql(table, name, index)));
    }
    this.database.run(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS ${identifier(SCHEMA_TABLE, 'schema metadata')} ("collection" TEXT PRIMARY KEY NOT NULL, "version" INTEGER NOT NULL, "definition" TEXT NOT NULL)`,
      ),
    );
    this.recordSchemaDefinition(schema);
  }

  /** SQLite rewrites the CREATE header on RENAME and DROP COLUMN; record its actual spelling. */
  private recordSchemaDefinition(schema: CollectionSchema): void {
    this.database.run(
      sql.raw(
        `CREATE TABLE IF NOT EXISTS ${identifier(SCHEMA_TABLE, 'schema metadata')} ("collection" TEXT PRIMARY KEY NOT NULL, "version" INTEGER NOT NULL, "definition" TEXT NOT NULL)`,
      ),
    );
    this.database.run(
      sql`INSERT INTO ${sql.identifier(SCHEMA_TABLE)} ("collection", "version", "definition")
          SELECT ${schema.name}, ${schema.versioned ? 3 : 1}, sql FROM sqlite_master WHERE type = 'table' AND name = ${schema.name}
          ON CONFLICT("collection") DO UPDATE SET "version" = excluded."version", "definition" = excluded."definition"`,
    );
  }

  private validateCollection(
    logger: Logger,
    schema: CollectionSchema,
    options: EnsureCollectionOptions,
  ): void {
    const table = identifier(schema.name, 'collection');

    const tableRows = this.database.all<{ name: string }>(
      sql`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ${schema.name}`,
    );
    const mismatches: string[] = [];
    if (tableRows.length === 0) mismatches.push('table is missing');
    else {
      const columns = this.database.all<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
        hidden: number;
      }>(sql.raw(`PRAGMA table_xinfo(${table})`));
      const actual = new Map(columns.map((column) => [column.name, column]));
      const expected = new Map<
        string,
        {
          type: 'TEXT' | 'INTEGER' | 'REAL';
          notnull: number;
          defaultValue: string | null;
          primaryKey: number;
          hidden: number;
        }
      >([
        [
          'id',
          {
            type: 'TEXT',
            notnull: 1,
            defaultValue: null,
            primaryKey: 1,
            hidden: 0,
          },
        ],
        [
          'type',
          {
            type: 'TEXT',
            notnull: 1,
            defaultValue: null,
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'version',
          {
            type: 'INTEGER',
            notnull: 1,
            defaultValue: '0',
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'created',
          {
            type: 'TEXT',
            notnull: 1,
            defaultValue: null,
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'modified',
          {
            type: 'TEXT',
            notnull: 1,
            defaultValue: null,
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'deleted',
          {
            type: 'TEXT',
            notnull: 0,
            defaultValue: null,
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'data',
          {
            type: 'TEXT',
            notnull: 1,
            defaultValue: null,
            primaryKey: 0,
            hidden: 0,
          },
        ],
        [
          'cas',
          {
            type: 'INTEGER',
            notnull: 1,
            defaultValue: '1',
            primaryKey: 0,
            hidden: 0,
          },
        ],
      ]);
      if (schema.versioned) {
        expected.set('revision', {
          type: 'INTEGER',
          notnull: 1,
          defaultValue: null,
          primaryKey: 2,
          hidden: 0,
        });
        expected.set('branch', {
          type: 'TEXT',
          notnull: 0,
          defaultValue: null,
          primaryKey: 0,
          hidden: 0,
        });
        expected.set('purged', {
          type: 'INTEGER',
          notnull: 1,
          defaultValue: '0',
          primaryKey: 0,
          hidden: 0,
        });
        expected.set('is_head', {
          type: 'INTEGER',
          notnull: 1,
          defaultValue: '0',
          primaryKey: 0,
          hidden: 0,
        });
      }
      for (const partition of this.partitionNames(schema)) {
        expected.set(`part_${partition}`, {
          type: 'TEXT',
          notnull: 0,
          defaultValue: null,
          primaryKey: 0,
          hidden: 3,
        });
      }
      for (const field of this.valueIndexFields(schema)) {
        expected.set(`val_${field.toLowerCase()}`, {
          type: 'TEXT',
          notnull: 0,
          defaultValue: null,
          primaryKey: 0,
          hidden: 3,
        });
      }
      for (const field of this.numericIndexFields(schema)) {
        expected.set(`val_${field.toLowerCase()}`, {
          type: 'REAL',
          notnull: 0,
          defaultValue: null,
          primaryKey: 0,
          hidden: 3,
        });
      }
      for (const field of this.arrayIndexFields(schema)) {
        expected.set(`arr_${field.toLowerCase()}`, {
          type: 'TEXT',
          notnull: 0,
          defaultValue: null,
          primaryKey: 0,
          hidden: 3,
        });
      }
      for (const [name, definition] of expected) {
        const column = actual.get(name);
        if (!column) {
          mismatches.push(`column ${name} is missing`);
          continue;
        }
        if (
          column.type.toUpperCase() !== definition.type ||
          column.notnull !== definition.notnull ||
          column.dflt_value !== definition.defaultValue ||
          column.pk !== definition.primaryKey ||
          (column.hidden !== definition.hidden &&
            !(definition.hidden === 3 && column.hidden === 2))
        ) {
          mismatches.push(`column ${name} has an incompatible definition`);
        }
      }
    }
    const indexes = this.database.all<{ name: string; sql: string }>(
      sql`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ${schema.name} AND sql IS NOT NULL`,
    );
    const actualIndexes = new Map(
      indexes.map((indexRow) => [indexRow.name, indexRow.sql]),
    );
    for (const [name, expected] of this.expectedIndexes(schema)) {
      const definition = actualIndexes.get(name);
      if (!definition) {
        mismatches.push(`index ${name} is missing`);
        continue;
      }
      if (!this.indexMatches(name, definition, expected)) {
        mismatches.push(`index ${name} has an incompatible definition`);
      }
    }
    if (mismatches.length > 0) {
      const message = `Collection ${schema.name} schema mismatch: ${mismatches.join('; ')}`;
      if (options.strict) throw new Error(message);
      logger.warn(message, { collection: schema.name, mismatches });
    } else logger.info('Collection validated', { collection: schema.name });
  }

  private indexMatches(
    name: string,
    definition: string,
    expected: ExpectedIndex,
  ): boolean {
    if (/^CREATE\s+UNIQUE\s+INDEX\b/i.test(definition) !== expected.unique)
      return false;
    const where = /\sWHERE\s/i.exec(definition);
    const actualWhere =
      where === null
        ? undefined
        : definition.slice(where.index + where[0].length).trim();
    if (actualWhere !== expected.where) return false;
    if (expected.expressions !== undefined) {
      return definition.includes(`(${expected.expressions.join(', ')})`);
    }
    const columns = this.database
      .all<{ name: string | null; seqno: number }>(
        sql.raw(`PRAGMA index_info(${identifier(name, 'index')})`),
      )
      .sort((left, right) => left.seqno - right.seqno)
      .map((column) => column.name);
    return (
      columns.length === expected.columns.length &&
      columns.every((column, index) => column === expected.columns[index])
    );
  }

  async ensureIndex(
    _logger: Logger,
    collection: string,
    indexConfig: IndexConfig,
    typeFilter?: string,
    schemaOverride?: CollectionSchema,
  ): Promise<void> {
    if (this.options.schemaManagement === 'external') return;
    this.requireDirectAccess();
    const table = identifier(collection, 'collection');
    const fields = indexConfig.physicalFields ?? indexConfig.fields;
    if (fields.length === 0) {
      throw new Error(`Index for collection ${collection} must declare fields`);
    }
    const schema = schemaOverride ?? this.schemas.get(collection);
    const columns = this.indexExpressions(schema, indexConfig);
    const name =
      indexConfig.name ?? `${collection}_${indexConfig.fields.join('_')}_idx`;
    const unique =
      indexConfig.unique && schema?.versioned !== true ? 'UNIQUE ' : '';
    const scope = typeFilter ?? indexConfig.typeFilter;
    const conditions = [
      ...(scope === undefined
        ? []
        : [`"type" = '${scope.replaceAll("'", "''")}'`]),
      ...(indexConfig.unique && indexConfig.uniquenessScope === 'liveRecords'
        ? ['"deleted" IS NULL']
        : []),
    ];
    const where =
      conditions.length === 0 ? '' : ` WHERE ${conditions.join(' AND ')}`;
    this.database.run(
      sql.raw(
        `CREATE ${unique}INDEX IF NOT EXISTS ${identifier(name, 'index')} ON ${table} (${columns.join(', ')})${where}`,
      ),
    );
  }

  private validateSchemaIdentifiers(schema: CollectionSchema): void {
    identifier(schema.name, 'collection');
    for (const dal of schema.dals ?? []) {
      for (const field of [
        ...(dal.valueIndexes ?? []),
        ...(dal.numericIndexes ?? []),
        ...(dal.arrayIndexes ?? []),
      ])
        identifier(field, 'field');
      for (const [name, indexes] of Object.entries(dal.indexes ?? {})) {
        identifier(name, 'index');
        for (const field of indexes.fields) {
          if (indexes.kind === 'value') scalarPathSegments(field);
          else identifier(field, 'field');
        }
      }
      for (const partition of dal.partitions ?? []) {
        identifier(partition.name, 'partition');
        scalarPathSegments(partition.valueField);
      }
    }
    for (const indexConfig of schema.indexes ?? []) {
      if (indexConfig.name) identifier(indexConfig.name, 'index');
      for (const field of indexConfig.fields) {
        if (indexConfig.kind === 'value') scalarPathSegments(field);
        else identifier(field, 'field');
      }
      for (const field of indexConfig.physicalFields ?? [])
        identifier(field, 'column');
    }
    const emitted = new Map<
      string,
      { field: string; kind: 'value' | 'numeric' | 'array' }
    >();
    for (const dal of schema.dals ?? []) {
      for (const [kind, fields] of [
        ['value', dal.valueIndexes ?? []],
        ['numeric', dal.numericIndexes ?? []],
        ['array', dal.arrayIndexes ?? []],
      ] as const) {
        for (const field of fields) {
          const columnName = `${kind === 'array' ? 'arr' : 'val'}_${field.toLowerCase()}`;
          const previous = emitted.get(columnName);
          if (
            previous &&
            (previous.field !== field || previous.kind !== kind)
          ) {
            throw new Error(
              `Collection ${schema.name} index declarations ${previous.kind}:${previous.field} and ${kind}:${field} both emit ${columnName}`,
            );
          }
          emitted.set(columnName, { field, kind });
        }
      }
    }
  }

  private valueIndexFields(schema: CollectionSchema | undefined): Set<string> {
    return new Set(
      (schema?.dals ?? []).flatMap((dal) => dal.valueIndexes ?? []),
    );
  }

  private numericIndexFields(
    schema: CollectionSchema | undefined,
  ): Set<string> {
    return new Set(
      (schema?.dals ?? []).flatMap((dal) => dal.numericIndexes ?? []),
    );
  }
  /** Generated array columns: legacy models only; declared arrays have none. */
  private arrayIndexFields(schema: CollectionSchema | undefined): Set<string> {
    return new Set(
      (schema?.dals ?? [])
        .filter((dal) => dal.indexes === undefined)
        .flatMap((dal) => dal.arrayIndexes ?? []),
    );
  }
  /** Generated partition columns: legacy models only, unless recognising an old table. */
  private partitionNames(
    schema: CollectionSchema,
    withDeclared = false,
  ): Set<string> {
    return new Set(
      (schema.dals ?? [])
        .filter((dal) => withDeclared || dal.indexes === undefined)
        .flatMap((dal) =>
          (dal.partitions ?? []).map((partition) => partition.name),
        ),
    );
  }

  private indexColumn(
    schema: CollectionSchema | undefined,
    field: string,
  ): string {
    identifier(field, 'field');
    if (Object.hasOwn(BASE_FIELDS, field)) return field;
    if (this.arrayIndexFields(schema).has(field)) {
      return `arr_${field.toLowerCase()}`;
    }
    if (
      this.valueIndexFields(schema).has(field) ||
      this.numericIndexFields(schema).has(field)
    ) {
      return `val_${field.toLowerCase()}`;
    }
    throw new Error(`Collection index field ${field} has no physical column`);
  }

  private indexExpressions(
    schema: CollectionSchema | undefined,
    config: IndexConfig,
  ): string[] {
    return (config.physicalFields ?? config.fields).map((field) => {
      if (config.physicalFields !== undefined)
        return identifier(field, 'column');
      const expression =
        config.kind === 'value' && !Object.hasOwn(BASE_FIELDS, field)
          ? (scalarPathSegments(field), `json_extract(data, '$.${field}')`)
          : identifier(this.indexColumn(schema, field), 'column');
      return config.presence === field ? `(${expression} IS NULL)` : expression;
    });
  }

  private expectedIndexes(
    schema: CollectionSchema,
  ): Map<string, ExpectedIndex> {
    // The one framework default: every typed read narrows `type` and `version`,
    // and `created` orders model listings. Anything else is declared per model.
    const indexes = new Map<string, ExpectedIndex>([
      [
        `${schema.name}_type_version_created_idx`,
        { columns: ['type', 'version', 'created'], unique: false },
      ],
    ]);
    if (schema.versioned) {
      indexes.set(`${schema.name}_identity_revision_idx`, {
        columns: ['id', 'branch', 'revision'],
        unique: false,
      });
      indexes.set(`${schema.name}_branch_revision_idx`, {
        columns: ['branch', 'revision'],
        unique: false,
      });
    }
    const legacyPartitions = new Set(
      (schema.dals ?? []).flatMap((dal) =>
        dal.indexes === undefined
          ? (dal.partitions ?? []).map((partition) => partition.name)
          : [],
      ),
    );
    for (const partition of legacyPartitions) {
      indexes.set(`${schema.name}_part_${partition}_idx`, {
        columns: ['type', `part_${partition}`],
        unique: false,
      });
    }
    for (const field of new Set([
      ...this.valueIndexFields(schema),
      ...this.numericIndexFields(schema),
    ])) {
      indexes.set(`${schema.name}_val_${field.toLowerCase()}_idx`, {
        columns: ['type', `val_${field.toLowerCase()}`],
        unique: false,
      });
    }
    // A B-tree over a whole JSON array cannot find rows containing one element;
    // declared arrays refine rows a scalar path selected, with no index of their own.
    if (!(schema.dals ?? []).some((dal) => dal.indexes !== undefined))
      for (const field of this.arrayIndexFields(schema)) {
        indexes.set(`${schema.name}_arr_${field.toLowerCase()}_idx`, {
          columns: ['type', `arr_${field.toLowerCase()}`],
          unique: false,
        });
      }
    for (const partition of schema.partitionIndexes ?? []) {
      indexes.set(partition.name, {
        columns: [
          ...(partition.members[0]?.fields ?? []).map(
            (_, slot) => `partition_key_${slot}`,
          ),
          'created',
          'id',
        ],
        expressions: [
          ...(partition.members[0]?.fields ?? []).map(
            (_, slot) => `(${sqlitePartitionKey(partition, slot)})`,
          ),
          '"created"',
          '"id"',
        ],
        unique: false,
        where: `"type" IN (${partitionMembersSql(partition)})`,
      });
    }
    for (const indexConfig of schema.indexes ?? []) {
      const name =
        indexConfig.name ??
        `${schema.name}_${indexConfig.fields.join('_')}_idx`;
      const conditions = [
        ...(indexConfig.typeFilter === undefined
          ? []
          : [`"type" = '${indexConfig.typeFilter.replaceAll("'", "''")}'`]),
        ...(indexConfig.unique && indexConfig.uniquenessScope === 'liveRecords'
          ? ['"deleted" IS NULL']
          : []),
      ];
      indexes.set(name, {
        columns: [...indexConfig.fields],
        expressions: this.indexExpressions(schema, indexConfig),
        unique: schema.versioned !== true && indexConfig.unique === true,
        ...(conditions.length === 0 ? {} : { where: conditions.join(' AND ') }),
      });
    }
    for (const dal of schema.dals ?? []) {
      for (const [name, index] of Object.entries(dal.indexes ?? {})) {
        if (index.kind !== 'value' || schema.indexes !== undefined) continue;
        const config: IndexConfig = {
          name: `${schema.name}_${dal.type}_${name}`,
          kind: 'value',
          fields: [...index.fields],
          ...(index.presence === undefined ? {} : { presence: index.presence }),
          unique: index.unique,
          uniquenessScope: index.uniquenessScope,
          typeFilter: dal.type,
        };
        indexes.set(config.name ?? name, {
          columns: config.fields,
          expressions: this.indexExpressions(schema, config),
          unique: schema.versioned !== true && config.unique === true,
          where: `"type" = '${dal.type.replaceAll("'", "''")}'${config.unique && config.uniquenessScope === 'liveRecords' ? ' AND "deleted" IS NULL' : ''}`,
        });
      }
    }
    if (schema.versioned) {
      // Keep historical indexes for pinned views; main scans use head-only
      // counterparts so an empty result cannot scan every superseded revision.
      const entries = indexes.entries();
      const count = indexes.size;
      for (let position = 0; position < count; position++) {
        const entry = entries.next();
        if (entry.done) break;
        const [name, index] = entry.value;
        if (
          index.columns.includes('revision') ||
          index.columns.includes('branch')
        )
          continue;
        const headName = `${name}_head`;
        if (indexes.has(headName))
          throw new Error(
            `Collection ${schema.name} has a reserved head index name: ${headName}`,
          );
        // Main reads require `is_head = 1 AND purged = 0`: with both in the
        // partial condition, the planner answers visibility from the index
        // and never visits the row for it (a covering read where the index
        // also holds the selected columns).
        indexes.set(headName, {
          ...index,
          where: `${index.where ? `${index.where} AND ` : ''}"is_head" = 1 AND "purged" = 0`,
        });
      }
      indexes.set(`${schema.name}_head_id_idx`, {
        columns: ['id'],
        unique: true,
        where: '"is_head" = 1',
      });
    }
    return indexes;
  }
  /**
   * Generated columns for legacy (undeclared) models. `withDeclared` adds the
   * partition and array columns declared models used to store, to recognise a
   * table that has not been rebuilt yet.
   */
  private generatedColumnDefinitions(
    schema: CollectionSchema,
    withDeclared = false,
  ): string[] {
    const definitions: string[] = [];
    const dals = (schema.dals ?? []).filter(
      (dal) => withDeclared || dal.indexes === undefined,
    );
    for (const partition of this.partitionNames(schema, withDeclared)) {
      const branches: string[] = [];
      for (const dal of dals) {
        const mapping = dal.partitions?.find((item) => item.name === partition);
        if (!mapping) continue;
        const expression = Object.hasOwn(BASE_FIELDS, mapping.valueField)
          ? identifier(mapping.valueField, 'column')
          : `json_extract("data", '$.${mapping.valueField}')`;
        branches.push(
          `WHEN "type" = '${dal.type.replaceAll("'", "''")}' THEN ${expression}`,
        );
      }
      const expression =
        branches.length > 0 ? `(CASE ${branches.join(' ')} END)` : '(NULL)';
      definitions.push(
        `${identifier(`part_${partition}`, 'column')} TEXT GENERATED ALWAYS AS ${expression} STORED`,
      );
    }
    const numeric = this.numericIndexFields(schema);
    for (const field of this.valueIndexFields(schema)) {
      if (numeric.has(field))
        throw new Error(
          `Collection ${schema.name} field ${field} cannot be both a valueIndex and numericIndex`,
        );
      definitions.push(
        `${identifier(`val_${field.toLowerCase()}`, 'column')} TEXT GENERATED ALWAYS AS (json_extract("data", '$.${field}')) STORED`,
      );
    }
    for (const field of numeric) {
      const types = (schema.dals ?? []).filter((dal) =>
        dal.numericIndexes?.includes(field),
      );
      const branches = types.map(
        (dal) =>
          `WHEN "type" = '${dal.type.replaceAll("'", "''")}' THEN json_extract("data", '$.${field}')`,
      );
      definitions.push(
        `${identifier(`val_${field.toLowerCase()}`, 'column')} REAL GENERATED ALWAYS AS (CASE ${branches.join(' ')} END) STORED`,
      );
    }
    for (const field of new Set(
      dals.flatMap((dal) => dal.arrayIndexes ?? []),
    )) {
      definitions.push(
        `${identifier(`arr_${field.toLowerCase()}`, 'column')} TEXT GENERATED ALWAYS AS (json_extract("data", '$.${field}')) STORED`,
      );
    }
    return definitions;
  }

  async findByPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    value: string,
    types?: string[],
    options: Omit<FindOptions<T>, 'filter'> = {},
  ): Promise<DbResult<T[]>> {
    return this.execute(logger, 'findByPartition', (store) =>
      store
        .findByPartition<T>(collection, partition, value, types, {
          ...options,
          limit: options.limit ?? 1000,
        })
        .map((row) => decodeRow<T>(row)),
    );
  }

  async listDistinctPartitionValues(
    logger: Logger,
    collection: string,
    partition: string,
    options: { types?: string[] } = {},
  ): Promise<DbResult<string[]>> {
    return this.execute(logger, 'listDistinctPartitionValues', (store) =>
      store.distinctPartitionValues(collection, partition, options.types),
    );
  }
  /**
   * Explicit maintenance: copy a collection's table into its declared layout.
   * Writes every row and index entry again (billed per row on Durable Objects);
   * run deliberately with a measured estimate, never on request traffic.
   */
  async rebuildCollection(
    logger: Logger,
    schema: CollectionSchema,
  ): Promise<DbResult<void>> {
    try {
      this.requireDirectAccess();
      this.validateSchemaIdentifiers(schema);
      this.storage.transactionSync(() =>
        this.maintainSchema(() => {
          this.ensureCasAllocator();
          if (schema.versioned) this.ensureVersionedMetadata();
          this.evolveCollection(schema, true);
          this.validateCollection(logger, schema, { strict: true });
          this.ensureTextIndexes(schema, true, true);
        }),
      );
      this.schemas.set(schema.name, schema);
      return ok({ value: undefined });
    } catch (error) {
      logger.warn('Collection rebuild failed', { error });
      return err(queryError('collection rebuild failed', error));
    }
  }

  /**
   * Index work for startup, one step per transaction: rebuilds each existing
   * non-unique index whose declared definition changed (a head index gaining
   * `purged = 0`, say), and builds each declared non-unique index the table
   * lacks. Between steps every index exists in its old or new form, so pinned
   * reads keep working, and a pass cut short resumes on the next start.
   * Ordinary initialization refuses a changed definition; this is the
   * Durable Object counterpart of PostgreSQL's online `replace-index`.
   *
   * On a versioned table, `purgeSuperseded` first removes superseded
   * revisions of each id prefix, in batches of `purgeBatch` (one transaction
   * each, from the identity index alone), so the index work after it reads
   * head rows only. A table not in its declared layout, or with nothing to
   * purge or build, is left as it is and the result is `undefined`.
   */
  async evolveIndexes(
    logger: Logger,
    schema: CollectionSchema,
    options: {
      readonly purgeSuperseded?: readonly string[];
      readonly purgeBatch?: number;
    } = {},
  ): Promise<DbResult<IndexEvolution | undefined>> {
    try {
      this.requireDirectAccess();
      this.validateSchemaIdentifiers(schema);
      const declared = this.declaredLayout(schema);
      if (declared.layout !== 'current') return ok({ value: undefined });
      const existingIndexes = () =>
        this.database.all<{ name: string; sql: string }>(
          sql`SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ${schema.name} AND sql IS NOT NULL`,
        );
      // Non-unique indexes to rebuild (changed) or build (missing). Missing
      // unique indexes stay with `initialize`, which reports their conflicts.
      const pendingIndexes = () => {
        const expected = this.expectedIndexes(schema);
        const existing = existingIndexes();
        const present = new Set(existing.map((index) => index.name));
        return [
          ...existing.flatMap((index) => {
            const wanted = expected.get(index.name);
            return wanted !== undefined &&
              !wanted.unique &&
              /^CREATE INDEX /i.test(index.sql) &&
              !this.indexMatches(index.name, index.sql, wanted)
              ? [{ name: index.name, wanted, existing: true }]
              : [];
          }),
          ...[...expected].flatMap(([name, wanted]) =>
            !present.has(name) && !wanted.unique
              ? [{ name, wanted, existing: false }]
              : [],
          ),
        ];
      };
      const identityIndex = `${schema.name}_identity_revision_idx`;
      const purges =
        schema.versioned === true &&
        existingIndexes().some((index) => index.name === identityIndex)
          ? (options.purgeSuperseded ?? [])
          : [];
      const steps: IndexEvolution['steps'][number][] = [];
      const step = (work: () => void) =>
        this.storage.transactionSync(() => this.maintainSchema(work));
      // Superseded revisions go first: every index the steps below build
      // then reads head rows only.
      const batch = Math.max(1, options.purgeBatch ?? 100);
      for (const prefix of purges)
        for (;;) {
          let removed = 0;
          step(() => {
            removed = this.purgeSupersededBatch(schema, prefix, batch, false);
          });
          if (removed > 0)
            steps.push({
              step: `purge superseded ${prefix} revisions`,
              rows: removed,
            });
          if (removed < batch) break;
        }
      const table = declared.table;
      for (const { name, wanted, existing } of pendingIndexes()) {
        step(() => {
          if (existing)
            this.database.run(
              sql.raw(`DROP INDEX ${identifier(name, 'index')}`),
            );
          this.database.run(sql.raw(indexDefinitionSql(table, name, wanted)));
        });
        steps.push({ step: `${existing ? 'rebuild' : 'build'} index ${name}` });
      }
      if (steps.length === 0) return ok({ value: undefined });
      const evolution: IndexEvolution = { collection: schema.name, steps };
      logger.info('Collection indexes evolved', evolution);
      return ok({ value: evolution });
    } catch (error) {
      logger.warn('Collection index evolution failed', { error });
      return err(queryError('index evolution failed', error));
    }
  }

  /**
   * What each collection stores, by model type and stored version: rows, head
   * rows, and payload bytes. Reads every row's payload once and writes nothing; it is
   * maintenance work, not charged to a request's read budget, so call it only
   * from operator paths.
   */
  async storageReport(
    logger: Logger,
    schemas: readonly CollectionSchema[],
  ): Promise<DbResult<StorageReport>> {
    try {
      this.requireDirectAccess();
      const collections = schemas.map((schema): CollectionStorage => {
        this.validateSchemaIdentifiers(schema);
        const { layout } = this.declaredLayout(schema);
        if (layout === 'missing')
          return { collection: schema.name, layout, types: [] };
        const types = this.maintainSchema(() =>
          this.database.all<StoredTypeStorage>(sql`
            SELECT "type", "version", COUNT(*) AS "rows",
              ${schema.versioned ? sql`SUM("is_head")` : sql`COUNT(*)`} AS "headRows",
              COALESCE(SUM(octet_length("data")), 0) AS "payloadBytes",
              COALESCE(MAX(octet_length("data")), 0) AS "largestPayloadBytes"
            FROM ${sql.identifier(schema.name)} GROUP BY "type", "version" ORDER BY "type", "version"`),
        );
        return { collection: schema.name, layout, types };
      });
      return ok({
        value: { databaseBytes: this.storage.sql.databaseSize, collections },
      });
    } catch (error) {
      logger.warn('Storage report failed', { error });
      return err(queryError('storage report failed', error));
    }
  }

  async migrateVersionedCollection(
    logger: Logger,
    schema: CollectionSchema,
  ): Promise<DbResult<void>> {
    try {
      this.requireDirectAccess();
      if (!schema.versioned)
        throw new Error(`Collection ${schema.name} is not versioned`);
      this.validateSchemaIdentifiers(schema);
      this.storage.transactionSync(() =>
        this.maintainSchema(() => {
          this.ensureCasAllocator();
          this.ensureVersionedMetadata();
          this.evolveCollection(schema, true);
          this.validateCollection(logger, schema, { strict: true });
          this.ensureTextIndexes(schema, true, true);
          this.database
            .run(sql`INSERT INTO ${sql.identifier(CAS_ALLOCATOR_TABLE)} ("collection", "id", "cas", "created")
          SELECT ${schema.name}, "id", MAX("cas"), MIN("created") FROM ${sql.identifier(schema.name)} GROUP BY "id"
          ON CONFLICT ("collection", "id") DO UPDATE SET "cas" = MAX("cas", excluded."cas")`);
        }),
      );
      this.schemas.set(schema.name, schema);
      return ok({ value: undefined });
    } catch (error) {
      logger.warn('Versioned collection migration failed', { error });
      return err(queryError('versioned migration failed', error));
    }
  }

  /**
   * Opens a branch view once no transaction is admitted. A preview opens one
   * beside the cell's other work (a model turn's script while a request is
   * rehearsed), so it waits its turn as background upkeep does instead of
   * refusing; like upkeep it does not join the admission queue.
   */
  async openBranch(): Promise<DbResult<DalBranch>> {
    try {
      while (this.admissionTail !== undefined) await this.admissionTail;
      this.requireDirectAccess();
      return this.storage.transactionSync(() => {
        this.ensureVersionedMetadata();
        const view = {
          kind: 'branch',
          branch: crypto.randomUUID(),
          pinned: currentRevision(this.database),
        } as const;
        this.database
          .run(sql`INSERT INTO ${sql.identifier(BRANCH_TABLE)} ("branch", "pinned", "owner", "state")
          VALUES (${view.branch}, ${view.pinned}, ${this.incarnation}, 'open')`);
        return ok({ value: new DurableSqliteBranch(this, view) });
      });
    } catch (error) {
      return err(queryError('openBranch', error));
    }
  }

  async collectHistory(
    logger: Logger,
    options: { readonly batchSize?: number } = {},
  ): Promise<DbResult<{ readonly removed: number }>> {
    return this.execute(logger, 'collectHistory', () => {
      this.ensureVersionedMetadata();
      const oldest =
        this.database.all<{ pinned: number | null }>(
          sql`SELECT MIN("pinned") AS "pinned" FROM ${sql.identifier(BRANCH_TABLE)}
          WHERE "state" = 'open' AND "owner" = ${this.incarnation}`,
        )[0]?.pinned ?? currentRevision(this.database);
      const batchSize = Math.max(1, options.batchSize ?? 100);
      let removed = 0;
      for (const schema of this.schemas.values()) {
        if (!schema.versioned || removed >= batchSize) continue;
        const table = sql.identifier(schema.name);
        const rows = this.database.all<{ id: string; revision: number }>(sql`
          SELECT "r"."id", "r"."revision" FROM ${table} AS "r"
          WHERE (
            ("r"."branch" IS NOT NULL AND NOT EXISTS (
              SELECT 1 FROM ${sql.identifier(BRANCH_TABLE)} AS "b"
              WHERE "b"."branch" = "r"."branch" AND "b"."state" = 'open' AND "b"."owner" = ${this.incarnation}
            )) OR (
              "r"."branch" IS NULL AND "r"."revision" < ${oldest} AND EXISTS (
                SELECT 1 FROM ${table} AS "newer" WHERE "newer"."id" = "r"."id"
                  AND "newer"."branch" IS NULL AND "newer"."revision" > "r"."revision"
                  AND "newer"."revision" <= ${oldest}
              )
            )
            ) OR (
              "r"."branch" IS NULL AND "r"."purged" = 1 AND NOT EXISTS (
                SELECT 1 FROM ${table} AS "older" WHERE "older"."id" = "r"."id"
                  AND "older"."branch" IS NULL AND "older"."revision" < "r"."revision"
              )
          ) LIMIT ${batchSize - removed}`);
        for (const row of rows) {
          this.deleteVersion(schema, row.id, row.revision);
          removed++;
        }
      }
      const remaining = [...this.schemas.values()]
        .filter((schema) => schema.versioned)
        .map(
          (schema) =>
            sql`NOT EXISTS (SELECT 1 FROM ${sql.identifier(schema.name)} AS "r" WHERE "r"."branch" = "b"."branch")`,
        );
      if (removed < batchSize) {
        const deleted = this.database.all<{ branch: string }>(sql`
          DELETE FROM ${sql.identifier(BRANCH_TABLE)} WHERE "branch" IN (
            SELECT "b"."branch" FROM ${sql.identifier(BRANCH_TABLE)} AS "b"
            WHERE ("b"."state" = 'retired' OR "b"."owner" != ${this.incarnation})
              ${remaining.length === 0 ? sql`` : sql`AND ${sql.join(remaining, sql` AND `)}`}
            LIMIT ${batchSize - removed}
          ) RETURNING "branch"`);
        removed += deleted.length;
      }
      return { removed };
    });
  }

  /**
   * Removes superseded main-branch revisions of the identities starting with
   * `idPrefix`, up to `limit` rows. Revisions an open branch can still see
   * stay. Candidates come from the covering identity index
   * `(id, branch, revision)` alone: the row, whose payload precedes `branch`,
   * `purged` and `is_head`, is never read. Call again until it removes fewer
   * than `limit`.
   *
   * `tombstones: true` also removes identities left only as a removal
   * tombstone. That reads each lone revision's `purged` flag, past its
   * payload: use it only for ranges of small rows.
   */
  async purgeSupersededRevisions(
    logger: Logger,
    collection: string,
    options: {
      readonly idPrefix: string;
      readonly limit?: number;
      readonly tombstones?: boolean;
    },
  ): Promise<DbResult<{ readonly removed: number }>> {
    return this.queued(logger, 'purgeSupersededRevisions', () => {
      const schema = this.schemas.get(collection);
      if (schema?.versioned !== true)
        throw new Error(`Collection ${collection} is not versioned`);
      return {
        removed: this.purgeSupersededBatch(
          schema,
          options.idPrefix,
          Math.max(1, options.limit ?? 500),
          options.tombstones === true,
        ),
      };
    });
  }

  /** One batch of `purgeSupersededRevisions`, in the caller's transaction. */
  private purgeSupersededBatch(
    schema: CollectionSchema,
    idPrefix: string,
    limit: number,
    tombstones: boolean,
  ): number {
    this.ensureVersionedMetadata();
    const oldest =
      this.database.all<{ pinned: number | null }>(
        sql`SELECT MIN("pinned") AS "pinned" FROM ${sql.identifier(BRANCH_TABLE)}
        WHERE "state" = 'open' AND "owner" = ${this.incarnation}`,
      )[0]?.pinned ?? currentRevision(this.database);
    const table = sql.identifier(schema.name);
    const index = sql.identifier(`${schema.name}_identity_revision_idx`);
    // The prefix as a key range: `id >= prefix AND id < prefix + U+FFFF`.
    const from = idPrefix;
    const to = `${idPrefix}\uffff`;
    const superseded = this.database.all<{
      id: string;
      revision: number;
    }>(sql`
      SELECT "r"."id", "r"."revision" FROM ${table} AS "r" INDEXED BY ${index}
      WHERE "r"."id" >= ${from} AND "r"."id" < ${to}
        AND "r"."branch" IS NULL AND "r"."revision" < ${oldest}
        AND EXISTS (
          SELECT 1 FROM ${table} AS "newer" INDEXED BY ${index}
          WHERE "newer"."id" = "r"."id" AND "newer"."branch" IS NULL
            AND "newer"."revision" > "r"."revision" AND "newer"."revision" <= ${oldest}
        )
      LIMIT ${limit}`);
    for (const row of superseded)
      this.deleteVersion(schema, row.id, row.revision);
    let removed = superseded.length;
    if (removed < limit && tombstones) {
      // A lone remaining revision is removable when it is a tombstone. The
      // index answers "lone" first; only those rows are looked up, for
      // their `purged` flag. A tombstone's payload is `{}`.
      const lone = this.database.all<{
        id: string;
        revision: number;
      }>(sql`
        SELECT "r"."id", "r"."revision" FROM ${table} AS "r" INDEXED BY ${index}
        WHERE "r"."id" >= ${from} AND "r"."id" < ${to}
          AND "r"."branch" IS NULL AND "r"."revision" <= ${oldest}
          AND NOT EXISTS (
            SELECT 1 FROM ${table} AS "other" INDEXED BY ${index}
            WHERE "other"."id" = "r"."id" AND "other"."revision" != "r"."revision"
          )
          AND "r"."purged" = 1
        LIMIT ${limit - removed}`);
      for (const row of lone) this.deleteVersion(schema, row.id, row.revision);
      removed += lone.length;
    }
    return removed;
  }

  private deleteVersion(
    schema: CollectionSchema,
    id: string,
    revision: number,
  ): void {
    for (const declaration of textIndexes(schema)) {
      this.database
        .run(sql`DELETE FROM ${sql.raw(textIndexTable(schema.name, declaration))}
        WHERE "id" = ${id} AND "revision" = ${revision}`);
    }
    this.database.run(
      sql`DELETE FROM ${sql.identifier(schema.name)} WHERE "id" = ${id} AND "revision" = ${revision}`,
    );
  }

  async finishCheckpoint(
    view: Extract<View, { kind: 'branch' }>,
    watermark: number,
    discard: boolean,
  ): Promise<void> {
    await this.exclusive(() => {
      if (!discard) return;
      for (const schema of this.schemas.values()) {
        if (!schema.versioned) continue;
        for (const declaration of textIndexes(schema)) {
          this.database
            .run(sql`DELETE FROM ${sql.raw(textIndexTable(schema.name, declaration))}
            WHERE "revision" IN (SELECT "revision" FROM ${sql.identifier(schema.name)}
              WHERE "branch" = ${view.branch} AND "revision" > ${watermark})`);
        }
        this.database.run(
          sql`DELETE FROM ${sql.identifier(schema.name)} WHERE "branch" = ${view.branch} AND "revision" > ${watermark}`,
        );
      }
    });
  }

  async retireBranch(branch: string): Promise<void> {
    await this.exclusive(() => {
      this.database.run(
        sql`UPDATE ${sql.identifier(BRANCH_TABLE)} SET "state" = 'retired' WHERE "branch" = ${branch}`,
      );
    });
  }

  private exclusive<T>(work: () => T): Promise<T> {
    return this.admitted(() => this.storage.transactionSync(work));
  }

  /** Runs `run` in its turn behind the transactions already admitted. */
  private async admitted<T>(run: () => T): Promise<T> {
    const predecessor = this.admissionTail;
    const admission = Promise.withResolvers<void>();
    this.admissionTail = admission.promise;
    try {
      if (predecessor) await predecessor;
      return run();
    } finally {
      if (this.admissionTail === admission.promise)
        this.admissionTail = undefined;
      admission.resolve();
    }
  }

  /**
   * A direct operation for background upkeep. An alarm runs beside the cell's
   * other work, so it waits until no transaction is admitted, where other
   * direct operations refuse, then runs at once and synchronously.
   *
   * It waits without joining the admission queue: a queued entry would make
   * every other direct operation refuse for as long as it waited, as if a
   * transaction were open (production 10.2.0: inbound messages failed while
   * the event stream purge waited behind the alarm coordinator's read).
   */
  private async queued<T>(
    logger: Logger,
    operation: string,
    work: (store: SqliteStore) => T,
  ): Promise<DbResult<T>> {
    while (this.admissionTail !== undefined) await this.admissionTail;
    return this.execute(logger, operation, work);
  }

  override purgeDeleted(
    logger: Logger,
    collection: string,
    type: string,
    options: PurgeDeletedOptions,
  ): Promise<DbResult<{ readonly removed: number }>> {
    return this.queued(logger, 'purgeDeleted', (store) => ({
      removed: store.purgeDeleted(collection, type, options),
    }));
  }

  async disconnect(): Promise<void> {}

  /** The host must close admission before draining, then persist outside this barrier. */
  async drainTransactions(): Promise<void> {
    const transaction = this.activeTransaction;
    if (transaction?.isActive) {
      const result = await transaction.rollback();
      if (result.isErr()) throw toThrowable(result.error);
    }
    await this.admissionTail;
  }

  async beginTransaction(options?: TransactionOptions): Promise<Transaction> {
    return this.beginViewTransaction({ kind: 'main' }, options);
  }

  async beginViewTransaction(
    view: View,
    _options?: TransactionOptions,
    onRelease?: () => void,
  ): Promise<Transaction> {
    this.options.admit?.();
    currentReadBudget()?.assertAvailable();
    const logger = this.logger?.child({
      component: 'durable-sqlite-transaction',
      transactionId: crypto.randomUUID(),
    });
    logger?.debug('Transaction admission requested');
    const predecessor = this.admissionTail;
    const admission = Promise.withResolvers<void>();
    this.admissionTail = admission.promise;
    if (predecessor !== undefined)
      await trace('sqlite.transaction.admission-wait', () => predecessor);
    logger?.debug('Transaction admission acquired');
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      this.activeTransaction = undefined;
      if (this.admissionTail === admission.promise)
        this.admissionTail = undefined;
      admission.resolve();
      onRelease?.();
    };
    try {
      this.options.admit?.();
      currentReadBudget()?.assertAvailable();
      const ready = Promise.withResolvers<DurableSqliteTransaction>();
      const underlyingTransaction = Promise.withResolvers<void>();
      const underlyingTransactionPromise = this.storage.transaction(
        async (platformTransaction) => {
          logger?.debug('Transaction callback entered');
          const transaction = new DurableSqliteTransaction(
            this.createStore(view),
            (work) => this.storage.transactionSync(work),
            platformTransaction,
            underlyingTransaction.promise,
            release,
            view.kind === 'main'
              ? this.readViewIdentity
              : `${this.readViewIdentity}:branch:${view.branch}`,
            () => {
              this.options.admit?.();
              currentReadBudget()?.assertAvailable();
            },
            logger,
          );
          try {
            ready.resolve(transaction);
            await transaction.completionPromise;
          } finally {
            logger?.debug('Transaction callback finished');
          }
        },
      );
      void underlyingTransactionPromise.then(
        () => logger?.debug('Platform transaction resolved'),
        () => logger?.debug('Platform transaction rejected'),
      );
      underlyingTransaction.resolve(underlyingTransactionPromise);
      void underlyingTransaction.promise.catch(ready.reject);
      const transaction = await trace(
        'sqlite.transaction.begin',
        () => ready.promise,
      );
      this.activeTransaction = transaction;
      try {
        this.options.admit?.();
        currentReadBudget()?.assertAvailable();
      } catch (error) {
        await transaction.rollback();
        throw error;
      }
      return transaction;
    } catch (error) {
      release();
      throw error;
    }
  }
}

class DurableSqliteTransaction extends SqliteOperations implements Transaction {
  private active = true;
  private readonly completion = Promise.withResolvers<void>();
  readonly completionPromise = this.completion.promise;

  constructor(
    private readonly store: SqliteStore,
    private readonly atomic: <T>(work: () => T) => T,
    private readonly platformTransaction: DurableSqliteTransactionHandle,
    private readonly underlyingTransactionPromise: Promise<void>,
    private readonly releaseDriver: () => void,
    readonly readViewIdentity: string,
    private readonly admit: () => void,
    private readonly logger?: Logger,
  ) {
    super();
  }

  get isActive(): boolean {
    return this.active;
  }

  protected withStore<T>(work: (store: SqliteStore) => T): T {
    if (!this.active) throw new Error('Transaction is no longer active');
    return this.atomic(() => work(this.store));
  }

  async commit(): Promise<DbResult<void, DbTransactionError>> {
    if (!this.active) return err(DALErrors.txAlreadyCompleted());
    try {
      this.admit();
    } catch (error) {
      const rollback = await this.rollback();
      return rollback.isErr()
        ? rollback
        : err(DALErrors.txCommitFailed(errorMessage(error), undefined, error));
    }
    this.active = false;
    this.logger?.debug('Transaction commit requested');
    this.completion.resolve();
    try {
      await trace(
        'sqlite.transaction.commit',
        () => this.underlyingTransactionPromise,
      );
      return ok({ value: undefined });
    } catch (error) {
      return err(
        DALErrors.txCommitFailed(errorMessage(error), undefined, error),
      );
    } finally {
      this.releaseDriver();
    }
  }

  async rollback(): Promise<DbResult<void, DbTransactionError>> {
    if (!this.active) return err(DALErrors.txAlreadyCompleted());
    this.active = false;
    this.logger?.debug('Transaction rollback requested');
    try {
      try {
        this.platformTransaction.rollback();
      } catch (error) {
        this.completion.reject(
          error instanceof Error ? error : new Error(errorMessage(error)),
        );
        let rollbackFailure: unknown = error;
        try {
          await this.underlyingTransactionPromise;
        } catch (completionError) {
          rollbackFailure = new AggregateError(
            [error, completionError],
            'Durable Object transaction rollback failed',
          );
        }
        throw rollbackFailure;
      }
      this.completion.resolve();
      await this.underlyingTransactionPromise;
      return ok({ value: undefined });
    } catch (error) {
      return err(DALErrors.txRollbackFailed(errorMessage(error)));
    } finally {
      this.releaseDriver();
    }
  }

  /** Only an explicit `commit()` saves work; leaving the scope otherwise rolls back. */
  async [Symbol.asyncDispose](): Promise<void> {
    if (!this.active) return;
    const result = await this.rollback();
    if (result.isErr()) throw toThrowable(result.error);
  }
}

/** Close admission before waiting for already-admitted atomic groups. */
class ViewAdmission {
  private open = true;
  private leases = 0;
  private readonly drained = Promise.withResolvers<void>();

  requireOpen(): void {
    if (!this.open)
      throw new StoreError('Branch checkpoint view is retired', 'retired');
  }

  acquire(): () => void {
    this.requireOpen();
    this.leases++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.leases--;
      if (!this.open && this.leases === 0) this.drained.resolve();
    };
  }

  close(): Promise<void> {
    this.open = false;
    if (this.leases === 0) this.drained.resolve();
    return this.drained.promise;
  }
}

class DurableSqliteBranch implements DalBranch {
  readonly admission = new ViewAdmission();
  private current: DurableSqliteCheckpoint | undefined;

  constructor(
    readonly owner: DurableSqliteDriver,
    readonly view: Extract<View, { kind: 'branch' }>,
  ) {}

  async checkpoint(): Promise<DbResult<DalCheckpoint>> {
    try {
      this.admission.requireOpen();
      if (this.current)
        throw new StoreError('A checkpoint is already active', 'invalid-query');
      const watermark = this.owner.runAtomic(this.view, () =>
        currentRevision(this.owner.database),
      );
      const checkpoint = new DurableSqliteCheckpoint(this, watermark);
      this.current = checkpoint;
      return ok({ value: checkpoint });
    } catch (error) {
      return err(queryError('checkpoint', error));
    }
  }

  async finish(
    checkpoint: DurableSqliteCheckpoint,
    watermark: number,
    discard: boolean,
  ): Promise<void> {
    this.admission.requireOpen();
    if (this.current !== checkpoint)
      throw new StoreError('Checkpoint is no longer current', 'retired');
    const release = this.admission.acquire();
    try {
      await this.owner.finishCheckpoint(this.view, watermark, discard);
      this.admission.requireOpen();
      this.current = undefined;
    } finally {
      release();
    }
  }

  async retire(): Promise<DbResult<void>> {
    try {
      await this.admission.close();
      await this.owner.retireBranch(this.view.branch);
      return ok({ value: undefined });
    } catch (error) {
      return err(queryError('retire', error));
    }
  }
}

class DurableSqliteCheckpoint
  extends SqliteOperations
  implements DalCheckpoint, ViewSource
{
  readonly source: ViewSource = this;
  readonly readViewIdentity: string;
  private readonly admission = new ViewAdmission();
  private closing = false;

  constructor(
    private readonly branch: DurableSqliteBranch,
    private readonly watermark: number,
  ) {
    super();
    this.readViewIdentity = `${branch.owner.readViewIdentity}:branch:${branch.view.branch}`;
  }

  protected withStore<T>(work: (store: SqliteStore) => T): T {
    this.branch.admission.requireOpen();
    this.admission.requireOpen();
    return this.branch.owner.runAtomic(this.branch.view, work);
  }

  async beginTransaction(options?: TransactionOptions): Promise<Transaction> {
    this.branch.admission.requireOpen();
    const releaseCheckpoint = this.admission.acquire();
    const releaseBranch = this.branch.admission.acquire();
    const release = () => {
      releaseCheckpoint();
      releaseBranch();
    };
    try {
      return await this.branch.owner.beginViewTransaction(
        this.branch.view,
        options,
        release,
      );
    } catch (error) {
      release();
      throw error;
    }
  }

  private async finish(discard: boolean): Promise<DbResult<void>> {
    if (this.closing)
      return err(
        queryError(
          'checkpoint transition',
          new StoreError('Checkpoint is already closed', 'retired'),
        ),
      );
    this.closing = true;
    try {
      await this.admission.close();
      await this.branch.finish(this, this.watermark, discard);
      return ok({ value: undefined });
    } catch (error) {
      return err(queryError('checkpoint transition', error));
    }
  }

  async accept(): Promise<DbResult<void>> {
    return this.finish(false);
  }
  async discard(): Promise<DbResult<void>> {
    return this.finish(true);
  }
}
