import type { CellAddress, CellRuntimeContext } from '@inkibra/cell';
import type { Driver } from '@inkibra/dal-connection';
import type { DurableSqliteStorage } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import type { Logger } from '@inkibra/logger';

export type CellRuntimeReady<
  TDatabase extends Driver,
  TModules extends object,
  TAddress extends CellAddress = CellAddress,
> = {
  context: CellRuntimeContext<TDatabase, TAddress>;
  modules: TModules;
};

export type CellRuntime<
  TDatabase extends Driver,
  TModules extends object,
  TAddress extends CellAddress = CellAddress,
> = {
  address: TAddress;
  ready: Promise<CellRuntimeReady<TDatabase, TModules, TAddress>>;
  alarm: () => Promise<void>;
  runInBackground: (work: Promise<void>) => void;
};

/**
 * The storage a cell runtime uses: SQL for its database (the DAL's
 * `DurableSqliteStorage`) and the host's single platform alarm. A Durable
 * Object's `state.storage` satisfies it, and so does an inKibra Cell's.
 */
export type CellStorage = DurableSqliteStorage &
  Pick<DurableObjectStorage, 'getAlarm' | 'setAlarm' | 'deleteAlarm'>;

/**
 * The host state a cell runtime uses: its storage, an input gate it can
 * close while it initializes, and work that outlives an event. A Durable
 * Object's `state` satisfies it.
 */
export type CellRuntimeState = {
  readonly storage: CellStorage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
};

export type CreateCellRuntimeOptions<
  TDatabase extends Driver,
  TModules extends object,
  TAddress extends CellAddress = CellAddress,
  TState extends CellRuntimeState = CellRuntimeState,
> = {
  address: TAddress;
  /** The host's state; `createDatabase` receives its own storage type. */
  state: TState;
  logger: Logger;
  createDatabase: (
    storage: TState['storage'],
  ) => TDatabase | Promise<TDatabase>;
  start: (
    context: CellRuntimeContext<TDatabase, TAddress>,
  ) => TModules | Promise<TModules>;
  now?: () => number;
  schemaManagement?: 'external';
  /** Host lifecycle admission, including delayed work and native alarm scheduling. */
  admit?: () => void;
  /** Await host-owned failure persistence before Cloudflare may reset initialization. */
  onInitializationFailure?: () => Promise<void>;
};
