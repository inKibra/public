import { invoke } from '@tauri-apps/api/core';

export type PlainLiveActivityJsonState = {
  readonly type: 'voltraPlainLiveActivityJson';
  readonly uiJsonData: string;
};

export type WidgetFamilyJsonState = {
  readonly type: 'voltraWidgetFamilyJson';
  readonly uiJsonData: string;
};

export type EncodedLiveActivityState = {
  readonly type: 'voltraEncodedLiveActivityState';
  readonly uiJsonData: string;
};

export type LiveActivityState = EncodedLiveActivityState;

export type SetWidgetStateRequest<I extends string = string> = {
  widgetId: I;
  state: WidgetFamilyJsonState;
  deepLinkUrl?: string;
  /**
   * States the widget turns to by itself at their times (a WidgetKit
   * timeline), with the app closed. Absent: the widget keeps `state`, and a
   * timeline written before is cleared.
   */
  later?: readonly WidgetLaterState[];
};

/** A state the widget shows from `atMillis` (milliseconds since the epoch). */
export type WidgetLaterState = {
  atMillis: number;
  state: WidgetFamilyJsonState;
};

export type SetWidgetStateResult<I extends string = string> = {
  widgetId: I;
  storageKeys: {
    widgetJson: string;
    widgetDeepLinkUrl: string;
  };
  appGroupIdentifier: string;
  reloadedKind: string;
};

export type StartLiveActivityRequest = {
  activityName: string;
  state: LiveActivityState;
  deepLinkUrl?: string;
  staleDateMillis?: number;
  relevanceScore?: number;
};

export type UpdateLiveActivityRequest<I extends string = string> = {
  activityId: I;
  state: LiveActivityState;
  staleDateMillis?: number;
  relevanceScore?: number;
};

export type LiveActivityDismissalPolicy =
  'default' | 'immediate' | { afterDateMillis: number };

export type EndLiveActivityRequest<I extends string = string> = {
  activityId: I;
  state: LiveActivityState;
  dismissalPolicy?: LiveActivityDismissalPolicy;
  staleDateMillis?: number;
  relevanceScore?: number;
};

export type LiveActivityCommandResult<I extends string = string> = {
  activityId: I;
};

export type LiveActivityCommandResponse<I extends string = string> =
  LiveActivityCommandResult<I>;
export type LiveActivityAvailabilityOwner = {
  readonly type: string;
};

const voltraNativeErrorMessages = {
  unsupportedOs: 'Voltra is unavailable on this operating system.',
  deniedAuthorization: 'Live Activity authorization was denied.',
  malformedState: 'Voltra state is malformed.',
  unknownId: 'The requested Live Activity was not found.',
  unknownWidget: 'The requested widget was not found.',
  missingAppGroup: 'Voltra app group is unavailable.',
  storageFailure: 'Voltra widget storage failed.',
  nativeFailure: 'Voltra native command failed.',
} as const;

export type LiveActivityAvailabilityUnavailableReason =
  | {
      readonly code: 'unsupportedOs';
      readonly message: typeof voltraNativeErrorMessages.unsupportedOs;
      readonly minimumIosVersion: '17.2';
    }
  | {
      readonly code: 'deniedAuthorization';
      readonly message: typeof voltraNativeErrorMessages.deniedAuthorization;
    };

export type LiveActivityAvailability<
  O extends LiveActivityAvailabilityOwner = LiveActivityAvailabilityOwner,
> =
  | { readonly owner: O; readonly available: true }
  | {
      readonly owner: O;
      readonly available: false;
      readonly unavailableReason: LiveActivityAvailabilityUnavailableReason;
    };

export type LiveActivityAvailabilityRequest<
  O extends LiveActivityAvailabilityOwner = LiveActivityAvailabilityOwner,
> = {
  readonly owner: O;
};

export type VoltraNativeError =
  | {
      readonly code: 'unsupportedOs';
      readonly message: typeof voltraNativeErrorMessages.unsupportedOs;
      readonly minimumIosVersion: '17.2' | '14.0';
    }
  | {
      readonly code: 'deniedAuthorization';
      readonly message: typeof voltraNativeErrorMessages.deniedAuthorization;
    }
  | {
      readonly code: 'malformedState';
      readonly message: typeof voltraNativeErrorMessages.malformedState;
    }
  | {
      readonly code: 'unknownId';
      readonly message: typeof voltraNativeErrorMessages.unknownId;
      readonly activityId: string;
    }
  | {
      readonly code: 'unknownWidget';
      readonly message: typeof voltraNativeErrorMessages.unknownWidget;
      readonly widgetId: string;
    }
  | {
      readonly code: 'missingAppGroup';
      readonly message: typeof voltraNativeErrorMessages.missingAppGroup;
    }
  | {
      readonly code: 'storageFailure';
      readonly message: typeof voltraNativeErrorMessages.storageFailure;
    }
  | {
      readonly code: 'nativeFailure';
      readonly message: typeof voltraNativeErrorMessages.nativeFailure;
    };

export type VoltraLiveActivityError =
  | {
      readonly code: 'unsupportedOs';
      readonly message: typeof voltraNativeErrorMessages.unsupportedOs;
      readonly minimumIosVersion: '17.2';
    }
  | Extract<
      VoltraNativeError,
      {
        readonly code:
          | 'deniedAuthorization'
          | 'malformedState'
          | 'unknownId'
          | 'nativeFailure';
      }
    >;
export type VoltraWidgetError =
  | {
      readonly code: 'unsupportedOs';
      readonly message: typeof voltraNativeErrorMessages.unsupportedOs;
      readonly minimumIosVersion: '14.0';
    }
  | Extract<
      VoltraNativeError,
      {
        readonly code:
          | 'malformedState'
          | 'unknownWidget'
          | 'missingAppGroup'
          | 'storageFailure'
          | 'nativeFailure';
      }
    >;
export type SetWidgetStateError = VoltraWidgetError;

export type VoltraLiveActivityErrorCode = VoltraLiveActivityError['code'];
export type VoltraWidgetErrorCode = VoltraWidgetError['code'];

export type LiveActivityErrorCode = VoltraLiveActivityErrorCode;
export type LiveActivityError = VoltraLiveActivityError;

export type VoltraLiveActivityUnexpectedErrorCode =
  | 'invalidCommandResponse'
  | 'mismatchedActivityId'
  | 'mismatchedWidgetId'
  | 'unrecognizedNativeError';

const voltraLiveActivityUnexpectedErrorMessages = {
  invalidCommandResponse: 'Voltra native command returned an invalid response.',
  mismatchedActivityId:
    'Voltra native command response activity ID did not match the request.',
  mismatchedWidgetId:
    'Voltra native widget command response widget ID did not match the request.',
  unrecognizedNativeError:
    'Voltra native command rejected with an unrecognized error payload.',
} as const satisfies Record<VoltraLiveActivityUnexpectedErrorCode, string>;

export class VoltraLiveActivityUnexpectedError<
  C extends VoltraLiveActivityUnexpectedErrorCode =
    VoltraLiveActivityUnexpectedErrorCode,
> extends Error {
  readonly code: C;
  declare readonly message: (typeof voltraLiveActivityUnexpectedErrorMessages)[C];

  constructor(code: C) {
    super(voltraLiveActivityUnexpectedErrorMessages[code]);
    this.name = 'VoltraLiveActivityUnexpectedError';
    this.code = code;
  }
}

function readField(value: object, key: string): unknown {
  return Reflect.get(value, key);
}

function objectValue(value: unknown): object | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value
    : undefined;
}

function parseString(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseNativeError(value: unknown): VoltraNativeError | undefined {
  const error = objectValue(value);
  if (error === undefined) return undefined;
  const code = readField(error, 'code');
  const nativeMessage = parseString(readField(error, 'message'));
  if (nativeMessage === undefined) return undefined;
  if (code === 'unsupportedOs') {
    const minimumIosVersion = readField(error, 'minimumIosVersion');
    return minimumIosVersion === '17.2' || minimumIosVersion === '14.0'
      ? {
          code,
          message: voltraNativeErrorMessages.unsupportedOs,
          minimumIosVersion,
        }
      : undefined;
  }
  if (code === 'deniedAuthorization')
    return { code, message: voltraNativeErrorMessages.deniedAuthorization };
  if (code === 'malformedState')
    return { code, message: voltraNativeErrorMessages.malformedState };
  if (code === 'unknownId') {
    const activityId = parseString(readField(error, 'activityId'));
    return activityId === undefined
      ? undefined
      : { code, message: voltraNativeErrorMessages.unknownId, activityId };
  }
  if (code === 'unknownWidget') {
    const widgetId = parseString(readField(error, 'widgetId'));
    return widgetId === undefined
      ? undefined
      : { code, message: voltraNativeErrorMessages.unknownWidget, widgetId };
  }
  if (code === 'missingAppGroup')
    return { code, message: voltraNativeErrorMessages.missingAppGroup };
  if (code === 'storageFailure')
    return { code, message: voltraNativeErrorMessages.storageFailure };
  if (code === 'nativeFailure')
    return { code, message: voltraNativeErrorMessages.nativeFailure };
  return undefined;
}

export function parseVoltraNativeError(value: unknown): VoltraNativeError {
  const error = parseNativeError(value);
  if (error !== undefined) return error;
  throw new VoltraLiveActivityUnexpectedError('unrecognizedNativeError');
}

export function parseVoltraLiveActivityNativeError(
  value: unknown,
): VoltraLiveActivityError {
  const error = parseVoltraNativeError(value);
  if (error.code === 'unsupportedOs' && error.minimumIosVersion === '17.2')
    return {
      code: 'unsupportedOs',
      message: error.message,
      minimumIosVersion: '17.2',
    };
  if (
    error.code === 'deniedAuthorization' ||
    error.code === 'malformedState' ||
    error.code === 'unknownId' ||
    error.code === 'nativeFailure'
  )
    return error;
  throw new VoltraLiveActivityUnexpectedError('unrecognizedNativeError');
}

export function parseVoltraWidgetNativeError(
  value: unknown,
): VoltraWidgetError {
  const error = parseVoltraNativeError(value);
  if (error.code === 'unsupportedOs' && error.minimumIosVersion === '14.0')
    return {
      code: 'unsupportedOs',
      message: error.message,
      minimumIosVersion: '14.0',
    };
  if (
    error.code === 'malformedState' ||
    error.code === 'unknownWidget' ||
    error.code === 'missingAppGroup' ||
    error.code === 'storageFailure' ||
    error.code === 'nativeFailure'
  )
    return error;
  throw new VoltraLiveActivityUnexpectedError('unrecognizedNativeError');
}
function throwResolvedLiveActivityNativeError(response: object): void {
  if (readField(response, 'status') !== 'error') return;
  throw parseVoltraLiveActivityNativeError(readField(response, 'error'));
}

function throwResolvedWidgetNativeError(response: object): void {
  if (readField(response, 'status') !== 'error') return;
  throw parseVoltraWidgetNativeError(readField(response, 'error'));
}

export function isVoltraLiveActivityNativeError(value: unknown): boolean {
  try {
    parseVoltraLiveActivityNativeError(value);
    return true;
  } catch {
    return false;
  }
}

export function isVoltraWidgetNativeError(value: unknown): boolean {
  try {
    parseVoltraWidgetNativeError(value);
    return true;
  } catch {
    return false;
  }
}

function parseLiveActivityAvailabilityUnavailableReason(
  value: unknown,
): LiveActivityAvailabilityUnavailableReason | undefined {
  const reason = objectValue(value);
  if (reason === undefined) return undefined;
  const code = readField(reason, 'code');
  const nativeMessage = parseString(readField(reason, 'message'));
  if (nativeMessage === undefined) return undefined;
  if (code === 'deniedAuthorization') {
    return { code, message: voltraNativeErrorMessages.deniedAuthorization };
  }
  if (code === 'unsupportedOs') {
    const minimumIosVersion = readField(reason, 'minimumIosVersion');
    return minimumIosVersion === '17.2'
      ? {
          code,
          message: voltraNativeErrorMessages.unsupportedOs,
          minimumIosVersion,
        }
      : undefined;
  }
  return undefined;
}

export function parseLiveActivityAvailabilityResponse<
  O extends LiveActivityAvailabilityOwner,
>(value: unknown, owner: O): LiveActivityAvailability<O> {
  const response = objectValue(value);
  if (response === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  throwResolvedLiveActivityNativeError(response);
  const available = readField(response, 'available');
  if (available === true) return { owner, available: true };
  if (available !== false) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  const unavailableReason = parseLiveActivityAvailabilityUnavailableReason(
    readField(response, 'unavailableReason'),
  );
  if (unavailableReason === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  return { owner, available: false, unavailableReason };
}

export function parseLiveActivityCommandResponse(
  value: unknown,
): LiveActivityCommandResult;
export function parseLiveActivityCommandResponse<I extends string>(
  value: unknown,
  expectedActivityId: I,
): LiveActivityCommandResult<I>;
export function parseLiveActivityCommandResponse<I extends string>(
  value: unknown,
  expectedActivityId?: I,
): LiveActivityCommandResult {
  const response = objectValue(value);
  if (response === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  throwResolvedLiveActivityNativeError(response);
  const activityId = parseString(readField(response, 'activityId'));
  if (activityId === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  if (expectedActivityId !== undefined) {
    if (activityId !== expectedActivityId) {
      throw new VoltraLiveActivityUnexpectedError('mismatchedActivityId');
    }
    return { activityId: expectedActivityId };
  }
  return { activityId };
}

function parseEncodedLiveActivityStateResponse(
  value: unknown,
): EncodedLiveActivityState {
  const response = objectValue(value);
  if (response === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  throwResolvedLiveActivityNativeError(response);
  const uiJsonData = parseString(readField(response, 'uiJsonData'));
  if (uiJsonData === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  return { type: 'voltraEncodedLiveActivityState', uiJsonData };
}

function parseSetWidgetStateResponse<I extends string>(
  value: unknown,
  expectedWidgetId: I,
): SetWidgetStateResult<I> {
  const response = objectValue(value);
  if (response === undefined) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  throwResolvedWidgetNativeError(response);
  const widgetId = parseString(readField(response, 'widgetId'));
  const appGroupIdentifier = parseString(
    readField(response, 'appGroupIdentifier'),
  );
  const reloadedKind = parseString(readField(response, 'reloadedKind'));
  const storageKeys = objectValue(readField(response, 'storageKeys'));
  const widgetJson =
    storageKeys === undefined
      ? undefined
      : parseString(readField(storageKeys, 'widgetJson'));
  const widgetDeepLinkUrl =
    storageKeys === undefined
      ? undefined
      : parseString(readField(storageKeys, 'widgetDeepLinkUrl'));
  if (
    widgetId === undefined ||
    appGroupIdentifier === undefined ||
    reloadedKind === undefined ||
    widgetJson === undefined ||
    widgetDeepLinkUrl === undefined
  ) {
    throw new VoltraLiveActivityUnexpectedError('invalidCommandResponse');
  }
  if (widgetId !== expectedWidgetId) {
    throw new VoltraLiveActivityUnexpectedError('mismatchedWidgetId');
  }
  return {
    widgetId: expectedWidgetId,
    appGroupIdentifier,
    reloadedKind,
    storageKeys: { widgetJson, widgetDeepLinkUrl },
  };
}

/** The plugin's native commands, by the names its Rust side registers. */
export type VoltraNativeCommand =
  | 'get_live_activity_availability'
  | 'encode_live_activity_state'
  | 'start_live_activity'
  | 'update_live_activity'
  | 'end_live_activity'
  | 'set_widget_state';

/** Carries one command to the native side and resolves its raw response. */
export type VoltraNativeCall = (
  command: VoltraNativeCommand,
  args: Record<string, unknown>,
) => Promise<unknown>;

/**
 * Voltra over a native transport: Tauri's `invoke` (the exports below), or
 * any host that answers the same commands with the same responses (an app
 * that embeds `VoltraRuntime.swift` without Tauri). Responses are validated
 * before they are trusted.
 */
export function createVoltraOperations(call: VoltraNativeCall) {
  async function invokeLiveActivityCommand<P>(
    command: VoltraNativeCommand,
    payload: P,
  ): Promise<LiveActivityCommandResult>;
  async function invokeLiveActivityCommand<P, I extends string>(
    command: VoltraNativeCommand,
    payload: P,
    expectedActivityId: I,
  ): Promise<LiveActivityCommandResult<I>>;
  async function invokeLiveActivityCommand<P, I extends string>(
    command: VoltraNativeCommand,
    payload: P,
    expectedActivityId?: I,
  ): Promise<LiveActivityCommandResult> {
    try {
      const response = await call(command, { payload });
      return expectedActivityId === undefined
        ? parseLiveActivityCommandResponse(response)
        : parseLiveActivityCommandResponse(response, expectedActivityId);
    } catch (error) {
      if (error instanceof VoltraLiveActivityUnexpectedError) throw error;
      throw parseVoltraLiveActivityNativeError(error);
    }
  }

  async function getLiveActivityAvailability<
    O extends LiveActivityAvailabilityOwner,
  >(owner: O): Promise<LiveActivityAvailability<O>> {
    try {
      const response = await call('get_live_activity_availability', {
        payload: { owner },
      });
      return parseLiveActivityAvailabilityResponse(response, owner);
    } catch (error) {
      if (error instanceof VoltraLiveActivityUnexpectedError) throw error;
      throw parseVoltraLiveActivityNativeError(error);
    }
  }

  async function encodeLiveActivityState(
    payload: PlainLiveActivityJsonState,
  ): Promise<EncodedLiveActivityState> {
    try {
      const response = await call('encode_live_activity_state', {
        payload: { uiJsonData: payload.uiJsonData },
      });
      return parseEncodedLiveActivityStateResponse(response);
    } catch (error) {
      if (error instanceof VoltraLiveActivityUnexpectedError) throw error;
      throw parseVoltraLiveActivityNativeError(error);
    }
  }

  async function startLiveActivity(
    payload: StartLiveActivityRequest,
  ): Promise<LiveActivityCommandResult> {
    return await invokeLiveActivityCommand('start_live_activity', {
      activityName: payload.activityName,
      state: { uiJsonData: payload.state.uiJsonData },
      deepLinkUrl: payload.deepLinkUrl,
      staleDateMillis: payload.staleDateMillis,
      relevanceScore: payload.relevanceScore,
    });
  }

  async function updateLiveActivity<I extends string>(
    payload: UpdateLiveActivityRequest<I>,
  ): Promise<LiveActivityCommandResult<I>> {
    return await invokeLiveActivityCommand(
      'update_live_activity',
      {
        activityId: payload.activityId,
        state: { uiJsonData: payload.state.uiJsonData },
        staleDateMillis: payload.staleDateMillis,
        relevanceScore: payload.relevanceScore,
      },
      payload.activityId,
    );
  }

  async function endLiveActivity<I extends string>(
    payload: EndLiveActivityRequest<I>,
  ): Promise<LiveActivityCommandResult<I>> {
    return await invokeLiveActivityCommand(
      'end_live_activity',
      {
        activityId: payload.activityId,
        state: { uiJsonData: payload.state.uiJsonData },
        dismissalPolicy: payload.dismissalPolicy,
        staleDateMillis: payload.staleDateMillis,
        relevanceScore: payload.relevanceScore,
      },
      payload.activityId,
    );
  }

  async function setWidgetState<I extends string>(
    payload: SetWidgetStateRequest<I>,
  ): Promise<SetWidgetStateResult<I>> {
    try {
      const response = await call('set_widget_state', {
        payload: {
          widgetId: payload.widgetId,
          state: { uiJsonData: payload.state.uiJsonData },
          deepLinkUrl: payload.deepLinkUrl,
          ...(payload.later
            ? {
                later: payload.later.map((later) => ({
                  atMillis: later.atMillis,
                  state: { uiJsonData: later.state.uiJsonData },
                })),
              }
            : {}),
        },
      });
      return parseSetWidgetStateResponse(response, payload.widgetId);
    } catch (error) {
      if (error instanceof VoltraLiveActivityUnexpectedError) throw error;
      throw parseVoltraWidgetNativeError(error);
    }
  }

  return {
    getLiveActivityAvailability,
    encodeLiveActivityState,
    startLiveActivity,
    updateLiveActivity,
    endLiveActivity,
    setWidgetState,
  };
}

export type VoltraOperations = ReturnType<typeof createVoltraOperations>;

/** Voltra through the Tauri plugin. */
const tauri = createVoltraOperations((command, args) =>
  invoke<unknown>(`plugin:voltra|${command}`, args),
);

export const getLiveActivityAvailability = tauri.getLiveActivityAvailability;
export const encodeLiveActivityState = tauri.encodeLiveActivityState;
export const startLiveActivity = tauri.startLiveActivity;
export const updateLiveActivity = tauri.updateLiveActivity;
export const endLiveActivity = tauri.endLiveActivity;
export const setWidgetState = tauri.setWidgetState;
