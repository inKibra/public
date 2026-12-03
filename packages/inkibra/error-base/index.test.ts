import { describe, expect, test } from 'bun:test';
import * as ErrorBase from './index';

const { defineError, toModelThrowable, toThrowable } = ErrorBase;

type SerializeError = (error: unknown) => unknown;
type JsonRecord = Record<string, unknown>;

describe('defineError', () => {
  test('a fixed message is recorded once and every create carries it', () => {
    const Rejected = defineError<'REJECTED', { reason: string }>(
      'REJECTED',
    ).message('Request rejected');
    const cause = new Error('upstream');
    const rejected = Rejected.create({ reason: 'quota' }, cause);

    expect(rejected).toEqual({
      code: 'REJECTED',
      message: 'Request rejected',
      data: { reason: 'quota' },
      causedBy: cause,
    });
    expect(Rejected.create({ reason: 'quota' })).not.toHaveProperty('causedBy');
    expect(Rejected.message).toBe('Request rejected');
    expect(Rejected.is(rejected)).toBe(true);

    const fixed: ErrorBase.ErrorDescriptorType<typeof Rejected> = rejected;
    const message: 'Request rejected' = fixed.message;
    // @ts-expect-error the fixed form does not take a message argument
    Rejected.create('Request rejected', { reason: 'quota' });
    // @ts-expect-error data must match the declared type
    Rejected.create({ code: 1 });
    expect(message).toBe('Request rejected');
  });
});

describe('serializeError', () => {
  test('serializes native Error instances with nested structured causes', () => {
    const leaf = createNamedError(
      'LeafDependencyError',
      'leaf dependency failed',
    );
    const middle = createNamedError(
      'MiddleDependencyError',
      'middle dependency failed',
      leaf,
    );
    const outer = createNamedError(
      'OuterWorkflowError',
      'outer workflow failed',
      middle,
    );

    const serialized = serializeAndRoundTrip(outer);

    expect(serialized.name).toBe('OuterWorkflowError');
    expect(serialized.message).toBe('outer workflow failed');
    expectStringContaining(
      serialized.stack,
      'OuterWorkflowError: outer workflow failed',
    );

    const serializedMiddle = expectRecord(serialized.cause);
    expect(serializedMiddle.name).toBe('MiddleDependencyError');
    expect(serializedMiddle.message).toBe('middle dependency failed');
    expectStringContaining(
      serializedMiddle.stack,
      'MiddleDependencyError: middle dependency failed',
    );

    const serializedLeaf = expectRecord(serializedMiddle.cause);
    expect(serializedLeaf.name).toBe('LeafDependencyError');
    expect(serializedLeaf.message).toBe('leaf dependency failed');
    expectStringContaining(
      serializedLeaf.stack,
      'LeafDependencyError: leaf dependency failed',
    );
  });

  test('serializes thrown error descriptors and preserves causedBy as a structured cause', () => {
    const PaymentDeclined = defineError<
      'PAYMENT_DECLINED',
      { invoiceId: string; retryable: boolean }
    >('PAYMENT_DECLINED').message<`Payment declined for ${string}`>();
    const gatewayCause = createNamedError(
      'GatewayTimeoutError',
      'gateway timed out',
    );
    const descriptor = PaymentDeclined.create(
      'Payment declined for invoice-123',
      { invoiceId: 'invoice-123', retryable: false },
      gatewayCause,
    );

    const thrown = catchThrownValue(() => {
      throw descriptor;
    });
    const serialized = serializeAndRoundTrip(thrown);

    expect(serialized.code).toBe('PAYMENT_DECLINED');
    expect(serialized.message).toBe('Payment declined for invoice-123');
    expect(serialized.data).toEqual({
      invoiceId: 'invoice-123',
      retryable: false,
    });

    const serializedCause = expectRecord(serialized.cause);
    expect(serializedCause.name).toBe('GatewayTimeoutError');
    expect(serializedCause.message).toBe('gateway timed out');
    expectStringContaining(
      serializedCause.stack,
      'GatewayTimeoutError: gateway timed out',
    );
  });

  test('serializes toThrowable output without losing code, data, status, or descriptor cause', () => {
    const TokenExpired = defineError<
      'TOKEN_EXPIRED',
      { subject: string; expiredAt: string }
    >('TOKEN_EXPIRED').message<'Token expired'>();
    const ApiUnavailable = defineError<
      'API_UNAVAILABLE',
      { endpoint: string; retryable: boolean }
    >('API_UNAVAILABLE').message<'API unavailable'>();
    const causeDescriptor = TokenExpired.create('Token expired', {
      subject: 'service-account',
      expiredAt: '2026-07-10T12:00:00.000Z',
    });
    const throwable = toThrowable(
      ApiUnavailable.create(
        'API unavailable',
        { endpoint: '/v1/sync', retryable: true },
        causeDescriptor,
      ),
      503,
    );

    const serialized = serializeAndRoundTrip(throwable);

    expect(serialized.code).toBe('API_UNAVAILABLE');
    expect(serialized.status).toBe(503);
    expect(serialized.data).toEqual({ endpoint: '/v1/sync', retryable: true });
    expectStringContaining(serialized.message, 'API unavailable');

    const serializedCause = expectRecord(serialized.cause);
    expect(serializedCause.code).toBe('TOKEN_EXPIRED');
    expect(serializedCause.message).toBe('Token expired');
    expect(serializedCause.data).toEqual({
      subject: 'service-account',
      expiredAt: '2026-07-10T12:00:00.000Z',
    });
  });

  test('cuts circular cause chains instead of expanding forever', () => {
    const root = createNamedError('RootCycleError', 'root cycle failed');
    const child = createNamedError('ChildCycleError', 'child cycle failed');
    setCause(root, child);
    setCause(child, root);

    const serialized = serializeAndRoundTrip(root);

    expect(serialized.name).toBe('RootCycleError');
    expect(serialized.message).toBe('root cycle failed');

    const serializedChild = expectRecord(serialized.cause);
    expect(serializedChild.name).toBe('ChildCycleError');
    expect(serializedChild.message).toBe('child cycle failed');

    const cycleSentinel = expectRecord(serializedChild.cause);
    expect(cycleSentinel.name).toBe('CircularErrorCause');
    expect(cycleSentinel.message).toBe('Error cause contains a cycle');
    expect(causeMessages(serialized, 8)).toEqual([
      'root cycle failed',
      'child cycle failed',
      'Error cause contains a cycle',
    ]);
    expect(JSON.stringify(serialized).length).toBeLessThan(4_000);
  });

  test('makes circular and unsupported descriptor data JSON-safe while preserving supported fields', () => {
    const DataFailure = defineError<'DATA_FAILURE', Record<string, unknown>>(
      'DATA_FAILURE',
    ).message<'Descriptor data failed'>();
    const data: Record<string, unknown> = {
      payloadId: 'payload-77',
      nested: { ok: true },
      bigCount: 9007199254740993n,
      calculate: () => 42,
    };
    data.self = data;

    const serialized = serializeAndRoundTrip(
      DataFailure.create('Descriptor data failed', data),
    );

    expect(serialized.code).toBe('DATA_FAILURE');
    expect(serialized.message).toBe('Descriptor data failed');

    const serializedData = expectRecord(serialized.data);
    expect(serializedData.payloadId).toBe('payload-77');
    expect(expectRecord(serializedData.nested).ok).toBe(true);
    expect(typeof serializedData.self).toBe('string');
    expect(String(serializedData.self).toLowerCase()).toContain('circular');
    expect(typeof serializedData.bigCount).toBe('string');
    expect(String(serializedData.bigCount)).toContain('9007199254740993');
    expect(typeof serializedData.calculate).not.toBe('function');
  });

  test('serializes primitive thrown values as JSON-safe records that preserve type and value', () => {
    const thrown = catchThrownValue(() => {
      throw 'plain string failure';
    });

    const serialized = serializeAndRoundTrip(thrown);

    expect(serialized.name).toBe('string');
    expect(serialized.message).toBe('plain string failure');
  });
  test('serializes a cause whose constructor getter throws without throwing itself', () => {
    const cause: { readonly message: string } = Object.create(null);
    Object.defineProperty(cause, 'constructor', {
      get() {
        throw new Error('constructor access denied');
      },
    });
    Object.defineProperty(cause, 'message', {
      value: 'opaque provider failure',
    });

    const serialized = serializeAndRoundTrip(
      new Error('outer failure', { cause }),
    );
    const serializedCause = expectRecord(serialized.cause);
    expect(typeof serializedCause.name).toBe('string');
    expect(serializedCause.name).not.toBe('');
    expect(serializedCause.message).toBe('opaque provider failure');
  });

  test('serializes a null-prototype cause without throwing', () => {
    const cause: { readonly message: string } = Object.create(null);
    Object.defineProperty(cause, 'message', {
      value: 'null prototype failure',
    });

    const serialized = serializeAndRoundTrip(
      new Error('outer failure', { cause }),
    );
    const serializedCause = expectRecord(serialized.cause);
    expect(typeof serializedCause.name).toBe('string');
    expect(serializedCause.name).not.toBe('');
    expect(serializedCause.message).toBe('null prototype failure');
  });

  test('preserves the user-visible message when an unknown cause message accessor throws', () => {
    const cause: { readonly message: string } = Object.create(null);
    Object.defineProperty(cause, 'message', {
      get() {
        throw new Error('message unavailable');
      },
    });

    const serialized = serializeAndRoundTrip(cause);

    expect(serialized.message).toBe(
      '[property message threw: Error: message unavailable]',
    );
  });

  test('uses the native Error rendering for an Error with an empty message', () => {
    const serialized = serializeAndRoundTrip(new Error(''));

    expect(serialized.name).toBe('Error');
    expect(serialized.message).toBe('Error');
  });
});

function serializeAndRoundTrip(value: unknown): JsonRecord {
  const serialized = requireSerializeError()(value);
  expect(serialized).not.toBeInstanceOf(Error);

  const encoded = JSON.stringify(serialized);
  expect(typeof encoded).toBe('string');
  const parsed = JSON.parse(encoded) as unknown;
  expect(parsed).toEqual(serialized);

  return expectRecord(parsed);
}

function requireSerializeError(): SerializeError {
  const serializeError = (ErrorBase as { serializeError?: SerializeError })
    .serializeError;
  if (typeof serializeError !== 'function') {
    throw new Error('Expected @inkibra/error-base to export serializeError');
  }
  return serializeError;
}

function createNamedError(
  name: string,
  message: string,
  cause?: unknown,
): Error {
  const error =
    cause === undefined ? new Error(message) : new Error(message, { cause });
  error.name = name;
  error.stack = `${name}: ${message}\n    at ${name}.test.ts:1:1`;
  return error;
}

function setCause(error: Error, cause: unknown): void {
  Object.defineProperty(error, 'cause', {
    value: cause,
    configurable: true,
    enumerable: false,
    writable: true,
  });
}

function catchThrownValue(thrower: () => never): unknown {
  try {
    thrower();
  } catch (error) {
    return error;
  }

  throw new Error('Expected callback to throw');
}

function expectRecord(value: unknown): JsonRecord {
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  if (typeof value !== 'object' || value === null) {
    throw new Error('Expected object record');
  }
  return value as JsonRecord;
}

function expectStringContaining(value: unknown, expected: string): void {
  expect(typeof value).toBe('string');
  if (typeof value !== 'string') {
    throw new Error(`Expected string containing ${expected}`);
  }
  expect(value).toContain(expected);
}

function causeMessages(serialized: JsonRecord, maxDepth: number): string[] {
  const messages: string[] = [];
  let current: unknown = serialized;

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (typeof current !== 'object' || current === null) {
      break;
    }

    const record = current as JsonRecord;
    if (typeof record.message === 'string') {
      messages.push(record.message);
    }
    current = record.cause;
  }

  return messages;
}

describe('toModelThrowable', () => {
  const StorageFailed = defineError<
    'STORAGE_FAILED',
    { phase: string; cause: unknown }
  >('STORAGE_FAILED').message<'Storage failed'>();

  test('carries code, message and data without host stacks or causes', () => {
    const host = new Error('Collection is not versioned');
    const thrown = toModelThrowable(
      StorageFailed.create(
        'Storage failed',
        { phase: 'callback', cause: ErrorBase.serializeError(host) },
        new Error('secret host cause'),
      ),
    );

    expect(thrown.message.startsWith('STORAGE_FAILED: Storage failed.\n')).toBe(
      true,
    );
    expect(thrown.message).toContain('Collection is not versioned');
    expect(thrown.message).not.toContain('at ');
    expect(thrown.message).not.toContain('secret host cause');
    expect(thrown.cause).toBeUndefined();
    expect(thrown.stack).toBe(`Error: ${thrown.message}`);
    expect(Reflect.get(thrown, 'code')).toBe('STORAGE_FAILED');
    expect(Reflect.get(thrown, 'data')).toEqual({
      phase: 'callback',
      cause: { name: 'Error', message: 'Collection is not versioned' },
    });
  });

  test('omits the data block when a descriptor has none', () => {
    const Missing = defineError<'MISSING', undefined>(
      'MISSING',
    ).message<'Missing'>();
    expect(toModelThrowable(Missing.create('Missing', undefined)).message).toBe(
      'MISSING: Missing.',
    );
  });
});

describe('summarizeError', () => {
  test('keeps the chain and drops every data payload (#1452)', () => {
    const Invalid = defineError<'INVALID', { value: { profile: string } }>(
      'INVALID',
    ).message('Payload failed its schema');
    const failure = new AggregateError(
      [Invalid.create({ value: { profile: 'private member profile' } })],
      'Workflow cell jobs failed.',
    );
    const summary = ErrorBase.summarizeError(failure);
    expect(JSON.stringify(summary)).not.toContain('private member profile');
    expect(summary).toMatchObject({
      name: 'AggregateError',
      message: 'Workflow cell jobs failed.',
      errors: [{ code: 'INVALID', message: 'Payload failed its schema' }],
    });
    expect(summary.errors?.[0]).not.toHaveProperty('data');
  });
});

describe('readable errors (Alfred 2026-11-20)', () => {
  test('a plain object thrown or used as a message prints its content', () => {
    const plain = { code: 'DAL_TIMEOUT', detail: 'pool exhausted' };
    expect(ErrorBase.serializeError(plain).message).toBe(
      '{"code":"DAL_TIMEOUT","detail":"pool exhausted"}',
    );
  });

  test('an Error whose message is [object Object] shows its cause', () => {
    const opaque = new Error(String({ any: 'thing' }), {
      cause: new Error('binding sys/fs.write rejected: quota exceeded'),
    });
    const serialized = ErrorBase.serializeError(opaque);
    expect(serialized.message).toBe(
      'binding sys/fs.write rejected: quota exceeded',
    );
  });

  test('toThrowable prints a plain-object or descriptor cause, not [object Object]', () => {
    const Failed = defineError<'CALLBACK_FAILED', { id: string }>(
      'CALLBACK_FAILED',
    ).message<'Construct response callback failed'>();
    const Rejected = defineError<'CHANNEL_ACTION_REJECTED', { reason: string }>(
      'CHANNEL_ACTION_REJECTED',
    ).message<'Channel action was rejected'>();
    const fromDescriptor = toThrowable(
      Failed.create(
        'Construct response callback failed',
        { id: 'r1' },
        Rejected.create('Channel action was rejected', {
          reason: 'unsupported',
        }),
      ),
    );
    expect(fromDescriptor.message).toContain(
      'Caused By CHANNEL_ACTION_REJECTED: Channel action was rejected',
    );
    expect(fromDescriptor.stack).not.toContain('[object Object]');
    const fromPlain = toThrowable(
      Failed.create(
        'Construct response callback failed',
        { id: 'r2' },
        {
          status: 500,
          body: 'Subrequest depth limit exceeded',
        },
      ),
    );
    expect(fromPlain.message).toContain('Subrequest depth limit exceeded');
    expect(fromPlain.stack).toContain('Subrequest depth limit exceeded');
    expect(`${fromPlain.message}${fromPlain.stack}`).not.toContain(
      '[object Object]',
    );
    const fromError = toThrowable(
      Failed.create(
        'Construct response callback failed',
        { id: 'r3' },
        new TypeError('fetch failed'),
      ),
    );
    expect(fromError.message).toContain('Caused By TypeError: fetch failed');
    expect(fromError.stack).toContain('TypeError: fetch failed');
  });
});

test('a cycle through plain objects and errors ends quickly (review #1570)', () => {
  // Each object holds two errors whose causes are objects pointing back.
  const a: Record<string, unknown> = {};
  const b: Record<string, unknown> = {};
  for (const key of ['one', 'two', 'three']) {
    a[key] = new Error(`a-${key}`, { cause: b });
    b[key] = new Error(`b-${key}`, { cause: a });
  }
  const started = performance.now();
  const serialized = ErrorBase.serializeError(a);
  expect(performance.now() - started).toBeLessThan(50);
  expect(serialized.message).toContain('a-one');
  expect(serialized.message).not.toBe('[unprintable thrown value]');
});
