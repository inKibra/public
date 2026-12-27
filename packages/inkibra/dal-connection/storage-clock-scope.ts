import { AsyncLocalStorage } from 'node:async_hooks';
import { setStorageClockReader, type StorageClock } from './storage-clock';

const runClock = new AsyncLocalStorage<StorageClock>();
setStorageClockReader(() => runClock.getStore());

/**
 * Runs `work` with `clock` as the clock storage reads: the timestamps the DAL
 * stamps on rows (`created`, `modified`), those stores stamp on what they
 * write, and the order of entries they append. A script's run sets its own
 * clock around each binding call, so its preview and its commit write the
 * same instants and order, and a read of something the run wrote returns
 * the same value both times. Server-only: import it by its own path.
 */
export function withStorageClock<T>(clock: StorageClock, work: () => T): T {
  return runClock.run(clock, work);
}
