import { trace } from '@inkibra/logger/tracing';
import { summarizeError } from '@inkibra/error-base';
import type { CellAlarm, CellRuntimeContext } from '@inkibra/cell';
import type { Driver, Transaction } from '@inkibra/dal-connection';
import type { Logger } from '@inkibra/logger';
import {
  encodeWorkflowIdentityComponent,
  WorkflowEventAdmissionError,
  validateWorkflowWireAdmissionRequest,
  type AnyWorkflowDefinition,
  type WorkflowDefinitionCarrier,
  type CompleteWorkflowRuntime,
  type JoinedWorkflowRuntime,
  type JobQueue,
  type WorkflowCellInvocation,
  WorkflowCellRuntimeError,
  WorkflowDefinitionNotFoundError,
  type WorkflowJobState,
  type WorkflowOutputClaimRef,
  type WorkflowWireRequests,
  type WorkflowWireResponses,
  type WorkflowRuntimeOptions,
  type WorkflowRetentionPolicy,
  type WorkflowScheduleConfig,
  workflowScheduleContract,
  workflowScheduleNudgeToken,
  workflowScheduleWorkflowName,
} from '@inkibra/workflow-api';
import { JsonValue } from '@inkibra/api-base/json-value';
import {
  createWorkflowScheduleWorkflow,
  defaultWorkflowScheduleRetention,
  ensureWorkflowSchedules,
} from './schedule-workflow';
import { createWorkflowRuntime } from './runtime';
import { DalWorkflowStorage } from './storage-dal';
import {
  getWorkflow,
  getWorkflowExecution,
} from '@inkibra/workflow-api/registry';

const WORKFLOW_ALARM = 'workflow-runtime';
const WORKFLOW_JOB_RETRY_DELAY_MS = 30_000;
/** How long elapsed retention may wait for another wake before taking one. */
const RETENTION_WAKE_SLACK_MS = 60 * 60 * 1000;
/** Terminal instances given a retention deadline per wake. */
const LEGACY_RETENTION_BATCH = 100;
/** How soon the next backfill batch runs while a full one was just handled. */
const LEGACY_RETENTION_CONTINUE_MS = 1_000;

type WorkflowDefinitionRegistry = ReadonlyMap<
  string,
  WorkflowDefinitionCarrier
>;

type ExecutionJob = {
  readonly kind: 'execution';
  readonly id: string;
  readonly instanceId: string;
  readonly workflowName: string;
  readonly workflowVersion: string;
  dueAt: number;
};

type OutputJob = {
  readonly kind: 'output';
  readonly id: string;
  readonly ref: WorkflowOutputClaimRef;
  dueAt: number;
};

type ReconciliationJob = {
  readonly kind: 'output-reconciliation';
  readonly id: string;
  dueAt: number;
  readonly retryAfterFailure?: true;
};

type WorkflowCellJob = ExecutionJob | OutputJob | ReconciliationJob;

type WorkflowCellStagedJobMutation =
  | {
      readonly type: 'put';
      readonly job: WorkflowCellJob;
    }
  | {
      readonly type: 'promote';
      readonly jobId: string;
      readonly dueAt: number;
    }
  | {
      readonly type: 'remove';
      readonly jobId: string;
    }
  | {
      readonly type: 'remove-execution-jobs';
      readonly instanceId: string;
    };

const workflowCellPendingQueueWorkBrand: unique symbol = Symbol(
  'workflowCellPendingQueueWork',
);

export type WorkflowCellPendingQueueWork = {
  readonly [workflowCellPendingQueueWorkBrand]: true;
};

type PendingQueueWorkState = {
  readonly tx: Transaction;
  readonly mutations: WorkflowCellStagedJobMutation[];
  readonly overlay: Map<string, WorkflowCellJob | undefined>;
};

export type WorkflowCellTransactionJoin = {
  readonly runtime: JoinedWorkflowRuntime;
  readonly pendingQueueWork: WorkflowCellPendingQueueWork;
};

export type WorkflowCellRuntime = {
  readonly runtime: CompleteWorkflowRuntime;
  readonly joinTransaction: (tx: Transaction) => WorkflowCellTransactionJoin;
  readonly commitPendingQueueWork: (
    work: WorkflowCellPendingQueueWork,
  ) => Promise<void>;
  readonly discardPendingQueueWork: (
    work: WorkflowCellPendingQueueWork,
  ) => void;
  invoke<TMethod extends keyof WorkflowWireRequests>(
    invocation: WorkflowCellInvocation<TMethod>,
  ): Promise<WorkflowWireResponses[TMethod]>;
};

export type CreateWorkflowCellRuntimeOptions = {
  readonly context: CellRuntimeContext<Driver>;
  readonly logger: Logger;
  readonly definitions?: WorkflowDefinitionRegistry;
  readonly outputConsumer?: WorkflowRuntimeOptions['outputConsumer'];
  readonly afterExecutionReleased?: WorkflowRuntimeOptions['afterExecutionReleased'];
  readonly onTerminalInstance?: WorkflowRuntimeOptions['onTerminalInstance'];
  /** The schedules that live in this cell; installs their scheduler. */
  readonly schedules?: WorkflowCellSchedules;
  /**
   * Remove terminal instances whose contract retention has elapsed. Requires
   * storage provisioned with the `retainUntil` index.
   */
  readonly sweepRetainedInstances?: boolean;
  /**
   * With `sweepRetainedInstances`: the retention given to terminal instances
   * that have no deadline (terminal before their contract declared one, or of
   * a workflow no longer installed), so they leave too.
   */
  readonly retentionFallback?: WorkflowRetentionPolicy;
};

export { checkWorkflowScheduleTiming } from './schedule-workflow';

export type WorkflowCellSchedules = {
  readonly enabled: readonly WorkflowScheduleConfig[];
  /** Declared here but switched off in this environment. */
  readonly disabled: readonly WorkflowScheduleConfig['scheduleId'][];
  /** Instances the schedules replace; cancelled on ensure. */
  readonly retiredInstanceIds: readonly string[];
  readonly retention: WorkflowRetentionPolicy;
};

function workflowKey(name: string, version: string): string {
  return `${name}:${version}`;
}

function runtimeFailure(cause: unknown): WorkflowCellRuntimeError {
  return WorkflowCellRuntimeError.create('Workflow cell operation failed', {
    reason: cause instanceof Error ? cause.message : String(cause),
  });
}

export async function createWorkflowCellRuntime(
  options: CreateWorkflowCellRuntimeOptions,
): Promise<WorkflowCellRuntime> {
  const jobs = new Map<string, WorkflowCellJob>();
  const running = new Set<string>();
  let runtime: CompleteWorkflowRuntime | undefined;
  let activeRecoveryAt: number | undefined;
  let mutationWakeAt: number | undefined;
  let alarm: CellAlarm;

  const beforeMutation = async (tx: Transaction): Promise<void> => {
    mutationWakeAt ??= Date.now();
    await options.context.alarms
      .bindTransaction(tx)
      .schedule(WORKFLOW_ALARM, mutationWakeAt);
  };

  // Installed in every cell, with or without schedules: a scheduler left in
  // a cell that no longer hosts any schedule must still run, to end itself.
  const scheduleDefinition = createWorkflowScheduleWorkflow({
    declared: new Map(
      (options.schedules?.enabled ?? []).map((config) => [
        config.scheduleId,
        config,
      ]),
    ),
    retention: options.schedules?.retention ?? defaultWorkflowScheduleRetention,
  });
  const definitions = new Map(options.definitions);
  definitions.set(
    workflowKey(scheduleDefinition.name, scheduleDefinition.version),
    scheduleDefinition,
  );

  const resolveDefinition = (
    name: string,
    version: string,
  ): AnyWorkflowDefinition | undefined => {
    const definition = definitions.get(workflowKey(name, version));
    return definition === undefined
      ? getWorkflow(name, version)
      : getWorkflowExecution(definition);
  };

  /** Per status, the last instance the backfill passed over for want of a retention. */
  let unretainedAfter: Partial<
    Record<'completed' | 'failed' | 'cancelled', string>
  > = {};
  /** The last backfill batch was full: more instances may be waiting. */
  let legacyRetentionPending = false;

  /**
   * A batch of terminal instances without a deadline gets one (#1469). An
   * instance with no retention to apply is passed over, not read again by the
   * next batch; once a batch comes back short the pass starts over.
   */
  const retainLegacyTerminalInstances = async (): Promise<void> => {
    const batch = await storage.listUnretainedTerminalInstances(
      LEGACY_RETENTION_BATCH,
      unretainedAfter,
    );
    const passedOver = { ...unretainedAfter };
    for (const instance of batch) {
      const retention =
        resolveDefinition(instance.workflowName, instance.version)?.contract
          .retention ?? options.retentionFallback;
      if (
        instance.status !== 'completed' &&
        instance.status !== 'failed' &&
        instance.status !== 'cancelled'
      )
        continue;
      if (retention === undefined) {
        passedOver[instance.status] = instance.id;
        continue;
      }
      const retainedMs =
        instance.status === 'completed'
          ? retention.historyMs
          : Math.max(retention.historyMs, retention.failedMs);
      await storage.retainTerminalInstance(
        instance.id,
        new Date(Date.parse(instance.modified) + retainedMs).toISOString(),
      );
    }
    legacyRetentionPending = batch.length >= LEGACY_RETENTION_BATCH;
    unretainedAfter = legacyRetentionPending ? passedOver : {};
  };

  const scheduleAlarm = async (): Promise<void> => {
    if (activeRecoveryAt !== undefined) return;
    const tx = await options.context.database.beginTransaction({
      isolation: 'serializable',
    });
    try {
      const snapshot = DalWorkflowStorage.joinTransaction(tx, options.logger);
      await recoverScheduling(snapshot);
      let nextDueAt: number | undefined;
      for (const job of jobs.values()) {
        if (nextDueAt === undefined || job.dueAt < nextDueAt) {
          nextDueAt = job.dueAt;
        }
      }
      if (nextDueAt === undefined || nextDueAt > Date.now()) {
        const cleanupAt = await snapshot.nextAdmissionCleanupAt();
        if (
          cleanupAt !== undefined &&
          (nextDueAt === undefined || Date.parse(cleanupAt) < nextDueAt)
        ) {
          nextDueAt = Date.parse(cleanupAt);
        }
      }
      if (
        options.sweepRetainedInstances === true &&
        (nextDueAt === undefined || nextDueAt > Date.now())
      ) {
        // Retention rides on wakes the cell takes anyway; it earns its own
        // wake only when nothing else wakes the cell within the slack. The
        // slack counts from the deadline, never from now: a cell recomputes
        // this on every start, and one woken cold by this very alarm would
        // otherwise push its own sweep an hour out on every wake.
        const retainedUntil = await snapshot.nextRetentionAt();
        const retentionAt =
          retainedUntil === undefined
            ? undefined
            : Date.parse(retainedUntil) + RETENTION_WAKE_SLACK_MS;
        if (
          retentionAt !== undefined &&
          (nextDueAt === undefined || retentionAt < nextDueAt)
        ) {
          nextDueAt = retentionAt;
        }
      }
      // A full backfill batch means more may wait: continue shortly, since
      // nothing else is guaranteed to wake the cell for them.
      if (legacyRetentionPending) {
        const continueAt = Date.now() + LEGACY_RETENTION_CONTINUE_MS;
        if (nextDueAt === undefined || continueAt < nextDueAt)
          nextDueAt = continueAt;
      }
      const alarms = options.context.alarms.bindTransaction(tx);
      if (nextDueAt === undefined) {
        await alarms.cancel(WORKFLOW_ALARM);
      } else {
        await alarms.schedule(WORKFLOW_ALARM, nextDueAt);
      }
      const committed = await tx.commit();
      if (committed.isErr()) throw runtimeFailure(committed.error);
      mutationWakeAt = undefined;
      alarms.publish();
    } catch (cause) {
      try {
        if (tx.isActive) {
          const rolledBack = await tx.rollback();
          if (rolledBack.isErr())
            options.logger.error('Workflow alarm rollback failed', {
              error: rolledBack.error,
            });
        }
      } catch (rollbackError) {
        options.logger.error('Workflow alarm rollback threw', {
          error: rollbackError,
        });
      }
      throw cause;
    }
  };

  const applyPutJob = (job: WorkflowCellJob): void => {
    const existing = jobs.get(job.id);
    if (existing === undefined || job.dueAt < existing.dueAt) {
      jobs.set(job.id, job);
    }
  };

  const putJob = async (job: WorkflowCellJob): Promise<string> => {
    applyPutJob(job);
    await scheduleAlarm();
    return job.id;
  };

  const queue: JobQueue = {
    scheduleExecution: async (
      instanceId,
      workflowName,
      workflowVersion,
      delayMs,
      scheduleOptions,
    ) => {
      const normalizedDelayMs = delayMs ?? 0;
      const id =
        scheduleOptions?.jobId ??
        (normalizedDelayMs <= 0
          ? `workflow-execution-${instanceId}`
          : `workflow-execution-${instanceId}-${crypto.randomUUID()}`);
      return putJob({
        kind: 'execution',
        id,
        instanceId,
        workflowName,
        workflowVersion,
        dueAt: Date.now() + Math.max(0, normalizedDelayMs),
      });
    },
    promoteJob: async (jobId) => {
      const job = jobs.get(jobId);
      if (job === undefined) return false;
      job.dueAt = Date.now();
      await scheduleAlarm();
      return true;
    },
    removeJob: async (jobId) => {
      const removed = jobs.delete(jobId);
      await scheduleAlarm();
      return removed;
    },
    removeExecutionJobs: async (instanceId) => {
      let removed = 0;
      for (const [jobId, job] of jobs) {
        if (job.kind === 'execution' && job.instanceId === instanceId) {
          jobs.delete(jobId);
          removed += 1;
        }
      }
      await scheduleAlarm();
      return removed;
    },
    scheduleOutputDelivery: async (ref, delayMs = 0) =>
      putJob({
        kind: 'output',
        id: `workflow-output-${ref.outputId}-${ref.consumerId}-${ref.attemptId}`,
        ref,
        dueAt: Date.now() + Math.max(0, delayMs),
      }),
    scheduleOutputReconciliation: async (delayMs = 0) =>
      putJob({
        kind: 'output-reconciliation',
        id: 'workflow-output-reconciliation',
        dueAt: Date.now() + Math.max(0, delayMs),
      }),
    getJobState: async (jobId): Promise<WorkflowJobState | null> => {
      if (running.has(jobId)) return 'active';
      const job = jobs.get(jobId);
      if (job === undefined) return null;
      return job.dueAt > Date.now() ? 'delayed' : 'waiting';
    },
  };

  const createStagingQueue = (state: PendingQueueWorkState): JobQueue => {
    const getJob = (jobId: string): WorkflowCellJob | undefined =>
      state.overlay.has(jobId) ? state.overlay.get(jobId) : jobs.get(jobId);
    const put = (job: WorkflowCellJob): string => {
      const existing = getJob(job.id);
      if (existing === undefined || job.dueAt < existing.dueAt) {
        state.overlay.set(job.id, job);
        state.mutations.push({ type: 'put', job });
      }
      return job.id;
    };
    const getJobState = (jobId: string): WorkflowJobState | null => {
      if (running.has(jobId)) return 'active';
      const job = getJob(jobId);
      if (job === undefined) return null;
      return job.dueAt > Date.now() ? 'delayed' : 'waiting';
    };

    return {
      scheduleExecution: async (
        instanceId,
        workflowName,
        workflowVersion,
        delayMs,
        scheduleOptions,
      ) => {
        const normalizedDelayMs = delayMs ?? 0;
        const id =
          scheduleOptions?.jobId ??
          (normalizedDelayMs <= 0
            ? `workflow-execution-${instanceId}`
            : `workflow-execution-${instanceId}-${crypto.randomUUID()}`);
        return put({
          kind: 'execution',
          id,
          instanceId,
          workflowName,
          workflowVersion,
          dueAt: Date.now() + Math.max(0, normalizedDelayMs),
        });
      },
      promoteJob: async (jobId) => {
        const job = getJob(jobId);
        if (job === undefined) return false;
        const dueAt = Date.now();
        const promoted = { ...job, dueAt };
        state.overlay.set(jobId, promoted);
        state.mutations.push({ type: 'promote', jobId, dueAt });
        return true;
      },
      removeJob: async (jobId) => {
        if (getJob(jobId) === undefined) return false;
        state.overlay.set(jobId, undefined);
        state.mutations.push({ type: 'remove', jobId });
        return true;
      },
      removeExecutionJobs: async (instanceId) => {
        let removed = 0;
        for (const [jobId, job] of jobs) {
          if (
            !state.overlay.has(jobId) &&
            job.kind === 'execution' &&
            job.instanceId === instanceId
          ) {
            state.overlay.set(jobId, undefined);
            removed += 1;
          }
        }
        for (const [jobId, job] of state.overlay) {
          if (
            job !== undefined &&
            job.kind === 'execution' &&
            job.instanceId === instanceId
          ) {
            state.overlay.set(jobId, undefined);
            removed += 1;
          }
        }
        if (removed > 0) {
          state.mutations.push({ type: 'remove-execution-jobs', instanceId });
        }
        return removed;
      },
      scheduleOutputDelivery: async (ref, delayMs = 0) =>
        put({
          kind: 'output',
          id: `workflow-output-${ref.outputId}-${ref.consumerId}-${ref.attemptId}`,
          ref,
          dueAt: Date.now() + Math.max(0, delayMs),
        }),
      scheduleOutputReconciliation: async (delayMs = 0) =>
        put({
          kind: 'output-reconciliation',
          id: 'workflow-output-reconciliation',
          dueAt: Date.now() + Math.max(0, delayMs),
        }),
      getJobState: async (jobId) => getJobState(jobId),
    };
  };

  const storage = new DalWorkflowStorage(
    options.context.database,
    options.logger,
    {
      ensureCollectionOptions: { createIfNotExists: true, strict: true },
      beforeMutation,
    },
  );
  runtime = createWorkflowRuntime(storage, options.logger, queue, {
    outputConsumer: options.outputConsumer,
    afterExecutionReleased: options.afterExecutionReleased,
    onTerminalInstance: options.onTerminalInstance,
  });

  const recoverScheduling = async (
    snapshot: DalWorkflowStorage,
  ): Promise<void> => {
    const pageSize = 100;
    let afterId: string | undefined;
    for (;;) {
      const page = await snapshot.listRunningInstances({
        limit: pageSize,
        afterId,
      });
      for (const instance of page) {
        const id = `workflow-execution-${instance.id}`;
        if (jobs.has(id) || running.has(id)) continue;
        applyPutJob({
          kind: 'execution',
          id,
          instanceId: instance.id,
          workflowName: instance.workflowName,
          workflowVersion: instance.version,
          dueAt:
            instance.lock === undefined
              ? Date.now()
              : Math.max(Date.now(), Date.parse(instance.lock.leaseExpiresAt)),
        });
      }
      afterId = page.at(-1)?.id;
      if (page.length < pageSize) break;
    }
    let after: NonNullable<
      Parameters<DalWorkflowStorage['listWaitingInstancesWithTimeout']>[0]
    >['after'];
    for (;;) {
      const page = await snapshot.listWaitingInstancesWithTimeout({
        limit: pageSize,
        after,
      });
      for (const instance of page) {
        if (instance.waitTimeoutAt === undefined)
          throw new Error('Indexed waiting instance is missing its timeout');
        applyPutJob({
          kind: 'execution',
          id: instance.timeoutJobId ?? `workflow-execution-${instance.id}`,
          instanceId: instance.id,
          workflowName: instance.workflowName,
          workflowVersion: instance.version,
          dueAt: Date.parse(instance.waitTimeoutAt),
        });
        after = { waitTimeoutAt: instance.waitTimeoutAt, id: instance.id };
      }
      if (page.length < pageSize) break;
    }
    const outputWakeAt = await snapshot.nextOutputWakeAt();
    const reconciliationId = 'workflow-output-reconciliation';
    const retry = jobs.get(reconciliationId);
    if (outputWakeAt === undefined) {
      jobs.delete(reconciliationId);
    } else {
      jobs.set(reconciliationId, {
        kind: 'output-reconciliation',
        id: reconciliationId,
        dueAt:
          retry?.kind === 'output-reconciliation' && retry.retryAfterFailure
            ? Math.max(outputWakeAt, retry.dueAt)
            : retry === undefined
              ? outputWakeAt
              : Math.min(outputWakeAt, retry.dueAt),
        ...(retry?.kind === 'output-reconciliation' && retry.retryAfterFailure
          ? { retryAfterFailure: true as const }
          : {}),
      });
    }
  };

  await storage.initialize();
  alarm = options.context.alarms.register(
    WORKFLOW_ALARM,
    async (scheduledAt) => {
      const activeRuntime = runtime;
      if (activeRuntime === undefined) {
        throw new Error(
          'Workflow runtime was not initialized before its alarm fired.',
        );
      }
      const failures: unknown[] = [];
      // Which job failed is known only here; the alarm sees an aggregate.
      const jobFailed = (job: WorkflowCellJob, error: unknown): void => {
        failures.push(error);
        options.logger.error('Workflow cell job failed', {
          jobId: job.id,
          kind: job.kind,
          ...(job.kind === 'execution'
            ? {
                instanceId: job.instanceId,
                workflowName: job.workflowName,
                workflowVersion: job.workflowVersion,
              }
            : job.kind === 'output'
              ? { outputId: job.ref.outputId, consumerId: job.ref.consumerId }
              : {}),
          // No error `data`: a rejected output's payload can carry member data.
          error: summarizeError(error),
        });
      };
      activeRecoveryAt = Date.now() + WORKFLOW_JOB_RETRY_DELAY_MS;

      try {
        await alarm.schedule(activeRecoveryAt);
        if (jobs.size === 0) await recoverScheduling(storage);
        const dispatchAt = Date.now();
        const due = [...jobs.values()]
          .filter((job) => job.dueAt <= dispatchAt)
          .sort(
            (left, right) =>
              left.dueAt - right.dueAt || left.id.localeCompare(right.id),
          );
        for (const job of due) {
          running.add(job.id);
          jobs.delete(job.id);
          try {
            switch (job.kind) {
              case 'execution': {
                const definition = resolveDefinition(
                  job.workflowName,
                  job.workflowVersion,
                );
                if (definition === undefined) {
                  throw new Error(
                    `Workflow definition ${job.workflowName}@${job.workflowVersion} is not installed.`,
                  );
                }
                const executed = await activeRuntime.executeWorkflowStage(
                  definition,
                  job.instanceId,
                );
                if (executed.isErr()) {
                  if (!jobs.has(job.id))
                    jobs.set(job.id, {
                      ...job,
                      dueAt: Date.now() + WORKFLOW_JOB_RETRY_DELAY_MS,
                    });
                  jobFailed(job, executed.error);
                }
                break;
              }
              case 'output': {
                const delivered = await activeRuntime.deliverWorkflowOutput(
                  job.ref,
                );
                if (delivered.isErr()) {
                  if (!jobs.has(job.id))
                    jobs.set(job.id, {
                      ...job,
                      dueAt: Date.now() + WORKFLOW_JOB_RETRY_DELAY_MS,
                    });
                  jobFailed(job, delivered.error);
                }
                break;
              }
              case 'output-reconciliation':
                await activeRuntime.reconcileWorkflowOutputs({ limit: 100 });
                break;
            }
          } catch (error) {
            if (!jobs.has(job.id))
              jobs.set(job.id, {
                ...job,
                dueAt: Date.now() + WORKFLOW_JOB_RETRY_DELAY_MS,
                ...(job.kind === 'output-reconciliation'
                  ? { retryAfterFailure: true as const }
                  : {}),
              });
            jobFailed(job, error);
          } finally {
            running.delete(job.id);
          }
        }
        await storage.cleanupAdmissions(new Date(scheduledAt).toISOString());
        if (options.sweepRetainedInstances === true) {
          await retainLegacyTerminalInstances();
          await storage.cleanupRetainedInstances(new Date().toISOString());
        }
      } finally {
        activeRecoveryAt = undefined;
      }
      await scheduleAlarm();
      if (failures.length > 0) {
        throw new AggregateError(failures, 'Workflow cell jobs failed.');
      }
    },
  );

  // A continuation scheduled by an earlier instance of this cell is not
  // remembered: if instances still lack a deadline, keep it scheduled.
  if (options.sweepRetainedInstances === true)
    legacyRetentionPending =
      (await storage.listUnretainedTerminalInstances(1)).length > 0;
  await scheduleAlarm();

  const pendingQueueWorkStates = new WeakMap<
    WorkflowCellPendingQueueWork,
    PendingQueueWorkState
  >();
  const pendingQueueWorks = new WeakSet<WorkflowCellPendingQueueWork>();

  const joinTransaction = (tx: Transaction): WorkflowCellTransactionJoin => {
    const state: PendingQueueWorkState = {
      tx,
      mutations: [],
      overlay: new Map(),
    };
    const pendingQueueWork: WorkflowCellPendingQueueWork = {
      [workflowCellPendingQueueWorkBrand]: true,
    };
    pendingQueueWorks.add(pendingQueueWork);
    pendingQueueWorkStates.set(pendingQueueWork, state);
    const {
      deliverWorkflowOutput: _deliverWorkflowOutput,
      reconcileWorkflowOutputs: _reconcileWorkflowOutputs,
      reconcileWaitingExecutions: _reconcileWaitingExecutions,
      reconcileRunningExecutions: _reconcileRunningExecutions,
      ...joinedRuntime
    } = createWorkflowRuntime(
      DalWorkflowStorage.joinTransaction(tx, options.logger, {
        beforeMutation,
      }),
      options.logger,
      createStagingQueue(state),
      options.outputConsumer === undefined
        ? undefined
        : { outputConsumer: options.outputConsumer },
    );
    return { runtime: joinedRuntime, pendingQueueWork };
  };

  const commitPendingQueueWork = async (
    pendingQueueWork: WorkflowCellPendingQueueWork,
  ): Promise<void> => {
    const state = pendingQueueWorkStates.get(pendingQueueWork);
    if (state === undefined) {
      throw WorkflowCellRuntimeError.create('Workflow cell operation failed', {
        reason: pendingQueueWorks.has(pendingQueueWork)
          ? 'Workflow pending queue work was already consumed.'
          : 'Workflow pending queue work was not minted by this runtime.',
      });
    }
    if (state.tx.isActive) {
      throw WorkflowCellRuntimeError.create('Workflow cell operation failed', {
        reason:
          'Workflow pending queue work cannot commit before its transaction commits.',
      });
    }
    pendingQueueWorkStates.delete(pendingQueueWork);
    for (const mutation of state.mutations) {
      switch (mutation.type) {
        case 'put':
          applyPutJob(mutation.job);
          break;
        case 'promote': {
          const job = jobs.get(mutation.jobId);
          if (job !== undefined) job.dueAt = mutation.dueAt;
          break;
        }
        case 'remove':
          jobs.delete(mutation.jobId);
          break;
        case 'remove-execution-jobs':
          for (const [jobId, job] of jobs) {
            if (
              job.kind === 'execution' &&
              job.instanceId === mutation.instanceId
            ) {
              jobs.delete(jobId);
            }
          }
          break;
      }
    }
    await scheduleAlarm();
  };

  const discardPendingQueueWork = (
    pendingQueueWork: WorkflowCellPendingQueueWork,
  ): void => {
    if (!pendingQueueWorkStates.delete(pendingQueueWork)) {
      throw WorkflowCellRuntimeError.create('Workflow cell operation failed', {
        reason: pendingQueueWorks.has(pendingQueueWork)
          ? 'Workflow pending queue work was already consumed.'
          : 'Workflow pending queue work was not minted by this runtime.',
      });
    }
  };

  const handlers: {
    [TMethod in keyof WorkflowWireRequests]: (
      payload: WorkflowWireRequests[TMethod],
    ) => Promise<WorkflowWireResponses[TMethod]>;
  } = {
    acceptEvent: async (wire) => {
      const validatedWire = validateWorkflowWireAdmissionRequest(wire);
      if (!validatedWire.success) {
        return {
          outcome: 'error',
          error: WorkflowEventAdmissionError.create(
            'Invalid admission envelope',
            {
              reason: 'invalid-payload',
              instanceId: wire.instanceId,
            },
          ),
        };
      }
      const payload = validatedWire.data;
      const tx = await trace('workflow.admission.begin', () =>
        options.context.database.beginTransaction({
          isolation: 'serializable',
        }),
      );
      const joined = joinTransaction(tx);
      const admissionStorage = DalWorkflowStorage.joinTransaction(
        tx,
        options.logger,
        { beforeMutation },
      );
      const reject = (
        reason: WorkflowEventAdmissionError['data']['reason'],
        message: string,
      ): WorkflowWireResponses['acceptEvent'] => ({
        outcome: 'error',
        error: WorkflowEventAdmissionError.create(message, {
          reason,
          instanceId: payload.instanceId,
        }),
      });
      let result = await (async (): Promise<
        WorkflowWireResponses['acceptEvent']
      > => {
        try {
          const existing = await trace('workflow.admission.get-instance', () =>
            admissionStorage.getInstance(payload.instanceId),
          );
          const receipt = await trace('workflow.admission.get-receipt', () =>
            admissionStorage.getAdmission(payload.instanceId, payload.eventId),
          );
          if (
            (existing && existing.workflowName !== payload.workflowName) ||
            (receipt && receipt.workflowName !== payload.workflowName)
          ) {
            return reject(
              'identity-conflict',
              'Execution belongs to another workflow',
            );
          }
          const version =
            existing?.version ??
            receipt?.workflowVersion ??
            payload.workflowVersion;
          const definition = resolveDefinition(payload.workflowName, version);
          if (!definition) {
            return {
              outcome: 'error',
              error: WorkflowDefinitionNotFoundError.create(
                'Workflow definition is not installed in this cell',
                {
                  workflowName: payload.workflowName,
                  workflowVersion: version,
                },
              ),
            };
          }
          if (definition.kind !== 'function')
            return reject('unknown-event', 'Admission requires a schema event');
          const event = definition.contract.events[payload.eventName];
          if (!event?.admission)
            return reject('unknown-event', 'Event schema is not installed');
          const validation = event.schema.validate(payload.payload);
          if (!validation.success)
            return reject(
              'invalid-payload',
              'Event payload failed its installed schema',
            );
          const canonicalPayload = JsonValue.parse(validation.data);
          if (canonicalPayload.isErr())
            return reject(
              'invalid-payload',
              'Event payload is not serializable',
            );
          let ifMissing = payload.ifMissing;
          if (payload.ifMissing.kind === 'create') {
            const input = definition.contract.input.validate(
              payload.ifMissing.input,
            );
            if (!input.success)
              return reject(
                'invalid-input',
                'Creation input failed its installed schema',
              );
            ifMissing = { kind: 'create', input: input.data };
          }
          if (existing) {
            const persistedInput = definition.contract.input.validate(
              existing.input,
            );
            if (!persistedInput.success)
              return reject(
                'invalid-input',
                'Persisted execution input failed its installed schema',
              );
            if (
              ifMissing.kind === 'create' &&
              !JsonValue.equals(persistedInput.data, ifMissing.input)
            ) {
              return reject(
                'identity-conflict',
                'Execution already has different creation input',
              );
            }
          }
          if (definition.validateAdmissionPlacement) {
            const placementInput =
              existing?.input ??
              (ifMissing.kind === 'create'
                ? ifMissing.input
                : receipt?.ifMissing.kind === 'create'
                  ? receipt.ifMissing.input
                  : undefined);
            if (placementInput === undefined)
              return reject(
                'wrong-account',
                'Execution placement cannot be established',
              );
            const placement = definition.validateAdmissionPlacement(
              placementInput,
              options.context.address,
            );
            if (placement.isErr() || !placement.value)
              return reject(
                'wrong-account',
                'Execution does not belong to this account cell',
              );
          }
          if (receipt) {
            if (
              receipt.eventName !== payload.eventName ||
              receipt.token !== payload.token ||
              !JsonValue.equals(receipt.payload, canonicalPayload.value) ||
              !JsonValue.equals(receipt.ifMissing, ifMissing)
            ) {
              return reject(
                'identity-conflict',
                'Event identity already names different admission data',
              );
            }
            return {
              outcome: 'ok',
              value: {
                status: 'duplicate',
                instanceId: payload.instanceId,
                eventId: payload.eventId,
                created: receipt.createdInstance,
              },
            };
          }
          if (!definition.contract.retention)
            return reject(
              'missing-policy',
              'Workflow retention policy is not installed',
            );
          const origin = event.admission.readOrigin(canonicalPayload.value);
          const nowMs = Date.now();
          if (
            origin.isErr() ||
            !Number.isFinite(Date.parse(origin.value)) ||
            nowMs - Date.parse(origin.value) >
              definition.contract.retention.receiptMs ||
            Date.parse(origin.value) > nowMs
          ) {
            return reject(
              'expired',
              'Event is outside the registered admission age window',
            );
          }
          if (
            existing &&
            (existing.status === 'completed' ||
              existing.status === 'failed' ||
              existing.status === 'cancelled')
          ) {
            return reject(
              'terminal-instance',
              'New events cannot enter a terminal execution',
            );
          }
          if (!existing && ifMissing.kind === 'reject')
            return reject('missing-instance', 'Execution does not exist');
          let instance = existing;
          if (instance === null && ifMissing.kind === 'create') {
            const creationInput = ifMissing.input;
            const started = await trace(
              'workflow.admission.create-instance',
              async () =>
                definition.start(joined.runtime, creationInput, {
                  instanceId: payload.instanceId,
                }),
            );
            if (started.isErr())
              return { outcome: 'error', error: started.error };
            instance = started.value;
          }
          if (!instance)
            return reject('missing-instance', 'Execution does not exist');
          const now = new Date(nowMs).toISOString();
          const receiptUntil = new Date(
            nowMs + definition.contract.retention.receiptMs,
          ).toISOString();
          const expiresAt = new Date(
            nowMs + definition.contract.retention.pendingEventMs,
          ).toISOString();
          await admissionStorage.insertAdmission({
            id: `workflow-admission:${encodeWorkflowIdentityComponent(payload.instanceId)}${encodeWorkflowIdentityComponent(payload.eventId)}`,
            type: 'WORKFLOW_ADMISSION',
            version: 0,
            created: now,
            modified: now,
            instanceId: payload.instanceId,
            workflowName: definition.name,
            workflowVersion: definition.version,
            eventName: payload.eventName,
            eventId: payload.eventId,
            token: payload.token,
            payload: canonicalPayload.value,
            ifMissing,
            createdInstance: !existing,
            arrivalSequence: instance.nextEventSequence,
            status: 'pending',
            expiresAt,
            receiptUntil,
            cleanupAt: expiresAt,
            retention: definition.contract.retention,
          });
          await admissionStorage.commitTransition({
            instanceId: instance.id,
            updates: { status: 'running' },
            events: [
              {
                eventType: 'event_admitted',
                payload: { eventId: payload.eventId },
                timestamp: now,
              },
            ],
            now,
          });
          const committed = await trace('workflow.admission.commit', () =>
            tx.commit(),
          );
          if (committed.isErr())
            return { outcome: 'error', error: runtimeFailure(committed.error) };
          await trace('workflow.admission.pending-queue', () =>
            commitPendingQueueWork(joined.pendingQueueWork),
          );
          const instanceId = instance.id;
          await trace('workflow.admission.schedule-execution', () =>
            queue.scheduleExecution(
              instanceId,
              definition.name,
              definition.version,
              0,
            ),
          );
          return {
            outcome: 'ok',
            value: {
              status: 'accepted',
              instanceId: payload.instanceId,
              eventId: payload.eventId,
              created: !existing,
            },
          };
        } catch (cause) {
          return { outcome: 'error', error: runtimeFailure(cause) };
        }
      })();
      try {
        if (tx.isActive) {
          const rolledBack = await tx.rollback();
          if (rolledBack.isErr()) {
            options.logger.error('Workflow admission rollback failed', {
              error: rolledBack.error,
            });
            if (result.outcome !== 'error') {
              result = {
                outcome: 'error',
                error: runtimeFailure(rolledBack.error),
              };
            }
          }
        }
      } catch (rollbackError) {
        options.logger.error('Workflow admission rollback threw', {
          error: rollbackError,
        });
        if (result.outcome !== 'error') {
          result = { outcome: 'error', error: runtimeFailure(rollbackError) };
        }
      } finally {
        if (pendingQueueWorkStates.has(joined.pendingQueueWork)) {
          discardPendingQueueWork(joined.pendingQueueWork);
        }
      }
      return result;
    },
    start: async (payload) => {
      try {
        const definition = resolveDefinition(
          payload.workflowName,
          payload.workflowVersion,
        );
        if (definition === undefined) {
          return {
            outcome: 'error',
            error: WorkflowDefinitionNotFoundError.create(
              'Workflow definition is not installed in this cell',
              {
                workflowName: payload.workflowName,
                workflowVersion: payload.workflowVersion,
              },
            ),
          };
        }
        const value = await definition.start(
          runtime,
          payload.input,
          payload.options,
        );
        return value.isErr()
          ? { outcome: 'error', error: value.error }
          : { outcome: 'ok', value: value.value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
    emitEventToInstance: async (payload) => {
      try {
        const value = await runtime.emitEventToInstanceAndReport(payload);
        return value.isErr()
          ? { outcome: 'error', error: value.error }
          : { outcome: 'ok', value: value.value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
    getInstance: async (payload) => {
      try {
        const value = await runtime.getWorkflowInstance(payload.instanceId);
        return value.isErr()
          ? { outcome: 'error', error: value.error }
          : { outcome: 'ok', value: value.value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
    cancel: async (payload) => {
      try {
        const value = await runtime.cancelWorkflowInstance(payload);
        return { outcome: 'ok', value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
    nudgeSchedule: async (payload) => {
      const empty = {
        matchedInstances: 0,
        resumedInstances: 0,
        promotedInstances: 0,
        scheduledInstances: 0,
        failedInstances: 0,
      };
      if (
        options.schedules?.enabled.some(
          (config) => config.scheduleId === payload.scheduleId,
        ) !== true
      )
        return { outcome: 'ok', value: empty };
      try {
        // Token dispatch, not exact-instance dispatch: every nudge that finds
        // the scheduler listening is delivered, whatever came before it.
        const value = await runtime.emitEventAndReport({
          workflowName: workflowScheduleWorkflowName,
          eventName: workflowScheduleContract.events.nudge.name,
          token: workflowScheduleNudgeToken(payload.scheduleId),
          payload: { requestedAt: new Date().toISOString() },
        });
        return value.isErr()
          ? { outcome: 'error', error: value.error }
          : { outcome: 'ok', value: value.value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
    ensureSchedules: async () => {
      const schedules = options.schedules;
      if (schedules === undefined)
        return {
          outcome: 'ok',
          value: { started: [], running: [], stopped: [], retained: [] },
        };
      try {
        const value = await ensureWorkflowSchedules({
          runtime,
          definition: scheduleDefinition,
          enabled: schedules.enabled,
          disabled: schedules.disabled,
          retiredInstanceIds: schedules.retiredInstanceIds,
          retention: schedules.retention,
        });
        return { outcome: 'ok', value };
      } catch (error) {
        return { outcome: 'error', error: runtimeFailure(error) };
      }
    },
  };

  const dispatch = <TMethod extends keyof WorkflowWireRequests>(
    method: TMethod,
    payload: WorkflowWireRequests[TMethod],
  ): Promise<WorkflowWireResponses[TMethod]> => handlers[method](payload);

  const invoke = <TMethod extends keyof WorkflowWireRequests>(
    invocation: WorkflowCellInvocation<TMethod>,
  ): Promise<WorkflowWireResponses[TMethod]> =>
    dispatch<TMethod>(invocation.method, invocation.payload);

  return {
    runtime,
    joinTransaction,
    commitPendingQueueWork,
    discardPendingQueueWork,
    invoke,
  };
}
