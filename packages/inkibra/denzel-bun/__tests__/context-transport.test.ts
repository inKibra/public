import { describe, expect, setSystemTime, test } from 'bun:test';
import { issueJWT, validateJWT } from '@inkibra/crypto-jwt-claim';
import {
  contextTransportKeys,
  createContextCodec,
  createContextStorageKey,
  defineContextSchema,
} from '@inkibra/router';
import {
  buildRequestContext,
  createContextStorageSnapshots,
  createResponseContext,
  deleteContext,
  type JwtConfig,
  readContextFromRequest,
  writeContextsToResponse,
  writeContextToResponse,
} from '@inkibra/router-runtime';

type SessionData = { userId: string };
type SessionError = { type: 'InvalidSession' };
type SignedAccessContextData = {
  contextType: 'VISITOR' | 'AUTHENTICATED' | 'SUSPENDED';
  session: 'VISITOR' | 'AUTHENTICATED' | 'SUSPENDED';
  id: string;
  sessionId: string;
  roles: string[];
  elevations: string[];
  fullName?: string;
  email?: string;
};

function success<T>(data: T) {
  return {
    success: true,
    data,
    errors: [],
  };
}

function failure<T>(input: unknown) {
  return {
    success: false,
    errors: [
      {
        path: '$input',
        expected: 'SessionData',
        value: input,
      },
    ],
    data: input as T,
  };
}
function isStringArray(input: unknown): input is string[] {
  return (
    Array.isArray(input) && input.every((item) => typeof item === 'string')
  );
}

function isSignedAccessContextData(
  input: unknown,
): input is SignedAccessContextData {
  if (!input || typeof input !== 'object') return false;
  const value = input as Record<string, unknown>;
  const validType =
    value.contextType === 'VISITOR' ||
    value.contextType === 'AUTHENTICATED' ||
    value.contextType === 'SUSPENDED';
  const validSession =
    value.session === 'VISITOR' ||
    value.session === 'AUTHENTICATED' ||
    value.session === 'SUSPENDED';
  return (
    validType &&
    validSession &&
    typeof value.id === 'string' &&
    typeof value.sessionId === 'string' &&
    isStringArray(value.roles) &&
    isStringArray(value.elevations)
  );
}

const sessionCodec = createContextCodec({
  name: 'session',
  scope: 'session',
  schema: defineContextSchema<SessionData, never, SessionError>({
    dataValidator: (input: unknown) => {
      if (
        input &&
        typeof input === 'object' &&
        'userId' in input &&
        typeof (input as { userId: unknown }).userId === 'string'
      ) {
        return success(input as SessionData);
      }

      return failure<SessionData>(input);
    },
  }),
  defaultValue: { userId: 'guest' },
});

const deviceCodec = createContextCodec({
  name: 'prefs',
  scope: 'device',
  schema: defineContextSchema<SessionData, never, SessionError>({
    dataValidator: (input: unknown) => {
      if (
        input &&
        typeof input === 'object' &&
        'userId' in input &&
        typeof (input as { userId: unknown }).userId === 'string'
      ) {
        return success(input as SessionData);
      }

      return failure<SessionData>(input);
    },
  }),
  defaultValue: { userId: 'guest-device' },
});

const responseCodec = createContextCodec({
  name: 'page-state',
  scope: 'response',
  schema: defineContextSchema<SessionData, never, SessionError>({
    dataValidator: (input: unknown) => {
      if (
        input &&
        typeof input === 'object' &&
        'userId' in input &&
        typeof input.userId === 'string'
      ) {
        return success<SessionData>({ userId: input.userId });
      }

      return failure<SessionData>(input);
    },
  }),
  defaultValue: { userId: 'response-default' },
});

const signedSessionCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) =>
      data === null
        ? { kind: 'provisional', value: data }
        : { kind: 'principal', value: data },
    subject: (credential) =>
      credential.value === null ? 'visitor' : credential.value.userId,
    lifetimeSeconds: (credential, runtime) =>
      credential.kind === 'provisional'
        ? runtime.provisionalValiditySeconds
        : runtime.principalValiditySeconds,
    envelope: (credential) =>
      credential.value === null
        ? { contextType: 'VISITOR', session: 'VISITOR' }
        : { contextType: 'AUTHENTICATED', session: 'AUTHENTICATED' },
  },
  schema: defineContextSchema<SessionData | null, never, SessionError>({
    dataValidator: (input: unknown) => {
      if (input === null) {
        return success<SessionData | null>(null);
      }

      if (
        input &&
        typeof input === 'object' &&
        'userId' in input &&
        typeof (input as { userId: unknown }).userId === 'string'
      ) {
        return success(input as SessionData);
      }

      return failure<SessionData | null>(input);
    },
  }),
  defaultValue: null as SessionData | null,
});

const signedAccessContextCodec = createContextCodec({
  name: 'signed-access',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) =>
      data === null || data.contextType === 'VISITOR'
        ? { kind: 'provisional', value: data }
        : { kind: 'principal', value: data },
    subject: (credential) =>
      credential.value === null ? 'visitor' : credential.value.id,
    lifetimeSeconds: (credential, runtime) =>
      credential.kind === 'provisional'
        ? runtime.provisionalValiditySeconds
        : runtime.principalValiditySeconds,
    envelope: (credential) =>
      credential.value === null
        ? { contextType: 'VISITOR', session: 'VISITOR' }
        : {
            contextType: credential.value.contextType,
            session: credential.value.session,
          },
  },
  schema: defineContextSchema<
    SignedAccessContextData | null,
    never,
    SessionError
  >({
    dataValidator: (input: unknown) => {
      if (input === null) {
        return success<SignedAccessContextData | null>(null);
      }

      if (isSignedAccessContextData(input)) {
        return success(input);
      }

      return failure<SignedAccessContextData | null>(input);
    },
  }),
  defaultValue: null as SignedAccessContextData | null,
});
const signedAccessContextKeys = contextTransportKeys(signedAccessContextCodec);

const jwtConfig: JwtConfig = {
  secret: 'test-secret',
  issuer: 'test-issuer',
  authenticatedValiditySeconds: 60,
  visitorValiditySeconds: 60,
};
const localJwtConfig: JwtConfig = {
  ...jwtConfig,
  cookieSecure: false,
};

const distinctExpiryJwtConfig: JwtConfig = {
  ...jwtConfig,
  authenticatedValiditySeconds: 120,
  visitorValiditySeconds: 30,
};

const domainJwtConfig: JwtConfig = {
  ...jwtConfig,
  cookieDomains: {
    'app.example.com': '.example.com',
  },
};
const localDomainJwtConfig: JwtConfig = {
  ...domainJwtConfig,
  cookieSecure: false,
};

const domainDistinctExpiryJwtConfig: JwtConfig = {
  ...distinctExpiryJwtConfig,
  cookieDomains: domainJwtConfig.cookieDomains,
};

function createSignedAccessContext(
  contextType: SignedAccessContextData['contextType'],
  id: string,
): SignedAccessContextData {
  return {
    contextType,
    session: contextType,
    id,
    sessionId: id,
    roles: contextType === 'AUTHENTICATED' ? ['SESSION_ADMIN'] : [],
    elevations: contextType === 'AUTHENTICATED' ? ['SESSION_ADMIN'] : [],
    email: `${id}@example.com`,
    fullName: `${contextType} ${id}`,
  };
}

async function issueSignedAccessContextToken(
  payload: SignedAccessContextData,
): Promise<string> {
  const { tokenString } = await issueJWT(
    jwtConfig.secret,
    jwtConfig.issuer,
    payload.sessionId,
    {
      contextType: payload.contextType,
      data: JSON.stringify(payload),
      session: payload.session,
    },
    1,
  );
  return tokenString;
}

function findIssuedAuthorizationCookie(setCookies: string[]): string {
  const issuedCookie = setCookies.find(
    (cookie) =>
      cookie.startsWith('Authorization=') &&
      !cookie.startsWith('Authorization=;'),
  );
  if (!issuedCookie) {
    throw new Error(
      `Expected issued Authorization Set-Cookie header.\nSet-Cookie headers:\n${setCookies.join('\n')}`,
    );
  }
  return issuedCookie;
}

function expectSetCookie(
  setCookies: string[],
  predicate: (cookie: string) => boolean,
  message: string,
): void {
  if (!setCookies.some(predicate)) {
    throw new Error(
      `${message}\nSet-Cookie headers:\n${setCookies.join('\n')}`,
    );
  }
}

async function readSignedAccessFromHeaders(headers: HeadersInit) {
  return readContextFromRequest(
    buildRequestContext(
      new Request('http://localhost/profile', {
        headers,
      }),
    ),
    signedAccessContextCodec,
    jwtConfig,
  );
}

describe('context-transport', () => {
  test('readContextFromRequest uses query before header and cookie', async () => {
    const url = new URL('http://localhost/profile');
    url.searchParams.set(
      'ctx-session-session',
      JSON.stringify({ userId: 'q' }),
    );

    const request = new Request(url, {
      method: 'GET',
      headers: {
        'X-Session-session': JSON.stringify({ userId: 'h' }),
        Cookie: `ctx-session-session=${encodeURIComponent(JSON.stringify({ userId: 'c' }))}`,
      },
    });

    const ctx = buildRequestContext(request);
    const read = await readContextFromRequest(ctx, sessionCodec);

    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.source).toBe('query');
      expect(read.value).toEqual({ userId: 'q' });
    }
  });

  test('returns parse_error for invalid JSON payloads', async () => {
    const request = new Request('http://localhost/profile', {
      method: 'GET',
      headers: {
        'X-Session-session': 'not-json',
      },
    });

    const ctx = buildRequestContext(request);
    const read = await readContextFromRequest(ctx, sessionCodec);

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('parse_error');
    }
  });

  test('returns parse_error for present empty JSON context values', async () => {
    const request = new Request('http://localhost/profile', {
      method: 'GET',
      headers: {
        'X-Session-session': '',
      },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      sessionCodec,
    );

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('parse_error');
    }
  });

  test('returns validation_error for JSON payloads that fail schema validation', async () => {
    const url = new URL('http://localhost/profile');
    url.searchParams.set('ctx-session-session', JSON.stringify({ bad: true }));

    const ctx = buildRequestContext(new Request(url));
    const read = await readContextFromRequest(ctx, sessionCodec);

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('validation_error');
    }
  });

  test('buildRequestContext preserves duplicate cookies in header order while flat cookies keep the first value', () => {
    const ctx = buildRequestContext(
      new Request('http://localhost/profile', {
        headers: {
          Cookie:
            'Authorization=first-token; theme=dark; Authorization=second-token',
        },
      }),
    );

    expect(ctx.cookies.get('Authorization')).toBe('first-token');
    expect(ctx.cookiesAll.get('Authorization')).toEqual([
      'first-token',
      'second-token',
    ]);
  });

  test('readContextFromRequest ignores response-scoped plain transport data', async () => {
    const url = new URL('http://localhost/profile');
    url.searchParams.set(
      'ctx-response-page-state',
      JSON.stringify({ userId: 'query-response' }),
    );
    url.searchParams.set(
      'ctx-device-page-state',
      JSON.stringify({ userId: 'query-device' }),
    );
    const cookieResponseValue = encodeURIComponent(
      JSON.stringify({ userId: 'cookie-response' }),
    );
    const cookieDeviceValue = encodeURIComponent(
      JSON.stringify({ userId: 'cookie-device' }),
    );

    const request = new Request(url, {
      method: 'GET',
      headers: {
        'X-Response-page-state': JSON.stringify({
          userId: 'header-response',
        }),
        'X-Device-page-state': JSON.stringify({ userId: 'header-device' }),
        Cookie: [
          `ctx-response-page-state=${cookieResponseValue}`,
          `ctx-device-page-state=${cookieDeviceValue}`,
        ].join('; '),
      },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      responseCodec,
    );

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('not_found');
    }
  });

  test('writeContextToResponse skips response-scoped plain headers and cookies', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      responseCodec,
      { userId: 'render-only' },
      undefined,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    let headerCount = 0;
    response.headers.forEach(() => {
      headerCount += 1;
    });
    expect(headerCount).toBe(0);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('deleteContext leaves response-scoped plain transport untouched', () => {
    const responseContext = createResponseContext();
    deleteContext(responseContext, responseCodec, undefined, {
      hostname: 'localhost',
    });

    const response = responseContext.toResponse(null);
    let headerCount = 0;
    response.headers.forEach(() => {
      headerCount += 1;
    });
    expect(headerCount).toBe(0);
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('writeContextToResponse writes session values to header and session cookie', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      sessionCodec,
      { userId: 'alice' },
      undefined,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const setCookie = response.headers.get('set-cookie');

    expect(setCookie).toContain('Secure');
    expect(response.headers.get('x-session-session')).toBe(
      JSON.stringify({ userId: 'alice' }),
    );
    expect(setCookie).toContain('ctx-session-session=');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).not.toContain('Max-Age=31536000');
  });

  test('writeContextToResponse writes device values to persistent cookie', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      deviceCodec,
      {
        userId: 'mobile',
      },
      undefined,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const setCookie = response.headers.get('set-cookie');

    expect(response.headers.get('x-device-prefs')).toBe(
      JSON.stringify({ userId: 'mobile' }),
    );
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('ctx-device-prefs=');
    expect(setCookie).toContain('Max-Age=31536000');
    expect(setCookie).not.toContain('HttpOnly');
  });
  test('writeContextToResponse omits Secure from plain cookies when cookieSecure is false', async () => {
    const sessionResponseContext = createResponseContext();
    await writeContextToResponse(
      sessionResponseContext,
      sessionCodec,
      { userId: 'local-session' },
      localJwtConfig,
      { hostname: 'localhost' },
    );
    const sessionCookie = sessionResponseContext
      .toResponse(null)
      .headers.getSetCookie()
      .find((cookie) => cookie.startsWith('ctx-session-session='));
    if (!sessionCookie) {
      throw new Error('Expected local session cookie');
    }
    expect(sessionCookie).not.toContain('Secure');

    const deviceResponseContext = createResponseContext();
    await writeContextToResponse(
      deviceResponseContext,
      deviceCodec,
      { userId: 'local-device' },
      localJwtConfig,
      { hostname: 'localhost' },
    );
    const deviceCookie = deviceResponseContext
      .toResponse(null)
      .headers.getSetCookie()
      .find((cookie) => cookie.startsWith('ctx-device-prefs='));
    if (!deviceCookie) {
      throw new Error('Expected local device cookie');
    }
    expect(deviceCookie).not.toContain('Secure');
  });

  test('writeContextToResponse writes signed auth cookie with Secure for SameSite=None', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedSessionCodec,
      { userId: 'alice' },
      domainJwtConfig,
      { hostname: 'app.example.com' },
    );

    const response = responseContext.toResponse(null);
    const setCookie = response.headers.get('set-cookie');

    expect(response.headers.get('authorization')).toBeTruthy();
    expect(response.headers.get('x-use-authorization')).toBe(
      response.headers.get('authorization'),
    );
    expect(setCookie).toContain('Authorization=');
    expect(setCookie).toContain('SameSite=None');
    expect(setCookie).not.toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('Domain=.example.com');
  });
  test('writeContextToResponse writes local signed auth cookies without Secure and with SameSite=Lax', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedSessionCodec,
      { userId: 'local-alice' },
      localDomainJwtConfig,
      { hostname: 'app.example.com' },
    );

    const setCookies = responseContext.toResponse(null).headers.getSetCookie();
    const authorizationCookie = findIssuedAuthorizationCookie(setCookies);

    expect(authorizationCookie).toContain('Domain=.example.com');
    expect(authorizationCookie).toContain('HttpOnly');
    expect(authorizationCookie).toContain('SameSite=Lax');
    expect(authorizationCookie).not.toContain('Secure');
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie ===
        'Authorization=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; HttpOnly; SameSite=Lax',
      'Expected local Domain write to expire the host-only Authorization cookie without Secure',
    );
  });

  test('writeContextToResponse scopes signed Authorization cookie domain by hostname', async () => {
    const cases = [
      {
        name: 'configured hostname writes Domain attribute',
        jwtConfig: domainJwtConfig,
        hostname: 'app.example.com',
        expectedDomain: '.example.com',
      },
      {
        name: 'unconfigured hostname writes host-only cookie',
        jwtConfig: domainJwtConfig,
        hostname: 'other.example.com',
        expectedDomain: undefined,
      },
    ];

    for (const testCase of cases) {
      const responseContext = createResponseContext();
      await writeContextToResponse(
        responseContext,
        signedSessionCodec,
        { userId: testCase.name },
        testCase.jwtConfig,
        { hostname: testCase.hostname },
      );

      const authorizationCookie = findIssuedAuthorizationCookie(
        responseContext.toResponse(null).headers.getSetCookie(),
      );
      if (testCase.expectedDomain) {
        expect(authorizationCookie).toContain(
          `Domain=${testCase.expectedDomain}`,
        );
      } else {
        expect(authorizationCookie).not.toContain('Domain=');
      }
    }
  });

  test('writeContextToResponse heals host-only Authorization cookie when writing a Domain cookie', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedSessionCodec,
      { userId: 'domain-user' },
      domainJwtConfig,
      { hostname: 'app.example.com' },
    );

    const setCookies = responseContext.toResponse(null).headers.getSetCookie();
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie ===
        'Authorization=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure; HttpOnly; SameSite=None',
      'Expected Domain write to expire the host-only Authorization cookie',
    );
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie.startsWith('Authorization=') &&
        !cookie.startsWith('Authorization=;') &&
        cookie.includes('Domain=.example.com'),
      'Expected Domain write to include a Domain-scoped Authorization cookie',
    );
  });

  test('writeContextsToResponse preserves mixed private write contract in one response', async () => {
    const responseContext = createResponseContext();
    await writeContextsToResponse(
      responseContext,
      {
        session: sessionCodec,
        prefs: deviceCodec,
        auth: signedSessionCodec,
      },
      {
        session: { userId: 'plain-session' },
        prefs: { userId: 'plain-device' },
        auth: { userId: 'signed-auth' },
      },
      domainDistinctExpiryJwtConfig,
      { hostname: 'app.example.com' },
    );

    const response = responseContext.toResponse(null);
    const setCookies = response.headers.getSetCookie();

    expect(setCookies).toHaveLength(4);
    expect(response.headers.get('x-session-session')).toBe(
      JSON.stringify({ userId: 'plain-session' }),
    );
    expect(response.headers.get('x-device-prefs')).toBe(
      JSON.stringify({ userId: 'plain-device' }),
    );
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie.startsWith(
          `ctx-session-session=${encodeURIComponent(JSON.stringify({ userId: 'plain-session' }))}`,
        ) &&
        cookie.includes('Path=/') &&
        cookie.includes('HttpOnly') &&
        cookie.includes('SameSite=Lax') &&
        !cookie.includes('Max-Age=31536000'),
      'Expected session context cookie to stay session-scoped and HttpOnly',
    );
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie.startsWith(
          `ctx-device-prefs=${encodeURIComponent(JSON.stringify({ userId: 'plain-device' }))}`,
        ) &&
        cookie.includes('Path=/') &&
        cookie.includes('Max-Age=31536000') &&
        cookie.includes('SameSite=Lax') &&
        !cookie.includes('HttpOnly'),
      'Expected device context cookie to stay persistent and script-readable',
    );
    expectSetCookie(
      setCookies,
      (cookie) =>
        cookie ===
        'Authorization=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure; HttpOnly; SameSite=None',
      'Expected signed Domain write to expire the host-only Authorization cookie',
    );

    const token = response.headers.get('authorization');
    if (!token) throw new Error('Expected signed Authorization header');
    expect(response.headers.get('x-use-authorization')).toBe(token);
    const authorizationCookie = findIssuedAuthorizationCookie(setCookies);
    expect(authorizationCookie).toContain('Path=/');
    expect(authorizationCookie).toContain('Domain=.example.com');
    expect(authorizationCookie).toContain('Max-Age=120');
    expect(authorizationCookie).toContain('Secure');
    expect(authorizationCookie).toContain('HttpOnly');
    expect(authorizationCookie).toContain('SameSite=None');
    expect(
      decodeURIComponent(
        authorizationCookie.slice('Authorization='.length).split(';')[0] ?? '',
      ),
    ).toBe(token);

    const parsed = await validateJWT<Record<string, unknown>>(
      domainDistinctExpiryJwtConfig.secret,
      domainDistinctExpiryJwtConfig.issuer,
      token,
    );
    expect(parsed.payload.contextType).toBe('AUTHENTICATED');
    expect(parsed.payload.session).toBe('AUTHENTICATED');
    expect(parsed.payload.data).toBe(JSON.stringify({ userId: 'signed-auth' }));
  });

  test('writeContextToResponse treats populated signed values as authenticated by default', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedSessionCodec,
      { userId: 'alice' },
      distinctExpiryJwtConfig,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toContain('Max-Age=120');
    const token = response.headers.get('authorization');
    if (!token) throw new Error('Expected signed context Authorization header');
    const parsed = await validateJWT<Record<string, unknown>>(
      distinctExpiryJwtConfig.secret,
      distinctExpiryJwtConfig.issuer,
      token,
    );
    expect(parsed.payload.contextType).toBe('AUTHENTICATED');
    expect(parsed.payload.session).toBe('AUTHENTICATED');
  });

  test('deleteContext clears signed domain and plain host-only cookies', () => {
    const signedResponseContext = createResponseContext();
    deleteContext(signedResponseContext, signedSessionCodec, domainJwtConfig, {
      hostname: 'app.example.com',
    });
    const signedSetCookie = signedResponseContext
      .toResponse(null)
      .headers.get('set-cookie');
    expect(signedSetCookie).toContain('Authorization=');
    expect(signedSetCookie).toContain('Max-Age=0');
    expect(signedSetCookie).toContain('Domain=.example.com');

    const plainResponseContext = createResponseContext();
    deleteContext(plainResponseContext, sessionCodec, undefined, {
      hostname: 'localhost',
    });
    const plainSetCookie = plainResponseContext
      .toResponse(null)
      .headers.get('set-cookie');
    expect(plainSetCookie).toContain('ctx-session-session=');
    expect(plainSetCookie).toContain('Max-Age=0');
    expect(plainSetCookie).not.toContain('Domain=');
  });

  test('readContextFromRequest treats signed visitor payload data as context', async () => {
    const visitorPayload: SignedAccessContextData = {
      contextType: 'VISITOR',
      session: 'VISITOR',
      id: 'visitor-session-id',
      sessionId: 'visitor-session-id',
      roles: [],
      elevations: [],
      email: 'visitor@example.com',
      fullName: 'Visitor User',
    };
    const { tokenString } = await issueJWT(
      jwtConfig.secret,
      jwtConfig.issuer,
      visitorPayload.sessionId,
      {
        contextType: 'VISITOR',
        data: JSON.stringify(visitorPayload),
        session: 'VISITOR',
      },
      1,
    );
    const request = new Request('http://localhost/profile', {
      headers: { [signedAccessContextKeys.header]: tokenString },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      signedAccessContextCodec,
      jwtConfig,
    );

    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.value).toEqual(visitorPayload);
      expect(read.source).toBe('header');
    }
  });

  test('returns parse_error for present empty signed access values', async () => {
    const request = new Request('http://localhost/profile', {
      headers: { [signedAccessContextKeys.header]: '' },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      signedAccessContextCodec,
      jwtConfig,
    );

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('parse_error');
    }
  });

  test('readContextFromRequest prefers authenticated context across duplicate signed-access cookies', async () => {
    const visitorPayload = createSignedAccessContext(
      'VISITOR',
      'visitor-cookie',
    );
    const authenticatedPayload = createSignedAccessContext(
      'AUTHENTICATED',
      'authenticated-cookie',
    );
    const visitorToken = await issueSignedAccessContextToken(visitorPayload);
    const authenticatedToken =
      await issueSignedAccessContextToken(authenticatedPayload);
    const cases = [
      {
        name: 'visitor before authenticated',
        cookieHeader: `${signedAccessContextKeys.cookie}=${visitorToken}; ${signedAccessContextKeys.cookie}=${authenticatedToken}`,
      },
      {
        name: 'authenticated before visitor',
        cookieHeader: `${signedAccessContextKeys.cookie}=${authenticatedToken}; ${signedAccessContextKeys.cookie}=${visitorToken}`,
      },
    ];

    for (const testCase of cases) {
      const read = await readSignedAccessFromHeaders({
        Cookie: testCase.cookieHeader,
      });

      expect(read.success).toBe(true);
      if (read.success) {
        expect(read.source).toBe('cookie');
        expect(read.value).toEqual(authenticatedPayload);
      } else {
        throw new Error(
          `${testCase.name}: expected authenticated duplicate cookie to win, got ${read.error}`,
        );
      }
    }
  });

  test('readContextFromRequest picks the most recently issued of duplicate authenticated cookies', async () => {
    // A stale host-only cookie and the current parent-domain cookie: browsers
    // send the older one first, so header order cannot name the current session.
    const stalePayload = createSignedAccessContext(
      'AUTHENTICATED',
      'stale-session',
    );
    const currentPayload = createSignedAccessContext(
      'AUTHENTICATED',
      'current-session',
    );
    setSystemTime(new Date('2026-10-30T10:00:00.000Z'));
    const staleToken = await issueSignedAccessContextToken(stalePayload);
    setSystemTime(new Date('2026-10-30T10:00:05.000Z'));
    const currentToken = await issueSignedAccessContextToken(currentPayload);
    try {
      for (const cookieHeader of [
        `${signedAccessContextKeys.cookie}=${staleToken}; ${signedAccessContextKeys.cookie}=${currentToken}`,
        `${signedAccessContextKeys.cookie}=${currentToken}; ${signedAccessContextKeys.cookie}=${staleToken}`,
      ]) {
        const read = await readSignedAccessFromHeaders({
          Cookie: cookieHeader,
        });
        expect(read.success).toBe(true);
        if (read.success) expect(read.value).toEqual(currentPayload);
      }
    } finally {
      setSystemTime();
    }
  });

  test('readContextFromRequest accepts valid visitor duplicate cookie after invalid cookie', async () => {
    const visitorPayload = createSignedAccessContext(
      'VISITOR',
      'visitor-after-garbage',
    );
    const visitorToken = await issueSignedAccessContextToken(visitorPayload);

    const read = await readSignedAccessFromHeaders({
      Cookie: `${signedAccessContextKeys.cookie}=not-a-jwt; ${signedAccessContextKeys.cookie}=${visitorToken}`,
    });
    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.source).toBe('cookie');
      expect(read.value).toEqual(visitorPayload);
    }
  });

  test('readContextFromRequest falls through invalid signed-access header to authenticated cookie', async () => {
    const authenticatedPayload = createSignedAccessContext(
      'AUTHENTICATED',
      'authenticated-after-invalid-header',
    );
    const authenticatedToken =
      await issueSignedAccessContextToken(authenticatedPayload);

    const read = await readSignedAccessFromHeaders({
      [signedAccessContextKeys.header]: 'not-a-jwt',
      Cookie: `${signedAccessContextKeys.cookie}=${authenticatedToken}`,
    });

    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.source).toBe('cookie');
      expect(read.value).toEqual(authenticatedPayload);
    }
  });

  test('readContextFromRequest prefers authenticated cookie over provisional signed-access header', async () => {
    const visitorPayload = createSignedAccessContext(
      'VISITOR',
      'explicit-visitor-header',
    );
    const authenticatedPayload = createSignedAccessContext(
      'AUTHENTICATED',
      'authenticated-cookie-behind-header',
    );
    const visitorToken = await issueSignedAccessContextToken(visitorPayload);
    const authenticatedToken =
      await issueSignedAccessContextToken(authenticatedPayload);

    const read = await readSignedAccessFromHeaders({
      [signedAccessContextKeys.header]: visitorToken,
      Cookie: `${signedAccessContextKeys.cookie}=${authenticatedToken}`,
    });

    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.source).toBe('cookie');
      expect(read.value).toEqual(authenticatedPayload);
    }
  });

  test('readContextFromRequest treats signed authenticated payload data as context', async () => {
    const authenticatedPayload: SignedAccessContextData = {
      contextType: 'AUTHENTICATED',
      session: 'AUTHENTICATED',
      id: 'authenticated-session-id',
      sessionId: 'authenticated-session-id',
      roles: ['SESSION_ADMIN'],
      elevations: ['SESSION_ADMIN'],
      email: 'user@example.com',
      fullName: 'Authenticated User',
    };
    const { tokenString } = await issueJWT(
      jwtConfig.secret,
      jwtConfig.issuer,
      authenticatedPayload.sessionId,
      {
        contextType: 'AUTHENTICATED',
        data: JSON.stringify(authenticatedPayload),
        session: 'AUTHENTICATED',
      },
      1,
    );
    const request = new Request('http://localhost/profile', {
      headers: { [signedAccessContextKeys.header]: tokenString },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      signedAccessContextCodec,
      jwtConfig,
    );

    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.value).toEqual(authenticatedPayload);
    }
  });

  test('readContextFromRequest rejects legacy signed tokens without payload data', async () => {
    const { tokenString } = await issueJWT(
      jwtConfig.secret,
      jwtConfig.issuer,
      'legacy-session-id',
      {
        contextType: 'AUTHENTICATED',
        session: 'AUTHENTICATED',
        sessionFullName: 'Legacy User',
        sessionId: 'legacy-session-id',
        sessionRoles: ['SESSION_ADMIN'],
      },
      1,
    );
    const request = new Request('http://localhost/profile', {
      headers: { [signedAccessContextKeys.header]: tokenString },
    });

    const read = await readContextFromRequest(
      buildRequestContext(request),
      signedAccessContextCodec,
      jwtConfig,
    );

    expect(read.success).toBe(false);
    if (!read.success) {
      expect(read.error).toBe('parse_error');
    }
  });

  test('writeContextToResponse writes signed visitor context token with validated payload data', async () => {
    const visitorPayload: SignedAccessContextData = {
      contextType: 'VISITOR',
      session: 'VISITOR',
      id: 'visitor-write-id',
      sessionId: 'visitor-write-id',
      roles: [],
      elevations: [],
      fullName: 'Visitor Writer',
    };
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedAccessContextCodec,
      visitorPayload,
      distinctExpiryJwtConfig,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const setCookie = response.headers.get('set-cookie');
    expect(setCookie).toContain('Max-Age=30');
    const token = response.headers.get(signedAccessContextKeys.header);
    if (!token) throw new Error('Expected signed context header');
    const parsed = await validateJWT<Record<string, unknown>>(
      distinctExpiryJwtConfig.secret,
      distinctExpiryJwtConfig.issuer,
      token,
    );

    expect(parsed.payload.contextType).toBe('VISITOR');
    expect(parsed.payload.session).toBe('VISITOR');
    const encodedData = parsed.payload.data;
    expect(typeof encodedData).toBe('string');
    if (typeof encodedData !== 'string') {
      throw new Error('Expected signed context payload data');
    }
    const decodedPayload = JSON.parse(encodedData) as unknown;
    const validation =
      signedAccessContextCodec.schema.dataValidator(decodedPayload);
    expect(validation.success).toBe(true);
    if (validation.success) {
      expect(validation.data).toEqual(visitorPayload);
    }
  });

  test('writeContextToResponse writes signed null context with payload data', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedSessionCodec,
      null,
      jwtConfig,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const token = response.headers.get('authorization');
    if (!token) throw new Error('Expected signed context Authorization header');
    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      token,
    );
    expect(parsed.payload.data).toBe('null');

    const read = await readContextFromRequest(
      buildRequestContext(
        new Request('http://localhost/profile', {
          headers: { Authorization: token },
        }),
      ),
      signedSessionCodec,
      jwtConfig,
    );
    expect(read.success).toBe(true);
    if (read.success) {
      expect(read.value).toBeNull();
    }
  });

  test('writeContextsToResponse writes signed undefined as visitor context', async () => {
    const responseContext = createResponseContext();
    await writeContextsToResponse(
      responseContext,
      { auth: signedSessionCodec },
      { auth: undefined },
      jwtConfig,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const token = response.headers.get('authorization');
    if (!token) throw new Error('Expected signed context Authorization header');
    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      token,
    );
    expect(parsed.payload.data).toBe('null');
  });

  test('createContextStorageSnapshots writes signed undefined as visitor context', async () => {
    const snapshots = await createContextStorageSnapshots({
      appName: 'example-app',
      codecs: {
        auth: signedSessionCodec,
      },
      session: {
        auth: undefined,
      },
      device: {},
      jwtConfig,
    });

    const authToken =
      snapshots.session[
        createContextStorageKey('example-app', 'session', 'auth')
      ];
    expect(authToken).toBeTruthy();
    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      authToken ?? '',
    );
    expect(parsed.payload.data).toBe('null');
  });

  test('createContextStorageSnapshots emits app-scoped storage-form values', async () => {
    const snapshots = await createContextStorageSnapshots({
      appName: 'example-app',
      codecs: {
        auth: signedSessionCodec,
        session: sessionCodec,
        prefs: deviceCodec,
      },
      session: {
        auth: { userId: 'alice' },
        session: { userId: 'plain-session' },
      },
      device: {
        prefs: { userId: 'plain-device' },
      },
      jwtConfig,
    });

    expect(
      snapshots.session[
        createContextStorageKey('example-app', 'session', 'session')
      ],
    ).toBe(JSON.stringify({ userId: 'plain-session' }));
    expect(
      snapshots.device[
        createContextStorageKey('example-app', 'device', 'prefs')
      ],
    ).toBe(JSON.stringify({ userId: 'plain-device' }));
    const authToken =
      snapshots.session[
        createContextStorageKey('example-app', 'session', 'auth')
      ];
    expect(authToken).toBeTruthy();
    expect(authToken?.startsWith('{')).toBe(false);

    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      authToken ?? '',
    );
    expect(parsed.payload.data).toBe(JSON.stringify({ userId: 'alice' }));
  });

  test('writeContextToResponse writes signed authenticated context token with validated payload data', async () => {
    const authenticatedPayload: SignedAccessContextData = {
      contextType: 'AUTHENTICATED',
      session: 'AUTHENTICATED',
      id: 'authenticated-write-id',
      sessionId: 'authenticated-write-id',
      roles: ['SESSION_ADMIN'],
      elevations: ['SESSION_ADMIN'],
      email: 'writer@example.com',
      fullName: 'Authenticated Writer',
    };
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedAccessContextCodec,
      authenticatedPayload,
      jwtConfig,
      { hostname: 'localhost' },
    );

    const response = responseContext.toResponse(null);
    const token = response.headers.get(signedAccessContextKeys.header);
    if (!token) throw new Error('Expected signed context header');
    const parsed = await validateJWT<Record<string, unknown>>(
      jwtConfig.secret,
      jwtConfig.issuer,
      token,
    );

    expect(parsed.payload.contextType).toBe('AUTHENTICATED');
    expect(parsed.payload.session).toBe('AUTHENTICATED');
    const encodedData = parsed.payload.data;
    expect(typeof encodedData).toBe('string');
    if (typeof encodedData !== 'string') {
      throw new Error('Expected signed context payload data');
    }
    const decodedPayload = JSON.parse(encodedData) as unknown;
    const validation =
      signedAccessContextCodec.schema.dataValidator(decodedPayload);
    expect(validation.success).toBe(true);
    if (validation.success) {
      expect(validation.data).toEqual(authenticatedPayload);
    }
  });
  test('signed access issuance uses runtime lifetimes and exact envelopes', async () => {
    const cases = [
      {
        name: 'null provisional visitor envelope',
        value: null,
        contextType: 'VISITOR',
        session: 'VISITOR',
        lifetime: 30,
      },
      {
        name: 'visitor provisional envelope',
        value: createSignedAccessContext('VISITOR', 'visitor-issuance'),
        contextType: 'VISITOR',
        session: 'VISITOR',
        lifetime: 30,
      },
      {
        name: 'authenticated principal envelope',
        value: createSignedAccessContext(
          'AUTHENTICATED',
          'authenticated-issuance',
        ),
        contextType: 'AUTHENTICATED',
        session: 'AUTHENTICATED',
        lifetime: 120,
      },
      {
        name: 'suspended principal envelope',
        value: createSignedAccessContext('SUSPENDED', 'suspended-issuance'),
        contextType: 'SUSPENDED',
        session: 'SUSPENDED',
        lifetime: 120,
      },
    ] as const;

    for (const scenario of cases) {
      const responseContext = createResponseContext();
      await writeContextToResponse(
        responseContext,
        signedAccessContextCodec,
        scenario.value,
        distinctExpiryJwtConfig,
        { hostname: 'localhost' },
      );
      const response = responseContext.toResponse(null);
      const token = response.headers.get(signedAccessContextKeys.header);
      if (!token)
        throw new Error(`Missing signed-access token for ${scenario.name}`);
      const parsed = await validateJWT<Record<string, unknown>>(
        distinctExpiryJwtConfig.secret,
        distinctExpiryJwtConfig.issuer,
        token,
      );
      expect(parsed.payload).toMatchObject({
        contextType: scenario.contextType,
        session: scenario.session,
        data: JSON.stringify(scenario.value),
      });
      expect(parsed.exp.getTime() - parsed.iat.getTime()).toBe(
        scenario.lifetime * 1000,
      );
      expect(response.headers.get('set-cookie')).toContain(
        `Max-Age=${scenario.lifetime}`,
      );
      if (scenario.value !== null) {
        expect(parsed.sub).toBe(scenario.value.id);
      }
    }
  });

  test('codec and value types remain correlated at the transport boundary', async () => {
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      sessionCodec,
      // @ts-expect-error codec and value data must remain mechanically correlated
      { count: 42 },
      jwtConfig,
      { hostname: 'localhost' },
    );
  });

  test('named signed codecs use isolated channel names end to end', async () => {
    const keys = contextTransportKeys(signedAccessContextCodec);
    expect(keys).toEqual({
      query: 'ctx-session-signed-access',
      header: 'X-Session-signed-access',
      mirrorHeader: 'X-Use-Session-signed-access',
      cookie: 'ctx-session-signed-access',
    });

    const payload = createSignedAccessContext('AUTHENTICATED', 'channel-user');
    const responseContext = createResponseContext();
    await writeContextToResponse(
      responseContext,
      signedAccessContextCodec,
      payload,
      jwtConfig,
      { hostname: 'localhost' },
    );
    const response = responseContext.toResponse(null);
    const token = response.headers.get(keys.header);
    expect(token).not.toBeNull();
    expect(response.headers.get(keys.mirrorHeader)).toBe(token);
    expect(response.headers.get('set-cookie')).toContain(`${keys.cookie}=`);

    const query = new URL('http://localhost/profile');
    query.searchParams.set(keys.query, token ?? '');
    const read = await readContextFromRequest(
      buildRequestContext(new Request(query)),
      signedAccessContextCodec,
      jwtConfig,
    );
    expect(read.success).toBe(true);
    if (read.success) expect(read.value).toEqual(payload);
  });
});

describe('context-transport principal trust window', () => {
  const trustedForTenSeconds = createContextCodec({
    ...signedAccessContextCodec,
    signing: {
      ...signedAccessContextCodec.signing,
      principalTrustSeconds: (_credential, runtime) =>
        runtime.principalTrustSeconds,
    },
  });
  const trustJwtConfig: JwtConfig = {
    ...jwtConfig,
    authenticatedTrustSeconds: 10,
  };
  const read = (codec: typeof signedAccessContextCodec, headers: HeadersInit) =>
    readContextFromRequest(
      buildRequestContext(new Request('http://localhost/profile', { headers })),
      codec,
      trustJwtConfig,
    );
  const issuedAt = new Date('2026-10-30T10:00:00.000Z');
  const at = (seconds: number) =>
    setSystemTime(new Date(issuedAt.getTime() + seconds * 1000));

  test('trusts a principal inside the window and reports it stale after', async () => {
    const payload = createSignedAccessContext('AUTHENTICATED', 'member');
    at(0);
    const token = await issueSignedAccessContextToken(payload);
    try {
      at(5);
      const fresh = await read(trustedForTenSeconds, {
        [signedAccessContextKeys.header]: token,
      });
      expect(fresh).toEqual({
        success: true,
        value: payload,
        source: 'header',
      });

      at(20);
      expect(
        await read(trustedForTenSeconds, {
          [signedAccessContextKeys.header]: token,
        }),
      ).toEqual({ success: false, error: 'stale' });
    } finally {
      setSystemTime();
    }
  });

  test('a codec without a trust window accepts the same token for its lifetime', async () => {
    const payload = createSignedAccessContext('AUTHENTICATED', 'member');
    at(0);
    const token = await issueSignedAccessContextToken(payload);
    try {
      at(50);
      const exchanged = await read(signedAccessContextCodec, {
        [signedAccessContextKeys.header]: token,
      });
      expect(exchanged.success).toBe(true);
    } finally {
      setSystemTime();
    }
  });

  test('a fresh cookie outranks a stale header, and a stale principal outranks a visitor', async () => {
    const stalePayload = createSignedAccessContext('AUTHENTICATED', 'old');
    const freshPayload = createSignedAccessContext('AUTHENTICATED', 'new');
    const visitorPayload = createSignedAccessContext('VISITOR', 'visitor');
    at(0);
    const staleToken = await issueSignedAccessContextToken(stalePayload);
    at(15);
    const freshToken = await issueSignedAccessContextToken(freshPayload);
    const visitorToken = await issueSignedAccessContextToken(visitorPayload);
    try {
      at(20);
      const withFresh = await read(trustedForTenSeconds, {
        [signedAccessContextKeys.header]: staleToken,
        Cookie: `${signedAccessContextKeys.cookie}=${freshToken}`,
      });
      expect(withFresh).toEqual({
        success: true,
        value: freshPayload,
        source: 'cookie',
      });

      const withVisitor = await read(trustedForTenSeconds, {
        [signedAccessContextKeys.header]: staleToken,
        Cookie: `${signedAccessContextKeys.cookie}=${visitorToken}`,
      });
      expect(withVisitor).toEqual({ success: false, error: 'stale' });
    } finally {
      setSystemTime();
    }
  });
});
