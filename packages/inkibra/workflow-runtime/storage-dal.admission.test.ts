import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { Miniflare } from 'miniflare';

let miniflare: Miniflare;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/fixtures/workflow-admission.worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    packages: 'bundle',
    external: ['cloudflare:workers', 'node:async_hooks'],
  });
  if (!build.success || !build.outputs[0]) {
    throw new Error('Workflow admission worker bundle failed');
  }
  miniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      DURABLE: { className: 'WorkflowAdmissionObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
}, 240_000);

afterAll(async () => {
  await miniflare?.dispose();
});

describe('DalWorkflowStorage admission in real Durable Object SQLite', () => {
  test('bounds real readiness and per-status retirement probes despite settled history', async () => {
    const response = await miniflare.dispatchFetch(
      'https://workflow-admission.test/selectors',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    const result = JSON.parse(body);
    expect(result).toMatchObject({
      immediate: true,
      scheduled: Date.parse('2026-01-01T00:00:30.000Z'),
      retainedStatus: 'claimed',
    });
    expect(result.immediateRows).toBeLessThanOrEqual(16);
    expect(result.scheduledRows).toBeLessThanOrEqual(16);
    expect(result.retirementRows).toBeLessThanOrEqual(64);
  }, 30_000);
  test('the retention sweep removes elapsed instances under the hosts 1,000-row page maximum', async () => {
    const response = await miniflare.dispatchFetch(
      'https://workflow-admission.test/retention-sweep',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({ removed: 3, remaining: 0 });
  }, 30_000);
  test('per-wake reads do not grow with terminal instances awaiting retention', async () => {
    const probe = async (retained: number) => {
      const response = await miniflare.dispatchFetch(
        `https://workflow-admission.test/wake-probes?retained=${retained}`,
      );
      const body = await response.text();
      if (response.status !== 200) throw new Error(body);
      return JSON.parse(body) as Record<string, number>;
    };
    const few = await probe(5);
    const many = await probe(200);
    console.log('rows read per wake probe', { few, many });
    expect(many).toEqual(few);
  }, 120_000);
  test('admission reads wait behind another transaction instead of refusing (production 10.2.0)', async () => {
    const response = await miniflare.dispatchFetch(
      'https://workflow-admission.test/reads-beside-transaction',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({ ok: true, values: [null, null] });
  }, 30_000);

  test('starts and reads a workflow after a competing transaction commits', async () => {
    const response = await miniflare.dispatchFetch(
      'https://workflow-admission.test/admission',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Workflow admission request failed (${response.status}): ${body}`,
      );
    }

    expect(JSON.parse(body)).toEqual({
      startQueued: true,
      queueBeforeCommit: 0,
      queueAfterCommit: 1,
      persisted: true,
      startedEventPersisted: true,
      rollbackReleasedSuccessor: true,
      joinedStorageCommitted: true,
    });
  }, 30_000);
});
