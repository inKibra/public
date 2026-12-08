import { afterAll, describe, expect, test } from 'bun:test';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import {
  createRouterTestExecutionContext,
  createTestExecutionContext,
} from './router-test-support';
import { fetchStaticSiteSitemap, handleStaticSiteRequest } from './static-site';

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
    if (url.pathname === '/index.md' || url.pathname === '/pricing.md') {
      return new Response(`# markdown:${url.pathname}`, {
        headers: { 'Content-Type': 'application/octet-stream' },
      });
    }
    if (url.pathname === '/sitemap.xml') {
      return new Response('<urlset>static</urlset>', {
        headers: { 'Content-Type': 'application/xml' },
      });
    }
    if (url.pathname.endsWith('.md')) {
      return new Response('nope', { status: 404 });
    }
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

describe('staticSite pages for agents', () => {
  test('Accept: text/markdown gets the page’s published Markdown copy', async () => {
    for (const [path, file] of [
      ['/', '/index.md'],
      ['/pricing', '/pricing.md'],
    ] as const) {
      requestedStaticPaths.length = 0;
      const response = await handleStaticSiteRequest(
        new Request(`https://site.example${path}`, {
          headers: { accept: 'text/markdown' },
        }),
        {},
        createTestExecutionContext(),
        createConfig(),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(
        'text/markdown; charset=utf-8',
      );
      expect(response.headers.get('vary')).toBe('Accept');
      expect(response.headers.get('link')).toBe(
        `<https://site.example${path}>; rel="canonical"`,
      );
      expect(await response.text()).toBe(`# markdown:${file}`);
      expect(requestedStaticPaths).toEqual([file]);
    }
  });

  test('a page without a Markdown copy, or a browser, gets the HTML', async () => {
    const noCopy = await handleStaticSiteRequest(
      new Request('https://site.example/technology', {
        headers: { accept: 'text/markdown' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );
    expect(await noCopy.text()).toBe('<html>pages:shell</html>');
    const browser = await handleStaticSiteRequest(
      new Request('https://site.example/', {
        headers: { accept: 'text/html,*/*;q=0.8' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );
    expect(await browser.text()).toBe('<html>pages:shell</html>');
  });

  test('fetchStaticSiteSitemap returns the site’s own sitemap', async () => {
    const response = await fetchStaticSiteSitemap(
      new Request('https://site.example/sitemap.xml'),
      createConfig(),
    );
    expect(await response?.text()).toBe('<urlset>static</urlset>');
  });
});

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

  test('SPA fallback mismatch for an unclaimed asset path returns 404', async () => {
    requestedStaticPaths.length = 0;
    const response = await handleStaticSiteRequest(
      new Request('https://spa-no-rule.example/spa-unclaimed.js', {
        headers: { accept: '*/*' },
      }),
      {},
      createTestExecutionContext(),
      createConfig(),
    );

    expect(response.status).toBe(404);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('Not Found');
    expect(requestedStaticPaths).toEqual(['/spa-unclaimed.js']);
  });

  test('an unclaimed page path asked for with Accept */* gets the static page, not a 404', async () => {
    // curl, link unfurlers and agents send */*: tonetempo.com/ answered them
    // 404 while browsers got the page.
    for (const path of ['/', '/pricing', '/spa-unclaimed']) {
      requestedStaticPaths.length = 0;
      const response = await handleStaticSiteRequest(
        new Request(`https://spa-no-rule.example${path}`, {
          headers: { accept: '*/*' },
        }),
        {},
        createTestExecutionContext(),
        createConfig(),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('<html>pages:shell</html>');
      expect(requestedStaticPaths).toEqual([path]);
    }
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
