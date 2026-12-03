import type { Logger } from '@inkibra/logger';
import type { FilterExpression } from '@inkibra/filters';
import type { tags } from 'typia/lib/module';
import type { DbResult, DbTransactionError } from './db-result';

/**
 * The driver filter vocabulary: canonical recursive filter expressions keyed
 * by stored field name. Typed model handles prove fields and operands against
 * the declaration before a filter reaches a driver.
 */
export type DalFilter = FilterExpression<Record<string, unknown>>;

// ============================================================================
// Transaction Types
// ============================================================================

/**
 * PostgreSQL transaction isolation levels.
 * Default: `repeatable_read`.
 */
export type TransactionIsolation =
  'read_committed' | 'repeatable_read' | 'serializable';

/**
 * Options for beginning a PostgreSQL transaction
 */
export type TransactionOptions = {
  /** Isolation level (default: 'repeatable_read') */
  isolation?: TransactionIsolation;
};

/**
 * Transaction context - provides transactional operations.
 * Implements AsyncDisposable for use with `await using`.
 *
 * Only an explicit `commit()` saves work. Leaving an `await using` scope
 * without committing — by return, returned failure or throw — rolls back.
 *
 * @example
 * await using tx = await driver.beginTransaction();
 * const inserted = await tx.insert(logger, 'collection', doc);
 * if (inserted.isErr()) return err(inserted.error); // rolled back on exit
 * const committed = await tx.commit();
 */
export interface Transaction extends AsyncDisposable {
  /** Storage view identity bound into continuation cursors; inherited from the driver. */
  readonly readViewIdentity: string;
  /** Get a document by ID within the transaction */
  get<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: T } | undefined>>;
  /** Get multiple documents by ID within the transaction */
  getMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    ids: string[],
    options?: ReadOptions,
  ): Promise<DbResult<{ value: T; cas: Cas }[]>>;
  /** Find documents within the transaction */
  find<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): Promise<DbResult<T[]>>;
  /** Rows of one partition value across its member types, through the partition's index. */
  findPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options?: PartitionReadOptions,
  ): Promise<DbResult<T[]>>;
  select<T extends TypedObjectBase, K extends keyof T & string>(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Promise<DbResult<Pick<T, K>[]>>;
  exists(
    logger: Logger,
    collection: string,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>>;

  /** Insert a new document within the transaction */
  insert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
  ): Promise<DbResult<MutationResult>>;

  /** Insert multiple documents within the transaction */
  insertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;

  /**
   * Insert or update a document within the transaction.
   * CAS is optional - if provided, used as additional safety check.
   */
  upsert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
    options?: UpsertOptions,
  ): Promise<DbResult<MutationResult>>;

  /**
   * Replace a document within the transaction.
   * CAS is optional in transactions - if provided, used as additional check.
   */
  replace<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    cas: Cas | undefined,
    value: T,
    options?: ReplaceOptions,
  ): Promise<DbResult<{ cas: Cas }>>;

  /** Remove a document within the transaction */
  remove(
    logger: Logger,
    collection: string,
    id: string,
    cas?: Cas,
  ): Promise<DbResult<RemoveResult>>;
  softRemove(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<RemoveResult>>;

  restore(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<MutationResult>>;

  /**
   * Count documents matching the given filter within the transaction.
   */
  countFiltered(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
  ): Promise<DbResult<number>>;

  /**
   * Bulk update base columns for documents matching a filter within the
   * transaction. Intended for operations like soft deletes. `selection`
   * bounds it to the first rows in an order.
   */
  bulkUpdate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): Promise<DbResult<{ affected: number }>>;
  aggregate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<T>,
  ): Promise<DbResult<AggregateResult>>;

  /** Explicitly commit the transaction */
  commit(): Promise<DbResult<void, DbTransactionError>>;

  /** Explicitly rollback the transaction */
  rollback(): Promise<DbResult<void, DbTransactionError>>;

  /** Whether the transaction is still active (not committed or rolled back) */
  readonly isActive: boolean;
}

/**
 * Data operations shared by a transaction and a branch checkpoint view.
 * Transaction lifecycle methods are deliberately excluded.
 */
export type DataOperations = Omit<
  Transaction,
  'commit' | 'rollback' | 'isActive' | typeof Symbol.asyncDispose
>;

/**
 * A non-connection view source, such as a branch checkpoint. It exposes data
 * operations and short atomic groups, but no connection-only schema,
 * maintenance, branch, or upgrade capabilities.
 */
export interface ViewSource extends DataOperations {
  beginTransaction(options?: TransactionOptions): Promise<Transaction>;
}
/** RFC 3339 date-time used by DAL-managed record metadata. */
export type DateTime = string & tags.Format<'date-time'>;

/**
 * Base interface for all typed objects in the DAL
 */
export interface TypedObjectBase {
  id: string;
  type: string;
  version?: number;
  modified: DateTime;
  created: DateTime;
  deleted?: DateTime;
}

/**
 * Partition descriptor for grouping related records across types
 * Example: "post_partition" groups post and comment records under a single postId
 */
export type PartitionDescriptor<
  PartitionName extends string,
  Model extends TypedObjectBase,
  Field extends keyof Model & string,
> = {
  name: PartitionName;
  valueField: Field;
};

/**
 * CAS (Compare-And-Swap) token for optimistic locking
 */
export type Cas = {
  value: string;
};

/**
 * Mutation result from insert/update/delete operations
 */
export type MutationResult = {
  cas: Cas;
};

/**
 * Result of a delete.
 *
 * `removed` distinguishes "the row was there and is now gone" from "no row
 * matched the id". Without it both outcomes are an `ok` carrying the synthetic
 * CAS `{ value: '0' }`, so callers counting deletions overcount absent ids and
 * callers probing several candidate ids stop at the first non-error.
 *
 * Only reachable as `false` on the no-CAS path: a CAS-guarded delete that
 * matches nothing already fails with a CAS-mismatch error.
 */
export type RemoveResult = MutationResult & {
  removed: boolean;
};

/** Guarded top-level field replacement; undefined removes a payload field. IDs never change. */
export type BulkUpdate<T extends TypedObjectBase> = Partial<Omit<T, 'id'>>;

/**
 * Options for upsert operations
 */
export type UpsertOptions = {
  /**
   * Optional CAS token for optimistic concurrency.
   * If provided and the document exists, the update must match the CAS.
   * If the document does not exist, the insert should succeed (CAS is ignored).
   */
  cas?: Cas;
};

/**
 * A declared named access path. The tuple is intentionally non-empty: a
 * declaration without fields cannot describe a query capability.
 */
export type IndexFieldTuple = readonly [string, ...string[]];

export type IndexUniqueness = {
  readonly unique?: boolean;
  readonly uniquenessScope?: 'allRecords' | 'liveRecords';
};

export type IndexDeclaration =
  | ({
      readonly kind: 'value';
      readonly fields: IndexFieldTuple;
      /** Compact null/absence bit instead of the named field's payload. */
      readonly presence?: string;
    } & IndexUniqueness)
  | {
      readonly kind: 'array';
      readonly fields: IndexFieldTuple;
    }
  | {
      readonly kind: 'substring';
      readonly fields: IndexFieldTuple;
    }
  | {
      readonly kind: 'fullText';
      readonly fields: IndexFieldTuple;
    };

export type IndexDeclarations = Readonly<Record<string, IndexDeclaration>>;

export type ReadOptions = {
  readonly includeDeleted?: boolean;
};

/**
 * `includeDeleted` replaces a soft-deleted row too, keeping the `deleted` the
 * value carries: stored-model upgrades convert tombstones in place. Without it
 * a deleted row is a CAS mismatch.
 */
export type ReplaceOptions = {
  readonly includeDeleted?: boolean;
};

/** Internal point-read scope; the primary key bounds work before this predicate. */
export type PointReadOptions = ReadOptions & {
  readonly scope?: {
    readonly type: string;
    readonly filter: DalFilter;
  };
};

export type SearchOptions = {
  readonly index: string;
  readonly text: string;
  readonly mode: 'all' | 'any' | 'phrase';
};

export type RelationshipQuery = {
  readonly partition: string;
  readonly model: string;
  readonly filter?: FilterExpression<Record<string, unknown>>;
  readonly includeDeleted?: boolean;
};

/** Observed values at round((count - 1) * p), never interpolated. */
export type NumericQuartiles<T = number> = Readonly<{
  min: T;
  lowerQuartile: T;
  median: T;
  upperQuartile: T;
  max: T;
}>;

export type AggregateOperation =
  | { readonly operation: 'count' }
  | { readonly operation: 'distinct'; readonly field: string }
  | { readonly operation: 'range'; readonly field: string }
  /**
   * Sum of a numeric field; absent and non-numeric values add nothing, and an
   * array adds each distinct element once per record.
   */
  | { readonly operation: 'sum'; readonly field: string }
  | { readonly operation: 'quartiles'; readonly field: string }
  | {
      readonly operation: 'groupCount';
      readonly field: string;
      /** Default counts each array value once per record. */
      readonly arrayMode?: 'occurrences';
    };

export type AggregateRequest<T extends TypedObjectBase = TypedObjectBase> =
  Readonly<{
    query: FindOptions<T>;
    aggregate: AggregateOperation;
  }>;

export type AggregateResult =
  | { readonly operation: 'count'; readonly value: number }
  | { readonly operation: 'distinct'; readonly value: readonly unknown[] }
  | { readonly operation: 'quartiles'; readonly value: NumericQuartiles | null }
  | {
      readonly operation: 'range';
      readonly value: { readonly min: number; readonly max: number } | null;
    }
  | { readonly operation: 'sum'; readonly value: number }
  | {
      readonly operation: 'groupCount';
      readonly value: readonly {
        readonly value: unknown;
        readonly count: number;
      }[];
    };

/**
 * Index configuration used by driver schema discovery. `kind`/`fields` are
 * retained alongside the legacy physical fields for existing hand-written
 * schemas and are the authoritative declaration for new builders.
 */
export type IndexConfig = {
  fields: string[];
  physicalFields?: string[];
  name?: string;
  unique?: boolean;
  uniquenessScope?: 'allRecords' | 'liveRecords';
  kind?: IndexDeclaration['kind'];
  presence?: string;
  /** Restrict the physical index to one model type. */
  typeFilter?: string;
};

/**
 * Generated column configuration
 */
export type GeneratedColumnConfig = {
  name: string;
  expression: string;
  stored?: boolean;
};

/**
 * DAL configuration for a specific type (imported from collections.ts)
 * This is a minimal definition needed for driver.ts to avoid circular dependency
 */
export type DALConfigForDriver<
  TModel extends TypedObjectBase = TypedObjectBase & Record<string, unknown>,
> = {
  type: TModel['type'];
  version?: TModel['version'];
  /** Authoritative named access-path declarations for this model. */
  indexes?: IndexDeclarations;
  /**
   * Legacy migration/index metadata retained while old rows are upgraded.
   * New declarations should use `indexes`.
   */
  valueIndexes?: Array<keyof TModel & string>;
  numericIndexes?: Array<keyof TModel & string>;
  arrayIndexes?: Array<keyof TModel & string>;
  partitions?: Array<
    PartitionDescriptor<string, TModel, keyof TModel & string>
  >;
  /** Exact named partition mappings, including explicit null opt-outs. */
  partitionMappings?: Readonly<
    Record<string, readonly (keyof TModel & string)[] | null>
  >;
};

/**
 * One index per partition: each member type's key fields (one per key slot),
 * then `created, id`. See partition-index.ts.
 */
export type PartitionIndexConfig = {
  readonly name: string;
  readonly partition: string;
  readonly members: readonly {
    readonly type: string;
    readonly fields: readonly string[];
  }[];
};

export type CollectionSchema = {
  name: string;
  versioned?: boolean;
  partitions?: string[];
  indexes?: IndexConfig[];
  partitionIndexes?: PartitionIndexConfig[];
  generatedColumns?: GeneratedColumnConfig[];
  dals?: DALConfigForDriver[];
};

/** Keyset position in a partition's `(created, id)` order. */
export type PartitionCursor = {
  readonly created: DateTime;
  readonly id: string;
};

/** A partition read: one seek on the partition's index, in `(created, id)` order. */
export type PartitionReadOptions = {
  /** Member types to return; all members when omitted. */
  readonly types?: readonly string[];
  readonly direction?: 'ASC' | 'DESC';
  /** Omitted reads the whole partition. */
  readonly limit?: number;
  /** Continue after this position, in `direction`. */
  readonly after?: PartitionCursor;
  readonly includeDeleted?: boolean;
};

export type OrderByTerm<TField extends PropertyKey> = {
  field: TField;
  direction: 'ASC' | 'DESC';
};

export type OrderBy<TField extends PropertyKey> =
  OrderByTerm<TField> | readonly OrderByTerm<TField>[];

/** Bounds a bulk mutation to the first `limit` matching rows in `orderBy` order. */
export type BulkSelection = {
  readonly orderBy: OrderBy<string>;
  readonly limit: number & tags.Type<'uint32'> & tags.Minimum<1>;
};

export type PurgeDeletedOptions = BulkSelection & {
  readonly filter: DalFilter;
  /** Only rows deleted before this instant: a grace window after deletion. */
  readonly deletedBefore: string;
};

export function normalizeOrderBy<TField extends PropertyKey>(
  orderBy: OrderBy<TField>,
): readonly OrderByTerm<TField>[] {
  if ('field' in orderBy) return [orderBy];
  return orderBy;
}

/** SQLite read planning; other backends retain their native optimizer. */
export type SqliteIndexSelection = 'optimizer' | 'declared';

/**
 * Query options for find operations
 */
export type FindOptions<T extends TypedObjectBase> = {
  /** Override the SQLite driver's read-planning mode. Unsupported enforced shapes fail. */
  sqliteIndexSelection?: SqliteIndexSelection;
  /** Omitted/null uses the operation default; Infinity explicitly removes the SQL result limit. */
  limit?: number | null;
  offset?: number;
  filter?: DalFilter;
  /**
   * The part of `filter` that selects rows through their access path; the rest
   * only tests the rows it selects (a model handle's `refine`). Drivers apply
   * `filter` in full; planners choose a path from this when it is present.
   */
  narrowing?: DalFilter;
  /** Lowest-ID representative per non-null field value within this population.
   * Selection filters apply after representative choice; null/absent values
   * remain independent records. */
  distinctBy?: { readonly field: string; readonly within?: DalFilter };
  search?: SearchOptions;
  having?: readonly RelationshipQuery[];
  lacking?: readonly RelationshipQuery[];
  includeDeleted?: boolean;
  orderBy?: OrderBy<(keyof T & string) | 'created' | 'modified'> | 'relevance';
  /** Stable FNV-1a order of seed + ':' + ID, with ID as the collision tie-break. */
  seededOrder?: { readonly seed: string };
};

/**
 * Options for ensureCollection
 */
export type EnsureCollectionOptions = {
  /**
   * If true, create tables/indexes if they don't exist.
   * This is intended for explicit startup bootstrap in development environments.
   * Request-time usage is forbidden.
   * If false (default), only validate that the schema matches.
   * Use drizzle-kit push for production schema migrations.
   */
  createIfNotExists?: boolean;
  /**
   * If true, throw an error when schema mismatches are found (for tests).
   * If false (default), only log a warning and continue.
   */
  strict?: boolean;
};

/**
 * A source that compiles queries from collection schemas it was told about.
 * Binding a collection describes it (no I/O), so a source that never ran
 * `initialize` (a Worker's per-request driver over an externally managed
 * schema) still compiles indexed and nested-path filters as initialized
 * sources do.
 */
export type CollectionSchemaRegistry = {
  describeCollection(schema: CollectionSchema): void;
};

export function isCollectionSchemaRegistry(
  source: object,
): source is CollectionSchemaRegistry {
  return 'describeCollection' in source;
}

/**
 * Generic driver interface that all backend-specific drivers must implement
 */
/**
 * A short-lived branch view. The branch owns the pinned source; callers must
 * not hold a SQL transaction open while awaiting scripts or provider work.
 */
export type DalBranch = {
  readonly checkpoint: () => Promise<DbResult<DalCheckpoint>>;
  readonly retire: () => Promise<DbResult<void>>;
};

/**
 * A script checkpoint over one branch source. `source` is the only DAL source
 * accepted by branch-bound collection handles; accept/discard close the
 * checkpoint without rebinding ordinary collections.
 */
export type DalCheckpoint = {
  readonly source: ViewSource;
  readonly accept: () => Promise<DbResult<void>>;
  readonly discard: () => Promise<DbResult<void>>;
};

export interface Driver {
  /** Transactions inherit this identity; distinct branch views must not share it. */
  readonly readViewIdentity: string;
  /**
   * Ensure a collection exists with the given schema.
   * Intended for service startup/bootstrap only (never request path).
   * By default, validates that the database schema matches expectations.
   * Pass createIfNotExists: true only for explicit development bootstrap.
   */
  ensureCollection(
    logger: Logger,
    schema: CollectionSchema,
    options?: EnsureCollectionOptions,
  ): Promise<void>;

  /**
   * Report whether the collection's physical storage has been provisioned in
   * this database, without creating or validating anything. Registration of
   * an externally managed schema does not count as provisioning.
   */
  hasCollection(logger: Logger, collection: string): Promise<DbResult<boolean>>;

  /**
   * Ensure an index exists on the given collection
   */
  ensureIndex(
    logger: Logger,
    collection: string,
    index: IndexConfig,
    typeFilter?: string,
  ): Promise<void>;

  /**
   * Find documents matching the given criteria
   */
  find<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): Promise<DbResult<T[]>>;
  /** Rows of one partition value across its member types, through the partition's index. */
  findPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options?: PartitionReadOptions,
  ): Promise<DbResult<T[]>>;
  /** Return only selected stored fields; excluded payloads never cross the driver boundary. */
  select<T extends TypedObjectBase, K extends keyof T & string>(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Promise<DbResult<Pick<T, K>[]>>;

  /**
   * Get a single document by ID
   */
  get<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    id: string,
    options?: PointReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: T } | undefined>>;

  /**
   * Get multiple documents by IDs
   */
  getMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    ids: string[],
    options?: ReadOptions,
  ): Promise<DbResult<{ value: T; cas: Cas }[]>>;

  /**
   * Check if a document exists
   */
  exists(
    logger: Logger,
    collection: string,
    id: string,
    options?: ReadOptions,
  ): Promise<DbResult<boolean>>;

  /**
   * Insert a new document
   */
  insert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
  ): Promise<DbResult<MutationResult>>;

  /**
   * Insert multiple documents
   */
  insertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;

  /**
   * Insert or update a document by ID.
   * If opts.cas is provided and the document exists, the update must match the CAS.
   * If the document does not exist, an insert should succeed (CAS is ignored).
   */
  upsert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
    options?: UpsertOptions,
  ): Promise<DbResult<MutationResult>>;

  /**
   * Insert or update multiple documents by ID in a single round-trip.
   * Does not support CAS — all rows are unconditionally upserted.
   */
  upsertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;

  /**
   * Replace a document with CAS check
   */
  replace<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    cas: Cas,
    value: T,
    options?: ReplaceOptions,
  ): Promise<DbResult<{ cas: Cas }>>;

  /**
   * Physically purge a document for maintenance.
   */
  remove(
    logger: Logger,
    collection: string,
    id: string,
    cas?: Cas,
  ): Promise<DbResult<RemoveResult>>;

  /** Atomically mark a retained document deleted. */
  softRemove(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<RemoveResult>>;

  /** Atomically clear deletion, retaining identity and enforcing uniqueness. */
  restore(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<MutationResult>>;

  /**
   * Count documents matching the given filter
   */
  countFiltered(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
  ): Promise<DbResult<number>>;

  /**
   * Update only supplied fields on documents matching a filter.
   * Payload objects replace their whole field; this is not a recursive merge.
   * `selection` bounds it to the first rows in an order.
   */
  bulkUpdate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): Promise<DbResult<{ affected: number }>>;
  /**
   * Physically remove soft-deleted documents of one model type: those matching
   * `filter` whose deletion is older than `deletedBefore`, at most `limit`,
   * first in `orderBy` order. Each removed identity keeps its CAS floor, so
   * tokens are never reused. Nonversioned collections only; versioned storage
   * clears tombstones with `purgeSupersededRevisions`.
   */
  purgeDeleted?(
    logger: Logger,
    collection: string,
    type: string,
    options: PurgeDeletedOptions,
  ): Promise<DbResult<{ readonly removed: number }>>;
  /**
   * Execute a database-native aggregate over the complete matching scope.
   * Drivers must not fetch a page and aggregate in application memory.
   */
  aggregate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<T>,
  ): Promise<DbResult<AggregateResult>>;

  /**
   * Optional versioned-storage capability. Presence is the capability guard;
   * ordinary drivers remain nonversioned and must not be silently rebound.
   */
  readonly openBranch?: VersionedDriver['openBranch'];
  readonly collectHistory?: VersionedDriver['collectHistory'];
  readonly purgeSupersededRevisions?: VersionedDriver['purgeSupersededRevisions'];
  readonly migrateVersionedCollection?: VersionedDriver['migrateVersionedCollection'];
  /**
   * Find all documents in a partition across multiple types
   * Used for partition-aware querying (e.g., get all posts + comments for a postId)
   */
  findByPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partitionName: string,
    partitionValue: string,
    types?: string[],
    options?: Omit<FindOptions<T>, 'filter'>,
  ): Promise<DbResult<T[]>>;

  /**
   * List the distinct values of a declared partition column — the set of
   * partition groups that exist (e.g. every constructId with rows in
   * construct_vfs). Values are the generated column's text (JSON extraction
   * yields text regardless of the source field's JSON type), sorted
   * ascending, excluding soft-deleted rows and NULL partition cells.
   * Implementations MUST refuse an undeclared partition with an error —
   * never fall back to an unindexed scan.
   */
  listDistinctPartitionValues(
    logger: Logger,
    collection: string,
    partitionName: string,
    options?: { types?: string[] },
  ): Promise<DbResult<string[]>>;

  /**
   * Disconnect from the database
   */
  disconnect(): Promise<void>;

  /**
   * Begin a new transaction. Under `await using`, scope exit without an
   * explicit `commit()` rolls back.
   *
   * Default isolation: `repeatable_read`.
   */
  beginTransaction(options?: TransactionOptions): Promise<Transaction>;
}
export interface VersionedDriver extends Driver {
  openBranch(): Promise<DbResult<DalBranch>>;
  collectHistory(
    logger: Logger,
    options?: { readonly batchSize?: number },
  ): Promise<DbResult<{ readonly removed: number }>>;
  migrateVersionedCollection(
    logger: Logger,
    schema: CollectionSchema,
  ): Promise<DbResult<void>>;
  /** Index-only removal of superseded revisions in an id range; see Durable SQLite. */
  purgeSupersededRevisions?(
    logger: Logger,
    collection: string,
    options: {
      readonly idPrefix: string;
      readonly limit?: number;
      readonly tombstones?: boolean;
    },
  ): Promise<DbResult<{ readonly removed: number }>>;
}
