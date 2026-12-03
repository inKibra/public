import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';

/**
 * #1396: a timed stage wait (a stage `sleep`, or a stage failure's retry
 * backoff) must hold on the production Cell path — a Durable Object with
 * `DurableSqliteDriver`, the cell-runtime alarm coordinator and the platform
 * alarm firing whenever it is due — across other wakes and restarts.
 */

let miniflare: Miniflare;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/fixtures/staged-sleep.worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    packages: 'bundle',
    external: ['cloudflare:workers', 'node:async_hooks'],
  });
  if (!build.success || !build.outputs[0])
    throw new Error('Staged sleep worker bundle failed');
  miniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      DURABLE: { className: 'StagedSleepObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
}, 240_000);

afterAll(async () => {
  await miniflare?.dispose();
});

type InstanceView = {
  now: number;
  constructed: number;
  status: string | null;
  currentStage: string | null;
  waitTimeoutAt: string | null;
  snapshot: { sleptAt?: number | null } | null;
  runs: { stage: string; at: number }[];
};

async function call<T>(cell: string, path: string): Promise<T> {
  const separator = path.includes('?') ? '&' : '?';
  const response = await miniflare.dispatchFetch(
    `https://staged-sleep.test${path}${separator}cell=${cell}`,
  );
  const body = await response.text();
  if (response.status !== 200)
    throw new Error(`${path} failed (${response.status}): ${body}`);
  return JSON.parse(body);
}

const instance = (cell: string, id: string) =>
  call<InstanceView>(cell, `/instance?id=${id}`);

async function until(
  cell: string,
  id: string,
  done: (view: InstanceView) => boolean,
  timeoutMs = 10_000,
): Promise<InstanceView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await instance(cell, id);
    if (done(view)) return view;
    if (Date.now() > deadline)
      throw new Error(`Timed out waiting on ${id}: ${JSON.stringify(view)}`);
    await Bun.sleep(25);
  }
}

const settled = (view: InstanceView) =>
  view.status === 'completed' ||
  view.status === 'failed' ||
  view.status === 'cancelled';

/** The run that ends the wait came at least `ms` after the run that began it. */
function expectHeld(view: InstanceView, ms: number): void {
  expect(view.status).toBe('completed');
  expect(view.runs).toHaveLength(2);
  const [began, ended] = view.runs;
  if (began === undefined || ended === undefined)
    throw new Error(`Missing runs: ${JSON.stringify(view)}`);
  expect(ended.at - began.at).toBeGreaterThanOrEqual(ms);
}

describe('timed waits on the Durable Object cell path (#1396)', () => {
  test('a staged sleep holds the next stage until the sleep is due', async () => {
    const cell = 'staged-sleep';
    await call(cell, '/start?kind=stagedSleep&id=s1&ms=1500');
    // Well past the next alarm firings the bug ran `finish` on (~12 ms).
    await Bun.sleep(400);
    const sleeping = await instance(cell, 's1');
    expect(sleeping).toMatchObject({
      status: 'waiting',
      currentStage: 'finish',
    });
    expect(sleeping.runs.map((run) => run.stage)).toEqual(['start']);
    expectHeld(await until(cell, 's1', settled), 1500);
  }, 30_000);

  test("a staged failure's retry backoff holds the retry until it is due", async () => {
    const cell = 'staged-retry';
    await call(cell, '/start?kind=stagedRetry&id=r1&ms=1500');
    await Bun.sleep(400);
    expect((await instance(cell, 'r1')).runs).toHaveLength(1);
    expectHeld(await until(cell, 'r1', settled), 1500);
  }, 30_000);

  test('a function step.sleep holds until it is due', async () => {
    const cell = 'function-sleep';
    await call(cell, '/start?kind=functionSleep&id=f1&ms=1500');
    await Bun.sleep(400);
    expect((await instance(cell, 'f1')).status).toBe('waiting');
    expectHeld(await until(cell, 'f1', settled), 1500);
  }, 30_000);

  test('a long staged sleep survives other wakes and a restart, and keeps its due wake', async () => {
    const cell = 'long-sleep';
    const hours = 3 * 60 * 60 * 1000;
    await call(cell, `/start?kind=stagedSleep&id=long&ms=${hours}`);
    // Other work wakes the cell's alarm again and again meanwhile.
    for (let index = 0; index < 5; index++) {
      await call(cell, `/start?kind=quick&id=other-${index}&ms=0`);
      await until(cell, `other-${index}`, settled);
    }
    const check = async () => {
      const view = await instance(cell, 'long');
      expect(view).toMatchObject({ status: 'waiting', currentStage: 'finish' });
      const sleptAt = view.snapshot?.sleptAt;
      if (typeof sleptAt !== 'number' || view.waitTimeoutAt === null)
        throw new Error(`Missing sleep state: ${JSON.stringify(view)}`);
      const dueAt = Date.parse(view.waitTimeoutAt);
      expect(dueAt).toBeGreaterThanOrEqual(sleptAt + hours);
      // The cell's next platform wake is the sleep itself.
      const { alarm } = await call<{ alarm: number | null }>(cell, '/alarm');
      expect(alarm).not.toBeNull();
      expect(alarm ?? 0).toBeGreaterThanOrEqual(dueAt);
      expect(alarm ?? 0).toBeLessThan(dueAt + 60_000);
    };
    const before = (await instance(cell, 'long')).constructed;
    await check();
    await miniflare
      .dispatchFetch(`https://staged-sleep.test/restart?cell=${cell}`)
      .catch(() => undefined);
    await call(cell, '/start?kind=quick&id=after-restart&ms=0');
    expect(
      (await until(cell, 'after-restart', settled)).constructed,
    ).toBeGreaterThan(before);
    await Bun.sleep(200);
    await check();
  }, 60_000);

  test('a staged sleep across a restart still waits, then runs from its durable deadline', async () => {
    const cell = 'restart-sleep';
    await call(cell, '/start?kind=stagedSleep&id=rs&ms=1500');
    const sleeping = await until(
      cell,
      'rs',
      (view) => view.status === 'waiting',
    );
    await miniflare
      .dispatchFetch(`https://staged-sleep.test/restart?cell=${cell}`)
      .catch(() => undefined);
    const rehydrated = await instance(cell, 'rs');
    expect(rehydrated.constructed).toBeGreaterThan(sleeping.constructed);
    expect(rehydrated).toMatchObject({
      status: 'waiting',
      currentStage: 'finish',
    });
    expectHeld(await until(cell, 'rs', settled), 1500);
  }, 30_000);

  test('cancelling during a staged sleep stops it; the next stage never runs', async () => {
    const cell = 'cancel-sleep';
    await call(cell, '/start?kind=stagedSleep&id=c1&ms=1500');
    await until(cell, 'c1', (view) => view.status === 'waiting');
    expect(await call<{ cancelled: boolean }>(cell, '/cancel?id=c1')).toEqual({
      cancelled: true,
    });
    await Bun.sleep(2_500);
    const view = await instance(cell, 'c1');
    expect(view.status).toBe('cancelled');
    expect(view.runs.map((run) => run.stage)).toEqual(['start']);
  }, 30_000);
});
