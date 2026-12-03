import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DenzelAssetDescriptor } from '@inkibra/build-pack';
import {
  collectApiRoutePolicyEntries,
  createAPIRoute,
  createApiRouteHandler,
  createContextCodec,
  defineContextSchema,
  createAppRouteTree,
  createEventStreamHandler,
  createInMemoryChannelFactory,
  createPublicAPIRoute,
  defineRouteSchema,
  HttpMethod,
  Ok,
  SerializableResult,
} from '@inkibra/router';
import {
  EDGE_POLICY_HEADER,
  parseEdgePolicyHeader,
} from '@inkibra/site-driver-core';
import { cacheControlForRouteClass } from '@inkibra/site-driver-core/route-policy';
import {
  createBackend,
  createWebhookHandler,
  type JwtConfig,
} from '@inkibra/router-runtime';
import {
  type BackendHandlers,
  defineBackend,
  defineFrontend,
  defineHost,
  defineHosts,
  deriveAllowedOrigins,
  dynamicHostSource,
  type HostGraph,
  mount,
  projectHostRoutePolicies,
} from '../lib/host-graph/index';
import { createRouter as createHostGraphRouter } from '../lib/create-router';
import {
  loginRoute,
  notificationsStreamRoute,
} from './fixtures/router-integration.schemas';

type PingContract = {
  pathParams: Record<string, never>;
  pathQuery: Record<string, never>;
  body: undefined;
  response: SerializableResult<{ ok: true; infra: string }, never>;
};

const emptyRecord: Record<string, never> = {};
const pingResponse = SerializableResult.toOk(
  { ok: true as const, infra: 'fixture' },
  200,
);
const pingSchema = defineRouteSchema<
  PingContract['pathParams'],
  PingContract['pathQuery'],
  PingContract['body'],
  PingContract['response']
>({
  pathParams: () => ({ success: true, data: emptyRecord }),
  pathQuery: () => ({ success: true, data: emptyRecord }),
  body: () => ({ success: true, data: undefined }),
  response: () => ({ success: true, data: pingResponse }),
});
const pingRoute = createPublicAPIRoute({
  name: 'ping',
  method: HttpMethod.GET,
  path: '/api/ping',
  schema: pingSchema,
});

const PlainPage = () => null;
let fixtureDir = '';

beforeAll(async () => {
  fixtureDir = await mkdtemp(join(tmpdir(), 'host-graph-'));
  await Promise.all([
    writeFile(join(fixtureDir, 'root.txt'), 'root-bytes'),
    writeFile(join(fixtureDir, 'file.txt'), 'file-bytes'),
    writeFile(join(fixtureDir, 'script.js'), 'script-bytes'),
    writeFile(join(fixtureDir, 'immutable.js'), 'immutable-bytes'),
  ]);
});

afterAll(async () => {
  if (fixtureDir) await rm(fixtureDir, { recursive: true, force: true });
});

function descriptor(
  name: string,
  contentType: string,
  immutable = false,
): DenzelAssetDescriptor {
  return {
    kind: 'denzel-asset',
    url: immutable ? `/assets/${name}` : `/${name}`,
    sourcePath: join(fixtureDir, name),
    contentType,
    immutable,
  };
}

function makeBackend(
  name: string,
  onConstruct: (infra: unknown, handlers: BackendHandlers) => void,
) {
  return defineBackend({
    name,
    apiRoutes: { ping: pingRoute },
    handlers: (infra: unknown) => {
      const handlers: BackendHandlers = {
        apiHandlers: {
          ping: createApiRouteHandler({
            route: pingRoute,
            handler: async () =>
              SerializableResult.toOk(
                { ok: true as const, infra: String(infra) },
                200,
              ),
          }),
        },
      };
      onConstruct(infra, handlers);
      return handlers;
    },
  });
}

function makeApp(
  backendRoute = pingRoute,
  onRender?: (apis: Record<string, unknown>) => void,
  assets: Readonly<Record<string, DenzelAssetDescriptor>> = {},
) {
  const tree = createAppRouteTree({})
    .public()
    .api({ ping: backendRoute })
    .page({ component: PlainPage })
    .outlets((o) => ({
      main: o.outlet('main').segments((s) => ({
        child: s.leaf('child').page({ component: PlainPage }),
      })),
    }));
  return defineFrontend({
    name: 'frontend-fixture',
    surface: {
      app: { appId: 'fixture-app', mountPath: '/', routes: tree },
    },
    assets,
    contextCodecs: {},
    render: (apis) => {
      onRender?.(apis);
      return async (_request, ctx) =>
        new Response(`app:${ctx.hostname}:${Object.keys(apis).join(',')}`, {
          headers: { 'Content-Type': 'text/plain' },
        });
    },
  });
}
function makeFullGraph(
  onRender?: (apis: Record<string, unknown>) => void,
  onApiConstruct?: (infra: unknown, handlers: BackendHandlers) => void,
) {
  const apiBackend = makeBackend('api-backend', onApiConstruct ?? (() => {}));
  const webhookBackend = defineBackend({
    name: 'webhook-backend',
    apiRoutes: {},
    webhookRoutes: [{ method: 'POST', path: '/hooks/incoming' }],
    handlers: () => ({ apiHandlers: {} }),
  });
  const frontend = makeApp(pingRoute, onRender);
  const rawSurfaceFrontend = defineFrontend({
    name: 'raw-surface-frontend',
    surface: { routeClass: 'public-ssr' },
    contextCodecs: {},
    render: () => async () => new Response('raw-surface-frontend'),
  });
  const rootAsset = descriptor('root.txt', 'text/plain');
  return defineHosts({
    hosts: {
      'example.com': defineHost({
        assets: { favicon: rootAsset },
        mounts: {
          '/app': mount.app(frontend),
          '/raw-surface': mount.app(rawSurfaceFrontend),
          '/raw-public': mount.raw({
            routeClass: 'public-ssr',
            render: async () => new Response('raw-public'),
          }),
          '/raw-private': mount.raw({
            routeClass: 'private',
            render: async () => new Response('raw-private'),
          }),
          '/file': mount.file(descriptor('file.txt', 'text/plain')),
          '/script': mount.script(descriptor('script.js', 'text/javascript')),
          '/document': mount.document({
            contentType: 'text/html',
            body: async ({ hostname }) => `<h1>${hostname}</h1>`,
          }),
          '/private-document': mount.document({
            contentType: 'application/json',
            routeClass: 'private',
            body: () => '{"private":true}',
          }),
          '/dist': mount.published(),
          '/api': mount.apis(apiBackend),
          '/webhooks': mount.webhook(webhookBackend),
        },
      }),
      'other.example.com': defineHost({
        mounts: {
          '/': mount.raw({
            routeClass: 'public-ssr',
            render: async () => new Response('other'),
          }),
        },
      }),
    },
    trustForwardedHost: { mode: 'never' },
    corsAdditions: [],
  });
}

function request(hostname: string, path: string, init?: RequestInit): Request {
  return new Request(`http://${hostname}${path}`, init);
}

function policyAt(graph: HostGraph, pattern: string) {
  const entries = projectHostRoutePolicies(graph)['example.com'] ?? [];
  return entries.find(
    (entry) => entry.pattern === pattern || entry.path === pattern,
  );
}

describe('host graph declarations and projection', () => {
  test('accepts every mount kind and defers backend/render constructors until router construction', async () => {
    let backendCalls = 0;
    let renderCalls = 0;
    let receivedInfra: unknown;
    const graph = makeFullGraph(
      () => {
        renderCalls++;
      },
      (infra) => {
        backendCalls++;
        receivedInfra = infra;
      },
    );
    expect(backendCalls).toBe(0);
    expect(renderCalls).toBe(0);
    const infra = { marker: 'infra' };
    const router = createHostGraphRouter(graph, infra);
    expect(backendCalls).toBe(1);
    expect(renderCalls).toBe(1);
    expect(receivedInfra).toBe(infra);
    expect(
      (await router.fetch(request('example.com', '/raw-public'))).status,
    ).toBe(200);
  });

  test('projection is invariant under all 720 mount insertion orders and member renames', () => {
    const backend = makeBackend('backend-one', () => {});
    const webhookBackend = defineBackend({
      name: 'webhook-backend',
      apiRoutes: {},
      webhookRoutes: [{ method: 'POST', path: '/webhook' }],
      handlers: () => ({ apiHandlers: {} }),
    });
    const frontend = makeApp();
    const assetFrontend = makeApp(pingRoute, undefined, {
      'x/manifest.json': descriptor('root.txt', 'application/json'),
    });
    const members = [
      ['/app', mount.app(frontend)],
      ['/asset-app', mount.app(assetFrontend)],
      [
        '/raw',
        mount.raw({
          routeClass: 'private',
          render: async () => new Response('raw'),
        }),
      ],
      ['/file', mount.file(descriptor('file.txt', 'text/plain'))],
      ['/api', mount.apis(backend)],
      ['/webhook', mount.webhook(webhookBackend)],
    ] as const;
    const assets = [
      ['z-root', descriptor('root.txt', 'text/plain')],
      ['a-root', descriptor('root.txt', 'text/plain')],
    ] as const;
    type Member = (typeof members)[number];
    const permutations: Member[][] = [];
    const permute = (remaining: Member[], prefix: Member[]) => {
      if (remaining.length === 0) {
        permutations.push(prefix);
        return;
      }
      for (let i = 0; i < remaining.length; i++) {
        const member = remaining[i];
        if (!member) continue;
        permute(
          [...remaining.slice(0, i), ...remaining.slice(i + 1)],
          [...prefix, member],
        );
      }
    };
    permute([...members], []);
    expect(permutations).toHaveLength(720);
    const baseline = projectHostRoutePolicies(
      defineHosts({
        hosts: {
          'perm.example': defineHost({
            assets: Object.fromEntries(assets),
            mounts: Object.fromEntries(members),
          }),
        },
        trustForwardedHost: { mode: 'never' },
      }),
    );
    for (const ordering of permutations) {
      const graph = defineHosts({
        hosts: {
          'perm.example': defineHost({
            assets: Object.fromEntries([...assets].reverse()),
            mounts: Object.fromEntries(
              ordering.map(([path, value]) => [path, value]),
            ),
          }),
        },
        trustForwardedHost: { mode: 'never' },
      });
      expect(projectHostRoutePolicies(graph)).toEqual(baseline);
      const renamed = defineHosts({
        hosts: {
          'perm.example': defineHost({
            assets: Object.fromEntries(assets),
            mounts: Object.fromEntries(
              ordering.map(([path, value]) => [
                path,
                value.kind === 'app'
                  ? mount.app({ ...value.frontend, name: 'renamed-frontend' })
                  : value.kind === 'apis'
                    ? mount.apis({ ...value.backend, name: 'renamed-backend' })
                    : value,
              ]),
            ),
          }),
        },
        trustForwardedHost: { mode: 'never' },
      });
      const renamedEntries =
        projectHostRoutePolicies(renamed)['perm.example'] ?? [];
      const baselineEntries = baseline['perm.example'] ?? [];
      expect(renamedEntries.length).toBeGreaterThan(0);
      expect(
        renamedEntries.map(({ routeName: _routeName, ...entry }) => entry),
      ).toEqual(
        baselineEntries.map(({ routeName: _routeName, ...entry }) => entry),
      );
    }
  });

  test('projects each mount kind with its declared cache semantics', () => {
    const graph = makeFullGraph();
    expect(policyAt(graph, '/favicon')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/file')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/script')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/document')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/private-document')).toMatchObject({
      routeClass: 'private',
      cacheControl: 'no-store',
      taints: [expect.objectContaining({ code: 'explicit-private' })],
    });
    expect(policyAt(graph, '/raw-public')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/raw-surface')).toMatchObject({
      routeClass: 'public-ssr',
    });
    expect(policyAt(graph, '/raw-private')).toMatchObject({
      routeClass: 'private',
      cacheControl: 'no-store',
      taints: [expect.objectContaining({ code: 'explicit-private' })],
    });
    expect(policyAt(graph, '/dist/*')).toMatchObject({
      routeClass: 'public-static',
      cacheControl: cacheControlForRouteClass('public-static'),
    });
    const apiEntries = collectApiRoutePolicyEntries({
      apiRoutes: { ping: pingRoute },
      eventStreamRoutes: {},
    });
    expect(
      (projectHostRoutePolicies(graph)['example.com'] ?? []).filter(
        (entry) => entry.routeName === 'ping',
      ),
    ).toEqual(apiEntries);
    expect(
      (projectHostRoutePolicies(graph)['example.com'] ?? []).filter((entry) =>
        entry.pattern?.includes('hooks'),
      ),
    ).toEqual([]);
  });
});

describe('host graph router dispatch', () => {
  test('serves descriptor, script, document, raw, API, app, immutable alias, and missing asset contracts', async () => {
    let capturedApis: Record<string, unknown> | undefined;
    let constructedPing: unknown;
    const graph = makeFullGraph(
      (apis) => {
        capturedApis = apis;
      },
      (_infra, handlers) => {
        constructedPing = handlers.apiHandlers.ping;
      },
    );
    const router = createHostGraphRouter(graph, 'router-infra');
    const file = await router.fetch(request('example.com', '/file'));
    expect(await file.text()).toBe('file-bytes');
    expect(file.headers.get('Content-Type')).toBe('text/plain');
    expect(file.headers.get('Cache-Control')).toContain('public');
    const script = await router.fetch(request('example.com', '/script'));
    expect(script.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(script.headers.get('Cross-Origin-Resource-Policy')).toBe(
      'cross-origin',
    );
    expect(script.headers.get('Timing-Allow-Origin')).toBe('*');
    const document = await router.fetch(request('example.com', '/document'));
    expect(await document.text()).toContain('<h1>example.com</h1>');
    expect(document.headers.get('Content-Type')).toBe('text/html');
    const privateRaw = await router.fetch(
      request('example.com', '/raw-private'),
    );
    expect(privateRaw.headers.get('Cache-Control')).toBe('no-store');
    const api = await router.fetch(request('example.com', '/api/ping'));
    expect(api.status).toBe(200);
    expect(await api.json()).toEqual({
      type: 'Ok',
      value: { ok: true, infra: 'router-infra' },
      statusCode: 200,
    });
    const app = await router.fetch(request('example.com', '/app'));
    expect(await app.text()).toBe('app:example.com:ping');
    expect(capturedApis?.ping).toBe(constructedPing);
    const immutable = descriptor('immutable.js', 'text/javascript', true);
    const immutableGraph = defineHosts({
      hosts: {
        'immutable.example': defineHost({
          mounts: {
            '/immutable.js': mount.file(immutable),
            '/alias.js': mount.file(immutable),
          },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    const immutableRouter = createHostGraphRouter(immutableGraph, undefined);
    const hashed = await immutableRouter.fetch(
      request('immutable.example', '/immutable.js'),
    );
    expect(hashed.headers.get('Cache-Control')).toBe(
      cacheControlForRouteClass('public-static'),
    );
    expect(
      parseEdgePolicyHeader(hashed.headers.get(EDGE_POLICY_HEADER)),
    ).toMatchObject({
      routeClass: 'public-static',
    });
    const alias = await immutableRouter.fetch(
      request('immutable.example', '/alias.js'),
    );
    expect(alias.headers.get('Cache-Control')).toBe(
      cacheControlForRouteClass('public-ssr'),
    );
    expect(
      parseEdgePolicyHeader(alias.headers.get(EDGE_POLICY_HEADER)),
    ).toMatchObject({
      routeClass: 'public-ssr',
    });
    const missing = defineHosts({
      hosts: {
        'missing.example': defineHost({
          mounts: {
            '/missing': mount.file({
              ...descriptor('missing.txt', 'text/plain'),
              sourcePath: join(fixtureDir, 'does-not-exist'),
            }),
          },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    const missingResponse = await createHostGraphRouter(
      missing,
      undefined,
    ).fetch(request('missing.example', '/missing'));
    expect(missingResponse.status).toBe(500);
    expect(missingResponse.headers.get('Cache-Control')).toBe('no-store');
  });
  test('dispatches API, event-stream, and webhook routes from a backend without fetch', async () => {
    let observedRun: unknown;
    const graphBackend = defineBackend({
      name: 'graph-dispatch-backend',
      apiRoutes: { ping: pingRoute, login: loginRoute },
      eventStreamRoutes: { notifications: notificationsStreamRoute },
      webhookRoutes: [{ method: 'POST', path: '/hooks/incoming' }],
      handlers: () => ({
        apiHandlers: {
          ping: createApiRouteHandler({
            route: pingRoute,
            handler: async (_args, ctx) => {
              observedRun = ctx.run;
              return pingResponse;
            },
          }),
          login: createApiRouteHandler({
            route: loginRoute,
            handler: async (args) => ({
              ...SerializableResult.toOk({ ok: true as const }, 201),
              ctx: { session: { userId: args.body.userId } },
            }),
          }),
        },
        streamHandlers: {
          notifications: createEventStreamHandler({
            route: notificationsStreamRoute,
            handler: async function* () {
              yield { event: 'message' as const, data: { text: 'streamed' } };
              return Ok({ done: true as const });
            },
          }),
        },
        webhookHandlers: {
          incoming: createWebhookHandler({
            name: 'incoming',
            method: 'POST',
            path: '/hooks/incoming',
            handler: async () => new Response('hooked'),
          }),
        },
        channelFactory: createInMemoryChannelFactory(),
        jwtConfig: {
          secret: 'host-graph-test-secret',
          issuer: 'host-graph-test',
          visitorValiditySeconds: 3600,
          authenticatedValiditySeconds: 3600,
        },
      }),
    });
    const graph = defineHosts({
      hosts: {
        'dispatch.example': defineHost({
          mounts: {
            '/api': mount.apis(graphBackend),
            '/hooks': mount.webhook(graphBackend),
          },
        }),
      },
      trustForwardedHost: { mode: 'never' },
    });
    const router = createHostGraphRouter(graph, undefined);
    const login = await router.fetch(
      request('dispatch.example', '/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId: 'graph-user' }),
      }),
    );
    expect(login.status).toBe(201);
    expect(login.headers.get('Set-Cookie')).toContain('session=');

    const api = await router.fetch(request('dispatch.example', '/api/ping'));
    expect(observedRun).toBeDefined();
    expect(api.status).toBe(200);
    const stream = await router.fetch(
      request('dispatch.example', '/api/stream/room', {
        headers: { Accept: 'text/event-stream' },
      }),
    );
    expect(stream.status).toBe(200);
    expect(await stream.text()).toContain('data: {"text":"streamed"}');
    const webhook = await router.fetch(
      request('dispatch.example', '/hooks/incoming', { method: 'POST' }),
    );
    expect(webhook.status).toBe(200);
    expect(await webhook.text()).toBe('hooked');
  });
});

describe('dynamic host sources and forwarded-host trust', () => {
  test('checks static labels first, then ordered dynamic sources with short-circuiting', async () => {
    let firstCalls = 0;
    let secondCalls = 0;
    const sourceOne = dynamicHostSource<{ source: number }>({
      name: 'S1',
      resolve: async (host: string) => {
        firstCalls++;
        return host === 'tenant.test' ? { source: 1 } : undefined;
      },
      serve: (_request, resolution) =>
        new Response(`source-${resolution.source}`),
    });
    const sourceTwo = dynamicHostSource<{ source: number }>({
      name: 'S2',
      resolve: async (host: string) => {
        secondCalls++;
        return host === 'tenant.test' ? { source: 2 } : undefined;
      },
      serve: (_request, resolution) =>
        new Response(`source-${resolution.source}`),
    });
    const staticGraph = defineHosts({
      hosts: {
        'static.test': defineHost({
          mounts: {
            '/': mount.raw({
              routeClass: 'public-ssr',
              render: async () => new Response('static'),
            }),
          },
        }),
      },
      dynamicSources: [sourceOne, sourceTwo],
      trustForwardedHost: { mode: 'never' },
    });
    await createHostGraphRouter(staticGraph, undefined).fetch(
      request('static.test', '/'),
    );
    expect(firstCalls).toBe(0);
    expect(secondCalls).toBe(0);
    await createHostGraphRouter(staticGraph, undefined).fetch(
      request('unknown.test', '/'),
    );
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(1);
    firstCalls = 0;
    secondCalls = 0;
    expect(
      await (
        await createHostGraphRouter(staticGraph, undefined).fetch(
          request('tenant.test', '/'),
        )
      ).text(),
    ).toBe('source-1');
    expect(firstCalls).toBe(1);
    expect(secondCalls).toBe(0);
    const fallback = defineHosts({
      hosts: {
        'static.test': defineHost({
          mounts: {
            '/': mount.raw({
              routeClass: 'public-ssr',
              render: async () => new Response('static'),
            }),
          },
        }),
      },
      dynamicSources: [
        {
          ...sourceOne,
          resolve: async (_host: string) => {
            firstCalls++;
            return undefined;
          },
        },
        sourceTwo,
      ],
      trustForwardedHost: { mode: 'never' },
    });
    expect(
      await (
        await createHostGraphRouter(fallback, undefined).fetch(
          request('tenant.test', '/'),
        )
      ).text(),
    ).toBe('source-2');
    const none = defineHosts({
      hosts: {},
      dynamicSources: [
        { ...sourceOne, resolve: () => undefined },
        { ...sourceTwo, resolve: () => undefined },
      ],
      trustForwardedHost: { mode: 'never' },
    });
    const notFound = await createHostGraphRouter(none, undefined).fetch(
      request('tenant.test', '/'),
    );
    expect(notFound.status).toBe(404);
    expect(notFound.headers.get('Cache-Control')).toBe('no-store');
  });

  test('never ignores forwarded host, token requires an exact matching token, and forged headers cannot fail open', async () => {
    const graph = makeFullGraph();
    const neverRouter = createHostGraphRouter(graph, undefined);
    const forged = await neverRouter.fetch(
      new Request('http://unknown.test/raw-public', {
        headers: {
          'X-Forwarded-Host': 'example.com',
          'X-Site-Driver-Forwarded-Token': 'anything',
        },
      }),
    );
    expect(forged.status).toBe(404);
    const tokenGraph = defineHosts({
      hosts: {
        'example.com': defineHost({
          mounts: {
            '/': mount.raw({
              routeClass: 'public-ssr',
              render: async () => new Response('trusted'),
            }),
          },
        }),
      },
      trustForwardedHost: { mode: 'token', token: 'secret' },
    });
    const tokenRouter = createHostGraphRouter(tokenGraph, undefined);
    expect(
      (
        await tokenRouter.fetch(
          new Request('http://unknown.test/', {
            headers: { 'X-Forwarded-Host': 'example.com' },
          }),
        )
      ).status,
    ).toBe(404);
    expect(
      await (
        await tokenRouter.fetch(
          new Request('http://unknown.test/', {
            headers: {
              'X-Forwarded-Host': 'example.com',
              'X-Site-Driver-Forwarded-Token': 'secret',
            },
          }),
        )
      ).text(),
    ).toBe('trusted');
  });
});

describe('host graph cookie domains behind a trusted proxy', () => {
  type Marker = { readonly id: string };
  const markerCodec = createContextCodec({
    name: 'marker',
    scope: 'device',
    secure: 'signed',
    signing: {
      classify: (data: Marker | null) =>
        data === null ? { kind: 'absent' } : { kind: 'principal', value: data },
      subject: (credential) => credential.value.id,
      lifetimeSeconds: () => 60,
      envelope: (credential) => ({
        contextType: 'MARKER',
        session: credential.value.id,
      }),
    },
    schema: defineContextSchema<Marker | null>({
      dataValidator: (input: unknown) =>
        input === null
          ? { success: true as const, data: null }
          : typeof input === 'object' &&
              'id' in input &&
              typeof input.id === 'string'
            ? { success: true as const, data: { id: input.id } }
            : {
                success: false as const,
                data: input,
                errors: [{ path: '$input', expected: 'Marker', value: input }],
              },
    }),
    defaultValue: null,
  });
  const markRoute = createAPIRoute({
    name: 'mark',
    method: HttpMethod.GET,
    path: '/api/mark',
    schema: pingSchema,
    createsContextCodec: { marker: markerCodec },
  });
  const jwtConfig: JwtConfig = {
    secret: 'cookie-domain-secret',
    issuer: 'cookie-domain-test',
    authenticatedValiditySeconds: 60,
    visitorValiditySeconds: 60,
    cookieDomains: { 'app.example.com': '.example.com' },
  };
  const backend = defineBackend({
    name: 'Mark',
    apiRoutes: { mark: markRoute },
    handlers: () => {
      const built = createBackend({
        name: 'Mark',
        jwtConfig,
        apiHandlers: {
          mark: createApiRouteHandler({
            route: markRoute,
            handler: async () => ({
              ...pingResponse,
              ctx: { marker: { id: 'm' } },
            }),
          }),
        },
      });
      return { apiHandlers: built.apiHandlers, fetch: built.fetch };
    },
  });
  const router = createHostGraphRouter(
    defineHosts({
      hosts: {
        'app.example.com': defineHost({
          mounts: { '/api': mount.apis(backend) },
        }),
      },
      trustForwardedHost: { mode: 'token', token: 'edge-token' },
    }),
    undefined,
  );
  const markerCookie = (response: Response) =>
    response.headers
      .getSetCookie()
      .find(
        (cookie) =>
          cookie.startsWith('ctx-device-marker=') && !/Max-Age=0/.test(cookie),
      );

  test('keys cookieDomains by the trusted public hostname, not the origin URL', async () => {
    const response = await router.fetch(
      new Request('https://origin.example.net/api/mark', {
        headers: {
          'X-Forwarded-Host': 'app.example.com',
          'X-Site-Driver-Forwarded-Token': 'edge-token',
        },
      }),
    );
    expect(response.status).toBe(200);
    expect(markerCookie(response)).toContain('Domain=.example.com');
  });

  test('a direct request to the public host still maps', async () => {
    const response = await router.fetch(
      new Request('https://app.example.com/api/mark'),
    );
    expect(markerCookie(response)).toContain('Domain=.example.com');
  });
});

describe('host graph startup checks and pure modules', () => {
  test('rejects erased invalid assets, paths, labels, duplicate sources, and trust tokens', () => {
    // JS-smuggling seam on purpose: these tests exercise the RUNTIME
    // startup checks that exist precisely for callers the type system
    // cannot see, so the generic signatures are erased here.
    const invoke = (fn: unknown, input: object) =>
      (fn as (input: object) => unknown)(input);
    expect(() =>
      invoke(defineHost, { assets: { bad: 42 }, mounts: {} }),
    ).toThrow();
    expect(() =>
      invoke(defineHost, {
        mounts: {
          bad: mount.raw({
            routeClass: 'public-ssr',
            render: async () => new Response(),
          }),
        },
      }),
    ).toThrow();
    for (const path of [
      '/.well-known/site-driver.json',
      '/sitemap.xml',
      '/feed-news.xml',
    ]) {
      expect(() =>
        invoke(defineHost, {
          mounts: {
            [path]: mount.raw({
              routeClass: 'public-ssr',
              render: async () => new Response(),
            }),
          },
        }),
      ).toThrow();
    }
    expect(() =>
      invoke(defineHost, {
        mounts: {
          '/parent': mount.published(),
          '/parent/child': mount.raw({
            routeClass: 'public-ssr',
            render: async () => new Response(),
          }),
        },
      }),
    ).toThrow();
    expect(() =>
      invoke(defineHosts, {
        hosts: {},
        dynamicSources: [
          {
            name: 'duplicate',
            resolve: () => undefined,
            serve: () => new Response(),
          },
          {
            name: 'duplicate',
            resolve: () => undefined,
            serve: () => new Response(),
          },
        ],
        trustForwardedHost: { mode: 'never' },
      }),
    ).toThrow();
    expect(() =>
      invoke(defineHosts, {
        hosts: {},
        trustForwardedHost: { mode: 'token', token: '' },
      }),
    ).toThrow();
    for (const label of ['Upper.example', '*.example']) {
      expect(() =>
        invoke(defineHosts, {
          hosts: { [label]: defineHost({ mounts: {} }) },
          trustForwardedHost: { mode: 'never' },
        }),
      ).toThrow();
    }
  });

  test('derives sorted, deduplicated origins from labels and additions', () => {
    const graph = defineHosts({
      hosts: {
        'z.example': defineHost({ mounts: {} }),
        'a.example': defineHost({ mounts: {} }),
      },
      corsAdditions: ['https://z.example', 'a.example', 'https://z.example'],
      trustForwardedHost: { mode: 'never' },
    });
    expect(deriveAllowedOrigins(graph)).toEqual([
      'a.example',
      'https://z.example',
      'z.example',
    ]);
  });

  test('adds schemes only when requested while preserving explicit origins', () => {
    const graph = defineHosts({
      hosts: {
        'a.example': defineHost({ mounts: {} }),
        'app.localhost': defineHost({ mounts: {} }),
        localhost: defineHost({ mounts: {} }),
      },
      corsAdditions: ['https://z.example'],
      trustForwardedHost: { mode: 'never' },
    });

    expect(deriveAllowedOrigins(graph)).toEqual([
      'a.example',
      'app.localhost',
      'https://z.example',
      'localhost',
    ]);
    expect(deriveAllowedOrigins(graph, { withScheme: true })).toEqual([
      'https://a.example',
      'http://app.localhost',
      'https://z.example',
      'http://localhost',
    ]);
  });

  test('host graph source imports are mechanically pure and constructor import is isolated to router', async () => {
    const names = ['declarations', 'mounts', 'host', 'projection', 'router'];
    const forbidden =
      /(?:node:fs|node:net|bun:sqlite|\.\.\/create-router|\.\/server|ioredis|postgres|drizzle)/;
    const imports = (source: string) =>
      [
        ...source.matchAll(/\bimport(?:[\s\S]*?from\s*)?['"]([^'"]+)['"]/g),
      ].flatMap((match) => (typeof match[1] === 'string' ? [match[1]] : []));
    for (const name of names) {
      const source = await Bun.file(
        join(
          import.meta.dir,
          '../../router-runtime/lib/host-graph',
          `${name}.ts`,
        ),
      ).text();
      expect(source).not.toMatch(forbidden);
      const specifiers = imports(source);
      if (name === 'router') {
        expect(
          specifiers.filter((specifier) => specifier === '../create-backend'),
        ).toHaveLength(1);
      } else {
        expect(
          specifiers.every(
            (specifier) =>
              specifier.startsWith('./') ||
              specifier.startsWith('../') ||
              specifier.startsWith('@inkibra/'),
          ),
        ).toBe(true);
        // declarations may reach into create-backend for TYPES only —
        // a value import would drag constructor machinery into every
        // build/deploy tool that reads the graph.
        expect(source).not.toMatch(
          /import\s+(?!type\b)[^;]*from\s*['"]\.\.\/create-backend['"]/,
        );
      }
    }
  });
});

/**
 * The alias->canonical bridge.
 *
 * `.api({ alias: Route })` renames deliberately: the key a component consumes
 * is NOT the canonical `route.name` a backend registers. Every other fixture
 * in this file names both `ping`, which is exactly why a two-dimensional
 * type/runtime mismatch survived here — the render's declared apis were
 * alias-keyed route DEFINITIONS while the router passed canonical-keyed
 * HANDLERS, and no test could tell the difference.
 */
describe('frontend apis are resolved from tree aliases to canonical routes', () => {
  const renamedRoute = createPublicAPIRoute({
    name: 'canonicalPingName',
    method: HttpMethod.GET,
    path: '/api/renamed-ping',
    schema: pingSchema,
  });

  function makeRenamedApp(onRender: (apis: { treeAlias: unknown }) => void) {
    const tree = createAppRouteTree({})
      .public()
      .api({ treeAlias: renamedRoute })
      .page({ component: PlainPage })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          child: s.leaf('child').page({ component: PlainPage }),
        })),
      }));
    return defineFrontend({
      name: 'renamed-fixture',
      surface: {
        app: { appId: 'renamed-app', mountPath: '/', routes: tree },
      },
      contextCodecs: {},
      render: (apis) => {
        onRender(apis);
        return async () => new Response('ok');
      },
    });
  }

  test('render receives the handler under its TREE ALIAS, not the route name', () => {
    let received: { treeAlias: unknown } | undefined;
    const frontend = makeRenamedApp((apis) => {
      received = apis;
    });
    const handler = { marker: 'the-real-handler' };

    // The router passes the host's CANONICAL-keyed handler union.
    frontend.renderErased({ canonicalPingName: handler });

    expect(received).toBeDefined();
    expect(Object.keys(received ?? {})).toEqual(['treeAlias']);
    expect(received?.treeAlias).toBe(handler);
  });

  test('a host that does not provide a declared route throws, naming both names', () => {
    const frontend = makeRenamedApp(() => {});

    expect(() => frontend.renderErased({ someOtherApi: {} })).toThrow(
      /declares API "treeAlias" \(route "canonicalPingName"\) but no apis mount on this host provides it/,
    );
  });

  test('the alias key itself is NOT accepted as coverage', () => {
    const frontend = makeRenamedApp(() => {});

    // Supplying the ALIAS as the union key is the mistake the old code made.
    expect(() => frontend.renderErased({ treeAlias: {} })).toThrow(
      /route "canonicalPingName"/,
    );
  });
});
