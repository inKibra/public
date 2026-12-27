import { expect, test } from 'bun:test';
import {
  createStorageClock,
  nextStorageOrder,
  reserveStorageOrder,
  STORAGE_RUN_ENTRIES,
  storageNow,
  storageOrder,
} from './storage-clock';
import { withStorageClock } from './storage-clock-scope';

test("storage reads the run's clock inside a run, across awaits, and the wall clock outside one", async () => {
  const startedAt = new Date('2030-01-02T03:04:05.000Z');
  const inside = await withStorageClock(
    createStorageClock(() => startedAt, reserveStorageOrder),
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      return storageNow();
    },
  );
  expect(inside.toISOString()).toBe(startedAt.toISOString());
  const before = Date.now();
  const outside = storageNow().getTime();
  expect(outside).toBeGreaterThanOrEqual(before);
  expect(outside).not.toBe(startedAt.getTime());
});

test("a run's writes sit inside the one position it reserved: the same in preview and commit, after earlier writes, shared with no one", () => {
  const startedAt = new Date('2030-01-02T03:04:05.000Z');
  const earlier = nextStorageOrder();
  const position = reserveStorageOrder();
  // Another run and the host write while this run is between preview and commit.
  const otherRun = reserveStorageOrder();
  const hostWrite = nextStorageOrder();
  const run = () => {
    const clock = createStorageClock(
      () => startedAt,
      () => position,
    );
    return Array.from({ length: STORAGE_RUN_ENTRIES }, () =>
      withStorageClock(clock, storageOrder),
    );
  };
  const preview = run();
  expect(run()).toEqual(preview);
  // Every entry has its own place, in order, at this magnitude of position.
  expect(new Set(preview).size).toBe(STORAGE_RUN_ENTRIES);
  expect(preview).toEqual([...preview].sort((left, right) => left - right));
  expect(preview[0]).toBe(position);
  expect(position).toBeGreaterThan(earlier);
  // The run's last entry is still before the next writer's first.
  expect(preview.at(-1)).toBeLessThan(otherRun);
  expect(hostWrite).toBeGreaterThan(otherRun);
  // Outside a run the order is the process-wide one.
  expect(storageOrder()).toBeGreaterThan(hostWrite);
});

test('reserving a run takes one position: many previews do not push the order ahead of the wall clock', () => {
  const startedMs = Date.now();
  const first = reserveStorageOrder();
  for (let index = 0; index < 500; index++) reserveStorageOrder();
  const last = nextStorageOrder();
  // 501 positions were handed out; the order moved by them or by the clock.
  expect(last - first).toBeLessThanOrEqual(501 + (Date.now() - startedMs) + 1);
});

test('a run that appends more entries than its position holds is stopped rather than sharing a place', () => {
  const position = reserveStorageOrder();
  const clock = createStorageClock(
    () => new Date(),
    () => position,
  );
  for (let index = 0; index < STORAGE_RUN_ENTRIES; index++) clock.order();
  expect(() => clock.order()).toThrow('at most 2048 ordered entries');
});

test("a run's position is taken at its first write, so it writes after what it read from a run that committed meanwhile", () => {
  // Run A starts and reads; it has written nothing yet.
  let positionA: number | undefined;
  const runA = createStorageClock(
    () => new Date('2030-01-02T03:04:05.000Z'),
    () => (positionA ??= reserveStorageOrder()),
  );
  // Run B starts later, writes a revision and commits while A is still running.
  const revisionByB = withStorageClock(
    createStorageClock(() => new Date(), reserveStorageOrder),
    storageOrder,
  );
  // A now reads B's revision and corrects it: its entry must come after B's.
  const correctionByA = withStorageClock(runA, storageOrder);
  expect(correctionByA).toBeGreaterThan(revisionByB);
  // A's commit replays the position its preview took.
  const commitA = createStorageClock(
    () => new Date('2030-01-02T03:04:05.000Z'),
    () => {
      if (positionA === undefined) throw new Error('the preview wrote');
      return positionA;
    },
  );
  expect(withStorageClock(commitA, storageOrder)).toBe(correctionByA);
});

test('a run that writes no ordered entry takes no position', () => {
  const startedMs = Date.now();
  const before = nextStorageOrder();
  createStorageClock(() => new Date(), reserveStorageOrder);
  expect(nextStorageOrder() - before).toBeLessThanOrEqual(
    1 + (Date.now() - startedMs) + 1,
  );
});
