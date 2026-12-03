import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import {
  type ContextDecodeFailure,
  type ContextSigningPolicy,
  createContextCodec,
  resolveContextResult,
} from './context-codec';
import { defineContextSchema } from './context-schema';

type AuthContext = { subject: string };
type AuthWarning = { type: 'DomainWarning'; reason: string };
type AuthError = { type: 'DomainError'; reason: string };

const authDefault = { subject: 'visitor' } satisfies AuthContext;

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function invalidValidation<T>(input: unknown): IValidation<T> {
  return {
    success: false,
    errors: [{ path: '$input', expected: 'valid auth context', value: input }],
    data: input,
  };
}

function isRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null;
}

function validateAuth(input: unknown): IValidation<AuthContext> {
  if (isRecord(input) && typeof input.subject === 'string') {
    return okValidation({ subject: input.subject });
  }

  return invalidValidation(input);
}

const authCodec = createContextCodec<
  'auth',
  'session',
  AuthContext,
  AuthWarning,
  AuthError
>({
  name: 'auth',
  scope: 'session',
  defaultValue: authDefault,
  schema: defineContextSchema<AuthContext, AuthWarning, AuthError>({
    dataValidator: validateAuth,
  }),
});

describe('resolveContextResult', () => {
  test('parse decode warning is a terminal Err with the exact codec default and decode failure', async () => {
    const decodeFailure = {
      type: 'ContextParseError',
      message: 'stored auth context is not JSON',
    } satisfies ContextDecodeFailure;

    const result = await resolveContextResult(authCodec, {
      value: { subject: 'fallthrough-user' },
      decodeWarnings: [decodeFailure],
    });

    expect(result.type).toBe('Err');

    if (result.type !== 'Err') {
      throw new Error('Expected parse decode warning to be terminal');
    }

    expect(result.value).toBe(authDefault);
    expect(result.decodeWarnings).toEqual([decodeFailure]);
    expect(result.warnings).toEqual([]);
    expect(result.error).toBe(decodeFailure);
  });

  test('validation decode warning is a terminal Err with the exact codec default and decode failure', async () => {
    const expectedErrors: IValidation.IError[] = [
      { path: '$input.subject', expected: 'string', value: 42 },
    ];
    const decodeFailure = {
      type: 'ContextValidationError',
      errors: expectedErrors,
    } satisfies ContextDecodeFailure;

    const result = await resolveContextResult(authCodec, {
      value: { subject: 'fallthrough-user' },
      decodeWarnings: [decodeFailure],
    });

    expect(result.type).toBe('Err');

    if (result.type !== 'Err') {
      throw new Error('Expected validation decode warning to be terminal');
    }

    expect(result.value).toBe(authDefault);
    expect(result.decodeWarnings).toEqual([decodeFailure]);
    expect(result.warnings).toEqual([]);
    expect(result.error).toBe(decodeFailure);
  });

  test('ContextNotFound remains Ok with the codec default', async () => {
    const result = await resolveContextResult(authCodec, {
      value: undefined,
      decodeWarnings: [{ type: 'ContextNotFound' }],
    });

    expect(result).toEqual({
      type: 'Ok',
      value: authDefault,
      decodeWarnings: [{ type: 'ContextNotFound' }],
      warnings: [],
    });
  });
});

// These are negative proofs at the authoring boundary: a signed codec cannot
// be declared without an owner signing policy, and the plain security arm
// cannot smuggle signing behaviour into an otherwise unsigned codec.
createContextCodec({
  name: 'unsigned-policy',
  scope: 'session',
  // @ts-expect-error signed context requires the complete signing policy
  secure: 'signed',
  schema: defineContextSchema<AuthContext, AuthWarning, AuthError>({
    dataValidator: validateAuth,
  }),
  defaultValue: authDefault,
});
const principalPolicy: ContextSigningPolicy<
  AuthContext,
  { kind: 'principal'; value: AuthContext }
> = {
  classify: (value) => ({ kind: 'principal', value }),
  subject: (credential) => credential.value.subject,
  lifetimeSeconds: () => 60,
  envelope: () => ({ contextType: 'AUTH', session: 'AUTH' }),
};

createContextCodec({
  name: 'plain-policy',
  scope: 'session',
  secure: undefined,
  // @ts-expect-error plain security config cannot carry a signing policy
  signing: principalPolicy,
  schema: defineContextSchema<AuthContext, AuthWarning, AuthError>({
    dataValidator: validateAuth,
  }),
  defaultValue: authDefault,
});

// Positive inference proof: returning only a value-carrying arm lets the
// unannotated policy callbacks receive that narrowed arm, without requiring a
// second local union or a cast.
const inferredPrincipalCodec = createContextCodec({
  name: 'inferred-principal',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (value) => ({ kind: 'principal', value }),
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: () => ({ contextType: 'AUTH', session: 'AUTH' }),
  },
  schema: defineContextSchema<AuthContext, AuthWarning, AuthError>({
    dataValidator: validateAuth,
  }),
  defaultValue: authDefault,
});

test('inferred principal policy remains constructible without absent or provisional arms', () => {
  if (inferredPrincipalCodec.secure !== 'signed') {
    throw new Error('Expected inferred codec to be signed');
  }
  expect(inferredPrincipalCodec.signing.classify(authDefault)).toEqual({
    kind: 'principal',
    value: authDefault,
  });
});
