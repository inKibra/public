import { expect, test } from 'bun:test';
import { err, ok } from 'neverthrow';
import {
  type AlarmSpec,
  alarmSpecFingerprint,
  type ScheduledAlarm,
} from './alarm-spec';
import {
  type AlarmKitOperations,
  planAlarmReconcile,
  reconcileAlarms,
} from './reconcile';
import type { AlarmKitError } from './alarm-kit-client';

const ids = {
  kept: '11111111-1111-4111-8111-111111111111',
  changed: '22222222-2222-4222-8222-222222222222',
  added: '33333333-3333-4333-8333-333333333333',
  stale: '44444444-4444-4444-8444-444444444444',
  restored: '55555555-5555-4555-8555-555555555555',
} as const;

function spec(id: string, title = 'Train'): AlarmSpec {
  return {
    id,
    kind: 'alert',
    title,
    stopLabel: 'Stop',
    schedule: { type: 'fixed', at: '2030-01-02T07:00:00.000Z' },
  };
}

const desired = [
  spec(ids.kept),
  spec(ids.changed, 'Train harder'),
  spec(ids.added),
  spec(ids.restored),
];
const held: ScheduledAlarm[] = [
  {
    id: ids.kept,
    state: 'scheduled',
    fingerprint: alarmSpecFingerprint(spec(ids.kept)),
  },
  {
    id: ids.changed,
    state: 'scheduled',
    fingerprint: alarmSpecFingerprint(spec(ids.changed)),
  },
  { id: ids.stale, state: 'scheduled', fingerprint: 'old' },
  // Held without bookkeeping: replaced, because its presentation is unknown.
  { id: ids.restored, state: 'scheduled' },
];

test('plan schedules missing, replaces changed or unknown, cancels extras', () => {
  expect(planAlarmReconcile(desired, held)).toEqual({
    schedule: [spec(ids.added)],
    replace: [spec(ids.changed, 'Train harder'), spec(ids.restored)],
    cancel: [ids.stale],
    unchanged: [ids.kept],
    retained: [],
  });
});

test('retained alarms are neither scheduled nor cancelled', () => {
  const plan = planAlarmReconcile([spec(ids.kept)], held, {
    retain: [ids.stale, ids.added],
  });
  expect(plan.retained).toEqual([ids.stale]);
  expect(plan.cancel).toEqual([ids.changed, ids.restored]);
  expect(plan.schedule).toEqual([]);
});

test('an empty device (fresh install) schedules the whole desired set', () => {
  const plan = planAlarmReconcile(desired, []);
  expect(plan.schedule).toEqual(desired);
  expect(plan.cancel).toEqual([]);
});

const failure: AlarmKitError = {
  code: 'nativeFailure',
  message: 'The native alarm command failed.',
  data: undefined,
};

test('reconcile applies the plan and reports per-alarm failures', async () => {
  const calls: string[] = [];
  const operations: AlarmKitOperations = {
    listAlarms: async () => ok(held),
    cancelAlarm: async (id) => {
      calls.push(`cancel ${id}`);
      return ok(id);
    },
    scheduleAlarm: async (alarm) => {
      calls.push(`schedule ${alarm.id}`);
      return alarm.id === ids.restored ? err(failure) : ok(alarm.id);
    },
  };

  const result = await reconcileAlarms(desired, operations);

  expect(calls).toEqual([
    `cancel ${ids.stale}`,
    `schedule ${ids.added}`,
    `schedule ${ids.changed}`,
    `schedule ${ids.restored}`,
  ]);
  expect(result._unsafeUnwrap()).toEqual([
    { id: ids.kept, action: 'unchanged' },
    { id: ids.stale, action: 'cancelled' },
    { id: ids.added, action: 'scheduled' },
    { id: ids.changed, action: 'replaced' },
    {
      id: ids.restored,
      action: 'failed',
      operation: 'replace',
      error: failure,
    },
  ]);
});

test('reconcile fails whole when listing fails or ids repeat', async () => {
  const untouched: AlarmKitOperations = {
    listAlarms: async () => err(failure),
    cancelAlarm: async () => {
      throw new Error('must not cancel');
    },
    scheduleAlarm: async () => {
      throw new Error('must not schedule');
    },
  };
  expect(
    (await reconcileAlarms(desired, untouched))._unsafeUnwrapErr(),
  ).toEqual(failure);
  expect(
    (
      await reconcileAlarms([spec(ids.kept), spec(ids.kept)], untouched)
    )._unsafeUnwrapErr().code,
  ).toBe('invalidSpec');
});
