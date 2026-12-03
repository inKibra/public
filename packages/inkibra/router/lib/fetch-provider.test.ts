import { afterEach, beforeEach, describe, expect, mock, test } from 'bun:test';
import initLogger, { type Logger } from '@inkibra/logger';
import type { IValidation } from 'typia/lib/module';
import type { BaseEventStreamEventTypes } from '../constants/event-stream';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import { contextTransportKeys, createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import {
  createContextStorageKey,
  createFetchTransport,
  createMemoryStorageAdapter,
  type FetchProvider,
} from './fetch-provider';
import { SerializableResult } from './result';

class MockEventSource {
  static instances: MockEventSource[] = [];
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSED = 2;

  readonly url: string;
  readonly withCredentials: boolean;
  readyState = MockEventSource.CONNECTING;
  onopen: ((event: Event) => void) | null = null;
  onerror: ((event: Event) => void) | null = null;
  onmessage: ((event: MessageEvent) => void) | null = null;
  readonly #listeners = new Map<string, Set<(event: Event) => void>>();

  constructor(url: string, options?: EventSourceInit) {
    this.url = url;
    this.withCredentials = options?.withCredentials ?? false;
    MockEventSource.instances.push(this);
  }

  addEventListener(type: string, listener: (event: Event) => void): void {
    let listeners = this.#listeners.get(type);
    if (listeners === undefined) {
      listeners = new Set();
      this.#listeners.set(type, listeners);
    }
    listeners.add(listener);
  }

  emit(type: string, data: string): void {
    const event = new MessageEvent(type, { data });
    for (const listener of this.#listeners.get(type) ?? []) listener(event);
    if (type === 'message') this.onmessage?.(event);
  }

  close(): void {
    this.readyState = MockEventSource.CLOSED;
  }
}

const createMockLogger = (): Logger => initLogger('fetch-provider-test');

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function encodeBase64UrlJson(value: unknown): string {
  const json = JSON.stringify(value);
  const binary = Array.from(new TextEncoder().encode(json), (byte) =>
    String.fromCharCode(byte),
  ).join('');
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function createUnsignedJwt(payload: unknown): string {
  return [
    encodeBase64UrlJson({ alg: 'HS512', typ: 'JWT' }),
    encodeBase64UrlJson({ payload }),
    'signature',
  ].join('.');
}

const okRouteResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

const healthRoute = createAPIRoute({
  name: 'HealthCheck',
  method: HttpMethod.GET,
  path: '/api/health',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
});

type TestAuthContext = { subject: string };

const testAuthCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) => ({ kind: 'principal', value: data }) as const,
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'AUTH',
      session: credential.value.subject,
    }),
  },
  defaultValue: { subject: 'visitor' },
  schema: defineContextSchema<TestAuthContext>({
    dataValidator: (input) => okValidation(input as TestAuthContext),
  }),
});

const strictTestAuthCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) => ({ kind: 'principal', value: data }) as const,
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'AUTH',
      session: credential.value.subject,
    }),
  },
  defaultValue: { subject: 'visitor' },
  schema: defineContextSchema<TestAuthContext>({
    dataValidator: (input): IValidation<TestAuthContext> =>
      typeof input === 'object' &&
      input !== null &&
      typeof (input as { subject?: unknown }).subject === 'string'
        ? okValidation(input as TestAuthContext)
        : { success: false, errors: [], data: input },
  }),
});

const testPlainSessionCodec = createContextCodec({
  name: 'plain',
  scope: 'session',
  defaultValue: { value: 'default' },
  schema: defineContextSchema<{ value: string }>({
    dataValidator: (input) => okValidation(input as { value: string }),
  }),
});

type TestDjmcHostContext = { sessionId: string };

const testDjmcHostCodec = createContextCodec({
  name: 'djmchost',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) => ({ kind: 'principal', value: data }) as const,
    subject: (credential) => credential.value.sessionId,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'DJMC_HOST',
      session: credential.value.sessionId,
    }),
  },
  defaultValue: { sessionId: 'fixture-session' },
  schema: defineContextSchema<TestDjmcHostContext>({
    dataValidator: (input) => {
      if (
        typeof input === 'object' &&
        input !== null &&
        'sessionId' in input &&
        typeof input.sessionId === 'string'
      ) {
        return okValidation({ sessionId: input.sessionId });
      }
      return { success: false, errors: [], data: input };
    },
  }),
});

const createsDjmcHostRoute = createAPIRoute({
  name: 'CreatesDjmcHost',
  method: HttpMethod.POST,
  path: '/api/djmc/create-host',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
  createsContextCodec: { djmchost: testDjmcHostCodec },
});

const djmcHostRoute = createAPIRoute({
  name: 'DjmcHostRequest',
  method: HttpMethod.GET,
  path: '/api/djmc/host-request',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
  contextCodec: { djmchost: testDjmcHostCodec },
});

const signedAuthRoute = createAPIRoute({
  name: 'SignedAuthRoute',
  method: HttpMethod.GET,
  path: '/api/signed-auth',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
  contextCodec: { auth: testAuthCodec },
});

const createsSignedAuthRoute = createAPIRoute({
  name: 'CreatesSignedAuthRoute',
  method: HttpMethod.POST,
  path: '/api/create-signed-auth',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
  createsContextCodec: { auth: testAuthCodec },
});

const plainContextRoute = createAPIRoute({
  name: 'PlainContextRoute',
  method: HttpMethod.GET,
  path: '/api/plain-context',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof okRouteResponse
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(okRouteResponse),
  }),
  contextCodec: { plain: testPlainSessionCodec },
});

function validateRuntimeEvent(
  input: unknown,
): IValidation<Partial<{ runtimeEvent: { ok: boolean } }>> {
  if (
    typeof input === 'object' &&
    input !== null &&
    'runtimeEvent' in input &&
    typeof input.runtimeEvent === 'object' &&
    input.runtimeEvent !== null &&
    'ok' in input.runtimeEvent &&
    typeof input.runtimeEvent.ok === 'boolean'
  ) {
    return okValidation({ runtimeEvent: { ok: input.runtimeEvent.ok } });
  }
  return { success: false, errors: [], data: input };
}

const runtimeStreamRoute = createEventStreamRoute({
  name: 'RuntimeStream',
  path: '/runtime/events',
  schema: defineEventStreamSchema<
    Record<string, never>,
    Record<string, never>,
    BaseEventStreamEventTypes & { runtimeEvent: { ok: boolean } }
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    eventTypes: validateRuntimeEvent,
  }),
});

const signedRuntimeStreamRoute = createEventStreamRoute({
  name: 'SignedRuntimeStream',
  path: '/runtime/signed-events',
  schema: defineEventStreamSchema<
    Record<string, never>,
    { topic: string },
    BaseEventStreamEventTypes & { runtimeEvent: { ok: boolean } }
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({ topic: 'normal query' }),
    eventTypes: validateRuntimeEvent,
  }),
  contextCodec: { auth: testAuthCodec },
});
const djmcHostStreamRoute = createEventStreamRoute({
  name: 'DjmcHostStream',
  path: '/api/djmc/host-events',
  schema: defineEventStreamSchema<
    Record<string, never>,
    Record<string, never>,
    BaseEventStreamEventTypes & { runtimeEvent: { ok: boolean } }
  >({
    pathParams: () => okValidation({}),
    pathQuery: () => okValidation({}),
    eventTypes: validateRuntimeEvent,
  }),
  contextCodec: { djmchost: testDjmcHostCodec },
});

describe('FetchProvider signed auth context storage/replay', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test('captures signed auth response token into the signed auth context storage key', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(async (request: Request) => {
        expect(request.headers.get('Authorization')).toBeNull();
        const headers = new Headers();
        headers.set('X-Use-Authorization', 'signed-context-jwt');
        headers.set('Authorization', 'fallback-signed-context-jwt');
        return new Response(JSON.stringify(okRouteResponse), {
          status: 200,
          headers,
        });
      }),
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await transport.createApiHandler(createsSignedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      {},
    );

    expect(
      sessionStorage.get(createContextStorageKey('test', 'session', 'auth')),
    ).toBe('signed-context-jwt');
  });

  test('captures Authorization fallback when X-Use-Authorization is absent', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(async () => {
        const headers = new Headers();
        headers.set('Authorization', 'authorization-header-token');
        return new Response(JSON.stringify(okRouteResponse), {
          status: 200,
          headers,
        });
      }),
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await transport.createApiHandler(createsSignedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      {},
    );

    expect(
      sessionStorage.get(createContextStorageKey('test', 'session', 'auth')),
    ).toBe('authorization-header-token');
  });

  test('reinitializes with same storage and replays signed auth context as Authorization for non-cookie signed routes', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    const fetchMock = mock(async (request: Request) => {
      return new Response(JSON.stringify(okRouteResponse), {
        status: 200,
        headers:
          request.headers.get('Authorization') === null
            ? { 'X-Use-Authorization': 'persisted-signed-context-jwt' }
            : undefined,
      });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const firstTransport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await firstTransport.createApiHandler(createsSignedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      {},
    );

    const secondTransport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await secondTransport.createApiHandler(signedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { auth: { subject: 'visitor' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(2);
    const replayHeaders = fetchMock.mock.calls[1]?.[0]?.headers;
    expect(replayHeaders?.get('Authorization')).toBe(
      'persisted-signed-context-jwt',
    );
    expect(replayHeaders?.get('X-Session-auth')).toBeNull();
  });

  test('route handler does not replay opaque signed auth storage as X-Session-auth', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stored-signed-context-jwt',
    );
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'plain'),
      '{"value":"from-storage"}',
    );
    const fetchMock = mock(async (request: Request) => {
      const headers = request.headers;
      expect(headers.get('Authorization')).toBe('stored-signed-context-jwt');
      expect(headers.get('X-Session-auth')).toBeNull();
      expect(headers.get('X-Session-plain')).toBe('{"value":"from-storage"}');
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await transport.createApiHandler(signedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { auth: { subject: 'visitor' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('ignores unscoped legacy signed auth storage', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set('auth', 'legacy-signed-context-jwt');
    const fetchMock = mock(async (request: Request) => {
      const headers = request.headers;
      expect(headers.get('Authorization')).toBeNull();
      expect(headers.get('X-Session-auth')).toBeNull();
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await transport.createApiHandler(signedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { auth: { subject: 'visitor' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('does not replay stored signed auth token for routes without signed auth metadata', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stored-signed-context-jwt',
    );
    const fetchMock = mock(async (request: Request) => {
      const headers = request.headers;
      expect(headers.get('Authorization')).toBeNull();
      expect(headers.get('X-Session-auth')).toBeNull();
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    const transportRouteResult = await transport
      .createApiHandler(healthRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        {},
      );
    expect(transportRouteResult.type).toBe('Ok');
    const providerRouteResult = await transport
      .createApiHandler(healthRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        {},
      );
    expect(providerRouteResult.type).toBe('Ok');

    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test('does not encode caller-provided signed auth context without stored token', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    const fetchMock = mock(async (request: Request) => {
      const headers = request.headers;
      expect(headers.get('Authorization')).toBeNull();
      expect(headers.get('X-Session-auth')).toBeNull();
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    await transport.createApiHandler(signedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { auth: { subject: 'visitor' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('clearContext session auth stops signed auth Authorization replay', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stored-signed-context-jwt',
    );
    const fetchMock = mock(async (request: Request) => {
      expect(request.headers.get('Authorization')).toBeNull();
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    transport.provider.clearContext('session', 'auth');

    await transport.createApiHandler(signedAuthRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { auth: { subject: 'visitor' } },
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(
      sessionStorage.get(createContextStorageKey('test', 'session', 'auth')),
    ).toBe('__inkibra_router_context_cleared_v1__');
  });

  test('preserves plain session context behavior while signed auth context stays codec-readable', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    const signedAuthToken = createUnsignedJwt({
      data: JSON.stringify({ subject: 'signed-user' }),
    });
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      signedAuthToken,
    );
    const fetchMock = mock(async (request: Request) => {
      const headers = request.headers;
      expect(headers.get('X-Session-plain')).toBe('{"value":"from-ctx"}');
      expect(headers.get('Authorization')).toBeNull();
      expect(headers.get('X-Session-auth')).toBeNull();
      const responseHeaders = new Headers();
      responseHeaders.set('X-Session-plain', '{"value":"from-response"}');
      return new Response(JSON.stringify(okRouteResponse), {
        status: 200,
        headers: responseHeaders,
      });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });
    transport.createApiHandler(signedAuthRoute);

    expect(transport.provider.getSentContext(testAuthCodec)).toBeUndefined();

    await transport.createApiHandler(plainContextRoute).execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      { plain: { value: 'from-ctx' } },
    );

    expect(transport.readContext('test', testAuthCodec)).toMatchObject({
      type: 'Ok',
      value: {
        subject: 'signed-user',
      },
    });
    expect(transport.readContext('test', testPlainSessionCodec)).toMatchObject({
      type: 'Ok',
      value: {
        value: 'from-response',
      },
    });
  });

  test('writeContext stores signed context tokens verbatim and rejects decoded signed values', () => {
    const sessionStorage = createMemoryStorageAdapter();
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });
    transport.provider.registerContextCodecs([strictTestAuthCodec]);

    const signedAuthToken = createUnsignedJwt({
      data: JSON.stringify({ subject: 'signed-user' }),
    });
    transport.writeContext('session', 'test', 'auth', signedAuthToken);

    expect(
      sessionStorage.get(createContextStorageKey('test', 'session', 'auth')),
    ).toBe(signedAuthToken);
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Ok',
      value: {
        subject: 'signed-user',
      },
    });

    expect(() =>
      transport.writeContext('session', 'test', 'auth', {
        subject: 'decoded-user',
      }),
    ).toThrow('Cannot write decoded signed context "auth"');

    transport.writeContext('session', 'test', 'auth', undefined);
    expect(transport.readContext('test', strictTestAuthCodec)).toBeUndefined();
  });

  test('decodes signed auth context from payload data and rejects legacy top-level payloads', () => {
    const sessionStorage = createMemoryStorageAdapter();
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });
    transport.provider.registerContextCodecs([strictTestAuthCodec]);

    transport.writeContext(
      'session',
      'test',
      'auth',
      createUnsignedJwt({ data: JSON.stringify({ subject: 'signed-user' }) }),
    );
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Ok',
      value: {
        subject: 'signed-user',
      },
    });

    transport.writeContext(
      'session',
      'test',
      'auth',
      createUnsignedJwt({ subject: 'legacy-user' }),
    );
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Err',
      decodeWarnings: [{ type: 'ContextParseError' }],
    });

    transport.writeContext(
      'session',
      'test',
      'auth',
      createUnsignedJwt({ data: JSON.stringify({ id: 'missing-subject' }) }),
    );
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Err',
      decodeWarnings: [{ type: 'ContextValidationError' }],
    });

    transport.writeContext(
      'session',
      'test',
      'auth',
      createUnsignedJwt({ data: '{not-json' }),
    );
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Err',
      decodeWarnings: [{ type: 'ContextParseError' }],
    });

    transport.writeContext('session', 'test', 'auth', '');
    expect(transport.readContext('test', strictTestAuthCodec)).toMatchObject({
      type: 'Err',
      decodeWarnings: [{ type: 'ContextParseError' }],
    });
  });
});

describe('FetchProvider createApiHandler failure mapping', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  function createFailureMappingTransport() {
    return createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
  }

  async function executeHealthRoute() {
    return createFailureMappingTransport()
      .createApiHandler(healthRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        {},
      );
  }

  test('rejecting fetch resolves a TransportError value without throwing', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(async () => {
        throw new Error('network down');
      }),
    });

    await expect(executeHealthRoute()).resolves.toEqual(
      expect.objectContaining({
        type: 'Err',
        origin: 'client-transport',
        error: expect.objectContaining({ type: 'TransportError' }),
      }),
    );
  });

  test('non-JSON response body resolves a ParseError value without throwing', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(
        async () =>
          new Response('not json', {
            status: 200,
            headers: { 'Content-Type': 'text/plain' },
          }),
      ),
    });

    await expect(executeHealthRoute()).resolves.toEqual(
      expect.objectContaining({
        type: 'Err',
        origin: 'client-transport',
        error: expect.objectContaining({ type: 'ParseError' }),
      }),
    );
  });

  test('schema-invalid response resolves a ValidationError value without throwing', async () => {
    const invalidRoute = createAPIRoute({
      name: 'InvalidResponseRoute',
      method: HttpMethod.GET,
      path: '/api/invalid-response',
      schema: defineRouteSchema<
        Record<string, never>,
        Record<string, never>,
        undefined,
        typeof okRouteResponse
      >({
        pathParams: () => okValidation({}),
        pathQuery: () => okValidation({}),
        body: () => okValidation(undefined),
        response: (input): IValidation<typeof okRouteResponse> => ({
          success: false,
          data: input,
          errors: [
            { path: '$input', expected: 'okRouteResponse', value: input },
          ],
        }),
      }),
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(
        async () =>
          new Response(JSON.stringify({ unexpected: true }), { status: 200 }),
      ),
    });

    const result = await createFailureMappingTransport()
      .createApiHandler(invalidRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        {},
      );

    expect(result).toEqual(
      expect.objectContaining({
        type: 'Err',
        origin: 'client-transport',
        error: expect.objectContaining({ type: 'ValidationError' }),
      }),
    );
  });
});
const originalEventSource = globalThis.EventSource;
const originalFetch = globalThis.fetch;

/**
 * The bus defers `onConnect` by a microtask so every synchronous subscriber is
 * registered before the stream opens. Awaiting one tick lets that connection
 * open while the EventSource stub is still installed.
 */
const flushEventStreamConnect = () => Promise.resolve();

describe('FetchProvider event stream auth propagation', () => {
  beforeEach(() => {
    MockEventSource.instances = [];
    Object.defineProperty(globalThis, 'EventSource', {
      configurable: true,
      writable: true,
      value: MockEventSource,
    });
  });

  afterEach(() => {
    Object.defineProperty(globalThis, 'EventSource', {
      configurable: true,
      writable: true,
      value: originalEventSource,
    });
    globalThis.fetch = originalFetch;
  });
  test('carries a created DJMC host context through storage, request replay, and stream query', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    const hostKeys = contextTransportKeys(testDjmcHostCodec);
    const hostToken = 'signed-djmc-host-context';
    const fetchMock = mock(async (request: Request) => {
      const requestHeaders = request.headers;
      if (fetchMock.mock.calls.length === 1) {
        expect(requestHeaders?.get(hostKeys.header)).toBeNull();
        const responseHeaders = new Headers();
        responseHeaders.set(hostKeys.mirrorHeader, hostToken);
        responseHeaders.set(hostKeys.header, hostToken);
        responseHeaders.set(
          'set-cookie',
          `${hostKeys.cookie}=${hostToken}; Path=/`,
        );
        expect(responseHeaders.get(hostKeys.mirrorHeader)).toBe(hostToken);
        expect(responseHeaders.get(hostKeys.header)).toBe(hostToken);
        expect(responseHeaders.get('set-cookie')).toContain(
          `${hostKeys.cookie}=${hostToken}`,
        );
        return new Response(JSON.stringify(okRouteResponse), {
          status: 201,
          headers: responseHeaders,
        });
      }

      expect(requestHeaders?.get(hostKeys.header)).toBe(hostToken);
      expect(requestHeaders?.get(hostKeys.mirrorHeader)).toBeNull();
      return new Response(JSON.stringify(okRouteResponse), { status: 200 });
    });
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: fetchMock,
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    const createResult = await transport
      .createApiHandler(createsDjmcHostRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        {},
      );
    expect(createResult.type).toBe('Ok');
    expect(
      sessionStorage.get(
        createContextStorageKey('test', 'session', testDjmcHostCodec.name),
      ),
    ).toBe(hostToken);

    const requestResult = await transport
      .createApiHandler(djmcHostRoute)
      .execute(
        {
          pathParams: {},
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        { djmchost: { sessionId: 'fixture-session' } },
      );
    expect(requestResult.type).toBe('Ok');

    const streamHandler =
      transport.createEventStreamHandler(djmcHostStreamRoute);
    const bus = streamHandler.getBus(
      { pathParams: {}, pathQuery: {} },
      { djmchost: { sessionId: 'fixture-session' } },
    );
    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    await flushEventStreamConnect();

    expect(MockEventSource.instances.at(-1)?.url).toBe(
      `https://example.test/api/djmc/host-events?${hostKeys.query}=${hostToken}`,
    );
    expect(fetchMock).toHaveBeenCalledTimes(2);
    unsubscribe();
  });

  test('does not use response authorization headers as route-agnostic EventSource auth', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(async (_input: RequestInfo | URL, _init?: RequestInit) => {
        const headers = new Headers();
        headers.set('X-Use-Authorization', 'Bearer auth-from-header');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers,
        });
      }),
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });

    const apiHandler = transport.createApiHandler(healthRoute);

    await apiHandler.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      {},
    );

    const streamHandler =
      transport.createEventStreamHandler(runtimeStreamRoute);

    const bus = streamHandler.getBus(
      {
        pathParams: {},
        pathQuery: {},
      },
      {},
    );

    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    await flushEventStreamConnect();

    const openedUrl = MockEventSource.instances.at(-1)?.url;
    expect(openedUrl).toBe('https://example.test/runtime/events');

    unsubscribe();
  });

  test('omits authorization query for same-origin EventSource URLs when using credentials', async () => {
    Object.defineProperty(globalThis, 'fetch', {
      configurable: true,
      writable: true,
      value: mock(async (_input: RequestInfo | URL, _init?: RequestInit) => {
        const headers = new Headers();
        headers.set('X-Use-Authorization', 'Bearer auth-from-header');
        return new Response(JSON.stringify({ ok: true }), {
          status: 200,
          headers,
        });
      }),
    });

    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: '',
      logger: createMockLogger(),
      includeCredentials: true,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });

    const apiHandler = transport.createApiHandler(healthRoute);

    await apiHandler.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: undefined,
        files: undefined,
      },
      {},
    );

    const streamHandler =
      transport.createEventStreamHandler(runtimeStreamRoute);

    const bus = streamHandler.getBus(
      {
        pathParams: {},
        pathQuery: {},
      },
      {},
    );

    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    await flushEventStreamConnect();

    const openedUrl = MockEventSource.instances.at(-1)?.url;
    expect(openedUrl).toBe('/runtime/events');

    unsubscribe();
  });

  test('uses raw stored signed auth while JSON-encoding normal EventSource path query', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stored-signed-context-jwt',
    );
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
    });

    const streamHandler = transport.createEventStreamHandler(
      signedRuntimeStreamRoute,
    );
    const bus = streamHandler.getBus(
      {
        pathParams: {},
        pathQuery: { topic: 'normal query' },
      },
      {},
    );

    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    await flushEventStreamConnect();

    const openedUrl = MockEventSource.instances.at(-1)?.url;
    expect(openedUrl).toBe(
      'https://example.test/runtime/signed-events?topic=%22normal+query%22&authorization=stored-signed-context-jwt',
    );

    unsubscribe();
  });

  test('publishes validated named events and normalized completion results', async () => {
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const bus = transport
      .createEventStreamHandler(runtimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: {} });
    const onRuntimeEvent = mock((_data: { ok: boolean }) => {});
    const onComplete = mock((_result: unknown) => {});
    const unsubscribeEvent = bus.subscribe('runtimeEvent', onRuntimeEvent);
    const unsubscribeComplete = bus.onComplete(onComplete);
    await flushEventStreamConnect();
    const source = MockEventSource.instances.at(-1)!;

    source.emit('connection', '{}');
    source.emit('runtimeEvent', '{"ok":false}');
    source.emit('__complete', '{"type":"Ok"}');

    expect(onRuntimeEvent).toHaveBeenCalledWith({ ok: false });
    expect(onComplete).toHaveBeenCalledWith({
      type: 'Ok',
      value: undefined,
      isOk: true,
      isErr: false,
    });
    expect(bus.status).toBe('completed');
    expect(source.readyState).toBe(MockEventSource.CLOSED);
    unsubscribeEvent();
    unsubscribeComplete();
  });

  test('delivers a named event emitted on the connection opened after subscription', async () => {
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const bus = transport
      .createEventStreamHandler(runtimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: {} });
    const onRuntimeEvent = mock((_data: { ok: boolean }) => {});

    // The only subscriber registers before any transport exists, which is the
    // ordering a mounting component produces.
    const unsubscribe = bus.subscribe('runtimeEvent', onRuntimeEvent);
    await flushEventStreamConnect();
    const source = MockEventSource.instances.at(-1)!;
    source.emit('runtimeEvent', '{"ok":true}');

    expect(onRuntimeEvent).toHaveBeenCalledWith({ ok: true });

    unsubscribe();
  });

  test('delivers a named event after the connection is replaced', async () => {
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const bus = transport
      .createEventStreamHandler(runtimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: {} });

    const unsubscribeFirst = bus.subscribe('runtimeEvent', () => {});
    await flushEventStreamConnect();
    const firstSource = MockEventSource.instances.at(-1)!;
    unsubscribeFirst();

    const onReconnectedEvent = mock((_data: { ok: boolean }) => {});
    const unsubscribeSecond = bus.subscribe('runtimeEvent', onReconnectedEvent);
    await flushEventStreamConnect();
    const secondSource = MockEventSource.instances.at(-1)!;

    expect(secondSource).not.toBe(firstSource);
    secondSource.emit('runtimeEvent', '{"ok":false}');
    expect(onReconnectedEvent).toHaveBeenCalledWith({ ok: false });

    unsubscribeSecond();
  });
  test('reattaches named events when terminal lifecycle creates a replacement bus', async () => {
    for (const terminalCause of ['complete', 'error'] as const) {
      const transport = createFetchTransport({
        appName: 'test',
        baseUrl: 'https://example.test',
        logger: createMockLogger(),
        includeCredentials: false,
        storageAdapters: {
          session: createMemoryStorageAdapter(),
          device: createMemoryStorageAdapter(),
        },
      });
      const streamHandler =
        transport.createEventStreamHandler(runtimeStreamRoute);
      const routeArgs = { pathParams: {}, pathQuery: {} };
      const firstBus = streamHandler.getBus(routeArgs);
      const unsubscribeFirst = firstBus.subscribe('runtimeEvent', () => {});
      await flushEventStreamConnect();
      const firstSource = MockEventSource.instances.at(-1)!;

      if (terminalCause === 'complete') {
        firstSource.emit('__complete', '{"type":"Ok"}');
      } else {
        firstSource.onerror?.(new Event('error'));
      }

      const secondBus = streamHandler.getBus(routeArgs);
      const onReplacementEvent = mock((_data: { ok: boolean }) => {});
      const unsubscribeSecond = secondBus.subscribe(
        'runtimeEvent',
        onReplacementEvent,
      );
      await flushEventStreamConnect();
      const secondSource = MockEventSource.instances.at(-1)!;

      expect(secondSource).not.toBe(firstSource);
      secondSource.emit('runtimeEvent', '{"ok":true}');
      expect(onReplacementEvent).toHaveBeenCalledWith({ ok: true });

      unsubscribeFirst();
      unsubscribeSecond();
    }
  });

  test('shares one managed bus and delivers named events to each subscriber', async () => {
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      includeCredentials: false,
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const streamHandler =
      transport.createEventStreamHandler(runtimeStreamRoute);
    const routeArgs = { pathParams: {}, pathQuery: {} };
    const firstBus = streamHandler.getBus(routeArgs);
    const secondBus = streamHandler.getBus(routeArgs);

    // Identical route arguments are managed as one shared bus, so subscribers
    // observe one underlying EventSource and retain it while one unsubscribes.
    expect(secondBus).toBe(firstBus);
    const onFirstEvent = mock((_data: { ok: boolean }) => {});
    const onSecondEvent = mock((_data: { ok: boolean }) => {});
    const unsubscribeFirst = firstBus.subscribe('runtimeEvent', onFirstEvent);
    const unsubscribeSecond = secondBus.subscribe(
      'runtimeEvent',
      onSecondEvent,
    );
    await flushEventStreamConnect();
    expect(MockEventSource.instances).toHaveLength(1);
    const source = MockEventSource.instances[0]!;

    source.emit('runtimeEvent', '{"ok":true}');
    expect(onFirstEvent).toHaveBeenCalledTimes(1);
    expect(onFirstEvent).toHaveBeenCalledWith({ ok: true });
    expect(onSecondEvent).toHaveBeenCalledTimes(1);
    expect(onSecondEvent).toHaveBeenCalledWith({ ok: true });

    unsubscribeFirst();
    source.emit('runtimeEvent', '{"ok":false}');
    expect(onFirstEvent).toHaveBeenCalledTimes(1);
    expect(onSecondEvent).toHaveBeenCalledTimes(2);
    expect(onSecondEvent).toHaveBeenLastCalledWith({ ok: false });
    expect(source.readyState).not.toBe(MockEventSource.CLOSED);

    unsubscribeSecond();
  });

  test('rejects malformed named events and completion frames without typed publication', async () => {
    const invalidFrames = [
      { event: 'runtimeEvent', data: 'not-json' },
      { event: 'runtimeEvent', data: '{"ok":"wrong"}' },
      { event: '__complete', data: '{"type":"Err"}' },
      { event: '__complete', data: '{"type":"Ok","value":{}}' },
    ] as const;

    for (const invalidFrame of invalidFrames) {
      const transport = createFetchTransport({
        appName: 'test',
        baseUrl: 'https://example.test',
        logger: createMockLogger(),
        includeCredentials: false,
        storageAdapters: {
          session: createMemoryStorageAdapter(),
          device: createMemoryStorageAdapter(),
        },
      });
      const bus = transport
        .createEventStreamHandler(runtimeStreamRoute)
        .getBus({ pathParams: {}, pathQuery: {} });
      const onRuntimeEvent = mock((_data: { ok: boolean }) => {});
      const onComplete = mock((_result: unknown) => {});
      const unsubscribeEvent = bus.subscribe('runtimeEvent', onRuntimeEvent);
      const unsubscribeComplete = bus.onComplete(onComplete);
      await flushEventStreamConnect();
      const source = MockEventSource.instances.at(-1)!;

      source.emit(invalidFrame.event, invalidFrame.data);

      expect(onRuntimeEvent).not.toHaveBeenCalled();
      expect(onComplete).not.toHaveBeenCalled();
      expect(bus.status).toBe('error');
      expect(source.readyState).toBe(MockEventSource.CLOSED);
      unsubscribeEvent();
      unsubscribeComplete();
    }
  });

  test('consumes injected SSE across byte boundaries and cancels after completion', async () => {
    const wire = new TextEncoder().encode(
      ': café\r\n\r\nevent: runtimeEvent\r\ndata: {"ok":\r\ndata: true}\r\n\r\n' +
        'event: __complete\ndata: {"type":"Ok"}\n\n' +
        'event: runtimeEvent\ndata: {"ok":false}\n\n',
    );
    let offset = 0;
    let cancelled = false;
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (offset < wire.length)
                controller.enqueue(wire.slice(offset, ++offset));
            },
            cancel() {
              cancelled = true;
            },
          }),
          { headers: { 'content-type': 'text/event-stream' } },
        ),
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const bus = transport
      .createEventStreamHandler(runtimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: {} });
    const events: { ok: boolean }[] = [];
    const completed = Promise.withResolvers<unknown>();
    const unsubscribe = bus.subscribe('runtimeEvent', (event) =>
      events.push(event),
    );
    const unsubscribeComplete = bus.onComplete(completed.resolve);
    try {
      await completed.promise;
      expect(events).toEqual([{ ok: true }]);
      expect(cancelled).toBe(true);
      expect(transport.provider.activeEventStreamCount).toBe(0);
      expect(MockEventSource.instances).toEqual([]);
    } finally {
      unsubscribe();
      unsubscribeComplete();
    }
  });
});

describe('FetchProvider stale signed context exchange', () => {
  const callArgs = {
    pathParams: {},
    pathQuery: {},
    body: undefined,
    files: undefined,
  } as const;

  function staleTransport() {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stale-token',
    );
    const fetchMock = mock(async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === '/api/create-signed-auth') {
        return new Response(JSON.stringify(okRouteResponse), {
          headers: { 'X-Use-Authorization': 'fresh-token' },
        });
      }
      const stale = request.headers.get('Authorization') === 'stale-token';
      return new Response(
        JSON.stringify(stale ? { not: 'parsed' } : okRouteResponse),
        stale ? { status: 401, headers: { 'X-Context-Stale': 'auth' } } : {},
      );
    });
    const exchange = mock((provider: FetchProvider) =>
      provider.createApiHandler(createsSignedAuthRoute).execute(callArgs, {}),
    );
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      fetch: fetchMock,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
      staleContextExchange: { exchange },
    });
    return { transport, fetchMock, exchange };
  }

  test('exchanges once for concurrent stale responses and retries each with the fresh credential', async () => {
    const { transport, fetchMock, exchange } = staleTransport();
    const handler = transport.createApiHandler(signedAuthRoute);

    const results = await Promise.all([
      handler.execute(callArgs, { auth: { subject: 'member' } }),
      handler.execute(callArgs, { auth: { subject: 'member' } }),
    ]);

    expect(results).toEqual([okRouteResponse, okRouteResponse]);
    expect(exchange).toHaveBeenCalledTimes(1);
    const retried = fetchMock.mock.calls
      .map(([request]) => request)
      .filter((request) => new URL(request.url).pathname === '/api/signed-auth')
      .map((request) => request.headers.get('Authorization'));
    expect(retried).toEqual([
      'stale-token',
      'stale-token',
      'fresh-token',
      'fresh-token',
    ]);
  });

  test('retries a request only once when the exchange does not renew the credential', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    const fetchMock = mock(
      async () =>
        new Response(JSON.stringify(okRouteResponse), {
          status: 401,
          headers: { 'X-Context-Stale': 'auth' },
        }),
    );
    const exchange = mock(async () => undefined);
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      fetch: fetchMock,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
      staleContextExchange: { exchange },
    });

    const result = await transport
      .createApiHandler(signedAuthRoute)
      .execute(callArgs, { auth: { subject: 'member' } });

    expect(result).toEqual(okRouteResponse);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(exchange).toHaveBeenCalledTimes(1);
  });

  test('renews a stale credential before reopening an event stream', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stale-token',
    );
    const streamAuthorizations: (string | null)[] = [];
    const fetchMock = mock(async (request: Request) => {
      const url = new URL(request.url);
      if (url.pathname === '/api/create-signed-auth')
        return new Response(JSON.stringify(okRouteResponse), {
          headers: { 'X-Use-Authorization': 'fresh-token' },
        });
      const authorization = url.searchParams.get('authorization');
      streamAuthorizations.push(authorization);
      if (authorization === 'stale-token')
        return new Response('stale', {
          status: 401,
          headers: { 'X-Context-Stale': 'auth' },
        });
      return new Response('event: __complete\ndata: {"type":"Ok"}\n\n', {
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const exchange = mock((provider: FetchProvider) =>
      provider.createApiHandler(createsSignedAuthRoute).execute(callArgs, {}),
    );
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      fetch: fetchMock,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
      staleContextExchange: { exchange },
    });
    const bus = transport
      .createEventStreamHandler(signedRuntimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: { topic: 'normal query' } });
    const completed = Promise.withResolvers<unknown>();
    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    const unsubscribeComplete = bus.onComplete(completed.resolve);
    try {
      expect(await completed.promise).toMatchObject({ type: 'Ok' });
      expect(exchange).toHaveBeenCalledTimes(1);
      expect(streamAuthorizations).toEqual(['stale-token', 'fresh-token']);
    } finally {
      unsubscribe();
      unsubscribeComplete();
    }
  });

  test('a stream still refused after renewal fails without another exchange', async () => {
    const sessionStorage = createMemoryStorageAdapter();
    sessionStorage.set(
      createContextStorageKey('test', 'session', 'auth'),
      'stale-token',
    );
    const fetchMock = mock(
      async () =>
        new Response('stale', {
          status: 401,
          headers: { 'X-Context-Stale': 'auth' },
        }),
    );
    const exchange = mock(async () => undefined);
    const transport = createFetchTransport({
      appName: 'test',
      baseUrl: 'https://example.test',
      logger: createMockLogger(),
      fetch: fetchMock,
      storageAdapters: {
        session: sessionStorage,
        device: createMemoryStorageAdapter(),
      },
      staleContextExchange: { exchange },
    });
    const bus = transport
      .createEventStreamHandler(signedRuntimeStreamRoute)
      .getBus({ pathParams: {}, pathQuery: { topic: 'normal query' } });
    const errored = Promise.withResolvers<void>();
    const unsubscribeStatus = bus.onStatus((status) => {
      if (status === 'error') errored.resolve();
    });
    const unsubscribe = bus.subscribe('runtimeEvent', () => {});
    try {
      await errored.promise;
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(exchange).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
      unsubscribeStatus();
    }
  });

  describe('native EventSource', () => {
    beforeEach(() => {
      MockEventSource.instances = [];
      Object.defineProperty(globalThis, 'EventSource', {
        configurable: true,
        writable: true,
        value: MockEventSource,
      });
    });
    afterEach(() => {
      Object.defineProperty(globalThis, 'EventSource', {
        configurable: true,
        writable: true,
        value: originalEventSource,
      });
      globalThis.fetch = originalFetch;
    });

    function nativeTransport() {
      const sessionStorage = createMemoryStorageAdapter();
      sessionStorage.set(
        createContextStorageKey('test', 'session', 'auth'),
        'stale-token',
      );
      Object.defineProperty(globalThis, 'fetch', {
        configurable: true,
        writable: true,
        value: async () =>
          new Response(JSON.stringify(okRouteResponse), {
            headers: { 'X-Use-Authorization': 'fresh-token' },
          }),
      });
      const exchange = mock((provider: FetchProvider) =>
        provider.createApiHandler(createsSignedAuthRoute).execute(callArgs, {}),
      );
      const transport = createFetchTransport({
        appName: 'test',
        baseUrl: 'https://example.test',
        logger: createMockLogger(),
        includeCredentials: false,
        storageAdapters: {
          session: sessionStorage,
          device: createMemoryStorageAdapter(),
        },
        staleContextExchange: { exchange },
      });
      const bus = transport
        .createEventStreamHandler(signedRuntimeStreamRoute)
        .getBus({ pathParams: {}, pathQuery: { topic: 'normal query' } });
      return { bus, exchange };
    }

    test('a refusal before the stream opens renews once and reopens with the fresh credential', async () => {
      const { bus, exchange } = nativeTransport();
      const unsubscribe = bus.subscribe('runtimeEvent', () => {});
      try {
        await flushEventStreamConnect();
        const refused = MockEventSource.instances.at(-1)!;
        expect(new URL(refused.url).searchParams.get('authorization')).toBe(
          'stale-token',
        );
        refused.onerror?.(new Event('error'));
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(exchange).toHaveBeenCalledTimes(1);
        expect(MockEventSource.instances).toHaveLength(2);
        const reopened = MockEventSource.instances.at(-1)!;
        expect(new URL(reopened.url).searchParams.get('authorization')).toBe(
          'fresh-token',
        );
        expect(bus.status).not.toBe('error');

        reopened.onerror?.(new Event('error'));
        await Promise.resolve();
        await Promise.resolve();
        expect(exchange).toHaveBeenCalledTimes(1);
        expect(MockEventSource.instances).toHaveLength(2);
        expect(bus.status).toBe('error');
      } finally {
        unsubscribe();
      }
    });

    test('an error after the stream opened does not renew', async () => {
      const { bus, exchange } = nativeTransport();
      const unsubscribe = bus.subscribe('runtimeEvent', () => {});
      try {
        await flushEventStreamConnect();
        const source = MockEventSource.instances.at(-1)!;
        source.onopen?.(new Event('open'));
        source.onerror?.(new Event('error'));
        await Promise.resolve();

        expect(exchange).not.toHaveBeenCalled();
        expect(MockEventSource.instances).toHaveLength(1);
        expect(bus.status).toBe('error');
      } finally {
        unsubscribe();
      }
    });
  });
});
