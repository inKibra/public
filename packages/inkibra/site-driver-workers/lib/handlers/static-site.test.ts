import { afterAll, describe, expect, test } from 'bun:test';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import {
  createRouterTestExecutionContext,
  createTestExecutionContext,
} from './router-test-support';
import { handleStaticSiteRequest } from './static-site';

/**
 * Per-host fallthrough scenarios that Miniflare cannot exercise (its
 * dispatchFetch rewrites the URL host to 127.0.0.1): the handler is driven
 * directly with a manifest served by the config origin (no discovery KV, so
 * every consult fetches the origin manifest for the REQUEST host).
 */

const requestedStaticPaths: string[] = [];

const staticOrigin = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    requestedStaticPaths.push(url.pathname);
    if (url.pathname === '/pages-404') {
      return new Response('pages:original-404', {
        status: 404,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'x-pages-result': 'original-404',
        },
      });
    }
    // Pages-style SPA fallback: 200 HTML shell for everything else.
    return new Response('<html>pages:shell</html>', {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
});

const manifestOrigin = Bun.serve({
  port: 0,
  fetch(request) {
    const url = new URL(request.url);
    if (
      request.headers.get('x-forwarded-host') === 'manifest-failure.example'
    ) {
      return new Response('manifest unavailable', { status: 503 });
    }
    if (url.pathname === '/.well-known/site-driver.json') {
      // The rules claim ONLY /tt/* — nothing the tests request below.
      return Response.json(
        {
          deploymentId: 'unit-static-site',
          publicRouteRules: [{ pattern: '/tt/*', routeClass: 'public-ssr' }],
        },
        { headers: { 'Cache-Control': 'public, max-age=60' } },
      );
    }
    return new Response(`ssr:${url.pathname}`, {
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  },
});

afterAll(() => {
  staticOrigin.stop(true);
  manifestOrigin.stop(true);
});

function createConfig(): SiteDriverConfig {
  return {
    configVersion: 'static-site-unit',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'staticSite',
      },
    ],
    origin: `http://127.0.0.1:${manifestOrigin.port}`,
    staticSiteOrigin: `http://127.0.0.1:${staticOrigin.port}`,
    // No discoveryKv binding: getSiteManifest fetches the origin directly.
    bindings: {},
  };
}

describe('staticSite manifest-gated fallthrough (per-host unit)', () => {
  test('SPA fallback mismatch with manifest lookup failure returns an uncacheable 404', async () => {
    requestedStaticPaths.length = 0;
    const response = await handleStaticSiteRequest(
      new Request('https://manifest-failure.example/missing.js', {
        headers: { accept: '*/*' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).toBe('Not Found');
    expect(body).not.toContain('pages:shell');
    expect(requestedStaticPaths).toEqual(['/missing.js']);
  });

  test('SPA fallback mismatch without a matching public route rule returns 404', async () => {
    requestedStaticPaths.length = 0;
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/spa-unclaimed', {
        headers: { accept: '*/*' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('Not Found');
    expect(requestedStaticPaths).toEqual(['/spa-unclaimed']);
  });

  test('SPA shell for a CLAIMED non-HTML request falls through to the router', async () => {
    requestedStaticPaths.length = 0;
    const config = createConfig();
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/tt/loader.js', {
        headers: { accept: '*/*' },
      }),
      {},
      // Fallthrough reaches `ctx.exports.CachedRouter` (router.ts:49), so the
      // cache-eligible dispatch path needs the wired loopback — the minimal
      // double would silently exercise the no-binding fallback instead.
      createRouterTestExecutionContext({ env: {}, config }),
      config,
    );
    expect(response.status).toBe(200);
    // The router lane renders from the config origin, not the Pages shell.
    expect(await response.text()).toContain('ssr:/tt/loader.js');
    expect(requestedStaticPaths).toEqual(['/tt/loader.js']);
  });

  test('Accept with text/html;q=0 EXPLICITLY rejects HTML — claimed path falls through', async () => {
    requestedStaticPaths.length = 0;
    const config = createConfig();
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/tt/data.json', {
        headers: { accept: 'application/json, text/html;q=0' },
      }),
      {},
      createRouterTestExecutionContext({ env: {}, config }),
      config,
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ssr:/tt/data.json');
    expect(requestedStaticPaths).toEqual(['/tt/data.json']);
  });

  test('Accept media types are case-insensitive — TEXT/HTML counts as a document navigation', async () => {
    requestedStaticPaths.length = 0;
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/tt/page', {
        headers: { accept: 'TEXT/HTML' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );
    // Document navigation: the Pages shell stands even for a claimed path.
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<html>pages:shell</html>');
    expect(requestedStaticPaths).toEqual(['/tt/page']);
  });

  test('genuine Pages 404 passes through unchanged without authorization', async () => {
    requestedStaticPaths.length = 0;
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/pages-404', {
        headers: { accept: '*/*' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('x-pages-result')).toBe('original-404');
    expect(response.headers.get('cache-control')).toBeNull();
    expect(await response.text()).toBe('pages:original-404');
    expect(requestedStaticPaths).toEqual(['/pages-404']);
  });
});
