import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import {
  type ContextCodecMap,
  createContextCodec,
  type ReadContextFn,
} from './context-codec';
import {
  buildFullContextPair,
  buildSelectedContextPair,
  buildValidatedContextValue,
  type ContextRuntimeDeps,
} from './context-runtime';
import { defineContextSchema } from './context-schema';
import { createContextStorageKey } from './fetch-provider';

type AuthContext = { subject: string } | null;
type ProfileContext = { theme: string };
type DeviceContext = { id: string };

const appName = 'context-runtime-test-app';

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function failedValidation<T>(data: unknown): IValidation<T> {
  return {
    success: false,
    data,
    errors: [{ path: '$input', expected: 'valid context', value: data }],
  };
}

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) =>
      data === null
        ? ({ kind: 'absent' } as const)
        : ({ kind: 'principal', value: data } as const),
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'AUTH',
      session: credential.value.subject,
    }),
  },
  defaultValue: null as AuthContext,
  schema: defineContextSchema<AuthContext>({
    dataValidator(input) {
      if (input === null) {
        return okValidation(null);
      }
      if (
        typeof input === 'object' &&
        input !== null &&
        'subject' in input &&
        typeof input.subject === 'string'
      ) {
        return okValidation({ subject: input.subject });
      }
      return failedValidation<AuthContext>(input);
    },
  }),
});

const profileCodec = createContextCodec({
  name: 'profile',
  scope: 'session',
  defaultValue: { theme: 'light' } satisfies ProfileContext,
  schema: defineContextSchema<ProfileContext>({
    dataValidator(input) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'theme' in input &&
        typeof input.theme === 'string'
      ) {
        return okValidation({ theme: input.theme });
      }
      return failedValidation<ProfileContext>(input);
    },
  }),
});

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { id: 'unknown' } satisfies DeviceContext,
  schema: defineContextSchema<DeviceContext>({
    dataValidator(input) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'id' in input &&
        typeof input.id === 'string'
      ) {
        return okValidation({ id: input.id });
      }
      return failedValidation<DeviceContext>(input);
    },
  }),
});

const contextCodecs = {
  auth: authCodec,
  profile: profileCodec,
  device: deviceCodec,
} satisfies ContextCodecMap;

type TestContextCodecs = typeof contextCodecs;

function createDeps(
  overrides: Partial<ContextRuntimeDeps<TestContextCodecs>> = {},
): ContextRuntimeDeps<TestContextCodecs> {
  return {
    appName,
    contextCodecs,
    ...overrides,
  };
}

describe('context runtime helpers', () => {
  test('selected empty storage yields codec default with ContextNotFound result', () => {
    const pair = buildSelectedContextPair(['auth'], createDeps());

    expect(Object.keys(pair.ctx)).toEqual(['auth']);
    expect(Object.keys(pair.ctxResult)).toEqual(['auth']);
    expect(pair.ctx.auth).toBeNull();
    expect(pair.ctxResult.auth).toEqual({
      type: 'Ok',
      value: null,
      decodeWarnings: [{ type: 'ContextNotFound' }],
      warnings: [],
    });
  });

  test('selected prepared unsigned storage validates into context value', () => {
    const storageKey = createContextStorageKey(appName, 'session', 'profile');

    const pair = buildSelectedContextPair(
      ['profile'],
      createDeps({
        initialSessionStorage: {
          [storageKey]: JSON.stringify({
            theme: 'dark',
          } satisfies ProfileContext),
        },
      }),
    );

    expect(pair.ctx).toEqual({ profile: { theme: 'dark' } });
    expect(pair.ctxResult.profile).toEqual({
      type: 'Ok',
      value: { theme: 'dark' },
      decodeWarnings: [],
      warnings: [],
    });
  });

  test('selected prepared storage ignores unscoped legacy keys', () => {
    const pair = buildSelectedContextPair(
      ['profile'],
      createDeps({
        initialSessionStorage: {
          profile: JSON.stringify({
            theme: 'legacy-dark',
          } satisfies ProfileContext),
        },
      }),
    );

    expect(pair.ctx).toEqual({ profile: { theme: 'light' } });
    expect(pair.ctxResult.profile).toMatchObject({
      type: 'Ok',
      value: { theme: 'light' },
      decodeWarnings: [{ type: 'ContextNotFound' }],
      warnings: [],
    });
  });

  test('selected signed prepared storage fails explicitly instead of accepting unsigned bytes', () => {
    const storageKey = createContextStorageKey(appName, 'session', 'auth');

    const pair = buildSelectedContextPair(
      ['auth'],
      createDeps({
        initialSessionStorage: {
          [storageKey]: JSON.stringify({ subject: 'unsigned' }),
        },
      }),
    );

    expect(pair.ctx.auth).toBeNull();
    expect(pair.ctxResult.auth).toEqual({
      type: 'Err',
      value: null,
      decodeWarnings: [
        {
          type: 'ContextParseError',
          message:
            'Signed context "auth" requires a codec-aware readContext decoder',
        },
      ],
      warnings: [],
      error: {
        type: 'ContextParseError',
        message:
          'Signed context "auth" requires a codec-aware readContext decoder',
      },
    });
  });

  test('invalid prepared JSON is a terminal parse failure with the codec default', () => {
    const storageKey = createContextStorageKey(appName, 'session', 'profile');
    const invalidJson = '{"theme":';
    let expectedMessage = 'Invalid JSON';
    try {
      JSON.parse(invalidJson);
    } catch (error) {
      if (error instanceof Error) {
        expectedMessage = error.message;
      }
    }

    const pair = buildSelectedContextPair(
      ['profile'],
      createDeps({
        initialSessionStorage: {
          [storageKey]: invalidJson,
        },
      }),
    );

    expect(pair.ctx).toEqual({ profile: { theme: 'light' } });
    expect(pair.ctxResult.profile).toEqual({
      type: 'Err',
      value: { theme: 'light' },
      decodeWarnings: [{ type: 'ContextParseError', message: expectedMessage }],
      warnings: [],
      error: { type: 'ContextParseError', message: expectedMessage },
    });
  });

  test('selected readContext path never touches unselected codecs', () => {
    const readCalls: string[] = [];
    const readContext: ReadContextFn = (nextAppName, codec) => {
      readCalls.push(`${codec.scope}:${nextAppName}:${codec.name}`);
      if (codec.name !== 'auth') {
        throw new Error(`unselected codec was read: ${codec.name}`);
      }
      return buildValidatedContextValue(codec, {
        subject: 'selected-user',
      }).result;
    };

    const pair = buildSelectedContextPair(
      ['auth'],
      createDeps({ readContext }),
    );

    expect(pair.ctx).toEqual({ auth: { subject: 'selected-user' } });
    expect(Object.keys(pair.ctxResult)).toEqual(['auth']);
    expect(readCalls).toEqual([`session:${appName}:auth`]);
  });

  test('full helper matches selected helper for shared context keys', () => {
    const readContext: ReadContextFn = (nextAppName, codec) => {
      if (nextAppName !== appName) {
        throw new Error(`unexpected app name: ${nextAppName}`);
      }
      if (codec.name === 'auth') {
        return buildValidatedContextValue(codec, { subject: 'shared-user' })
          .result;
      }
      if (codec.name === 'profile') {
        return buildValidatedContextValue(codec, { theme: 'shared-theme' })
          .result;
      }
      return buildValidatedContextValue(codec, { id: 'device-1' }).result;
    };
    const deps = createDeps({ readContext });

    const selected = buildSelectedContextPair(['auth', 'profile'], deps);
    const full = buildFullContextPair(deps);

    expect(full.ctx.auth).toEqual(selected.ctx.auth);
    expect(full.ctx.profile).toEqual(selected.ctx.profile);
    expect(full.ctxResult.auth).toEqual(selected.ctxResult.auth);
    expect(full.ctxResult.profile).toEqual(selected.ctxResult.profile);
    expect(Object.keys(full.ctx)).toEqual(['auth', 'profile', 'device']);
  });

  test('validation failure preserves codec default and exposes the exact owner decode failure', () => {
    const storageKey = createContextStorageKey(appName, 'session', 'profile');
    const invalidProfile = { theme: 42 };
    const expectedErrors: IValidation.IError[] = [
      { path: '$input', expected: 'valid context', value: invalidProfile },
    ];

    const pair = buildSelectedContextPair(
      ['profile'],
      createDeps({
        initialSessionStorage: {
          [storageKey]: JSON.stringify(invalidProfile),
        },
      }),
    );

    expect(pair.ctx).toEqual({ profile: { theme: 'light' } });
    expect(pair.ctxResult.profile).toEqual({
      type: 'Err',
      value: { theme: 'light' },
      decodeWarnings: [
        { type: 'ContextValidationError', errors: expectedErrors },
      ],
      warnings: [],
      error: { type: 'ContextValidationError', errors: expectedErrors },
    });
  });
});
