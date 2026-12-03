import { ok } from 'neverthrow';
import { createTestDriver } from '@inkibra/dal-connection/create-driver';
import initLogger from '@inkibra/logger';
import { actionableOutput } from '@inkibra/workflow-api';
import { createWorkflowRuntime } from '../../runtime';
import type {
  JobQueue,
  WorkflowOutputConsumer,
} from '@inkibra/workflow-api/type-workflow-service';
import { DalWorkflowStorage } from '../../storage-dal';
import type { WorkflowInitialInstance } from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import { createWorkflowInstanceFixture } from '../fixtures/workflow-storage';
import { createCrashWorkflow } from '../workflow-output.crash-recovery-fixture';

const dataDir = process.env.WORKFLOW_CRASH_RECOVERY_DATA_DIR;
const evidencePath = process.env.WORKFLOW_CRASH_RECOVERY_EVIDENCE_PATH;
const mode = process.env.WORKFLOW_CRASH_RECOVERY_MODE;

if (!dataDir || !evidencePath || !mode) {
  throw new Error('Missing crash-recovery child environment');
}

const crashDataDir = dataDir;
const crashEvidencePath = evidencePath;

async function createStorage(label: string) {
  const driver = await createTestDriver({ dataDir: crashDataDir });
  const logger = initLogger(label);
  const storage = new DalWorkflowStorage(driver, logger, {
    ensureCollectionOptions: { createIfNotExists: true },
  });
  await storage.initialize();
  return { driver, logger, storage };
}

async function killAfterEvidence(evidence: object): Promise<never> {
  await Bun.write(
    crashEvidencePath,
    JSON.stringify({ pid: process.pid, ...evidence }, null, 2),
  );
  process.kill(process.pid, 'SIGKILL');
  return await new Promise<never>(() => {});
}

function createRunningInstance(params: {
  id: string;
  workflowName: string;
  definitionKind?: WorkflowInitialInstance<JsonValue>['definitionKind'];
  currentStage: string;
  now: string;
}): WorkflowInitialInstance<JsonValue> {
  return createWorkflowInstanceFixture({
    id: params.id,
    workflowName: params.workflowName,
    definitionKind: params.definitionKind ?? 'stage',
    currentStage: params.currentStage,
    now: params.now,
  });
}
const outputConsumer: WorkflowOutputConsumer = {
  application: 'external',
  consumerId: 'crash-consumer',
  route: 'crash-route',
  leaseMs: 1,
  maxAttempts: 3,
  retryDelayMs: 1_000,
  apply: async () =>
    ok({
      appliedAt: '2026-01-01T00:00:00.500Z',
      data: { appliedByPid: process.pid },
    }),
};

async function runStartBeforeScheduleCrash(): Promise<never> {
  const { storage, logger } = await createStorage('workflow-crash-start-child');
  const queue: JobQueue = {
    scheduleExecution: async (
      instanceId,
      workflowName,
      workflowVersion,
      delayMs,
    ) => {
      return await killAfterEvidence({
        boundary: 'initial-running-aggregate-before-execution-schedule',
        scheduledArgs: { instanceId, workflowName, workflowVersion, delayMs },
        instance: await storage.getInstance(instanceId),
        events: await storage.getEvents(instanceId),
      });
    },
    promoteJob: async () => false,
    removeJob: async () => true,
    removeExecutionJobs: async () => 0,
    scheduleOutputDelivery: async () => 'unreached-output-delivery',
    scheduleOutputReconciliation: async () => 'unreached-output-reconciliation',
    getJobState: async () => null,
  };
  const runtime = createWorkflowRuntime(storage, logger, queue);
  const crashWorkflow = createCrashWorkflow('crash-start');
  await crashWorkflow.start(
    runtime,
    { started: true },
    { instanceId: 'crash-start-instance' },
  );
  throw new Error('start workflow unexpectedly survived schedule crash');
}

async function runOutputClaimBeforeScheduleCrash(): Promise<never> {
  const { storage, logger } = await createStorage(
    'workflow-crash-output-schedule-child',
  );
  const now = '2026-01-01T00:00:00.000Z';
  const instance = createRunningInstance({
    id: 'crash-output-schedule-instance',
    workflowName: 'crash-output-schedule',
    definitionKind: 'stage',
    currentStage: 'waiting',
    now,
  });
  await storage.saveInstance(instance);
  await storage.commitTransition({
    instanceId: instance.id,
    updates: { currentStage: 'waiting' },
    events: [],
    outputs: [
      actionableOutput(
        'claim-before-schedule',
        { ok: true },
        {
          inputName: 'answer',
          token: 'claim-before-schedule-token',
        },
      ),
    ],
    now,
  });
  const queue: JobQueue = {
    scheduleExecution: async () => 'unreached-execution',
    promoteJob: async () => false,
    removeJob: async () => true,
    removeExecutionJobs: async () => 0,
    scheduleOutputDelivery: async (ref) => {
      return await killAfterEvidence({
        boundary: 'output-claimed-before-delivery-schedule',
        claim: ref,
        output: await storage.getOutput(ref.outputId),
      });
    },
    scheduleOutputReconciliation: async () => 'unreached-output-reconciliation',
    getJobState: async () => null,
  };
  const runtime = createWorkflowRuntime(storage, logger, queue, {
    outputConsumer,
  });
  await runtime.reconcileWorkflowOutputs({ now });
  throw new Error('output reconciliation unexpectedly survived schedule crash');
}

async function runCheckpointBeforeDeliveredCrash(): Promise<never> {
  const { storage } = await createStorage('workflow-crash-checkpoint-child');
  const now = '2026-01-01T00:00:00.000Z';
  const instance = createRunningInstance({
    id: 'crash-checkpoint-instance',
    workflowName: 'crash-checkpoint',
    definitionKind: 'stage',
    currentStage: 'waiting',
    now,
  });
  await storage.saveInstance(instance);
  await storage.commitTransition({
    instanceId: instance.id,
    updates: { currentStage: 'waiting' },
    events: [],
    outputs: [
      actionableOutput(
        'checkpoint-before-delivered',
        { ok: true },
        {
          inputName: 'answer',
          token: 'checkpoint-before-delivered-token',
        },
      ),
    ],
    now,
  });
  const claim = (
    await storage.claimOutput({
      consumerId: 'crash-consumer',
      route: 'crash-route',
      leaseMs: 1,
      maxAttempts: 3,
      now,
    })
  )[0];
  if (!claim) {
    throw new Error('Expected output claim before checkpoint crash');
  }
  const checkpoint = await storage.recordConsumerCheckpoint({
    ref: claim.ref,
    checkpoint: {
      appliedAt: '2026-01-01T00:00:00.500Z',
      data: { appliedByPid: process.pid },
    },
  });
  return await killAfterEvidence({
    boundary: 'consumer-checkpoint-before-delivered-aggregate',
    claim,
    checkpoint,
    output: await storage.getOutput(claim.ref.outputId),
  });
}

if (mode === 'start-before-schedule') {
  await runStartBeforeScheduleCrash();
} else if (mode === 'output-claim-before-schedule') {
  await runOutputClaimBeforeScheduleCrash();
} else if (mode === 'checkpoint-before-delivered') {
  await runCheckpointBeforeDeliveredCrash();
} else {
  throw new Error(`Unknown crash mode: ${mode}`);
}
