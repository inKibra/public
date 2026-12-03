import {
  complete,
  defineWorkflow,
  sleep,
  sleepUntil,
  transition,
  validateScheduledRun,
  waitFor,
  workflowScheduleContract,
  workflowScheduleInstanceId,
  workflowScheduleNudgeToken,
  workflowScheduleOccurrenceInstanceId,
  workflowScheduleReconfiguredToken,
  workflowScheduleWorkflowName,
  WorkflowScheduleError,
  type CompleteWorkflowRuntime,
  type StageWorkflowDefinition,
  type WorkflowInstance,
  type WorkflowRetentionPolicy,
  type WorkflowScheduleConfig,
  type WorkflowScheduleEnsureResult,
  type WorkflowScheduleOutcome,
  type WorkflowScheduleSnapshot,
} from '@inkibra/workflow-api';
import { type JsonValue } from '@inkibra/api-base/json-value';
import { workflowScheduleSnapshotSchema } from '@inkibra/workflow-api/type-workflow-schedule.schemas';
import { parseExpression } from 'cron-parser';
import { err, ok, type Result } from 'neverthrow';

/**
 * While an occurrence runs the scheduler waits for its settlement, re-reading
 * the child at this interval in case a notification was lost.
 */
const occurrenceGuardMs = 15 * 60 * 1000;

/** Retention for scheduler instances when the host does not choose one. */
export const defaultWorkflowScheduleRetention: WorkflowRetentionPolicy = {
  historyMs: 24 * 60 * 60 * 1000,
  receiptMs: 7 * 24 * 60 * 60 * 1000,
  failedMs: 7 * 24 * 60 * 60 * 1000,
  pendingEventMs: 24 * 60 * 60 * 1000,
};

type WorkflowScheduleContract = typeof workflowScheduleContract & {
  retention: WorkflowRetentionPolicy;
};
export type WorkflowScheduleDefinition =
  StageWorkflowDefinition<WorkflowScheduleContract>;

export type CreateWorkflowScheduleOptions = {
  /** The schedules declared for this cell; an undeclared schedule ends. */
  readonly declared: ReadonlyMap<
    WorkflowScheduleConfig['scheduleId'],
    WorkflowScheduleConfig
  >;
  readonly retention: WorkflowRetentionPolicy;
};

/** The first start time of a cron schedule strictly after `after`. */
export function nextCronOccurrence(
  timing: Extract<WorkflowScheduleConfig['timing'], { kind: 'cron' }>,
  after: Date,
): Date {
  return parseExpression(timing.cron, {
    currentDate: after,
    tz: timing.timezone,
  })
    .next()
    .toDate();
}

/** Rejects a cron expression or timezone the scheduler could not follow. */
export function checkWorkflowScheduleTiming(
  config: Pick<WorkflowScheduleConfig, 'scheduleId' | 'timing'>,
): Result<void, WorkflowScheduleError> {
  if (config.timing.kind === 'adaptive') return ok(undefined);
  try {
    nextCronOccurrence(config.timing, new Date());
    return ok(undefined);
  } catch {
    return err(
      WorkflowScheduleError.create('Workflow schedule is invalid', {
        scheduleId: config.scheduleId,
        reason: 'invalid-timing',
      }),
    );
  }
}

/**
 * The next start of a waiting schedule under its current config: never later
 * than the stored due time, brought forward when the cadence shrank, and no
 * later than `nudgeDelayMs` after an unserved nudge.
 */
export function boundedScheduleDueAt(
  config: WorkflowScheduleConfig,
  snapshot: WorkflowScheduleSnapshot,
): Date {
  const dueAt = new Date(snapshot.dueAt);
  const nudgedDueAt =
    snapshot.nudgedAt === undefined
      ? dueAt
      : new Date(Date.parse(snapshot.nudgedAt) + config.nudgeDelayMs);
  const stored = nudgedDueAt < dueAt ? nudgedDueAt : dueAt;
  const last = snapshot.last;
  if (last === undefined) return stored;
  const settledAt = new Date(last.settledAt);
  const timing = config.timing;
  const cadence = () =>
    timing.kind === 'adaptive'
      ? new Date(
          settledAt.getTime() +
            Math.min(
              Math.max(snapshot.intervalMs, timing.baseMs),
              timing.capMs,
            ),
        )
      : nextCronOccurrence(timing, settledAt);
  const retryAfter = (waitMs: number) => new Date(settledAt.getTime() + waitMs);
  // After a failure the next run is a retry (`retry`) or the scheduled run
  // (retries spent, or a cron retry that would pass the next cron time). An
  // occurrence whose start threw is retried as is, after `retryAfterMs`. An
  // adaptive snapshot saved before retry counting has no `retry`; without
  // `maxRetries` its next run is still the retry it was then.
  const bound =
    last.outcome !== 'failed'
      ? cadence()
      : last.occurrence === snapshot.occurrence
        ? retryAfter(config.retryAfterMs)
        : snapshot.retry !== undefined
          ? retryAfter(workflowScheduleRetryWaitMs(config, snapshot.retry))
          : timing.kind === 'adaptive' && config.maxRetries === undefined
            ? retryAfter(config.retryAfterMs)
            : cadence();
  return bound < stored ? bound : stored;
}

/** Longest retry wait a multiplier can reach (the longest schedule duration). */
const maximumRetryWaitMs = 30 * 24 * 60 * 60 * 1000;

/**
 * The wait before retry `retry` (1 for the first) of a failed scheduled run:
 * `retryAfterMs`, grown by the backoff for later retries.
 */
export function workflowScheduleRetryWaitMs(
  config: Pick<WorkflowScheduleConfig, 'retryAfterMs' | 'retryBackoff'>,
  retry: number,
): number {
  const backoff = config.retryBackoff;
  if (backoff === undefined || retry <= 1) return config.retryAfterMs;
  if (backoff.kind === 'intervals')
    return (
      backoff.intervalsMs[
        Math.min(retry - 2, backoff.intervalsMs.length - 1)
      ] ?? config.retryAfterMs
    );
  return Math.min(
    Math.round(config.retryAfterMs * backoff.factor ** (retry - 1)),
    maximumRetryWaitMs,
  );
}

/**
 * The wait chosen after an occurrence settles. Adaptive schedules double the
 * interval after an idle run (up to the cap) and reset it after work; cron
 * schedules keep their times. A failed run is retried after
 * `workflowScheduleRetryWaitMs` while it has retries left (`maxRetries`), and
 * a retry never passes the next cron time; otherwise the next run is the
 * scheduled one, and the retry count starts again. A nudge during the run can
 * only bring the next start forward (see `boundedScheduleDueAt`).
 */
export function nextScheduleWait(
  config: WorkflowScheduleConfig,
  previous: Pick<WorkflowScheduleSnapshot, 'intervalMs' | 'retry'>,
  outcome: WorkflowScheduleOutcome,
  now: Date,
): { intervalMs: number; dueAt: Date; retry?: number } {
  const timing = config.timing;
  const retry = (previous.retry ?? 0) + 1;
  const retryAt =
    outcome === 'failed' &&
    (config.maxRetries === undefined || retry <= config.maxRetries)
      ? new Date(now.getTime() + workflowScheduleRetryWaitMs(config, retry))
      : undefined;
  if (timing.kind === 'adaptive') {
    const current = Math.min(
      Math.max(previous.intervalMs, timing.baseMs),
      timing.capMs,
    );
    const intervalMs =
      outcome === 'worked'
        ? timing.baseMs
        : outcome === 'idle'
          ? Math.min(current * 2, timing.capMs)
          : current;
    return retryAt === undefined
      ? { intervalMs, dueAt: new Date(now.getTime() + intervalMs) }
      : { intervalMs, dueAt: retryAt, retry };
  }
  const nextTime = nextCronOccurrence(timing, now);
  return retryAt !== undefined && retryAt < nextTime
    ? { intervalMs: 0, dueAt: retryAt, retry }
    : { intervalMs: 0, dueAt: nextTime };
}

function settledOutcome(
  child: WorkflowInstance<JsonValue>,
): WorkflowScheduleOutcome | undefined {
  switch (child.status) {
    case 'running':
    case 'waiting':
      return undefined;
    case 'failed':
    case 'cancelled':
      return 'failed';
    case 'completed': {
      const run = validateScheduledRun(child.snapshot);
      return run.success ? run.data.status : 'failed';
    }
  }
}

/**
 * The scheduler: one `current-stage` stage instance per schedule. It waits
 * until the next occurrence is due (or `nudgeDelayMs` after the first unserved
 * nudge), starts that occurrence in this cell, waits for it to settle, and
 * chooses the next wait from its outcome. Occurrences never overlap.
 */
export function createWorkflowScheduleWorkflow(
  options: CreateWorkflowScheduleOptions,
): WorkflowScheduleDefinition {
  const declared = (snapshot: Pick<WorkflowScheduleSnapshot, 'scheduleId'>) =>
    options.declared.get(snapshot.scheduleId);
  const removed = (snapshot: WorkflowScheduleSnapshot) =>
    ok(
      complete({
        result: { status: 'removed' as const, scheduleId: snapshot.scheduleId },
      }),
    );
  return defineWorkflow(
    { ...workflowScheduleContract, retention: options.retention },
    {
      initialize: (input) => ({
        ...input,
        occurrence: 0,
        intervalMs: 0,
        dueAt: new Date(0).toISOString(),
      }),
      events: {
        nudge: (snapshot) => workflowScheduleNudgeToken(snapshot.scheduleId),
        reconfigured: (snapshot) =>
          workflowScheduleReconfiguredToken(snapshot.scheduleId),
        occurrenceSettled: (snapshot) =>
          `workflow-schedule:${snapshot.scheduleId}:settled:${workflowScheduleOccurrenceInstanceId(snapshot)}`,
      },
      stages: {
        start: {
          execute: async (snapshot) => {
            const config = declared(snapshot);
            if (config === undefined) return removed(snapshot);
            const now = new Date();
            return ok(
              transition({
                snapshot: {
                  ...snapshot,
                  intervalMs:
                    config.timing.kind === 'adaptive'
                      ? config.timing.baseMs
                      : 0,
                  dueAt: (config.timing.kind === 'adaptive'
                    ? now
                    : nextCronOccurrence(config.timing, now)
                  ).toISOString(),
                },
                next: 'waiting',
              }),
            );
          },
        },
        waiting: {
          execute: async (snapshot, context) => {
            const config = declared(snapshot);
            if (config === undefined) return removed(snapshot);
            const nudge = context.events.nudge.received().length > 0;
            const reconfigured =
              context.events.reconfigured.received().length > 0;
            // The first unserved nudge sets the time; later ones batch into it.
            const nudgedAt =
              snapshot.nudgedAt ??
              (nudge ? new Date().toISOString() : undefined);
            const waiting =
              nudgedAt === undefined ? snapshot : { ...snapshot, nudgedAt };
            const dueAt = boundedScheduleDueAt(config, waiting).toISOString();
            // Starting the run serves the nudge: it runs at the base interval.
            const { nudgedAt: served, ...unnudged } = waiting;
            const running = {
              ...unnudged,
              dueAt,
              intervalMs:
                served !== undefined && config.timing.kind === 'adaptive'
                  ? config.timing.baseMs
                  : snapshot.intervalMs,
            };
            if (Date.parse(dueAt) <= Date.now())
              return ok(transition({ snapshot: running, next: 'run' }));
            if (nudge || reconfigured)
              return ok(
                transition({
                  snapshot: { ...waiting, dueAt },
                  next: 'waiting',
                }),
              );
            return ok(
              waitFor.any(
                [
                  context.events.nudge.token(snapshot).token,
                  context.events.reconfigured.token(snapshot).token,
                ],
                {
                  snapshot: waiting,
                  // A timeout keeps the waiting snapshot: with a nudge to
                  // serve, come back here on the way into the run.
                  timeout: sleepUntil(dueAt, {
                    snapshot: waiting,
                    next: nudgedAt === undefined ? 'run' : 'waiting',
                  }),
                },
              ),
            );
          },
        },
        run: {
          execute: async (snapshot, context) => {
            const instanceId = workflowScheduleOccurrenceInstanceId(snapshot);
            const config = declared(snapshot);
            if (config === undefined) {
              // Ending the schedule ends its run too, so a later schedule
              // under this id never overlaps it.
              await context.cancelWorkflow(instanceId, 'Schedule removed');
              return removed(snapshot);
            }
            const settledToken =
              context.events.occurrenceSettled.token(snapshot);
            // A nudge during the run: the next one starts `nudgeDelayMs`
            // after it at the latest (applied by the waiting stage).
            const nudgedAt =
              snapshot.nudgedAt ??
              (context.events.nudge.received().length > 0
                ? new Date().toISOString()
                : undefined);
            const nudged =
              nudgedAt === undefined ? snapshot : { ...snapshot, nudgedAt };
            let outcome: WorkflowScheduleOutcome | undefined;
            let child: WorkflowInstance<JsonValue> | undefined;
            try {
              const started = await context.startWorkflow({
                workflowName: config.workflowName,
                workflowVersion: config.workflowVersion,
                input: config.input,
                instanceId,
                notify: settledToken,
              });
              if (started.isErr()) outcome = 'failed';
              else {
                child = started.value;
                outcome = settledOutcome(child);
              }
              if (child !== undefined && outcome === undefined) {
                const superseded =
                  child.version !== config.workflowVersion &&
                  !context.isWorkflowInstalled(
                    child.workflowName,
                    child.version,
                  );
                const overdue =
                  Date.now() - Date.parse(child.created) > config.timeoutMs;
                // A run left by a deploy that removed its version cannot
                // finish; a run past its timeout must not hold the schedule.
                if (superseded || overdue) {
                  await context.cancelWorkflow(
                    instanceId,
                    superseded
                      ? `Superseded by ${config.workflowName}@${config.workflowVersion}`
                      : 'Scheduled run exceeded its timeout',
                  );
                  outcome = 'failed';
                }
              }
            } catch {
              // Never end the schedule on a throw. A failed cancel leaves the
              // run live: keep waiting on it. A failed start may still have
              // saved the run: retry the same occurrence id after
              // `retryAfter`, which finds that run rather than overlapping it.
              if (child === undefined)
                return ok(
                  transition({
                    snapshot: {
                      ...nudged,
                      dueAt: new Date(
                        Date.now() + config.retryAfterMs,
                      ).toISOString(),
                      // Keeps the waiting stage's bound at `retryAfter`.
                      last: {
                        occurrence: snapshot.occurrence,
                        instanceId,
                        outcome: 'failed',
                        settledAt: new Date().toISOString(),
                      },
                    },
                    next: 'waiting',
                  }),
                );
              outcome = undefined;
            }
            if (outcome === undefined) {
              const deadline =
                child === undefined
                  ? occurrenceGuardMs
                  : Date.parse(child.created) + config.timeoutMs - Date.now();
              return ok(
                waitFor.any(
                  [
                    settledToken.token,
                    context.events.nudge.token(snapshot).token,
                    context.events.reconfigured.token(snapshot).token,
                  ],
                  {
                    snapshot: nudged,
                    timeout: sleep(
                      Math.max(
                        1000,
                        Math.min(occurrenceGuardMs, deadline + 1000),
                      ),
                      { snapshot: nudged, next: 'run' },
                    ),
                  },
                ),
              );
            }
            const now = new Date();
            const next = nextScheduleWait(config, snapshot, outcome, now);
            const { retry: _settledRetry, ...settled } = nudged;
            return ok(
              transition({
                snapshot: {
                  ...settled,
                  ...(next.retry === undefined ? {} : { retry: next.retry }),
                  occurrence: snapshot.occurrence + 1,
                  intervalMs: next.intervalMs,
                  dueAt: next.dueAt.toISOString(),
                  last: {
                    occurrence: snapshot.occurrence,
                    instanceId,
                    outcome,
                    settledAt: now.toISOString(),
                  },
                },
                next: 'waiting',
              }),
            );
          },
        },
      },
    },
  );
}

/**
 * Brings a cell's scheduler instances in line with its declared schedules:
 * starts (or restarts) each enabled one, stops disabled ones, and cancels
 * retired instance ids (such as replaced long-running loops). Idempotent.
 */
export async function ensureWorkflowSchedules(params: {
  runtime: CompleteWorkflowRuntime;
  definition: WorkflowScheduleDefinition;
  enabled: readonly WorkflowScheduleConfig[];
  disabled: readonly WorkflowScheduleConfig['scheduleId'][];
  retiredInstanceIds: readonly WorkflowInstance<JsonValue>['id'][];
  /** Lets retention remove retired instances whose definitions are gone. */
  retention: WorkflowRetentionPolicy;
}): Promise<WorkflowScheduleEnsureResult> {
  const result: WorkflowScheduleEnsureResult = {
    started: [],
    running: [],
    stopped: [],
    retained: [],
  };
  for (const config of params.enabled) {
    const instanceId = workflowScheduleInstanceId(config.scheduleId);
    const existing = await params.runtime.getWorkflowInstance(instanceId);
    if (existing.isErr()) throw existing.error;
    const current = existing.value;
    if (
      current !== null &&
      current.status !== 'completed' &&
      current.status !== 'failed' &&
      current.status !== 'cancelled'
    ) {
      // A waiting scheduler re-reads its cadence, which this deploy may change.
      const woken = await params.runtime.emitEventAndReport({
        workflowName: workflowScheduleWorkflowName,
        eventName: workflowScheduleContract.events.reconfigured.name,
        token: workflowScheduleReconfiguredToken(config.scheduleId),
        payload: { requestedAt: new Date().toISOString() },
      });
      if (woken.isErr()) throw woken.error;
      result.running.push(config.scheduleId);
      continue;
    }
    const started = await params.definition.start(
      params.runtime,
      {
        scheduleId: config.scheduleId,
        generation: Date.now().toString(36),
      },
      current === null ? { instanceId } : { instanceId, restartTerminal: true },
    );
    if (started.isErr()) throw started.error;
    result.started.push(config.scheduleId);
  }
  for (const scheduleId of params.disabled) {
    // Stop the disabled schedule's run along with it, so re-enabling it
    // later can never overlap that run.
    const scheduler = await params.runtime.getWorkflowInstance(
      workflowScheduleInstanceId(scheduleId),
    );
    if (scheduler.isErr()) throw scheduler.error;
    const snapshot = workflowScheduleSnapshotSchema.validate(
      scheduler.value?.snapshot,
    );
    if (
      snapshot.success &&
      scheduler.value?.status !== 'completed' &&
      scheduler.value?.status !== 'failed' &&
      scheduler.value?.status !== 'cancelled'
    )
      await params.runtime.cancelWorkflowInstance({
        instanceId: workflowScheduleOccurrenceInstanceId(snapshot.data),
        reason: 'Workflow schedule is not enabled here',
        retention: params.retention,
      });
  }
  for (const instanceId of [
    ...params.disabled.map(workflowScheduleInstanceId),
    ...params.retiredInstanceIds,
  ]) {
    const retired = await params.runtime.retireWorkflowInstance({
      instanceId,
      reason: 'Workflow schedule is not enabled here',
      retention: params.retention,
    });
    if (retired === 'cancelled') result.stopped.push(instanceId);
    if (retired === 'retained') result.retained.push(instanceId);
  }
  return result;
}
