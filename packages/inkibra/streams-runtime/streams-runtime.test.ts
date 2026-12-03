import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';

let miniflare: Miniflare;
beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/fixtures/streams-runtime-worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    packages: 'bundle',
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    external: ['cloudflare:workers', 'node:async_hooks'],
  });
  if (!build.success || !build.outputs[0])
    throw new Error('Streams runtime worker bundle failed');
  miniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      STREAMS: { className: 'StreamsTestObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
});
afterAll(async () => {
  await miniflare?.dispose();
});

describe('StreamsRuntime with DurableSqliteDriver', () => {
  test('preserves ordering, isolation, cursor replay, idempotency, retention, wakeups, abort, and Result failures', async () => {
    const response = await miniflare.dispatchFetch('https://streams.test/');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      ordered: [{ n: 1 }, { n: 2 }],
      resumed: [{ n: 2 }],
      isolated: [{ n: 9 }],
      cursors: ['1', '2', '1'],
      idempotent: true,
      conflict: true,
      retention: [2, 3],
      lostWake: [true],
      callerAbort: true,
      timeout: true,
      invalidCursor: true,
      errors: [],
    });
  }, 30_000);
  test('the client follows a stream: a replay read that does not wait, then live reads that wait in the cell', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/client-stream-default',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      calls: (number | null)[];
      waitAfterAbortMs?: number;
    };
    expect(body).toMatchObject({
      replayCursor: {
        cursor: '0',
        phase: 'replay',
        source: 'sqlite',
      },
      liveCursor: {
        cursor: '0',
        phase: 'live',
        source: 'sqlite',
      },
      liveEvent: true,
    });
    // The replay read does not wait; each live read waits in the cell, up to
    // the follow's end, and the one after the event ends as the reader goes.
    expect(body.calls[0]).toBeNull();
    expect(body.calls.slice(1).every((ms) => ms !== null && ms > 50_000)).toBe(
      true,
    );
    expect(body.waitAfterAbortMs).toBeLessThan(1_000);
  }, 30_000);
  test('retention retires a bounded batch per append, marks a resumed gap expired, and purges retired events physically in batches', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/retention-batches',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      // 2,500 old events plus the new ones: 1,000 retire per append.
      retiredLive: [1_501, 502, 3, 4],
      // Resuming before the retired range skips to the oldest live event.
      resumedExpired: true,
      resumedFrom: '2501',
      tailExpired: false,
      // A saved `0` cursor is a resume; a read with no cursor is not.
      zeroCursorExpired: true,
      freshExpired: false,
      keepsNothingRefused: true,
      tail: [-2, -3],
      // Retired events stay until purged; purging removes them in batches.
      physicalBefore: 2_504,
      purged: [1_000, 1_000, 500, 0],
      physicalAfter: 4,
    });
  }, 120_000);
  test('a cell knows when everything in it has left retention, and a cursor past the head reads as a reset', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/expiry',
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      afterA: { type: string; afterAppendMs: number };
      afterB2: { type: string; afterAppendMs: number };
    };
    expect(body).toMatchObject({
      appended: true,
      empty: { type: 'empty' },
      afterA: { type: 'at' },
      afterB: { type: 'never' },
      afterB2: { type: 'at' },
      reset: { items: ['1'], expired: true },
      purgedMore: false,
    });
    // At the newest event's age retention: a's 60 s, the latest of the two.
    for (const expiry of [body.afterA, body.afterB2]) {
      expect(expiry.afterAppendMs).toBeGreaterThanOrEqual(59_000);
      expect(expiry.afterAppendMs).toBeLessThanOrEqual(61_000);
    }
  }, 30_000);
  test('after the cell empties its sequences go on: an old cursor reads as a gap, never as one of the new events', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/sequence-floor',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      fromOld: { items: ['11', '12'], expired: true },
      fromFloor: { items: ['11', '12'], expired: false },
      fromBeyond: { items: ['11', '12'], expired: true },
      latestOfNewStream: '10',
      highest: 12,
    });
  }, 30_000);
  test('compiles EVENT replay reads to the composite numeric index without sorting', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/query-plan',
    );
    expect(response.status).toBe(200);
    const body = await response.json();

    expect(body).toEqual({
      readData: [{ n: 1 }, { n: 2 }],
      plan: expect.arrayContaining([
        expect.objectContaining({
          detail: expect.stringMatching(
            /SEARCH \S+ USING INDEX \S+ \(type=\? AND .+=\? AND .+>\?\)/,
          ),
        }),
      ]),
    });
    const bodyText = JSON.stringify(body);
    expect(bodyText).not.toMatch(/CAST\s*\(/i);
    expect(bodyText).not.toMatch(/TEMP B-TREE/i);
  }, 30_000);
  test('rolls back an exception after EVENT insert so retry reuses sequence one', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/rollback',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      failed: 'STREAM_STORAGE',
      empty: [],
      retry: '1',
      afterRetry: [{ n: 2 }],
    });
  }, 30_000);

  test('returns typed invalid-event failure without writing to SQLite', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/invalid',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      error: {
        code: 'STREAM_INVALID_EVENT',
        data: { family: 'invalid-fixture', event: 'created' },
      },
      empty: [],
    });
  }, 30_000);

  test('wakes a long poll when append lands in the first-read registration window', async () => {
    const deadline = Promise.withResolvers<never>();
    const timer = setTimeout(
      () => deadline.reject(new Error('wake window deadline exceeded')),
      2_000,
    );
    try {
      const response = await Promise.race([
        miniflare.dispatchFetch('https://streams.test/wake-window'),
        deadline.promise,
      ]);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ items: [{ n: 1 }] });
    } finally {
      clearTimeout(timer);
    }
  }, 30_000);
  test('queues reads behind a held Durable SQLite transaction and observes its commit', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/transaction-read',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      committed: true,
      read: [{ n: 1 }],
      cursor: '1',
    });
  }, 30_000);

  test('queues a live read through an admitted unrelated transaction', async () => {
    const response = await miniflare.dispatchFetch(
      'https://streams.test/queued-live-read',
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      unrelatedCommitted: true,
      result: [{ n: 2 }],
    });
  }, 30_000);
});
