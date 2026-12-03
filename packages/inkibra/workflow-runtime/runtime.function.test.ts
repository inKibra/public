import { describe, expect, test } from 'bun:test';
import { err, ok } from 'neverthrow';
import initLogger from '@inkibra/logger';
import { stub } from '@inkibra/test-support/stub';
import { createJobQueueSpy } from './__tests__/fixtures/job-queue-spy';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import {
  createWorkflowDeliveryClaimId,
  createWorkflowOutputId,
  workflow,
  workflowEventToken,
} from '@inkibra/workflow-api';
import {
  approvalEventPayloadSchema,
  commonInputSchema,
  doneCompletionSchema,
  identifiedInputSchema,
  obligationResolvedPayloadSchema,
  okCompletionSchema,
  outputRoutePayloadSchema,
  recipientEventPayloadSchema,
  signalPayloadSchema,
  timeoutCompletionSchema,
  waitAllCompletionSchema,
  waitAllEventPayloadSchema,
  waitAnyCompletionSchema,
} from './__tests__/runtime.function.fixtures.schemas';
import type { WorkflowEventDocumentWire } from './storage-dal.table';
import { WORKFLOW_COLLECTION } from './storage-dal.table';
import { createWorkflowRuntime } from './runtime';
import type { WorkflowExactInstanceEventDispatchParams } from '@inkibra/workflow-api/type-workflow-service';
import type {
  WorkflowInitialInstance,
  WorkflowOutput,
  WorkflowOutputClaimRef,
  WorkflowStorage,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

const exactEventDispatchParams = {
  workflowName: 'exact-event-workflow',
  workflowVersion: '1.0.0',
  eventName: 'obligationResolved',
  token: 'obligation:target',
  payload: { accepted: true },
  instanceId: 'exact-event-target',
} satisfies WorkflowExactInstanceEventDispatchParams;

function createStorageWithAmbiguousSave(
  base: WorkflowStorage,
): WorkflowStorage {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'saveInstance') {
        return async (instance: WorkflowInitialInstance<JsonValue>) => {
          await target.saveInstance(instance);
          throw new Error('ambiguous workflow creation result');
        };
      }

      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function createStorageWithHeartbeatOverride(
  base: WorkflowStorage,
  heartbeatLock: WorkflowStorage['heartbeatLock'],
): WorkflowStorage {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === 'heartbeatLock') return heartbeatLock;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

describe('function workflow runtime', () => {
  test('persists reconciliation result after an interrupted replay-never step without replaying callback', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-function-step-interrupted-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-function-step-interrupted-test',
      );
      let executions = 0;
      const fnWorkflow = workflow(
        {
          name: 'function-step-interrupted',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async ({ step }) => {
          const result = await step.run(
            {
              name: 'external-effect',
              replay: 'never',
              interruptedResult: { ok: false },
              schema: okCompletionSchema,
            },
            async () => {
              executions += 1;
              throw new Error('replayed external dispatch');
            },
          );
          return ok(result);
        },
      );
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        createJobQueueSpy().queue,
      );
      const instance = await fnWorkflow
        .start(runtime, { id: 'function-step-interrupted-1' })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await storageFixture.storage.commitTransition({
        instanceId: instance.id,
        events: [
          {
            eventType: 'function_step_started',
            payload: { stepName: 'external-effect' },
            timestamp: '2026-01-01T00:00:01.000Z',
          },
        ],
        now: '2026-01-01T00:00:01.000Z',
      });
      expect(
        await storageFixture.storage.getEvents(
          instance.id,
          'function_step_started',
        ),
      ).toHaveLength(1);
      expect(
        await storageFixture.storage.getEvents(
          instance.id,
          'function_step_completed',
        ),
      ).toHaveLength(0);

      const restartedRuntime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        createJobQueueSpy().queue,
      );
      await restartedRuntime.executeWorkflowStage(fnWorkflow, instance.id);

      expect(executions).toBe(0);
      expect(
        await storageFixture.storage.getEvents(
          instance.id,
          'function_step_completed',
        ),
      ).toHaveLength(1);
      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.status).toBe('completed');
      expect(completed?.snapshot).toEqual({ ok: false });
    } finally {
      await storageFixture.stop();
    }
  });

  test('reuses a completed function step result when a later wait resumes the workflow', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-function-step-memoized-test',
    );

    try {
      const logger = initLogger('workflow-runtime-function-step-memoized-test');
      let executions = 0;
      const fnWorkflow = workflow(
        {
          name: 'function-step-memoized',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: { resume: { name: 'resume', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ step, events }) => {
          await step.run(
            {
              name: 'external-effect',
              schema: okCompletionSchema,
            },
            async () => {
              executions += 1;
              return { ok: true };
            },
          );
          const resumed = await step.waitForAny({
            name: 'resume',
            tokens: [workflowEventToken(events.resume, 'resume')],
          });
          if (resumed.isErr()) return err(resumed.error);
          return ok({ ok: !resumed.value.timedOut });
        },
      );
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        createJobQueueSpy().queue,
      );
      const instance = await fnWorkflow
        .start(runtime, { id: 'function-step-memoized-1' })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);
      const emitted = await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'resume',
        token: workflowEventToken(fnWorkflow.contract.events.resume, 'resume')
          .token,
        payload: { ok: true },
      });
      expect(emitted.isOk()).toBe(true);
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      expect(executions).toBe(1);
      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.status).toBe('completed');
      expect(completed?.snapshot).toEqual({ ok: true });
    } finally {
      await storageFixture.stop();
    }
  });

  test('replays waitForAny exact event payload from the durable wait resolution', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-any-payload-replay-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-wait-any-payload-replay-test',
      );
      const firstQueueSpy = createJobQueueSpy();
      const firstRuntime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        firstQueueSpy.queue,
      );
      const payload = {
        approval: {
          actor: 'reviewer',
          score: 9,
        },
        labels: ['human-reviewed', 'ready'],
      };
      const fnWorkflow = workflow(
        {
          name: 'wait-any-payload-replay',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: waitAnyCompletionSchema,
          events: {
            approved: { name: 'approved', schema: approvalEventPayloadSchema },
          },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-for-approval',
            tokens: [
              workflowEventToken(events.approved, `approved:${input.id}`),
            ],
          });
          if (waitResult.isErr()) return err(waitResult.error);
          const wait = waitResult.value;

          return ok(
            wait.timedOut
              ? { timedOut: true, token: null }
              : { timedOut: false, token: wait.token, payload: wait.payload },
          );
        },
      );
      const instance = await fnWorkflow
        .start(firstRuntime, {
          id: 'wait-any-payload-replay-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      await firstRuntime.executeWorkflowStage(fnWorkflow, instance.id);

      await firstRuntime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'approved',
        token: 'approved:wait-any-payload-replay-1',
        payload,
      });

      const resolutions = await storageFixture.storage.getEvents(
        instance.id,
        'function_wait_resolved',
      );
      expect(resolutions).toHaveLength(1);
      expect(resolutions[0]?.payload).toEqual({
        stepName: 'wait-for-approval',
        token: 'approved:wait-any-payload-replay-1',
        timedOut: false,
        payload,
      });

      const replayQueueSpy = createJobQueueSpy();
      const replayRuntime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        replayQueueSpy.queue,
      );
      await replayRuntime.executeWorkflowStage(fnWorkflow, instance.id);

      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.snapshot).toEqual({
        timedOut: false,
        token: 'approved:wait-any-payload-replay-1',
        payload,
      });
    } finally {
      await storageFixture.stop();
    }
  });
  test('rejects a malformed replayed event payload before typed workflow completion', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-malformed-replayed-event-test',
    );
    try {
      const logger = initLogger(
        'workflow-runtime-malformed-replayed-event-test',
      );
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        createJobQueueSpy().queue,
      );
      const fnWorkflow = workflow(
        {
          name: 'malformed-replayed-event',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: waitAnyCompletionSchema,
          events: {
            approved: { name: 'approved', schema: approvalEventPayloadSchema },
          },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-for-approval',
            tokens: [
              workflowEventToken(events.approved, `approved:${input.id}`),
            ],
          });
          if (waitResult.isErr()) return err(waitResult.error);
          const wait = waitResult.value;
          return ok(
            wait.timedOut
              ? { timedOut: true, token: null }
              : { timedOut: false, token: wait.token, payload: wait.payload },
          );
        },
      );
      const instance = await fnWorkflow
        .start(runtime, {
          id: 'malformed-replayed-event-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);
      await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'approved',
        token: 'approved:malformed-replayed-event-1',
        payload: {
          approval: { actor: 'reviewer', score: 9 },
          labels: ['ready'],
        },
      });

      const received = await storageFixture.storage.getEvents(
        instance.id,
        'event_received',
      );
      const event = received[0];
      if (event === undefined)
        throw new Error('Expected persisted event receipt');
      const row = await storageFixture.driver.get<WorkflowEventDocumentWire>(
        logger,
        WORKFLOW_COLLECTION,
        event.id,
      );
      if (row.isErr() || row.value.value === undefined) {
        throw new Error('Expected persisted event row');
      }
      const replaced = await storageFixture.driver.replace(
        logger,
        WORKFLOW_COLLECTION,
        row.value.value.cas,
        {
          ...row.value.value.value,
          payload: {
            eventName: 'approved',
            token: 'approved:malformed-replayed-event-1',
            payload: {
              approval: { actor: 'reviewer', score: 'not-a-number' },
              labels: ['ready'],
            },
          },
        },
      );
      expect(replaced.isErr()).toBe(false);

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      await expect(
        storageFixture.storage.getInstance(instance.id),
      ).resolves.toMatchObject({
        status: 'failed',
      });
    } finally {
      await storageFixture.stop();
    }
  });

  test('returns the final resolving event payload from waitForAll', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-all-final-payload-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-all-final-payload-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );
      const finalPayload = {
        phase: 'billing',
        receipt: {
          id: 'receipt-42',
          total: 1250,
        },
      };
      const fnWorkflow = workflow(
        {
          name: 'wait-all-final-payload',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: waitAllCompletionSchema,
          events: {
            approved: { name: 'approved', schema: waitAllEventPayloadSchema },
            billed: { name: 'billed', schema: waitAllEventPayloadSchema },
          },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAll({
            name: 'wait-for-approval-and-billing',
            tokens: [
              workflowEventToken(events.approved, `approved:${input.id}`),
              workflowEventToken(events.billed, `billed:${input.id}`),
            ],
          });
          if (waitResult.isErr()) return err(waitResult.error);
          const wait = waitResult.value;
          return ok(
            wait.timedOut
              ? { timedOut: true, token: null }
              : { timedOut: false, token: wait.token, payload: wait.payload },
          );
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'wait-all-final-payload-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'approved',
        token: 'approved:wait-all-final-payload-1',
        payload: { phase: 'approval', approver: 'reviewer' },
      });

      const stillWaiting = await storageFixture.storage.getInstance(
        instance.id,
      );
      expect(stillWaiting?.status).toBe('waiting');
      expect(stillWaiting?.eventTokens).toEqual([
        'billed:wait-all-final-payload-1',
      ]);

      await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'billed',
        token: 'billed:wait-all-final-payload-1',
        payload: finalPayload,
      });
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.snapshot).toEqual({
        timedOut: false,
        token: 'billed:wait-all-final-payload-1',
        payload: finalPayload,
      });
    } finally {
      await storageFixture.stop();
    }
  });

  test('omits wait payload after timeout', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-timeout-payload-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-timeout-payload-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );
      const fnWorkflow = workflow(
        {
          name: 'wait-timeout-without-payload',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: timeoutCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-for-never',
            tokens: [workflowEventToken(events.signal, `never:${input.id}`)],
            timeout: 0,
          });
          if (waitResult.isErr()) return err(waitResult.error);
          const wait = waitResult.value;
          return ok(
            wait.timedOut
              ? { timedOut: true, hasPayload: false }
              : {
                  timedOut: false,
                  token: wait.token,
                  hasPayload: 'payload' in wait,
                },
          );
        },
      );
      const instance = await fnWorkflow
        .start(runtime, {
          id: 'wait-timeout-payload-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.snapshot).toEqual({
        timedOut: true,
        hasPayload: false,
      });
    } finally {
      await storageFixture.stop();
    }
  });

  test('idempotent start of existing running instance is read-only and preserves durable state', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-existing-running-start-test',
    );

    try {
      const logger = initLogger('workflow-runtime-existing-running-start-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'deterministic-instance',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      const first = await fnWorkflow
        .start(
          runtime,
          { initial: true },
          { instanceId: 'construct-scheduler:abc' },
        )
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(queueSpy.scheduled).toHaveLength(1);
      queueSpy.scheduled.length = 0;

      const second = await fnWorkflow
        .start(
          runtime,
          { initial: true },
          { instanceId: 'construct-scheduler:abc' },
        )
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      expect(first.id).toBe('construct-scheduler:abc');
      expect(second.id).toBe('construct-scheduler:abc');
      expect(queueSpy.scheduled).toEqual([]);
      const persisted = await storageFixture.storage.getInstance(
        'construct-scheduler:abc',
      );
      expect(persisted?.status).toBe('running');
      expect(persisted?.input).toEqual({ initial: true });
    } finally {
      await storageFixture.stop();
    }
  });

  test('ambiguous creation after a concurrent insert schedules deterministic execution', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-ambiguous-start-test',
    );

    try {
      const logger = initLogger('workflow-runtime-ambiguous-start-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        createStorageWithAmbiguousSave(storageFixture.storage),
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'ambiguous-deterministic-instance',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      const started = await fnWorkflow
        .start(
          runtime,
          { initial: true },
          { instanceId: 'construct-scheduler:ambiguous' },
        )
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      expect(started.id).toBe('construct-scheduler:ambiguous');
      expect(started.status).toBe('running');
      expect(queueSpy.scheduled).toEqual([
        {
          instanceId: 'construct-scheduler:ambiguous',
          workflowName: 'ambiguous-deterministic-instance',
          workflowVersion: '1.0.0',
          delayMs: 0,
          jobId: 'exec-construct-scheduler:ambiguous',
        },
      ]);
    } finally {
      await storageFixture.stop();
    }
  });

  test('schedules immediate execution when timeout job cannot be promoted', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-promote-fallback-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-promote-fallback-test');
      const queueSpy = createJobQueueSpy({
        promoteResult: false,
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'wait-promote-fallback',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 5_000,
          });
          if (waitResult.isErr()) return err(waitResult.error);

          return ok({ done: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'promote-fallback-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const waiting = await storageFixture.storage.getInstance(instance.id);
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.timeoutJobId).toBeDefined();
      if (!waiting?.timeoutJobId) {
        return;
      }

      queueSpy.scheduled.length = 0;

      await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'signal',
        token: 'signal:promote-fallback-1',
        payload: { ok: true },
      });

      expect(queueSpy.promoted).toContain(waiting.timeoutJobId);
      expect(queueSpy.scheduled.length).toBe(1);
      expect(queueSpy.scheduled[0]?.instanceId).toBe(instance.id);
      expect(queueSpy.scheduled[0]?.delayMs).toBe(0);
    } finally {
      await storageFixture.stop();
    }
  });

  test('does not schedule immediate execution when timeout promote succeeds', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-promote-success-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-promote-success-test');
      const queueSpy = createJobQueueSpy({
        promoteResult: true,
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'wait-promote-success',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 5_000,
          });
          if (waitResult.isErr()) return err(waitResult.error);

          return ok({ done: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'promote-success-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const waiting = await storageFixture.storage.getInstance(instance.id);
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.timeoutJobId).toBeDefined();
      if (!waiting?.timeoutJobId) {
        return;
      }

      queueSpy.scheduled.length = 0;

      await runtime.emitEvent({
        workflowName: fnWorkflow.name,
        eventName: 'signal',
        token: 'signal:promote-success-1',
        payload: { ok: true },
      });

      expect(queueSpy.promoted).toContain(waiting.timeoutJobId);
      expect(queueSpy.scheduled.length).toBe(0);
    } finally {
      await storageFixture.stop();
    }
  });

  test('starting an existing waiting instance does not schedule before its timeout', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-waiting-start-test',
    );
    try {
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        initLogger('workflow-runtime-waiting-start-test'),
        queueSpy.queue,
      );
      const fnWorkflow = workflow(
        {
          name: 'waiting-start',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waited = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 60_000,
          });
          if (waited.isErr()) return err(waited.error);
          return ok({ done: true });
        },
      );
      const started = await fnWorkflow.start(runtime, {
        id: 'waiting-start-1',
      });
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(fnWorkflow, started.value.id);
      const waiting = await storageFixture.storage.getInstance(
        started.value.id,
      );
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.waitTimeoutAt).toBeDefined();
      queueSpy.scheduled.length = 0;

      const restarted = await fnWorkflow.start(
        runtime,
        { id: 'waiting-start-1' },
        { instanceId: started.value.id },
      );
      if (restarted.isErr()) throw restarted.error;

      expect(restarted.value.status).toBe('waiting');
      expect(queueSpy.scheduled).toEqual([]);
      expect(
        await storageFixture.storage.getInstance(started.value.id),
      ).toEqual(waiting);
    } finally {
      await storageFixture.stop();
    }
  });

  test('explicit execution scheduling leaves a future wait durable state unchanged', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-explicit-before-timeout-test',
    );
    try {
      const queueSpy = createJobQueueSpy({ promoteResult: false });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        initLogger('workflow-runtime-explicit-before-timeout-test'),
        queueSpy.queue,
      );
      const fnWorkflow = workflow(
        {
          name: 'explicit-before-timeout',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waited = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 60_000,
          });
          if (waited.isErr()) return err(waited.error);
          return ok({ done: true });
        },
      );
      const started = await fnWorkflow.start(runtime, { id: 'explicit-1' });
      if (started.isErr()) throw started.error;
      await runtime.executeWorkflowStage(fnWorkflow, started.value.id);
      const before = await storageFixture.storage.getInstance(started.value.id);
      expect(before?.status).toBe('waiting');
      if (!before || !runtime.ensureWorkflowExecution) return;
      queueSpy.scheduled.length = 0;

      const ensured = await runtime.ensureWorkflowExecution({
        instanceId: before.id,
        workflowName: fnWorkflow.name,
      });
      const after = await storageFixture.storage.getInstance(before.id);

      expect(ensured.status).toBe('scheduled');
      expect(queueSpy.scheduled).toHaveLength(1);
      expect(queueSpy.scheduled[0]?.delayMs).toBe(0);
      expect(after).toEqual(before);
    } finally {
      await storageFixture.stop();
    }
  });

  test('ensureWorkflowExecution promotes timeout job when present', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-ensure-execution-promote-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-ensure-execution-promote-test',
      );
      const queueSpy = createJobQueueSpy({
        promoteResult: true,
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'ensure-execution-promote',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 5_000,
          });
          if (waitResult.isErr()) return err(waitResult.error);

          return ok({ done: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'ensure-promote-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const waiting = await storageFixture.storage.getInstance(instance.id);
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.timeoutJobId).toBeDefined();
      if (!waiting?.timeoutJobId || !runtime.ensureWorkflowExecution) {
        return;
      }

      queueSpy.scheduled.length = 0;

      const ensured = await runtime.ensureWorkflowExecution({
        instanceId: instance.id,
        workflowName: fnWorkflow.name,
      });

      expect(queueSpy.promoted).toContain(waiting.timeoutJobId);
      expect(queueSpy.scheduled.length).toBe(0);
      expect(ensured.status).toBe('promoted');
    } finally {
      await storageFixture.stop();
    }
  });

  test('ensureWorkflowExecution schedules immediate when timeout promote fails', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-ensure-execution-schedule-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-ensure-execution-schedule-test',
      );
      const queueSpy = createJobQueueSpy({
        promoteResult: false,
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'ensure-execution-schedule',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 5_000,
          });
          if (waitResult.isErr()) return err(waitResult.error);

          return ok({ done: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'ensure-schedule-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const waiting = await storageFixture.storage.getInstance(instance.id);
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.timeoutJobId).toBeDefined();
      if (!waiting?.timeoutJobId || !runtime.ensureWorkflowExecution) {
        return;
      }

      queueSpy.scheduled.length = 0;

      const ensured = await runtime.ensureWorkflowExecution({
        instanceId: instance.id,
        workflowName: fnWorkflow.name,
      });

      expect(queueSpy.promoted).toContain(waiting.timeoutJobId);
      expect(queueSpy.scheduled.length).toBe(1);
      expect(queueSpy.scheduled[0]?.instanceId).toBe(instance.id);
      expect(queueSpy.scheduled[0]?.delayMs).toBe(0);
      expect(ensured.status).toBe('scheduled');
    } finally {
      await storageFixture.stop();
    }
  });

  test('cancels waiting workflow durably before removing queued jobs and stale execution no-ops', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-cancel-timeout-job-test',
    );

    try {
      const logger = initLogger('workflow-runtime-cancel-timeout-job-test');
      let instanceId = '';
      let statusVisibleDuringTimeoutRemoval: string | undefined;
      let timeoutJobIdVisibleDuringTimeoutRemoval: string | undefined;
      let terminalOutputVisibleDuringTimeoutRemoval = false;
      const queueSpy = createJobQueueSpy({
        onRemoveJob: async () => {
          const visibleInstance =
            await storageFixture.storage.getInstance(instanceId);
          statusVisibleDuringTimeoutRemoval = visibleInstance?.status;
          timeoutJobIdVisibleDuringTimeoutRemoval =
            visibleInstance?.timeoutJobId;
          const visibleTerminalOutput = visibleInstance
            ? (
                await storageFixture.storage.selectTerminalOutputsBySequence(
                  visibleInstance,
                )
              ).at(-1)
            : undefined;
          terminalOutputVisibleDuringTimeoutRemoval =
            visibleTerminalOutput?.kind === 'terminal' &&
            visibleTerminalOutput.terminalStatus === 'cancelled';
        },
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      const fnWorkflow = workflow(
        {
          name: 'cancel-timeout-job',
          version: '1.0.0',
          input: identifiedInputSchema,
          completion: doneCompletionSchema,
          events: { signal: { name: 'signal', schema: signalPayloadSchema } },
          outputs: {},
        },
        async ({ input, step, events }) => {
          const waitResult = await step.waitForAny({
            name: 'wait-signal',
            tokens: [workflowEventToken(events.signal, `signal:${input.id}`)],
            timeout: 5_000,
          });
          if (waitResult.isErr()) return err(waitResult.error);

          return ok({ done: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'cancel-timeout-job-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      instanceId = instance.id;

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const waiting = await storageFixture.storage.getInstance(instance.id);
      expect(waiting?.status).toBe('waiting');
      const timeoutJobId = waiting?.timeoutJobId;
      expect(timeoutJobId).toBeDefined();
      if (!timeoutJobId) {
        throw new Error('Expected waiting workflow to have a timeout job id');
      }

      const cancelWorkflowInstance = runtime.cancelWorkflowInstance;
      if (!cancelWorkflowInstance) {
        throw new Error('Expected workflow runtime cancellation support');
      }

      // A caller that observed an earlier revision of this run cancels nothing.
      const missed = await cancelWorkflowInstance({
        instanceId: instance.id,
        reason: 'stale observation',
        expectedModified: '1970-01-01T00:00:00.000Z',
      });
      expect(missed).toBe(false);
      expect(
        (await storageFixture.storage.getInstance(instance.id))?.status,
      ).toBe('waiting');

      const cancelled = await cancelWorkflowInstance({
        instanceId: instance.id,
        reason: 'user requested cancellation',
        expectedModified: waiting?.modified,
      });

      expect(cancelled).toBe(true);
      expect(queueSpy.removedExecutionJobs).toEqual([instance.id]);
      expect(queueSpy.removed).toEqual([timeoutJobId]);
      expect(statusVisibleDuringTimeoutRemoval).toBe('cancelled');
      expect(timeoutJobIdVisibleDuringTimeoutRemoval).toBeUndefined();
      expect(terminalOutputVisibleDuringTimeoutRemoval).toBe(true);

      const after = await storageFixture.storage.getInstance(instance.id);
      expect(after?.status).toBe('cancelled');
      expect(after?.timeoutJobId).toBeUndefined();
      const afterTerminalOutput = after
        ? (
            await storageFixture.storage.selectTerminalOutputsBySequence(after)
          ).at(-1)
        : undefined;
      expect(afterTerminalOutput?.terminalStatus).toBe('cancelled');

      const scheduledBeforeStaleExecution = [...queueSpy.scheduled];
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);
      expect(queueSpy.scheduled).toEqual(scheduledBeforeStaleExecution);
      const afterStaleExecution = await storageFixture.storage.getInstance(
        instance.id,
      );
      expect(afterStaleExecution?.status).toBe('cancelled');
    } finally {
      await storageFixture.stop();
    }
  });

  test('does not persist stage result after workflow lock lease is lost mid-execution', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lease-loss-no-persist-test',
    );

    try {
      const logger = initLogger('workflow-runtime-lease-loss-no-persist-test');
      const queueSpy = createJobQueueSpy();

      let heartbeatCount = 0;
      const storage = createStorageWithHeartbeatOverride(
        storageFixture.storage,
        async (instanceId, executionId, leaseDurationMs) => {
          heartbeatCount += 1;
          if (heartbeatCount === 1) {
            return storageFixture.storage.heartbeatLock(
              instanceId,
              executionId,
              leaseDurationMs,
            );
          }
          return false;
        },
      );

      const runtime = createWorkflowRuntime(storage, logger, queueSpy.queue);

      const fnWorkflow = workflow(
        {
          name: 'lease-loss-no-persist',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lease-loss-no-persist-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      const executionResult = await runtime.executeWorkflowStage(
        fnWorkflow,
        instance.id,
      );
      expect(executionResult.isErr()).toBe(true);
      if (executionResult.isErr()) {
        expect(executionResult.error.code).toBe('WORKFLOW_CELL_RUNTIME');
        if (executionResult.error.code === 'WORKFLOW_CELL_RUNTIME') {
          expect(executionResult.error.data.reason).toBe(
            `Workflow lease lost for instance ${instance.id}`,
          );
          expect(executionResult.error.causedBy).toBeInstanceOf(Error);
        }
      }

      const current = await storageFixture.storage.getInstance(instance.id);
      expect(current?.status).toBe('running');

      const completedEvents = (
        await storageFixture.storage.getEvents(instance.id, 'completed')
      ).length;
      expect(completedEvents).toBe(0);
    } finally {
      await storageFixture.stop();
    }
  });

  test('old execution cannot fence-overwrite state after competing lock owner advances instance', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lease-loss-fence-overwrite-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-lease-loss-fence-overwrite-test',
      );
      const queueSpy = createJobQueueSpy();

      let firstExecutionId: string | undefined;
      let firstExecutionHeartbeatCount = 0;

      const storage = createStorageWithHeartbeatOverride(
        storageFixture.storage,
        async (instanceId, executionId, leaseDurationMs) => {
          if (!firstExecutionId) {
            firstExecutionId = executionId;
          }

          if (executionId === firstExecutionId) {
            firstExecutionHeartbeatCount += 1;
            if (firstExecutionHeartbeatCount === 1) {
              return storageFixture.storage.heartbeatLock(
                instanceId,
                executionId,
                leaseDurationMs,
              );
            }
            return false;
          }

          return storageFixture.storage.heartbeatLock(
            instanceId,
            executionId,
            leaseDurationMs,
          );
        },
      );

      const runtime = createWorkflowRuntime(storage, logger, queueSpy.queue);

      const fnWorkflow = workflow(
        {
          name: 'lease-loss-fence-overwrite',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lease-loss-fence-overwrite-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      const executionResult = await runtime.executeWorkflowStage(
        fnWorkflow,
        instance.id,
      );
      expect(executionResult.isErr()).toBe(true);
      if (executionResult.isErr()) {
        expect(executionResult.error.code).toBe('WORKFLOW_CELL_RUNTIME');
        if (executionResult.error.code === 'WORKFLOW_CELL_RUNTIME') {
          expect(executionResult.error.data.reason).toBe(
            `Workflow lease lost for instance ${instance.id}`,
          );
          expect(executionResult.error.causedBy).toBeInstanceOf(Error);
        }
      }

      const afterLeaseLoss = await storageFixture.storage.getInstance(
        instance.id,
      );
      expect(afterLeaseLoss?.status).toBe('running');

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.status).toBe('completed');

      const completedEvents = await storageFixture.storage.getEvents(
        instance.id,
        'completed',
      );
      expect(completedEvents.length).toBe(1);
    } finally {
      await storageFixture.stop();
    }
  });

  test('rejects invalid lock contention retry intervals with the validation error', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-invalid-lock-contention-retry-interval-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-invalid-lock-contention-retry-interval-test',
      );
      const queueSpy = createJobQueueSpy();
      const expectedMessage =
        'lockContentionRetryMinIntervalMs must be a positive finite number';
      const invalidIntervals = [
        { name: 'zero', value: 0 },
        { name: 'negative', value: -1 },
        { name: 'NaN', value: Number.NaN },
        { name: 'Infinity', value: Infinity },
      ];

      for (const invalidInterval of invalidIntervals) {
        let thrownError: unknown;
        try {
          createWorkflowRuntime(
            storageFixture.storage,
            logger,
            queueSpy.queue,
            {
              lockContentionRetryMinIntervalMs: invalidInterval.value,
            },
          );
        } catch (error) {
          thrownError = error;
        }

        expect(thrownError, invalidInterval.name).toBeInstanceOf(Error);
        if (!(thrownError instanceof Error)) {
          throw new Error(
            `Expected ${invalidInterval.name} interval to throw an Error`,
          );
        }
        expect(thrownError.message, invalidInterval.name).toBe(expectedMessage);
      }
    } finally {
      await storageFixture.stop();
    }
  });

  test('throttles lock contention retries per workflow instance', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lock-contention-throttle-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-lock-contention-throttle-test',
      );
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        {
          lockContentionRetryMinIntervalMs: 250,
        },
      );
      const runtimeFromOtherProcess = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        {
          lockContentionRetryMinIntervalMs: 250,
        },
      );

      const fnWorkflow = workflow(
        {
          name: 'lock-contention-throttle',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lock-contention-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      queueSpy.scheduled.length = 0;

      const locked = await storageFixture.storage.lockInstance(
        instance.id,
        'foreign-exec',
        30_000,
      );
      expect(locked).not.toBeNull();

      const realDateNow = Date.now;
      let fakeNow = 1_000;
      Date.now = () => fakeNow;
      try {
        await runtime.executeWorkflowStage(fnWorkflow, instance.id);
        await runtime.executeWorkflowStage(fnWorkflow, instance.id);
        fakeNow = 1_100;
        await runtimeFromOtherProcess.executeWorkflowStage(
          fnWorkflow,
          instance.id,
        );

        expect(queueSpy.scheduled.length).toBe(2);
        expect(queueSpy.scheduled[0]?.instanceId).toBe(instance.id);
        expect(queueSpy.scheduled[0]?.delayMs).toBe(250);
        expect(queueSpy.scheduled[1]?.instanceId).toBe(instance.id);
        expect(queueSpy.scheduled[1]?.delayMs).toBe(250);
        expect(queueSpy.scheduled[0]?.jobId).toBe(
          `lock-contention-retry-${instance.id}`,
        );
        expect(queueSpy.scheduled[1]?.jobId).toBe(queueSpy.scheduled[0]?.jobId);
      } finally {
        Date.now = realDateNow;
        await storageFixture.storage.unlockInstance(
          instance.id,
          'foreign-exec',
        );
      }
    } finally {
      await storageFixture.stop();
    }
  });

  test('keeps one deterministic retry job id across sustained contention windows', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lock-contention-retry-uniqueness-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-lock-contention-retry-uniqueness-test',
      );
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        { lockContentionRetryMinIntervalMs: 250 },
      );
      const fnWorkflow = workflow(
        {
          name: 'lock-contention-retry-uniqueness',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => ok({ ok: true }),
      );
      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lock-contention-retry-uniqueness-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      queueSpy.scheduled.length = 0;
      const locked = await storageFixture.storage.lockInstance(
        instance.id,
        'foreign-exec',
        30_000,
      );
      expect(locked).not.toBeNull();

      const realDateNow = Date.now;
      let fakeNow = 1_000;
      Date.now = () => fakeNow;
      try {
        for (let window = 0; window < 4; window += 1) {
          await runtime.executeWorkflowStage(fnWorkflow, instance.id);
          fakeNow += 251;
        }

        const jobIds = queueSpy.scheduled.map((job) => job.jobId);
        expect(jobIds).toHaveLength(4);
        expect(new Set(jobIds)).toEqual(
          new Set([`lock-contention-retry-${instance.id}`]),
        );
      } finally {
        Date.now = realDateNow;
        await storageFixture.storage.unlockInstance(
          instance.id,
          'foreign-exec',
        );
      }
    } finally {
      await storageFixture.stop();
    }
  });

  test('active lock contention retry coalesces simultaneous contention under deterministic id', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-active-lock-contention-retry-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-active-lock-contention-retry-test',
      );
      const instanceId = 'active-lock-contention-retry-1';
      const activeRetryJobId = `lock-contention-retry-${instanceId}`;
      const queueSpy = createJobQueueSpy({
        jobStates: {
          [activeRetryJobId]: 'active',
        },
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        {
          lockContentionRetryMinIntervalMs: 250,
        },
      );

      let executions = 0;
      const fnWorkflow = workflow(
        {
          name: 'active-lock-contention-retry',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => {
          executions += 1;
          return ok({ ok: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {}, { instanceId })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      let releaseSchedule: () => void = () => {};
      const scheduleCanFinish = new Promise<void>((resolve) => {
        releaseSchedule = resolve;
      });
      let scheduleStarted: () => void = () => {};
      const scheduleDidStart = new Promise<void>((resolve) => {
        scheduleStarted = resolve;
      });
      queueSpy.queue.scheduleExecution = async (
        scheduledInstanceId,
        workflowName,
        workflowVersion,
        delayMs,
        options,
      ) => {
        const jobId =
          options?.jobId ?? `${scheduledInstanceId}:missing-retry-job-id`;
        queueSpy.scheduled.push({
          instanceId: scheduledInstanceId,
          workflowName,
          workflowVersion,
          delayMs,
          jobId,
        });
        scheduleStarted();
        await scheduleCanFinish;
        return jobId;
      };
      queueSpy.scheduled.length = 0;

      const locked = await storageFixture.storage.lockInstance(
        instance.id,
        'foreign-exec',
        30_000,
      );
      expect(locked).not.toBeNull();

      const realDateNow = Date.now;
      Date.now = () => 250;
      try {
        const firstContention = runtime.executeWorkflowStage(
          fnWorkflow,
          instance.id,
        );
        await scheduleDidStart;
        const secondContention = runtime.executeWorkflowStage(
          fnWorkflow,
          instance.id,
        );

        releaseSchedule();
        await Promise.all([firstContention, secondContention]);

        expect(executions).toBe(0);
        expect(queueSpy.scheduled).toHaveLength(1);
        expect(queueSpy.scheduled[0]?.instanceId).toBe(instance.id);
        expect(queueSpy.scheduled[0]?.delayMs).toBe(250);
        expect(queueSpy.scheduled[0]?.jobId).toBe(
          `lock-contention-retry-${instance.id}`,
        );
        expect(queueSpy.scheduled[0]?.jobId).toBe(activeRetryJobId);
      } finally {
        Date.now = realDateNow;
        await storageFixture.storage.unlockInstance(
          instance.id,
          'foreign-exec',
        );
      }
    } finally {
      await storageFixture.stop();
    }
  });

  test('rejects when lock contention retry enqueue fails without running workflow code', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lock-contention-enqueue-failure-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-lock-contention-enqueue-failure-test',
      );
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        {
          lockContentionRetryMinIntervalMs: 250,
        },
      );

      let executions = 0;
      const fnWorkflow = workflow(
        {
          name: 'lock-contention-enqueue-failure',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => {
          executions += 1;
          return ok({ ok: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lock-contention-enqueue-failure-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      const enqueueError = new Error('lock contention retry enqueue failed');
      queueSpy.queue.scheduleExecution = async () => {
        throw enqueueError;
      };

      const locked = await storageFixture.storage.lockInstance(
        instance.id,
        'foreign-exec',
        30_000,
      );
      expect(locked).not.toBeNull();

      try {
        await expect(
          runtime.executeWorkflowStage(fnWorkflow, instance.id),
        ).rejects.toBe(enqueueError);
        expect(executions).toBe(0);
      } finally {
        await storageFixture.storage.unlockInstance(
          instance.id,
          'foreign-exec',
        );
      }
    } finally {
      await storageFixture.stop();
    }
  });

  test('lock contention retry can resume a previously stranded workflow', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-lock-contention-resume-test',
    );

    try {
      const logger = initLogger('workflow-runtime-lock-contention-resume-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
        {
          lockContentionRetryMinIntervalMs: 250,
        },
      );

      let executions = 0;
      const fnWorkflow = workflow(
        {
          name: 'lock-contention-resume',
          version: '1.0.0',
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {},
          outputs: {},
        },
        async () => {
          executions += 1;
          return ok({ ok: true });
        },
      );

      const instance = await fnWorkflow
        .start(runtime, {
          id: 'lock-contention-resume-1',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });

      queueSpy.scheduled.length = 0;

      const locked = await storageFixture.storage.lockInstance(
        instance.id,
        'foreign-exec',
        30_000,
      );
      expect(locked).not.toBeNull();

      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      expect(executions).toBe(0);
      expect(queueSpy.scheduled).toHaveLength(1);
      expect(queueSpy.scheduled[0]?.delayMs).toBe(250);

      await storageFixture.storage.unlockInstance(instance.id, 'foreign-exec');
      await runtime.executeWorkflowStage(fnWorkflow, instance.id);

      const completed = await storageFixture.storage.getInstance(instance.id);
      expect(completed?.status).toBe('completed');
      expect(executions).toBe(1);
    } finally {
      await storageFixture.stop();
    }
  });

  test('reconciles unscheduled running workflow as immediate deterministic execution', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-running-reconcile-test',
    );

    try {
      const logger = initLogger('workflow-runtime-running-reconcile-test');
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'running-reconcile-1',
          workflowName: 'running-reconcile',
          now: '2026-01-01T00:00:00.000Z',
        }),
      );

      const result = await runtime.reconcileRunningExecutions({
        workflowName: 'running-reconcile',
      });

      expect(result).toEqual({
        checkedInstances: 1,
        scheduledInstances: 1,
        skippedInstances: 0,
        failedInstances: 0,
      });
      expect(queueSpy.scheduled).toEqual([
        {
          instanceId: 'running-reconcile-1',
          workflowName: 'running-reconcile',
          workflowVersion: '1.0.0',
          delayMs: 0,
          jobId: 'exec-running-reconcile-1',
        },
      ]);
    } finally {
      await storageFixture.stop();
    }
  });

  test('reconciles missing future wait timeout job without mutating workflow state', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-reconcile-future-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-reconcile-future-test');
      const now = new Date('2026-01-01T00:00:00.000Z');
      const waitTimeoutAt = new Date(now.getTime() + 60_000).toISOString();
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'waiting-future-1',
          workflowName: 'wait-reconcile',
          input: {},
          now: now.toISOString(),
        }),
      );
      await storageFixture.storage.commitTransition({
        instanceId: 'waiting-future-1',
        updates: {
          status: 'waiting',
          eventTokens: ['signal:future'],
          waitMode: 'any',
          waitingStepKey: 'wait-signal',
          waitTimeoutAt,
          timeoutJobId: 'missing-timeout-job',
        },
        events: [],
        now: now.toISOString(),
      });

      const result = await runtime.reconcileWaitingExecutions?.({ now });
      expect(result).toEqual({
        checkedInstances: 1,
        scheduledInstances: 1,
        skippedInstances: 0,
        failedInstances: 0,
      });
      expect(queueSpy.scheduled).toEqual([
        {
          instanceId: 'waiting-future-1',
          workflowName: 'wait-reconcile',
          workflowVersion: '1.0.0',
          delayMs: 60_000,
          jobId: 'missing-timeout-job',
        },
      ]);

      const after =
        await storageFixture.storage.getInstance('waiting-future-1');
      expect(after?.status).toBe('waiting');
      expect(after?.timeoutJobId).toBe('missing-timeout-job');
      expect(after?.waitTimeoutAt).toBe(waitTimeoutAt);
    } finally {
      await storageFixture.stop();
    }
  });

  test('reconciles overdue wait timeout as immediate execution', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-reconcile-overdue-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-reconcile-overdue-test');
      const now = new Date('2026-01-01T00:00:00.000Z');
      const waitTimeoutAt = new Date(now.getTime() - 1_000).toISOString();
      const queueSpy = createJobQueueSpy({
        jobStates: {
          'stale-timeout-job': 'delayed',
        },
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'waiting-overdue-1',
          workflowName: 'wait-reconcile',
          input: {},
          now: now.toISOString(),
        }),
      );
      await storageFixture.storage.commitTransition({
        instanceId: 'waiting-overdue-1',
        updates: {
          status: 'waiting',
          eventTokens: ['signal:overdue'],
          waitMode: 'any',
          waitingStepKey: 'wait-signal',
          waitTimeoutAt,
          timeoutJobId: 'stale-timeout-job',
        },
        events: [],
        now: now.toISOString(),
      });

      const result = await runtime.reconcileWaitingExecutions?.({ now });
      expect(result?.scheduledInstances).toBe(1);
      expect(queueSpy.scheduled[0]?.instanceId).toBe('waiting-overdue-1');
      expect(queueSpy.scheduled[0]?.delayMs).toBe(0);
    } finally {
      await storageFixture.stop();
    }
  });

  test('reconciles future wait timeout with stale retained job using replacement id', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-reconcile-stale-test',
    );

    try {
      const logger = initLogger('workflow-runtime-wait-reconcile-stale-test');
      const now = new Date('2026-01-01T00:00:00.000Z');
      const waitTimeoutAt = new Date(now.getTime() + 60_000).toISOString();
      const queueSpy = createJobQueueSpy({
        jobStates: {
          'retained-completed-timeout-job': 'completed',
        },
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'waiting-stale-1',
          workflowName: 'wait-reconcile',
          input: {},
          now: now.toISOString(),
        }),
      );
      await storageFixture.storage.commitTransition({
        instanceId: 'waiting-stale-1',
        updates: {
          status: 'waiting',
          eventTokens: ['signal:stale'],
          waitMode: 'any',
          waitingStepKey: 'wait-signal',
          waitTimeoutAt,
          timeoutJobId: 'retained-completed-timeout-job',
        },
        events: [],
        now: now.toISOString(),
      });

      const result = await runtime.reconcileWaitingExecutions?.({ now });
      expect(result?.scheduledInstances).toBe(1);
      expect(queueSpy.scheduled[0]?.jobId).toBe(
        `reconcile-timeout-waiting-stale-1-${encodeURIComponent(waitTimeoutAt)}`,
      );
      expect(queueSpy.scheduled[0]?.delayMs).toBe(60_000);
    } finally {
      await storageFixture.stop();
    }
  });

  test('skips future wait timeout when delayed job still exists', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-wait-reconcile-existing-test',
    );

    try {
      const logger = initLogger(
        'workflow-runtime-wait-reconcile-existing-test',
      );
      const now = new Date('2026-01-01T00:00:00.000Z');
      const waitTimeoutAt = new Date(now.getTime() + 60_000).toISOString();
      const queueSpy = createJobQueueSpy({
        jobStates: {
          'existing-timeout-job': 'delayed',
        },
      });
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queueSpy.queue,
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'waiting-existing-1',
          workflowName: 'wait-reconcile',
          input: {},
          now: now.toISOString(),
        }),
      );
      await storageFixture.storage.commitTransition({
        instanceId: 'waiting-existing-1',
        updates: {
          status: 'waiting',
          eventTokens: ['signal:existing'],
          waitMode: 'any',
          waitingStepKey: 'wait-signal',
          waitTimeoutAt,
          timeoutJobId: 'existing-timeout-job',
        },
        events: [],
        now: now.toISOString(),
      });

      const result = await runtime.reconcileWaitingExecutions?.({ now });
      expect(result).toEqual({
        checkedInstances: 1,
        scheduledInstances: 0,
        skippedInstances: 1,
        failedInstances: 0,
      });
      expect(queueSpy.scheduled).toEqual([]);
    } finally {
      await storageFixture.stop();
    }
  });

  test('rejects output delivery when consumer is missing or the claimed route mismatches', async () => {
    const now = '2026-01-01T00:00:00.000Z';
    const logger = initLogger('workflow-runtime-output-consumer-route-test');
    const queueSpy = createJobQueueSpy();
    const recipient = {
      name: 'recipient',
      schema: recipientEventPayloadSchema,
    };
    workflow(
      {
        name: 'output-route',
        version: '1.0.0',
        input: commonInputSchema,
        completion: okCompletionSchema,
        events: { recipient },
        outputs: {
          'send-email': {
            schema: outputRoutePayloadSchema,
            response: recipient,
            answers: {},
          },
        },
      },
      async () => ok({ ok: true }),
    );
    const outputId = createWorkflowOutputId('output-route-1', 1);
    const attemptId = createWorkflowDeliveryClaimId(
      outputId,
      'consumer-a',
      'route-a',
      1,
    );
    const attempt = {
      status: 'open' as const,
      attemptId,
      consumerId: 'consumer-a',
      route: 'route-a',
      claimedAt: now,
      expiresAt: '2026-01-01T00:01:00.000Z',
    };
    const claimedOutput: WorkflowOutput = {
      id: outputId,
      type: 'workflow_output',
      workflowInstanceId: 'output-route-1',
      workflowName: 'output-route',
      workflowVersion: '1.0.0',
      sequence: 1,
      kind: 'actionable',
      name: 'send-email',
      payload: { subject: 'hello' },
      correlation: {
        inputName: 'recipient',
        token: 'user-1',
      },
      status: 'claimed',
      consumerId: 'consumer-a',
      route: 'route-a',
      claimExpiresAt: attempt.expiresAt,
      attempts: {
        failed: [],
        open: attempt,
      },
      created: now,
      modified: now,
    };
    const ref: WorkflowOutputClaimRef = {
      outputId,
      consumerId: 'consumer-a',
      attemptId,
    };
    const storage = stub<WorkflowStorage>()({
      used: {
        getOutput: async () => claimedOutput,
      },
      unused: {
        discardUnsettledOutputs: true,
        retainTerminalInstance: true,
        getPendingAdmission: true,
        getInstance: true,
        saveInstance: true,
        commitTransition: true,
        lockInstance: true,
        heartbeatLock: true,
        unlockInstance: true,
        getEvents: true,
        getRunEvents: true,
        getStageEvents: true,
        retireStageHistory: true,
        selectInstanceEvents: true,
        selectReceivedEventsByToken: true,
        selectPendingActionableOutputs: true,
        iterateOutputsForInstance: true,
        selectTerminalOutputsBySequence: true,
        selectFirstTerminalOutputAfterSequence: true,
        selectActionableOutputsAfterSequence: true,
        selectOutputById: true,
        listPendingOutputs: true,
        claimOutput: true,
        recordConsumerCheckpoint: true,
        recordOutputDeliveryFailure: true,
        recordOutputCheckpointFailure: true,
        markOutputDelivered: true,
        getConsumerCheckpoint: true,
        findInstancesByToken: true,
        listWaitingInstancesWithTimeout: true,
        listRunningInstances: true,
      },
    });
    const runtimeWithoutConsumer = createWorkflowRuntime(
      storage,
      logger,
      queueSpy.queue,
    );

    await expect(
      runtimeWithoutConsumer.deliverWorkflowOutput(ref),
    ).rejects.toThrow(
      'Workflow output delivery attempted without a configured consumer',
    );

    let applyCalls = 0;
    const runtimeWithDifferentRoute = createWorkflowRuntime(
      storage,
      logger,
      queueSpy.queue,
      {
        outputConsumer: {
          consumerId: 'consumer-a',
          route: 'route-b',
          application: 'external',
          leaseMs: 60_000,
          maxAttempts: 3,
          retryDelayMs: 1_000,
          apply: async () => {
            applyCalls += 1;
            return ok({
              appliedAt: now,
              data: { delivered: true },
            });
          },
        },
      },
    );

    await expect(
      runtimeWithDifferentRoute.deliverWorkflowOutput(ref),
    ).rejects.toThrow(
      'Claimed workflow output does not match configured consumer route',
    );
    expect(applyCalls).toBe(0);
  });
  test('recognizes exact-instance event replay after committed delivery', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-exact-event-replay-test',
    );

    try {
      const logger = initLogger('workflow-runtime-exact-event-replay-test');
      const firstQueueSpy = createJobQueueSpy();
      const firstRuntime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        firstQueueSpy.queue,
      );
      const now = '2026-01-01T00:00:00.000Z';
      const workflowVersion = '1.0.0';
      workflow(
        {
          name: 'exact-event-workflow',
          version: workflowVersion,
          input: commonInputSchema,
          completion: okCompletionSchema,
          events: {
            obligationResolved: {
              name: 'obligationResolved',
              schema: obligationResolvedPayloadSchema,
            },
          },
          outputs: {},
        },
        async () => ok({ ok: true }),
      );

      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'exact-event-target',
          workflowName: 'exact-event-workflow',
          input: {},
          now,
        }),
      );
      await storageFixture.storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'exact-event-unrelated',
          workflowName: 'exact-event-workflow',
          input: {},
          now,
        }),
      );
      await storageFixture.storage.commitTransition({
        instanceId: 'exact-event-target',
        updates: {
          status: 'waiting',
          eventTokens: ['obligation:target'],
          waitMode: 'any',
          waitingStepKey: 'wait-obligation',
        },
        events: [],
        now,
      });

      const firstDelivery = await firstRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(firstDelivery.status).toBe('delivered');
      if (firstDelivery.status !== 'delivered') {
        throw new Error('expected first exact event delivery');
      }
      expect(firstDelivery.dispatch.matchedInstances).toBe(1);
      expect(firstDelivery.dispatch.resumedInstances).toBe(1);
      expect(firstQueueSpy.scheduled).toHaveLength(1);

      const replayQueueSpy = createJobQueueSpy();
      const replayRuntime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        replayQueueSpy.queue,
      );
      const replayDelivery = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(replayDelivery).toEqual({
        status: 'observed-equivalent',
        instanceId: 'exact-event-target',
        identity: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: true },
        },
      });
      expect(replayQueueSpy.scheduled).toHaveLength(0);

      const payloadConflict = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
          payload: { accepted: false },
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(payloadConflict).toEqual({
        status: 'identity-conflict',
        instanceId: 'exact-event-target',
        expected: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: false },
        },
        observed: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: true },
        },
      });

      const eventNameConflict = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
          eventName: 'obligationRejected',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(eventNameConflict).toEqual({
        status: 'identity-conflict',
        instanceId: 'exact-event-target',
        expected: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationRejected',
          token: 'obligation:target',
          payload: { accepted: true },
        },
        observed: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: true },
        },
      });

      const workflowVersionConflict = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
          workflowVersion: '2.0.0',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(workflowVersionConflict).toEqual({
        status: 'identity-conflict',
        instanceId: 'exact-event-target',
        expected: {
          workflowName: 'exact-event-workflow',
          workflowVersion: '2.0.0',
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: true },
        },
        observed: {
          workflowName: 'exact-event-workflow',
          workflowVersion,
          eventName: 'obligationResolved',
          token: 'obligation:target',
          payload: { accepted: true },
        },
      });

      const unrelatedDelivery = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
          instanceId: 'exact-event-unrelated',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(unrelatedDelivery).toEqual({
        status: 'not-waiting',
        instanceId: 'exact-event-unrelated',
      });

      const missingDelivery = await replayRuntime
        .emitEventToInstanceAndReport({
          ...exactEventDispatchParams,
          instanceId: 'exact-event-missing',
        })
        .then((result) => {
          if (result.isErr()) throw result.error;
          return result.value;
        });
      expect(missingDelivery).toEqual({
        status: 'instance-not-found',
        instanceId: 'exact-event-missing',
      });
      expect(replayQueueSpy.scheduled).toHaveLength(0);
    } finally {
      await storageFixture.stop();
    }
  });
});

describe('replies that arrive before their wait', () => {
  // Preview regression: a host answered a posted request between the
  // workflow's emitOutput and its wait; the reply was refused as not
  // waiting and retried 30 s later, so a phone call rang 30 s late.
  const replied = { name: 'replied', schema: signalPayloadSchema } as const;
  const requestWorkflow = (name: string) =>
    workflow(
      {
        name,
        version: '1.0.0',
        input: identifiedInputSchema,
        completion: okCompletionSchema,
        events: { replied },
        outputs: {
          request: {
            schema: outputRoutePayloadSchema,
            response: replied,
            answers: {},
          },
        },
      },
      async ({ input, step, events }) => {
        const token = workflowEventToken(events.replied, `request:${input.id}`);
        const emitted = await step.emitOutput(
          'request',
          { subject: input.id },
          { inputName: 'replied', token },
        );
        if (emitted.isErr()) return err(emitted.error);
        const answer = await step.waitForAny({
          name: 'reply',
          tokens: [token],
        });
        if (answer.isErr()) return err(answer.error);
        if (answer.value.timedOut) throw new Error('No timeout was set');
        return ok({ ok: answer.value.payload.ok });
      },
    );
  /** Storage whose next commit carrying an output is followed, before the workflow continues, by `between`. */
  const answeringBetween = (
    base: WorkflowStorage,
    between: () => Promise<void>,
  ): WorkflowStorage => {
    let answered = false;
    return new Proxy(base, {
      get(target, prop, receiver) {
        if (prop === 'commitTransition')
          return async (
            commit: Parameters<WorkflowStorage['commitTransition']>[0],
          ) => {
            const result = await target.commitTransition(commit);
            if (!answered && (commit.outputs?.length ?? 0) > 0) {
              answered = true;
              await between();
            }
            return result;
          };
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };
  /** Instance ids by workflow input id, set when each instance starts. */
  const instances = new Map<string, string>();
  const reply = (name: string, id: string, payload = { ok: true }) => ({
    workflowName: name,
    workflowVersion: '1.0.0',
    eventName: 'replied',
    token: `request:${id}`,
    payload,
    instanceId: instances.get(id) ?? id,
  });

  test('a reply between the request and its wait is kept and resolves the wait at once', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-early-reply-test',
    );
    try {
      const logger = initLogger('workflow-runtime-early-reply-test');
      const queue = createJobQueueSpy();
      const fn = requestWorkflow('early-reply');
      const statuses: string[] = [];
      let runtime: ReturnType<typeof createWorkflowRuntime> | undefined;
      const storage = answeringBetween(storageFixture.storage, async () => {
        const first = await runtime!.emitEventToInstanceAndReport(
          reply(fn.name, 'early-1'),
        );
        if (first.isErr()) throw first.error;
        statuses.push(first.value.status);
        // A redelivered reply is recognised, not kept twice.
        const again = await runtime!.emitEventToInstanceAndReport(
          reply(fn.name, 'early-1'),
        );
        if (again.isErr()) throw again.error;
        statuses.push(again.value.status);
        // A different answer to the same request conflicts.
        const conflicting = await runtime!.emitEventToInstanceAndReport(
          reply(fn.name, 'early-1', { ok: false }),
        );
        if (conflicting.isErr()) throw conflicting.error;
        statuses.push(conflicting.value.status);
      });
      runtime = createWorkflowRuntime(storage, logger, queue.queue);
      const started = await fn.start(runtime, { id: 'early-1' });
      if (started.isErr()) throw started.error;
      const instanceId = started.value.id;
      instances.set('early-1', instanceId);
      const scheduledAtStart = queue.scheduled.length;
      await runtime.executeWorkflowStage(fn, instanceId);

      expect(statuses).toEqual([
        'delivered',
        'observed-equivalent',
        'identity-conflict',
      ]);
      const finished = await storageFixture.storage.getInstance(instanceId);
      expect(finished?.status).toBe('completed');
      expect(finished?.snapshot).toEqual({ ok: true });
      // Resolved in the same run: nothing was scheduled to resume it.
      expect(queue.scheduled).toHaveLength(scheduledAtStart);

      // Replay after a restart reads the durable resolution.
      const resolutions = await storageFixture.storage.getEvents(
        instanceId,
        'function_wait_resolved',
      );
      expect(resolutions.map((event) => event.payload)).toEqual([
        {
          stepName: 'reply',
          token: 'request:early-1',
          timedOut: false,
          payload: { ok: true },
        },
      ]);
    } finally {
      await storageFixture.stop();
    }
  });

  test('a reply to nothing the instance asked for is still refused', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-unrequested-reply-test',
    );
    try {
      const logger = initLogger('workflow-runtime-unrequested-reply-test');
      const queue = createJobQueueSpy();
      const fn = requestWorkflow('unrequested-reply');
      let status: string | undefined;
      let runtime: ReturnType<typeof createWorkflowRuntime> | undefined;
      const storage = answeringBetween(storageFixture.storage, async () => {
        const unrelated = await runtime!.emitEventToInstanceAndReport({
          ...reply(fn.name, 'unrequested-1'),
          token: 'request:someone-else',
        });
        if (unrelated.isErr()) throw unrelated.error;
        status = unrelated.value.status;
      });
      runtime = createWorkflowRuntime(storage, logger, queue.queue);
      const started = await fn.start(runtime, { id: 'unrequested-1' });
      if (started.isErr()) throw started.error;
      const instanceId = started.value.id;
      instances.set('unrequested-1', instanceId);
      await runtime.executeWorkflowStage(fn, instanceId);

      expect(status).toBe('not-waiting');
      const waiting = await storageFixture.storage.getInstance(instanceId);
      expect(waiting?.status).toBe('waiting');
      expect(waiting?.eventTokens).toEqual(['request:unrequested-1']);
    } finally {
      await storageFixture.stop();
    }
  });

  test('a reply to an abandoned request is refused', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-abandoned-reply-test',
    );
    try {
      const logger = initLogger('workflow-runtime-abandoned-reply-test');
      const queue = createJobQueueSpy();
      const fn = requestWorkflow('abandoned-reply');
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queue.queue,
      );
      const started = await fn.start(runtime, { id: 'abandoned-1' });
      if (started.isErr()) throw started.error;
      const instanceId = started.value.id;
      instances.set('abandoned-1', instanceId);
      await runtime.executeWorkflowStage(fn, instanceId);
      const cancelled = await runtime.cancelWorkflowInstance({
        instanceId,
        reason: 'abandoned',
      });
      expect(cancelled).toBe(true);
      const late = await runtime.emitEventToInstanceAndReport(
        reply(fn.name, 'abandoned-1'),
      );
      if (late.isErr()) throw late.error;
      expect(late.value.status).toBe('cancelled');
    } finally {
      await storageFixture.stop();
    }
  });

  test('a reply kept while the wait starts is delivered to the wait', async () => {
    const storageFixture = await createPgliteWorkflowStorageFixture(
      'workflow-runtime-reply-during-wait-test',
    );
    try {
      const logger = initLogger('workflow-runtime-reply-during-wait-test');
      const queue = createJobQueueSpy();
      const fn = requestWorkflow('reply-during-wait');
      const runtime = createWorkflowRuntime(
        storageFixture.storage,
        logger,
        queue.queue,
      );
      const started = await fn.start(runtime, { id: 'during-1' });
      if (started.isErr()) throw started.error;
      const instanceId = started.value.id;
      instances.set('during-1', instanceId);
      // The request is posted and the wait registered, as if the wait
      // committed between the reply's check and its receipt.
      await runtime.executeWorkflowStage(fn, instanceId);
      const held = createWorkflowRuntime(
        new Proxy(storageFixture.storage, {
          get(target, prop, receiver) {
            if (prop === 'getInstance')
              return async (id: string) => {
                const instance = await target.getInstance(id);
                // The reply's first look: not waiting yet.
                return instance && !seen
                  ? ((seen = true), { ...instance, eventTokens: [] })
                  : instance;
              };
            const value = Reflect.get(target, prop, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        }),
        logger,
        queue.queue,
      );
      let seen = false;
      const delivered = await held.emitEventToInstanceAndReport(
        reply(fn.name, 'during-1'),
      );
      if (delivered.isErr()) throw delivered.error;
      expect(delivered.value.status).toBe('delivered');
      const resumed = await storageFixture.storage.getInstance(instanceId);
      expect(resumed?.status).toBe('running');
      await runtime.executeWorkflowStage(fn, instanceId);
      const finished = await storageFixture.storage.getInstance(instanceId);
      expect(finished?.snapshot).toEqual({ ok: true });
    } finally {
      await storageFixture.stop();
    }
  });
});
