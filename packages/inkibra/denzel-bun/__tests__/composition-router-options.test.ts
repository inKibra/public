/**
 * Router-option semantics ported from the deleted legacy
 * create-router.integration suite (Phase 7): these behaviors survive the
 * config-router deletion because they belong to the host-graph router and
 * its shared policy helpers, not to the legacy matching machinery.
 */
import { describe, expect, test } from 'bun:test';
import { createRouter, defineHost, defineHosts, mount } from '../lib/index';
import type { RootRedirect } from '@inkibra/router-runtime';
import { healthCheck, hsts } from '@inkibra/router-runtime';

const HOST = 'options.test';

function buildGraph() {
  return defineHosts({
    hosts: {
      [HOST]: defineHost({
        assets: {
          'cookie.json': () =>
            new Response('{"ok":true}', {
              headers: {
                'Content-Type': 'application/json',
                'Set-Cookie': 'sneaky=1; Path=/',
              },
            }),
        },
        mounts: {
          '/doc': mount.document({
            contentType: 'text/plain',
            body: () => 'doc-body',
          }),
        },
      }),
    },
    trustForwardedHost: { mode: 'never' },
  });
}

describe('host router options (ported from the legacy integration suite)', () => {
  test('uses the custom notFoundHandler when no mount serves the path', async () => {
    const router = createRouter(buildGraph(), undefined, {
      notFoundHandler: () =>
        new Response('custom-miss', { status: 404, statusText: 'Custom' }),
    });
    const response = await router.fetch(new Request(`https://${HOST}/nowhere`));
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('custom-miss');
    // Router-owned misses stay private regardless of the custom body.
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    await router.shutdown();
  });

  test('strips cookies from domain-asset responses and keeps them public', async () => {
    const router = createRouter(buildGraph(), undefined);
    const response = await router.fetch(
      new Request(`https://${HOST}/cookie.json`),
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Set-Cookie')).toBeNull();
    expect(response.headers.get('Cache-Control')).toContain('public');
    await router.shutdown();
  });

  test('applies router modules to health checks and normal responses', async () => {
    const router = createRouter(buildGraph(), undefined, {
      modules: [hsts(), healthCheck('/health-check', /probe\//)],
    });
    const health = await router.fetch(
      new Request(`https://${HOST}/health-check`, {
        headers: { 'User-Agent': 'probe/1.0' },
      }),
    );
    expect(health.status).toBe(200);
    expect(health.headers.get('Strict-Transport-Security')).not.toBeNull();
    const doc = await router.fetch(new Request(`https://${HOST}/doc`));
    expect(doc.status).toBe(200);
    expect(doc.headers.get('Strict-Transport-Security')).not.toBeNull();
    await router.shutdown();
  });

  test('applies rootRedirects before mounts and marks them private', async () => {
    const redirects: readonly RootRedirect[] = [
      { domain: HOST, basePath: '/doc' },
    ];
    const router = createRouter(buildGraph(), undefined, {
      rootRedirects: redirects,
    });
    const response = await router.fetch(new Request(`https://${HOST}/`));
    expect(response.status).toBe(302);
    expect(response.headers.get('Location')).toBe('/doc');
    expect(response.headers.get('Cache-Control')).toContain('no-store');
    await router.shutdown();
  });
  test('authorizes exact resources before resource, asset, and mount dispatch', async () => {
    const authorizedPaths: string[] = [];
    const router = createRouter(buildGraph(), undefined, {
      authorizeRequest: (request) => {
        const pathname = new URL(request.url).pathname;
        authorizedPaths.push(pathname);
        return pathname === '/blocked' || pathname === '/cookie.json'
          ? new Response('forbidden', { status: 403 })
          : undefined;
      },
      resources: {
        '/resource': ({ request }) =>
          new Response(`${request.method} ${new URL(request.url).pathname}`),
        '/blocked': () => new Response('resource leaked'),
      },
    });

    const resource = await router.fetch(
      new Request(`https://${HOST}/resource`, { method: 'POST' }),
    );
    expect(resource.status).toBe(200);
    expect(await resource.text()).toBe('POST /resource');

    const blockedResource = await router.fetch(
      new Request(`https://${HOST}/blocked`),
    );
    expect(blockedResource.status).toBe(403);
    expect(await blockedResource.text()).toBe('forbidden');

    const blockedAsset = await router.fetch(
      new Request(`https://${HOST}/cookie.json`),
    );
    expect(blockedAsset.status).toBe(403);
    expect(await blockedAsset.text()).toBe('forbidden');
    expect(authorizedPaths).toEqual(['/resource', '/blocked', '/cookie.json']);
    await router.shutdown();
  });
});
