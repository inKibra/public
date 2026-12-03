import type { ErrorDescriptor } from '@inkibra/error-base';
import { err, ok, type Result } from 'neverthrow';
import {
  type AlarmAuthorizationStatus,
  type AlarmId,
  type AlarmSpec,
  alarmSpecFingerprint,
  type ScheduledAlarm,
} from './alarm-spec';
import type {
  AlarmKitNativeErrorPayload,
  AlarmKitNativeFailure,
  CancelAlarmNativeRequest,
  ScheduleAlarmNativeRequest,
} from './native-wire';
import {
  validateAlarmIdNativeResponse,
  validateAlarmSpec,
  validateAuthorizationNativeResponse,
  validateListAlarmsNativeResponse,
} from './native-wire.schemas';

export const ALARM_KIT_MINIMUM_IOS_VERSION = '26.0' as const;

const alarmKitErrorMessages = {
  unsupportedOs: 'AlarmKit requires iOS 26.0 or newer.',
  notAuthorized: 'Alarm authorization was not granted.',
  invalidSpec: 'The alarm specification is invalid.',
  unknownId: 'The requested alarm was not found.',
  nativeFailure: 'The native alarm command failed.',
  invalidResponse: 'The native alarm command returned an invalid response.',
} as const;

type Messages = typeof alarmKitErrorMessages;

/** Package-owned errors; native messages are never surfaced. */
export type AlarmKitError =
  | ErrorDescriptor<
      'unsupportedOs',
      Messages['unsupportedOs'],
      { readonly minimumIosVersion: typeof ALARM_KIT_MINIMUM_IOS_VERSION }
    >
  | ErrorDescriptor<'notAuthorized', Messages['notAuthorized'], undefined>
  | ErrorDescriptor<'invalidSpec', Messages['invalidSpec'], undefined>
  | ErrorDescriptor<'unknownId', Messages['unknownId'], { readonly id: string }>
  | ErrorDescriptor<'nativeFailure', Messages['nativeFailure'], undefined>
  | ErrorDescriptor<'invalidResponse', Messages['invalidResponse'], undefined>;

export type AlarmKitErrorCode = AlarmKitError['code'];

function fromNative(payload: AlarmKitNativeErrorPayload): AlarmKitError {
  switch (payload.code) {
    case 'unsupportedOs':
      return {
        code: 'unsupportedOs',
        message: alarmKitErrorMessages.unsupportedOs,
        data: { minimumIosVersion: ALARM_KIT_MINIMUM_IOS_VERSION },
      };
    case 'notAuthorized':
      return {
        code: 'notAuthorized',
        message: alarmKitErrorMessages.notAuthorized,
        data: undefined,
      };
    case 'invalidSpec':
      return invalidSpec();
    case 'unknownId':
      return {
        code: 'unknownId',
        message: alarmKitErrorMessages.unknownId,
        data: { id: payload.id },
      };
    case 'nativeFailure':
      return nativeFailure(undefined);
  }
}

function invalidSpec(): AlarmKitError {
  return {
    code: 'invalidSpec',
    message: alarmKitErrorMessages.invalidSpec,
    data: undefined,
  };
}

function nativeFailure(causedBy: unknown): AlarmKitError {
  return {
    code: 'nativeFailure',
    message: alarmKitErrorMessages.nativeFailure,
    data: undefined,
    ...(causedBy === undefined ? {} : { causedBy }),
  };
}

function invalidResponse(): AlarmKitError {
  return {
    code: 'invalidResponse',
    message: alarmKitErrorMessages.invalidResponse,
    data: undefined,
  };
}

type Validator<T> = (
  input: unknown,
) => { success: true; data: T } | { success: false };

/** The plugin's native commands, by the names its Rust side registers. */
export type AlarmKitNativeCommand =
  | 'get_authorization_status'
  | 'request_authorization'
  | 'schedule_alarm'
  | 'cancel_alarm'
  | 'list_alarms';

/** Carries one command to the native side and resolves its raw response. */
export type AlarmKitNativeCall = (
  command: AlarmKitNativeCommand,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * AlarmKit over a native transport: Tauri's `invoke` (`runtime.ts`), or any
 * host that answers the same commands with the same responses (an app that
 * embeds `AlarmKitRuntime.swift` without Tauri). Requests are validated
 * before they are sent and responses before they are trusted.
 */
export function createAlarmKitClient(call: AlarmKitNativeCall) {
  async function invokeNative<T extends { readonly status: 'ok' }>(
    command: AlarmKitNativeCommand,
    args: Record<string, unknown>,
    validate: Validator<T | AlarmKitNativeFailure>,
  ): Promise<Result<T, AlarmKitError>> {
    let response: unknown;
    try {
      response = await call(command, args);
    } catch (error) {
      return err(nativeFailure(error));
    }
    const validation = validate(response);
    if (!validation.success) return err(invalidResponse());
    const value = validation.data;
    if (value.status === 'error') return err(fromNative(value.error));
    return ok(value);
  }

  async function getAuthorizationStatus(): Promise<
    Result<AlarmAuthorizationStatus, AlarmKitError>
  > {
    const response = await invokeNative(
      'get_authorization_status',
      {},
      validateAuthorizationNativeResponse,
    );
    return response.map((value) => value.authorization);
  }

  /**
   * Shows the system AlarmKit permission prompt when the status is
   * `notDetermined`; otherwise resolves the existing status without prompting.
   */
  async function requestAuthorization(): Promise<
    Result<AlarmAuthorizationStatus, AlarmKitError>
  > {
    const response = await invokeNative(
      'request_authorization',
      {},
      validateAuthorizationNativeResponse,
    );
    return response.map((value) => value.authorization);
  }

  /**
   * Schedules `spec`. An existing alarm with the same id is replaced.
   */
  async function scheduleAlarm(
    spec: AlarmSpec,
  ): Promise<Result<AlarmId, AlarmKitError>> {
    const validated = validateAlarmSpec(spec);
    if (!validated.success) return err(invalidSpec());
    const payload: ScheduleAlarmNativeRequest = {
      spec: validated.data,
      fingerprint: alarmSpecFingerprint(validated.data),
    };
    const response = await invokeNative(
      'schedule_alarm',
      { payload },
      validateAlarmIdNativeResponse,
    );
    return response.andThen((value) =>
      value.id === spec.id ? ok(spec.id) : err(invalidResponse()),
    );
  }

  async function cancelAlarm(
    id: AlarmId,
  ): Promise<Result<AlarmId, AlarmKitError>> {
    const payload: CancelAlarmNativeRequest = { id };
    const response = await invokeNative(
      'cancel_alarm',
      { payload },
      validateAlarmIdNativeResponse,
    );
    return response.andThen((value) =>
      value.id === id ? ok(id) : err(invalidResponse()),
    );
  }

  async function listAlarms(): Promise<
    Result<readonly ScheduledAlarm[], AlarmKitError>
  > {
    const response = await invokeNative(
      'list_alarms',
      {},
      validateListAlarmsNativeResponse,
    );
    return response.map((value) => value.alarms);
  }

  return {
    getAuthorizationStatus,
    requestAuthorization,
    scheduleAlarm,
    cancelAlarm,
    listAlarms,
  };
}

export type AlarmKitClient = ReturnType<typeof createAlarmKitClient>;
