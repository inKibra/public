import type { Logger } from '@inkibra/logger';
import { serializeError } from '@inkibra/error-base';
import { err, ok } from 'neverthrow';
import { DALErrors, type DbQueryError } from '../error-codes';
import type { DbResult } from '../db-result';
import {
  currentReadBudget,
  ReadBudget,
  ReadSafetyFailure,
  STANDALONE_READ_BUDGET,
} from '../read-safety';
import type {
  AggregateRequest,
  AggregateResult,
  BulkSelection,
  BulkUpdate,
  PurgeDeletedOptions,
  Cas,
  DalFilter,
  DataOperations,
  FindOptions,
  PartitionReadOptions,
  MutationResult,
  PointReadOptions,
  ReadOptions,
  RemoveResult,
  ReplaceOptions,
  TypedObjectBase,
  UpsertOptions,
} from '../driver';
import {
  casOf,
  decodeRow,
  StoreError,
  type SqliteStore,
} from './durable-sqlite-store';

export function sqliteErrorMessage(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  let current = error;
  while (!seen.has(current)) {
    seen.add(current);
    if (!(current instanceof Error)) {
      messages.push(String(current));
      break;
    }
    messages.push(current.message);
    current = current.cause;
    if (current === undefined) break;
  }
  return messages.join(': ');
}

export function sqliteQueryError(
  operation: string,
  error: unknown,
): DbQueryError {
  if (error instanceof ReadSafetyFailure) return error.error;
  const reason = sqliteErrorMessage(error);
  const kind =
    error instanceof StoreError
      ? error.code === 'retired'
        ? 'retired-view'
        : error.code === 'cas'
          ? 'cas-conflict'
          : error.code === 'invalid-query'
            ? 'invalid-query'
            : 'database'
      : /\bno such index\b|\bno query solution\b/i.test(reason)
        ? 'invalid-query'
        : 'database';
  return DALErrors.dbQuery(
    `${operation}: ${reason}`,
    /\bunique constraint failed\b/i.test(reason)
      ? { code: '23505', detail: reason }
      : undefined,
    kind,
  );
}

/** The host owns admission and atomicity; every source uses the same store operations. */
export abstract class SqliteOperations implements DataOperations {
  abstract readonly readViewIdentity: string;
  protected abstract withStore<T>(work: (store: SqliteStore) => T): T;

  protected execute<T>(
    logger: Logger,
    operation: string,
    work: (store: SqliteStore) => T,
  ): DbResult<T> {
    return this.guarded(logger, operation, () => this.withStore(work));
  }

  /** Runs `run` under a read budget and reports its failure as a query error. */
  protected guarded<T>(
    logger: Logger,
    operation: string,
    run: () => T,
  ): DbResult<T> {
    try {
      const value =
        currentReadBudget() === undefined
          ? new ReadBudget(STANDALONE_READ_BUDGET).run(run)
          : run();
      return ok({ value });
    } catch (error) {
      if (!(error instanceof ReadSafetyFailure)) {
        // workerd console serialization keeps only own enumerable fields.
        logger.warn(`Durable SQLite ${operation} failed`, {
          error: serializeError(error),
        });
      }
      return err(sqliteQueryError(operation, error));
    }
  }
  async get<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    id: string,
    options: PointReadOptions = {},
  ): Promise<DbResult<{ cas: Cas; value: T } | undefined>> {
    return this.execute(logger, 'get', (store) => {
      const row = store.get(collection, id, options);
      return row === undefined
        ? undefined
        : { cas: casOf(row), value: decodeRow<T>(row) };
    });
  }

  async getMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    ids: string[],
    options: ReadOptions = {},
  ): Promise<DbResult<{ cas: Cas; value: T }[]>> {
    return this.execute(logger, 'getMany', (store) =>
      ids.flatMap((id) => {
        const row = store.get(collection, id, options);
        return row === undefined
          ? []
          : [{ cas: casOf(row), value: decodeRow<T>(row) }];
      }),
    );
  }

  async find<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    options: FindOptions<T>,
  ): Promise<DbResult<T[]>> {
    return this.execute(logger, 'find', (store) =>
      store.find(collection, type, options).map((row) => decodeRow<T>(row)),
    );
  }

  async findPartition<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    partition: string,
    key: readonly string[],
    options: PartitionReadOptions = {},
  ): Promise<DbResult<T[]>> {
    return this.execute(logger, 'findPartition', (store) =>
      store
        .findPartition(collection, partition, key, options)
        .map((row) => decodeRow<T>(row)),
    );
  }

  async select<T extends TypedObjectBase, K extends keyof T & string>(
    logger: Logger,
    collection: string,
    type: string,
    fields: readonly K[],
    options: FindOptions<T>,
  ): Promise<DbResult<Pick<T, K>[]>> {
    return this.execute(logger, 'select', (store) =>
      store.select<T, K>(collection, type, fields, options),
    );
  }

  async exists(
    logger: Logger,
    collection: string,
    id: string,
    options: ReadOptions = {},
  ): Promise<DbResult<boolean>> {
    return this.execute(
      logger,
      'exists',
      (store) => store.get(collection, id, options) !== undefined,
    );
  }
  async insert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
  ): Promise<DbResult<MutationResult>> {
    return this.execute(logger, 'insert', (store) =>
      store.insert(collection, value),
    );
  }

  async insertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    if (currentReadBudget() === undefined) {
      return new ReadBudget(STANDALONE_READ_BUDGET).run(() =>
        this.insertMany(logger, collection, values),
      );
    }
    const admission = this.execute(logger, 'insertMany', () => undefined);
    if (admission.isErr()) return err(admission.error);
    const settled: PromiseSettledResult<MutationResult>[] = [];
    for (const value of values) {
      const result = await this.insert(logger, collection, value);
      if (result.isErr() && result.error.data.kind === 'read-budget-exceeded') {
        return err(result.error);
      }
      settled.push(
        result.isOk()
          ? { status: 'fulfilled', value: result.value.value }
          : { status: 'rejected', reason: result.error },
      );
    }
    return ok({ value: settled });
  }

  async upsert<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    value: T,
    options: UpsertOptions = {},
  ): Promise<DbResult<MutationResult>> {
    return this.execute(logger, 'upsert', (store) =>
      store.upsert(collection, value, options),
    );
  }

  async upsertMany<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    values: T[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    return this.execute(logger, 'upsertMany', (store) =>
      values.map((value) => ({
        status: 'fulfilled',
        value: store.upsert(collection, value, {}),
      })),
    );
  }

  async replace<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    cas: Cas | undefined,
    value: T,
    options?: ReplaceOptions,
  ): Promise<DbResult<MutationResult>> {
    return this.execute(logger, 'replace', (store) =>
      store.replace(collection, cas, value, options),
    );
  }

  async remove(
    logger: Logger,
    collection: string,
    id: string,
    cas?: Cas,
  ): Promise<DbResult<RemoveResult>> {
    return this.execute(logger, 'remove', (store) =>
      store.remove(collection, id, cas),
    );
  }

  async softRemove(
    logger: Logger,
    collection: string,
    type: string,
    id: string,
    cas?: Cas,
    modified?: TypedObjectBase['modified'],
  ): Promise<DbResult<RemoveResult>> {
    return this.execute(logger, 'softRemove', (store) =>
      store.softRemove(collection, type, id, cas, modified),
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
    return this.execute(logger, 'restore', (store) =>
      store.restore(collection, type, id, cas, modified),
    );
  }

  async countFiltered(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
  ): Promise<DbResult<number>> {
    return this.execute(logger, 'countFiltered', (store) =>
      store.count(collection, type, filter),
    );
  }

  async bulkUpdate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    filter: DalFilter,
    updates: BulkUpdate<T>,
    selection?: BulkSelection,
  ): Promise<DbResult<{ affected: number }>> {
    return this.execute(logger, 'bulkUpdate', (store) => ({
      affected: store.bulkUpdate(collection, type, filter, updates, selection),
    }));
  }

  async purgeDeleted(
    logger: Logger,
    collection: string,
    type: string,
    options: PurgeDeletedOptions,
  ): Promise<DbResult<{ readonly removed: number }>> {
    return this.execute(logger, 'purgeDeleted', (store) => ({
      removed: store.purgeDeleted(collection, type, options),
    }));
  }

  async aggregate<T extends TypedObjectBase>(
    logger: Logger,
    collection: string,
    type: string,
    request: AggregateRequest<T>,
  ): Promise<DbResult<AggregateResult>> {
    return this.execute(logger, 'aggregate', (store) =>
      store.aggregate(collection, type, request.query, request.aggregate),
    );
  }
}
