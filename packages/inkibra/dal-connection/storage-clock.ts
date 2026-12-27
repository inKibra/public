/**
 * The clock and write order storage reads. Free of Node built-ins: this file
 * is in the browser-safe barrel. The scope that makes a run's clock current
 * (`withStorageClock`) is server-only, in `storage-clock-scope.ts`.
 */

/**
 * A run's clock for storage: the frozen instant it stamps, and an order for
 * what it writes. One per run, shared by all its binding calls.
 */
export type StorageClock = Readonly<{
  now: () => Date;
  /** The run's next place in the process-wide write order. */
  order: () => number;
}>;

/**
 * How many ordered entries one run may write. A run takes one whole position
 * of the write order and places its entries inside it, as fractions: at
 * today's positions (about 1.8e12) a double still tells 1/4096 apart.
 */
export const STORAGE_RUN_ENTRIES = 2048;

let lastOrder = 0;

/**
 * The next position in the process-wide write order: the wall clock in ms,
 * or one past the last position when that is ahead. Never a database read.
 */
export function nextStorageOrder(): number {
  const now = Date.now();
  lastOrder = now > lastOrder ? now : lastOrder + 1;
  return lastOrder;
}

/**
 * Reserves a run's position in the write order. A preview reserves it when
 * it first writes an ordered entry, and keeps it on its tape; the commit uses
 * the same one. So a run's writes come after everything written before its
 * first one (what it read before writing included), never share a place with
 * another run's or the host's, and take the same places in preview and
 * commit. It is one position, like any other write, taken only by a run that
 * writes: reserving does not push the order ahead of the wall clock.
 */
export function reserveStorageOrder(): number {
  return nextStorageOrder();
}

/**
 * One run's storage clock: every write in it reads `now`, and its entries
 * are placed in order inside the run's position. `position` is asked for at
 * the run's first ordered write, and must answer the same from then on.
 */
export function createStorageClock(
  now: () => Date,
  position: () => number,
): StorageClock {
  let written = 0;
  return {
    now,
    order: () => {
      if (written >= STORAGE_RUN_ENTRIES)
        throw new Error(
          `A run may append at most ${STORAGE_RUN_ENTRIES} ordered entries.`,
        );
      return position() + written++ / STORAGE_RUN_ENTRIES;
    },
  };
}

let currentClock: () => StorageClock | undefined = () => undefined;

/** Server-only: how the current run's clock is found (`storage-clock-scope.ts`). */
export function setStorageClockReader(
  reader: () => StorageClock | undefined,
): void {
  currentClock = reader;
}

/** The current instant for storage: the run's clock inside a run, else the wall clock. */
export function storageNow(): Date {
  return currentClock()?.now() ?? new Date();
}

/**
 * The next position in the write order: the run's own inside a run (the same
 * in its preview and its commit), else the process-wide next.
 */
export function storageOrder(): number {
  return currentClock()?.order() ?? nextStorageOrder();
}
