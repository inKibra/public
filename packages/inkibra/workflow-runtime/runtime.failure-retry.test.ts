import { afterEach, describe, expect, setSystemTime, test } from 'bun:test';
import { ok } from 'neverthrow';
import initLogger from '@inkibra/logger';
import {
  defineWorkflow,
  failure,
  transition,
  complete,
  workflow,
} from '@inkibra/workflow-api';
import type { WorkflowStorage } from '@inkibra/workflow-api/type-workflow';
import { createJobQueueSpy } from './__tests__/fixtures/job-queue-spy';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import {
  commonInputSchema,
  okCompletionSchema,
} from './__tests__/runtime.function.fixtures.schemas';
import { stageValueSchema } from './__tests__/runtime.stage.fixtures.schemas';
import { createWorkflowRuntime } from './runtime';

const T0 = Date.parse('2026-01-01T00:00:00.000Z');
afterEach(() => setSystemTime());

async function fixture(
  name: string,
  wrap?: (s: WorkflowStorage) => WorkflowStorage,
) {
  const storageFixture = await createPgliteWorkflowStorageFixture(name);
  const storage = wrap ? wrap(storageFixture.storage) : storageFixture.storage;
  const runtime = createWorkflowRuntime(
    storage,
    initLogger(name),
    createJobQueueSpy().queue,
  );
  return {
    storage: storageFixture.storage,
    runtime,
    stop: storageFixture.stop,
  };
}

describe('failure retry', () => {
  test('a function workflow failure with retry runs again after its backoff; completed steps replay and only the failure repeats', async () => {
    setSystemTime(new Date(T0));
    const { storage, runtime, stop } = await fixture('failure-retry-function');
    try {
      let effects = 0;
      let flakyCalls = 0;
      const definition = workflow(
        {
          name: 'failure-retry-function',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async ({ step }) => {
          await step.run(
            { name: 'effect', schema: okCompletionSchema },
            async () => {
              effects += 1;
              return { ok: true };
            },
          );
          flakyCalls += 1;
          if (flakyCalls < 3)
            return step.fail({
              type: 'failure',
              reason: 'briefly unavailable',
              retry: { maxAttempts: 3, backoffMs: 1_000 },
            });
          return ok({ ok: true });
        },
      );
      const started = await definition.start(
        runtime,
        {},
        { instanceId: 'fr-1' },
      );
      if (started.isErr()) throw started.error;

      await runtime.executeWorkflowStage(definition, 'fr-1');
      expect(await storage.getInstance('fr-1')).toMatchObject({
        status: 'waiting',
      });
      // Not yet due: nothing runs again.
      await runtime.executeWorkflowStage(definition, 'fr-1');
      expect(flakyCalls).toBe(1);

      setSystemTime(new Date(T0 + 1_000));
      await runtime.executeWorkflowStage(definition, 'fr-1');
      expect(flakyCalls).toBe(2);
      expect(await storage.getInstance('fr-1')).toMatchObject({
        status: 'waiting',
      });

      setSystemTime(new Date(T0 + 2_000));
      await runtime.executeWorkflowStage(definition, 'fr-1');
      expect(flakyCalls).toBe(3);
      expect(effects).toBe(1);
      expect(await storage.getInstance('fr-1')).toMatchObject({
        status: 'completed',
        snapshot: { ok: true },
      });
    } finally {
      await stop();
    }
  });

  test('a function workflow fails for good once maxAttempts runs have failed', async () => {
    setSystemTime(new Date(T0));
    const { storage, runtime, stop } = await fixture('failure-retry-exhausted');
    try {
      let calls = 0;
      const definition = workflow(
        {
          name: 'failure-retry-exhausted',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async ({ step }) => {
          calls += 1;
          return step.fail({
            type: 'failure',
            reason: 'still unavailable',
            retry: { maxAttempts: 2, backoffMs: 1_000 },
          });
        },
      );
      const started = await definition.start(
        runtime,
        {},
        { instanceId: 'fr-2' },
      );
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(definition, 'fr-2');
      setSystemTime(new Date(T0 + 1_000));
      await runtime.executeWorkflowStage(definition, 'fr-2');
      expect(calls).toBe(2);
      expect(await storage.getInstance('fr-2')).toMatchObject({
        status: 'failed',
      });
      expect(await storage.getEvents('fr-2', 'failed')).toEqual([
        expect.objectContaining({
          payload: expect.objectContaining({ reason: 'still unavailable' }),
        }),
      ]);
    } finally {
      await stop();
    }
  });

  test('a stage failure with retry runs the same stage again after its backoff', async () => {
    setSystemTime(new Date(T0));
    const { storage, runtime, stop } = await fixture('failure-retry-stage');
    try {
      let attempts = 0;
      const definition = defineWorkflow(
        {
          name: 'failure-retry-stage',
          version: '1.0.0',
          input: stageValueSchema,
          snapshot: stageValueSchema,
          events: {},
          outputs: {},
          completion: stageValueSchema,
        },
        {
          initialize: (input) => input,
          events: {},
          stages: {
            start: {
              execute: async (snapshot) =>
                ok(transition({ next: 'flaky', snapshot })),
            },
            flaky: {
              execute: async (snapshot) => {
                attempts += 1;
                if (attempts < 2)
                  return ok(
                    failure({
                      reason: 'briefly unavailable',
                      retry: { maxAttempts: 3, backoffMs: 1_000 },
                    }),
                  );
                return ok(complete({ result: { value: snapshot.value } }));
              },
            },
          },
        },
      );
      const started = await definition.start(
        runtime,
        { value: 'again' },
        { instanceId: 'fr-3' },
      );
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(definition, 'fr-3');
      const entry = (await storage.getStageEvents('fr-3'))?.entry;
      await runtime.executeWorkflowStage(definition, 'fr-3');
      expect(attempts).toBe(1);
      // The retry is the same stage execution: its entry (and so its
      // execution id and received events) is unchanged.
      expect((await storage.getStageEvents('fr-3'))?.entry.id).toBe(entry?.id);
      // The backoff is a durable timed wait: an execution before it is due
      // (any recovery or stray wake) does not run the stage again (#1396).
      expect(await storage.getInstance('fr-3')).toMatchObject({
        status: 'waiting',
        currentStage: 'flaky',
        eventTokens: [],
        waitTimeoutAt: new Date(T0 + 1_000).toISOString(),
      });
      await runtime.executeWorkflowStage(definition, 'fr-3');
      expect(attempts).toBe(1);
      setSystemTime(new Date(T0 + 1_000));
      await runtime.executeWorkflowStage(definition, 'fr-3');
      expect(attempts).toBe(2);
      expect(await storage.getInstance('fr-3')).toMatchObject({
        status: 'completed',
      });
    } finally {
      await stop();
    }
  });

  test('each stage entry gets its own retry budget', async () => {
    setSystemTime(new Date(T0));
    const { storage, runtime, stop } = await fixture(
      'failure-retry-stage-budget',
    );
    try {
      const calls = { first: 0, second: 0 };
      const retry = { maxAttempts: 2, backoffMs: 1_000 };
      const definition = defineWorkflow(
        {
          name: 'failure-retry-stage-budget',
          version: '1.0.0',
          input: stageValueSchema,
          snapshot: stageValueSchema,
          events: {},
          outputs: {},
          completion: stageValueSchema,
        },
        {
          initialize: (input) => input,
          events: {},
          stages: {
            start: {
              execute: async (snapshot) => {
                calls.first += 1;
                if (calls.first < 2)
                  return ok(failure({ reason: 'first flaky', retry }));
                return ok(transition({ next: 'second', snapshot }));
              },
            },
            second: {
              execute: async (snapshot) => {
                calls.second += 1;
                if (calls.second < 2)
                  return ok(failure({ reason: 'second flaky', retry }));
                return ok(complete({ result: { value: snapshot.value } }));
              },
            },
          },
        },
      );
      const started = await definition.start(
        runtime,
        { value: 'budget' },
        { instanceId: 'fr-5' },
      );
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(definition, 'fr-5');
      setSystemTime(new Date(T0 + 1_000));
      // The first stage's retry succeeds and moves on; the second stage then
      // fails once and still gets its own retry.
      await runtime.executeWorkflowStage(definition, 'fr-5');
      await runtime.executeWorkflowStage(definition, 'fr-5');
      expect(calls).toEqual({ first: 2, second: 1 });
      expect(await storage.getInstance('fr-5')).toMatchObject({
        status: 'waiting',
        currentStage: 'second',
      });
      setSystemTime(new Date(T0 + 2_000));
      await runtime.executeWorkflowStage(definition, 'fr-5');
      expect(calls).toEqual({ first: 2, second: 2 });
      expect(await storage.getInstance('fr-5')).toMatchObject({
        status: 'completed',
      });
    } finally {
      await stop();
    }
  });

  test('a child start that storage cannot complete is a WORKFLOW_START_FAILED result, not a failed run', async () => {
    setSystemTime(new Date(T0));
    let failChildSave = true;
    const { storage, runtime, stop } = await fixture(
      'failure-retry-child-start',
      (base) =>
        new Proxy(base, {
          get(target, prop, receiver) {
            if (prop === 'saveInstance')
              return async (
                ...args: Parameters<WorkflowStorage['saveInstance']>
              ) => {
                if (failChildSave && args[0].id === 'child-1')
                  throw new Error('storage unavailable');
                return target.saveInstance(...args);
              };
            const value: unknown = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
    );
    try {
      const child = workflow(
        {
          name: 'failure-retry-child',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );
      const codes: string[] = [];
      const parent = workflow(
        {
          name: 'failure-retry-parent',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async ({ step }) => {
          const started = await step.startWorkflow(
            child,
            {},
            { instanceId: 'child-1' },
          );
          if (started.isErr()) {
            codes.push(started.error.code);
            return step.fail({
              type: 'failure',
              reason: 'child start failed',
              retry:
                started.error.code === 'WORKFLOW_START_FAILED'
                  ? { maxAttempts: 2, backoffMs: 1_000 }
                  : undefined,
            });
          }
          return ok({ ok: true });
        },
      );
      const started = await parent.start(runtime, {}, { instanceId: 'fr-4' });
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(parent, 'fr-4');
      expect(codes).toEqual(['WORKFLOW_START_FAILED']);
      expect(await storage.getInstance('fr-4')).toMatchObject({
        status: 'waiting',
      });
      expect(await storage.getInstance('child-1')).toBeNull();

      failChildSave = false;
      setSystemTime(new Date(T0 + 1_000));
      await runtime.executeWorkflowStage(parent, 'fr-4');
      expect(await storage.getInstance('fr-4')).toMatchObject({
        status: 'completed',
      });
      expect(await storage.getInstance('child-1')).toMatchObject({
        workflowName: 'failure-retry-child',
      });
      expect(await storage.getEvents('child-1', 'started')).toHaveLength(1);
    } finally {
      await stop();
    }
  });
});
