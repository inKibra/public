import { describe, expect, setSystemTime, test } from 'bun:test';
import { createContextCodec, defineContextSchema } from '@inkibra/router';
import type { JwtConfig, RenderResult } from '@inkibra/router-runtime';
import { createRouter } from '../lib/create-router';
import {
  defineBackend,
  defineFrontend,
  defineHost,
  defineHosts,
  mount,
} from '../lib/host-graph';

type SessionData = { userId: string };
type SessionError = { type: 'InvalidSession' };

const authCodec = createContextCodec({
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
        return { success: true, data: null, errors: [] };
      }
      if (
        input &&
        typeof input === 'object' &&
        'userId' in input &&
        typeof input.userId === 'string'
      ) {
        return {
          success: true,
          data: { userId: input.userId },
          errors: [],
        };
      }
      return {
        success: false,
        errors: [{ path: '$input', expected: 'SessionData', value: input }],
        data: null,
      };
    },
  }),
  defaultValue: null as SessionData | null,
});

const jwtConfig: JwtConfig = {
  secret: 'test-secret',
  issuer: 'test-issuer',
  authenticatedValiditySeconds: 60,
  visitorValiditySeconds: 60,
};

function pageResult(
  html: string,
  auth: SessionData | null,
): RenderResult<{ auth: typeof authCodec }> {
  return {
    html,
    finalCodecContext: { session: { auth }, device: {}, response: {} },
  };
}

function graphWith(frontend: Parameters<typeof mount.app>[0]) {
  return defineHosts({
    hosts: {
      'example.com': defineHost({
        mounts: { '/app': mount.app(frontend) },
      }),
    },
    trustForwardedHost: { mode: 'never' },
    corsAdditions: [],
  });
}

describe('decl-side render pipeline', () => {
  test('decodes, exposes mount facts, and signs the render result end to end', async () => {
    const seen: Array<{
      mountPath: string;
      hostname: string;
      auth: SessionData | null;
    }> = [];
    const frontend = defineFrontend({
      name: 'codec-frontend',
      surface: { routeClass: 'private' },
      contextCodecs: { auth: authCodec },
      jwtConfig,
      render: () => async (_request, ctx) => {
        seen.push({
          mountPath: ctx.mountPath,
          hostname: ctx.hostname,
          auth: ctx.codecContext.session.auth ?? null,
        });
        return pageResult('<!DOCTYPE html><p>hi</p>', { userId: 'alice' });
      },
    });
    const router = createRouter(graphWith(frontend), {});

    const first = await router.fetch(
      new Request('http://example.com/app/page'),
    );
    expect(first.status).toBe(200);
    expect(first.headers.get('content-type')).toBe('text/html; charset=utf-8');
    // No routePolicy on the result => resolved private: never stored.
    expect(first.headers.get('cache-control')).toContain('no-store');
    const setCookies = first.headers.getSetCookie();
    const authorization = setCookies.find((cookie) =>
      cookie.startsWith('Authorization='),
    );
    if (!authorization) {
      throw new Error(
        `Expected signed Authorization Set-Cookie; got:\n${setCookies.join('\n')}`,
      );
    }

    // Replay the signed cookie: the render must see the decoded session.
    const second = await router.fetch(
      new Request('http://example.com/app/page', {
        headers: { cookie: authorization.split(';')[0] ?? '' },
      }),
    );
    expect(second.status).toBe(200);

    expect(seen).toEqual([
      { mountPath: '/app', hostname: 'example.com', auth: null },
      { mountPath: '/app', hostname: 'example.com', auth: { userId: 'alice' } },
    ]);
  });

  test('echoing a presented credential keeps its token, and a stale one is left for the client to exchange', async () => {
    const trusted = createContextCodec({
      ...authCodec,
      signing: {
        ...authCodec.signing,
        principalTrustSeconds: (_credential, runtime) =>
          runtime.principalTrustSeconds,
      },
    });
    const trustConfig: JwtConfig = {
      ...jwtConfig,
      authenticatedTrustSeconds: 10,
    };
    // The render returns exactly the auth context it decoded, as an app shell
    // does when the page changes nothing about the session.
    const frontend = defineFrontend({
      name: 'echo-frontend',
      surface: { routeClass: 'private' },
      contextCodecs: { auth: trusted },
      jwtConfig: trustConfig,
      render: () => async (_request, ctx) => ({
        html: '<!DOCTYPE html><p>hi</p>',
        finalCodecContext: {
          session: ctx.codecContext.session,
          device: {},
          response: {},
        },
      }),
    });
    const router = createRouter(graphWith(frontend), {});
    const signIn = async () => {
      const signing = defineFrontend({
        name: 'signing-frontend',
        surface: { routeClass: 'private' },
        contextCodecs: { auth: trusted },
        jwtConfig: trustConfig,
        render: () => async () => pageResult('<p>in</p>', { userId: 'alice' }),
      });
      const response = await createRouter(graphWith(signing), {}).fetch(
        new Request('http://example.com/app/page'),
      );
      const cookie = response.headers
        .getSetCookie()
        .find((value) => value.startsWith('Authorization='));
      if (!cookie) throw new Error('Expected a signed cookie');
      return cookie.split(';')[0] ?? '';
    };
    const issued = new Date('2026-11-01T12:00:00.000Z');
    setSystemTime(issued);
    try {
      const cookie = await signIn();
      setSystemTime(new Date(issued.getTime() + 5_000));
      const echoed = await router.fetch(
        new Request('http://example.com/app/page', {
          headers: { cookie },
        }),
      );
      const echoedCookie = echoed.headers
        .getSetCookie()
        .find((value) => value.startsWith('Authorization='));
      // The same token: a page load does not restart the trust window.
      expect(echoedCookie?.split(';')[0]).toBe(cookie);

      setSystemTime(new Date(issued.getTime() + 20_000));
      const stale = await router.fetch(
        new Request('http://example.com/app/page', {
          headers: { cookie },
        }),
      );
      // No visitor token over the signed-in one: the client exchanges it.
      expect(
        stale.headers
          .getSetCookie()
          .filter((value) => value.startsWith('Authorization=')),
      ).toEqual([]);
    } finally {
      setSystemTime();
    }
  });

  test('a Response from the author render passes through untouched', async () => {
    const frontend = defineFrontend({
      name: 'redirect-frontend',
      surface: { routeClass: 'private' },
      contextCodecs: { auth: authCodec },
      jwtConfig,
      render: () => async () =>
        new Response(null, {
          status: 302,
          headers: { Location: '/somewhere-else' },
        }),
    });
    const router = createRouter(graphWith(frontend), {});
    const response = await router.fetch(
      new Request('http://example.com/app/page'),
    );
    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('/somewhere-else');
    // The pipeline finalizes only structured results: no html content type,
    // no codec writes on an author-owned Response.
    expect(response.headers.get('content-type')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  test('a render demanding an undeclared codec context is rejected at compile time', () => {
    defineFrontend({
      name: 'no-codec-frontend',
      surface: { routeClass: 'private' },
      contextCodecs: {},
      render: () => async (_request, ctx) => {
        // @ts-expect-error — the declaration declares NO codecs, so the
        // codec context has no `auth` member. TCodecs is inferred from
        // `contextCodecs` alone (NoInfer on the render slot).
        void ctx.codecContext.session.auth;
        return new Response('ok');
      },
    });
    expect(true).toBe(true);
  });
});

describe('backend decl constructor cardinality', () => {
  test('handlers(infra) runs ONCE per decl across hosts and mount kinds', () => {
    let constructions = 0;
    const backend = defineBackend({
      name: 'counting-backend',
      apiRoutes: {},
      webhookRoutes: [{ method: 'POST', path: '/hooks/incoming' }],
      handlers: () => {
        constructions++;
        return { apiHandlers: {} };
      },
    });
    const graph = defineHosts({
      hosts: {
        'a.example.com': defineHost({
          mounts: {
            '/api': mount.apis(backend),
            '/hooks/incoming': mount.webhook(backend),
          },
        }),
        'b.example.com': defineHost({
          mounts: { '/api': mount.apis(backend) },
        }),
      },
      trustForwardedHost: { mode: 'never' },
      corsAdditions: [],
    });
    createRouter(graph, {});
    // Three mount rows, two hosts, ONE construction: under decl-owned
    // construction a second call is a second live backend.
    expect(constructions).toBe(1);
  });
});
