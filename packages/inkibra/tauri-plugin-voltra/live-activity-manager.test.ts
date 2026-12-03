import { expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type {
  EncodedLiveActivityState,
  EndLiveActivityRequest,
  LiveActivityAvailabilityOwner,
  LiveActivityCommandResult,
  PlainLiveActivityJsonState,
  SetWidgetStateRequest,
  SetWidgetStateResult,
  StartLiveActivityRequest,
  UpdateLiveActivityRequest,
  VoltraActivityOwner,
  VoltraEncodedLiveActivityStateSha256,
  VoltraLifecycleOperations,
  VoltraLiveActivityCommandError,
  VoltraLiveActivityIntent,
  VoltraLiveActivitySyncResult,
  VoltraLiveActivityUnexpectedErrorCode,
  VoltraRenderedLiveActivityStateSha256,
  VoltraWidgetCommandError,
  WidgetFamilyJsonState,
} from './index';
import {
  createVoltraLiveActivityManager,
  VoltraLiveActivityUnexpectedError,
} from './index';

type FixtureOwner = VoltraActivityOwner<string>;
type FixtureWidgetId = 'summary' | 'detail';
declare const renderedHash: VoltraRenderedLiveActivityStateSha256;
declare const encodedHash: VoltraEncodedLiveActivityStateSha256;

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

type Deferred<T> = {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
};

function deferred<T>(): Deferred<T> {
  let resolveValue: ((value: T) => void) | undefined;
  let rejectValue: ((error: unknown) => void) | undefined;
  const promise = new Promise<T>((resolve, reject) => {
    resolveValue = resolve;
    rejectValue = reject;
  });
  if (resolveValue === undefined || rejectValue === undefined)
    throw new Error('deferred callbacks were not initialized');
  return { promise, resolve: resolveValue, reject: rejectValue };
}

function liveState(name: string): PlainLiveActivityJsonState {
  return {
    type: 'voltraPlainLiveActivityJson',
    uiJsonData: `{"name":"${name}"}`,
  };
}

function encodedState(name: string): EncodedLiveActivityState {
  return {
    type: 'voltraEncodedLiveActivityState',
    uiJsonData: `encoded:${name}`,
  };
}

function widgetState(name: string): WidgetFamilyJsonState {
  return {
    type: 'voltraWidgetFamilyJson',
    uiJsonData: `{"widget":"${name}"}`,
  };
}

function activitySuccess<I extends string>(
  activityId: I,
): LiveActivityCommandResult<I> {
  return { activityId };
}

function widgetSuccess<I extends string>(widgetId: I): SetWidgetStateResult<I> {
  return {
    widgetId,
    storageKeys: {
      widgetJson: `Voltra_Widget_JSON_${widgetId}`,
      widgetDeepLinkUrl: `Voltra_Widget_DeepLinkURL_${widgetId}`,
    },
    appGroupIdentifier: 'group.fixture.voltra',
    reloadedKind: `Voltra_Widget_${widgetId}`,
  };
}

function mismatchedActivitySuccess<I extends string>(
  activityId: I,
): LiveActivityCommandResult<I> {
  const result = activitySuccess(activityId);
  if (!Reflect.set(result, 'activityId', `${activityId}-mismatched`))
    throw new Error('failed to inject mismatched activity ID');
  return result;
}

function mismatchedWidgetSuccess<I extends string>(
  widgetId: I,
): SetWidgetStateResult<I> {
  const result = widgetSuccess(widgetId);
  if (!Reflect.set(result, 'widgetId', `${widgetId}-mismatched`))
    throw new Error('failed to inject mismatched widget ID');
  return result;
}

function owner(id: string): FixtureOwner {
  return { namespace: 'fixture', id };
}

function activeIntent(input: {
  readonly owner: FixtureOwner;
  readonly name: string;
  readonly pendingPolicy?: 'preserve' | 'replace-pending-active';
  readonly replacementKey?: string;
  readonly widgets?: VoltraLiveActivityIntent<
    FixtureOwner,
    FixtureWidgetId
  >['widgets'];
}): VoltraLiveActivityIntent<FixtureOwner, FixtureWidgetId> {
  return {
    owner: input.owner,
    lifecycle: 'active',
    activityName: `Fixture ${input.name}`,
    state: liveState(input.name),
    deepLinkUrl: `fixture://activity/${input.name}`,
    staleDateMillis: input.name.length,
    relevanceScore: 0.5,
    widgets: input.widgets,
    replacementKey: input.replacementKey,
    pendingPolicy: input.pendingPolicy,
  };
}

function endedIntent(input: {
  readonly owner: FixtureOwner;
  readonly name: string;
  readonly widgets?: VoltraLiveActivityIntent<
    FixtureOwner,
    FixtureWidgetId
  >['widgets'];
}): VoltraLiveActivityIntent<FixtureOwner, FixtureWidgetId> {
  return {
    owner: input.owner,
    lifecycle: 'ended',
    state: liveState(input.name),
    dismissalPolicy: 'immediate',
    staleDateMillis: input.name.length,
    relevanceScore: 0.1,
    widgets: input.widgets,
  };
}

type ExpectedActivityOutcome =
  | {
      readonly operation: 'start' | 'update' | 'end';
      readonly activityId: string;
      readonly encodedStateName: string;
    }
  | {
      readonly operation:
        'ignored-terminal' | 'ignored-after-terminal' | 'superseded';
    };

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function renderedHashForStateName(name: string): string {
  return sha256Hex(liveState(name).uiJsonData);
}

function encodedHashForStateName(name: string): string {
  return sha256Hex(encodedState(liveState(name).uiJsonData).uiJsonData);
}

function expectActivity(
  result: VoltraLiveActivitySyncResult<FixtureOwner>,
  expected: ExpectedActivityOutcome,
): void {
  expect(result.activity.status).toBe('ok');
  if (result.activity.status !== 'ok')
    throw new Error('expected activity success');
  if (
    expected.operation === 'start' ||
    expected.operation === 'update' ||
    expected.operation === 'end'
  ) {
    const value = result.activity.value;
    expect(value.operation).toBe(expected.operation);
    if (!('activityId' in value))
      throw new Error('expected identified activity operation');
    expect(value.activityId).toBe(expected.activityId);
    expect(
      value.renderedStateSha256 ===
        renderedHashForStateName(expected.encodedStateName),
    ).toBe(true);
    expect(
      value.encodedStateSha256 ===
        encodedHashForStateName(expected.encodedStateName),
    ).toBe(true);
    return;
  }
  expect(result.activity.value).toEqual({ operation: expected.operation });
  expect(result.activity.value).not.toHaveProperty('activityId');
  expect(result.activity.value).not.toHaveProperty('renderedStateSha256');
  expect(result.activity.value).not.toHaveProperty('encodedStateSha256');
}

function expectActivityError(
  result: VoltraLiveActivitySyncResult<FixtureOwner>,
  error: VoltraLiveActivityCommandError,
): void {
  const activity = result.activity;
  expect(activity.status).toBe('error');
  if (activity.status !== 'error') throw new Error('expected activity error');
  expect(activity.error).toEqual(error);
  expect(activity.error).not.toHaveProperty('nativeCode');
}

function expectUnexpectedError(
  error: VoltraLiveActivityCommandError | VoltraWidgetCommandError,
  expectedCode: VoltraLiveActivityUnexpectedErrorCode,
): void {
  expect(error).toBeInstanceOf(VoltraLiveActivityUnexpectedError);
  if (!(error instanceof VoltraLiveActivityUnexpectedError))
    throw new Error(`expected unexpected error ${expectedCode}`);
  const expected = unexpectedErrorCases.find(
    (scenario) => scenario.code === expectedCode,
  );
  if (expected === undefined)
    throw new Error(`missing unexpected error fixture for ${expectedCode}`);
  expect(error.code).toBe(expectedCode);
  expect(error.message).toBe(expected.message);
  expect(error).not.toHaveProperty('value');
  expect(error).not.toHaveProperty('nativeCode');
}

type RecordedOperationCalls = {
  readonly availability: LiveActivityAvailabilityOwner[];
  readonly encode: PlainLiveActivityJsonState[];
  readonly start: StartLiveActivityRequest[];
  readonly update: UpdateLiveActivityRequest[];
  readonly end: EndLiveActivityRequest[];
  readonly widget: SetWidgetStateRequest[];
};

type RecordedLifecycleOperations = VoltraLifecycleOperations & {
  readonly calls: RecordedOperationCalls;
};

function createOperations(
  overrides: Partial<VoltraLifecycleOperations> = {},
): RecordedLifecycleOperations {
  const calls: RecordedOperationCalls = {
    availability: [],
    encode: [],
    start: [],
    update: [],
    end: [],
    widget: [],
  };
  let nextActivityNumber = 1;
  const operations: VoltraLifecycleOperations = {
    getLiveActivityAvailability: async (availabilityOwner) => {
      calls.availability.push(availabilityOwner);
      return { owner: availabilityOwner, available: true };
    },
    encodeLiveActivityState: async (payload) => {
      calls.encode.push(payload);
      return encodedState(payload.uiJsonData);
    },
    startLiveActivity: async (payload) => {
      calls.start.push(payload);
      const activityId = `activity-${nextActivityNumber}`;
      nextActivityNumber += 1;
      return activitySuccess(activityId);
    },
    updateLiveActivity: async (payload) => {
      calls.update.push(payload);
      return activitySuccess(payload.activityId);
    },
    endLiveActivity: async (payload) => {
      calls.end.push(payload);
      return activitySuccess(payload.activityId);
    },
    setWidgetState: async (payload) => {
      calls.widget.push(payload);
      return widgetSuccess(payload.widgetId);
    },
    ...overrides,
  };
  return { ...operations, calls };
}

async function readyManager(operations: VoltraLifecycleOperations) {
  const result = await createVoltraLiveActivityManager<
    FixtureOwner,
    FixtureWidgetId
  >({
    availabilityOwner: { type: 'fixture-availability' },
    operations,
  });
  expect(result.status).toBe('ready');
  if (result.status !== 'ready')
    throw new Error('expected manager to be ready');
  return result.manager;
}

async function waitForEventCount(
  events: readonly string[],
  count: number,
): Promise<void> {
  for (let turn = 0; turn < 200; turn += 1) {
    if (events.length >= count) return;
    await new Promise<void>((resolve) => {
      const channel = new MessageChannel();
      channel.port1.onmessage = () => {
        channel.port1.close();
        channel.port2.close();
        resolve();
      };
      channel.port2.postMessage(undefined);
    });
  }
  expect(events).toHaveLength(count);
}

test('manager preserves same-owner start, update, end identity and ordering', async () => {
  const operations = createOperations();
  const manager = await readyManager(operations);
  const fixtureOwner = owner('same-owner');

  const started = await manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'start' }),
  );
  expectActivity(started, {
    operation: 'start',
    activityId: 'activity-1',
    encodedStateName: 'start',
  });
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  const updated = await manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'update' }),
  );
  expectActivity(updated, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'update',
  });
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  const ended = await manager.sync(
    endedIntent({ owner: fixtureOwner, name: 'end' }),
  );
  expectActivity(ended, {
    operation: 'end',
    activityId: 'activity-1',
    encodedStateName: 'end',
  });
  expect(manager.getActivityId(fixtureOwner)).toBeUndefined();

  expect(operations.calls.start.map((payload) => payload.activityName)).toEqual(
    ['Fixture start'],
  );
  expect(operations.calls.update.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(operations.calls.encode.map((payload) => payload.uiJsonData)).toEqual([
    liveState('start').uiJsonData,
    liveState('update').uiJsonData,
    liveState('end').uiJsonData,
  ]);
  expect([
    operations.calls.start[0]?.state,
    operations.calls.update[0]?.state,
    operations.calls.end[0]?.state,
  ]).toEqual([
    encodedState(liveState('start').uiJsonData),
    encodedState(liveState('update').uiJsonData),
    encodedState(liveState('end').uiJsonData),
  ]);
});

test('manager isolates owner queues so independent owners can proceed concurrently', async () => {
  const firstStart = deferred<void>();
  const operations = createOperations({
    startLiveActivity: async (payload) => {
      operations.calls.start.push(payload);
      if (payload.activityName === 'Fixture slow') {
        await firstStart.promise;
        return { activityId: 'activity-slow' };
      }
      return { activityId: 'activity-fast' };
    },
  });
  const manager = await readyManager(operations);

  const slow = manager.sync(
    activeIntent({ owner: owner('slow'), name: 'slow' }),
  );
  await Promise.resolve();
  const fast = await manager.sync(
    activeIntent({ owner: owner('fast'), name: 'fast' }),
  );
  expectActivity(fast, {
    operation: 'start',
    activityId: 'activity-fast',
    encodedStateName: 'fast',
  });
  expect(manager.getActivityId(owner('fast'))).toBe('activity-fast');

  firstStart.resolve();
  expectActivity(await slow, {
    operation: 'start',
    activityId: 'activity-slow',
    encodedStateName: 'slow',
  });
  expect(operations.calls.start.map((payload) => payload.activityName)).toEqual(
    ['Fixture slow', 'Fixture fast'],
  );
});

test('manager reconstructs code-only unexpected errors from injected lifecycle operations', async () => {
  for (const scenario of unexpectedErrorCases) {
    const injected = new VoltraLiveActivityUnexpectedError(scenario.code);
    const operations = createOperations({
      startLiveActivity: async () => {
        throw injected;
      },
    });
    const manager = await readyManager(operations);
    const result = await manager.sync(
      activeIntent({
        owner: owner(`unexpected-${scenario.code}`),
        name: scenario.code,
      }),
    );

    expect(result.activity.status, scenario.code).toBe('error');
    if (result.activity.status !== 'error')
      throw new Error(`expected ${scenario.code} to fail`);
    const error = result.activity.error;
    expect(error, scenario.code).toBeInstanceOf(
      VoltraLiveActivityUnexpectedError,
    );
    if (!(error instanceof VoltraLiveActivityUnexpectedError))
      throw new Error(`expected ${scenario.code} to remain unexpected`);
    expect(error, scenario.code).not.toBe(injected);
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
test('manager recovers after start and update failures without poisoning the owner queue', async () => {
  const rawStartFailure: unknown = {
    code: 'nativeFailure',
    message: 'raw-start-failure-sentinel',
    nativeCode: 'raw-start-native-code-sentinel',
  };
  const rawUpdateFailure: unknown = {
    code: 'nativeFailure',
    message: 'raw-update-failure-sentinel',
    nativeCode: 'raw-update-native-code-sentinel',
  };
  const startFailure = {
    code: 'nativeFailure',
    message: 'Voltra native command failed.',
  } as const;
  const updateFailure = {
    code: 'nativeFailure',
    message: 'Voltra native command failed.',
  } as const;
  let startAttempts = 0;
  let updateAttempts = 0;
  const operations = createOperations({
    startLiveActivity: async (payload) => {
      operations.calls.start.push(payload);
      startAttempts += 1;
      if (startAttempts === 1) throw rawStartFailure;
      return { activityId: 'recovered-activity' };
    },
    updateLiveActivity: async (payload) => {
      operations.calls.update.push(payload);
      updateAttempts += 1;
      if (updateAttempts === 1) throw rawUpdateFailure;
      return { activityId: payload.activityId };
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('recovery');

  expectActivityError(
    await manager.sync(
      activeIntent({ owner: fixtureOwner, name: 'bad-start' }),
    ),
    startFailure,
  );
  expect(manager.getActivityId(fixtureOwner)).toBeUndefined();

  expectActivity(
    await manager.sync(
      activeIntent({ owner: fixtureOwner, name: 'good-start' }),
    ),
    {
      operation: 'start',
      activityId: 'recovered-activity',
      encodedStateName: 'good-start',
    },
  );
  expectActivityError(
    await manager.sync(
      activeIntent({ owner: fixtureOwner, name: 'bad-update' }),
    ),
    updateFailure,
  );
  expect(manager.getActivityId(fixtureOwner)).toBe('recovered-activity');
  expectActivity(
    await manager.sync(
      activeIntent({ owner: fixtureOwner, name: 'good-update' }),
    ),
    {
      operation: 'update',
      activityId: 'recovered-activity',
      encodedStateName: 'good-update',
    },
  );
});

test('manager rejects injected mismatched success IDs without poisoning established activity identity', async () => {
  let updateAttempts = 0;
  let endAttempts = 0;
  const operations = createOperations({
    updateLiveActivity: async (payload) => {
      operations.calls.update.push(payload);
      updateAttempts += 1;
      return updateAttempts === 1
        ? mismatchedActivitySuccess(payload.activityId)
        : activitySuccess(payload.activityId);
    },
    endLiveActivity: async (payload) => {
      operations.calls.end.push(payload);
      endAttempts += 1;
      return endAttempts === 1
        ? mismatchedActivitySuccess(payload.activityId)
        : activitySuccess(payload.activityId);
    },
    setWidgetState: async (payload) => {
      operations.calls.widget.push(payload);
      return mismatchedWidgetSuccess(payload.widgetId);
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('injected-mismatch');

  expectActivity(
    await manager.sync(activeIntent({ owner: fixtureOwner, name: 'start' })),
    { operation: 'start', activityId: 'activity-1', encodedStateName: 'start' },
  );

  const rejectedUpdate = await manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'mismatched-update' }),
  );
  expect(rejectedUpdate.activity.status).toBe('error');
  if (rejectedUpdate.activity.status !== 'error')
    throw new Error('expected mismatched update to fail');
  expectUnexpectedError(rejectedUpdate.activity.error, 'mismatchedActivityId');
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  expectActivity(
    await manager.sync(
      activeIntent({ owner: fixtureOwner, name: 'recovered' }),
    ),
    {
      operation: 'update',
      activityId: 'activity-1',
      encodedStateName: 'recovered',
    },
  );

  const mismatchedWidget = await manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'mismatched-widget',
      widgets: [{ widgetId: 'summary', state: widgetState('mismatched') }],
    }),
  );
  expectActivity(mismatchedWidget, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'mismatched-widget',
  });
  const widgetOutcome = mismatchedWidget.widgets[0];
  if (widgetOutcome === undefined)
    throw new Error('expected mismatched widget outcome');
  expect(widgetOutcome.widgetId).toBe('summary');
  expect(widgetOutcome.outcome.status).toBe('error');
  if (widgetOutcome.outcome.status !== 'error')
    throw new Error('expected mismatched widget to fail');
  expectUnexpectedError(widgetOutcome.outcome.error, 'mismatchedWidgetId');
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  const rejectedEnd = await manager.sync(
    endedIntent({ owner: fixtureOwner, name: 'mismatched-end' }),
  );
  expect(rejectedEnd.activity.status).toBe('error');
  if (rejectedEnd.activity.status !== 'error')
    throw new Error('expected mismatched end to fail');
  expectUnexpectedError(rejectedEnd.activity.error, 'mismatchedActivityId');
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  expectActivity(
    await manager.sync(
      endedIntent({ owner: fixtureOwner, name: 'recovered-end' }),
    ),
    {
      operation: 'end',
      activityId: 'activity-1',
      encodedStateName: 'recovered-end',
    },
  );
  expect(manager.getActivityId(fixtureOwner)).toBeUndefined();
  expect(operations.calls.update.map((payload) => payload.activityId)).toEqual([
    'activity-1',
    'activity-1',
    'activity-1',
  ]);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
    'activity-1',
  ]);
});

test('manager skips encoding no-identity terminals while still settling their addressed widgets', async () => {
  const operations = createOperations();
  const manager = await readyManager(operations);
  const result = await manager.sync(
    endedIntent({
      owner: owner('no-identity-terminal'),
      name: 'terminal',
      widgets: [{ widgetId: 'summary', state: widgetState('terminal') }],
    }),
  );

  expectActivity(result, { operation: 'ignored-terminal' });
  expect(operations.calls.encode).toEqual([]);
  expect(operations.calls.end).toEqual([]);
  expect(result.widgets).toEqual([
    {
      widgetId: 'summary',
      outcome: {
        status: 'ok',
        value: expect.objectContaining({ widgetId: 'summary' }),
      },
    },
  ]);
});

test.each(['update', 'end'] as const)(
  'manager clears identity after unknownId $name failure so the next active intent starts anew',
  async (operation) => {
    const rawUnknownId: unknown = {
      code: 'unknownId',
      message: 'raw-unknown-activity-sentinel',
      activityId: 'activity-1',
      nativeCode: 'raw-unknown-native-code-sentinel',
    };
    const unknownId = {
      code: 'unknownId',
      message: 'The requested Live Activity was not found.',
      activityId: 'activity-1',
    } as const;
    const operations = createOperations({
      updateLiveActivity: async (payload) => {
        operations.calls.update.push(payload);
        throw rawUnknownId;
      },
      endLiveActivity: async (payload) => {
        operations.calls.end.push(payload);
        throw rawUnknownId;
      },
    });
    const manager = await readyManager(operations);
    const fixtureOwner = owner(`unknown-id-${operation}`);

    expectActivity(
      await manager.sync(activeIntent({ owner: fixtureOwner, name: 'start' })),
      {
        operation: 'start',
        activityId: 'activity-1',
        encodedStateName: 'start',
      },
    );
    const failed = await manager.sync(
      operation === 'update'
        ? activeIntent({ owner: fixtureOwner, name: 'missing' })
        : endedIntent({ owner: fixtureOwner, name: 'missing' }),
    );
    expectActivityError(failed, unknownId);
    expect(manager.getActivityId(fixtureOwner)).toBeUndefined();

    expectActivity(
      await manager.sync(
        activeIntent({ owner: fixtureOwner, name: 'restarted' }),
      ),
      {
        operation: 'start',
        activityId: 'activity-2',
        encodedStateName: 'restarted',
      },
    );
    expect(
      operations.calls.start.map((payload) => payload.activityName),
    ).toEqual(['Fixture start', 'Fixture restarted']);
  },
);

test('manager keeps delimiter-colliding owner identities isolated', async () => {
  const operations = createOperations();
  const manager = await readyManager(operations);
  const first: FixtureOwner = { namespace: 'a', id: 'b:c' };
  const second: FixtureOwner = { namespace: 'a:b', id: 'c' };

  expectActivity(
    await manager.sync(activeIntent({ owner: first, name: 'first-start' })),
    {
      operation: 'start',
      activityId: 'activity-1',
      encodedStateName: 'first-start',
    },
  );
  expectActivity(
    await manager.sync(activeIntent({ owner: second, name: 'second-start' })),
    {
      operation: 'start',
      activityId: 'activity-2',
      encodedStateName: 'second-start',
    },
  );
  expectActivity(
    await manager.sync(activeIntent({ owner: first, name: 'first-update' })),
    {
      operation: 'update',
      activityId: 'activity-1',
      encodedStateName: 'first-update',
    },
  );
  expectActivity(
    await manager.sync(activeIntent({ owner: second, name: 'second-update' })),
    {
      operation: 'update',
      activityId: 'activity-2',
      encodedStateName: 'second-update',
    },
  );
});

test('manager retains failed end handles for retry and ignores terminals after a successful end', async () => {
  const rawEndFailure: unknown = {
    code: 'nativeFailure',
    message: 'raw-end-failure-sentinel',
    nativeCode: 'raw-end-native-code-sentinel',
  };
  const endFailure = {
    code: 'nativeFailure',
    message: 'Voltra native command failed.',
  } as const;
  let endAttempts = 0;
  const operations = createOperations({
    endLiveActivity: async (payload) => {
      operations.calls.end.push(payload);
      endAttempts += 1;
      if (endAttempts === 1) throw rawEndFailure;
      return { activityId: payload.activityId };
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('end-retry');

  expectActivity(
    await manager.sync(activeIntent({ owner: fixtureOwner, name: 'start' })),
    { operation: 'start', activityId: 'activity-1', encodedStateName: 'start' },
  );
  expectActivityError(
    await manager.sync(endedIntent({ owner: fixtureOwner, name: 'bad-end' })),
    endFailure,
  );
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');

  expectActivity(
    await manager.sync(endedIntent({ owner: fixtureOwner, name: 'good-end' })),
    {
      operation: 'end',
      activityId: 'activity-1',
      encodedStateName: 'good-end',
    },
  );
  expect(manager.getActivityId(fixtureOwner)).toBeUndefined();

  expectActivity(
    await manager.sync(
      endedIntent({ owner: fixtureOwner, name: 'duplicate-end' }),
    ),
    { operation: 'ignored-terminal' },
  );
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
    'activity-1',
  ]);
});

test('manager ignores queued and future active intents after a successful same-owner terminal', async () => {
  const firstUpdate = deferred<void>();
  const operations = createOperations({
    updateLiveActivity: async (payload) => {
      operations.calls.update.push(payload);
      if (operations.calls.update.length === 1) await firstUpdate.promise;
      return { activityId: payload.activityId };
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('terminal-is-final');

  expectActivity(
    await manager.sync(
      activeIntent({
        owner: fixtureOwner,
        name: 'start',
        widgets: [{ widgetId: 'summary', state: widgetState('initial') }],
      }),
    ),
    { operation: 'start', activityId: 'activity-1', encodedStateName: 'start' },
  );
  const runningUpdate = manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'running' }),
  );
  await Promise.resolve();
  const supersededActive = manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'superseded' }),
  );
  const terminal = manager.sync(
    endedIntent({
      owner: fixtureOwner,
      name: 'terminal',
      widgets: [{ widgetId: 'summary', state: widgetState('terminal') }],
    }),
  );
  const queuedAfterTerminal = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'queued-after-terminal',
      pendingPolicy: 'replace-pending-active',
      widgets: [
        { widgetId: 'summary', state: widgetState('queued-after-terminal') },
      ],
    }),
  );

  expectActivity(await supersededActive, { operation: 'superseded' });
  firstUpdate.resolve();
  await manager.flush();

  expectActivity(await runningUpdate, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'running',
  });
  expectActivity(await terminal, {
    operation: 'end',
    activityId: 'activity-1',
    encodedStateName: 'terminal',
  });
  const queuedResult = await queuedAfterTerminal;
  expectActivity(queuedResult, { operation: 'ignored-after-terminal' });
  expect(queuedResult.widgets).toEqual([]);

  const futureResult = await manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'future-after-terminal',
      widgets: [
        { widgetId: 'summary', state: widgetState('future-after-terminal') },
      ],
    }),
  );
  expectActivity(futureResult, { operation: 'ignored-after-terminal' });
  expect(futureResult.widgets).toEqual([]);
  expect(manager.getActivityId(fixtureOwner)).toBeUndefined();
  expect(operations.calls.encode.map((payload) => payload.uiJsonData)).toEqual([
    liveState('start').uiJsonData,
    liveState('running').uiJsonData,
    liveState('terminal').uiJsonData,
  ]);
  expect(operations.calls.start.map((payload) => payload.activityName)).toEqual(
    ['Fixture start'],
  );
  expect(operations.calls.update.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(
    operations.calls.widget.map((payload) => payload.state.uiJsonData),
  ).toEqual([
    widgetState('initial').uiJsonData,
    widgetState('terminal').uiJsonData,
  ]);
});

test('manager coalesces same-key queued snapshots without dropping different active intents or terminal work', async () => {
  const firstUpdate = deferred<void>();
  const operations = createOperations({
    updateLiveActivity: async (payload) => {
      operations.calls.update.push(payload);
      if (operations.calls.update.length === 1) await firstUpdate.promise;
      return { activityId: payload.activityId };
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('replacement-key');

  expectActivity(
    await manager.sync(activeIntent({ owner: fixtureOwner, name: 'start' })),
    { operation: 'start', activityId: 'activity-1', encodedStateName: 'start' },
  );
  const runningUpdate = manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'running' }),
  );
  await Promise.resolve();

  const supersededSnapshot = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'snapshot-a',
      replacementKey: 'snapshot',
      pendingPolicy: 'replace-pending-active',
    }),
  );
  const noKeyActive = manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'no-key' }),
  );
  const differentKeyActive = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'paused',
      replacementKey: 'paused',
      pendingPolicy: 'replace-pending-active',
    }),
  );
  const terminal = manager.sync(
    endedIntent({ owner: fixtureOwner, name: 'ended' }),
  );
  const finalSnapshot = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'snapshot-b',
      replacementKey: 'snapshot',
      pendingPolicy: 'replace-pending-active',
    }),
  );

  expectActivity(await supersededSnapshot, { operation: 'superseded' });
  firstUpdate.resolve();
  await manager.flush();

  expectActivity(await runningUpdate, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'running',
  });
  expectActivity(await noKeyActive, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'no-key',
  });
  expectActivity(await differentKeyActive, {
    operation: 'update',
    activityId: 'activity-1',
    encodedStateName: 'paused',
  });
  expectActivity(await terminal, {
    operation: 'end',
    activityId: 'activity-1',
    encodedStateName: 'ended',
  });
  expectActivity(await finalSnapshot, {
    operation: 'ignored-after-terminal',
  });
  expect(
    operations.calls.update.map((payload) => payload.state.uiJsonData),
  ).toEqual([
    encodedState(liveState('running').uiJsonData).uiJsonData,
    encodedState(liveState('no-key').uiJsonData).uiJsonData,
    encodedState(liveState('paused').uiJsonData).uiJsonData,
  ]);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(operations.calls.start.map((payload) => payload.activityName)).toEqual(
    ['Fixture start'],
  );
});

test('manager reports widget outcomes separately from a successful activity outcome', async () => {
  const rawWidgetFailure: unknown = {
    code: 'storageFailure',
    message: 'raw-widget-storage-sentinel',
    nativeCode: 'raw-widget-native-code-sentinel',
  };
  const widgetFailure = {
    code: 'storageFailure',
    message: 'Voltra widget storage failed.',
  } as const;
  const operations = createOperations({
    setWidgetState: async (payload) => {
      operations.calls.widget.push(payload);
      if (payload.widgetId === 'detail') throw rawWidgetFailure;
      return {
        widgetId: payload.widgetId,
        storageKeys: {
          widgetJson: `Voltra_Widget_JSON_${payload.widgetId}`,
          widgetDeepLinkUrl: `Voltra_Widget_DeepLinkURL_${payload.widgetId}`,
        },
        appGroupIdentifier: 'group.fixture.voltra',
        reloadedKind: `Voltra_Widget_${payload.widgetId}`,
      };
    },
  });
  const manager = await readyManager(operations);

  const result = await manager.sync(
    activeIntent({
      owner: owner('widgets'),
      name: 'widgets',
      widgets: [
        {
          widgetId: 'summary',
          state: widgetState('summary'),
          deepLinkUrl: 'fixture://widget/summary',
        },
        {
          widgetId: 'detail',
          state: widgetState('detail'),
          deepLinkUrl: 'fixture://widget/detail',
        },
      ],
    }),
  );

  expectActivity(result, {
    operation: 'start',
    activityId: 'activity-1',
    encodedStateName: 'widgets',
  });
  expect(result.widgets).toEqual([
    {
      widgetId: 'summary',
      outcome: {
        status: 'ok',
        value: {
          widgetId: 'summary',
          storageKeys: {
            widgetJson: 'Voltra_Widget_JSON_summary',
            widgetDeepLinkUrl: 'Voltra_Widget_DeepLinkURL_summary',
          },
          appGroupIdentifier: 'group.fixture.voltra',
          reloadedKind: 'Voltra_Widget_summary',
        },
      },
    },
    {
      widgetId: 'detail',
      outcome: { status: 'error', error: widgetFailure },
    },
  ]);
  expect(operations.calls.start).toHaveLength(1);
});

test('manager issues later same-owner ActivityKit work before slow widgets settle while sync and flush await settlement', async () => {
  const widgetWrite = deferred<void>();
  const events: string[] = [];
  const operations = createOperations({
    startLiveActivity: async (payload) => {
      events.push('start');
      operations.calls.start.push(payload);
      return { activityId: 'activity-widget-order' };
    },
    updateLiveActivity: async (payload) => {
      events.push('update');
      operations.calls.update.push(payload);
      return { activityId: payload.activityId };
    },
    setWidgetState: async (payload) => {
      events.push(`widget:${payload.widgetId}`);
      operations.calls.widget.push(payload);
      await widgetWrite.promise;
      return {
        widgetId: payload.widgetId,
        storageKeys: {
          widgetJson: `Voltra_Widget_JSON_${payload.widgetId}`,
          widgetDeepLinkUrl: `Voltra_Widget_DeepLinkURL_${payload.widgetId}`,
        },
        appGroupIdentifier: 'group.fixture.voltra',
        reloadedKind: `Voltra_Widget_${payload.widgetId}`,
      };
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('slow-widget');

  const started = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'slow-widget',
      widgets: [{ widgetId: 'summary', state: widgetState('summary') }],
    }),
  );
  await waitForEventCount(events, 2);
  const updated = manager.sync(
    activeIntent({ owner: fixtureOwner, name: 'update' }),
  );
  await waitForEventCount(events, 3);

  let syncSettled = false;
  let flushSettled = false;
  void started.then(() => {
    syncSettled = true;
  });
  void manager.flush().then(() => {
    flushSettled = true;
  });
  await Promise.resolve();
  expect(events).toEqual(['start', 'widget:summary', 'update']);
  expect(syncSettled).toBe(false);
  expect(flushSettled).toBe(false);

  widgetWrite.resolve();
  expectActivity(await started, {
    operation: 'start',
    activityId: 'activity-widget-order',
    encodedStateName: 'slow-widget',
  });
  expectActivity(await updated, {
    operation: 'update',
    activityId: 'activity-widget-order',
    encodedStateName: 'update',
  });
  await manager.flush();
  expect(syncSettled).toBe(true);
  expect(flushSettled).toBe(true);
});

test('manager serializes same-widget writes and leaves terminal widget state last while ActivityKit progresses', async () => {
  const firstWidgetWrite = deferred<void>();
  const events: string[] = [];
  const persistedWidgetStates: string[] = [];
  const operations = createOperations({
    startLiveActivity: async (payload) => {
      operations.calls.start.push(payload);
      events.push('start');
      return activitySuccess('activity-terminal-widget');
    },
    endLiveActivity: async (payload) => {
      operations.calls.end.push(payload);
      events.push('end');
      return activitySuccess(payload.activityId);
    },
    setWidgetState: async (payload) => {
      operations.calls.widget.push(payload);
      events.push(`widget:${payload.state.uiJsonData}`);
      if (operations.calls.widget.length === 1) await firstWidgetWrite.promise;
      persistedWidgetStates.push(payload.state.uiJsonData);
      return widgetSuccess(payload.widgetId);
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('delayed-terminal-widget');

  const started = manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'start',
      widgets: [{ widgetId: 'summary', state: widgetState('initial') }],
    }),
  );
  await waitForEventCount(events, 2);
  const ended = manager.sync(
    endedIntent({
      owner: fixtureOwner,
      name: 'end',
      widgets: [{ widgetId: 'summary', state: widgetState('terminal') }],
    }),
  );
  await waitForEventCount(events, 3);

  let terminalSettled = false;
  void ended.then(() => {
    terminalSettled = true;
  });
  await Promise.resolve();
  expect(events).toEqual([
    'start',
    `widget:${widgetState('initial').uiJsonData}`,
    'end',
  ]);
  expect(terminalSettled).toBe(false);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-terminal-widget',
  ]);

  firstWidgetWrite.resolve();
  expectActivity(await started, {
    operation: 'start',
    activityId: 'activity-terminal-widget',
    encodedStateName: 'start',
  });
  expectActivity(await ended, {
    operation: 'end',
    activityId: 'activity-terminal-widget',
    encodedStateName: 'end',
  });
  await manager.flush();
  expect(events).toEqual([
    'start',
    `widget:${widgetState('initial').uiJsonData}`,
    'end',
    `widget:${widgetState('terminal').uiJsonData}`,
  ]);
  expect(
    operations.calls.widget.map((payload) => payload.state.uiJsonData),
  ).toEqual([
    widgetState('initial').uiJsonData,
    widgetState('terminal').uiJsonData,
  ]);
  expect(persistedWidgetStates).toEqual([
    widgetState('initial').uiJsonData,
    widgetState('terminal').uiJsonData,
  ]);
});

test('manager attempts start, update, and end before rejected widget side effects', async () => {
  const rawWidgetFailure: unknown = {
    code: 'storageFailure',
    message: 'raw-widget-order-sentinel',
    nativeCode: 'raw-widget-order-native-code-sentinel',
  };
  const widgetFailure = {
    code: 'storageFailure',
    message: 'Voltra widget storage failed.',
  } as const;
  const events: string[] = [];
  const operations = createOperations({
    startLiveActivity: async (payload) => {
      events.push('start');
      operations.calls.start.push(payload);
      return { activityId: 'ordered-activity' };
    },
    updateLiveActivity: async (payload) => {
      events.push('update');
      operations.calls.update.push(payload);
      return { activityId: payload.activityId };
    },
    endLiveActivity: async (payload) => {
      events.push('end');
      operations.calls.end.push(payload);
      return { activityId: payload.activityId };
    },
    setWidgetState: async (payload) => {
      events.push(`widget:${payload.widgetId}`);
      operations.calls.widget.push(payload);
      throw rawWidgetFailure;
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('widget-order');

  const started = await manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'start',
      widgets: [{ widgetId: 'summary', state: widgetState('start') }],
    }),
  );
  const updated = await manager.sync(
    activeIntent({
      owner: fixtureOwner,
      name: 'update',
      widgets: [{ widgetId: 'detail', state: widgetState('update') }],
    }),
  );
  const ended = await manager.sync(
    endedIntent({
      owner: fixtureOwner,
      name: 'end',
      widgets: [{ widgetId: 'summary', state: widgetState('end') }],
    }),
  );

  expectActivity(started, {
    operation: 'start',
    activityId: 'ordered-activity',
    encodedStateName: 'start',
  });
  expectActivity(updated, {
    operation: 'update',
    activityId: 'ordered-activity',
    encodedStateName: 'update',
  });
  expectActivity(ended, {
    operation: 'end',
    activityId: 'ordered-activity',
    encodedStateName: 'end',
  });
  expect(events).toEqual([
    'start',
    'widget:summary',
    'update',
    'widget:detail',
    'end',
    'widget:summary',
  ]);
  expect(started.widgets[0]).toEqual({
    widgetId: 'summary',
    outcome: { status: 'error', error: widgetFailure },
  });
  expect(updated.widgets[0]).toEqual({
    widgetId: 'detail',
    outcome: { status: 'error', error: widgetFailure },
  });
  expect(ended.widgets[0]).toEqual({
    widgetId: 'summary',
    outcome: { status: 'error', error: widgetFailure },
  });
});

test('manager reports addressed widget errors even when the ActivityKit end fails', async () => {
  const endFailure = {
    code: 'nativeFailure',
    message: 'Voltra native command failed.',
  } as const;
  const widgetFailure = {
    code: 'storageFailure',
    message: 'Voltra widget storage failed.',
  } as const;
  const operations = createOperations({
    endLiveActivity: async (payload) => {
      operations.calls.end.push(payload);
      throw endFailure;
    },
    setWidgetState: async (payload) => {
      operations.calls.widget.push(payload);
      throw widgetFailure;
    },
  });
  const manager = await readyManager(operations);
  const fixtureOwner = owner('terminal-widget');

  expectActivity(
    await manager.sync(activeIntent({ owner: fixtureOwner, name: 'start' })),
    { operation: 'start', activityId: 'activity-1', encodedStateName: 'start' },
  );
  const result = await manager.sync(
    endedIntent({
      owner: fixtureOwner,
      name: 'end',
      widgets: [{ widgetId: 'summary', state: widgetState('terminal') }],
    }),
  );

  expectActivityError(result, endFailure);
  expect(result.widgets).toEqual([
    {
      widgetId: 'summary',
      outcome: { status: 'error', error: widgetFailure },
    },
  ]);
  expect(operations.calls.end.map((payload) => payload.activityId)).toEqual([
    'activity-1',
  ]);
  expect(operations.calls.widget.map((payload) => payload.widgetId)).toEqual([
    'summary',
  ]);
  expect(manager.getActivityId(fixtureOwner)).toBe('activity-1');
});

test('published package surface exposes the public manager entry and fixture avoids internal domains', async () => {
  const packageJson: unknown = await Bun.file(
    new URL('./package.json', import.meta.url),
  ).json();
  expect(packageJson).toMatchObject({
    name: '@inkibra/tauri-plugin-voltra',
    types: './index.ts',
  });
  if (packageJson === null || typeof packageJson !== 'object')
    throw new Error('package.json did not parse to an object');
  // The manager entry, and the alarm presentation apart from Tauri (for a
  // host that encodes with the plugin's encoder without the plugin).
  expect(Reflect.get(packageJson, 'exports')).toEqual({
    '.': './index.ts',
    './alarm-presentation-core': './alarm-presentation-core.ts',
  });

  const fixtureSource = await readFile(
    new URL('./tests/public-entry-consumer.fixture.ts', import.meta.url),
    'utf8',
  );
  expect(fixtureSource).toContain("from '@inkibra/tauri-plugin-voltra'");
  expect(fixtureSource).not.toContain("from '../");
  expect(fixtureSource).not.toContain("from './");
  expect(fixtureSource).not.toMatch(/ToneTempo|Recordless/);

  if (packageJson !== null && typeof packageJson === 'object') {
    const files = Reflect.get(packageJson, 'files');
    if (Array.isArray(files)) {
      expect(files).toContain('index.ts');
      expect(files).toContain('live-activity-manager.ts');
      expect(files).toContain('build');
    }
  }
});

test('manager initialization distinguishes availability ready, unavailable, and thrown errors', async () => {
  const availabilityOwner = { type: 'fixture-availability' };
  const available = await createVoltraLiveActivityManager<FixtureOwner>({
    availabilityOwner,
    operations: createOperations(),
  });
  expect(available.status).toBe('ready');

  const unavailableReason = {
    code: 'deniedAuthorization',
    message: 'Live Activity authorization was denied.',
  } as const;
  const unavailable = await createVoltraLiveActivityManager<FixtureOwner>({
    availabilityOwner,
    operations: createOperations({
      getLiveActivityAvailability: async (ownerValue) => ({
        owner: ownerValue,
        available: false,
        unavailableReason,
      }),
    }),
  });
  expect(unavailable).toEqual({
    status: 'unavailable',
    availability: {
      owner: availabilityOwner,
      available: false,
      unavailableReason,
    },
  });

  const rawAvailabilityError: unknown = {
    code: 'unsupportedOs',
    message: 'raw-availability-sentinel',
    minimumIosVersion: '17.2',
    nativeCode: 'raw-availability-native-code-sentinel',
  };
  const availabilityError = {
    code: 'unsupportedOs',
    message: 'Voltra is unavailable on this operating system.',
    minimumIosVersion: '17.2',
  } as const;
  const failed = await createVoltraLiveActivityManager<FixtureOwner>({
    availabilityOwner,
    operations: createOperations({
      getLiveActivityAvailability: async () => {
        throw rawAvailabilityError;
      },
    }),
  });
  expect(failed).toEqual({
    status: 'availability-error',
    error: availabilityError,
  });
});

function proveVoltraLiveActivityManagerTypeContracts(): void {
  // @ts-expect-error rendered and encoded hashes carry distinct provenance brands.
  const encodedFromRendered: VoltraEncodedLiveActivityStateSha256 =
    renderedHash;
  // @ts-expect-error rendered and encoded hashes carry distinct provenance brands.
  const renderedFromEncoded: VoltraRenderedLiveActivityStateSha256 =
    encodedHash;
  void encodedFromRendered;
  void renderedFromEncoded;
}
void proveVoltraLiveActivityManagerTypeContracts;
