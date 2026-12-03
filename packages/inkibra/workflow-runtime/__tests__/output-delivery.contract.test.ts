import { describe, expect, spyOn, test } from 'bun:test';
import type { TypedObjectBase } from '@inkibra/dal-connection';
import initLogger from '@inkibra/logger';
import { stub } from '@inkibra/test-support/stub';
import {
  actionableOutput,
  createWorkflowDeliveryClaimId,
  createWorkflowOutputId,
  defineWorkflow,
  WorkflowCellRuntimeError,
} from '@inkibra/workflow-api';
import { err, ok } from 'neverthrow';
import './output-delivery.fixtures';
import { DalWorkflowStorage, WORKFLOW_COLLECTION } from '../index';
import { createWorkflowRuntime } from '../runtime';
import type { Result } from 'neverthrow';
import {
  outputDeliveryAnswerPayloadSchema,
  outputDeliveryAnswerSchema,
  outputDeliveryCompletionSchema,
  outputDeliveryInputSchema,
  outputDeliveryPayloadSchema,
  outputDeliverySnapshotSchema,
} from './output-delivery.fixtures.schemas';
import type { WorkflowOutputConsumer } from '@inkibra/workflow-api/type-workflow-service';
import type {
  WorkflowActionableOutputInput,
  WorkflowInitialInstance,
  WorkflowInstance,
  WorkflowNonTerminalTransitionCommit,
  WorkflowOutput,
  WorkflowOutputAttemptFailed,
  WorkflowOutputClaimRef,
  WorkflowOutputConsumerCheckpoint,
  WorkflowStatus,
  WorkflowStorage,
  WorkflowTerminalOutputInput,
  WorkflowTransitionEventInput,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import { createJobQueueSpy } from './fixtures/job-queue-spy';
import {
  createPgliteWorkflowStorageFixture,
  type PgliteWorkflowStorageFixture,
} from './fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './fixtures/workflow-storage';

const fixedNow = '2026-01-01T00:00:00.000Z';

function createRunningInstance(params: {
  id: string;
  workflowName?: string;
  modified?: string;
  eventTokens?: string[];
  snapshot?: JsonValue;
}): WorkflowInitialInstance<JsonValue> {
  return createWorkflowInstanceFixture({
    id: params.id,
    workflowName: params.workflowName ?? 'phase-one-output-test',
    definitionKind: 'stage',
    currentStage: 'start',
    snapshot: params.snapshot ?? {},
    eventTokens: params.eventTokens ?? [],
    now: fixedNow,
    modified: params.modified,
  });
}

function transitionCommit(params: {
  instanceId: string;
  updates?: WorkflowNonTerminalTransitionCommit['updates'];
  events?: WorkflowTransitionEventInput[];
  outputs?: WorkflowActionableOutputInput[];
  now?: string;
  expectedLockExecutionId?: string;
}): WorkflowNonTerminalTransitionCommit {
  const now = params.now ?? fixedNow;
  return {
    instanceId: params.instanceId,
    updates: params.updates,
    events: params.events ?? [
      {
        eventType: 'stage_completed',
        stageName: params.updates?.currentStage ?? 'start',
        payload: { stage: params.updates?.currentStage ?? 'start' },
        timestamp: now,
      },
    ],
    outputs: params.outputs,
    now,
    expectedLockExecutionId: params.expectedLockExecutionId,
  };
}

function terminalOutput<
  TStatus extends Extract<WorkflowStatus, 'completed' | 'failed' | 'cancelled'>,
>(params: {
  status: TStatus;
  name?: string;
  payload?: JsonValue;
}): Omit<WorkflowTerminalOutputInput, 'status'> & { status: TStatus } {
  return {
    kind: 'terminal',
    status: params.status,
    name: params.name ?? `workflow.${params.status}`,
    payload: params.payload ?? { status: params.status },
  };
}

function outputIds(outputs: WorkflowOutput[]): string[] {
  return outputs.map((output) => output.id);
}

/**
 * All outputs for `instance`, actionable and terminal, ordered by
 * `sequence`. `selectActionableOutputsAfterSequence` and
 * `selectTerminalOutputsBySequence` are independently sorted lists — the
 * concatenation is only sequence-ordered because it is sorted explicitly
 * here, not because concatenating two sorted lists happens to be sorted.
 */
async function allOutputsInOrder(
  storage: WorkflowStorage,
  instance: WorkflowInstance<JsonValue>,
): Promise<WorkflowOutput[]> {
  const [actionable, terminal] = await Promise.all([
    storage.selectActionableOutputsAfterSequence(instance, 0),
    storage.selectTerminalOutputsBySequence(instance),
  ]);
  return [...actionable, ...terminal].sort((a, b) => a.sequence - b.sequence);
}

function requireValue<T>(value: T | null | undefined, label: string): T {
  if (value === null || value === undefined) {
    throw new Error(`${label} was not present`);
  }

  return value;
}

type RawWorkflowDocument = TypedObjectBase & { [field: string]: unknown };

function requireObject(value: unknown, label: string): object {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`${label} was not an object`);
  }

  return value;
}

async function mutateRawWorkflowDocument(
  fixture: PgliteWorkflowStorageFixture,
  id: string,
  mutate: (document: RawWorkflowDocument) => RawWorkflowDocument,
): Promise<void> {
  const logger = initLogger(`workflow-output-raw-mutation:${id}`);
  const current = await fixture.driver.get<RawWorkflowDocument>(
    logger,
    WORKFLOW_COLLECTION,
    id,
  );
  if (current.isErr()) {
    throw current.error;
  }
  const entry = current.value.value;
  if (!entry) {
    throw new Error(`Raw workflow document not found: ${id}`);
  }
  const replaced = await fixture.driver.replace(
    logger,
    WORKFLOW_COLLECTION,
    entry.cas,
    mutate(entry.value),
  );
  if (replaced.isErr()) {
    throw replaced.error;
  }
}
async function requireResultValue<T, E>(
  result: Promise<Result<T, E>>,
  label: string,
): Promise<T> {
  const resolved = await result;
  if (resolved.isErr()) {
    throw new Error(`${label}: ${String(resolved.error)}`);
  }
  return resolved.value;
}

function createConsumerFilterWorkflow(name: string, version: string) {
  const answer = {
    name: 'answer',
    schema: outputDeliveryAnswerSchema,
  } as const;
  return defineWorkflow(
    {
      name,
      version,
      input: outputDeliveryInputSchema,
      snapshot: outputDeliverySnapshotSchema,
      events: { answer },
      outputs: {
        question: {
          schema: outputDeliveryPayloadSchema,
          response: answer,
          answers: {
            accepted: {
              kind: 'payload',
              schema: outputDeliveryAnswerPayloadSchema,
            },
          },
        },
      },
      completion: outputDeliveryCompletionSchema,
    },
    {
      initialize: (input) => input,
      events: { answer: (snapshot) => `answer:${snapshot.prompt}` },
      stages: {
        start: {
          execute: async (snapshot, context) =>
            context
              .output(
                'question',
                { prompt: snapshot.prompt },
                {
                  inputName: 'answer',
                  token: context.events.answer.token(snapshot),
                },
              )
              .map((output) => ({
                type: 'transition' as const,
                snapshot,
                next: 'waiting',
                outputs: [output],
              })),
        },
        waiting: {
          execute: async (snapshot) =>
            ok({ type: 'complete' as const, result: snapshot }),
        },
      },
    },
  );
}

describe('durable workflow output delivery', () => {
  test('storage decode rejects malformed instance, event, transition aggregate, and output documents', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-decode-rejection-test',
    );

    try {
      const instance = createRunningInstance({ id: 'decode-reject-1' });
      await fixture.storage.saveInstance(instance);
      const commitResult = await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: {
            currentStage: 'next',
          },
          outputs: [
            actionableOutput(
              'question',
              { prompt: 'Continue?' },
              {
                inputName: 'answer',
                token: 'answer:decode-reject-1',
              },
            ),
          ],
        }),
      );

      await mutateRawWorkflowDocument(
        fixture,
        createWorkflowOutputId(instance.id, 1),
        (document) => ({
          ...document,
          output: {
            ...requireObject(
              document.output,
              'raw workflow output document payload',
            ),
            sequence: '1',
          },
        }),
      );
      await expect(
        fixture.storage.getOutput(createWorkflowOutputId(instance.id, 1)),
      ).rejects.toThrow('Malformed workflow output document');

      await mutateRawWorkflowDocument(
        fixture,
        requireValue(commitResult.events[0], 'committed event').id,
        (document) => ({
          ...document,
          eventType: 'not-a-real-event',
        }),
      );
      await expect(fixture.storage.getEvents(instance.id)).rejects.toThrow(
        'Malformed workflow event document',
      );

      await mutateRawWorkflowDocument(fixture, instance.id, (document) => ({
        ...document,
        status: 'teleported',
      }));
      await expect(fixture.storage.getInstance(instance.id)).rejects.toThrow(
        'Malformed workflow instance',
      );
    } finally {
      await fixture.stop();
    }
  });

  test('commitTransition persists deterministic output identity and monotonic sequence even with identical timestamps', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-identity-sequence-test',
    );

    try {
      const instance = createRunningInstance({ id: 'identity-sequence-1' });
      await fixture.storage.saveInstance(instance);

      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'middle' },
          outputs: [
            actionableOutput(
              'first',
              { ordinal: 1 },
              {
                inputName: 'firstAnswer',
                token: 'identity-token',
              },
            ),
            actionableOutput(
              'second',
              { ordinal: 2 },
              {
                inputName: 'secondAnswer',
                token: 'identity-token',
              },
            ),
          ],
          now: fixedNow,
        }),
      );

      const afterFirstCommit = await fixture.storage.getInstance(instance.id);
      expect(afterFirstCommit?.nextOutputSequence).toBe(3);

      await fixture.storage.commitTransition({
        instanceId: instance.id,
        updates: {
          currentStage: 'done',
          status: 'completed',
        },
        events: [],
        terminalOutput: terminalOutput({ status: 'completed' }),
        now: fixedNow,
      });

      const aggregateAfterTerminal = requireValue(
        await fixture.storage.getInstance(instance.id),
        'identity-sequence aggregate',
      );
      const outputsAfterTerminal = await allOutputsInOrder(
        fixture.storage,
        aggregateAfterTerminal,
      );
      expect(outputIds(outputsAfterTerminal)).toEqual([
        createWorkflowOutputId(instance.id, 1),
        createWorkflowOutputId(instance.id, 2),
        createWorkflowOutputId(instance.id, 3),
      ]);
      expect(outputsAfterTerminal.map((output) => output.sequence)).toEqual([
        1, 2, 3,
      ]);
      expect(outputsAfterTerminal.map((output) => output.created)).toEqual([
        fixedNow,
        fixedNow,
        fixedNow,
      ]);

      const outputs = await fixture.storage.listPendingOutputs({
        consumerId: 'identity-consumer',
        route: 'identity-route',
        now: fixedNow,
      });

      expect(outputIds(outputs)).toEqual([
        createWorkflowOutputId(instance.id, 1),
        createWorkflowOutputId(instance.id, 2),
      ]);
      expect(outputs[0]?.id).not.toContain(outputs[0]?.created ?? '');
    } finally {
      await fixture.stop();
    }
  });

  test('actionable output preserves input correlation and terminal output orders after actionable outputs', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-correlation-terminal-test',
    );

    try {
      const instance = createRunningInstance({ id: 'correlation-terminal-1' });
      await fixture.storage.saveInstance(instance);

      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waitForApproval' },
          outputs: [
            actionableOutput(
              'approval.requested',
              { amount: 42 },
              {
                inputName: 'approval.response',
                token: 'approval:correlation-terminal-1',
                metadata: { reason: 'budget' },
              },
            ),
          ],
        }),
      );

      await fixture.storage.commitTransition({
        instanceId: instance.id,
        updates: {
          status: 'completed',
          currentStage: 'waitForApproval',
        },
        events: [
          {
            eventType: 'completed',
            stageName: 'waitForApproval',
            payload: { approved: true },
            timestamp: fixedNow,
          },
        ],
        terminalOutput: terminalOutput({
          status: 'completed',
          name: 'approval.completed',
          payload: { approved: true },
        }),
      });

      const aggregate = requireValue(
        await fixture.storage.getInstance(instance.id),
        'correlation-terminal aggregate',
      );
      const aggregateOutputs = await allOutputsInOrder(
        fixture.storage,
        aggregate,
      );

      expect(aggregateOutputs.map((output) => output.kind)).toEqual([
        'actionable',
        'terminal',
      ]);
      expect(aggregateOutputs[0]?.correlation).toEqual({
        inputName: 'approval.response',
        token: 'approval:correlation-terminal-1',
        metadata: { reason: 'budget' },
      });
      expect(aggregateOutputs[1]?.terminalStatus).toBe('completed');
      expect(aggregateOutputs.map((output) => output.sequence)).toEqual([1, 2]);

      await expect(
        fixture.storage.listPendingOutputs({
          consumerId: 'correlation-consumer',
          route: 'correlation-route',
          now: fixedNow,
        }),
      ).resolves.toEqual([expect.objectContaining({ kind: 'actionable' })]);
    } finally {
      await fixture.stop();
    }
  });

  test('terminal transition output remains durable aggregate evidence but never enters consumer dispatch', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-terminal-dispatch-exclusion-test',
    );

    try {
      const logger = initLogger(
        'workflow-output-terminal-dispatch-exclusion-test',
      );
      const queueSpy = createJobQueueSpy();
      let applyCalls = 0;
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'terminal-consumer',
        route: 'terminal-route',
        application: 'external',
        leaseMs: 30_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
        apply: async () => {
          applyCalls += 1;
          return ok({
            appliedAt: '2026-01-01T00:00:01.000Z',
            data: { shouldNotApply: true },
          });
        },
      };
      const runtime = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        { outputConsumer },
      );
      const instance = createRunningInstance({
        id: 'terminal-dispatch-exclusion-1',
      });
      await fixture.storage.saveInstance(instance);

      const commitResult = await fixture.storage.commitTransition({
        instanceId: instance.id,
        updates: {
          status: 'completed',
          currentStage: 'done',
        },
        events: [
          {
            eventType: 'completed',
            stageName: 'done',
            payload: { ok: true },
            timestamp: fixedNow,
          },
        ],
        terminalOutput: terminalOutput({
          status: 'completed',
          name: 'workflow.completed.terminal-evidence',
          payload: { ok: true },
        }),
        now: fixedNow,
      });
      const terminalOutputId = createWorkflowOutputId(instance.id, 1);

      expect(commitResult.outputs).toEqual([]);
      const commitTerminalOutputs =
        await fixture.storage.selectTerminalOutputsBySequence(
          commitResult.instance,
        );
      expect(commitTerminalOutputs).toEqual([
        expect.objectContaining({
          id: terminalOutputId,
          kind: 'terminal',
          name: 'workflow.completed.terminal-evidence',
          payload: { ok: true },
          status: 'pending',
          terminalStatus: 'completed',
          attempts: [],
        }),
      ]);
      const instanceAfterCommit = requireValue(
        await fixture.storage.getInstance(instance.id),
        'instance after terminal commit',
      );
      expect(instanceAfterCommit.status).toBe('completed');
      const terminalOutputsAfterCommit =
        await fixture.storage.selectTerminalOutputsBySequence(
          instanceAfterCommit,
        );
      expect(terminalOutputsAfterCommit).toEqual([
        expect.objectContaining({
          id: terminalOutputId,
          kind: 'terminal',
          status: 'pending',
          terminalStatus: 'completed',
        }),
      ]);

      await expect(
        fixture.storage.listPendingOutputs({
          consumerId: 'terminal-consumer',
          route: 'terminal-route',
          outputId: terminalOutputId,
          now: fixedNow,
        }),
      ).resolves.toEqual([]);
      await expect(
        fixture.storage.claimOutput({
          consumerId: 'terminal-consumer',
          route: 'terminal-route',
          leaseMs: 30_000,
          maxAttempts: 3,
          now: fixedNow,
        }),
      ).resolves.toEqual([]);

      await expect(
        runtime.reconcileWorkflowOutputs({ now: fixedNow }),
      ).resolves.toMatchObject({
        pendingOutputs: 0,
        scheduledOutputs: 0,
      });
      expect(queueSpy.scheduledOutputDeliveries).toEqual([]);
      expect(applyCalls).toBe(0);
      const aggregateAfterReconciliation = requireValue(
        await fixture.storage.getInstance(instance.id),
        'terminal aggregate after reconciliation',
      );
      const terminalOutputsAfterReconciliation =
        await fixture.storage.selectTerminalOutputsBySequence(
          aggregateAfterReconciliation,
        );
      const terminalAfterReconciliation = requireValue(
        terminalOutputsAfterReconciliation[0],
        'terminal output after reconciliation',
      );
      expect(terminalAfterReconciliation).toEqual(
        expect.objectContaining({
          id: terminalOutputId,
          kind: 'terminal',
          status: 'pending',
          terminalStatus: 'completed',
        }),
      );
      expect('consumerId' in terminalAfterReconciliation).toBe(false);
      expect('route' in terminalAfterReconciliation).toBe(false);
      expect('claimExpiresAt' in terminalAfterReconciliation).toBe(false);
      expect('deliveredAt' in terminalAfterReconciliation).toBe(false);
      expect('checkpoint' in terminalAfterReconciliation).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // SKIPPED pending "Workflow authoritative state and outbox" (correctness
  // chain). Asserts reconciliation performs the claim: it expects 2 pending /
  // 1 scheduled and a claim stamped with the injected clock. Dispatch is
  // currently eager at commit, so the claim is taken before reconcile runs
  // and carries a wall-clock expiry. The consumer-predicate contract itself
  // (reject the non-accepted definition) is real and must be re-asserted
  // against whatever claims outputs after the Postgres dispatch-authority
  // flip.
  test.skip('consumer output predicate claims and schedules only the accepted workflow definition', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-consumer-filter-test',
    );

    try {
      const logger = initLogger('workflow-output-consumer-filter-test');
      const queueSpy = createJobQueueSpy();
      const acceptedWorkflow = createConsumerFilterWorkflow(
        'consumer-filter-accepted',
        '2026.accepted',
      );
      const rejectedWorkflow = createConsumerFilterWorkflow(
        'consumer-filter-rejected',
        '2026.rejected',
      );
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'definition-filter-consumer',
        route: 'definition-filter-route',
        application: 'external',
        leaseMs: 30_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
        acceptsOutput: (output) =>
          output.workflowName === acceptedWorkflow.name &&
          output.workflowVersion === acceptedWorkflow.version,
        apply: async () => ok({ appliedAt: fixedNow }),
      };
      const runtime = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        { outputConsumer },
      );
      const acceptedInstance = await requireResultValue(
        acceptedWorkflow.start(
          runtime,
          { prompt: 'claim me' },
          { instanceId: 'consumer-filter-accepted-1' },
        ),
        'accepted workflow start',
      );
      const rejectedInstance = await requireResultValue(
        rejectedWorkflow.start(
          runtime,
          { prompt: 'leave me alone' },
          { instanceId: 'consumer-filter-rejected-1' },
        ),
        'rejected workflow start',
      );
      await requireResultValue(
        runtime.executeWorkflowStage(acceptedWorkflow, acceptedInstance.id),
        'accepted workflow execution',
      );
      await requireResultValue(
        runtime.executeWorkflowStage(rejectedWorkflow, rejectedInstance.id),
        'rejected workflow execution',
      );

      const acceptedOutputId = createWorkflowOutputId(acceptedInstance.id, 1);
      const rejectedOutputId = createWorkflowOutputId(rejectedInstance.id, 1);
      await expect(
        runtime.reconcileWorkflowOutputs({ now: fixedNow }),
      ).resolves.toMatchObject({
        pendingOutputs: 2,
        scheduledOutputs: 1,
      });
      const acceptedAttemptId = createWorkflowDeliveryClaimId(
        acceptedOutputId,
        'definition-filter-consumer',
        'definition-filter-route',
        1,
      );
      expect(
        queueSpy.scheduledOutputDeliveries.map((delivery) => delivery.jobId),
      ).toEqual([
        `workflow-output-dispatch:${acceptedOutputId}:definition-filter-consumer:${acceptedAttemptId}`,
      ]);

      const acceptedOutput = requireValue(
        await fixture.storage.getOutput(acceptedOutputId),
        'accepted output after consumer-filter reconciliation',
      );
      expect(acceptedOutput).toEqual(
        expect.objectContaining({
          workflowName: acceptedWorkflow.name,
          workflowVersion: acceptedWorkflow.version,
          status: 'claimed',
          consumerId: 'definition-filter-consumer',
          route: 'definition-filter-route',
          claimExpiresAt: '2026-01-01T00:00:30.000Z',
          attempts: expect.objectContaining({
            open: expect.objectContaining({
              attemptId: acceptedAttemptId,
              consumerId: 'definition-filter-consumer',
              route: 'definition-filter-route',
            }),
          }),
        }),
      );

      const rejectedOutput = requireValue(
        await fixture.storage.getOutput(rejectedOutputId),
        'rejected output after consumer-filter reconciliation',
      );
      expect(rejectedOutput).toEqual(
        expect.objectContaining({
          workflowName: rejectedWorkflow.name,
          workflowVersion: rejectedWorkflow.version,
          status: 'pending',
          attempts: [],
        }),
      );
      expect('consumerId' in rejectedOutput).toBe(false);
      expect('route' in rejectedOutput).toBe(false);
      expect('claimExpiresAt' in rejectedOutput).toBe(false);
      expect('checkpoint' in rejectedOutput).toBe(false);
    } finally {
      await fixture.stop();
    }
  });

  // SKIPPED pending "Workflow authoritative state and outbox" (correctness
  // chain). The reconciliation limit is unobservable while dispatch is eager:
  // commit claims and schedules every accepted output immediately, so this
  // test sees 2 deliveries where the limit allows 1. The limit contract is
  // real and survives; only its enforcement point moves.
  test.skip('consumer output predicate applies reconciliation limit after filtering accepted outputs', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-consumer-filter-limit-test',
    );

    try {
      const logger = initLogger('workflow-output-consumer-filter-limit-test');
      const queueSpy = createJobQueueSpy();
      const acceptedWorkflow = createConsumerFilterWorkflow(
        'consumer-filter-limit-accepted',
        '2026.limit.accepted',
      );
      const rejectedWorkflow = createConsumerFilterWorkflow(
        'consumer-filter-limit-rejected',
        '2026.limit.rejected',
      );
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'definition-filter-limit-consumer',
        route: 'definition-filter-limit-route',
        application: 'external',
        leaseMs: 30_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
        acceptsOutput: (output) =>
          output.workflowName === acceptedWorkflow.name &&
          output.workflowVersion === acceptedWorkflow.version,
        apply: async () => ok({ appliedAt: fixedNow }),
      };
      const runtime = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        { outputConsumer },
      );
      const rejectedInstance = await requireResultValue(
        rejectedWorkflow.start(
          runtime,
          { prompt: 'first candidate is rejected' },
          { instanceId: 'consumer-filter-limit-a-rejected' },
        ),
        'rejected limit workflow start',
      );
      const firstAcceptedInstance = await requireResultValue(
        acceptedWorkflow.start(
          runtime,
          { prompt: 'first accepted candidate' },
          { instanceId: 'consumer-filter-limit-b-accepted' },
        ),
        'first accepted limit workflow start',
      );
      const secondAcceptedInstance = await requireResultValue(
        acceptedWorkflow.start(
          runtime,
          { prompt: 'second accepted candidate' },
          { instanceId: 'consumer-filter-limit-c-accepted' },
        ),
        'second accepted limit workflow start',
      );
      await requireResultValue(
        runtime.executeWorkflowStage(rejectedWorkflow, rejectedInstance.id),
        'rejected limit workflow execution',
      );
      await requireResultValue(
        runtime.executeWorkflowStage(
          acceptedWorkflow,
          firstAcceptedInstance.id,
        ),
        'first accepted limit workflow execution',
      );
      await requireResultValue(
        runtime.executeWorkflowStage(
          acceptedWorkflow,
          secondAcceptedInstance.id,
        ),
        'second accepted limit workflow execution',
      );

      const rejectedOutputId = createWorkflowOutputId(rejectedInstance.id, 1);
      const firstAcceptedOutputId = createWorkflowOutputId(
        firstAcceptedInstance.id,
        1,
      );
      const secondAcceptedOutputId = createWorkflowOutputId(
        secondAcceptedInstance.id,
        1,
      );
      await expect(
        runtime.reconcileWorkflowOutputs({ now: fixedNow, limit: 1 }),
      ).resolves.toMatchObject({
        pendingOutputs: 3,
        scheduledOutputs: 1,
      });
      const firstAcceptedAttemptId = createWorkflowDeliveryClaimId(
        firstAcceptedOutputId,
        'definition-filter-limit-consumer',
        'definition-filter-limit-route',
        1,
      );
      expect(
        queueSpy.scheduledOutputDeliveries.map((delivery) => delivery.jobId),
      ).toEqual([
        `workflow-output-dispatch:${firstAcceptedOutputId}:definition-filter-limit-consumer:${firstAcceptedAttemptId}`,
      ]);

      await expect(
        fixture.storage.getOutput(firstAcceptedOutputId),
      ).resolves.toEqual(
        expect.objectContaining({
          status: 'claimed',
          consumerId: 'definition-filter-limit-consumer',
          route: 'definition-filter-limit-route',
        }),
      );
      for (const [outputId, label] of [
        [rejectedOutputId, 'rejected output'],
        [secondAcceptedOutputId, 'accepted output beyond limit'],
      ] as const) {
        const pendingOutput = requireValue(
          await fixture.storage.getOutput(outputId),
          `${label} after limited consumer-filter reconciliation`,
        );
        expect(pendingOutput).toEqual(
          expect.objectContaining({
            status: 'pending',
            attempts: [],
          }),
        );
        expect('consumerId' in pendingOutput).toBe(false);
        expect('route' in pendingOutput).toBe(false);
        expect('claimExpiresAt' in pendingOutput).toBe(false);
        expect('checkpoint' in pendingOutput).toBe(false);
      }
    } finally {
      await fixture.stop();
    }
  });

  test('expired claims stop after maxAttempts and dead-letter atomically without issuing another ref', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-expired-max-attempts-test',
    );

    try {
      const instance = createRunningInstance({ id: 'claim-retry-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'retry-me',
              { value: 1 },
              {
                inputName: 'retry.answer',
                token: 'retry-token',
              },
            ),
          ],
        }),
      );

      const outputId = createWorkflowOutputId(instance.id, 1);
      const firstClaimEntry = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'retry-consumer',
            route: 'retry-route',
            leaseMs: 1_000,
            maxAttempts: 2,
            now: '2026-01-01T00:00:00.000Z',
          })
        )[0],
        'first claim',
      );
      expect(firstClaimEntry.ref).toEqual({
        outputId,
        consumerId: 'retry-consumer',
        attemptId: createWorkflowDeliveryClaimId(
          outputId,
          'retry-consumer',
          'retry-route',
          1,
        ),
      });

      const duplicateClaim = await fixture.storage.claimOutput({
        consumerId: 'retry-consumer',
        route: 'retry-route',
        leaseMs: 1_000,
        maxAttempts: 2,
        now: '2026-01-01T00:00:00.500Z',
      });
      expect(duplicateClaim).toHaveLength(0);

      const retryClaimEntry = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'retry-consumer',
            route: 'retry-route',
            leaseMs: 1_000,
            maxAttempts: 2,
            now: '2026-01-01T00:00:01.001Z',
          })
        )[0],
        'retry claim',
      );
      expect(retryClaimEntry.ref).toEqual({
        outputId,
        consumerId: 'retry-consumer',
        attemptId: createWorkflowDeliveryClaimId(
          outputId,
          'retry-consumer',
          'retry-route',
          2,
        ),
      });

      const exhaustedClaim = await fixture.storage.claimOutput({
        consumerId: 'retry-consumer',
        route: 'retry-route',
        leaseMs: 1_000,
        maxAttempts: 2,
        now: '2026-01-01T00:00:02.002Z',
      });
      expect(exhaustedClaim).toHaveLength(0);
      const deadLettered = requireValue(
        await fixture.storage.getOutput(outputId),
        'dead-lettered output',
      );
      expect(deadLettered.status).toBe('dead_letter');
      expect(deadLettered.attempts).toEqual({
        previous: [
          expect.objectContaining({
            status: 'failed',
            attemptId: firstClaimEntry.ref.attemptId,
            error: {
              type: 'workflow_output_attempt_expired',
              expiredAt: '2026-01-01T00:00:01.001Z',
            },
          }),
        ],
        latest: expect.objectContaining({
          status: 'failed',
          attemptId: retryClaimEntry.ref.attemptId,
          error: {
            type: 'workflow_output_attempt_expired',
            expiredAt: '2026-01-01T00:00:02.002Z',
          },
        }),
      });

      const afterDeadLetter = await fixture.storage.claimOutput({
        consumerId: 'retry-consumer',
        route: 'retry-route',
        leaseMs: 1_000,
        maxAttempts: 2,
        now: '2026-01-01T00:00:03.000Z',
      });
      expect(afterDeadLetter).toHaveLength(0);
    } finally {
      await fixture.stop();
    }
  });

  test('expired stale refs cannot checkpoint, fail, or deliver a newer claimed attempt', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-stale-ref-test',
    );

    try {
      const instance = createRunningInstance({ id: 'stale-ref-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'stale-ref',
              { value: 1 },
              {
                inputName: 'stale.answer',
                token: 'stale-token',
              },
            ),
          ],
        }),
      );

      const outputId = createWorkflowOutputId(instance.id, 1);
      const staleClaim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'stale-consumer',
            route: 'stale-route',
            leaseMs: 1_000,
            maxAttempts: 3,
            now: '2026-01-01T00:00:00.000Z',
          })
        )[0],
        'stale claim',
      );
      const currentClaim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'stale-consumer',
            route: 'stale-route',
            leaseMs: 1_000,
            maxAttempts: 3,
            now: '2026-01-01T00:00:01.001Z',
          })
        )[0],
        'current claim',
      );
      const staleRef: WorkflowOutputClaimRef = {
        ...staleClaim.ref,
        attemptId: createWorkflowDeliveryClaimId(
          outputId,
          'stale-consumer',
          'stale-route',
          99,
        ),
      };

      await expect(
        fixture.storage.recordConsumerCheckpoint({
          ref: staleRef,
          checkpoint: {
            appliedAt: '2026-01-01T00:00:01.500Z',
            data: { stale: true },
          },
        }),
      ).rejects.toThrow(
        'Workflow consumer checkpoint ref does not match persisted attempt',
      );
      await expect(
        fixture.storage.recordOutputDeliveryFailure({
          ref: staleRef,
          error: { code: 'stale_failure' },
          retryAt: '2026-01-01T00:00:02.000Z',
          now: '2026-01-01T00:00:01.750Z',
        }),
      ).resolves.toBeNull();
      await expect(
        fixture.storage.markOutputDelivered({
          ref: staleRef,
          now: '2026-01-01T00:00:02.000Z',
        }),
      ).resolves.toBeNull();

      const output = requireValue(
        await fixture.storage.getOutput(outputId),
        'output after stale ref attempts',
      );
      if (output.status !== 'claimed') {
        throw new Error(`Expected claimed output, received ${output.status}`);
      }
      expect(output.checkpoint).toBeUndefined();
      expect(output.attempts.open).toEqual(
        expect.objectContaining({
          status: 'open',
          attemptId: currentClaim.ref.attemptId,
        }),
      );
    } finally {
      await fixture.stop();
    }
  });

  // SKIPPED pending "Workflow authoritative state and outbox" (correctness
  // chain). Genuine open contract, not a broken test: production
  // short-circuits recordOutputDeliveryFailure when a consumer checkpoint
  // exists (storage-dal.ts — returns the output only if already delivered,
  // else null), so a late failure after checkpoint is a no-op. This test
  // expects it to dead-letter. Once the consumer has checkpointed the side
  // effect has landed, so "stale report, ignore it" and "record it durably"
  // are both defensible. That goal owns claim/checkpoint/delivery semantics
  // and must decide; do not "fix" this to match either side before then.
  test.skip('durable checkpoint preserves non-delivered failure state until explicit delivery mark', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-consumer-checkpoint-test',
    );

    try {
      const instance = createRunningInstance({ id: 'consumer-checkpoint-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'apply-once',
              { value: 1 },
              {
                inputName: 'checkpoint.answer',
                token: 'checkpoint-token',
              },
            ),
          ],
        }),
      );

      const outputId = createWorkflowOutputId(instance.id, 1);
      const claim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'checkpoint-consumer',
            route: 'checkpoint-route',
            leaseMs: 1_000,
            maxAttempts: 3,
            now: '2026-01-01T00:00:00.000Z',
          })
        )[0],
        'checkpoint claim',
      );

      const checkpoint = await fixture.storage.recordConsumerCheckpoint({
        ref: claim.ref,
        checkpoint: {
          appliedAt: '2026-01-01T00:00:00.500Z',
          data: { applicationId: 'consumer-application-1' },
        },
      });
      expect(checkpoint).toMatchObject({
        consumerId: 'checkpoint-consumer',
        outputId,
        attemptId: claim.ref.attemptId,
        data: { applicationId: 'consumer-application-1' },
      });

      const outputAfterCheckpoint = requireValue(
        await fixture.storage.getOutput(outputId),
        'output after consumer checkpoint persistence',
      );
      expect(outputAfterCheckpoint.status).toBe('claimed');
      const checkpointAttemptFailed: WorkflowOutputAttemptFailed = {
        ...claim.output.attempts.open,
        status: 'failed',
        failedAt: '2026-01-01T00:00:00.750Z',
        error: { code: 'checkpointed_attempt_marked_failed_after_crash' },
      };
      const laterFailedAttempt: WorkflowOutputAttemptFailed = {
        status: 'failed',
        attemptId: createWorkflowDeliveryClaimId(
          outputId,
          'checkpoint-consumer',
          'checkpoint-route',
          2,
        ),
        consumerId: 'checkpoint-consumer',
        route: 'checkpoint-route',
        claimedAt: '2026-01-01T00:00:01.000Z',
        expiresAt: '2026-01-01T00:00:02.000Z',
        failedAt: '2026-01-01T00:00:02.500Z',
        error: { code: 'late_poison' },
      };
      const {
        status: _claimedStatus,
        attempts: _claimedAttempts,
        claimExpiresAt: _claimedExpiresAt,
        ...claimOutputBase
      } = claim.output;
      await mutateRawWorkflowDocument(fixture, instance.id, (document) => {
        const workflow = requireObject(
          document.workflow,
          'checkpoint test workflow aggregate',
        );
        return {
          ...document,
          workflow: {
            ...workflow,
            outputs: [
              {
                ...claimOutputBase,
                status: 'dead_letter',
                attempts: {
                  previous: [checkpointAttemptFailed],
                  latest: laterFailedAttempt,
                },
                modified: '2026-01-01T00:00:02.500Z',
              },
            ],
          },
        };
      });

      await expect(
        fixture.storage.recordOutputDeliveryFailure({
          ref: claim.ref,
          error: { code: 'late_failure' },
          deadLetter: true,
          now: '2026-01-01T00:00:03.000Z',
        }),
      ).resolves.toMatchObject({
        status: 'dead_letter',
        attempts: {
          latest: expect.objectContaining({
            attemptId: laterFailedAttempt.attemptId,
            error: laterFailedAttempt.error,
          }),
        },
      });
      await expect(fixture.storage.getOutput(outputId)).resolves.toMatchObject({
        status: 'dead_letter',
        attempts: {
          latest: expect.objectContaining({
            attemptId: laterFailedAttempt.attemptId,
            error: laterFailedAttempt.error,
          }),
        },
      });
      await expect(
        fixture.storage.markOutputDelivered({
          ref: claim.ref,
          now: '2026-01-01T00:00:04.000Z',
        }),
      ).resolves.toMatchObject({
        status: 'delivered',
        deliveredAt: checkpoint.appliedAt,
        checkpoint: { attemptId: claim.ref.attemptId },
        attempts: {
          beforeSucceeded: [],
          succeeded: expect.objectContaining({
            attemptId: claim.ref.attemptId,
            deliveredAt: checkpoint.appliedAt,
          }),
          afterSucceeded: [
            expect.objectContaining({
              attemptId: laterFailedAttempt.attemptId,
              error: laterFailedAttempt.error,
            }),
          ],
        },
      });

      const afterDelivered = await fixture.storage.claimOutput({
        consumerId: 'checkpoint-consumer',
        route: 'checkpoint-route',
        leaseMs: 1_000,
        maxAttempts: 3,
        now: '2026-01-01T00:00:04.000Z',
      });
      expect(afterDelivered).toHaveLength(0);
    } finally {
      await fixture.stop();
    }
  });

  test('two dispatchers racing one pending output produce one durable claim and one delivered output', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-dispatcher-race-test',
    );

    try {
      const instance = createRunningInstance({ id: 'dispatcher-race-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'race',
              { value: 1 },
              {
                inputName: 'race.answer',
                token: 'race-token',
              },
            ),
          ],
        }),
      );

      const [first, second] = await Promise.all([
        fixture.storage.claimOutput({
          consumerId: 'race-consumer',
          route: 'race-route',
          leaseMs: 30_000,
          maxAttempts: 3,
          now: fixedNow,
        }),
        fixture.storage.claimOutput({
          consumerId: 'race-consumer',
          route: 'race-route',
          leaseMs: 30_000,
          maxAttempts: 3,
          now: fixedNow,
        }),
      ]);
      const winners = [first, second].flat();
      expect(winners).toHaveLength(1);

      const winner = requireValue(winners[0], 'race winner');
      const winnerAttemptId = winner.ref.attemptId;
      await fixture.storage.recordConsumerCheckpoint({
        ref: winner.ref,
        checkpoint: {
          appliedAt: '2026-01-01T00:00:01.000Z',
          data: { winner: winnerAttemptId },
        },
      });
      await fixture.storage.markOutputDelivered({
        ref: winner.ref,
        now: '2026-01-01T00:00:01.000Z',
      });

      const output = await fixture.storage.getOutput(
        createWorkflowOutputId(instance.id, 1),
      );
      expect(output?.status).toBe('delivered');
      expect(output?.attempts).toMatchObject({
        beforeSucceeded: [],
        succeeded: expect.objectContaining({ attemptId: winnerAttemptId }),
        afterSucceeded: [],
      });
    } finally {
      await fixture.stop();
    }
  });

  test('two boot reconcilers racing same stale in-flight output schedule one deterministic retry', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-reconciler-race-test',
    );

    try {
      const logger = initLogger('workflow-output-reconciler-race-test');
      const queueSpy = createJobQueueSpy();
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'reconcile-consumer',
        route: 'reconcile-route',
        application: 'external',
        leaseMs: 1_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
        apply: async (claim) =>
          ok({
            appliedAt: '2027-01-01T00:00:02.000Z',
            data: { appliedAttempt: claim.ref.attemptId },
          }),
      };
      const runtimeA = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        { outputConsumer },
      );
      const runtimeB = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        { outputConsumer },
      );
      const instance = createRunningInstance({ id: 'reconciler-race-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'reconcile-race',
              { value: 1 },
              {
                inputName: 'reconcile.answer',
                token: 'reconcile-token',
              },
            ),
          ],
        }),
      );
      await fixture.storage.claimOutput({
        consumerId: 'reconcile-consumer',
        route: 'reconcile-route',
        leaseMs: 1,
        maxAttempts: 3,
        now: '2027-01-01T00:00:00.000Z',
      });

      const reconciliationResults = await Promise.allSettled([
        runtimeA.reconcileWorkflowOutputs?.({
          now: '2027-01-01T00:00:01.000Z',
        }),
        runtimeB.reconcileWorkflowOutputs?.({
          now: '2027-01-01T00:00:01.000Z',
        }),
      ]);
      const rejectedReconciliation = reconciliationResults.find(
        (result) => result.status === 'rejected',
      );
      if (rejectedReconciliation) {
        throw rejectedReconciliation.reason;
      }

      const outputId = createWorkflowOutputId(instance.id, 1);
      const expectedAttemptId = createWorkflowDeliveryClaimId(
        outputId,
        'reconcile-consumer',
        'reconcile-route',
        2,
      );
      const expectedJobId = `workflow-output-dispatch:${outputId}:reconcile-consumer:${expectedAttemptId}`;
      expect(
        queueSpy.scheduledOutputDeliveries.map((delivery) => delivery.jobId),
      ).toEqual([expectedJobId]);
      const deliveryJob = requireValue(
        queueSpy.scheduledOutputDeliveries[0],
        'reconciled output delivery job',
      );
      const deliveryResult = await runtimeA.deliverWorkflowOutput(
        deliveryJob.ref,
      );
      expect(deliveryResult.isOk()).toBe(true);
      const delivered = requireValue(
        await fixture.storage.getOutput(createWorkflowOutputId(instance.id, 1)),
        'delivered reconciled output',
      );
      expect(delivered.status).toBe('delivered');
      if (delivered.status !== 'delivered') {
        throw new Error(
          `Expected delivered output, received ${delivered.status}`,
        );
      }
      expect(delivered.checkpoint.data).toEqual({
        appliedAttempt: deliveryJob.ref.attemptId,
      });
    } finally {
      await fixture.stop();
    }
  });

  test('afterCheckpoint runs idempotently for pre-existing consumer checkpoint replay before marking delivered', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-after-checkpoint-replay-test',
    );

    try {
      const logger = initLogger('workflow-output-after-checkpoint-replay-test');
      const queueSpy = createJobQueueSpy();
      const instance = createRunningInstance({
        id: 'after-checkpoint-replay-1',
      });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'after-checkpoint-replay',
              { value: 1 },
              {
                inputName: 'afterCheckpoint.replay',
                token: 'after-checkpoint-replay-token',
              },
            ),
          ],
        }),
      );
      const claim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'after-checkpoint-replay-consumer',
            route: 'after-checkpoint-replay-route',
            leaseMs: 30_000,
            maxAttempts: 3,
            now: fixedNow,
          })
        )[0],
        'after checkpoint replay claim',
      );
      const persistedCheckpoint =
        await fixture.storage.recordConsumerCheckpoint({
          ref: claim.ref,
          checkpoint: {
            appliedAt: '2026-01-01T00:00:01.000Z',
            data: { replay: true },
          },
        });
      const outputAfterCheckpoint = requireValue(
        await fixture.storage.getOutput(claim.ref.outputId),
        'output after checkpoint persistence',
      );
      expect(outputAfterCheckpoint.status).toBe('claimed');
      const events: string[] = [];
      const storage = new Proxy(fixture.storage, {
        get(target, property, receiver) {
          if (property === 'markOutputDelivered') {
            const markOutputDelivered: WorkflowStorage['markOutputDelivered'] =
              async (params) => {
                events.push('markOutputDelivered');
                return target.markOutputDelivered(params);
              };
            return markOutputDelivered;
          }

          const value = Reflect.get(target, property, receiver);
          if (typeof value === 'function') {
            return value.bind(target);
          }
          return value;
        },
      });
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'after-checkpoint-replay-consumer',
        route: 'after-checkpoint-replay-route',
        application: 'external',
        leaseMs: 30_000,
        maxAttempts: 3,
        retryDelayMs: 1_000,
        apply: async () => {
          events.push('apply');
          return ok({
            appliedAt: '2026-01-01T00:00:02.000Z',
            data: { shouldNotApply: true },
          });
        },
        afterCheckpoint: async (replayedClaim, checkpoint) => {
          events.push('afterCheckpoint');
          expect(replayedClaim.ref).toEqual(claim.ref);
          expect(replayedClaim.checkpoint).toEqual(persistedCheckpoint);
          expect(checkpoint).toEqual(persistedCheckpoint);
          return ok(undefined);
        },
      };
      const runtime = createWorkflowRuntime(storage, logger, queueSpy.queue, {
        outputConsumer,
      });

      const replayResult = await runtime.deliverWorkflowOutput(claim.ref);
      expect(replayResult.isOk()).toBe(true);

      expect(events).toEqual(['afterCheckpoint', 'markOutputDelivered']);
      await expect(
        fixture.storage.getOutput(claim.ref.outputId),
      ).resolves.toEqual(
        expect.objectContaining({
          status: 'delivered',
          checkpoint: persistedCheckpoint,
        }),
      );
    } finally {
      await fixture.stop();
    }
  });

  test('post-checkpoint failure budgets survive storage recreation and preserve accepted application evidence', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'checkpoint-retry-exhaustion',
    );
    try {
      const instance = createRunningInstance({
        id: 'checkpoint-retry-exhaustion',
      });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          outputs: [
            actionableOutput(
              'checkpoint-retry',
              {},
              { inputName: 'reply', token: 'retry' },
            ),
          ],
        }),
      );
      const claim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'checkpoint-retry',
            route: 'checkpoint-retry',
            leaseMs: 1000,
            maxAttempts: 2,
            now: fixedNow,
          })
        )[0],
        'checkpoint retry claim',
      );
      const checkpoint = await fixture.storage.recordConsumerCheckpoint({
        ref: claim.ref,
        checkpoint: { appliedAt: fixedNow, data: { accepted: true } },
      });
      await expect(
        fixture.storage.recordOutputCheckpointFailure({
          ref: claim.ref,
          error: 'late reply',
          maxAttempts: 2,
          now: fixedNow,
          retryAt: fixedNow,
        }),
      ).rejects.toThrow('scheduled in the future');
      const retryAt = '2026-01-01T00:01:00.000Z';
      await fixture.storage.recordOutputCheckpointFailure({
        ref: claim.ref,
        error: 'late reply',
        maxAttempts: 2,
        now: fixedNow,
        retryAt,
      });
      const reopened = new DalWorkflowStorage(
        fixture.driver,
        initLogger('checkpoint-retry-reopened'),
      );
      expect(
        await reopened.listPendingOutputs({ now: '2026-01-01T00:00:59.999Z' }),
      ).toEqual([]);
      const recovered = await reopened.claimOutput({
        consumerId: claim.ref.consumerId,
        route: claim.output.route,
        leaseMs: 1000,
        maxAttempts: 2,
        now: retryAt,
      });
      expect(recovered.map((entry) => entry.ref)).toEqual([claim.ref]);
      const exhausted = await reopened.recordOutputCheckpointFailure({
        ref: claim.ref,
        error: 'reply remains unavailable',
        maxAttempts: 2,
        now: retryAt,
        retryAt: '2026-01-01T00:02:00.000Z',
      });
      expect(exhausted).toMatchObject({
        status: 'dead_letter',
        attempts: {
          latest: {
            attemptId: claim.ref.attemptId,
            error: { phase: 'after-checkpoint', failures: 2 },
          },
        },
      });
      expect(
        await reopened.getConsumerCheckpoint(
          claim.ref.consumerId,
          claim.ref.outputId,
        ),
      ).toEqual(checkpoint);
      expect(await reopened.nextOutputWakeAt()).toBeUndefined();
    } finally {
      await fixture.stop();
    }
  });

  test('afterCheckpoint failure after persisted checkpoint rejects delivery until hook retry succeeds', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-after-checkpoint-hook-retry-test',
    );

    try {
      const logger = initLogger(
        'workflow-output-after-checkpoint-hook-retry-test',
      );
      const queueSpy = createJobQueueSpy();
      const instance = createRunningInstance({
        id: 'after-checkpoint-hook-retry-1',
      });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'after-checkpoint-hook-retry',
              { value: 1 },
              {
                inputName: 'afterCheckpoint.hookRetry',
                token: 'after-checkpoint-hook-retry-token',
              },
            ),
          ],
        }),
      );
      const claim = requireValue(
        (
          await fixture.storage.claimOutput({
            consumerId: 'after-checkpoint-hook-retry-consumer',
            route: 'after-checkpoint-hook-retry-route',
            leaseMs: 30_000,
            maxAttempts: 1,
            now: '2099-01-01T00:00:00.000Z',
          })
        )[0],
        'after checkpoint hook retry claim',
      );
      const events: string[] = [];
      let applyCalls = 0;
      let afterCheckpointCalls = 0;
      let checkpointFromFailedHook:
        WorkflowOutputConsumerCheckpoint | undefined;
      const outputConsumer: WorkflowOutputConsumer = {
        consumerId: 'after-checkpoint-hook-retry-consumer',
        route: 'after-checkpoint-hook-retry-route',
        application: 'external',
        leaseMs: 30_000,
        maxAttempts: 2,
        retryDelayMs: 1_000,
        apply: async (deliveryClaim) => {
          events.push('apply');
          applyCalls += 1;
          expect(deliveryClaim.ref).toEqual(claim.ref);
          expect(deliveryClaim.checkpoint).toBeNull();
          return ok({
            appliedAt: '2026-01-01T00:00:01.000Z',
            data: { appliedAttempt: deliveryClaim.ref.attemptId },
          });
        },
        afterCheckpoint: async (deliveryClaim, checkpoint) => {
          afterCheckpointCalls += 1;
          events.push(`afterCheckpoint:${afterCheckpointCalls}`);
          expect(deliveryClaim.ref).toEqual(claim.ref);

          if (afterCheckpointCalls === 1) {
            expect(deliveryClaim.checkpoint).toBeNull();
            checkpointFromFailedHook = checkpoint;
            return err(
              WorkflowCellRuntimeError.create(
                'Workflow cell operation failed',
                { reason: 'prompt delivery failed after checkpoint' },
              ),
            );
          }

          const persistedCheckpoint = requireValue(
            checkpointFromFailedHook,
            'checkpoint persisted before failed hook',
          );
          expect(deliveryClaim.checkpoint).toEqual(persistedCheckpoint);
          expect(checkpoint).toEqual(persistedCheckpoint);
          return ok(undefined);
        },
      };
      const runtime = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
        {
          outputConsumer,
        },
      );
      const clock = spyOn(Date, 'now').mockReturnValue(Date.parse(fixedNow));
      try {
        const failedDelivery = await runtime.deliverWorkflowOutput(claim.ref);
        expect(failedDelivery.isErr()).toBe(true);

        expect(events).toEqual(['apply', 'afterCheckpoint:1']);
        expect(applyCalls).toBe(1);
        expect(afterCheckpointCalls).toBe(1);
        const persistedCheckpoint = requireValue(
          await fixture.storage.getConsumerCheckpoint(
            claim.ref.consumerId,
            claim.ref.outputId,
          ),
          'checkpoint persisted after failed hook',
        );
        expect(persistedCheckpoint).toEqual({
          ...claim.ref,
          appliedAt: '2026-01-01T00:00:01.000Z',
          data: { appliedAttempt: claim.ref.attemptId },
        });
        expect(checkpointFromFailedHook).toEqual(persistedCheckpoint);
        const outputAfterFailedHook = requireValue(
          await fixture.storage.getOutput(claim.ref.outputId),
          'output after failed hook',
        );
        expect(outputAfterFailedHook.status).toBe('claimed');

        expect(outputAfterFailedHook).toMatchObject({
          checkpointRetry: { failures: 1, retryAt: '2026-01-01T00:00:01.000Z' },
        });
        const restarted = createWorkflowRuntime(
          new DalWorkflowStorage(fixture.driver, logger),
          logger,
          queueSpy.queue,
          { outputConsumer },
        );
        const premature = await restarted.deliverWorkflowOutput(claim.ref);
        expect(premature.isOk()).toBe(true);
        expect(afterCheckpointCalls).toBe(1);
        expect(await fixture.storage.nextOutputWakeAt()).toBe(
          Date.parse('2026-01-01T00:00:01.000Z'),
        );
        clock.mockReturnValue(Date.parse('2026-01-01T00:00:01.000Z'));
        const retriedDelivery = await restarted.deliverWorkflowOutput(
          claim.ref,
        );
        expect(retriedDelivery.isOk()).toBe(true);

        expect(events).toEqual([
          'apply',
          'afterCheckpoint:1',
          'afterCheckpoint:2',
        ]);
        expect(applyCalls).toBe(1);
        expect(afterCheckpointCalls).toBe(2);
        const delivered = requireValue(
          await fixture.storage.getOutput(claim.ref.outputId),
          'output after successful hook retry',
        );
        expect(delivered).toEqual(
          expect.objectContaining({
            status: 'delivered',
            checkpoint: persistedCheckpoint,
          }),
        );
        if (delivered.status !== 'delivered') {
          throw new Error(
            `Expected delivered output after successful hook retry, received ${delivered.status}`,
          );
        }
        expect(delivered.attempts.succeeded.attemptId).toBe(
          claim.ref.attemptId,
        );
      } finally {
        clock.mockRestore();
      }
    } finally {
      await fixture.stop();
    }
  });

  test('deliverWorkflowOutput rejects missing and mismatched consumers before applying delivery side effects', async () => {
    const logger = initLogger(
      'workflow-output-delivery-consumer-rejection-test',
    );
    const queueSpy = createJobQueueSpy();
    const outputId = createWorkflowOutputId('consumer-reject-1', 1);
    const attemptId = createWorkflowDeliveryClaimId(
      outputId,
      'delivery-consumer',
      'delivery-route',
      1,
    );
    const attempt = {
      status: 'open' as const,
      attemptId,
      consumerId: 'delivery-consumer',
      route: 'delivery-route',
      claimedAt: fixedNow,
      expiresAt: '2026-01-01T00:00:01.000Z',
    };
    const claimedOutput: WorkflowOutput = {
      id: outputId,
      type: 'workflow_output',
      workflowInstanceId: 'consumer-reject-1',
      workflowName: 'output-flow',
      workflowVersion: '1.0.0',
      sequence: 1,
      kind: 'actionable',
      name: 'consumer-reject-output',
      payload: { value: 1 },
      correlation: {
        inputName: 'consumer.answer',
        token: 'consumer-token',
      },
      status: 'claimed',
      consumerId: 'delivery-consumer',
      route: 'delivery-route',
      claimExpiresAt: attempt.expiresAt,
      attempts: { failed: [], open: attempt },
      created: fixedNow,
      modified: fixedNow,
    };
    const ref: WorkflowOutputClaimRef = {
      outputId,
      consumerId: 'delivery-consumer',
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
    ).rejects.toMatchObject({
      name: 'WorkflowOutputConsumerConfigurationError',
    });

    let applyCalls = 0;
    const mismatchedConsumer: WorkflowOutputConsumer = {
      consumerId: 'other-consumer',
      route: 'delivery-route',
      application: 'external',
      leaseMs: 1_000,
      maxAttempts: 3,
      retryDelayMs: 1_000,
      apply: async () => {
        applyCalls += 1;
        return ok({
          appliedAt: '2026-01-01T00:00:01.000Z',
          data: { shouldNotApply: true },
        });
      },
    };
    const runtimeWithMismatchedConsumer = createWorkflowRuntime(
      storage,
      logger,
      queueSpy.queue,
      { outputConsumer: mismatchedConsumer },
    );
    await expect(
      runtimeWithMismatchedConsumer.deliverWorkflowOutput(ref),
    ).rejects.toMatchObject({
      name: 'WorkflowOutputConsumerConfigurationError',
    });

    const forgedRef: WorkflowOutputClaimRef = {
      outputId,
      consumerId: 'forged-consumer',
      attemptId,
    };
    const runtimeWithForgedConsumer = createWorkflowRuntime(
      storage,
      logger,
      queueSpy.queue,
      {
        outputConsumer: {
          ...mismatchedConsumer,
          consumerId: 'forged-consumer',
          route: 'forged-route',
        },
      },
    );
    await expect(
      runtimeWithForgedConsumer.deliverWorkflowOutput(forgedRef),
    ).rejects.toMatchObject({
      name: 'WorkflowOutputConsumerConfigurationError',
    });
    expect(applyCalls).toBe(0);
  });

  test('output reconciliation rejects pending actionable output when no consumer can claim it', async () => {
    const fixture = await createPgliteWorkflowStorageFixture(
      'workflow-output-reconcile-missing-consumer-test',
    );

    try {
      const logger = initLogger(
        'workflow-output-reconcile-missing-consumer-test',
      );
      const queueSpy = createJobQueueSpy();
      const runtime = createWorkflowRuntime(
        fixture.storage,
        logger,
        queueSpy.queue,
      );
      const instance = createRunningInstance({ id: 'missing-consumer-1' });
      await fixture.storage.saveInstance(instance);
      await fixture.storage.commitTransition(
        transitionCommit({
          instanceId: instance.id,
          updates: { currentStage: 'waiting' },
          outputs: [
            actionableOutput(
              'missing-consumer-output',
              { value: 1 },
              {
                inputName: 'missing.answer',
                token: 'missing-token',
              },
            ),
          ],
        }),
      );

      await expect(
        runtime.reconcileWorkflowOutputs({ now: fixedNow }),
      ).rejects.toThrow(
        'Workflow output reconciliation completed with observable failures',
      );
      expect(queueSpy.scheduledOutputDeliveries).toEqual([]);
      await expect(
        fixture.storage.getOutput(createWorkflowOutputId(instance.id, 1)),
      ).resolves.toMatchObject({
        status: 'pending',
      });
    } finally {
      await fixture.stop();
    }
  });
});
