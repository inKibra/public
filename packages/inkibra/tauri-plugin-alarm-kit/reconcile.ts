import { err, ok, type Result } from 'neverthrow';
import {
  type AlarmId,
  type AlarmSpec,
  alarmSpecFingerprint,
  type ScheduledAlarm,
} from './alarm-spec';
import type { AlarmKitClient, AlarmKitError } from './alarm-kit-client';

export type AlarmReconcilePlan = {
  /** Desired alarms AlarmKit does not hold. */
  readonly schedule: readonly AlarmSpec[];
  /** Desired alarms AlarmKit holds with a different (or unknown) fingerprint. */
  readonly replace: readonly AlarmSpec[];
  /** Alarms AlarmKit holds that are no longer desired or retained. */
  readonly cancel: readonly AlarmId[];
  readonly unchanged: readonly AlarmId[];
  /** Retained alarms AlarmKit still holds, left exactly as they are. */
  readonly retained: readonly AlarmId[];
};

export type AlarmReconcileOptions = {
  /**
   * Alarms the caller still wants but must not (re)schedule, e.g. a one-off
   * whose fire time has passed while it may still be ringing, snoozed or
   * counting down. Held ones are left untouched; absent ones stay absent.
   */
  readonly retain?: readonly AlarmId[];
};

/**
 * Pure diff between the desired alarm set and the alarms AlarmKit holds.
 * The desired set is authoritative: every held alarm outside it (and outside
 * `retain`) is cancelled.
 */
export function planAlarmReconcile(
  desired: readonly AlarmSpec[],
  current: readonly ScheduledAlarm[],
  options: AlarmReconcileOptions = {},
): AlarmReconcilePlan {
  const held = new Map(current.map((alarm) => [alarm.id, alarm]));
  const desiredIds = new Set(desired.map((spec) => spec.id));
  const retainIds = new Set(
    (options.retain ?? []).filter((id) => !desiredIds.has(id)),
  );
  const schedule: AlarmSpec[] = [];
  const replace: AlarmSpec[] = [];
  const unchanged: AlarmId[] = [];
  for (const spec of desired) {
    const existing = held.get(spec.id);
    if (existing === undefined) schedule.push(spec);
    else if (existing.fingerprint === alarmSpecFingerprint(spec))
      unchanged.push(spec.id);
    else replace.push(spec);
  }
  const heldIds = current.map((alarm) => alarm.id);
  const cancel = heldIds.filter(
    (id) => !desiredIds.has(id) && !retainIds.has(id),
  );
  const retained = heldIds.filter((id) => retainIds.has(id));
  return { schedule, replace, cancel, unchanged, retained };
}

export type AlarmReconcileOutcome =
  | {
      readonly id: AlarmId;
      readonly action:
        'unchanged' | 'retained' | 'scheduled' | 'replaced' | 'cancelled';
    }
  | {
      readonly id: AlarmId;
      readonly action: 'failed';
      readonly operation: 'schedule' | 'replace' | 'cancel';
      readonly error: AlarmKitError;
    };

/** What a reconcile does to the device: an `AlarmKitClient`'s, or a test's. */
export type AlarmKitOperations = Pick<
  AlarmKitClient,
  'listAlarms' | 'scheduleAlarm' | 'cancelAlarm'
>;

/**
 * Brings AlarmKit to exactly `desired`. Fails as a whole only when the current
 * alarms cannot be listed or `desired` repeats an id; individual schedule and
 * cancel failures are reported per alarm and do not stop the others.
 */
export async function reconcileAlarms(
  desired: readonly AlarmSpec[],
  operations: AlarmKitOperations,
  options: AlarmReconcileOptions = {},
): Promise<Result<readonly AlarmReconcileOutcome[], AlarmKitError>> {
  if (new Set(desired.map((spec) => spec.id)).size !== desired.length) {
    return err({
      code: 'invalidSpec',
      message: 'The alarm specification is invalid.',
      data: undefined,
    });
  }
  const current = await operations.listAlarms();
  if (current.isErr()) return err(current.error);
  const plan = planAlarmReconcile(desired, current.value, options);
  const outcomes: AlarmReconcileOutcome[] = [
    ...plan.unchanged.map((id) => ({ id, action: 'unchanged' as const })),
    ...plan.retained.map((id) => ({ id, action: 'retained' as const })),
  ];
  for (const id of plan.cancel) {
    const cancelled = await operations.cancelAlarm(id);
    outcomes.push(
      cancelled.isOk()
        ? { id, action: 'cancelled' }
        : { id, action: 'failed', operation: 'cancel', error: cancelled.error },
    );
  }
  for (const [operation, specs] of [
    ['schedule', plan.schedule],
    ['replace', plan.replace],
  ] as const) {
    for (const spec of specs) {
      const scheduled = await operations.scheduleAlarm(spec);
      outcomes.push(
        scheduled.isOk()
          ? {
              id: spec.id,
              action: operation === 'schedule' ? 'scheduled' : 'replaced',
            }
          : {
              id: spec.id,
              action: 'failed',
              operation,
              error: scheduled.error,
            },
      );
    }
  }
  return ok(outcomes);
}
