import { ok } from 'neverthrow';
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import { ReadBudget } from '@inkibra/dal-connection/read-safety';
import { workflow } from '@inkibra/workflow-api';
import { createWorkflowRuntime } from '../../runtime';
import { DalWorkflowStorage } from '../../storage-dal';
import { createWorkflowInstanceFixture } from './workflow-storage';
import { createJobQueueSpy } from './job-queue-spy';
import {
  workflowAdmissionCompletionSchema,
  workflowAdmissionInputSchema,
} from './workflow-admission.schemas';

export type WorkflowAdmissionResult = Readonly<{
  startQueued: boolean;
  queueBeforeCommit: number;
  queueAfterCommit: number;
  persisted: boolean;
  startedEventPersisted: boolean;
  rollbackReleasedSuccessor: boolean;
  joinedStorageCommitted: boolean;
}>;

const logger = Logger.createLogger('workflow-admission-workerd', {}, 'fatal');
const workflowDefinition = workflow(
  {
    name: 'workerd-admission-regression',
    version: '1.0.0',
    input: workflowAdmissionInputSchema,
    completion: workflowAdmissionCompletionSchema,
    events: {},
    outputs: {},
  },
  async () => ok({ ok: true }),
);

export class WorkflowAdmissionObject {
  private readonly driver: DurableSqliteDriver;

  constructor(private readonly state: DurableObjectState) {
    this.driver = DurableSqliteDriver.fromStorage(state.storage);
  }

  async fetch(request: Request): Promise<Response> {
    const storage = new DalWorkflowStorage(this.driver, logger, {
      ensureCollectionOptions: { createIfNotExists: true },
    });
    await storage.initialize();
    const url = new URL(request.url);
    if (url.pathname === '/wake-probes') {
      // The reads every alarm wake makes, against a cell holding `retained`
      // terminal instances (each with history) awaiting retention.
      const retained = Number(url.searchParams.get('retained') ?? '0');
      const now = '2026-01-01T00:00:00.000Z';
      for (let index = 0; index < retained; index++) {
        const id = `retained-${index}`;
        await storage.saveInstance(
          createWorkflowInstanceFixture({ id, workflowName: 'probe', now }),
          [{ eventType: 'started', payload: {}, timestamp: now }],
        );
        await storage.commitTransition({
          instanceId: id,
          outputs: [
            {
              kind: 'actionable',
              name: 'op',
              payload: {},
              correlation: { inputName: 'input', token: id },
            },
          ],
          events: Array.from({ length: 10 }, () => ({
            eventType: 'function_step_completed' as const,
            payload: {},
            timestamp: now,
          })),
          now,
        });
        await storage.commitTransition({
          instanceId: id,
          updates: { status: 'completed' },
          events: [{ eventType: 'completed', payload: {}, timestamp: now }],
          terminalOutput: {
            kind: 'terminal',
            name: 'completed',
            payload: {},
            status: 'completed',
          },
          retainUntil: '2026-01-02T00:00:00.000Z',
          now,
        });
      }
      // Delivered, as in a settled run.
      this.state.storage.sql.exec(
        `UPDATE workflow_runtime SET data = json_set(data, '$.readiness', 'settled', '$.status', 'delivered') WHERE type = 'WORKFLOW_OUTPUT' AND json_extract(data, '$.output.kind') = 'actionable'`,
      );
      const probes: Record<string, () => Promise<unknown>> = {
        listRunningInstances: () =>
          storage.listRunningInstances({ limit: 100 }),
        listWaitingInstancesWithTimeout: () =>
          storage.listWaitingInstancesWithTimeout({ limit: 100 }),
        nextOutputWakeAt: () => storage.nextOutputWakeAt(),
        nextAdmissionCleanupAt: () => storage.nextAdmissionCleanupAt(),
        nextRetentionAt: () => storage.nextRetentionAt(),
        cleanupAdmissions: () => storage.cleanupAdmissions(now),
        cleanupRetainedInstances: () => storage.cleanupRetainedInstances(now),
      };
      const rows: Record<string, number> = {};
      for (const [name, probe] of Object.entries(probes)) {
        const budget = new ReadBudget({
          rowsRead: 1_000_000,
          returnedBytes: 100_000_000,
          maxPageSize: 1000,
        });
        await budget.run(probe);
        rows[name] = budget.usage.rowsRead;
      }
      return Response.json(rows);
    }
    if (url.pathname === '/retention-sweep') {
      // Terminal instances whose retention has elapsed, swept under the hosts'
      // 1,000-row page maximum, as a workflow cell's alarm runs it.
      const created = '2026-01-01T00:00:00.000Z';
      const now = '2026-01-03T00:00:00.000Z';
      const ids = ['elapsed-a', 'elapsed-b', 'elapsed-c'];
      for (const id of ids) {
        await storage.saveInstance(
          createWorkflowInstanceFixture({
            id,
            workflowName: 'sweep',
            now: created,
          }),
        );
        await storage.commitTransition({
          instanceId: id,
          updates: { status: 'completed' },
          events: [
            { eventType: 'started', payload: {}, timestamp: created },
            { eventType: 'completed', payload: {}, timestamp: created },
          ],
          terminalOutput: {
            kind: 'terminal',
            name: 'completed',
            payload: {},
            status: 'completed',
          },
          retainUntil: '2026-01-02T00:00:00.000Z',
          now: created,
        });
      }
      const budget = new ReadBudget({
        rowsRead: 1_000_000,
        returnedBytes: 100_000_000,
        maxPageSize: 1000,
      });
      const removed = await budget
        .run(() => storage.cleanupRetainedInstances(now))
        .catch((error: unknown) => ({
          failed:
            error instanceof Error ? error.message : JSON.stringify(error),
        }));
      const remaining = this.state.storage.sql
        .exec<{ n: number }>(
          `SELECT count(*) AS n FROM workflow_runtime WHERE deleted IS NULL AND (id IN ('elapsed-a', 'elapsed-b', 'elapsed-c') OR json_extract(data, '$.instanceId') IN ('elapsed-a', 'elapsed-b', 'elapsed-c'))`,
        )
        .one().n;
      return Response.json({ removed, remaining });
    }
    if (url.pathname === '/reads-beside-transaction') {
      // A workflow job reads its pending admission while another alarm
      // handler holds a transaction (production 10.2.0): the read waits its
      // turn instead of refusing.
      const other = await this.driver.beginTransaction();
      const reads = Promise.all([
        storage.getPendingAdmission('beside', 'reply', 'token'),
        storage.getAdmission('beside', 'event-1'),
      ]).then(
        (values) => ({ ok: true as const, values }),
        (error: unknown) => ({
          ok: false as const,
          error: error instanceof Error ? error.message : String(error),
        }),
      );
      await new Promise((resolve) => setTimeout(resolve, 10));
      const committed = await other.commit();
      if (committed.isErr()) throw committed.error;
      return Response.json(await reads);
    }
    if (url.pathname === '/selectors') {
      const now = '2026-01-01T00:00:00.000Z';
      const instance = await storage.saveInstance(
        createWorkflowInstanceFixture({
          id: 'selectors',
          workflowName: 'selectors',
          now,
        }),
      );
      await storage.commitTransition({
        instanceId: instance.id,
        outputs: [
          {
            kind: 'actionable',
            name: 'active',
            payload: {},
            correlation: { inputName: 'input', token: 'active' },
          },
        ],
        events: [{ eventType: 'started', payload: {}, timestamp: now }],
        now,
      });
      // Retain enough settled history to exceed the scan budget if either
      // readiness or an absent status probe chooses a generic type index.
      this.state.storage.sql.exec(`
        INSERT INTO workflow_runtime (id, type, version, created, modified, data)
        WITH RECURSIVE n(x) AS (VALUES(1) UNION ALL SELECT x+1 FROM n WHERE x < 2000)
        SELECT 'settled-' || x, type, version, created, modified,
          json_set(data, '$.readiness', 'settled', '$.status', 'delivered',
            '$.outputModifiedAt', '2026-01-01T00:00:05.000Z')
        FROM workflow_runtime, n WHERE type = 'WORKFLOW_OUTPUT'
      `);
      const immediateBudget = new ReadBudget({
        rowsRead: 16,
        returnedBytes: 4096,
        maxPageSize: 100,
      });
      const immediate = await immediateBudget.run(() =>
        storage.nextOutputWakeAt(),
      );
      const claims = await storage.claimOutput({
        consumerId: 'consumer',
        route: 'route',
        leaseMs: 30_000,
        maxAttempts: 3,
        now,
      });
      const claim = claims[0];
      if (claim === undefined) throw new Error('Missing native selector claim');
      const scheduledBudget = new ReadBudget({
        rowsRead: 16,
        returnedBytes: 4096,
        maxPageSize: 100,
      });
      const scheduled = await scheduledBudget.run(() =>
        storage.nextOutputWakeAt(),
      );
      await storage.commitTransition({
        instanceId: instance.id,
        events: [
          {
            eventType: 'stage_completed',
            payload: {},
            timestamp: '2026-01-01T00:00:10.000Z',
          },
        ],
        now: '2026-01-01T00:00:10.000Z',
      });
      const stage = await storage.getStageEvents(instance.id);
      if (stage === undefined) throw new Error('Missing native selector stage');
      const retirementBudget = new ReadBudget({
        rowsRead: 64,
        returnedBytes: 8192,
        maxPageSize: 100,
      });
      await retirementBudget.run(() =>
        storage.retireStageHistory(instance.id, stage.entry, 1),
      );
      const retained = await storage.getOutput(claim.output.id);
      return Response.json({
        immediate: immediate !== undefined,
        scheduled,
        retainedStatus: retained?.status,
        immediateRows: immediateBudget.usage.rowsRead,
        scheduledRows: scheduledBudget.usage.rowsRead,
        retirementRows: retirementBudget.usage.rowsRead,
      });
    }

    const queueSpy = createJobQueueSpy();
    const runtime = createWorkflowRuntime(storage, logger, queueSpy.queue);
    const held = await this.driver.beginTransaction();
    let startSettled = false;
    const startPromise = workflowDefinition
      .start(
        runtime,
        { initial: true },
        { instanceId: 'workerd-admission-start' },
      )
      .then((result) => {
        startSettled = true;
        return result;
      });
    await Promise.resolve();
    await Promise.resolve();
    const queueBeforeCommit = queueSpy.scheduled.length;
    const startQueued = !startSettled;
    const committed = await held.commit();
    if (committed.isErr()) throw new Error('Held transaction failed to commit');
    const started = await startPromise;
    if (started.isErr()) throw started.error;

    const persisted =
      (await storage.getInstance('workerd-admission-start')) !== null;
    const startedEventPersisted = (
      await storage.getEvents('workerd-admission-start')
    ).some((event) => event.eventType === 'started');
    const queueAfterCommit = queueSpy.scheduled.length;

    const rollbackHeld = await this.driver.beginTransaction();
    const rollbackStart = workflowDefinition.start(
      runtime,
      { initial: true },
      { instanceId: 'workerd-admission-rollback' },
    );
    const rolledBack = await rollbackHeld.rollback();
    if (rolledBack.isErr())
      throw new Error('Held transaction failed to roll back');
    const rollbackStarted = await rollbackStart;
    const rollbackReleasedSuccessor =
      rollbackStarted.isOk() &&
      (await storage.getInstance('workerd-admission-rollback')) !== null;

    const joinedTx = await this.driver.beginTransaction();
    const joined = DalWorkflowStorage.joinTransaction(joinedTx, logger);
    await joined.saveInstance(
      createWorkflowInstanceFixture({
        id: 'workerd-admission-joined',
        workflowName: 'joined-storage-regression',
        now: '2026-09-09T00:00:00.000Z',
      }),
    );
    const joinedCommit = await joinedTx.commit();
    const joinedStorageCommitted =
      joinedCommit.isOk() &&
      (await storage.getInstance('workerd-admission-joined')) !== null;

    return Response.json({
      startQueued,
      queueBeforeCommit,
      queueAfterCommit,
      persisted,
      startedEventPersisted,
      rollbackReleasedSuccessor,
      joinedStorageCommitted,
    } satisfies WorkflowAdmissionResult);
  }
}

export default {
  fetch(request: Request, env: { DURABLE: DurableObjectNamespace }) {
    const url = new URL(request.url);
    const path = `${url.pathname}${url.search}`;
    return env.DURABLE.get(env.DURABLE.idFromName(path)).fetch(
      new Request(`https://workflow-admission-do${path}`),
    );
  },
};
