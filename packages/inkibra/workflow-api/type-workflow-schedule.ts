import type { CellAddress, CellAddressError } from '@inkibra/cell';
import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { err, ok, Result } from 'neverthrow';
import type { tags } from 'typia/lib/module';
import type {
  WorkflowDefinitionCarrier,
  WorkflowEventToken,
  WorkflowInstance,
} from './type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import type {
  WorkflowCompletionFor,
  WorkflowInputFor,
  WorkflowValidationError,
} from './type-workflow-contract';
import {
  validateWorkflowScheduleFailurePolicy,
  workflowChildSettledSchema,
  workflowScheduleCompletionSchema,
  workflowScheduleInputSchema,
  workflowScheduleNudgeSchema,
  workflowScheduleSnapshotSchema,
} from './type-workflow-schedule.schemas';
import { getWorkflowExecution } from './registry';

/**
 * The completion of one scheduled run: whether it found work. A schedule
 * reads it to choose its next wait (idle runs back off, worked runs reset).
 */
export type ScheduledRun<Detail extends JsonValue = JsonValue> =
  { status: 'idle' } | { status: 'worked'; detail: Detail };

/** What a parent hears when a child it started reaches a terminal status. */
export type WorkflowChildSettled = {
  instanceId: WorkflowInstance<JsonValue>['id'];
  status: Extract<
    WorkflowInstance<JsonValue>['status'],
    'completed' | 'failed' | 'cancelled'
  >;
};

export type WorkflowScheduleId = string &
  tags.Pattern<'^[a-z0-9][a-z0-9-]*$'> &
  tags.MaxLength<64>;
/** Whole seconds, minutes, hours or days: `30s`, `5m`, `1h`, `1d`. */
export type WorkflowScheduleDuration = string &
  tags.Pattern<'^[1-9][0-9]*(s|m|h|d)$'>;
type WorkflowScheduleMs = number &
  tags.Type<'uint32'> &
  tags.Minimum<1000> &
  tags.Maximum<2592000000>;

export type WorkflowScheduleTiming =
  | {
      /** Idle runs double the interval up to `capMs`; worked runs reset it. */
      kind: 'adaptive';
      baseMs: WorkflowScheduleMs;
      capMs: WorkflowScheduleMs;
    }
  | {
      /** Runs at fixed times; idle/worked are recorded but do not move them. */
      kind: 'cron';
      cron: string & tags.MinLength<1>;
      timezone: string & tags.MinLength<1>;
    };

/**
 * How retry waits grow after the first (`retryAfter`): a multiplier applied
 * per retry (`2`: 15m, 30m, 1h, …), or the waits of the retries after the
 * first, the last repeating (`['30m', '1h']`: 15m, 30m, 1h, 1h, …).
 */
export type WorkflowScheduleBackoff =
  | (number & tags.Minimum<1>)
  | (WorkflowScheduleDuration[] & tags.MinItems<1> & tags.MaxItems<32>);

/** What a schedule does after a failed run. */
export type WorkflowScheduleFailurePolicy = {
  /** Wait before the first retry. */
  retryAfter: WorkflowScheduleDuration;
  /**
   * Retries of one scheduled run before waiting for the next scheduled run
   * (default: retry until the next scheduled run, or forever).
   */
  maxRetries?: number & tags.Type<'uint32'>;
  /** Growth of later retry waits (default: every retry waits `retryAfter`). */
  backoff?: WorkflowScheduleBackoff;
};

/** `WorkflowScheduleBackoff` with its durations parsed. */
export type WorkflowScheduleRetryBackoff =
  | { kind: 'multiplier'; factor: number & tags.Minimum<1> }
  | {
      kind: 'intervals';
      intervalsMs: WorkflowScheduleMs[] & tags.MinItems<1> & tags.MaxItems<32>;
    };

/** One schedule as the scheduler in its cell sees it. */
export type WorkflowScheduleConfig = {
  scheduleId: WorkflowScheduleId;
  workflowName: WorkflowInstance<JsonValue>['workflowName'];
  workflowVersion: WorkflowInstance<JsonValue>['version'];
  input: JsonValue;
  timing: WorkflowScheduleTiming;
  /** Wait after a failed run before the first retry. */
  retryAfterMs: WorkflowScheduleMs;
  /** Retries of one scheduled run; absent: no limit. */
  maxRetries?: number & tags.Type<'uint32'>;
  /** Growth of later retry waits; absent: each waits `retryAfterMs`. */
  retryBackoff?: WorkflowScheduleRetryBackoff;
  /** A run still going after this long is cancelled and counted as failed. */
  timeoutMs: WorkflowScheduleMs;
  /**
   * A nudge starts a run this long after it arrived (0: at once). Later
   * nudges never move that run back, so they batch into it.
   */
  nudgeDelayMs: number & tags.Type<'uint32'> & tags.Maximum<2592000000>;
};

/** A declared schedule: its config plus the definition it runs. */
export type WorkflowSchedule = WorkflowScheduleConfig & {
  readonly workflow: WorkflowDefinitionCarrier;
  readonly enabled: boolean;
};

/** Per-environment adjustment of a declared schedule. */
export type WorkflowScheduleOverride = {
  enabled?: boolean;
  base?: WorkflowScheduleDuration;
  cap?: WorkflowScheduleDuration;
  cron?: string & tags.MinLength<1>;
  timezone?: string & tags.MinLength<1>;
  retryAfter?: WorkflowScheduleDuration;
  maxRetries?: number & tags.Type<'uint32'>;
  backoff?: WorkflowScheduleBackoff;
  timeout?: WorkflowScheduleDuration;
  nudgeDelay?: WorkflowScheduleDuration;
};
export type WorkflowScheduleOverrides = Record<
  string,
  WorkflowScheduleOverride
>;

export const WorkflowScheduleError = defineError<
  'WORKFLOW_SCHEDULE',
  {
    scheduleId: string;
    reason:
      | 'invalid-duration'
      | 'invalid-interval'
      | 'invalid-timing'
      | 'invalid-failure-policy'
      | 'missing-placement'
      | 'invalid-placement';
  }
>('WORKFLOW_SCHEDULE').message<'Workflow schedule is invalid'>();
export type WorkflowScheduleError = ErrorDescriptorType<
  typeof WorkflowScheduleError
>;

type ScheduledWorkflow = WorkflowDefinitionCarrier & {
  readonly kind: 'function';
};

export type WorkflowScheduleOptions<W extends ScheduledWorkflow> = {
  id: WorkflowScheduleId;
  input: WorkflowInputFor<W['contract']>;
  onFailure: WorkflowScheduleFailurePolicy;
  /** Cancel a run still going after this long (default `1h`). */
  timeout?: WorkflowScheduleDuration;
  /** Run this long after the first of a burst of nudges (default: at once). */
  nudge?: { delay: WorkflowScheduleDuration };
} & (
  | {
      every: {
        base: WorkflowScheduleDuration;
        cap: WorkflowScheduleDuration;
      };
      cron?: never;
      timezone?: never;
    }
  | { cron: string & tags.MinLength<1>; timezone?: string; every?: never }
);

const durationUnits = {
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
} as const;
const maximumScheduleMs = 30 * 24 * 60 * 60 * 1000;

export function parseWorkflowScheduleDuration(
  scheduleId: string,
  duration: string,
): Result<WorkflowScheduleMs, WorkflowScheduleError> {
  const match = /^([1-9][0-9]*)(s|m|h|d)$/.exec(duration);
  const amount = match?.[1];
  const unit = match?.[2];
  if (
    amount === undefined ||
    (unit !== 's' && unit !== 'm' && unit !== 'h' && unit !== 'd')
  )
    return err(
      WorkflowScheduleError.create('Workflow schedule is invalid', {
        scheduleId: scheduleId,
        reason: 'invalid-duration',
      }),
    );
  const ms = Number.parseInt(amount, 10) * durationUnits[unit];
  return ms > maximumScheduleMs
    ? err(
        WorkflowScheduleError.create('Workflow schedule is invalid', {
          scheduleId: scheduleId,
          reason: 'invalid-duration',
        }),
      )
    : ok(ms);
}

function retryBackoff(
  scheduleId: string,
  backoff: WorkflowScheduleBackoff,
): Result<WorkflowScheduleRetryBackoff, WorkflowScheduleError> {
  if (typeof backoff === 'number')
    return ok({ kind: 'multiplier', factor: backoff });
  return Result.combine(
    backoff.map((duration) =>
      parseWorkflowScheduleDuration(scheduleId, duration),
    ),
  ).map((intervalsMs) => ({ kind: 'intervals' as const, intervalsMs }));
}

type WorkflowScheduleRetries = Pick<
  WorkflowScheduleConfig,
  'retryAfterMs' | 'maxRetries' | 'retryBackoff'
>;

/** Parses a failure policy; absent options stay absent. */
function failurePolicy(
  scheduleId: string,
  policy: WorkflowScheduleFailurePolicy,
): Result<WorkflowScheduleRetries, WorkflowScheduleError> {
  if (!validateWorkflowScheduleFailurePolicy(policy).success)
    return err(
      WorkflowScheduleError.create('Workflow schedule is invalid', {
        scheduleId,
        reason: 'invalid-failure-policy',
      }),
    );
  return parseWorkflowScheduleDuration(scheduleId, policy.retryAfter).andThen(
    (retryAfterMs) =>
      (policy.backoff === undefined
        ? ok(undefined)
        : retryBackoff(scheduleId, policy.backoff)
      ).map((backoff): WorkflowScheduleRetries => ({
        retryAfterMs,
        ...(policy.maxRetries === undefined
          ? {}
          : { maxRetries: policy.maxRetries }),
        ...(backoff === undefined ? {} : { retryBackoff: backoff }),
      })),
  );
}

function adaptive(
  scheduleId: string,
  base: string,
  cap: string,
): Result<WorkflowScheduleTiming, WorkflowScheduleError> {
  return parseWorkflowScheduleDuration(scheduleId, base).andThen((baseMs) =>
    parseWorkflowScheduleDuration(scheduleId, cap).andThen((capMs) =>
      capMs < baseMs
        ? err(
            WorkflowScheduleError.create('Workflow schedule is invalid', {
              scheduleId: scheduleId,
              reason: 'invalid-interval',
            }),
          )
        : ok({ kind: 'adaptive' as const, baseMs, capMs }),
    ),
  );
}

/**
 * Declares a recurring run of a function workflow whose completion is a
 * `ScheduledRun`. The scheduler in the workflow's cell starts one occurrence
 * at a time and chooses the next wait from its outcome.
 */
export function schedule<W extends ScheduledWorkflow>(
  workflow: W &
    (WorkflowCompletionFor<W['contract']> extends ScheduledRun
      ? unknown
      : never),
  options: WorkflowScheduleOptions<W>,
): Result<WorkflowSchedule, WorkflowScheduleError> {
  const timing =
    options.every === undefined
      ? ok<WorkflowScheduleTiming, WorkflowScheduleError>({
          kind: 'cron',
          cron: options.cron,
          timezone: options.timezone ?? 'UTC',
        })
      : adaptive(options.id, options.every.base, options.every.cap);
  return timing.andThen((selected) =>
    failurePolicy(options.id, options.onFailure).andThen((retries) =>
      parseWorkflowScheduleDuration(
        options.id,
        options.timeout ?? '1h',
      ).andThen((timeoutMs) =>
        (options.nudge === undefined
          ? ok(0)
          : parseWorkflowScheduleDuration(options.id, options.nudge.delay)
        ).map((nudgeDelayMs): WorkflowSchedule => ({
          scheduleId: options.id,
          workflow,
          workflowName: workflow.name,
          workflowVersion: workflow.version,
          input: options.input,
          timing: selected,
          ...retries,
          timeoutMs,
          nudgeDelayMs,
          enabled: true,
        })),
      ),
    ),
  );
}

/** Applies one environment's override; absent fields keep the declaration. */
export function applyWorkflowScheduleOverride(
  declared: WorkflowSchedule,
  override: WorkflowScheduleOverride | undefined,
): Result<WorkflowSchedule, WorkflowScheduleError> {
  if (override === undefined) return ok(declared);
  const id = declared.scheduleId;
  const timing: Result<WorkflowScheduleTiming, WorkflowScheduleError> =
    declared.timing.kind === 'adaptive'
      ? override.cron !== undefined || override.timezone !== undefined
        ? err(
            WorkflowScheduleError.create('Workflow schedule is invalid', {
              scheduleId: id,
              reason: 'invalid-timing',
            }),
          )
        : override.base === undefined && override.cap === undefined
          ? ok(declared.timing)
          : (override.base === undefined
              ? ok(declared.timing.baseMs)
              : parseWorkflowScheduleDuration(id, override.base)
            ).andThen((baseMs) =>
              (override.cap === undefined
                ? ok(
                    declared.timing.kind === 'adaptive'
                      ? declared.timing.capMs
                      : baseMs,
                  )
                : parseWorkflowScheduleDuration(id, override.cap)
              ).andThen((capMs) =>
                capMs < baseMs
                  ? err(
                      WorkflowScheduleError.create(
                        'Workflow schedule is invalid',
                        {
                          scheduleId: id,
                          reason: 'invalid-interval',
                        },
                      ),
                    )
                  : ok({ kind: 'adaptive' as const, baseMs, capMs }),
              ),
            )
      : override.base !== undefined || override.cap !== undefined
        ? err(
            WorkflowScheduleError.create('Workflow schedule is invalid', {
              scheduleId: id,
              reason: 'invalid-timing',
            }),
          )
        : ok({
            kind: 'cron',
            cron: override.cron ?? declared.timing.cron,
            timezone: override.timezone ?? declared.timing.timezone,
          });
  const overriddenBackoff: Result<
    WorkflowScheduleRetryBackoff | undefined,
    WorkflowScheduleError
  > =
    override.backoff === undefined
      ? ok(declared.retryBackoff)
      : retryBackoff(id, override.backoff);
  return timing.andThen((selected) =>
    (override.retryAfter === undefined
      ? ok(declared.retryAfterMs)
      : parseWorkflowScheduleDuration(id, override.retryAfter)
    ).andThen((retryAfterMs) =>
      overriddenBackoff.andThen((backoff) =>
        (override.timeout === undefined
          ? ok(declared.timeoutMs)
          : parseWorkflowScheduleDuration(id, override.timeout)
        ).andThen((timeoutMs) =>
          (override.nudgeDelay === undefined
            ? ok(declared.nudgeDelayMs)
            : parseWorkflowScheduleDuration(id, override.nudgeDelay)
          ).map((nudgeDelayMs) => {
            const maxRetries = override.maxRetries ?? declared.maxRetries;
            return {
              ...declared,
              timing: selected,
              retryAfterMs,
              ...(maxRetries === undefined ? {} : { maxRetries }),
              ...(backoff === undefined ? {} : { retryBackoff: backoff }),
              timeoutMs,
              nudgeDelayMs,
              enabled: override.enabled ?? declared.enabled,
            };
          }),
        ),
      ),
    ),
  );
}

/** The cell a schedule (and every occurrence it starts) lives in. */
export function workflowScheduleAddress(
  declared: WorkflowSchedule,
): Result<CellAddress, WorkflowScheduleError | CellAddressError> {
  const execution = getWorkflowExecution(declared.workflow);
  if (execution.kind !== 'function' || execution.placement === undefined)
    return err(
      WorkflowScheduleError.create('Workflow schedule is invalid', {
        scheduleId: declared.scheduleId,
        reason: 'missing-placement',
      }),
    );
  return execution.placement(declared.input).mapErr((cause) =>
    cause.code === 'WORKFLOW_VALIDATION'
      ? WorkflowScheduleError.create('Workflow schedule is invalid', {
          scheduleId: declared.scheduleId,
          reason: 'invalid-placement',
        })
      : cause,
  );
}

export function toWorkflowScheduleConfig(
  declared: WorkflowSchedule,
): WorkflowScheduleConfig {
  return {
    scheduleId: declared.scheduleId,
    workflowName: declared.workflowName,
    workflowVersion: declared.workflowVersion,
    input: declared.input,
    timing: declared.timing,
    retryAfterMs: declared.retryAfterMs,
    ...(declared.maxRetries === undefined
      ? {}
      : { maxRetries: declared.maxRetries }),
    ...(declared.retryBackoff === undefined
      ? {}
      : { retryBackoff: declared.retryBackoff }),
    timeoutMs: declared.timeoutMs,
    nudgeDelayMs: declared.nudgeDelayMs,
  };
}

// The scheduler itself: one stage workflow instance per schedule, living in
// the cell of the workflow it runs. Its implementation is host-owned
// (`@inkibra/workflow-runtime`); its identity is shared so clients can nudge.

export const workflowScheduleWorkflowName = 'workflow-schedule';
export const workflowScheduleWorkflowVersion = '1';
export const workflowScheduleInstanceIdPrefix = 'workflow-schedule:';

export type WorkflowScheduleInput = {
  scheduleId: WorkflowScheduleId;
  /** Distinguishes occurrence ids of a schedule restarted after it ended. */
  generation: string & tags.Pattern<'^[a-z0-9]+$'> & tags.MaxLength<16>;
};

export type WorkflowScheduleOutcome = 'idle' | 'worked' | 'failed';

export type WorkflowScheduleSnapshot = WorkflowScheduleInput & {
  occurrence: number & tags.Type<'uint32'>;
  /** Current adaptive interval; unused by cron timing. */
  intervalMs: number & tags.Type<'uint32'>;
  /**
   * The next run retries a failed one: this retry's number within the
   * current scheduled run (1 for the first). Absent: the next run is a
   * scheduled one.
   */
  retry?: number & tags.Type<'uint32'> & tags.Minimum<1>;
  /** When the next occurrence starts. */
  dueAt: string & tags.Format<'date-time'>;
  /**
   * When the first nudge not yet served arrived; the next run starts no later
   * than this plus `nudgeDelayMs`, and with the base interval.
   */
  nudgedAt?: string & tags.Format<'date-time'>;
  last?: {
    occurrence: number & tags.Type<'uint32'>;
    instanceId: WorkflowInstance<JsonValue>['id'];
    outcome: WorkflowScheduleOutcome;
    settledAt: string & tags.Format<'date-time'>;
  };
};

export type WorkflowScheduleCompletion = {
  status: 'removed';
  scheduleId: WorkflowScheduleId;
};

export type WorkflowScheduleNudge = {
  requestedAt: string & tags.Format<'date-time'>;
};

export type WorkflowScheduleEnsureResult = {
  started: WorkflowScheduleId[];
  running: WorkflowScheduleId[];
  /** Live instances this ensure cancelled. */
  stopped: WorkflowInstance<JsonValue>['id'][];
  /** Retired instances already terminal, now given a retention deadline. */
  retained: WorkflowInstance<JsonValue>['id'][];
};

export function workflowScheduleInstanceId(
  scheduleId: WorkflowScheduleId,
): `workflow-schedule:${string}` {
  return `workflow-schedule:${scheduleId}`;
}

/** Wakes a waiting scheduler to re-read its (possibly changed) cadence. */
export function workflowScheduleReconfiguredToken(
  scheduleId: WorkflowScheduleId,
): WorkflowEventToken {
  return `workflow-schedule:${scheduleId}:reconfigured`;
}

export function workflowScheduleNudgeToken(
  scheduleId: WorkflowScheduleId,
): WorkflowEventToken {
  return `workflow-schedule:${scheduleId}:nudge`;
}

/** Occurrence `n` of a schedule: `<scheduleId>:<generation>.<n>`. */
export function workflowScheduleOccurrenceInstanceId(
  snapshot: Pick<
    WorkflowScheduleSnapshot,
    'scheduleId' | 'generation' | 'occurrence'
  >,
): `${string}:${string}` {
  return `${snapshot.scheduleId}:${snapshot.generation}.${snapshot.occurrence}`;
}

/** Every occurrence of `scheduleId` has an instance id with this prefix. */
export function workflowScheduleOccurrencePrefix(
  scheduleId: WorkflowScheduleId,
): `${string}:` {
  return `${scheduleId}:`;
}

export const workflowScheduleContract = {
  name: workflowScheduleWorkflowName,
  version: workflowScheduleWorkflowVersion,
  input: workflowScheduleInputSchema,
  snapshot: workflowScheduleSnapshotSchema,
  history: 'current-stage',
  events: {
    nudge: { name: 'nudge', schema: workflowScheduleNudgeSchema },
    reconfigured: {
      name: 'reconfigured',
      schema: workflowScheduleNudgeSchema,
    },
    occurrenceSettled: {
      name: 'occurrenceSettled',
      schema: workflowChildSettledSchema,
    },
  },
  outputs: {},
  completion: workflowScheduleCompletionSchema,
} as const;

export type WorkflowSchedulePlacementError =
  WorkflowValidationError | CellAddressError;
