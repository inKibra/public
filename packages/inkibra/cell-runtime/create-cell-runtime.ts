import type { CellAddress, CellAlarm, CellRuntimeContext } from '@inkibra/cell';
import type { Driver } from '@inkibra/dal-connection';
import {
  createCellAlarmCoordinator,
  type CellAlarmCoordinator,
} from './cell-alarm-coordinator';
import type {
  CellRuntime,
  CellRuntimeState,
  CreateCellRuntimeOptions,
} from './type-cell-runtime';
export function createCellRuntime<
  TDatabase extends Driver,
  TModules extends object,
  TAddress extends CellAddress,
  TState extends CellRuntimeState = CellRuntimeState,
>(
  options: CreateCellRuntimeOptions<TDatabase, TModules, TAddress, TState>,
): CellRuntime<TDatabase, TModules, TAddress> {
  const background = new Set<Promise<PromiseSettledResult<void>>>();
  let backgroundScheduled = false;
  let backgroundRunning = false;
  let alarms: CellAlarmCoordinator;
  let backgroundAlarm: CellAlarm;

  const contextReady = options.state.blockConcurrencyWhile(() =>
    (async () => {
      options.admit?.();
      const database = await options.createDatabase(options.state.storage);
      alarms = createCellAlarmCoordinator(
        options.state.storage,
        database,
        // The host's logger itself, so its streams receive alarm failures;
        // each failure record names the cell.
        options.logger,
        options.now,
        options.schemaManagement,
        options.admit,
        options.address,
      );
      await alarms.initialize();
      backgroundAlarm = alarms.register(
        '_inkibra_background_work',
        async () => {
          backgroundScheduled = false;
          backgroundRunning = true;
          const failures: unknown[] = [];
          try {
            while (background.size > 0) {
              const batch = [...background];
              const results = await Promise.all(batch);
              for (const work of batch) background.delete(work);
              for (const result of results) {
                if (result.status === 'rejected') failures.push(result.reason);
              }
            }
          } finally {
            backgroundRunning = false;
          }
          if (failures.length > 0) {
            throw new AggregateError(failures, 'Cell background work failed.');
          }
        },
      );
      const context: CellRuntimeContext<TDatabase, TAddress> = {
        address: options.address,
        database,
        alarms,
      };
      return context;
    })().catch(async (error: unknown) => {
      await options.onInitializationFailure?.();
      throw error;
    }),
  );
  const ready = contextReady.then(async (context) => {
    options.admit?.();
    const modules = await options.start(context);
    await alarms.restore();
    return { context, modules };
  });

  return {
    address: options.address,
    ready,
    async alarm() {
      options.admit?.();
      await ready;
      await alarms.runDue(options.now?.() ?? Date.now());
    },
    runInBackground(work) {
      options.admit?.();
      const tracked = work.then(
        (): PromiseFulfilledResult<void> => ({
          status: 'fulfilled',
          value: undefined,
        }),
        (reason: unknown): PromiseRejectedResult => ({
          status: 'rejected',
          reason,
        }),
      );
      background.add(tracked);
      if (backgroundScheduled || backgroundRunning) return;
      backgroundScheduled = true;
      options.state.waitUntil(
        backgroundAlarm
          .schedule(options.now?.() ?? Date.now())
          .catch((error: unknown) => {
            backgroundScheduled = false;
            throw error;
          }),
      );
    },
  };
}
