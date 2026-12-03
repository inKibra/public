import type {
  CellAlarm,
  CellAlarmHandler,
  CellAlarmRegistry,
  CellAlarmTransactionRegistry,
} from '@inkibra/cell';
import {
  toIsoDateTime,
  type IsoDateTime,
} from '@inkibra/api-base/constants/timestamp';
import { Filter } from '@inkibra/observable-cache';
import type { Cas, DbOk, Driver, Transaction } from '@inkibra/dal-connection';
import type { Result } from 'neverthrow';
import type { Logger } from '@inkibra/logger';
import {
  defineError,
  summarizeError,
  toThrowable,
  type ErrorDescriptorType,
} from '@inkibra/error-base';
import type { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import {
  CELL_ALARM_TYPE,
  cellAlarmCollection,
  type CellAlarmBoundModelDAL,
  type CellAlarmModelDAL,
  type CellAlarmRecord,
} from './cell-alarm-collection';

/**
 * A due alarm whose handler this cell no longer registers (a release removed
 * or renamed it). Recorded as the run's failure, so the platform retries.
 */
export const CellAlarmHandlerMissing = defineError<
  'CELL_ALARM_HANDLER_MISSING',
  { alarm: string }
>(
  'CELL_ALARM_HANDLER_MISSING',
).message<'Cell alarm handler is not registered'>();
export type CellAlarmHandlerMissing = ErrorDescriptorType<
  typeof CellAlarmHandlerMissing
>;

type PersistedCellAlarm = {
  value: CellAlarmRecord;
  cas: Cas;
};

type CellAlarmStorage = Pick<
  DurableObjectStorage,
  'getAlarm' | 'setAlarm' | 'deleteAlarm'
>;
type CellAlarmDataSource = CellAlarmModelDAL | CellAlarmBoundModelDAL;

export type CellAlarmCoordinator = CellAlarmRegistry & {
  initialize: () => Promise<void>;
  restore: () => Promise<void>;
  runDue: (now: number) => Promise<void>;
  bindTransaction: (transaction: Transaction) => CellAlarmTransactionRegistry;
};

export async function provisionCellAlarmStorage(
  driver: DurableSqliteDriver,
  logger: Logger,
): Promise<void> {
  await cellAlarmCollection.initialize(logger, driver, {
    createIfNotExists: true,
    strict: true,
  });
}

function unwrap<T, E>(result: Result<DbOk<T>, E>): T {
  if (result.isErr()) throw result.error;
  return result.value.value;
}

export function createCellAlarmCoordinator(
  storage: CellAlarmStorage,
  driver: Driver,
  logger: Logger,
  clock: () => number = Date.now,
  schemaManagement?: 'external',
  admit?: () => void,
  /** The cell these alarms belong to, named in failure records. */
  cellAddress?: string,
): CellAlarmCoordinator {
  const handlers = new Map<string, CellAlarmHandler>();
  const executingGeneration = new Map<string, string>();
  let serial = Promise.resolve();
  let changeVersion = 0;
  let wakeCurrent: (() => void) | undefined;
  let invocation: Promise<void> | undefined;
  function notifyChanged(): void {
    changeVersion += 1;
    wakeCurrent?.();
  }

  function serialize<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = serial.then(operation, operation);
    serial = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function initialize(): Promise<void> {
    await cellAlarmCollection.initialize(logger, driver, {
      createIfNotExists: schemaManagement !== 'external',
      strict: true,
    });
  }

  async function readNextFrom(
    source: CellAlarmDataSource,
  ): Promise<number | undefined> {
    const result = await source.find(logger, {
      orderBy: [
        { field: 'scheduledAt', direction: 'ASC' },
        { field: 'name', direction: 'ASC' },
      ],
      limit: 1,
    });
    const scheduledAt = unwrap(result)[0]?.scheduledAt;
    return scheduledAt === undefined
      ? undefined
      : toPersistedTimestamp(scheduledAt);
  }

  async function reconcilePlatformAlarmAt(
    next: number | undefined,
  ): Promise<void> {
    const current = await storage.getAlarm();
    if (next === undefined) {
      if (current !== null) await storage.deleteAlarm();
      return;
    }
    const now = clock();
    const alreadyDue = current !== null && current <= now && next <= now;
    admit?.();
    if (current !== next && !alreadyDue) await storage.setAlarm(next);
  }

  async function reconcilePlatformAlarmFrom(
    source: CellAlarmDataSource,
  ): Promise<void> {
    await reconcilePlatformAlarmAt(await readNextFrom(source));
  }

  async function withTransaction<T>(
    operation: (source: CellAlarmBoundModelDAL) => Promise<T>,
  ): Promise<T> {
    const transaction = await driver.beginTransaction();
    try {
      const result = await operation(
        cellAlarmCollection.bind(transaction).models.CELL_ALARM,
      );
      unwrap(await transaction.commit());
      return result;
    } catch (cause) {
      if (transaction.isActive) {
        try {
          const rolledBack = await transaction.rollback();
          if (rolledBack.isErr()) {
            logger.error('Cell alarm transaction rollback failed', {
              error: rolledBack.error,
              cause,
            });
          }
        } catch (rollbackError) {
          logger.error('Cell alarm transaction rollback threw', {
            rollbackError,
            cause,
          });
        }
      }
      throw cause;
    }
  }

  async function reconcilePlatformAlarm(): Promise<void> {
    await withTransaction((source) => reconcilePlatformAlarmFrom(source));
  }

  function toTimestamp(scheduledAt: number | Date): number {
    const timestamp =
      scheduledAt instanceof Date ? scheduledAt.getTime() : scheduledAt;
    if (!Number.isFinite(timestamp)) {
      throw new RangeError('Cell alarm timestamp must be finite.');
    }
    return timestamp;
  }

  function toPersistedTimestamp(scheduledAt: IsoDateTime): number {
    const timestamp = Date.parse(scheduledAt);
    if (!Number.isFinite(timestamp)) {
      throw new RangeError(
        'Persisted cell alarm timestamp must be valid ISO date-time.',
      );
    }
    return timestamp;
  }

  function toRecord(
    name: string,
    scheduledAt: IsoDateTime,
    generation: string,
  ): CellAlarmRecord {
    const timestamp = toIsoDateTime(new Date());
    return {
      id: name,
      type: CELL_ALARM_TYPE,
      name,
      scheduledAt,
      generation,
      version: 0,
      created: timestamp,
      modified: timestamp,
    };
  }

  async function scheduleIn(
    source: CellAlarmDataSource,
    name: string,
    scheduledAt: number | Date,
  ): Promise<boolean> {
    const timestamp = toTimestamp(scheduledAt);
    const persistedAt = toIsoDateTime(new Date(timestamp));
    const current = unwrap(
      await source.get(logger, name, { includeDeleted: true }),
    );
    const executing = executingGeneration.get(name);
    if (
      current !== undefined &&
      current.value.deleted === undefined &&
      current.value.scheduledAt === persistedAt &&
      current.value.generation !== executing
    ) {
      return false;
    }
    const cas =
      current !== undefined && current.value.deleted !== undefined
        ? unwrap(await source.restore(logger, name, { cas: current.cas })).cas
        : current?.cas;
    const generation = crypto.randomUUID();
    unwrap(
      await source.upsert(logger, toRecord(name, persistedAt, generation), {
        cas,
      }),
    );
    return true;
  }
  async function cancelIn(
    source: CellAlarmDataSource,
    name: string,
  ): Promise<void> {
    const current = unwrap(await source.get(logger, name));
    if (current === undefined) return;
    unwrap(await source.remove(logger, name, { cas: current.cas }));
  }
  function register(name: string, handler: CellAlarmHandler): CellAlarm {
    if (name.length === 0)
      throw new Error('Cell alarm registration requires a name.');
    if (handlers.has(name)) {
      throw new Error(`Cell alarm handler "${name}" is already registered.`);
    }
    handlers.set(name, handler);
    return {
      schedule: (scheduledAt) =>
        serialize(async () => {
          await withTransaction(async (source) => {
            await scheduleIn(source, name, scheduledAt);
            await reconcilePlatformAlarmFrom(source);
          });
          notifyChanged();
        }),
      cancel: () =>
        serialize(async () => {
          const changed = await withTransaction(async (source) => {
            const current = unwrap(await source.get(logger, name));
            if (current === undefined) return false;
            await cancelIn(source, name);
            await reconcilePlatformAlarmFrom(source);
            return true;
          });
          if (changed) notifyChanged();
        }),
    };
  }

  async function readDueFrom(
    source: CellAlarmDataSource,
    now: number,
  ): Promise<PersistedCellAlarm[]> {
    const found = await source.find(logger, {
      filter: {
        scheduledAt: {
          operator: Filter.Operators.LESS_THAN,
          value: toIsoDateTime(new Date(now + 1)),
        },
      },
      orderBy: [
        { field: 'scheduledAt', direction: 'ASC' },
        { field: 'name', direction: 'ASC' },
      ],
    });
    const rows = unwrap(found);
    if (rows.length === 0) return [];
    const fetched = unwrap(
      await source.getMany(
        logger,
        rows.map((row) => row.id),
      ),
    );
    const byId = new Map(fetched.map((row) => [row.value.id, row]));
    return rows.flatMap((row) => {
      const persisted = byId.get(row.id);
      return persisted === undefined ? [] : [persisted];
    });
  }

  async function readDue(now: number): Promise<PersistedCellAlarm[]> {
    return withTransaction((source) => readDueFrom(source, now));
  }

  async function acknowledge(row: PersistedCellAlarm): Promise<void> {
    await serialize(async () => {
      await withTransaction(async (source) => {
        const current = unwrap(await source.get(logger, row.value.id));
        if (
          current === undefined ||
          current.value.generation !== row.value.generation
        )
          return;
        await cancelIn(source, row.value.name);
        await reconcilePlatformAlarmFrom(source);
      });
    });
  }

  async function executeDue(initialNow: number): Promise<void> {
    const active = new Set<string>();
    const attempted = new Map<string, string>();
    const failures: unknown[] = [];
    // The platform reports only the thrown aggregate; each failure is logged
    // here with the alarm it belongs to, or the cause is lost.
    const fail = (row: CellAlarmRecord, error: unknown): void => {
      failures.push(error);
      logger.error('Cell alarm handler failed', {
        alarm: row.name,
        scheduledAt: row.scheduledAt,
        ...(cellAddress === undefined ? {} : { cellAddress }),
        // No error `data`: it can hold the payload that failed.
        error: summarizeError(error),
      });
    };
    let now = initialNow;
    const eligible = (row: CellAlarmRecord) =>
      !active.has(row.name) && attempted.get(row.name) !== row.generation;
    for (;;) {
      const due = await readDue(now);
      for (const row of due) {
        if (!eligible(row.value)) continue;
        attempted.set(row.value.name, row.value.generation);
        const handler = handlers.get(row.value.name);
        if (!handler) {
          fail(
            row.value,
            toThrowable(
              CellAlarmHandlerMissing.create(
                'Cell alarm handler is not registered',
                { alarm: row.value.name },
              ),
            ),
          );
          continue;
        }
        active.add(row.value.name);
        executingGeneration.set(row.value.name, row.value.generation);
        void (async () => {
          try {
            await handler(toPersistedTimestamp(row.value.scheduledAt));
            await acknowledge(row);
          } catch (error) {
            fail(row.value, error);
          } finally {
            executingGeneration.delete(row.value.name);
            active.delete(row.value.name);
            notifyChanged();
          }
        })();
      }
      const observedVersion = changeVersion;
      const nextRows = await withTransaction((source) =>
        source.find(logger, {
          orderBy: [
            { field: 'scheduledAt', direction: 'ASC' },
            { field: 'name', direction: 'ASC' },
          ],
        }),
      );
      const next = unwrap(nextRows).find(eligible);
      if (observedVersion !== changeVersion) {
        now = clock();
        continue;
      }
      if (
        active.size === 0 &&
        (next === undefined || toPersistedTimestamp(next.scheduledAt) > clock())
      ) {
        break;
      }
      const changed = Promise.withResolvers<void>();
      wakeCurrent = changed.resolve;
      const timer =
        next === undefined
          ? undefined
          : setTimeout(
              changed.resolve,
              Math.max(0, toPersistedTimestamp(next.scheduledAt) - clock()),
            );
      try {
        await changed.promise;
      } finally {
        wakeCurrent = undefined;
        clearTimeout(timer);
      }
      now = clock();
    }

    await serialize(reconcilePlatformAlarm);
    if (failures.length > 0) {
      throw new AggregateError(
        failures,
        'One or more cell alarm handlers failed.',
      );
    }
  }

  function runDue(now: number): Promise<void> {
    if (invocation !== undefined) return invocation;
    const running = executeDue(now);
    invocation = running;
    void running.then(
      () => {
        invocation = undefined;
      },
      () => {
        invocation = undefined;
      },
    );
    return running;
  }

  return {
    initialize,
    register,
    restore: () =>
      serialize(() =>
        withTransaction(async (source) => {
          const next = await readNextFrom(source);
          if (
            next !== undefined &&
            next <= clock() &&
            invocation === undefined
          ) {
            admit?.();
            await storage.setAlarm(next);
          } else {
            await reconcilePlatformAlarmAt(next);
          }
        }),
      ),
    runDue,
    bindTransaction(transaction) {
      const bound = cellAlarmCollection.bind(transaction).models.CELL_ALARM;
      return {
        schedule: async (name, scheduledAt) => {
          if (name.length === 0) {
            throw new Error('Cell alarm registration requires a name.');
          }
          await scheduleIn(bound, name, scheduledAt);
          await reconcilePlatformAlarmFrom(bound);
        },
        cancel: async (name) => {
          await cancelIn(bound, name);
          await reconcilePlatformAlarmFrom(bound);
        },
        publish: () => {
          if (transaction.isActive) {
            throw new Error(
              'Cell alarm transaction must be committed before publishing.',
            );
          }
          notifyChanged();
        },
      };
    },
  };
}
