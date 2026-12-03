import { describe, expect, test } from 'bun:test';
import { ok } from 'neverthrow';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createTestDriver } from '@inkibra/dal-connection/create-driver';
import initLogger from '@inkibra/logger';
import { createWorkflowRuntime } from '../runtime';
import { DalWorkflowStorage } from '../storage-dal';
import {
  createWorkflowDeliveryClaimId,
  createWorkflowOutputId,
} from '@inkibra/workflow-api/type-workflow';
import { validateCrashRecoveryEvidence } from '../workflow-output.crash-recovery.schemas';
import { createJobQueueSpy } from './fixtures/job-queue-spy';
import { createCrashWorkflow } from './workflow-output.crash-recovery-fixture';

const crashChildPath = fileURLToPath(
  new URL(
    './integration/workflow-output.crash-recovery-child.ts',
    import.meta.url,
  ),
);

type CrashMode =
  | 'start-before-schedule'
  | 'output-claim-before-schedule'
  | 'checkpoint-before-delivered';

async function openStorage(dataDir: string, label: string) {
  const driver = await createTestDriver({ dataDir });
  const logger = initLogger(label);
  const storage = new DalWorkflowStorage(driver, logger, {
    ensureCollectionOptions: { createIfNotExists: true },
  });
  await storage.initialize();
  return { driver, logger, storage };
}

async function runCrashChild(mode: CrashMode) {
  const root = await mkdtemp(join(tmpdir(), `workflow-crash-${mode}-`));
  const dataDir = join(root, 'pglite');
  const evidencePath = join(root, 'crash-evidence.json');
  const proc = Bun.spawn(['bun', crashChildPath], {
    stdout: 'pipe',
    stderr: 'pipe',
    env: {
      ...process.env,
      WORKFLOW_CRASH_RECOVERY_MODE: mode,
      WORKFLOW_CRASH_RECOVERY_DATA_DIR: dataDir,
      WORKFLOW_CRASH_RECOVERY_EVIDENCE_PATH: evidencePath,
    },
  });
  const [exitCode, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text(),
  ]);
  if (exitCode === 0) {
    throw new Error(`Crash child exited cleanly for ${mode}: ${stderr}`);
  }
  let evidenceText: string;
  try {
    evidenceText = await readFile(evidencePath, 'utf8');
  } catch (error) {
    throw new Error(
      `Crash child exited before writing evidence for ${mode}: ${stderr}`,
      { cause: error },
    );
  }
  const rawEvidence: unknown = JSON.parse(evidenceText);
  const evidenceValidation = validateCrashRecoveryEvidence(rawEvidence);
  if (!evidenceValidation.success) {
    throw new Error(`Crash child wrote malformed evidence for ${mode}`);
  }
  const evidence = evidenceValidation.data;
  expect(evidence.pid).not.toBe(process.pid);
  return { dataDir, evidence, root };
}

/**
 * Each of these spawns a child that provisions a full PGlite database before it
 * can crash. Collection creation alone runs ~5s on a warm machine and more
 * under load, so the 5s default deadline fires before the child has done
 * anything worth asserting on. This is a real cost, not flakiness.
 */
const CRASH_CHILD_TIMEOUT_MS = 60_000;

describe('killed-process recovery boundaries', () => {
  test(
    'repairs a running aggregate committed before its first execution job was scheduled',
    async () => {
      const crash = await runCrashChild('start-before-schedule');
      try {
        expect(crash.evidence.boundary).toBe(
          'initial-running-aggregate-before-execution-schedule',
        );
        const { driver, logger, storage } = await openStorage(
          crash.dataDir,
          'workflow-crash-start-parent',
        );
        try {
          const instance = await storage.getInstance('crash-start-instance');
          expect(instance?.status).toBe('running');
          if (!instance) {
            throw new Error('Expected running instance after crash');
          }
          expect(
            (await storage.getEvents(instance.id)).map(
              (event) => event.eventType,
            ),
          ).toEqual(['started']);

          const queueSpy = createJobQueueSpy();
          const runtime = createWorkflowRuntime(
            storage,
            logger,
            queueSpy.queue,
          );
          await expect(
            runtime.ensureWorkflowExecution?.({
              instanceId: 'crash-start-instance',
              workflowName: 'crash-start',
              workflowVersion: '1.0.0',
            }),
          ).resolves.toMatchObject({
            status: 'scheduled',
            jobId: 'exec-crash-start-instance',
          });
          expect(queueSpy.scheduled).toEqual([
            {
              instanceId: 'crash-start-instance',
              workflowName: 'crash-start',
              workflowVersion: '1.0.0',
              delayMs: 0,
              jobId: 'exec-crash-start-instance',
            },
          ]);
        } finally {
          await driver.disconnect();
        }
      } finally {
        await rm(crash.root, { recursive: true, force: true });
      }
    },
    CRASH_CHILD_TIMEOUT_MS,
  );

  test(
    'reconciles a durable output claim whose delivery job was never scheduled',
    async () => {
      const crash = await runCrashChild('output-claim-before-schedule');
      try {
        expect(crash.evidence.boundary).toBe(
          'output-claimed-before-delivery-schedule',
        );
        const { driver, logger, storage } = await openStorage(
          crash.dataDir,
          'workflow-crash-output-schedule-parent',
        );
        try {
          const outputId = createWorkflowOutputId(
            'crash-output-schedule-instance',
            1,
          );
          await expect(storage.getOutput(outputId)).resolves.toMatchObject({
            status: 'claimed',
            attempts: {
              failed: [],
              open: expect.objectContaining({
                status: 'open',
                attemptId: createWorkflowDeliveryClaimId(
                  outputId,
                  'crash-consumer',
                  'crash-route',
                  1,
                ),
              }),
            },
          });

          const queueSpy = createJobQueueSpy();
          const runtime = createWorkflowRuntime(
            storage,
            logger,
            queueSpy.queue,
            {
              outputConsumer: {
                application: 'external',
                consumerId: 'crash-consumer',
                route: 'crash-route',
                leaseMs: 1_000,
                maxAttempts: 3,
                retryDelayMs: 1_000,
                apply: async (claim) =>
                  ok({
                    appliedAt: '2026-01-01T00:00:02.000Z',
                    data: { attempt: claim.ref.attemptId },
                  }),
              },
            },
          );
          await expect(
            runtime.reconcileWorkflowOutputs({
              now: '2026-01-01T00:00:01.000Z',
            }),
          ).resolves.toMatchObject({ scheduledOutputs: 1 });
          const expectedAttemptId = createWorkflowDeliveryClaimId(
            outputId,
            'crash-consumer',
            'crash-route',
            2,
          );
          expect(
            queueSpy.scheduledOutputDeliveries.map((job) => job.jobId),
          ).toEqual([
            `workflow-output-dispatch:${outputId}:crash-consumer:${expectedAttemptId}`,
          ]);
        } finally {
          await driver.disconnect();
        }
      } finally {
        await rm(crash.root, { recursive: true, force: true });
      }
    },
    CRASH_CHILD_TIMEOUT_MS,
  );

  test(
    'delivers a checkpointed claim after restart without applying the consumer twice',
    async () => {
      const crash = await runCrashChild('checkpoint-before-delivered');
      try {
        expect(crash.evidence.boundary).toBe(
          'consumer-checkpoint-before-delivered-aggregate',
        );
        const { driver, logger, storage } = await openStorage(
          crash.dataDir,
          'workflow-crash-checkpoint-parent',
        );
        try {
          const outputId = createWorkflowOutputId(
            'crash-checkpoint-instance',
            1,
          );
          const checkpoint = await storage.getConsumerCheckpoint(
            'crash-consumer',
            outputId,
          );
          expect(checkpoint?.data).toEqual({
            appliedByPid: crash.evidence.pid,
          });

          if (!checkpoint) {
            throw new Error('Expected checkpoint after crash restart');
          }
          let applyCalls = 0;
          const checkpointRef = {
            outputId,
            consumerId: checkpoint.consumerId,
            attemptId: checkpoint.attemptId,
          };
          createCrashWorkflow('crash-start');
          createCrashWorkflow('crash-checkpoint');
          const runtime = createWorkflowRuntime(
            storage,
            logger,
            createJobQueueSpy().queue,
            {
              outputConsumer: {
                application: 'external',
                consumerId: 'crash-consumer',
                route: 'crash-route',
                leaseMs: 1_000,
                maxAttempts: 3,
                retryDelayMs: 1_000,
                apply: async () => {
                  applyCalls += 1;
                  return ok({
                    appliedAt: '2026-01-01T00:00:02.000Z',
                    data: { repeated: true },
                  });
                },
              },
            },
          );
          const deliveryResult =
            await runtime.deliverWorkflowOutput(checkpointRef);
          expect(deliveryResult.isOk()).toBe(true);
          expect(applyCalls).toBe(0);
          await expect(storage.getOutput(outputId)).resolves.toMatchObject({
            status: 'delivered',
            checkpoint: {
              consumerId: 'crash-consumer',
              outputId,
              data: { appliedByPid: crash.evidence.pid },
            },
          });
        } finally {
          await driver.disconnect();
        }
      } finally {
        await rm(crash.root, { recursive: true, force: true });
      }
    },
    CRASH_CHILD_TIMEOUT_MS,
  );
});
