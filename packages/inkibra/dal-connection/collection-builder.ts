import { postgresIndexName } from './postgres-identifier';
import { storageNow } from './storage-clock';
import { postgresScalarPath } from './scalar-path';
import { Operators } from '@inkibra/filters';
import type { Logger } from '@inkibra/logger';
import { sql } from 'drizzle-orm';
import type { AnyPgTable } from 'drizzle-orm/pg-core';
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
} from 'drizzle-orm/pg-core';
import type { PgColumnBuilderBase } from 'drizzle-orm/pg-core/columns/common';
import type { IndexBuilder } from 'drizzle-orm/pg-core/indexes';
import {
  index as sqliteIndex,
  integer as sqliteInteger,
  sqliteTable as defineSqliteTable,
  text as sqliteText,
  uniqueIndex as sqliteUniqueIndex,
  type AnySQLiteTable,
  type SQLiteColumnBuilderBase,
} from 'drizzle-orm/sqlite-core';
import type { IndexBuilder as SQLiteIndexBuilder } from 'drizzle-orm/sqlite-core/indexes';
import { err, ok } from 'neverthrow';
import type {
  BoundCollection,
  Checked,
  ConnectionBoundCollection,
  ModelEntry,
  ModelHandle,
  ModelRegistry,
  ModelQuery,
  QueryErrors,
  PartitionKeys,
  PartitionMappings,
  ValidatedIndexDeclarations,
} from './access';
import {
  modelUpgradeStatus,
  stepModelUpgrade,
  stepUpgrades,
  type UpgradeRowRejected,
  type CollectionUpgradeHandle,
  type ModelUpgradeHandle,
  type UpgradeConversionContext,
} from './model-upgrade';
import type { Result } from 'neverthrow';
import type { DbQueryError } from './error-codes';
import type { DbResult, DbWarning, NonEmptyArray } from './db-result';
import type { KeySlot } from './declarations';
import type { DalWriteInput } from './access';
import {
  type AggregateRequest,
  type AggregateResult,
  type DalFilter,
  type Cas,
  type CollectionSchema,
  type DALConfigForDriver,
  type Driver,
  type EnsureCollectionOptions,
  type FindOptions,
  type IndexConfig,
  type IndexDeclarations,
  type MutationResult,
  type NumericQuartiles,
  type PartitionCursor,
  type PartitionIndexConfig,
  type PartitionReadOptions,
  type PointReadOptions,
  type ReadOptions,
  type RemoveResult,
  type ReplaceOptions,
  type Transaction,
  type TypedObjectBase,
  type UpsertOptions,
  type ViewSource,
  isCollectionSchemaRegistry,
} from './driver';
import { DALErrors } from './error-codes';
import { readModelPage } from './pagination';
import {
  partitionIndexName,
  postgresPartitionKey,
  sqlitePartitionKey,
  partitionMembersSql,
} from './partition-index';
import type { ModelPage, RuntimePageQuery } from './pagination';

function createCollectionBaseSqliteColumns() {
  return {
    id: sqliteText('id').primaryKey(),
    type: sqliteText('type').notNull(),
    version: sqliteInteger('version').notNull().default(0),
    created: sqliteText('created').notNull(),
    modified: sqliteText('modified').notNull(),
    deleted: sqliteText('deleted'),
    data: sqliteText('data').notNull(),
    cas: sqliteInteger('cas').notNull().default(1),
  };
}

function createCollectionBasePgColumns() {
  return {
    id: text('id').primaryKey(),
    type: text('type').notNull(),
    version: integer('version').notNull().default(0),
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
}

function mergeWarnings(
  a?: NonEmptyArray<DbWarning>,
  b?: NonEmptyArray<DbWarning>,
): NonEmptyArray<DbWarning> | undefined {
  if (a && b) {
    const [first, ...rest] = a;
    return [first, ...rest, ...b];
  }
  return a ?? b;
}

function appendWarning(
  warnings: NonEmptyArray<DbWarning> | undefined,
  warning: DbWarning,
): NonEmptyArray<DbWarning> {
  if (!warnings) return [warning];
  const [first, ...rest] = warnings;
  return [first, ...rest, warning];
}

// ============================================================================
// Base Types
// ============================================================================

/**
 * Base interface for all models in a collection
 */
export interface ModelBase extends TypedObjectBase {
  version: number;
}

/**
 * A model declaration's tag identity, not a payload validator. The phantom
 * model retains inference without claiming an unknown value has that shape.
 */
export class ModelTag<TModel extends { type: string }> {
  declare private readonly model: TModel;

  constructor(readonly type: TModel['type']) {}

  matches(data: { type: string }): boolean {
    return data.type === this.type;
  }
}

export function discriminatorByType<TModel extends { type: string }>(
  typename: TModel['type'],
): ModelTag<TModel & ModelBase> {
  return new ModelTag<TModel & ModelBase>(typename);
}

export type ModelDiscriminator<TModel extends ModelBase> =
  ModelTag<TModel> | ((data: unknown) => data is TModel);

function modelClassifier<TModel extends ModelBase>(
  discriminator: ModelDiscriminator<TModel>,
): (data: ModelBase) => boolean {
  return discriminator instanceof ModelTag
    ? (data) => discriminator.matches(data)
    : discriminator;
}

const BASE_COLUMN_NAMES = {
  id: true,
  type: true,
  version: true,
  created: true,
  modified: true,
  deleted: true,
} as const;

function isBaseColumn(field: string): field is keyof typeof BASE_COLUMN_NAMES {
  return Object.hasOwn(BASE_COLUMN_NAMES, field);
}

// ============================================================================
// Upgrade Types
// ============================================================================

/**
 * A model's conversion from rows stored at an earlier version. Reads convert
 * old rows in memory with `transform`; the connection-bound
 * `models[type].upgrade.step` converts the stored rows in resumable, bounded
 * steps (see `model-upgrade.ts`). Delete the declaration once its completion
 * marker shows no row remains at `fromVersion` where the collection lives.
 */
export type UpgradeConfig<
  TOld extends ModelBase,
  TNew extends ModelBase,
  TFromValueIndexes extends readonly string[],
> = {
  /** How to handle errors when querying both versions */
  mode?: 'strict' | 'best_effort';
  /** The version number to upgrade from */
  fromVersion: number;
  /** Value-indexed fields that existed on the old version (query compatibility) */
  fromValueIndexes: TFromValueIndexes;
  /** Type guard to identify old version records */
  fromDiscriminator: (data: unknown) => data is TOld;
  /**
   * The current shape of an old row, for reads while rows are still old, and
   * the stored conversion when there is no `convert`.
   */
  transform: (old: TOld) => TNew;
  /**
   * The stored conversion, for one that writes other rows (in any collection
   * of the same database, through `context.tx`). It runs in the converted
   * row's own short transaction; returning `UpgradeRowRejected` leaves the
   * row at its old version and reports it. While a model declares
   * `convert`, a row read from the old version cannot be written back: its
   * in-memory `transform` may not carry what the conversion writes elsewhere.
   */
  convert?: (
    old: TOld,
    context: UpgradeConversionContext,
  ) => Promise<Result<TNew, UpgradeRowRejected | DbQueryError>>;
  /** Transform filters when querying to handle old field names */
  transformFilter: (filter: DalFilter) => DalFilter;
};

/**
 * Options applied to model handles created by `bind`.
 */
export type CollectionBindingOptions = {
  readonly now?: () => Date;
};

const systemNow = storageNow;

// ============================================================================
// Builder State Types (Internal)
// ============================================================================

type PartitionMappingState = Readonly<Record<string, readonly string[] | null>>;

type ModelUpgradeState = {
  mode?: 'strict' | 'best_effort';
  fromVersion: number;
  fromValueIndexes: readonly string[];
  fromDiscriminator: (data: unknown) => boolean;
  transform: (old: ModelBase) => ModelBase;
  convert?: (
    old: ModelBase,
    context: UpgradeConversionContext,
  ) => Promise<Result<ModelBase, UpgradeRowRejected | DbQueryError>>;
  transformFilter: (filter: DalFilter) => DalFilter;
};

/**
 * An old row as the current model reads it. It keeps the old version when
 * the model declares a stored `convert`, so writing it back is refused
 * (`refuseUnconvertedWrite`); otherwise it carries the current version and a
 * write persists the conversion.
 */
function readUpgraded(
  upgrade: ModelUpgradeState,
  version: number,
  row: ModelBase,
): ModelBase {
  return {
    ...upgrade.transform(row),
    version: upgrade.convert === undefined ? version : upgrade.fromVersion,
  };
}

type ModelSchemaState = {
  type: string;
  version: number;
  indexes: IndexDeclarations;
  partitionMappings: PartitionMappingState;
  upgrade?: Pick<ModelUpgradeState, 'fromVersion' | 'fromValueIndexes'>;
};

type ModelState = Omit<ModelSchemaState, 'upgrade'> & {
  discriminator: (data: ModelBase) => boolean;
  tagOnly: boolean;
  upgrade?: ModelUpgradeState;
};

type BuilderState<TModelState extends ModelSchemaState> = {
  name: string;
  versioned?: boolean;
  partitions: ReadonlyMap<string, readonly KeySlot[]>;
  models: ReadonlyMap<string, TModelState>;
};

/** Physical layout derived from one model's declaration. */
type PhysicalModel = {
  arrayFields: readonly string[];
  partitionColumns: Readonly<Record<string, string>>;
};

function physicalModel(model: ModelSchemaState): PhysicalModel {
  const partitionColumns: Record<string, string> = {};
  for (const [name, mapping] of Object.entries(model.partitionMappings)) {
    const first = mapping?.[0];
    if (first !== undefined) partitionColumns[name] = first;
  }
  return {
    arrayFields: Object.values(model.indexes)
      .filter((declaration) => declaration.kind === 'array')
      .flatMap((declaration) => [...declaration.fields]),
    partitionColumns,
  };
}

type NamedPhysicalIndex = IndexConfig & {
  readonly name: string;
  readonly fields: [string, ...string[]];
  readonly typeFilter: string;
};

/** Declared scalar paths and uncovered partition paths share native expression indexes. */
function namedPhysicalIndexes(
  collection: string,
  models: ReadonlyMap<string, ModelSchemaState>,
): NamedPhysicalIndex[] {
  const candidates: NamedPhysicalIndex[] = [];
  for (const model of models.values()) {
    for (const [key, declaration] of Object.entries(model.indexes)) {
      if (declaration.kind !== 'value') continue;
      const [first, ...rest] = declaration.fields;
      candidates.push({
        name: `${collection}_${model.type}_${key}`,
        kind: 'value',
        fields: [first, ...rest],
        ...(declaration.presence === undefined
          ? {}
          : { presence: declaration.presence }),
        ...(declaration.unique === true
          ? {
              unique: true,
              uniquenessScope: declaration.uniquenessScope ?? 'allRecords',
            }
          : {}),
        typeFilter: model.type,
      });
    }
    for (const field of model.upgrade?.fromValueIndexes ?? []) {
      candidates.push({
        name: `${collection}_${model.type}_upgrade_${field}`,
        kind: 'value',
        fields: [field],
        typeFilter: model.type,
      });
    }
  }
  return candidates.filter((candidate, position) => {
    if (candidate.unique === true) return true;
    if (candidate.fields.length === 1 && candidate.fields[0] === 'id')
      return false;
    return !candidates.some(
      (other, otherPosition) =>
        otherPosition !== position &&
        other.typeFilter === candidate.typeFilter &&
        other.uniquenessScope !== 'liveRecords' &&
        other.presence === candidate.presence &&
        candidate.fields.every((field, slot) => other.fields[slot] === field) &&
        (other.fields.length > candidate.fields.length ||
          other.unique === true ||
          otherPosition < position),
    );
  });
}

function driverSchema(state: BuilderState<ModelSchemaState>): CollectionSchema {
  const dals: DALConfigForDriver[] = Array.from(state.models.values()).map(
    (model) => {
      const physical = physicalModel(model);
      return {
        type: model.type,
        version: model.version,
        indexes: model.indexes,
        arrayIndexes: [...physical.arrayFields],
        partitions: Object.entries(physical.partitionColumns).map(
          ([name, valueField]) => ({ name, valueField }),
        ),
        partitionMappings: model.partitionMappings,
      };
    },
  );
  return {
    name: state.name,
    ...(state.versioned === true ? { versioned: true } : {}),
    partitions: [...state.partitions.keys()],
    dals,
    indexes: namedPhysicalIndexes(state.name, state.models),
    partitionIndexes: partitionIndexes(state),
  };
}

/** One index per partition across its member types; per-type lookups by the key are declared. */
function partitionIndexes(
  state: BuilderState<ModelSchemaState>,
): PartitionIndexConfig[] {
  return [...state.partitions.keys()].flatMap((partition) => {
    const members = [...state.models.values()].flatMap((model) => {
      const fields = model.partitionMappings[partition];
      if (fields === null || fields === undefined) return [];
      if (fields.length === 0)
        throw new Error(`Partition ${partition} has an empty mapping`);
      return [{ type: model.type, fields: [...fields] }];
    });
    return members.length === 0
      ? []
      : [
          {
            name: partitionIndexName(state.name, partition),
            partition,
            members,
          },
        ];
  });
}

// ============================================================================
// Physical table builder
// ============================================================================

class CollectionTableBuilder<TModelState extends ModelSchemaState> {
  constructor(protected state: BuilderState<TModelState>) {}

  buildSchema(): {
    table: AnyPgTable;
    sqliteTable: AnySQLiteTable;
    schema: CollectionSchema;
  } {
    return {
      table: this.buildPgTable(),
      sqliteTable: this.buildSqliteTable(),
      schema: driverSchema(this.state),
    };
  }

  private collectFields(): {
    arrayFields: Set<string>;
  } {
    const arrayFields = new Set<string>();
    const arrayColumns = new Map<string, string>();
    for (const model of this.state.models.values()) {
      const physical = physicalModel(model);
      for (const field of physical.arrayFields) {
        const columnName = `arr_${field.toLowerCase()}`;
        const previous = arrayColumns.get(columnName);
        if (previous !== undefined && previous !== field) {
          throw new Error(
            `Collection "${this.state.name}": array fields "${previous}" and "${field}" would both generate the "${columnName}" column — rename one of them.`,
          );
        }
        arrayColumns.set(columnName, field);
        arrayFields.add(field);
      }
    }
    return { arrayFields };
  }

  protected buildPgTable(): AnyPgTable {
    const tableName = this.state.name;
    const baseColumns = createCollectionBasePgColumns();
    // No generated columns: partition keys and arrays are read from `data`
    // through expression indexes, so adding one never rewrites the table.
    const dynamicColumns: Record<string, PgColumnBuilderBase> = {};
    this.collectFields();
    const namedIndexes = namedPhysicalIndexes(tableName, this.state.models);
    return pgTable(
      tableName,
      { ...baseColumns, ...dynamicColumns },
      (table) => {
        const quoted = (columnName: string) =>
          sql.raw(`"${columnName.replaceAll('"', '""')}"`);
        const indexes: IndexBuilder[] = [
          index(`${tableName}_type_version_created_idx`).on(
            table.type,
            table.version,
            table.created,
          ),
        ];
        // Declared arrays: a partial GIN index per model on the JSONB expression.
        for (const [type, model] of this.state.models) {
          for (const declaration of Object.values(model.indexes)) {
            if (declaration.kind !== 'array') continue;
            for (const field of declaration.fields) {
              indexes.push(
                index(
                  postgresIndexName(
                    `${tableName}_${type}_arr_${field.toLowerCase()}`,
                  ),
                )
                  .using(
                    'gin',
                    sql.raw(
                      `(data -> '${field.replaceAll("'", "''")}') jsonb_path_ops`,
                    ),
                  )
                  .where(sql`"type" = ${type}`.inlineParams()),
              );
            }
          }
        }
        // drizzle-kit push compares an index's plain columns by name and
        // treats every column of an index with any expression as an
        // expression (as PostgreSQL's catalog reports it). So an index of
        // base columns only names its columns, and an index with any
        // expression writes each base column as an expression too;
        // otherwise push would drop and rebuild the index on every deploy.
        for (const config of namedIndexes) {
          const columnsOnly =
            config.presence === undefined &&
            config.fields.every((field) => isBaseColumn(field));
          const scalar = (field: string) => {
            if (columnsOnly && isBaseColumn(field)) return table[field];
            const value = isBaseColumn(field)
              ? quoted(field)
              : sql.raw(`NULLIF(${postgresScalarPath(field)}, 'null'::jsonb)`);
            return config.presence === field ? sql`(${value} IS NULL)` : value;
          };
          const [first, ...rest] = config.fields;
          const declared = (config.unique ? uniqueIndex : index)(
            postgresIndexName(config.name),
          ).on(scalar(first), ...rest.map(scalar));
          indexes.push(
            config.uniquenessScope === 'liveRecords'
              ? declared.where(
                  sql`"type" = ${config.typeFilter} AND "deleted" IS NULL`.inlineParams(),
                )
              : declared.where(
                  sql`"type" = ${config.typeFilter}`.inlineParams(),
                ),
          );
        }
        for (const partition of partitionIndexes(this.state)) {
          const [first, ...rest] = (partition.members[0]?.fields ?? []).map(
            (_, slot) => sql.raw(`(${postgresPartitionKey(partition, slot)})`),
          );
          if (first === undefined) continue;
          // An expression index: its base columns are expressions too (see above).
          indexes.push(
            index(postgresIndexName(partition.name))
              .on(first, ...rest, quoted('created'), quoted('id'))
              .where(sql.raw(`type IN (${partitionMembersSql(partition)})`)),
          );
        }
        // Search access methods, matching the driver's development DDL.
        for (const [type, model] of this.state.models) {
          for (const [key, declaration] of Object.entries(model.indexes)) {
            if (
              declaration.kind !== 'substring' &&
              declaration.kind !== 'fullText'
            ) {
              continue;
            }
            const name = `${tableName}_${type}_${key}_idx`;
            const scope = sql`"type" = ${type}`.inlineParams();
            if (declaration.kind === 'substring') {
              const [first, ...rest] = declaration.fields;
              const expression = (field: string) =>
                sql.raw(
                  `(data->>'${field.replaceAll("'", "''")}') gin_trgm_ops`,
                );
              indexes.push(
                index(postgresIndexName(name))
                  .using('gin', expression(first), ...rest.map(expression))
                  .where(scope),
              );
            } else {
              declaration.fields.forEach((field, position) => {
                const expression = sql.raw(
                  `(data->>'${field.replaceAll("'", "''")}')`,
                );
                indexes.push(
                  index(postgresIndexName(`${name}_${position}`))
                    .using('tin', expression)
                    .where(scope),
                );
              });
            }
          }
        }
        return indexes;
      },
    );
  }

  protected buildSqliteTable(): AnySQLiteTable {
    const tableName = this.state.name;
    const baseColumns = createCollectionBaseSqliteColumns();
    const dynamicColumns: Record<string, SQLiteColumnBuilderBase> = {};
    this.collectFields();
    const namedIndexes = namedPhysicalIndexes(tableName, this.state.models);
    return defineSqliteTable(
      tableName,
      { ...baseColumns, ...dynamicColumns },
      (columnTable) => {
        const quoted = (columnName: string) =>
          sql.raw(`"${columnName.replaceAll('"', '""')}"`);
        const indexes: SQLiteIndexBuilder[] = [
          sqliteIndex(`${tableName}_type_version_created_idx`).on(
            columnTable.type,
            columnTable.version,
            columnTable.created,
          ),
        ];
        // SQLite has no element index: declared arrays refine rows a scalar path selected.
        for (const config of namedIndexes) {
          const scalar = (field: string) =>
            isBaseColumn(field)
              ? quoted(field)
              : sql.raw(
                  `json_extract(data, '$.${field.replaceAll("'", "''")}')`,
                );
          const [first, ...rest] = config.fields;
          const declared = (config.unique ? sqliteUniqueIndex : sqliteIndex)(
            config.name,
          ).on(scalar(first), ...rest.map(scalar));
          indexes.push(
            config.uniquenessScope === 'liveRecords'
              ? declared.where(
                  sql`"type" = ${config.typeFilter} AND "deleted" IS NULL`.inlineParams(),
                )
              : declared.where(
                  sql`"type" = ${config.typeFilter}`.inlineParams(),
                ),
          );
        }
        for (const partition of partitionIndexes(this.state)) {
          const [first, ...rest] = (partition.members[0]?.fields ?? []).map(
            (_, slot) => sql.raw(`(${sqlitePartitionKey(partition, slot)})`),
          );
          if (first === undefined) continue;
          indexes.push(
            sqliteIndex(partition.name)
              .on(first, ...rest, columnTable.created, columnTable.id)
              .where(sql.raw(`"type" IN (${partitionMembersSql(partition)})`)),
          );
        }
        return indexes;
      },
    );
  }
}

// ============================================================================
// Runtime operation source
// ============================================================================

/**
 * The operations a model handle executes, instantiated at `ModelBase`.
 * Connection and view sources require CAS for `replace`; a transaction
 * relies on its isolation and treats CAS as an additional check.
 */
type ModelOperationSource = {
  readonly readViewIdentity: string;
  get(
    logger: Logger,
    collection: string,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: ModelBase } | undefined>>;
  getMany(
    logger: Logger,
    collection: string,
    ids: string[],
    options?: ReadOptions,
  ): Promise<DbResult<{ value: ModelBase; cas: Cas }[]>>;
  find(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<ModelBase>,
  ): Promise<DbResult<ModelBase[]>>;
  findPartition(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options?: PartitionReadOptions,
  ): Promise<DbResult<ModelBase[]>>;
  select(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly string[],
    options: FindOptions<ModelBase>,
  ): Promise<DbResult<Record<string, unknown>[]>>;
  exists(
    logger: Logger,
    collection: string,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>>;
  insert(
    logger: Logger,
    collection: string,
    value: ModelBase,
  ): Promise<DbResult<MutationResult>>;
  insertMany(
    logger: Logger,
    collection: string,
    values: ModelBase[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;
  upsert(
    logger: Logger,
    collection: string,
    value: ModelBase,
    options?: UpsertOptions,
  ): Promise<DbResult<MutationResult>>;
  replace(
    logger: Logger,
    collection: string,
    cas: Cas | undefined,
    value: ModelBase,
    options?: ReplaceOptions,
  ): Promise<DbResult<{ cas: Cas }>>;
  softRemove: Driver['softRemove'];
  restore: Driver['restore'];
  bulkUpdate: Driver['bulkUpdate'];
  aggregate(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<ModelBase>,
  ): Promise<DbResult<AggregateResult>>;
};

type AnySource = Driver | Transaction | ViewSource;

function isTransactionSource(source: AnySource): source is Transaction {
  return 'commit' in source;
}

function operationSource(source: AnySource): ModelOperationSource {
  const requiresCas = !isTransactionSource(source);
  return {
    readViewIdentity: source.readViewIdentity,
    get: (logger, collection, id, options) =>
      source.get<ModelBase>(logger, collection, id, options),
    getMany: (logger, collection, ids, options) =>
      source.getMany<ModelBase>(logger, collection, ids, options),
    find: (logger, collection, type, options) =>
      source.find<ModelBase>(logger, collection, type, options),
    findPartition: (logger, collection, partition, key, options) =>
      source.findPartition<ModelBase>(
        logger,
        collection,
        partition,
        key,
        options,
      ),
    select: (logger, collection, type, fields, options) =>
      source.select<ModelBase & Record<string, unknown>, string>(
        logger,
        collection,
        type,
        fields,
        options,
      ),
    exists: (logger, collection, id, options) =>
      source.exists(logger, collection, id, options),
    insert: (logger, collection, value) =>
      source.insert<ModelBase>(logger, collection, value),
    insertMany: (logger, collection, values) =>
      source.insertMany<ModelBase>(logger, collection, values),
    upsert: (logger, collection, value, options) =>
      source.upsert<ModelBase>(logger, collection, value, options),
    replace: async (logger, collection, cas, value, options) => {
      if (cas === undefined) {
        if (requiresCas) {
          return err(
            DALErrors.dbQuery(
              'CAS is required for replace outside of transactions',
            ),
          );
        }
        return source.replace<ModelBase>(
          logger,
          collection,
          undefined,
          value,
          options,
        );
      }
      return source.replace<ModelBase>(logger, collection, cas, value, options);
    },
    softRemove: (logger, collection, type, id, cas, modified) =>
      source.softRemove(logger, collection, type, id, cas, modified),
    restore: (logger, collection, type, id, cas, modified) =>
      source.restore(logger, collection, type, id, cas, modified),
    bulkUpdate: (logger, collection, type, filter, updates, selection) =>
      source.bulkUpdate(logger, collection, type, filter, updates, selection),
    aggregate: (logger, collection, type, request) =>
      source.aggregate<ModelBase>(logger, collection, type, request),
  };
}

// ============================================================================
// Runtime handles
// ============================================================================

/** Runtime query shape accepted after static validation by `access.ts`. */
type RuntimeQuery = {
  readonly sqliteIndexSelection?: FindOptions<ModelBase>['sqliteIndexSelection'];
  readonly filter?: DalFilter;
  readonly refine?: DalFilter;
  readonly distinctBy?: {
    readonly field: string;
    readonly within?: DalFilter;
    readonly refine?: DalFilter;
  };
  readonly search?: FindOptions<ModelBase>['search'];
  readonly having?: FindOptions<ModelBase>['having'];
  readonly lacking?: FindOptions<ModelBase>['lacking'];
  readonly includeDeleted?: boolean;
  readonly limit?: number | null;
  readonly offset?: number;
  readonly orderBy?: FindOptions<ModelBase>['orderBy'];
  readonly seededOrder?: FindOptions<ModelBase>['seededOrder'];
};

type RuntimeAggregateQuery = RuntimeQuery & {
  readonly field: string;
  readonly arrayMode?: 'occurrences';
};

/**
 * Model handle at the builder's erased instantiation. Returns are the widest
 * truthful types so every declared `ModelHandle` is assignable to it.
 */
type ErasedModelHandle = {
  findPage(
    logger: Logger,
    query: RuntimePageQuery,
  ): Promise<DbResult<ModelPage<TypedObjectBase, RuntimePageQuery['orderBy']>>>;
  find(
    logger: Logger,
    query?: RuntimeQuery,
  ): Promise<DbResult<TypedObjectBase[]>>;
  select(
    logger: Logger,
    query: RuntimeQuery & { readonly fields: readonly string[] },
  ): Promise<DbResult<object[]>>;
  findOne(
    logger: Logger,
    query?: RuntimeQuery,
  ): Promise<DbResult<TypedObjectBase | undefined>>;
  get(
    logger: Logger,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: TypedObjectBase } | undefined>>;
  getForOwner(
    logger: Logger,
    id: string,
    owner: { readonly field: string; readonly value: string },
    options?: ReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: TypedObjectBase } | undefined>>;
  getMany(
    logger: Logger,
    ids: readonly string[],
    options?: ReadOptions,
  ): Promise<DbResult<readonly { cas: Cas; value: TypedObjectBase }[]>>;
  exists(
    logger: Logger,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>>;
  insert(
    logger: Logger,
    value: DalWriteInput<ModelBase>,
  ): Promise<DbResult<MutationResult>>;
  insertMany(
    logger: Logger,
    values: readonly DalWriteInput<ModelBase>[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;
  replace(
    logger: Logger,
    value: ModelBase,
    options?: { readonly cas?: Cas },
  ): Promise<DbResult<MutationResult>>;
  upsert(
    logger: Logger,
    value: DalWriteInput<ModelBase>,
    options?: { readonly cas?: Cas },
  ): Promise<DbResult<MutationResult>>;
  remove(
    logger: Logger,
    id: string,
    options?: { readonly cas?: Cas },
  ): Promise<DbResult<RemoveResult>>;
  removeWhere(
    logger: Logger,
    query: {
      readonly filter: DalFilter;
      readonly orderBy?: RuntimeQuery['orderBy'];
      readonly limit?: number;
    },
  ): Promise<DbResult<{ affected: number }>>;
  restore(
    logger: Logger,
    id: string,
    options?: { readonly cas?: Cas },
  ): Promise<DbResult<MutationResult>>;
  count(logger: Logger, query?: RuntimeQuery): Promise<DbResult<number>>;
  distinct(
    logger: Logger,
    query: RuntimeAggregateQuery,
  ): Promise<DbResult<readonly unknown[]>>;
  groupCount(
    logger: Logger,
    query: RuntimeAggregateQuery,
  ): Promise<DbResult<readonly { value: unknown; count: number }[]>>;
  range(
    logger: Logger,
    query: RuntimeAggregateQuery,
  ): Promise<DbResult<{ readonly min: unknown; readonly max: unknown } | null>>;
  sum(logger: Logger, query: RuntimeAggregateQuery): Promise<DbResult<number>>;
  quartiles(
    logger: Logger,
    query: RuntimeAggregateQuery,
  ): Promise<DbResult<NumericQuartiles | null>>;
  upgrade?: ModelUpgradeHandle;
};

/** The proven model filter restricted to the handle's model version. */
function driverFilter(
  filter: DalFilter | undefined,
  version: number,
): DalFilter {
  return {
    ...filter,
    version: { operator: Operators.EQUAL, value: version },
  };
}

/** Refinements share the WHERE clause, after the narrowing filter. */
function refinedFilter(
  filter: DalFilter | undefined,
  refine: DalFilter | undefined,
): DalFilter | undefined {
  return refine === undefined ? filter : { $and: [filter ?? {}, refine] };
}

function modelDocument(
  value: DalWriteInput<ModelBase>,
  version: number,
  timestamp: string,
): ModelBase {
  return { ...value, version, created: timestamp, modified: timestamp };
}

function createModelHandle(
  collection: string,
  model: ModelState,
  source: ModelOperationSource,
  options: CollectionBindingOptions | undefined,
): ErasedModelHandle {
  const now = options?.now ?? systemNow;
  const type = model.type;
  const upgradeRow = (row: ModelBase): ModelBase | undefined => {
    if (model.upgrade && row.version === model.upgrade.fromVersion) {
      return model.upgrade.fromDiscriminator(row)
        ? readUpgraded(model.upgrade, model.version, row)
        : undefined;
    }
    // Like find, a stored version that is neither current nor upgradeable is not this model.
    return row.version === model.version && model.discriminator(row)
      ? row
      : undefined;
  };
  const scope = (query: RuntimeQuery | undefined): FindOptions<ModelBase> => ({
    ...(query?.sqliteIndexSelection === undefined
      ? {}
      : { sqliteIndexSelection: query.sqliteIndexSelection }),
    filter: driverFilter(
      refinedFilter(query?.filter, query?.refine),
      model.version,
    ),
    ...(query?.refine === undefined
      ? {}
      : { narrowing: driverFilter(query.filter, model.version) }),
    ...(query?.distinctBy === undefined
      ? {}
      : {
          distinctBy: {
            field: query.distinctBy.field,
            within: driverFilter(
              refinedFilter(query.distinctBy.within, query.distinctBy.refine),
              model.version,
            ),
          },
        }),
    ...(query?.search === undefined ? {} : { search: query.search }),
    ...(query?.having === undefined ? {} : { having: query.having }),
    ...(query?.lacking === undefined ? {} : { lacking: query.lacking }),
    ...(query?.includeDeleted === undefined
      ? {}
      : { includeDeleted: query.includeDeleted }),
  });
  const handle: ErasedModelHandle = {
    findPage(logger, query) {
      return readModelPage(
        logger,
        query,
        [source.readViewIdentity, collection, type, String(model.version)],
        handle.find,
      );
    },
    async find(logger, query) {
      if (model.upgrade) {
        return findWithUpgrade(
          logger,
          source,
          collection,
          model,
          model.upgrade,
          query === undefined
            ? undefined
            : { ...query, filter: refinedFilter(query.filter, query.refine) },
        );
      }
      const result = await source.find(logger, collection, type, {
        ...scope(query),
        ...(query?.limit === undefined ? {} : { limit: query.limit }),
        ...(query?.offset === undefined ? {} : { offset: query.offset }),
        ...(query?.orderBy === undefined ? {} : { orderBy: query.orderBy }),
        ...(query?.seededOrder === undefined
          ? {}
          : { seededOrder: query.seededOrder }),
      });
      if (result.isErr()) return err(result.error);
      return ok({
        value: result.value.value.filter((row) => model.discriminator(row)),
        warnings: result.value.warnings,
      });
    },
    async select(logger, query) {
      if (model.upgrade || !model.tagOnly) {
        // Transforms and custom discriminators can inspect arbitrary fields.
        // Preserve those contracts; tag-only current models project in SQL.
        const result = await handle.find(logger, query);
        if (result.isErr()) return err(result.error);
        return ok({
          value: result.value.value.map((row) => {
            const selected: Record<string, unknown> = {};
            for (const key of query.fields) {
              if (!Object.hasOwn(row, key)) continue;
              Object.defineProperty(selected, key, {
                value: Reflect.get(row, key),
                enumerable: true,
                configurable: true,
                writable: true,
              });
            }
            return selected;
          }),
          warnings: result.value.warnings,
        });
      }
      return source.select(logger, collection, type, query.fields, {
        ...scope(query),
        limit: query.limit,
        offset: query.offset,
        orderBy: query.orderBy,
        seededOrder: query.seededOrder,
      });
    },
    async findOne(logger, query) {
      const result = await handle.find(logger, { ...query, limit: 1 });
      if (result.isErr()) return err(result.error);
      return ok({
        value: result.value.value[0],
        warnings: result.value.warnings,
      });
    },
    async get(logger, id, readOptions) {
      const result = await source.get(logger, collection, id, readOptions);
      if (result.isErr()) return err(result.error);
      const found = result.value.value;
      if (found === undefined)
        return ok({ value: undefined, warnings: result.value.warnings });
      const value = upgradeRow(found.value);
      return ok({
        value: value === undefined ? undefined : { cas: found.cas, value },
        warnings: result.value.warnings,
      });
    },
    getForOwner(logger, id, owner, readOptions) {
      if (model.upgrade) {
        return Promise.resolve(
          err(
            DALErrors.dbQuery(
              'Owner-constrained reads require stored model conversion before activation.',
            ),
          ),
        );
      }
      return handle.get(logger, id, {
        ...readOptions,
        scope: {
          type,
          filter: driverFilter(
            {
              [owner.field]: { operator: Operators.EQUAL, value: owner.value },
            },
            model.version,
          ),
        },
      });
    },
    async getMany(logger, ids, readOptions) {
      const result = await source.getMany(
        logger,
        collection,
        [...ids],
        readOptions,
      );
      if (result.isErr()) return err(result.error);
      const value: { cas: Cas; value: ModelBase }[] = [];
      for (const item of result.value.value) {
        const upgraded = upgradeRow(item.value);
        if (upgraded !== undefined)
          value.push({ cas: item.cas, value: upgraded });
      }
      return ok({ value, warnings: result.value.warnings });
    },
    // A stored row this model would not read (another type, or a version
    // that is neither current nor upgradeable) does not exist for it.
    async exists(logger, id, readOptions) {
      const found = await handle.get(logger, id, readOptions);
      if (found.isErr()) return err(found.error);
      return ok({
        value: found.value.value !== undefined,
        warnings: found.value.warnings,
      });
    },
    async insert(logger, value) {
      return source.insert(
        logger,
        collection,
        modelDocument(value, model.version, now().toISOString()),
      );
    },
    async insertMany(logger, values) {
      const timestamp = now().toISOString();
      return source.insertMany(
        logger,
        collection,
        values.map((value) => modelDocument(value, model.version, timestamp)),
      );
    },
    async replace(logger, value, replaceOptions) {
      const refused = refuseUnconvertedWrite(model, value);
      if (refused !== undefined) return err(refused);
      const result = await source.replace(
        logger,
        collection,
        replaceOptions?.cas,
        {
          ...value,
          modified: now().toISOString(),
        },
      );
      if (result.isErr()) return err(result.error);
      return ok({
        value: { cas: result.value.value.cas },
        warnings: result.value.warnings,
      });
    },
    async upsert(logger, value, upsertOptions) {
      // An upsert stamps the current version on what it writes. For a model
      // whose upgrade converts across rows, refuse it over a row still stored
      // at the old version, whatever version the caller's value carries; the
      // stored row's CAS makes the check and the write one step.
      let cas = upsertOptions?.cas;
      if (model.upgrade?.convert !== undefined) {
        const stored = await source.get(logger, collection, value.id, {
          includeDeleted: true,
        });
        if (stored.isErr()) return err(stored.error);
        const current = stored.value.value;
        const refused =
          refuseUnconvertedWrite(model, value) ??
          (current === undefined
            ? undefined
            : refuseUnconvertedWrite(model, current.value));
        if (refused !== undefined) return err(refused);
        cas ??= current?.cas;
      }
      return source.upsert(
        logger,
        collection,
        modelDocument(value, model.version, now().toISOString()),
        cas === undefined ? undefined : { cas },
      );
    },
    async remove(logger, id, removeOptions) {
      return source.softRemove(
        logger,
        collection,
        type,
        id,
        removeOptions?.cas,
        now().toISOString(),
      );
    },
    async removeWhere(logger, query) {
      const timestamp = now().toISOString();
      if (
        query.limit !== undefined &&
        (query.orderBy === undefined || query.orderBy === 'relevance')
      )
        return err(
          DALErrors.dbQuery(
            'A bounded removeWhere needs an orderBy over fields',
            undefined,
            'invalid-query',
          ),
        );
      // `Infinity` would read as no limit at all on Durable SQLite.
      if (
        query.limit !== undefined &&
        (!Number.isSafeInteger(query.limit) || query.limit < 1)
      )
        return err(
          DALErrors.dbQuery(
            'A removeWhere limit is a positive integer',
            undefined,
            'invalid-query',
          ),
        );
      return source.bulkUpdate(
        logger,
        collection,
        type,
        driverFilter(query.filter, model.version),
        { deleted: timestamp, modified: timestamp },
        query.limit === undefined ||
          query.orderBy === undefined ||
          query.orderBy === 'relevance'
          ? undefined
          : { orderBy: query.orderBy, limit: query.limit },
      );
    },
    async restore(logger, id, restoreOptions) {
      return source.restore(
        logger,
        collection,
        type,
        id,
        restoreOptions?.cas,
        now().toISOString(),
      );
    },
    async count(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: { operation: 'count' },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'count') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
    async distinct(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: { operation: 'distinct', field: query.field },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'distinct') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
    async groupCount(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: {
          operation: 'groupCount',
          field: query.field,
          ...(query.arrayMode === undefined
            ? {}
            : { arrayMode: query.arrayMode }),
        },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'groupCount') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
    async range(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: { operation: 'range', field: query.field },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'range') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
    async sum(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: { operation: 'sum', field: query.field },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'sum') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
    async quartiles(logger, query) {
      const result = await source.aggregate(logger, collection, type, {
        query: scope(query),
        aggregate: { operation: 'quartiles', field: query.field },
      });
      if (result.isErr()) return err(result.error);
      const value = result.value.value;
      if (value.operation !== 'quartiles') {
        return err(DALErrors.dbQuery('Driver returned the wrong aggregate.'));
      }
      return ok({ value: value.value, warnings: result.value.warnings });
    },
  };
  return handle;
}

/**
 * Select a combined page across versions, then upgrade old rows in memory.
 * Each version can contribute at most offset + limit candidates; the final
 * page is ordered by the database so collation and numeric ordering match.
 */
async function findWithUpgrade(
  logger: Logger,
  source: ModelOperationSource,
  collection: string,
  model: ModelState,
  upgrade: ModelUpgradeState,
  query: RuntimeQuery | undefined,
): Promise<DbResult<ModelBase[]>> {
  const limit = query?.limit ?? 100;
  const offset = query?.offset ?? 0;
  const orderBy: NonNullable<FindOptions<ModelBase>['orderBy']> =
    query?.orderBy ?? { field: 'id', direction: 'ASC' };
  if (query?.distinctBy !== undefined || query?.seededOrder !== undefined) {
    return err(
      DALErrors.dbQuery(
        'Representative and seeded selection require completing the model upgrade first.',
        undefined,
        'invalid-query',
      ),
    );
  }
  const oldFilter = upgrade.transformFilter(query?.filter ?? {});
  const shared = {
    ...(query?.sqliteIndexSelection === undefined
      ? {}
      : { sqliteIndexSelection: query.sqliteIndexSelection }),
    ...(query?.includeDeleted === undefined
      ? {}
      : { includeDeleted: query.includeDeleted }),
    ...(query?.having === undefined ? {} : { having: query.having }),
    ...(query?.lacking === undefined ? {} : { lacking: query.lacking }),
    ...(query?.search === undefined ? {} : { search: query.search }),
  };
  const oldResult = await source.find(logger, collection, model.type, {
    ...shared,
    limit: offset + limit,
    orderBy,
    filter: driverFilter(oldFilter, upgrade.fromVersion),
  });
  if (
    oldResult.isErr() &&
    ((upgrade.mode ?? 'strict') === 'strict' ||
      query?.search !== undefined ||
      oldResult.error.data.kind === 'read-budget-exceeded' ||
      oldResult.error.data.kind === 'invalid-query')
  )
    return err(oldResult.error);
  const newResult = await source.find(logger, collection, model.type, {
    ...shared,
    limit: offset + limit,
    orderBy,
    filter: driverFilter(query?.filter, model.version),
  });
  // Safety and query-contract errors must never become a partial success.
  for (const result of [oldResult, newResult]) {
    if (
      result.isErr() &&
      (query?.search !== undefined ||
        result.error.data.kind === 'read-budget-exceeded' ||
        result.error.data.kind === 'invalid-query')
    )
      return err(result.error);
  }
  if ((upgrade.mode ?? 'strict') === 'strict') {
    if (oldResult.isErr()) return err(oldResult.error);
    if (newResult.isErr()) return err(newResult.error);
  }
  if (oldResult.isErr() && newResult.isErr()) return err(oldResult.error);
  let warnings = mergeWarnings(
    oldResult.isOk() ? oldResult.value.warnings : undefined,
    newResult.isOk() ? newResult.value.warnings : undefined,
  );
  if (oldResult.isErr()) {
    warnings = appendWarning(warnings, {
      code: 'PARTIAL_UPGRADE_READ',
      message:
        'Old-version read failed during upgrade; returning new-version data only',
      data: {
        collection,
        type: model.type,
        failedSide: 'old',
        error: oldResult.error.message,
      },
    });
  }
  if (newResult.isErr()) {
    warnings = appendWarning(warnings, {
      code: 'PARTIAL_UPGRADE_READ',
      message:
        'New-version read failed during upgrade; returning old-version upgraded data only',
      data: {
        collection,
        type: model.type,
        failedSide: 'new',
        error: newResult.error.message,
      },
    });
  }
  const ids = [
    ...(oldResult.isOk() ? oldResult.value.value.map((row) => row.id) : []),
    ...(newResult.isOk() ? newResult.value.value.map((row) => row.id) : []),
  ];
  if (ids.length === 0) return ok({ value: [], warnings });
  const page = await source.find(logger, collection, model.type, {
    ...shared,
    filter: { id: { operator: Operators.IN, values: ids } },
    orderBy,
    limit,
    offset,
  });
  if (page.isErr()) return err(page.error);
  const value: ModelBase[] = [];
  for (const row of page.value.value) {
    if (row.version === upgrade.fromVersion) {
      if (upgrade.fromDiscriminator(row))
        value.push(readUpgraded(upgrade, model.version, row));
    } else if (row.version === model.version && model.discriminator(row)) {
      value.push(row);
    }
  }
  return ok({ value, warnings: mergeWarnings(warnings, page.value.warnings) });
}

/**
 * A row read from the old version of a model with a stored `convert` keeps
 * that version; writing it back would drop what the conversion writes
 * elsewhere, so it waits for the upgrade step instead.
 */
function refuseUnconvertedWrite(model: ModelState, value: object) {
  const upgrade = model.upgrade;
  // A read row keeps its stored version; a write input built from one carries
  // it at runtime even where the input type omits it (`upsert`).
  const version =
    'version' in value && typeof value.version === 'number'
      ? value.version
      : undefined;
  if (upgrade?.convert === undefined || version !== upgrade.fromVersion)
    return undefined;
  return DALErrors.dbQuery(
    `Model "${model.type}" row is still stored at version ${upgrade.fromVersion}; its upgrade step converts it before it can be written.`,
    undefined,
    'invalid-query',
  );
}

type ErasedBoundCollection = {
  models: Record<string, ErasedModelHandle>;
  partition(name: string): {
    get(
      logger: Logger,
      params: {
        readonly key: readonly string[];
        readonly includeDeleted?: boolean;
      },
    ): Promise<DbResult<Readonly<Record<string, readonly TypedObjectBase[]>>>>;
    page(
      logger: Logger,
      params: {
        readonly key: readonly string[];
        readonly limit: number;
        readonly types?: readonly string[];
        readonly direction?: 'ASC' | 'DESC';
        readonly after?: PartitionCursor;
        readonly includeDeleted?: boolean;
      },
    ): Promise<
      DbResult<{ rows: readonly ModelBase[]; next?: PartitionCursor }>
    >;
    getMany(
      logger: Logger,
      params: {
        readonly keys: readonly (readonly string[])[];
        readonly includeDeleted?: boolean;
      },
    ): Promise<
      DbResult<
        readonly {
          key: readonly string[];
          models: Readonly<Record<string, readonly TypedObjectBase[]>>;
        }[]
      >
    >;
  };
  listDistinctPartitionValues?(
    logger: Logger,
    partitionName: string,
    options?: { readonly types?: readonly string[] },
  ): Promise<DbResult<string[]>>;
  upgrade?: CollectionUpgradeHandle;
};

/** A model's stored upgrade on a connection; `none` when it declares none. */
function modelUpgradeHandle(
  driver: Driver,
  collection: string,
  model: ModelState,
): ModelUpgradeHandle {
  const upgrade = model.upgrade;
  const none = {
    model: model.type,
    fromVersion: model.version,
    toVersion: model.version,
    state: 'none',
  } as const;
  return {
    step: (logger, limits) =>
      upgrade === undefined
        ? Promise.resolve(
            ok({
              value: {
                ...none,
                converted: 0,
                rejected: [],
                conflicts: 0,
                rowsRead: 0,
                bytesRead: 0,
              },
            }),
          )
        : stepModelUpgrade(
            logger,
            driver,
            collection,
            model.type,
            model.version,
            upgrade,
            limits,
          ),
    status: (logger) =>
      upgrade === undefined
        ? Promise.resolve(
            ok({ value: { ...none, converted: 0, remaining: 0 } }),
          )
        : modelUpgradeStatus(
            logger,
            driver,
            collection,
            model.type,
            model.version,
            upgrade.fromVersion,
          ),
  };
}

function createBoundCollection(
  state: BuilderState<ModelState>,
  sourceArg: AnySource,
  options: CollectionBindingOptions | undefined,
): ErasedBoundCollection {
  const source = operationSource(sourceArg);
  const models: Record<string, ErasedModelHandle> = {};
  const connection = 'ensureCollection' in sourceArg ? sourceArg : undefined;
  for (const [type, model] of state.models) {
    let handle: ErasedModelHandle | undefined;
    Object.defineProperty(models, type, {
      enumerable: true,
      get() {
        if (handle === undefined) {
          handle = createModelHandle(state.name, model, source, options);
          if (connection !== undefined)
            handle.upgrade = modelUpgradeHandle(connection, state.name, model);
        }
        return handle;
      },
    });
  }

  /** A stored row as its model reads it (upgraded when it is the declared earlier version). */
  const decodeMember = (row: ModelBase): ModelBase | undefined => {
    const model = state.models.get(row.type);
    if (model === undefined) return undefined;
    if (model.upgrade && row.version === model.upgrade.fromVersion)
      return model.upgrade.fromDiscriminator(row)
        ? readUpgraded(model.upgrade, model.version, row)
        : undefined;
    return row.version === model.version && model.discriminator(row)
      ? row
      : undefined;
  };

  /** One seek on the partition's index; `last` is the raw position for the next page. */
  const partitionRows = async (
    logger: Logger,
    partitionName: string,
    key: readonly string[],
    options: PartitionReadOptions,
  ): Promise<
    DbResult<{
      rows: ModelBase[];
      /** Stored rows read, including any no model reads. */
      read: number;
      last: ModelBase | undefined;
    }>
  > => {
    const slots = state.partitions.get(partitionName);
    if (slots === undefined)
      return err(
        DALErrors.dbQuery(`Partition "${partitionName}" is not declared.`),
      );
    if (key.length !== slots.length)
      return err(
        DALErrors.dbQuery(
          `Partition "${partitionName}" key requires ${slots.length} values.`,
        ),
      );
    const found = await source.findPartition(
      logger,
      state.name,
      partitionName,
      key,
      options,
    );
    if (found.isErr()) return err(found.error);
    const rows = found.value.value.flatMap((row) => {
      const decoded = decodeMember(row);
      return decoded === undefined ? [] : [decoded];
    });
    return ok({
      value: {
        rows,
        read: found.value.value.length,
        last: found.value.value.at(-1),
      },
      ...(found.value.warnings === undefined
        ? {}
        : { warnings: found.value.warnings }),
    });
  };

  const bundle = async (
    logger: Logger,
    partitionName: string,
    key: readonly string[],
    includeDeleted: boolean | undefined,
  ): Promise<
    DbResult<Readonly<Record<string, readonly TypedObjectBase[]>>>
  > => {
    const slots = state.partitions.get(partitionName);
    if (slots === undefined) {
      return err(
        DALErrors.dbQuery(`Partition "${partitionName}" is not declared.`),
      );
    }
    if (key.length !== slots.length) {
      return err(
        DALErrors.dbQuery(
          `Partition "${partitionName}" key requires ${slots.length} values.`,
        ),
      );
    }
    const read = await partitionRows(logger, partitionName, key, {
      ...(includeDeleted === undefined ? {} : { includeDeleted }),
    });
    if (read.isErr()) return err(read.error);
    const groups: Record<string, TypedObjectBase[]> = {};
    for (const [type, model] of state.models) {
      const mapping = model.partitionMappings[partitionName];
      if (mapping !== null && mapping !== undefined) groups[type] = [];
    }
    for (const row of read.value.value.rows) groups[row.type]?.push(row);
    const warnings = read.value.warnings;
    return ok({ value: groups, warnings });
  };

  const bound: ErasedBoundCollection = {
    models,
    partition: (name) => ({
      get: (logger, params) =>
        bundle(logger, name, params.key, params.includeDeleted),
      page: async (logger, params) => {
        const read = await partitionRows(logger, name, params.key, {
          direction: params.direction ?? 'DESC',
          limit: params.limit,
          ...(params.types === undefined ? {} : { types: params.types }),
          ...(params.after === undefined ? {} : { after: params.after }),
          ...(params.includeDeleted === undefined
            ? {}
            : { includeDeleted: params.includeDeleted }),
        });
        if (read.isErr()) return err(read.error);
        const { rows, last } = read.value.value;
        const warnings = read.value.warnings;
        // A full page may have more after it; the cursor is the last stored row read.
        const full =
          last !== undefined && read.value.value.read >= params.limit;
        return ok({
          value: {
            rows,
            ...(full && last !== undefined
              ? { next: { created: last.created, id: last.id } }
              : {}),
          },
          warnings,
        });
      },
      getMany: async (logger, params) => {
        const entries: {
          key: readonly string[];
          models: Readonly<Record<string, readonly TypedObjectBase[]>>;
        }[] = [];
        let warnings: NonEmptyArray<DbWarning> | undefined;
        for (const key of params.keys) {
          const result = await bundle(logger, name, key, params.includeDeleted);
          if (result.isErr()) return err(result.error);
          warnings = mergeWarnings(warnings, result.value.warnings);
          entries.push({ key, models: result.value.value });
        }
        return ok({ value: entries, warnings });
      },
    }),
  };
  if (connection !== undefined) {
    const upgrades = [...state.models.values()]
      .filter((model) => model.upgrade !== undefined)
      .map((model) => modelUpgradeHandle(connection, state.name, model));
    bound.upgrade = {
      step: (logger, limits) => stepUpgrades(logger, upgrades, limits),
      status: async (logger) => {
        const statuses = [];
        for (const upgrade of upgrades) {
          const status = await upgrade.status(logger);
          if (status.isErr()) return err(status.error);
          statuses.push(status.value.value);
        }
        return ok({ value: statuses });
      },
    };
    bound.listDistinctPartitionValues = (logger, partitionName, listOptions) =>
      connection.listDistinctPartitionValues(
        logger,
        state.name,
        partitionName,
        {
          ...(listOptions?.types === undefined
            ? {}
            : { types: [...listOptions.types] }),
        },
      );
  }
  return bound;
}

// ============================================================================
// Built collections
// ============================================================================

export type BuiltCollection<
  TName extends string,
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
> = {
  readonly name: TName;
  readonly table: AnyPgTable;
  readonly sqliteTable: AnySQLiteTable;
  /** Driver schema derived from the same state `initialize` ensures. */
  readonly schema: CollectionSchema;
  readonly partitions: readonly (keyof TPartitions & string)[];
  initialize(
    logger: Logger,
    driver: Driver,
    options?: EnsureCollectionOptions,
  ): Promise<void>;
  isInitialized(): boolean;
  /** Whether this collection's physical storage exists in the driver's database. */
  isProvisioned(logger: Logger, driver: Driver): Promise<DbResult<boolean>>;
  bind<TSource extends Driver | Transaction | ViewSource>(
    source: TSource,
    options?: CollectionBindingOptions,
  ): TSource extends Driver
    ? ConnectionBoundCollection<TPartitions, TRegistry>
    : BoundCollection<TPartitions, TRegistry>;
};

type AnyBuiltCollection = Pick<
  BuiltCollection<string, PartitionKeys, ModelRegistry>,
  'name' | 'schema' | 'table' | 'sqliteTable' | 'initialize' | 'isInitialized'
>;

type CollectionPartitionsOf<C> =
  C extends BuiltCollection<
    string,
    infer TPartitions extends PartitionKeys,
    infer _TRegistry extends ModelRegistry
  >
    ? TPartitions
    : never;
type CollectionRegistryOf<C> =
  C extends BuiltCollection<
    string,
    infer _TPartitions extends PartitionKeys,
    infer TRegistry extends ModelRegistry
  >
    ? TRegistry
    : never;

/** The data-source binding of a declared collection. */
export type BoundCollectionOf<C extends AnyBuiltCollection> = BoundCollection<
  CollectionPartitionsOf<C>,
  CollectionRegistryOf<C>
>;

/** The typed handle for one model of a declared collection. */
export type ModelHandleOf<
  C extends AnyBuiltCollection,
  TType extends keyof CollectionRegistryOf<C>,
> = ModelHandle<CollectionRegistryOf<C>, TType>;

/** Query shape and guard for domain helpers that retain a declared model. */
export type ModelQueryOf<
  C extends AnyBuiltCollection,
  TType extends keyof CollectionRegistryOf<C>,
> = ModelQuery<CollectionRegistryOf<C>, TType>;

export type CheckedModelQueryOf<
  C extends AnyBuiltCollection,
  TType extends keyof CollectionRegistryOf<C>,
  Q extends ModelQueryOf<C, TType>,
> = Q & Checked<QueryErrors<CollectionRegistryOf<C>, TType, Q>>;

/** The model type registered under `TType` in a declared collection. */
export type ModelOf<
  C extends AnyBuiltCollection,
  TType extends keyof CollectionRegistryOf<C>,
> = CollectionRegistryOf<C>[TType]['model'];

function buildCollection<
  TName extends string,
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
>(
  name: TName,
  state: BuilderState<ModelState>,
  physical: {
    table: AnyPgTable;
    sqliteTable: AnySQLiteTable;
    schema: CollectionSchema;
  },
): BuiltCollection<TName, TPartitions, TRegistry> {
  let initialized = false;
  // The runtime binding at the builder's erased instantiation. The declared
  // `BuiltCollection` is assignable to this shape, so the single cast below
  // is the owner blessing its handles as the contract `access.ts` derives
  // from this builder's retained metadata.
  const runtime: {
    readonly name: TName;
    readonly table: AnyPgTable;
    readonly sqliteTable: AnySQLiteTable;
    readonly schema: CollectionSchema;
    readonly partitions: readonly string[];
    initialize(
      logger: Logger,
      driver: Driver,
      options?: EnsureCollectionOptions,
    ): Promise<void>;
    isInitialized(): boolean;
    isProvisioned(logger: Logger, driver: Driver): Promise<DbResult<boolean>>;
    bind(
      source: AnySource,
      options?: CollectionBindingOptions,
    ): ErasedBoundCollection;
  } = {
    name,
    table: physical.table,
    sqliteTable: physical.sqliteTable,
    schema: physical.schema,
    partitions: [...state.partitions.keys()],
    initialize: async (logger, driver, options) => {
      await driver.ensureCollection(logger, physical.schema, options);
      initialized = true;
    },
    isInitialized: () => initialized,
    isProvisioned: (logger, driver) => driver.hasCollection(logger, name),
    bind: (source, options) => {
      // Describe the collection so the source compiles its filters from the
      // declared indexes even when it never ran `initialize`.
      if (isCollectionSchemaRegistry(source))
        source.describeCollection(physical.schema);
      return createBoundCollection(state, source, options);
    },
  };
  return runtime as BuiltCollection<TName, TPartitions, TRegistry>;
}

// ============================================================================
// Collection builder
// ============================================================================

type NoEntries = Readonly<Record<never, never>>;

/** Every declared partition requires an explicit mapping or null opt-out. */
type ModelConfig<
  TPartitions extends PartitionKeys,
  TModel extends ModelBase,
  TIndexes extends IndexDeclarations,
  TMappings extends PartitionMappings<TModel, TPartitions>,
> = {
  readonly version?: number;
  readonly indexes: TIndexes & ValidatedIndexDeclarations<TModel, TIndexes>;
  readonly partitions?: TMappings;
} & ([keyof TPartitions] extends [never]
  ? unknown
  : { readonly partitions: TMappings });

type NewModelType<
  TType extends string,
  TRegistry extends ModelRegistry,
> = TType extends keyof TRegistry ? never : TType;

type RegistryWith<
  TRegistry extends ModelRegistry,
  TModel extends ModelBase,
  TIndexes extends IndexDeclarations,
  TMappings extends PartitionMappingState,
> = TRegistry & {
  readonly [K in TModel['type']]: ModelEntry<TModel, TIndexes, TMappings>;
};

function modelSchemaState(
  state: BuilderState<ModelSchemaState>,
  type: string,
  config: {
    readonly version?: number;
    readonly indexes: IndexDeclarations;
    readonly partitions?: PartitionMappingState;
  },
  upgrade:
    Pick<ModelUpgradeState, 'fromVersion' | 'fromValueIndexes'> | undefined,
): ModelSchemaState {
  if (state.models.has(type)) {
    throw new Error(`Model "${type}" is already registered.`);
  }
  return {
    type,
    version: config.version ?? 0,
    indexes: config.indexes,
    partitionMappings: config.partitions ?? {},
    ...(upgrade === undefined ? {} : { upgrade }),
  };
}

/** Upgrade functions retained at `ModelBase`; `transform` runs only on rows
 * `fromDiscriminator` accepted as the old model. */
function upgradeState<
  TOld extends ModelBase,
  TNew extends ModelBase,
  TFromValueIndexes extends readonly string[],
>(
  type: string,
  upgrade: UpgradeConfig<TOld, TNew, TFromValueIndexes>,
): ModelUpgradeState {
  return {
    ...(upgrade.mode === undefined ? {} : { mode: upgrade.mode }),
    fromVersion: upgrade.fromVersion,
    fromValueIndexes: [...upgrade.fromValueIndexes],
    fromDiscriminator: (data) => upgrade.fromDiscriminator(data),
    transform: (old) => {
      if (!upgrade.fromDiscriminator(old)) {
        throw new Error(
          `Model "${type}" upgrade received a record that is not its old model.`,
        );
      }
      return upgrade.transform(old);
    },
    ...(upgrade.convert === undefined
      ? {}
      : {
          convert: (old: ModelBase, context: UpgradeConversionContext) => {
            const convert = upgrade.convert;
            if (convert === undefined || !upgrade.fromDiscriminator(old))
              throw new Error(
                `Model "${type}" upgrade received a record that is not its old model.`,
              );
            return convert(old, context);
          },
        }),
    transformFilter: upgrade.transformFilter,
  };
}

class CollectionBuilder<
  TName extends string,
  TPartitions extends PartitionKeys = NoEntries,
  TRegistry extends ModelRegistry = NoEntries,
> extends CollectionTableBuilder<ModelState> {
  constructor(
    private readonly collectionName: TName,
    state: BuilderState<ModelState>,
  ) {
    super(state);
  }

  /**
   * Declare a shared partition key. Partitions precede models so every model
   * states its participation explicitly.
   */
  addPartition<
    const TPartition extends string,
    const TKey extends readonly [KeySlot, ...KeySlot[]],
  >(
    this: CollectionBuilder<TName, TPartitions, NoEntries>,
    name: TPartition &
      (TPartition extends keyof TPartitions ? never : TPartition),
    config: { readonly key: TKey },
  ): CollectionBuilder<
    TName,
    TPartitions & { readonly [P in TPartition]: TKey },
    NoEntries
  > {
    if (this.state.partitions.has(name)) {
      throw new Error(`Partition "${name}" is already defined.`);
    }
    const partitions = new Map(this.state.partitions);
    partitions.set(name, config.key);
    return new CollectionBuilder(this.collectionName, {
      ...this.state,
      partitions,
    });
  }

  /**
   * Register a model. The model is inferred from its typed discriminator, or
   * supplied explicitly together with its exact index and partition maps:
   * `addModel<Model, typeof indexes, typeof partitions>(type, config)`.
   */
  addModel<
    TModel extends ModelBase,
    const TIndexes extends IndexDeclarations,
    const TMappings extends PartitionMappings<TModel, TPartitions>,
    TOldModel extends ModelBase = never,
    const TFromValueIndexes extends readonly string[] = readonly [],
  >(
    type: TModel['type'] & NewModelType<TModel['type'], TRegistry>,
    config: ModelConfig<TPartitions, TModel, TIndexes, TMappings> & {
      readonly discriminator: ModelDiscriminator<TModel>;
      readonly upgrade?: UpgradeConfig<TOldModel, TModel, TFromValueIndexes>;
    } & ([TOldModel] extends [never]
        ? unknown
        : {
            readonly upgrade: UpgradeConfig<
              TOldModel,
              TModel,
              TFromValueIndexes
            >;
          }),
  ): CollectionBuilder<
    TName,
    TPartitions,
    RegistryWith<TRegistry, TModel, TIndexes, TMappings>
  > {
    const upgrade =
      config.upgrade === undefined
        ? undefined
        : upgradeState(type, config.upgrade);
    const { upgrade: _schemaUpgrade, ...schema } = modelSchemaState(
      this.state,
      type,
      config,
      upgrade,
    );
    const models = new Map(this.state.models);
    models.set(type, {
      ...schema,
      discriminator: modelClassifier(config.discriminator),
      tagOnly: config.discriminator instanceof ModelTag,
      ...(upgrade === undefined ? {} : { upgrade }),
    });
    return new CollectionBuilder(this.collectionName, {
      ...this.state,
      models,
    });
  }

  build(): BuiltCollection<TName, TPartitions, TRegistry> {
    return buildCollection<TName, TPartitions, TRegistry>(
      this.collectionName,
      this.state,
      this.buildSchema(),
    );
  }
}

// ============================================================================
// Schema-first builder
// ============================================================================

type SchemaUpgradeMetadata<TFromValueIndexes extends readonly string[]> = {
  readonly fromVersion: number;
  readonly fromValueIndexes: TFromValueIndexes;
};

type SchemaUpgradeRuntime<
  TOld extends ModelBase,
  TNew extends ModelBase,
  TFromValueIndexes extends readonly string[],
> = Omit<
  UpgradeConfig<TOld, TNew, TFromValueIndexes>,
  'fromVersion' | 'fromValueIndexes'
> & {
  readonly fromVersion?: never;
  readonly fromValueIndexes?: never;
};

type SchemaModelBinding<
  TOld extends ModelBase,
  TNew extends ModelBase,
  TFromValueIndexes extends readonly string[],
> = {
  readonly discriminator: ModelDiscriminator<TNew>;
  readonly upgrade?: SchemaUpgradeRuntime<TOld, TNew, TFromValueIndexes>;
} & ([TOld] extends [never]
  ? { readonly upgrade?: never }
  : { readonly upgrade: SchemaUpgradeRuntime<TOld, TNew, TFromValueIndexes> });

/**
 * Declares collection metadata without runtime classifiers so schema tooling
 * can load it; `buildRuntime` supplies each model's discriminator and upgrade
 * functions through the typed binding map accumulated by `addModel`.
 */
class CollectionSchemaBuilder<
  TName extends string,
  TPartitions extends PartitionKeys = NoEntries,
  TRegistry extends ModelRegistry = NoEntries,
  TBindings extends object = NoEntries,
> extends CollectionTableBuilder<ModelSchemaState> {
  constructor(
    private readonly collectionName: TName,
    state: BuilderState<ModelSchemaState>,
    private readonly bindModels: (
      bindings: TBindings,
    ) => Map<string, ModelState>,
  ) {
    super(state);
  }

  addPartition<
    const TPartition extends string,
    const TKey extends readonly [KeySlot, ...KeySlot[]],
  >(
    this: CollectionSchemaBuilder<TName, TPartitions, NoEntries, NoEntries>,
    name: TPartition &
      (TPartition extends keyof TPartitions ? never : TPartition),
    config: { readonly key: TKey },
  ): CollectionSchemaBuilder<
    TName,
    TPartitions & { readonly [P in TPartition]: TKey },
    NoEntries,
    NoEntries
  > {
    if (this.state.partitions.has(name)) {
      throw new Error(`Partition "${name}" is already defined.`);
    }
    const partitions = new Map(this.state.partitions);
    partitions.set(name, config.key);
    return new CollectionSchemaBuilder(
      this.collectionName,
      { ...this.state, partitions },
      this.bindModels,
    );
  }

  /** Register a model with its exact declaration metadata supplied explicitly. */
  addModel<
    TModel extends ModelBase,
    const TIndexes extends IndexDeclarations,
    const TMappings extends PartitionMappings<TModel, TPartitions>,
    TOldModel extends ModelBase = never,
    const TFromValueIndexes extends readonly string[] = readonly [],
  >(
    type: TModel['type'] & NewModelType<TModel['type'], TRegistry>,
    config: ModelConfig<TPartitions, TModel, TIndexes, TMappings> & {
      readonly upgrade?: SchemaUpgradeMetadata<TFromValueIndexes>;
    } & ([TOldModel] extends [never]
        ? { readonly upgrade?: never }
        : { readonly upgrade: SchemaUpgradeMetadata<TFromValueIndexes> }),
  ): CollectionSchemaBuilder<
    TName,
    TPartitions,
    RegistryWith<TRegistry, TModel, TIndexes, TMappings>,
    TBindings & {
      readonly [K in TModel['type']]: SchemaModelBinding<
        TOldModel,
        TModel,
        TFromValueIndexes
      >;
    }
  > {
    const upgradeMetadata =
      config.upgrade === undefined
        ? undefined
        : {
            fromVersion: config.upgrade.fromVersion,
            fromValueIndexes: [...config.upgrade.fromValueIndexes],
          };
    const schema = modelSchemaState(this.state, type, config, upgradeMetadata);
    const models = new Map(this.state.models);
    models.set(type, schema);
    const bindPrevious = this.bindModels;
    return new CollectionSchemaBuilder(
      this.collectionName,
      { ...this.state, models },
      (
        bindings: TBindings & {
          readonly [K in TModel['type']]: SchemaModelBinding<
            TOldModel,
            TModel,
            TFromValueIndexes
          >;
        },
      ) => {
        const bound = bindPrevious(bindings);
        const binding: SchemaModelBinding<
          TOldModel,
          TModel,
          TFromValueIndexes
        > = bindings[type];
        const { upgrade: _metadata, ...rest } = schema;
        const runtimeUpgrade = binding.upgrade;
        bound.set(type, {
          ...rest,
          discriminator: modelClassifier(binding.discriminator),
          tagOnly: binding.discriminator instanceof ModelTag,
          ...(runtimeUpgrade !== undefined && upgradeMetadata !== undefined
            ? {
                upgrade: upgradeState(type, {
                  ...runtimeUpgrade,
                  fromVersion: upgradeMetadata.fromVersion,
                  fromValueIndexes: upgradeMetadata.fromValueIndexes,
                }),
              }
            : {}),
        });
        return bound;
      },
    );
  }

  /** Bind each declared model's runtime classifier and upgrade functions. */
  buildRuntime(
    bindings: TBindings,
  ): BuiltCollection<TName, TPartitions, TRegistry> {
    return new CollectionBuilder<TName, TPartitions, TRegistry>(
      this.collectionName,
      { ...this.state, models: this.bindModels(bindings) },
    ).build();
  }
}

// ============================================================================
// Public API
// ============================================================================

/**
 * Start building a collection definition.
 *
 * @example
 * ```typescript
 * const library = defineCollection('library-api')
 *   .addPartition('song', { key: [Key.text<Song['id']>()] })
 *   .addModel(Song.typename, {
 *     version: 1,
 *     discriminator: discriminatorByType<Song>(Song.typename),
 *     partitions: { song: ['id'] },
 *     indexes: { byBpm: Index.value({ fields: ['bpm'] }) },
 *   })
 *   .build();
 *
 * await library.bind(driver).models[Song.typename].find(logger, {
 *   filter: { bpm: { operator: Operators.GREATER_THAN, value: 120 } },
 * });
 * ```
 */
export function defineCollection<TName extends string>(
  name: TName,
  options?: { readonly versioned?: boolean },
): CollectionBuilder<TName> {
  return new CollectionBuilder(name, {
    name,
    ...(options?.versioned === true ? { versioned: true } : {}),
    partitions: new Map(),
    models: new Map(),
  });
}

export function defineCollectionSchema<TName extends string>(
  name: TName,
  options?: { readonly versioned?: boolean },
): CollectionSchemaBuilder<TName> {
  return new CollectionSchemaBuilder(
    name,
    {
      name,
      ...(options?.versioned === true ? { versioned: true } : {}),
      partitions: new Map(),
      models: new Map(),
    },
    () => new Map(),
  );
}
