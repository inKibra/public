import { describe, expect, test } from 'bun:test';
import type { Driver, Transaction } from '@inkibra/dal-connection';
import initLogger, { type Logger } from '@inkibra/logger';
import { WorkflowCellRuntimeError } from '@inkibra/workflow-api';
import { err, ok } from 'neverthrow';
import {
  createTransactionalWorkflowOutputConsumer,
  DalWorkflowStorage,
} from './index';
import { createPgliteWorkflowStorageFixture } from './__tests__/fixtures/pglite-workflow-storage';
import { createWorkflowInstanceFixture } from './__tests__/fixtures/workflow-storage';
import { outputDeliveryAnswerPayloadSchema } from './__tests__/output-delivery.fixtures.schemas';
import { phaseOneOutputWorkflow } from './__tests__/output-delivery.fixtures';
import type {
  WorkflowOutputAfterCheckpointClaim,
  WorkflowStorage,
} from '@inkibra/workflow-api/type-workflow';

const workflow = phaseOneOutputWorkflow.contract;
const outputName = 'apply-once';
const consumerId = 'transactional-host-application-test';
const route = consumerId;
const now = '2026-01-01T00:00:00.000Z';

async function setup() {
  const fixture = await createPgliteWorkflowStorageFixture(
    'transactional-host-application-test',
  );
  const logger = initLogger('transactional-host-application-test');
  const { driver, storage } = fixture;
  const instanceId = 'transactional-host-application-instance';
  const domainId = 'transactional-host-application-domain';
  await storage.saveInstance(
    createWorkflowInstanceFixture({
      id: instanceId,
      workflowName: workflow.name,
      version: workflow.version,
      definitionKind: 'stage',
      currentStage: 'start',
      now,
    }),
  );
  await storage.saveInstance(
    createWorkflowInstanceFixture({
      id: domainId,
      workflowName: 'transactional-host-application-domain',
      now,
    }),
  );
  await storage.commitTransition({
    instanceId,
    updates: { currentStage: 'start' },
    events: [
      {
        eventType: 'stage_completed',
        stageName: 'start',
        payload: {},
        timestamp: now,
      },
    ],
    outputs: [
      {
        kind: 'actionable',
        name: outputName,
        payload: { value: 1 },
        correlation: {
          inputName: 'checkpoint.answer',
          token: 'transactional-host-token',
        },
      },
    ],
    now,
  });
  const claim = (
    await storage.claimOutput({
      consumerId,
      route,
      leaseMs: 60_000,
      maxAttempts: 5,
      limit: 1,
      now,
    })
  )[0];
  if (!claim)
    throw new Error('Expected the transactional host output to be claimable.');
  return { fixture, logger, driver, storage, domainId, claim };
}

async function domainWriteCount(
  storage: WorkflowStorage,
  domainId: string,
): Promise<number> {
  return (await storage.getEvents(domainId)).length;
}

function createConsumer(input: {
  driver: Driver;
  logger: Logger;
  domainId: string;
  mode: 'err' | 'throw' | 'success';
  deliveries: { attempts: number; failFirst: boolean };
}) {
  return createTransactionalWorkflowOutputConsumer({
    driver: input.driver,
    logger: input.logger,
    workflow,
    outputName,
    output: workflow.outputs[outputName],
    evidence: outputDeliveryAnswerPayloadSchema,
    consumerId,
    route,
    leaseMs: 60_000,
    maxAttempts: 5,
    retryDelayMs: 1,
    bind: (tx) => DalWorkflowStorage.joinTransaction(tx, input.logger),
    apply: async (_payload, joined, claim) => {
      await joined.commitTransition({
        instanceId: input.domainId,
        updates: { snapshot: { accepted: true } },
        events: [
          {
            eventType: 'stage_completed',
            stageName: 'start',
            payload: { outputId: claim.ref.outputId },
            timestamp: now,
          },
        ],
        now,
      });
      if (input.mode === 'throw') throw new Error('simulated interruption');
      if (input.mode === 'err')
        return err(
          WorkflowCellRuntimeError.create('Workflow cell operation failed', {
            reason: 'simulated rejection',
          }),
        );
      return ok({
        delivery: 'event' as const,
        result: {
          responseKind: 'accepted' as const,
          payload: { accepted: true },
        },
        evidence: { accepted: true },
      });
    },
    deliver: async () => {
      input.deliveries.attempts += 1;
      if (input.deliveries.failFirst && input.deliveries.attempts === 1)
        return err(
          WorkflowCellRuntimeError.create('Workflow cell operation failed', {
            reason: 'simulated delivery interruption',
          }),
        );
      return ok(undefined);
    },
  });
}

describe('createTransactionalWorkflowOutputConsumer atomic acceptance', () => {
  test('prepares outside the write transaction and reuses accepted evidence without repeating reads', async () => {
    const fixture = await setup();
    let preparations = 0;
    try {
      const consumer = createTransactionalWorkflowOutputConsumer({
        driver: fixture.driver,
        logger: fixture.logger,
        workflow,
        outputName,
        output: workflow.outputs[outputName],
        evidence: outputDeliveryAnswerPayloadSchema,
        consumerId,
        route,
        leaseMs: 60_000,
        maxAttempts: 5,
        retryDelayMs: 1,
        prepare: async () => {
          preparations += 1;
          // PGlite has one connection: this ambient read would deadlock inside the application transaction.
          const before = await domainWriteCount(
            fixture.storage,
            fixture.domainId,
          );
          return ok((tx: Transaction) => ({
            storage: DalWorkflowStorage.joinTransaction(tx, fixture.logger),
            before,
          }));
        },
        apply: async (_input, context) => {
          await context.storage.commitTransition({
            instanceId: fixture.domainId,
            updates: { snapshot: { observed: context.before } },
            events: [
              {
                eventType: 'stage_completed',
                stageName: 'start',
                payload: { observed: context.before },
                timestamp: now,
              },
            ],
            now,
          });
          return ok({
            delivery: 'event' as const,
            result: {
              responseKind: 'accepted' as const,
              payload: { accepted: context.before === 0 },
            },
            evidence: { accepted: context.before === 0 },
          });
        },
        deliver: async () => ok(undefined),
      });
      const first = (
        await consumer.applyAndCheckpoint(fixture.claim)
      )._unsafeUnwrap();
      const duplicate = (
        await consumer.applyAndCheckpoint(fixture.claim)
      )._unsafeUnwrap();
      expect(duplicate).toEqual(first);
      expect(preparations).toBe(1);
      expect(await domainWriteCount(fixture.storage, fixture.domainId)).toBe(1);
      expect(
        (await fixture.storage.getInstance(fixture.domainId))?.snapshot,
      ).toEqual({ observed: 0 });
    } finally {
      await fixture.fixture.stop();
    }
  });
  test('rolls back domain write and checkpoint for returned errors and thrown interruptions', async () => {
    for (const mode of ['err', 'throw'] as const) {
      const setupResult = await setup();
      try {
        const consumer = createConsumer({
          ...setupResult,
          mode,
          deliveries: { attempts: 0, failFirst: false },
        });
        if (mode === 'err')
          expect(
            (await consumer.applyAndCheckpoint(setupResult.claim)).isErr(),
          ).toBe(true);
        else
          await expect(
            consumer.applyAndCheckpoint(setupResult.claim),
          ).rejects.toThrow('simulated interruption');
        expect(
          await domainWriteCount(setupResult.storage, setupResult.domainId),
        ).toBe(0);
        expect(
          await setupResult.storage.getConsumerCheckpoint(
            consumerId,
            setupResult.claim.ref.outputId,
          ),
        ).toBeNull();
      } finally {
        await setupResult.fixture.stop();
      }
    }
  });
  test('commits once, recovers afterCheckpoint delivery, and skips duplicate apply', async () => {
    const setupResult = await setup();
    try {
      const deliveries = { attempts: 0, failFirst: true };
      const consumer = createConsumer({
        ...setupResult,
        mode: 'success',
        deliveries,
      });
      const applied = await consumer.applyAndCheckpoint(setupResult.claim);
      expect(applied.isOk()).toBe(true);
      if (applied.isErr()) throw applied.error;
      expect(
        await domainWriteCount(setupResult.storage, setupResult.domainId),
      ).toBe(1);
      expect(
        await setupResult.storage.getConsumerCheckpoint(
          consumerId,
          setupResult.claim.ref.outputId,
        ),
      ).toEqual(applied.value);
      const afterCheckpointClaim: WorkflowOutputAfterCheckpointClaim = {
        ...setupResult.claim,
        checkpoint: applied.value,
      };
      const firstDelivery = await consumer.afterCheckpoint?.(
        afterCheckpointClaim,
        applied.value,
      );
      expect(firstDelivery?.isErr()).toBe(true);
      const recoveredDelivery = await consumer.afterCheckpoint?.(
        afterCheckpointClaim,
        applied.value,
      );
      expect(recoveredDelivery?.isOk()).toBe(true);
      expect(deliveries.attempts).toBe(2);
      expect(
        (await consumer.applyAndCheckpoint(setupResult.claim)).isOk(),
      ).toBe(true);
      expect(
        await domainWriteCount(setupResult.storage, setupResult.domainId),
      ).toBe(1);
    } finally {
      await setupResult.fixture.stop();
    }
  });
});
