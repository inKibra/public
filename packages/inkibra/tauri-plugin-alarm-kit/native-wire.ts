import type {
  AlarmAuthorizationStatus,
  AlarmId,
  AlarmSpec,
  ScheduledAlarm,
} from './alarm-spec';

/**
 * Wire contract between the guest SDK and the native plugin. Native commands
 * always resolve with a `status` discriminant; Rust forwards the native JSON
 * unchanged and answers with the `unsupportedOs` failure off iOS.
 */
export type AlarmKitNativeErrorPayload =
  | { readonly code: 'unsupportedOs'; readonly minimumIosVersion: '26.0' }
  | { readonly code: 'notAuthorized' }
  | { readonly code: 'invalidSpec' }
  | { readonly code: 'unknownId'; readonly id: string }
  | { readonly code: 'nativeFailure' };

export type AlarmKitNativeFailure = {
  readonly status: 'error';
  readonly error: AlarmKitNativeErrorPayload;
};

export type AuthorizationNativeResponse =
  | { readonly status: 'ok'; readonly authorization: AlarmAuthorizationStatus }
  | AlarmKitNativeFailure;

export type AlarmIdNativeResponse =
  { readonly status: 'ok'; readonly id: AlarmId } | AlarmKitNativeFailure;

export type ListAlarmsNativeResponse =
  | { readonly status: 'ok'; readonly alarms: readonly ScheduledAlarm[] }
  | AlarmKitNativeFailure;

export type ScheduleAlarmNativeRequest = {
  readonly spec: AlarmSpec;
  readonly fingerprint: string;
};

export type CancelAlarmNativeRequest = {
  readonly id: AlarmId;
};
