import type { tags } from 'typia/lib/module';

/**
 * AlarmKit alarm identity: a lowercase UUID. AlarmKit keys alarms by `UUID`;
 * callers own a stable UUID per alarm so the same alarm can be rebuilt after
 * reinstall. Native responses are lowercased to match.
 */
export type AlarmId = string &
  tags.Pattern<'^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'>;

export type AlarmWeekday =
  | 'sunday'
  | 'monday'
  | 'tuesday'
  | 'wednesday'
  | 'thursday'
  | 'friday'
  | 'saturday';

export const ALARM_WEEKDAYS: readonly AlarmWeekday[] = [
  'sunday',
  'monday',
  'tuesday',
  'wednesday',
  'thursday',
  'friday',
  'saturday',
];

/**
 * - `fixed`: one absolute instant (AlarmKit `Alarm.Schedule.fixed`).
 * - `relative`: a wall-clock time in the device's current time zone
 *   (AlarmKit `Alarm.Schedule.relative`). An empty `weekdays` list fires once
 *   at the next occurrence; otherwise it repeats weekly on those days.
 */
export type AlarmSchedule =
  | {
      readonly type: 'fixed';
      readonly at: string & tags.Format<'date-time'>;
    }
  | {
      readonly type: 'relative';
      readonly hour: number &
        tags.Type<'uint32'> &
        tags.Minimum<0> &
        tags.Maximum<23>;
      readonly minute: number &
        tags.Type<'uint32'> &
        tags.Minimum<0> &
        tags.Maximum<59>;
      readonly weekdays: readonly AlarmWeekday[];
    };

export type AlarmLabel = string & tags.MinLength<1> & tags.MaxLength<64>;

/** Secondary alert button that re-arms the alarm after `seconds`. */
export type AlarmSnooze = {
  readonly label: AlarmLabel;
  readonly seconds: number &
    tags.Type<'uint32'> &
    tags.Minimum<1> &
    tags.Maximum<86400>;
};

type AlarmSpecBase = {
  readonly id: AlarmId;
  /** Alert title shown when the alarm fires. */
  readonly title: AlarmLabel;
  readonly stopLabel: AlarmLabel;
  readonly snooze?: AlarmSnooze;
  /** `#RRGGBB` tint for system alarm UI. */
  readonly tintHex?: string & tags.Pattern<'^#[0-9A-Fa-f]{6}$'>;
  /**
   * Opaque Live Activity presentation, stored on the alarm as
   * `AlarmKitPluginMetadata.presentation` and read by the consumer's widget
   * extension (for example Voltra layouts). Omit it for the plugin's plain
   * SwiftUI view. Part of the fingerprint, so a new presentation reschedules.
   */
  readonly presentation?: string & tags.MinLength<1> & tags.MaxLength<16384>;
};

export type AlertAlarmSpec = AlarmSpecBase & {
  readonly kind: 'alert';
  readonly schedule: AlarmSchedule;
};

export type AlarmCountdownPresentation = {
  readonly title: AlarmLabel;
  readonly pauseLabel: AlarmLabel;
  readonly pausedTitle: AlarmLabel;
  readonly resumeLabel: AlarmLabel;
};

/**
 * Countdown alarms show a system countdown (Lock Screen, Dynamic Island) for
 * `durationSeconds` before alerting. With a `schedule`, the countdown starts
 * `durationSeconds` before the scheduled fire time; without one it starts
 * immediately (a timer).
 */
export type CountdownAlarmSpec = AlarmSpecBase & {
  readonly kind: 'countdown';
  readonly durationSeconds: number &
    tags.Type<'uint32'> &
    tags.Minimum<1> &
    tags.Maximum<86400>;
  readonly countdown: AlarmCountdownPresentation;
  readonly schedule?: AlarmSchedule;
};

export type AlarmSpec = AlertAlarmSpec | CountdownAlarmSpec;

export type AlarmState = 'scheduled' | 'countdown' | 'paused' | 'alerting';

export type AlarmAuthorizationStatus =
  'notDetermined' | 'authorized' | 'denied';

/** An alarm AlarmKit currently holds for this app. */
export type ScheduledAlarm = {
  readonly id: AlarmId;
  readonly state: AlarmState;
  /**
   * The fingerprint the plugin recorded when it scheduled this alarm. Absent
   * when the alarm was scheduled without this plugin's bookkeeping.
   */
  readonly fingerprint?: string;
};

/**
 * Deterministic serialization of a spec. AlarmKit does not return an alarm's
 * presentation, so the plugin stores this beside each alarm and reconciliation
 * compares it to decide whether a desired alarm changed.
 */
export function alarmSpecFingerprint(spec: AlarmSpec): string {
  const schedule =
    spec.schedule?.type === 'relative'
      ? {
          ...spec.schedule,
          weekdays: [...new Set(spec.schedule.weekdays)].sort(
            (left, right) =>
              ALARM_WEEKDAYS.indexOf(left) - ALARM_WEEKDAYS.indexOf(right),
          ),
        }
      : spec.schedule;
  return JSON.stringify(canonicalize({ ...spec, schedule }));
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value)
      .filter(([, entry]) => entry !== undefined)
      .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      .map(([key, entry]) => [key, canonicalize(entry)] as const);
    return Object.fromEntries(entries);
  }
  return value;
}
