import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';

/**
 * #1452: a per-owner instance restarted for every request (ToneTempo
 * generation) kept every earlier run's events and outputs, and its replay
 * read them all. Past 16 MiB every execution exceeded the read budget and the
 * owner's generation stopped. On the production cell path (a Durable Object,
 * `DurableSqliteDriver`, the alarm coordinator, an enforced budget).
 */

let miniflare: Miniflare;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/fixtures/generation-history.worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    packages: 'bundle',
    external: ['cloudflare:workers', 'node:async_hooks'],
  });
  if (!build.success || !build.outputs[0])
    throw new Error('Generation history worker bundle failed');
  miniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      DURABLE: { className: 'GenerationHistoryObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
}, 240_000);

afterAll(async () => {
  await miniflare?.dispose();
});

const MiB = 1024 * 1024;

async function call<T>(cell: string, path: string): Promise<T> {
  const response = await miniflare.dispatchFetch(
    `https://generation-history.test${path}&cell=${cell}`,
  );
  const body = await response.text();
  if (response.status !== 200)
    throw new Error(`${path} failed (${response.status}): ${body}`);
  return JSON.parse(body);
}

type InstanceView = { status: string | null; requestId: string | null };
type Footprint = { rows: number; bytes: number; live: number };

const footprint = (cell: string) =>
  call<Footprint>(cell, '/footprint?owner=member');

async function untilCompleted(
  cell: string,
  requestId: string,
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = await call<InstanceView>(cell, '/instance?owner=member');
    if (view.status === 'completed' && view.requestId === requestId) return;
    if (Date.now() > deadline)
      throw new Error(
        `Run ${requestId} did not complete: ${JSON.stringify(view)}`,
      );
    await Bun.sleep(25);
  }
}

describe('a restarted per-owner instance keeps a bounded history (#1452)', () => {
  test('every request restarts the run; stored state stays about one run', async () => {
    const cell = 'steady';
    const sizes: Footprint[] = [];
    for (let request = 0; request < 30; request++) {
      await call(cell, `/generate?owner=member&request=r${request}&kb=300`);
      await untilCompleted(cell, `r${request}`);
      sizes.push(await footprint(cell));
    }
    // 30 runs of a 300 KiB request would be ~27 MiB kept; one run is a few
    // copies of its request (instance, `started`, its output).
    // From the second run on (one earlier run retired each time) the size
    // holds still.
    const [, second] = sizes;
    const last = sizes.at(-1);
    if (second === undefined || last === undefined)
      throw new Error('Too few runs measured');
    expect(last.bytes).toBeLessThan(2 * MiB);
    expect(last.rows).toBe(second.rows);
    expect(last.bytes).toBeLessThanOrEqual(second.bytes + 1024);
  }, 120_000);

  test('a cell already over the budget recovers on its own and is compacted by its next request', async () => {
    const cell = 'oversized';
    // As production found it: run after run kept under one id, over 16 MiB,
    // the latest run still to execute.
    for (let run = 0; run < 60; run++)
      await call(
        cell,
        `/seed-legacy-run?owner=member&request=legacy${run}&kb=300`,
      );
    expect((await footprint(cell)).bytes).toBeGreaterThan(16 * MiB);

    // A deploy: the fresh cell finds the running instance and executes it,
    // reading only its own run.
    await miniflare
      .dispatchFetch(
        'https://generation-history.test/restart?owner=member&cell=oversized',
      )
      .catch(() => undefined);
    await untilCompleted(cell, 'legacy59');

    // The member's next message restarts the run, which retires the earlier
    // runs by id without reading them.
    await call(cell, '/generate?owner=member&request=next&kb=300');
    await untilCompleted(cell, 'next');
    expect((await footprint(cell)).bytes).toBeLessThan(2 * MiB);
  }, 120_000);
});

describe('retention that elapsed while the cell slept', () => {
  test('a cell restarted after its retention elapsed sweeps on that wake, not an hour later', async () => {
    // Production: a cell woken only by its own retention alarm starts cold,
    // and startup rescheduled retention to "now + slack" every time, so the
    // handler never ran and finished runs stayed past their retention.
    const cell = 'slept';
    await call(cell, '/seed-retained?owner=member&elapsedMs=7200000');
    await miniflare
      .dispatchFetch(
        `https://generation-history.test/restart?owner=member&cell=${cell}`,
      )
      .catch(() => undefined);
    const deadline = Date.now() + 10_000;
    for (;;) {
      const view = await call<InstanceView>(cell, '/instance?owner=member');
      if (view.status === null) break;
      if (Date.now() > deadline)
        throw new Error(`Retained run was not swept: ${JSON.stringify(view)}`);
      await Bun.sleep(50);
    }
    // The instance, its events and its outputs are gone.
    expect(await footprint(cell)).toMatchObject({ rows: 0, live: 0 });

    // Production 10.1.2: the sweep left the per-owner instance as a DAL
    // tombstone, and the member's next message failed to start the run on a
    // UNIQUE id conflict. The owner's next request starts it again.
    await call(cell, '/generate?owner=member&request=after-sweep');
    await untilCompleted(cell, 'after-sweep');
  }, 60_000);
});
