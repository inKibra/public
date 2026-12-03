import { afterAll, afterEach, expect, mock, test } from 'bun:test';
import type {
  EncodedLiveActivityState,
  EndLiveActivityRequest,
  encodeLiveActivityState as encodeLiveActivityStateFunction,
  LiveActivityAvailability,
  LiveActivityAvailabilityOwner,
  LiveActivityAvailabilityRequest,
  LiveActivityAvailabilityUnavailableReason,
  LiveActivityCommandResult,
  PlainLiveActivityJsonState,
  SetWidgetStateRequest,
  SetWidgetStateResult,
  StartLiveActivityRequest,
  UpdateLiveActivityRequest,
  VoltraLiveActivityError,
  VoltraLiveActivityUnexpectedErrorCode,
  VoltraLiveActivityUnexpectedError as VoltraLiveActivityUnexpectedErrorInstance,
  VoltraWidgetError,
  WidgetFamilyJsonState,
} from './index';

declare const encodedLiveActivityStateProof: EncodedLiveActivityState;
declare const plainLiveActivityJsonStateProof: PlainLiveActivityJsonState;
declare const widgetFamilyJsonStateProof: WidgetFamilyJsonState;
declare const encodeLiveActivityStateProof: typeof encodeLiveActivityStateFunction;
const capturedInvocations: Array<{
  readonly command: string;
  readonly args: unknown;
}> = [];
const responses: unknown[] = [];
const failures: unknown[] = [];

mock.module('@tauri-apps/api/core', () => ({
  invoke: async (command: string, args?: unknown): Promise<unknown> => {
    capturedInvocations.push({ command, args });
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    const response = responses.shift();
    if (response === undefined)
      throw new Error(`No mocked response for ${command}`);
    return response;
  },
}));

function resetInvokeHarness() {
  capturedInvocations.length = 0;
  responses.length = 0;
  failures.length = 0;
}

afterEach(resetInvokeHarness);

afterAll(() => {
  mock.restore();
});

function collectObjectKeys(
  value: unknown,
  keys = new Set<string>(),
): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) collectObjectKeys(item, keys);
    return keys;
  }
  if (value && typeof value === 'object') {
    for (const [key, nested] of Object.entries(value)) {
      keys.add(key);
      collectObjectKeys(nested, keys);
    }
  }
  return keys;
}

function expectNoTokenFields(value: unknown) {
  const forbidden = [
    'token',
    'pushToken',
    'pushToStartToken',
    'updateToken',
    'activityUpdateToken',
    'inputPushToken',
    'input-push-token',
    'apnsToken',
    'bearerSecret',
    'proofBearerSecret',
  ];
  const keys = collectObjectKeys(value);
  for (const field of forbidden)
    expect(keys.has(field), `forbidden field ${field}`).toBe(false);
}

type VoltraLiveActivityUnexpectedErrorConstructor = new (
  code: VoltraLiveActivityUnexpectedErrorCode,
) => VoltraLiveActivityUnexpectedErrorInstance;

const unexpectedErrorCases = [
  {
    code: 'invalidCommandResponse',
    message: 'Voltra native command returned an invalid response.',
  },
  {
    code: 'mismatchedActivityId',
    message:
      'Voltra native command response activity ID did not match the request.',
  },
  {
    code: 'mismatchedWidgetId',
    message:
      'Voltra native widget command response widget ID did not match the request.',
  },
  {
    code: 'unrecognizedNativeError',
    message:
      'Voltra native command rejected with an unrecognized error payload.',
  },
] as const satisfies readonly {
  readonly code: VoltraLiveActivityUnexpectedErrorCode;
  readonly message: string;
}[];

async function loadPluginApi() {
  // Dynamic import is required so Bun installs the @tauri mock before index.ts captures invoke.
  return await import('./index');
}

async function expectUnexpectedError(
  promise: Promise<unknown>,
  UnexpectedError: VoltraLiveActivityUnexpectedErrorConstructor,
  expectedCode: VoltraLiveActivityUnexpectedErrorCode,
  rawPayload?: unknown,
): Promise<void> {
  let caught: unknown;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  if (caught === undefined)
    throw new Error(`expected Voltra unexpected error ${expectedCode}`);
  expect(caught).toBeInstanceOf(UnexpectedError);
  if (!(caught instanceof UnexpectedError))
    throw new Error(`unexpected rejection for ${expectedCode}`);
  const expected = unexpectedErrorCases.find(
    (scenario) => scenario.code === expectedCode,
  );
  if (expected === undefined)
    throw new Error(`missing unexpected error fixture for ${expectedCode}`);
  expect(caught.code).toBe(expectedCode);
  expect(caught.message).toBe(expected.message);
  expect(caught).not.toHaveProperty('value');
  expect(caught).not.toHaveProperty('nativeCode');
  expect(JSON.stringify(caught)).toBe(
    JSON.stringify({
      code: expectedCode,
      name: 'VoltraLiveActivityUnexpectedError',
    }),
  );
  if (typeof rawPayload === 'string')
    expect(JSON.stringify(caught)).not.toContain(rawPayload);
}

function expectNoRawErrorFields(
  error: unknown,
  sentinels: readonly string[],
): void {
  expect(error).not.toHaveProperty('value');
  expect(error).not.toHaveProperty('nativeCode');
  const serialized = JSON.stringify(error);
  for (const sentinel of sentinels) expect(serialized).not.toContain(sentinel);
}

test('unexpected errors expose only their code-derived public messages and serialize no native payload', async () => {
  const api = await loadPluginApi();

  for (const scenario of unexpectedErrorCases) {
    const error = new api.VoltraLiveActivityUnexpectedError(scenario.code);

    expect(error.code, scenario.code).toBe(scenario.code);
    expect(error.message, scenario.code).toBe(scenario.message);
    expect(error).not.toHaveProperty('value');
    expect(error).not.toHaveProperty('nativeCode');
    expect(JSON.stringify(error), scenario.code).toBe(
      JSON.stringify({
        code: scenario.code,
        name: 'VoltraLiveActivityUnexpectedError',
      }),
    );
  }
});

function encodedLiveActivityState(
  uiJsonData: string,
): EncodedLiveActivityState {
  return { type: 'voltraEncodedLiveActivityState', uiJsonData };
}

function widgetFamilyJsonState(uiJsonData: string): WidgetFamilyJsonState {
  return { type: 'voltraWidgetFamilyJson', uiJsonData };
}

function startRequest(): StartLiveActivityRequest {
  return {
    activityName: 'ToneTempo Live',
    state: encodedLiveActivityState('BASE64_BROTLI_START'),
  };
}

function expectNativeErrorPayload(error: VoltraLiveActivityError): void {
  expectNoRawErrorFields(error, [
    'raw-native-message-sentinel',
    'raw-native-code-sentinel',
  ]);
  switch (error.code) {
    case 'unsupportedOs':
      expect(error).toEqual({
        code: 'unsupportedOs',
        message: 'Voltra is unavailable on this operating system.',
        minimumIosVersion: '17.2',
      });
      return;
    case 'unknownId':
      expect(error).toEqual({
        code: 'unknownId',
        message: 'The requested Live Activity was not found.',
        activityId: 'activity-missing-123',
      });
      return;
    case 'nativeFailure':
      expect(error).toEqual({
        code: 'nativeFailure',
        message: 'Voltra native command failed.',
      });
      return;
    case 'deniedAuthorization':
      expect(error).toEqual({
        code: 'deniedAuthorization',
        message: 'Live Activity authorization was denied.',
      });
      return;
    case 'malformedState':
      expect(error).toEqual({
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      });
      return;
  }
}

test('guest commands invoke the Voltra plugin with exact command names and unchanged state payloads', async () => {
  const api = await loadPluginApi();
  responses.push(
    { activityId: 'activity-start-123' },
    { activityId: 'activity-start-123' },
    { activityId: 'activity-start-123' },
  );

  const startState = encodedLiveActivityState('BASE64_BROTLI_START');
  const updateState = encodedLiveActivityState('BASE64_BROTLI_UPDATE');
  const endState = encodedLiveActivityState('BASE64_BROTLI_END');

  await expect(
    api.startLiveActivity({
      activityName: 'ToneTempo Live',
      deepLinkUrl:
        'nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123',
      state: startState,
      staleDateMillis: 1_785_283_201_000,
      relevanceScore: 0.75,
    }),
  ).resolves.toEqual({ activityId: 'activity-start-123' });
  await expect(
    api.updateLiveActivity({
      activityId: 'activity-start-123',
      state: updateState,
      staleDateMillis: 1_785_283_202_000,
      relevanceScore: 0.5,
    }),
  ).resolves.toEqual({ activityId: 'activity-start-123' });
  await expect(
    api.endLiveActivity({
      activityId: 'activity-start-123',
      state: endState,
      dismissalPolicy: { afterDateMillis: 1_785_283_260_000 },
      staleDateMillis: 1_785_283_203_000,
      relevanceScore: 0.25,
    }),
  ).resolves.toEqual({ activityId: 'activity-start-123' });

  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:voltra|start_live_activity',
      args: {
        payload: {
          activityName: 'ToneTempo Live',
          deepLinkUrl:
            'nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123',
          state: { uiJsonData: startState.uiJsonData },
          staleDateMillis: 1_785_283_201_000,
          relevanceScore: 0.75,
        },
      },
    },
    {
      command: 'plugin:voltra|update_live_activity',
      args: {
        payload: {
          activityId: 'activity-start-123',
          state: { uiJsonData: updateState.uiJsonData },
          staleDateMillis: 1_785_283_202_000,
          relevanceScore: 0.5,
        },
      },
    },
    {
      command: 'plugin:voltra|end_live_activity',
      args: {
        payload: {
          activityId: 'activity-start-123',
          state: { uiJsonData: endState.uiJsonData },
          dismissalPolicy: { afterDateMillis: 1_785_283_260_000 },
          staleDateMillis: 1_785_283_203_000,
          relevanceScore: 0.25,
        },
      },
    },
  ]);
  for (const invocation of capturedInvocations)
    expectNoTokenFields(invocation.args);
});

test('encodeLiveActivityState invokes the native encoder with plain live JSON and strictly parses encoded state responses', async () => {
  const api = await loadPluginApi();
  const plainState = {
    type: 'voltraPlainLiveActivityJson',
    uiJsonData:
      '{"ls":[{"type":"text","props":{"text":"Tempo 128"}}],"isl_exp_c":[],"isl_exp_l":[],"isl_exp_t":[],"isl_exp_b":[],"isl_cmp_l":[],"isl_cmp_t":[],"isl_min":[]}',
  } satisfies PlainLiveActivityJsonState;
  const nativeEncodedResponse = {
    uiJsonData: 'BASE64_BROTLI_ENCODED_LIVE_STATE',
  };
  const encodedState = encodedLiveActivityState(
    nativeEncodedResponse.uiJsonData,
  );
  responses.push(nativeEncodedResponse);

  await expect(api.encodeLiveActivityState(plainState)).resolves.toEqual(
    encodedState,
  );
  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:voltra|encode_live_activity_state',
      args: { payload: { uiJsonData: plainState.uiJsonData } },
    },
  ]);
  expectNoTokenFields(capturedInvocations[0]?.args);

  const malformed = {
    code: 'malformedState',
    message: 'Voltra state is malformed.',
  } satisfies VoltraLiveActivityError;
  resetInvokeHarness();
  failures.push({
    code: 'malformedState',
    message: 'raw-native-message-sentinel',
  });
  await expect(api.encodeLiveActivityState(plainState)).rejects.toEqual(
    malformed,
  );

  const malformedResponses: Array<{
    readonly name: string;
    readonly value: unknown;
  }> = [
    { name: 'non-object response', value: 'BASE64_BROTLI_ENCODED_LIVE_STATE' },
    { name: 'missing uiJsonData', value: {} },
    { name: 'non-string uiJsonData', value: { uiJsonData: 17 } },
  ];

  for (const scenario of malformedResponses) {
    resetInvokeHarness();
    responses.push(scenario.value);

    await expectUnexpectedError(
      api.encodeLiveActivityState(plainState),
      api.VoltraLiveActivityUnexpectedError,
      'invalidCommandResponse',
      scenario.value,
    );
  }
});

test('endLiveActivity forwards string dismissal policies without translating field names', async () => {
  const api = await loadPluginApi();
  responses.push({ activityId: 'activity-end-456' });

  await api.endLiveActivity({
    activityId: 'activity-end-456',
    state: encodedLiveActivityState('BASE64_BROTLI_END'),
    dismissalPolicy: 'immediate',
  });

  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:voltra|end_live_activity',
      args: {
        payload: {
          activityId: 'activity-end-456',
          state: { uiJsonData: 'BASE64_BROTLI_END' },
          dismissalPolicy: 'immediate',
        },
      },
    },
  ]);
});

test('getLiveActivityAvailability invokes the Voltra availability command with the exact owner and resolves available true', async () => {
  const api = await loadPluginApi();
  const owner = {
    type: 'recordless.tonetempo.training',
    capability: 'training-live-activity',
  } as const;
  responses.push({ available: true });

  const result = await api.getLiveActivityAvailability(owner);

  expect(result).toEqual({ owner, available: true });
  expect(result.owner).toBe(owner);
  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:voltra|get_live_activity_availability',
      args: { payload: { owner } },
    },
  ]);
  expectNoTokenFields(capturedInvocations[0]?.args);
});

test('getLiveActivityAvailability resolves unavailable variants and still rejects command failures', async () => {
  const api = await loadPluginApi();
  const deniedOwner = {
    type: 'recordless.tonetempo.training',
    capability: 'training-live-activity',
  } as const;
  const unsupportedOwner = {
    type: 'recordless.tonetempo.distance',
    capability: 'distance-live-activity',
  } as const;
  const unavailableCases = [
    {
      name: 'deniedAuthorization',
      owner: deniedOwner,
      response: {
        available: false,
        unavailableReason: {
          code: 'deniedAuthorization',
          message: 'raw-native-message-sentinel',
        },
      },
      expectedReason: {
        code: 'deniedAuthorization',
        message: 'Live Activity authorization was denied.',
      },
    },
    {
      name: 'unsupportedOs',
      owner: unsupportedOwner,
      response: {
        available: false,
        unavailableReason: {
          code: 'unsupportedOs',
          message: 'raw-native-message-sentinel',
          minimumIosVersion: '17.2',
        },
      },
      expectedReason: {
        code: 'unsupportedOs',
        message: 'Voltra is unavailable on this operating system.',
        minimumIosVersion: '17.2',
      },
    },
  ] as const;

  for (const scenario of unavailableCases) {
    resetInvokeHarness();
    responses.push(scenario.response);

    await expect(
      api.getLiveActivityAvailability(scenario.owner),
      scenario.name,
    ).resolves.toEqual({
      owner: scenario.owner,
      available: false,
      unavailableReason: scenario.expectedReason,
    });
    expect(capturedInvocations).toEqual([
      {
        command: 'plugin:voltra|get_live_activity_availability',
        args: { payload: { owner: scenario.owner } },
      },
    ]);
  }

  const rejectedCommand = {
    code: 'deniedAuthorization',
    message: 'Live Activity authorization was denied.',
  } satisfies VoltraLiveActivityError;
  resetInvokeHarness();
  failures.push({
    code: 'deniedAuthorization',
    message: 'raw-native-message-sentinel',
  });

  await expect(api.getLiveActivityAvailability(deniedOwner)).rejects.toEqual(
    rejectedCommand,
  );
});

test('getLiveActivityAvailability fails closed on malformed availability responses', async () => {
  const api = await loadPluginApi();
  const owner = {
    type: 'recordless.tonetempo.training',
    capability: 'training-live-activity',
  } as const;
  const malformedResponses: Array<{
    readonly name: string;
    readonly value: unknown;
  }> = [
    { name: 'non-object response', value: 'available' },
    { name: 'missing available', value: {} },
    { name: 'non-boolean available', value: { available: 'true' } },
    { name: 'false without unavailableReason', value: { available: false } },
    {
      name: 'deniedAuthorization without message',
      value: {
        available: false,
        unavailableReason: { code: 'deniedAuthorization' },
      },
    },
    {
      name: 'unsupportedOs with wrong minimum version',
      value: {
        available: false,
        unavailableReason: {
          code: 'unsupportedOs',
          message: 'Live Activities require a different iOS minimum',
          minimumIosVersion: '17.0',
        },
      },
    },
  ];

  for (const scenario of malformedResponses) {
    resetInvokeHarness();
    responses.push(scenario.value);

    await expectUnexpectedError(
      api.getLiveActivityAvailability(owner),
      api.VoltraLiveActivityUnexpectedError,
      'invalidCommandResponse',
      scenario.value,
    );
  }
});

test('native command errors keep codes and required identifiers while redacting native payloads', async () => {
  const api = await loadPluginApi();
  const rawNativeMessage = 'raw-native-message-sentinel';
  const rawNativeCode = 'raw-native-code-sentinel';
  const nativeErrorCases: Array<{
    readonly name: string;
    readonly raw: unknown;
    readonly expected: VoltraLiveActivityError;
  }> = [
    {
      name: 'unsupportedOs',
      raw: {
        code: 'unsupportedOs',
        message: rawNativeMessage,
        minimumIosVersion: '17.2',
      },
      expected: {
        code: 'unsupportedOs',
        message: 'Voltra is unavailable on this operating system.',
        minimumIosVersion: '17.2',
      },
    },
    {
      name: 'deniedAuthorization',
      raw: { code: 'deniedAuthorization', message: rawNativeMessage },
      expected: {
        code: 'deniedAuthorization',
        message: 'Live Activity authorization was denied.',
      },
    },
    {
      name: 'malformedState',
      raw: { code: 'malformedState', message: rawNativeMessage },
      expected: {
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      },
    },
    {
      name: 'unknownId',
      raw: {
        code: 'unknownId',
        message: rawNativeMessage,
        activityId: 'activity-missing-123',
      },
      expected: {
        code: 'unknownId',
        message: 'The requested Live Activity was not found.',
        activityId: 'activity-missing-123',
      },
    },
    {
      name: 'nativeFailure',
      raw: {
        code: 'nativeFailure',
        message: rawNativeMessage,
        nativeCode: rawNativeCode,
      },
      expected: {
        code: 'nativeFailure',
        message: 'Voltra native command failed.',
      },
    },
  ];

  for (const scenario of nativeErrorCases) {
    resetInvokeHarness();
    failures.push(scenario.raw);

    await expect(
      api.startLiveActivity(startRequest()),
      scenario.name,
    ).rejects.toEqual(scenario.expected);
    expect(
      api.isVoltraLiveActivityNativeError(scenario.raw),
      scenario.name,
    ).toBe(true);
    const parsed = api.parseVoltraLiveActivityNativeError(scenario.raw);
    expect(parsed, scenario.name).toEqual(scenario.expected);
    expectNativeErrorPayload(parsed);
  }
});

test('resolved iOS error envelopes classify availability, encoder, and activity failures through the public API', async () => {
  const api = await loadPluginApi();
  const owner = { type: 'recordless.tonetempo.training' };
  const rawNativeMessage = 'raw-native-message-sentinel';
  const scenarios: Array<{
    readonly name: string;
    readonly raw: unknown;
    readonly expected: VoltraLiveActivityError;
    readonly invoke: () => Promise<unknown>;
  }> = [
    {
      name: 'availability authorization failure',
      raw: { code: 'deniedAuthorization', message: rawNativeMessage },
      expected: {
        code: 'deniedAuthorization',
        message: 'Live Activity authorization was denied.',
      },
      invoke: () => api.getLiveActivityAvailability(owner),
    },
    {
      name: 'encoder malformed state',
      raw: { code: 'malformedState', message: rawNativeMessage },
      expected: {
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      },
      invoke: () =>
        api.encodeLiveActivityState({
          type: 'voltraPlainLiveActivityJson',
          uiJsonData: '{"ls":[]}',
        }),
    },
    {
      name: 'start malformed state',
      raw: { code: 'malformedState', message: rawNativeMessage },
      expected: {
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      },
      invoke: () => api.startLiveActivity(startRequest()),
    },
    {
      name: 'update unknown activity',
      raw: {
        code: 'unknownId',
        message: rawNativeMessage,
        activityId: 'activity-missing-123',
      },
      expected: {
        code: 'unknownId',
        message: 'The requested Live Activity was not found.',
        activityId: 'activity-missing-123',
      },
      invoke: () =>
        api.updateLiveActivity({
          activityId: 'activity-missing-123',
          state: encodedLiveActivityState('BASE64_BROTLI_UPDATE'),
        }),
    },
    {
      name: 'end unknown activity',
      raw: {
        code: 'unknownId',
        message: rawNativeMessage,
        activityId: 'activity-missing-123',
      },
      expected: {
        code: 'unknownId',
        message: 'The requested Live Activity was not found.',
        activityId: 'activity-missing-123',
      },
      invoke: () =>
        api.endLiveActivity({
          activityId: 'activity-missing-123',
          state: encodedLiveActivityState('BASE64_BROTLI_END'),
        }),
    },
  ];

  for (const scenario of scenarios) {
    resetInvokeHarness();
    responses.push({ status: 'error', error: scenario.raw });

    await expect(scenario.invoke(), scenario.name).rejects.toEqual(
      scenario.expected,
    );
  }
});

test('resolved iOS widget error envelopes preserve fixed errors and widget correlation', async () => {
  const api = await loadPluginApi();
  const rawNativeMessage = 'raw-native-message-sentinel';
  const scenarios: Array<{
    readonly name: string;
    readonly raw: unknown;
    readonly expected: VoltraWidgetError;
  }> = [
    {
      name: 'malformed widget state',
      raw: { code: 'malformedState', message: rawNativeMessage },
      expected: {
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      },
    },
    {
      name: 'unknown widget',
      raw: {
        code: 'unknownWidget',
        message: rawNativeMessage,
        widgetId: 'missing-widget',
      },
      expected: {
        code: 'unknownWidget',
        message: 'The requested widget was not found.',
        widgetId: 'missing-widget',
      },
    },
  ];

  for (const scenario of scenarios) {
    resetInvokeHarness();
    responses.push({ status: 'error', error: scenario.raw });

    await expect(
      api.setWidgetState({
        widgetId: 'missing-widget',
        state: widgetFamilyJsonState('{"systemSmall":{}}'),
      }),
      scenario.name,
    ).rejects.toEqual(scenario.expected);
  }
});

test('malformed resolved iOS error envelopes remain unexpected native errors', async () => {
  const api = await loadPluginApi();
  const owner = { type: 'recordless.tonetempo.training' };
  const rawNativeMessage = 'raw-native-message-sentinel';
  const scenarios: Array<{
    readonly name: string;
    readonly response: unknown;
    readonly invoke: () => Promise<unknown>;
  }> = [
    {
      name: 'availability envelope without an error payload',
      response: { status: 'error' },
      invoke: () => api.getLiveActivityAvailability(owner),
    },
    {
      name: 'encoder envelope with a malformed-state error missing its message',
      response: { status: 'error', error: { code: 'malformedState' } },
      invoke: () =>
        api.encodeLiveActivityState({
          type: 'voltraPlainLiveActivityJson',
          uiJsonData: '{"ls":[]}',
        }),
    },
    {
      name: 'activity envelope with an unknown activity error missing its correlation',
      response: {
        status: 'error',
        error: { code: 'unknownId', message: rawNativeMessage },
      },
      invoke: () => api.startLiveActivity(startRequest()),
    },
    {
      name: 'widget envelope with an unknown widget error missing its correlation',
      response: {
        status: 'error',
        error: { code: 'unknownWidget', message: rawNativeMessage },
      },
      invoke: () =>
        api.setWidgetState({
          widgetId: 'missing-widget',
          state: widgetFamilyJsonState('{"systemSmall":{}}'),
        }),
    },
  ];

  for (const scenario of scenarios) {
    resetInvokeHarness();
    responses.push(scenario.response);

    await expectUnexpectedError(
      scenario.invoke(),
      api.VoltraLiveActivityUnexpectedError,
      'unrecognizedNativeError',
      rawNativeMessage,
    );
  }
});

test('malformed successful IPC responses fail closed as unexpected command response errors', async () => {
  const api = await loadPluginApi();
  const malformedResponses: Array<{
    readonly name: string;
    readonly value: unknown;
  }> = [
    { name: 'non-object response', value: 'activity-start-123' },
    { name: 'missing activityId', value: {} },
    { name: 'non-string activityId', value: { activityId: 17 } },
  ];

  for (const scenario of malformedResponses) {
    resetInvokeHarness();
    responses.push(scenario.value);

    await expectUnexpectedError(
      api.startLiveActivity(startRequest()),
      api.VoltraLiveActivityUnexpectedError,
      'invalidCommandResponse',
      scenario.value,
    );
  }
});

test('update and end reject native success responses whose IDs differ from the request ID', async () => {
  const api = await loadPluginApi();
  const mismatchedResponse = { activityId: 'activity-other' };

  responses.push(mismatchedResponse);
  await expectUnexpectedError(
    api.updateLiveActivity({
      activityId: 'activity-expected',
      state: encodedLiveActivityState('BASE64_BROTLI_UPDATE'),
    }),
    api.VoltraLiveActivityUnexpectedError,
    'mismatchedActivityId',
    mismatchedResponse,
  );

  resetInvokeHarness();
  responses.push(mismatchedResponse);
  await expectUnexpectedError(
    api.endLiveActivity({
      activityId: 'activity-expected',
      state: encodedLiveActivityState('BASE64_BROTLI_END'),
      dismissalPolicy: 'default',
    }),
    api.VoltraLiveActivityUnexpectedError,
    'mismatchedActivityId',
    mismatchedResponse,
  );
});

test('unrecognized native rejection payloads are unexpected errors instead of widened native variants', async () => {
  const api = await loadPluginApi();
  const unrecognizedNativePayloads: readonly unknown[] = [
    { code: 'timeout', message: 'ActivityKit timed out' },
    { code: 'unknownId', message: 'Missing activityId field' },
    {
      code: 'unsupportedOs',
      message: 'Wrong minimum version',
      minimumIosVersion: '17.0',
    },
    {
      code: 'unsupportedOs',
      message: 'Widget minimum must not satisfy live activity parser',
      minimumIosVersion: '14.0',
    },
  ];

  for (const payload of unrecognizedNativePayloads) {
    resetInvokeHarness();
    failures.push(payload);

    await expectUnexpectedError(
      api.startLiveActivity(startRequest()),
      api.VoltraLiveActivityUnexpectedError,
      'unrecognizedNativeError',
      payload,
    );
    expect(api.isVoltraLiveActivityNativeError(payload)).toBe(false);
  }
});

test('setWidgetState invokes the Voltra plugin with exact mutable widget command contract', async () => {
  const api = await loadPluginApi();
  responses.push({
    widgetId: 'tonetempo-proof',
    storageKeys: {
      widgetJson: 'Voltra_Widget_JSON_tonetempo-proof',
      widgetDeepLinkUrl: 'Voltra_Widget_DeepLinkURL_tonetempo-proof',
    },
    appGroupIdentifier: 'group.com.inkibra.tonetempo',
    reloadedKind: 'Voltra_Widget_tonetempo-proof',
  });
  const state = widgetFamilyJsonState(
    '{"systemSmall":{"type":"text","props":{"text":"Tempo 128"}}}',
  );

  await expect(
    api.setWidgetState({
      widgetId: 'tonetempo-proof',
      state,
      deepLinkUrl: 'nk-tonetempo://widget?runId=voltra-run-123',
    }),
  ).resolves.toEqual({
    widgetId: 'tonetempo-proof',
    storageKeys: {
      widgetJson: 'Voltra_Widget_JSON_tonetempo-proof',
      widgetDeepLinkUrl: 'Voltra_Widget_DeepLinkURL_tonetempo-proof',
    },
    appGroupIdentifier: 'group.com.inkibra.tonetempo',
    reloadedKind: 'Voltra_Widget_tonetempo-proof',
  });

  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:voltra|set_widget_state',
      args: {
        payload: {
          widgetId: 'tonetempo-proof',
          state: { uiJsonData: state.uiJsonData },
          deepLinkUrl: 'nk-tonetempo://widget?runId=voltra-run-123',
        },
      },
    },
  ]);
  expectNoTokenFields(capturedInvocations[0]?.args);
});

test('widget command errors retain addressed widget identity while redacting native payloads', async () => {
  const api = await loadPluginApi();
  const rawNativeMessage = 'raw-native-message-sentinel';
  const rawNativeCode = 'raw-native-code-sentinel';
  const nativeErrorCases: Array<{
    readonly name: string;
    readonly raw: unknown;
    readonly expected: VoltraWidgetError;
  }> = [
    {
      name: 'unsupportedOs',
      raw: {
        code: 'unsupportedOs',
        message: rawNativeMessage,
        minimumIosVersion: '14.0',
      },
      expected: {
        code: 'unsupportedOs',
        message: 'Voltra is unavailable on this operating system.',
        minimumIosVersion: '14.0',
      },
    },
    {
      name: 'malformedState',
      raw: { code: 'malformedState', message: rawNativeMessage },
      expected: {
        code: 'malformedState',
        message: 'Voltra state is malformed.',
      },
    },
    {
      name: 'unknownWidget',
      raw: {
        code: 'unknownWidget',
        message: rawNativeMessage,
        widgetId: 'missing-widget',
      },
      expected: {
        code: 'unknownWidget',
        message: 'The requested widget was not found.',
        widgetId: 'missing-widget',
      },
    },
    {
      name: 'missingAppGroup',
      raw: { code: 'missingAppGroup', message: rawNativeMessage },
      expected: {
        code: 'missingAppGroup',
        message: 'Voltra app group is unavailable.',
      },
    },
    {
      name: 'storageFailure',
      raw: {
        code: 'storageFailure',
        message: rawNativeMessage,
        nativeCode: rawNativeCode,
      },
      expected: {
        code: 'storageFailure',
        message: 'Voltra widget storage failed.',
      },
    },
  ];

  failures.push({
    code: 'unsupportedOs',
    message: rawNativeMessage,
    minimumIosVersion: '17.2',
  });
  await expectUnexpectedError(
    api.setWidgetState({
      widgetId: 'tonetempo-proof',
      state: widgetFamilyJsonState('{"systemSmall":{}}'),
    }),
    api.VoltraLiveActivityUnexpectedError,
    'unrecognizedNativeError',
  );

  for (const scenario of nativeErrorCases) {
    resetInvokeHarness();
    failures.push(scenario.raw);

    await expect(
      api.setWidgetState({
        widgetId: 'tonetempo-proof',
        state: widgetFamilyJsonState('{"systemSmall":{}}'),
      }),
      scenario.name,
    ).rejects.toEqual(scenario.expected);
    expect(api.isVoltraWidgetNativeError(scenario.raw), scenario.name).toBe(
      true,
    );
    const parsed = api.parseVoltraWidgetNativeError(scenario.raw);
    expect(parsed, scenario.name).toEqual(scenario.expected);
    expectNoRawErrorFields(parsed, [rawNativeMessage, rawNativeCode]);
  }
});

test('setWidgetState fails closed on malformed success and mismatched widget responses', async () => {
  const api = await loadPluginApi();
  const missingKeys = {
    widgetId: 'tonetempo-proof',
    appGroupIdentifier: 'group.com.inkibra.tonetempo',
    reloadedKind: 'Voltra_Widget_tonetempo-proof',
  };
  responses.push(missingKeys);
  await expectUnexpectedError(
    api.setWidgetState({
      widgetId: 'tonetempo-proof',
      state: widgetFamilyJsonState('{"systemSmall":{}}'),
    }),
    api.VoltraLiveActivityUnexpectedError,
    'invalidCommandResponse',
    missingKeys,
  );

  resetInvokeHarness();
  const mismatched = {
    widgetId: 'other-widget',
    storageKeys: {
      widgetJson: 'Voltra_Widget_JSON_other-widget',
      widgetDeepLinkUrl: 'Voltra_Widget_DeepLinkURL_other-widget',
    },
    appGroupIdentifier: 'group.com.inkibra.tonetempo',
    reloadedKind: 'Voltra_Widget_other-widget',
  };
  responses.push(mismatched);
  await expectUnexpectedError(
    api.setWidgetState({
      widgetId: 'tonetempo-proof',
      state: widgetFamilyJsonState('{"systemSmall":{}}'),
    }),
    api.VoltraLiveActivityUnexpectedError,
    'mismatchedWidgetId',
    mismatched,
  );
});

function proveVoltraPluginTypeContracts(
  UnexpectedError: VoltraLiveActivityUnexpectedErrorConstructor,
): void {
  const startRequestProof: StartLiveActivityRequest = {
    activityName: 'ToneTempo Live',
    state: encodedLiveActivityStateProof,
  };
  const updateRequest: UpdateLiveActivityRequest<'activity-1'> = {
    activityId: 'activity-1',
    state: encodedLiveActivityStateProof,
  };
  const endRequest: EndLiveActivityRequest<'activity-1'> = {
    activityId: 'activity-1',
    state: encodedLiveActivityStateProof,
    dismissalPolicy: 'default',
  };
  const widgetRequest: SetWidgetStateRequest<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    state: widgetFamilyJsonStateProof,
  };
  const widgetResult: SetWidgetStateResult<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    storageKeys: {
      widgetJson: 'Voltra_Widget_JSON_tonetempo-proof',
      widgetDeepLinkUrl: 'Voltra_Widget_DeepLinkURL_tonetempo-proof',
    },
    appGroupIdentifier: 'group.com.inkibra.tonetempo',
    reloadedKind: 'Voltra_Widget_tonetempo-proof',
  };
  const result: LiveActivityCommandResult = { activityId: 'activity-1' };
  const requestedLiteralResult: LiveActivityCommandResult<'activity-1'> = {
    activityId: 'activity-1',
  };
  const otherLiteralResult: LiveActivityCommandResult<'activity-2'> = {
    activityId: 'activity-2',
  };
  const error: VoltraLiveActivityError = {
    code: 'unknownId',
    message: 'The requested Live Activity was not found.',
    activityId: 'activity-1',
  };
  const unsupportedError: VoltraLiveActivityError = {
    code: 'unsupportedOs',
    message: 'Voltra is unavailable on this operating system.',
    minimumIosVersion: '17.2',
  };
  const widgetUnsupportedError: VoltraWidgetError = {
    code: 'unsupportedOs',
    message: 'Voltra is unavailable on this operating system.',
    minimumIosVersion: '14.0',
  };
  const nativeFailureWithoutCode: VoltraLiveActivityError = {
    code: 'nativeFailure',
    message: 'Voltra native command failed.',
  };
  const availabilityOwner = {
    type: 'ToneTempo.Training',
    capability: 'training-live-activity',
  } as const;
  const otherAvailabilityOwner = {
    type: 'ToneTempo.Distance',
    capability: 'distance-live-activity',
  } as const;
  const availabilityRequest: LiveActivityAvailabilityRequest<
    typeof availabilityOwner
  > = { owner: availabilityOwner };
  const availableAvailability: LiveActivityAvailability<
    typeof availabilityOwner
  > = { owner: availabilityOwner, available: true };
  const deniedAvailabilityReason: LiveActivityAvailabilityUnavailableReason = {
    code: 'deniedAuthorization',
    message: 'Live Activity authorization was denied.',
  };
  const deniedAvailability: LiveActivityAvailability<typeof availabilityOwner> =
    {
      owner: availabilityOwner,
      available: false,
      unavailableReason: deniedAvailabilityReason,
    };
  const unsupportedAvailabilityReason: LiveActivityAvailabilityUnavailableReason =
    {
      code: 'unsupportedOs',
      message: 'Voltra is unavailable on this operating system.',
      minimumIosVersion: '17.2',
    };
  const unsupportedAvailability: LiveActivityAvailability<
    typeof availabilityOwner
  > = {
    owner: availabilityOwner,
    available: false,
    unavailableReason: unsupportedAvailabilityReason,
  };

  void encodeLiveActivityStateProof(plainLiveActivityJsonStateProof);
  const encodedStartRequest: StartLiveActivityRequest = {
    activityName: 'ToneTempo Live',
    state: encodedLiveActivityStateProof,
  };
  const widgetFamilyRequest: SetWidgetStateRequest<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    state: widgetFamilyJsonStateProof,
  };

  const startWithPlainLiveJson: StartLiveActivityRequest = {
    activityName: 'ToneTempo Live',
    // @ts-expect-error native live activity commands require encoded state, not raw Voltra Live Activity JSON.
    state: plainLiveActivityJsonStateProof,
  };
  const startWithWidgetFamilyJson: StartLiveActivityRequest = {
    activityName: 'ToneTempo Live',
    // @ts-expect-error native live activity commands must not accept WidgetFamily JSON.
    state: widgetFamilyJsonStateProof,
  };
  // @ts-expect-error the native encoder input is raw Voltra Live Activity JSON, not already encoded state.
  void encodeLiveActivityStateProof(encodedLiveActivityStateProof);
  // @ts-expect-error the native encoder input is raw Voltra Live Activity JSON, not WidgetFamily JSON.
  void encodeLiveActivityStateProof(widgetFamilyJsonStateProof);
  const widgetWithEncodedLiveState: SetWidgetStateRequest<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    // @ts-expect-error widget state updates require WidgetFamily JSON, not encoded Live Activity state.
    state: encodedLiveActivityStateProof,
  };
  const widgetWithPlainLiveJson: SetWidgetStateRequest<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    // @ts-expect-error widget state updates require WidgetFamily JSON, not raw Voltra Live Activity JSON.
    state: plainLiveActivityJsonStateProof,
  };
  void encodedStartRequest;
  void widgetFamilyRequest;
  void startWithPlainLiveJson;
  void startWithWidgetFamilyJson;
  void widgetWithEncodedLiveState;
  void widgetWithPlainLiveJson;
  const untaggedUiJsonState = { uiJsonData: 'UNTAGGED_UI_JSON' };
  // @ts-expect-error the native encoder requires the raw Live Activity JSON discriminant, not an untagged uiJsonData bag.
  void encodeLiveActivityStateProof(untaggedUiJsonState);
  const startWithUntaggedState: StartLiveActivityRequest = {
    activityName: 'ToneTempo Live',
    // @ts-expect-error startLiveActivity requires an encoded-state discriminant, not an untagged uiJsonData bag.
    state: untaggedUiJsonState,
  };
  const updateWithUntaggedState: UpdateLiveActivityRequest<'activity-1'> = {
    activityId: 'activity-1',
    // @ts-expect-error updateLiveActivity requires an encoded-state discriminant, not an untagged uiJsonData bag.
    state: untaggedUiJsonState,
  };
  const endWithUntaggedState: EndLiveActivityRequest<'activity-1'> = {
    activityId: 'activity-1',
    // @ts-expect-error endLiveActivity requires an encoded-state discriminant, not an untagged uiJsonData bag.
    state: untaggedUiJsonState,
  };
  const widgetWithUntaggedState: SetWidgetStateRequest<'tonetempo-proof'> = {
    widgetId: 'tonetempo-proof',
    // @ts-expect-error setWidgetState requires a WidgetFamily JSON discriminant, not an untagged uiJsonData bag.
    state: untaggedUiJsonState,
  };
  void startWithUntaggedState;
  void updateWithUntaggedState;
  void endWithUntaggedState;
  void widgetWithUntaggedState;

  const requireEndLiveActivityRequest = (
    _request: EndLiveActivityRequest,
  ): void => undefined;
  requireEndLiveActivityRequest(
    // @ts-expect-error ending an activity must always send the final uiJsonData content state.
    { activityId: 'activity-1' },
  );
  const requireLiveActivityError = (_error: VoltraLiveActivityError): void =>
    undefined;
  requireLiveActivityError(
    // @ts-expect-error unsupportedOs requires the owner-declared minimum iOS version field.
    {
      code: 'unsupportedOs',
      message: 'Voltra is unavailable on this operating system.',
    },
  );
  const unsupportedWrongMinimum: VoltraLiveActivityError = {
    code: 'unsupportedOs',
    message: 'Voltra is unavailable on this operating system.',
    // @ts-expect-error unsupportedOs only permits the native contract's exact minimum version literal.
    minimumIosVersion: '17.0',
  };
  requireLiveActivityError(
    // @ts-expect-error unknownId requires the rejected activityId field.
    {
      code: 'unknownId',
      message: 'The requested Live Activity was not found.',
    },
  );
  const deniedWithActivityId: VoltraLiveActivityError = {
    code: 'deniedAuthorization',
    message: 'Live Activity authorization was denied.',
    // @ts-expect-error deniedAuthorization must not expose unknownId-only fields.
    activityId: 'activity-1',
  };
  const malformedWithNativeCode: VoltraLiveActivityError = {
    code: 'malformedState',
    message: 'Voltra state is malformed.',
    // @ts-expect-error malformedState must not expose nativeFailure-only fields.
    nativeCode: 'ActivityKitErrorDomain/409',
  };
  const impossibleVariant: VoltraLiveActivityError = {
    // @ts-expect-error unrecognized native codes are classified as unexpected errors, not Voltra native variants.
    code: 'timeout',
    message: 'Voltra native command failed.',
  };
  // @ts-expect-error a checked update result cannot echo a different literal request activity ID.
  const updateResultForDifferentId: LiveActivityCommandResult<
    typeof updateRequest.activityId
  > = otherLiteralResult;
  // @ts-expect-error a checked end result cannot echo a different literal request activity ID.
  const endResultForDifferentId: LiveActivityCommandResult<
    typeof endRequest.activityId
  > = otherLiteralResult;

  const availabilityRequestWithIncompleteOwner: LiveActivityAvailabilityRequest<
    typeof availabilityOwner
  > = {
    // @ts-expect-error availability requests preserve the exact owner parameter type.
    owner: { type: 'ToneTempo.Training' },
  };
  const availabilityOwnerWithExcess: LiveActivityAvailabilityOwner = {
    type: 'ToneTempo.Training',
    // @ts-expect-error the public availability owner boundary rejects excess owner keys unless the caller supplies a narrower generic owner.
    capability: 'training-live-activity',
  };
  const availableWithUnavailableReason: LiveActivityAvailability<
    typeof availabilityOwner
  > = {
    owner: availabilityOwner,
    available: true,
    // @ts-expect-error available availability proofs must not carry an unavailable reason.
    unavailableReason: deniedAvailabilityReason,
  };
  const requireAvailability = (
    _availability: LiveActivityAvailability<typeof availabilityOwner>,
  ): void => undefined;
  requireAvailability(
    // @ts-expect-error unavailable availability proofs must carry the exact denied/unsupported reason.
    { owner: availabilityOwner, available: false },
  );
  const unsupportedAvailabilityWrongMinimum: LiveActivityAvailabilityUnavailableReason =
    {
      code: 'unsupportedOs',
      message: 'Voltra is unavailable on this operating system.',
      // @ts-expect-error unsupportedOs availability reasons only accept the native contract's exact iOS 17.2 minimum.
      minimumIosVersion: '17.0',
    };
  const deniedAvailabilityWithMinimum: LiveActivityAvailabilityUnavailableReason =
    {
      code: 'deniedAuthorization',
      message: 'Live Activity authorization was denied.',
      // @ts-expect-error deniedAuthorization availability reasons must not expose unsupportedOs-only minimum version data.
      minimumIosVersion: '17.2',
    };
  const availabilityForDifferentOwner: LiveActivityAvailability<
    typeof availabilityOwner
  > = {
    // @ts-expect-error availability results preserve the exact owner identity supplied at the checked boundary.
    owner: otherAvailabilityOwner,
    available: true,
  };
  void unsupportedError;
  void nativeFailureWithoutCode;
  void availabilityRequest;
  void availableAvailability;
  void deniedAvailability;
  void unsupportedAvailability;
  void unsupportedWrongMinimum;
  void deniedWithActivityId;
  void malformedWithNativeCode;
  void impossibleVariant;
  void updateResultForDifferentId;
  void endResultForDifferentId;
  void availabilityRequestWithIncompleteOwner;
  void availabilityOwnerWithExcess;
  void availableWithUnavailableReason;
  void unsupportedAvailabilityWrongMinimum;
  void deniedAvailabilityWithMinimum;
  void availabilityForDifferentOwner;

  const widgetResultForDifferentId: SetWidgetStateResult<
    typeof widgetRequest.widgetId
  > = {
    ...widgetResult,
    // @ts-expect-error mutable widget results preserve literal widget ID equality at checked boundaries.
    widgetId: 'other-widget',
  };
  void widgetUnsupportedError;
  void widgetResultForDifferentId;

  // @ts-expect-error command requests must not expose ActivityKit push tokens to the guest.
  startRequestProof.pushToken;
  // @ts-expect-error command requests must not expose ActivityKit update tokens to the guest.
  updateRequest.activityUpdateToken;
  // @ts-expect-error command requests must not expose APNS input push tokens to the guest.
  endRequest.inputPushToken;
  // @ts-expect-error command results are same-ID echoes only, never token carriers.
  result.token;
  // @ts-expect-error command results preserve literal activity ID equality at checked update/end boundaries.
  requestedLiteralResult.activityId = otherLiteralResult.activityId;
  // @ts-expect-error widget command requests do not expose token fields.
  widgetRequest.pushToken;
  // @ts-expect-error widget command results do not expose token fields.
  widgetResult.token;
  // @ts-expect-error structured errors do not expose raw native token material.
  error.token;

  // @ts-expect-error unexpected errors derive the fixed message from their closed code and reject caller-supplied messages.
  new UnexpectedError('invalidCommandResponse', 'caller-controlled message');
}
void proveVoltraPluginTypeContracts;

test('encodeVoltraAlarmPresentation encodes each layout natively and carries the controls settings', async () => {
  const api = await loadPluginApi();
  const layout = (text: string) =>
    ({
      type: 'voltraPlainLiveActivityJson',
      uiJsonData: `{"v":1,"ls":{"t":0,"c":"${text}"}}`,
    }) satisfies PlainLiveActivityJsonState;
  responses.push({ uiJsonData: 'ENCODED_COUNTDOWN' });
  responses.push({ uiJsonData: 'ENCODED_PAUSED' });

  const presentation = await api.encodeVoltraAlarmPresentation({
    countdown: layout('counting'),
    paused: layout('paused'),
    controls: { placement: 'trailing', diameter: 48, primaryStyle: 'tinted' },
  });

  expect(JSON.parse(presentation)).toEqual({
    countdown: 'ENCODED_COUNTDOWN',
    paused: 'ENCODED_PAUSED',
    controls: { placement: 'trailing', diameter: 48, primaryStyle: 'tinted' },
  });
  expect(capturedInvocations.map((call) => call.command)).toEqual([
    'plugin:voltra|encode_live_activity_state',
    'plugin:voltra|encode_live_activity_state',
  ]);
});
