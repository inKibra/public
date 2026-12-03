/** @jsxImportSource react */

import { describe, expect, test } from 'bun:test';
import {
  createApiRouteHandler,
  createAppRouteTree,
  createPublicAPIRoute,
  defineRouteSchema,
  HttpMethod,
  SerializableResult,
} from '@inkibra/router';
import {
  createApp,
  createSegmentSource,
  defineAppSchema,
  prepare,
} from '@inkibra/router/react';
import { AppShell } from '@inkibra/router/react/server';
import {
  defineBackend,
  defineFrontend,
  defineHost,
  defineHosts,
  mount,
} from '@inkibra/router-runtime';
import { runHydratingServerSideRender } from '@inkibra/router-runtime/react';
import { createCloudflareWorker } from './index';

type HealthResponse = SerializableResult<{ ok: true }, never>;
const emptyRecord: Record<string, never> = {};
const healthResponse: HealthResponse = SerializableResult.toOk(
  { ok: true as const },
  200,
);
const healthRoute = createPublicAPIRoute({
  name: 'health',
  method: HttpMethod.GET,
  path: '/api/health',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    HealthResponse
  >({
    pathParams: () => ({ success: true, data: emptyRecord }),
    pathQuery: () => ({ success: true, data: emptyRecord }),
    body: () => ({ success: true, data: undefined }),
    response: () => ({ success: true, data: healthResponse }),
  }),
});

const backend = defineBackend({
  name: 'fixture-api',
  apiRoutes: { health: healthRoute },
  handlers: () => ({
    apiHandlers: {
      health: createApiRouteHandler({
        route: healthRoute,
        handler: async () => healthResponse,
      }),
    },
  }),
});

const appSchema = defineAppSchema<{ title: string }>({
  config(input) {
    if (
      typeof input === 'object' &&
      input !== null &&
      'title' in input &&
      typeof input.title === 'string'
    ) {
      return { success: true, data: { title: input.title } };
    }
    return {
      success: false,
      data: input as { title: string },
      errors: [{ path: '$input.title', expected: 'string', value: input }],
    };
  },
});

function HomePage(): React.ReactNode {
  return <main data-page="home">Cloudflare SSR</main>;
}

const routes = createAppRouteTree({})
  .public()
  .page({ component: HomePage })
  .outlets(() => ({}));
const app = createApp({
  appId: 'cloudflare-runtime-fixture',
  schema: appSchema,
  routes,
  defaultConfig: { title: 'Cloudflare fixture' },
});

const scriptAsset = {
  kind: 'denzel-asset',
  url: '/assets/app.abc123.js',
  sourcePath: '/build/assets/app.abc123.js',
  contentType: 'text/javascript',
  immutable: true,
} as const;

const frontend = defineFrontend({
  name: 'fixture-frontend',
  surface: { app: { appId: app.appId, mountPath: '/', routes: app.routes } },
  assets: { 'assets/app.abc123.js': scriptAsset },
  contextCodecs: {},
  render: () => async (request) =>
    runHydratingServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource(request.url),
        apiImplementations: {},
        mountPath: '/',
        mountPointId: 'fixture-root',
        sessionContext: {},
        deviceContext: {},
      },
      () => (
        <AppShell
          lang="en"
          clientScript={<script type="module" src={scriptAsset.url} />}
        >
          <AppShell.Head>
            <title>Cloudflare fixture</title>
            <meta name="description" content="Worker SSR fixture" />
          </AppShell.Head>
          <AppShell.Body>
            <AppShell.MountPoint />
          </AppShell.Body>
        </AppShell>
      ),
    ),
});

const hosts = defineHosts({
  hosts: {
    'fixture.test': defineHost({
      mounts: {
        '/api': mount.apis(backend),
        '/redirect': mount.raw({
          routeClass: 'public-ssr',
          render: () => Response.redirect('https://fixture.test/', 302),
        }),
        '/error': mount.raw({
          routeClass: 'private',
          render: () => {
            throw new Error('fixture failure');
          },
        }),
        '/': mount.app(frontend),
      },
    }),
  },
  trustForwardedHost: { mode: 'never' },
  corsAdditions: [],
});

const assets = {
  fetch(request: Request): Response {
    const pathname = new URL(request.url).pathname;
    if (pathname === scriptAsset.url) {
      return new Response(
        request.method === 'HEAD' ? null : 'globalThis.fixture=true;',
        {
          headers: { 'Content-Type': scriptAsset.contentType },
        },
      );
    }
    return new Response('Not Found', { status: 404 });
  },
};

const worker = createCloudflareWorker({
  hosts,
  createInfra: () => ({}),
  getAssets: () => assets,
});
const env = {};
const context = {
  waitUntil(_promise: Promise<unknown>) {},
  passThroughOnException() {},
};

function request(path: string): Request {
  return new Request(`https://fixture.test${path}`);
}

describe('Cloudflare runtime fixture', () => {
  test.each(['static', 'dynamic'] as const)(
    'keeps %s fallback private, host-scoped, and bound to each request execution context',
    async (placement) => {
      const ingress = defineHost({
        mounts: {
          '/reserved': mount.raw({
            routeClass: 'private',
            render: () => new Response('Reserved', { status: 404 }),
          }),
          '/reserved/media': mount.raw({
            routeClass: 'private',
            render: () => new Response('Exact child', { status: 426 }),
          }),
        },
        fallback: async ({ request, execution }) => {
          execution?.waitUntil(Promise.resolve(new URL(request.url).pathname));
          return new Response('Accepted', { status: 202 });
        },
      });
      const staticHosts: Record<string, typeof ingress> = {};
      if (placement === 'static') staticHosts['ingress.test'] = ingress;
      const scopedWorker = createCloudflareWorker({
        hosts: defineHosts({
          hosts: staticHosts,
          dynamicHosts:
            placement === 'dynamic'
              ? [
                  {
                    name: 'late-bound-ingress',
                    resolve: (hostname: string) => hostname === 'ingress.test',
                    host: ingress,
                  },
                ]
              : [],
          trustForwardedHost: { mode: 'never' },
          corsAdditions: [],
        }),
        createInfra: () => ({}),
      });
      const sharedEnv = {};
      const first: Promise<unknown>[] = [];
      const second: Promise<unknown>[] = [];
      const [a, b] = await Promise.all([
        scopedWorker.fetch(new Request('https://ingress.test/a'), sharedEnv, {
          ...context,
          waitUntil: (operation) => {
            first.push(operation);
          },
        }),
        scopedWorker.fetch(new Request('https://ingress.test/b'), sharedEnv, {
          ...context,
          waitUntil: (operation) => {
            second.push(operation);
          },
        }),
      ]);
      expect(a.status).toBe(202);
      expect(b.status).toBe(202);
      expect(a.headers.get('cache-control')).toContain('no-store');
      expect(await Promise.all(first)).toEqual(['/a']);
      expect(await Promise.all(second)).toEqual(['/b']);
      const reserved = await scopedWorker.fetch(
        new Request('https://ingress.test/reserved'),
        sharedEnv,
        context,
      );
      expect(reserved.status).toBe(404);
      expect(await reserved.text()).toBe('Reserved');
      const child = await scopedWorker.fetch(
        new Request('https://ingress.test/reserved/media'),
        sharedEnv,
        context,
      );
      expect(child.status).toBe(426);
      expect(await child.text()).toBe('Exact child');
      const unknown = await scopedWorker.fetch(
        new Request('https://unknown.test/a'),
        sharedEnv,
        context,
      );
      expect(unknown.status).toBe(404);
    },
  );
  test('serves SSR markup with hydration metadata and client assets', async () => {
    const page = await worker.fetch(request('/'), env, context);
    const html = await page.text();
    expect(page.status).toBe(200);
    expect(html).toContain('<!DOCTYPE html>');
    expect(html).toContain('Cloudflare SSR');
    expect(html).toContain('name="description"');
    expect(html).toContain('src="/assets/app.abc123.js"');

    const asset = await worker.fetch(
      request('/assets/app.abc123.js'),
      env,
      context,
    );
    expect(asset.status).toBe(200);
    expect(await asset.text()).toBe('globalThis.fixture=true;');
  });

  test('dispatches APIs, redirects, not-found, and error responses', async () => {
    const api = await worker.fetch(request('/api/health'), env, context);
    expect(api.status).toBe(200);
    expect(await api.json<unknown>()).toEqual({
      type: 'Ok',
      statusCode: 200,
      value: { ok: true },
    });

    const redirect = await worker.fetch(request('/redirect'), env, context);
    expect(redirect.status).toBe(302);
    expect(redirect.headers.get('location')).toBe('https://fixture.test/');

    expect(
      (
        await worker.fetch(
          new Request('https://unknown.test/missing'),
          env,
          context,
        )
      ).status,
    ).toBe(404);
    expect((await worker.fetch(request('/error'), env, context)).status).toBe(
      500,
    );
  });
  test('builds the host graph from the runtime environment', async () => {
    let observedEnv: object | undefined;
    const envBuiltWorker = createCloudflareWorker({
      createHosts: (runtimeEnv) => {
        observedEnv = runtimeEnv;
        return hosts;
      },
      createInfra: () => ({}),
      getAssets: () => assets,
    });
    const runtimeEnv = { hostConfiguration: 'fixture' };

    const response = await envBuiltWorker.fetch(
      request('/api/health'),
      runtimeEnv,
      context,
    );
    expect(response.status).toBe(200);
    expect(observedEnv).toBe(runtimeEnv);
  });

  test('bundles for the Worker-compatible browser target', async () => {
    const result = await Bun.build({
      entrypoints: [`${import.meta.dir}/index.ts`],
      target: 'browser',
      conditions: ['workerd', 'worker'],
      minify: true,
    });
    expect(result.success).toBe(true);
    expect(result.logs).toEqual([]);
    expect(result.outputs).toHaveLength(1);
  });
});
