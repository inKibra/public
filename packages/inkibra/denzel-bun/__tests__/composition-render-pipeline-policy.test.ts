/**
 * Route-policy and context-transport invariants of the decl-side render
 * pipeline finalize step. Ported verbatim from the deleted
 * `create-frontend.test.ts` (`wrapFrontendRender` suite): the fixtures now
 * compose through `defineFrontend(...).renderErased({})` — the only render
 * entry — so these pins guard the SAME behavior on the surviving code path.
 */
import { describe, expect, test } from 'bun:test';
import { validateJWT } from '@inkibra/crypto-jwt-claim';
import { createContextCodec, defineContextSchema } from '@inkibra/router';
import {
  EDGE_POLICY_HEADER,
  PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  PAGE_PRESENTATION_HEADER,
  parseEdgePolicyHeader,
  parsePagePresentationHeader,
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from '@inkibra/site-driver-core';
import type { OriginRoutePolicy } from '@inkibra/site-driver-core/route-policy';
import type { JwtConfig } from '@inkibra/router-runtime';
import { defineFrontend } from '@inkibra/router-runtime';

type ContextValue = { userId: string };
type ContextError = { type: 'InvalidContext' };

function validationSuccess<T>(data: T) {
  return { success: true, data, errors: [] };
}

function validationFailure<T>(input: unknown) {
  return {
    success: false,
    errors: [{ path: '$input', expected: 'ContextValue', value: input }],
    data: input as T,
  };
}

function isContextValue(input: unknown): input is ContextValue {
  return (
    typeof input === 'object' &&
    input !== null &&
    'userId' in input &&
    typeof input.userId === 'string'
  );
}

const sessionCodec = createContextCodec({
  name: 'session',
  scope: 'session',
  schema: defineContextSchema<ContextValue, never, ContextError>({
    dataValidator: (input: unknown) =>
      isContextValue(input)
        ? validationSuccess(input)
        : validationFailure<ContextValue>(input),
  }),
  defaultValue: { userId: 'guest-session' },
});

const deviceCodec = createContextCodec({
  name: 'prefs',
  scope: 'device',
  schema: defineContextSchema<ContextValue, never, ContextError>({
    dataValidator: (input: unknown) =>
      isContextValue(input)
        ? validationSuccess(input)
        : validationFailure<ContextValue>(input),
  }),
  defaultValue: { userId: 'guest-device' },
});

const signedAuthCodec = createContextCodec({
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
  schema: defineContextSchema<ContextValue | null, never, ContextError>({
    dataValidator: (input: unknown) => {
      if (input === null) return validationSuccess<ContextValue | null>(null);
      return isContextValue(input)
        ? validationSuccess(input)
        : validationFailure<ContextValue | null>(input);
    },
  }),
  defaultValue: null as ContextValue | null,
});

const contextCodecs = {
  session: sessionCodec,
  prefs: deviceCodec,
  auth: signedAuthCodec,
};

const jwtConfig: JwtConfig = {
  secret: 'frontend-policy-secret',
  issuer: 'frontend-policy-issuer',
  authenticatedValiditySeconds: 120,
  visitorValiditySeconds: 30,
  cookieDomains: {
    'app.example.com': '.example.com',
  },
};

const privateSsrPolicy = privateOriginRoutePolicy({
  kind: 'ssr',
  routeClass: 'private',
  taints: [
    {
      code: 'context-codec-read',
      message: 'Private SSR reads session context.',
      path: '/app/private',
      codecKeys: ['auth', 'session'],
    },
  ],
});

const publicSsrPolicy = publicOriginRoutePolicy({
  kind: 'ssr',
  routeClass: 'public-ssr',
});

const publicStaticPolicy = publicOriginRoutePolicy({
  kind: 'ssr',
  routeClass: 'public-static',
});

const privateFinalContext = {
  session: {
    session: { userId: 'plain-session' },
    auth: { userId: 'signed-auth' },
  },
  device: {
    prefs: { userId: 'plain-device' },
  },
  response: {},
};

const visitorFinalContext = {
  session: {
    session: { userId: 'plain-session' },
    auth: null,
  },
  device: {
    prefs: { userId: 'plain-device' },
  },
  response: {},
};

function findSetCookie(response: Response, name: string): string {
  const cookie = response.headers
    .getSetCookie()
    .find((candidate) => candidate.startsWith(`${name}=`));
  if (!cookie) {
    throw new Error(
      `Expected ${name} Set-Cookie header.\nSet-Cookie headers:\n${response.headers.getSetCookie().join('\n')}`,
    );
  }
  return cookie;
}

function findIssuedAuthorizationCookie(response: Response): string {
  const cookie = response.headers
    .getSetCookie()
    .find(
      (candidate) =>
        candidate.startsWith('Authorization=') &&
        !candidate.startsWith('Authorization=;'),
    );
  if (!cookie) {
    throw new Error(
      `Expected issued Authorization Set-Cookie header.\nSet-Cookie headers:\n${response.headers.getSetCookie().join('\n')}`,
    );
  }
  return cookie;
}

function expectRoutePolicyHeaders(
  response: Response,
  expectedPolicy: OriginRoutePolicy,
): void {
  expect(response.headers.get('Cache-Control')).toBe(
    expectedPolicy.cacheControl,
  );
  expect(
    parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER)),
  ).toEqual(expect.objectContaining({ routeClass: expectedPolicy.routeClass }));
}

function expectNoDenzelManagedContext(response: Response): void {
  expect(response.headers.get('authorization')).toBeNull();
  expect(response.headers.get('x-use-authorization')).toBeNull();
  expect(response.headers.get('x-session-session')).toBeNull();
  expect(response.headers.get('x-device-prefs')).toBeNull();
  expect(
    response.headers.getSetCookie().filter((cookie) => {
      return (
        cookie.startsWith('Authorization=') ||
        cookie.startsWith('ctx-session-') ||
        cookie.startsWith('ctx-device-')
      );
    }),
  ).toEqual([]);
}

async function expectSignedAuthorization(
  response: Response,
  expectedData: ContextValue | null,
  expectedMaxAge: number,
): Promise<void> {
  const token = response.headers.get('authorization');
  if (!token) throw new Error('Expected Authorization header');
  expect(response.headers.get('x-use-authorization')).toBe(token);

  const authorizationCookie = findIssuedAuthorizationCookie(response);
  const cookieToken = decodeURIComponent(
    authorizationCookie.slice('Authorization='.length).split(';')[0] ?? '',
  );
  expect(cookieToken).toBe(token);
  expect(authorizationCookie).toContain(`Max-Age=${expectedMaxAge}`);
  expect(authorizationCookie).toContain('Path=/');
  expect(authorizationCookie).toContain('Domain=.example.com');
  expect(authorizationCookie).toContain('Secure');
  expect(authorizationCookie).toContain('HttpOnly');
  expect(authorizationCookie).toContain('SameSite=None');
  expect(response.headers.getSetCookie()).toContain(
    'Authorization=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Max-Age=0; Secure; HttpOnly; SameSite=None',
  );

  const parsed = await validateJWT<Record<string, unknown>>(
    jwtConfig.secret,
    jwtConfig.issuer,
    token,
  );
  expect(parsed.payload.contextType).toBe(
    expectedData === null ? 'VISITOR' : 'AUTHENTICATED',
  );
  expect(parsed.payload.session).toBe(
    expectedData === null ? 'VISITOR' : 'AUTHENTICATED',
  );
  expect(parsed.payload.data).toBe(JSON.stringify(expectedData));
}

function expectPlainContextWrites(response: Response): void {
  expect(response.headers.get('x-session-session')).toBe(
    JSON.stringify({ userId: 'plain-session' }),
  );
  expect(response.headers.get('x-device-prefs')).toBe(
    JSON.stringify({ userId: 'plain-device' }),
  );

  const sessionCookie = findSetCookie(response, 'ctx-session-session');
  expect(sessionCookie).toContain(
    encodeURIComponent(JSON.stringify({ userId: 'plain-session' })),
  );
  expect(sessionCookie).toContain('Path=/');
  expect(sessionCookie).toContain('HttpOnly');
  expect(sessionCookie).toContain('SameSite=Lax');
  expect(sessionCookie).not.toContain('Max-Age=31536000');

  const deviceCookie = findSetCookie(response, 'ctx-device-prefs');
  expect(deviceCookie).toContain(
    encodeURIComponent(JSON.stringify({ userId: 'plain-device' })),
  );
  expect(deviceCookie).toContain('Path=/');
  expect(deviceCookie).toContain('Max-Age=31536000');
  expect(deviceCookie).toContain('SameSite=Lax');
  expect(deviceCookie).not.toContain('HttpOnly');
}

async function renderFrontend(args: {
  routePolicy?: OriginRoutePolicy;
  finalCodecContext?: typeof privateFinalContext | typeof visitorFinalContext;
  responseContext?: Record<string, unknown>;
  url?: string;
  html?: string;
  status?: number;
  statusText?: string;
}): Promise<Response> {
  const render = defineFrontend({
    name: 'PolicyFrontend',
    surface: { routeClass: 'private' },
    contextCodecs,
    jwtConfig,
    render: () => async () => ({
      html: args.html ?? '<main>policy</main>',
      finalCodecContext: {
        ...(args.finalCodecContext ?? privateFinalContext),
        response: args.responseContext ?? {},
      },
      routePolicy: args.routePolicy,
      status: args.status,
      statusText: args.statusText,
    }),
  }).renderErased({});

  return render(
    new Request(args.url ?? 'https://app.example.com/app/private'),
    {
      hostname: 'app.example.com',
      mountPath: '/app',
    },
  );
}

describe('render pipeline policy finalize', () => {
  test('preserves explicit render status on the final response', async () => {
    const render = defineFrontend({
      name: 'StatusFrontend',
      surface: { routeClass: 'private' },
      contextCodecs: {},
      render: () => async () => ({
        html: 'Account suspended',
        finalCodecContext: { session: {}, device: {}, response: {} },
        status: 403,
      }),
    }).renderErased({});

    const response = await render(new Request('https://example.com/app'), {
      hostname: 'example.com',
      mountPath: '/app',
    });

    expect(response.status).toBe(403);
    expect(await response.text()).toBe('Account suspended');
  });

  test('keeps clean public SSR cacheable only for successful render statuses', async () => {
    const cases = [
      {
        name: 'successful public response',
        path: '/app/public-success',
        status: 202,
        body: 'Public marketing shell',
        expectedCacheControl: publicSsrPolicy.cacheControl,
        expectedRouteClass: 'public-ssr',
      },
      {
        name: 'public not-found response',
        path: '/app/public-missing',
        status: 404,
        body: 'Public page missing',
        expectedCacheControl: 'no-store',
        expectedRouteClass: 'private',
      },
      {
        name: 'public error response',
        path: '/app/public-error',
        status: 500,
        body: 'Public page failed',
        expectedCacheControl: 'no-store',
        expectedRouteClass: 'private',
      },
    ] as const;

    for (const testCase of cases) {
      const response = await renderFrontend({
        routePolicy: publicSsrPolicy,
        finalCodecContext: visitorFinalContext,
        url: `https://app.example.com${testCase.path}`,
        html: testCase.body,
        status: testCase.status,
      });

      expect(response.status, testCase.name).toBe(testCase.status);
      expect(await response.text(), testCase.name).toBe(testCase.body);
      expect(response.headers.get('Cache-Control'), testCase.name).toBe(
        testCase.expectedCacheControl,
      );
      expect(
        parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER)),
        testCase.name,
      ).toEqual(
        expect.objectContaining({
          routeClass: testCase.expectedRouteClass,
          canonicalKey: `page:${testCase.path}`,
        }),
      );
    }
  });

  test('keeps private SSR on the context-transport baseline for plain, device, and signed writes', async () => {
    const response = await renderFrontend({ routePolicy: privateSsrPolicy });

    expectRoutePolicyHeaders(response, privateSsrPolicy);
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      { userId: 'signed-auth' },
      jwtConfig.authenticatedValiditySeconds,
    );
  });

  test('keys signed cookie domains by the resolved hostname, not the origin URL', async () => {
    // Behind a trusted proxy the request URL names the origin; the host graph
    // passes the public hostname it resolved from X-Forwarded-Host.
    const response = await renderFrontend({
      routePolicy: privateSsrPolicy,
      url: 'https://origin.example.net/app/private',
    });
    const authorization = response.headers
      .getSetCookie()
      .find(
        (cookie) =>
          cookie.startsWith('Authorization=') &&
          !cookie.startsWith('Authorization=;'),
      );
    expect(authorization).toContain('Domain=.example.com');
  });

  test('suppresses Denzel-managed visitor minting for clean public client and static SSR', async () => {
    const cases = [
      { name: 'client public SSR', policy: publicSsrPolicy },
      { name: 'static public SSR', policy: publicStaticPolicy },
    ];

    for (const testCase of cases) {
      const response = await renderFrontend({
        routePolicy: testCase.policy,
        finalCodecContext: visitorFinalContext,
        url: `https://app.example.com/app/${testCase.name.replaceAll(' ', '-')}`,
      });

      expectRoutePolicyHeaders(response, testCase.policy);
      expectNoDenzelManagedContext(response);
    }
  });

  test('keeps contextual and public-looking paths private when the actual render policy is private', async () => {
    const response = await renderFrontend({
      routePolicy: privateSsrPolicy,
      finalCodecContext: visitorFinalContext,
      url: 'https://app.example.com/app/public-looking-marketing-page',
    });

    expectRoutePolicyHeaders(response, privateSsrPolicy);
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      null,
      jwtConfig.visitorValiditySeconds,
    );
  });

  test('does not let PagePresentation widen a private route or suppress private writes', async () => {
    const presentation = {
      data: {
        title: 'Private account',
        description: 'Authenticated dashboard',
        sitemap: { include: true },
        og: { hasTemplate: true },
      },
    };

    const response = await renderFrontend({
      routePolicy: privateSsrPolicy,
      responseContext: {
        [PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]: presentation,
      },
    });

    expectRoutePolicyHeaders(response, privateSsrPolicy);
    expect(
      parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER)),
    ).toEqual(
      expect.objectContaining({
        routeClass: 'private',
        canonicalKey: 'page:/app/private',
      }),
    );
    expect(
      parsePagePresentationHeader(
        response.headers.get(PAGE_PRESENTATION_HEADER),
      ),
    ).toEqual(presentation.data);
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      { userId: 'signed-auth' },
      jwtConfig.authenticatedValiditySeconds,
    );
  });

  test('defaults missing route policy to private instead of suppressing context on path shape', async () => {
    const response = await renderFrontend({
      finalCodecContext: visitorFinalContext,
      url: 'https://app.example.com/app/public/no-policy',
    });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(
      parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER)),
    ).toEqual(expect.objectContaining({ routeClass: 'private' }));
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      null,
      jwtConfig.visitorValiditySeconds,
    );
  });

  test('clamps public SSR with runtime authorization taint to private without suppressing context writes', async () => {
    const runtimeAuthorizationPolicy: OriginRoutePolicy = {
      ...publicSsrPolicy,
      taints: [
        {
          code: 'runtime-authorization-query',
          message: 'Runtime authorization query makes SSR private.',
          path: '/app/runtime-auth-taint',
        },
      ],
    };

    const response = await renderFrontend({
      routePolicy: runtimeAuthorizationPolicy,
      url: 'https://app.example.com/app/runtime-auth-taint?authorization=token',
    });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const edgePolicy = parseEdgePolicyHeader(
      response.headers.get(EDGE_POLICY_HEADER),
    );
    expect(edgePolicy?.routeClass).toBe('private');
    expect(edgePolicy?.canonicalKey).toBe('page:/app/runtime-auth-taint');
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      { userId: 'signed-auth' },
      jwtConfig.authenticatedValiditySeconds,
    );
  });

  test('clamps public SSR with no-store and no taints to private without suppressing context writes', async () => {
    const noStorePublicPolicy: OriginRoutePolicy = {
      ...publicSsrPolicy,
      cacheControl: 'no-store',
      taints: [],
    };

    const response = await renderFrontend({
      routePolicy: noStorePublicPolicy,
      url: 'https://app.example.com/app/public-no-store',
    });

    expect(response.headers.get('Cache-Control')).toBe('no-store');
    const edgePolicy = parseEdgePolicyHeader(
      response.headers.get(EDGE_POLICY_HEADER),
    );
    expect(edgePolicy?.routeClass).toBe('private');
    expect(edgePolicy?.canonicalKey).toBe('page:/app/public-no-store');
    expectPlainContextWrites(response);
    await expectSignedAuthorization(
      response,
      { userId: 'signed-auth' },
      jwtConfig.authenticatedValiditySeconds,
    );
  });
});
