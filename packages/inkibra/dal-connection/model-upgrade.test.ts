import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
import { PGlite } from '@electric-sql/pglite';
import { Logger } from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import { DrizzleDriver } from './drivers/drizzle-driver';
import {
  exerciseConflictBound,
  exerciseModelUpgrades,
} from './__tests__/model-upgrade-contract';

const logger = Logger.createLogger('model-upgrade-test', {}, 'fatal');
/** Both drivers' facts as JSON, which the Durable Object returns them as. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value));

/** What both drivers must report for the shared scenario. */
const expected = {
  // Reads convert in memory and carry the current version.
  readBeforeStep: { version: 2, body: 'four' },
  // The rejected n6 is not a note; the deleted n0 is not read.
  mixedRead: ['n1', 'n2', 'n3', 'n4', 'n5', 'n7', 'n8'],
  steps: [
    // Three rows per step, resuming from the stored cursor. The deleted n0
    // is the oldest row and converts first.
    { state: 'in-progress', converted: 3, rejected: [], remaining: undefined },
    { state: 'in-progress', converted: 3, rejected: [], remaining: undefined },
    // The pass reaches the end with n6 left; it converted rows, so another pass runs.
    { state: 'in-progress', converted: 1, rejected: ['n6'], remaining: 1 },
    // A pass that converts nothing stalls instead of looping.
    { state: 'stalled', converted: 0, rejected: ['n6'], remaining: 1 },
    { state: 'complete', converted: 1, rejected: [], remaining: 0 },
    // Completion is rechecked: nothing old appeared since.
    { state: 'complete', converted: 0, rejected: [], remaining: 0 },
  ],
  stalledStatus: { state: 'stalled', remaining: 1 },
  status: { state: 'complete', converted: 8, remaining: 0, completed: true },
  stored: [
    { id: 'n1', version: 2, body: 'one' },
    { id: 'n2', version: 2, body: 'two' },
    { id: 'n3', version: 2, body: 'three' },
    { id: 'n6', version: 2, body: 'six' },
    { id: 'n7', version: 2, body: 'seven' },
    // A tombstone converts in place and stays deleted, with its deletion time.
    {
      id: 'n0',
      version: 2,
      body: 'deleted',
      deleted: '2026-10-01T00:00:00.000Z',
    },
  ],
  // An old row written after completion reopens the upgrade and converts.
  reopened: { state: 'complete', converted: 1 },
  // Steps racing on one marker lose no conversions from its count.
  concurrent: {
    state: 'complete',
    remaining: 0,
    converted: 6,
    stepsConverted: 6,
  },
  // A current-version lookup that includes deletions still finds it.
  tombstones: [{ id: 'n0', body: 'deleted' }],
  calls: {
    // Before its conversion the call reads without its lines' rows, and
    // writing that read back is refused.
    readBeforeStep: { version: 0, lines: 2 },
    writeBackRefused: true,
    upsertBackRefused: true,
    versionlessUpsertRefused: true,
    report: [
      {
        model: 'CALL',
        state: 'in-progress',
        converted: 1,
        rejected: [{ id: 'c22', reason: 'a transcript line is unreadable' }],
      },
    ],
    more: true,
    fragments: [
      ['c1:0', 'hello'],
      ['c1:1', 'world'],
    ],
    call: { version: 1, lines: 2, transcript: false },
  },
  bytes: {
    // Each 4 KiB row crosses the 4 KiB bound: one row per step.
    own: { converted: 1, state: 'in-progress' },
    budgeted: { converted: 1, state: 'in-progress' },
  },
};

describe('stored model upgrades', () => {
  test('a step whose row reads all fail on concurrent writes still stops at maxRows', async () => {
    const pglite = new PGlite();
    try {
      const driver = DrizzleDriver.fromDb({ db: drizzle(pglite) });
      expect(await exerciseConflictBound(driver, logger)).toEqual({
        state: 'in-progress',
        rowsRead: 2,
        conflicts: 2,
        converted: 0,
      });
    } finally {
      await pglite.close();
    }
  });

  test('PostgreSQL (PGlite) steps, resumes, rejects, completes and converts across records', async () => {
    const pglite = new PGlite();
    try {
      const driver = DrizzleDriver.fromDb({ db: drizzle(pglite) });
      expect(plain(await exerciseModelUpgrades(driver, logger))).toEqual(
        plain(expected),
      );
    } finally {
      await pglite.close();
    }
  });

  describe('Durable Object SQLite', () => {
    let miniflare: Miniflare;
    beforeAll(async () => {
      const build = await Bun.build({
        entrypoints: ['./__tests__/durable-sqlite-worker.ts'],
        target: 'browser',
        format: 'esm',
        splitting: false,
        packages: 'bundle',
        plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
        external: ['cloudflare:workers'],
      });
      if (!build.success || !build.outputs[0])
        throw new Error('Durable SQLite worker bundle failed');
      miniflare = new Miniflare({
        modules: true,
        script: await build.outputs[0].text(),
        durableObjects: {
          DURABLE: { className: 'DurableTestObject', useSQLite: true },
        },
        compatibilityDate: '2026-07-28',
        compatibilityFlags: ['nodejs_compat'],
      });
    });
    afterAll(async () => {
      await miniflare?.dispose();
    });

    test('steps, resumes, rejects, completes and converts across records', async () => {
      const response = await miniflare.dispatchFetch(
        'https://contract.local/model-upgrades',
      );
      const body = await response.text();
      if (response.status !== 200) throw new Error(body);
      // One object runs one step at a time: no race to reconcile.
      expect(plain(JSON.parse(body))).toEqual(
        plain({ ...expected, concurrent: null }),
      );
    });

    test('an Alfred-sized history converts in bounded steps under the enforced 16 MiB budget', async () => {
      const response = await miniflare.dispatchFetch(
        'https://contract.local/model-upgrade-alfred',
      );
      const body = await response.text();
      if (response.status !== 200) throw new Error(body);
      const result = JSON.parse(body);
      expect(result.converted).toBe(900);
      expect(result.status).toEqual({ state: 'complete', remaining: 0 });
      // The twelve 1 MB rows alone are over the 8 MiB step bound: more than
      // one step, each well inside the invocation budget.
      expect(result.steps).toBeGreaterThan(1);
      expect(result.largestStepBytes).toBeLessThan(16 * 1024 * 1024);
    }, 300_000);
  });
});
