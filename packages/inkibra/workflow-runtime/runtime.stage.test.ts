import { expect, test } from 'bun:test';
import { ok } from 'neverthrow';
import initLogger from '@inkibra/logger';
import { createJobQueueSpy } from './__tests__/fixtures/job-queue-spy';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import type { WorkflowStorage } from '@inkibra/workflow-api/type-workflow';
import { createWorkflowRuntime } from './runtime';
import {
  stageCountSchema,
  stageSeedSchema,
  stageValueSchema,
} from './__tests__/runtime.stage.fixtures.schemas';
import { complete, defineWorkflow, transition } from '@inkibra/workflow-api';

function storageWithHeartbeatOverride(
  storage: WorkflowStorage,
  heartbeatLock: WorkflowStorage['heartbeatLock'],
): WorkflowStorage {
  return new Proxy(storage, {
    get(target, property, receiver) {
      if (property === 'heartbeatLock') return heartbeatLock;
      const value = Reflect.get(target, property, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('stage workflow recovers through the selected typed definition and completes', async () => {
  const storageFixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-contract-test',
  );
  try {
    const runtime = createWorkflowRuntime(
      storageFixture.storage,
      initLogger('workflow-runtime-stage-contract-test'),
      createJobQueueSpy().queue,
    );
    const definition = defineWorkflow(
      {
        name: 'typed-stage-contract-test',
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
              ok(complete({ result: { value: snapshot.value.toUpperCase() } })),
          },
        },
      },
    );

    const started = await definition.start(
      runtime,
      { value: 'recover' },
      { instanceId: 'typed-stage-instance' },
    );
    if (started.isErr()) throw started.error;
    const instance = started.value;
    await runtime.executeWorkflowStage(definition, instance.id);

    await expect(
      storageFixture.storage.getInstance(instance.id),
    ).resolves.toMatchObject({
      status: 'completed',
      snapshot: { value: 'recover' },
    });
    await expect(
      storageFixture.storage.getEvents(instance.id, 'completed'),
    ).resolves.toEqual([
      expect.objectContaining({ payload: { value: 'RECOVER' } }),
    ]);
  } finally {
    await storageFixture.stop();
  }
});

test('declared snapshot transitions preserve durable stage state across ticks', async () => {
  const storageFixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-snapshot-contract-test',
  );
  try {
    const runtime = createWorkflowRuntime(
      storageFixture.storage,
      initLogger('workflow-runtime-stage-snapshot-contract-test'),
      createJobQueueSpy().queue,
    );
    const definition = defineWorkflow(
      {
        name: 'typed-stage-snapshot-contract-test',
        version: '1.0.0',
        input: stageSeedSchema,
        snapshot: stageCountSchema,
        events: {},
        outputs: {},
        completion: stageCountSchema,
      },
      {
        initialize: (input) => ({ count: input.seed }),
        events: {},
        stages: {
          start: {
            execute: async (snapshot) =>
              ok(
                transition({
                  snapshot: { count: snapshot.count + 1 },
                  next: 'finish',
                }),
              ),
          },
          finish: {
            execute: async (snapshot) => ok(complete({ result: snapshot })),
          },
        },
      },
    );
    const started = await definition.start(runtime, { seed: 9 });
    if (started.isErr()) throw started.error;
    await runtime.executeWorkflowStage(definition, started.value.id);
    await expect(
      storageFixture.storage.getInstance(started.value.id),
    ).resolves.toMatchObject({
      status: 'running',
      currentStage: 'finish',
      snapshot: { count: 10 },
    });
    await runtime.executeWorkflowStage(definition, started.value.id);
    await expect(
      storageFixture.storage.getInstance(started.value.id),
    ).resolves.toMatchObject({
      status: 'completed',
      snapshot: { count: 10 },
    });
  } finally {
    await storageFixture.stop();
  }
});
test('queued execution for a missing instance is a no-op', async () => {
  const storageFixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-missing-instance-contract-test',
  );
  try {
    const queueSpy = createJobQueueSpy();
    const runtime = createWorkflowRuntime(
      storageFixture.storage,
      initLogger('workflow-runtime-stage-missing-instance-contract-test'),
      queueSpy.queue,
    );
    let executed = false;
    const definition = defineWorkflow(
      {
        name: 'typed-stage-missing-instance-contract-test',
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
              executed = true;
              return ok(complete({ result: snapshot }));
            },
          },
        },
      },
    );
    await runtime.executeWorkflowStage(definition, 'missing-stage-instance');
    expect(executed).toBe(false);
    expect(queueSpy.scheduled).toEqual([]);
  } finally {
    await storageFixture.stop();
  }
});

test('failed stage execution records a failed terminal state and rejects the caller', async () => {
  const storageFixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-failure-contract-test',
  );
  try {
    const runtime = createWorkflowRuntime(
      storageFixture.storage,
      initLogger('workflow-runtime-stage-failure-contract-test'),
      createJobQueueSpy().queue,
    );
    const definition = defineWorkflow(
      {
        name: 'typed-stage-failure-contract-test',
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
            execute: async () => {
              throw new Error('stage contract failure');
            },
          },
        },
      },
    );
    const started = await definition.start(runtime, { value: 'failure' });
    if (started.isErr()) throw started.error;
    const instance = started.value;
    await expect(
      runtime.executeWorkflowStage(definition, instance.id),
    ).rejects.toThrow('stage contract failure');
    await expect(
      storageFixture.storage.getInstance(instance.id),
    ).resolves.toMatchObject({
      status: 'failed',
    });
  } finally {
    await storageFixture.stop();
  }
});
test('restartTerminal resurrects a failed stage instance with fresh selected input', async () => {
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-restart-terminal-contract-test',
  );
  try {
    const runtime = createWorkflowRuntime(
      fixture.storage,
      initLogger('workflow-runtime-stage-restart-terminal-contract-test'),
      createJobQueueSpy().queue,
    );
    let shouldFail = true;
    const definition = defineWorkflow(
      {
        name: 'typed-stage-restart-terminal-contract-test',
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
              if (shouldFail) throw new Error('terminal restart failure');
              return ok(complete({ result: snapshot }));
            },
          },
        },
      },
    );
    const first = await definition.start(runtime, { value: 'first' });
    if (first.isErr()) throw first.error;
    await expect(
      runtime.executeWorkflowStage(definition, first.value.id),
    ).rejects.toThrow('terminal restart failure');
    shouldFail = false;
    const restarted = await definition.start(
      runtime,
      { value: 'restarted' },
      { instanceId: first.value.id, restartTerminal: true },
    );
    if (restarted.isErr()) throw restarted.error;
    expect(restarted.value.status).toBe('running');
    expect(restarted.value.snapshot).toEqual({ value: 'restarted' });
    await runtime.executeWorkflowStage(definition, restarted.value.id);
    await expect(
      fixture.storage.getInstance(restarted.value.id),
    ).resolves.toMatchObject({
      status: 'completed',
      snapshot: { value: 'restarted' },
    });
  } finally {
    await fixture.stop();
  }
});

test('live lease loss rejects stage execution instead of accepting an uncommitted result', async () => {
  const fixture = await createPgliteWorkflowStorageFixture(
    'workflow-runtime-stage-live-lease-loss-contract-test',
  );
  try {
    const queue = createJobQueueSpy();
    const storage = storageWithHeartbeatOverride(
      fixture.storage,
      async () => false,
    );
    const runtime = createWorkflowRuntime(
      storage,
      initLogger('workflow-runtime-stage-live-lease-loss-contract-test'),
      queue.queue,
    );
    const definition = defineWorkflow(
      {
        name: 'typed-stage-live-lease-loss-contract-test',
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
            execute: async (snapshot) => ok(complete({ result: snapshot })),
          },
        },
      },
    );
    const started = await definition.start(runtime, { value: 'lease-loss' });
    if (started.isErr()) throw started.error;
    queue.scheduled.length = 0;
    const execution = await runtime.executeWorkflowStage(
      definition,
      started.value.id,
    );
    expect(execution.isErr()).toBe(true);
    expect(queue.scheduled).toEqual([]);
  } finally {
    await fixture.stop();
  }
});
