import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { MimeType } from '@inkibra/api-base/constants/mime-type';
import {
  type RemoteBinaryLocatorRequest,
  RemoteBinaryLocatorUtil,
} from '@inkibra/api-base/constants/remote-binary-locator';
import {
  applyEdgePolicyHeaders,
  applyPagePresentationHeaders,
  createSiteDriverOgImagePath,
  createSiteDriverPdfPath,
  EDGE_POLICY_HEADER,
  parseEdgePolicyHeader,
  parseSiteDriverConfig,
  type SiteDriverConfig,
  type SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import {
  encodeSiteDriverConfigBinding,
  SITE_DRIVER_CONFIG_BINDING_NAME,
} from '@inkibra/site-driver-core/deploy-compile';
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import {
  createPagePresentationRecord,
  getPagePresentationRecord,
  putPagePresentationRecord,
} from './lib/discovery-registry';
import { handleSiteDriverRequest } from './lib/handle-site-driver-request';
import { createOgImageObjectKey } from './lib/handlers/og';
import { handleRouterRequest } from './lib/handlers/router';
import {
  createRouterTestExecutionContext,
  createTestExecutionContext,
} from './lib/handlers/router-test-support';

// The date the site-driver Worker deploys with (deployments/02-inkibra-web,
// `applyContext.compatibilityDate`): its runtime includes WeakRef and
// FinalizationRegistry, which the bundled schema validator uses.
const SITE_DRIVER_COMPATIBILITY_DATE = '2026-07-21';

let originServer: Bun.Server<undefined>;
// A reachable "foreign origin" the redirect trap points at. Serving real OG
// template HTML makes the redirect tests ungameable: without the fail-closed
// guard, following the 30x would fetch this foreign template and change the
// outcome (leaked render / persisted record) instead of failing closed.
let foreignOriginServer: Bun.Server<undefined>;
let staticSiteOriginServer: Bun.Server<undefined>;
let staticSiteMf: Miniflare;
let staticSiteOriginRequests: string[] = [];
let originPageRequests: string[] = [];
let mf: Miniflare;
let workerCode: string;
const PRIVATE_CACHE_CONTROL = 'no-store';
const EXPECTED_OG_CACHE_CONTROL = PRIVATE_CACHE_CONTROL;

function createWorkerConfigBinding(
  config: SiteDriverConfig,
): Record<typeof SITE_DRIVER_CONFIG_BINDING_NAME, string> {
  return {
    [SITE_DRIVER_CONFIG_BINDING_NAME]: encodeSiteDriverConfigBinding(
      JSON.stringify(config),
    ),
  };
}

type ResponseWithReadableHeaders = {
  headers: {
    get(name: string): string | null;
  };
};

function expectPrivateNoStoreEdgePolicy(
  response: ResponseWithReadableHeaders,
): void {
  expect(response.headers.get('Cache-Control')).toBe(PRIVATE_CACHE_CONTROL);
  const edgePolicy = parseEdgePolicyHeader(
    response.headers.get(EDGE_POLICY_HEADER),
  );
  expect(edgePolicy?.routeClass).toBe('private');
}

function toBase64Url(value: Uint8Array | string): string {
  const bytes =
    typeof value === 'string' ? new TextEncoder().encode(value) : value;
  return Buffer.from(bytes)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function dateTimeForTest(
  value: string,
): RemoteBinaryLocatorRequest<string>['date'] {
  expect(new Date(value).toISOString()).toBe(value);
  return value as RemoteBinaryLocatorRequest<string>['date'];
}
async function signLocatorForTest(args: {
  locatorRequest: ReturnType<typeof RemoteBinaryLocatorUtil.createRequest>;
  issuer: string;
  secret: string;
  expiresInSeconds?: number;
}): Promise<string> {
  const nowSeconds = Math.floor(Date.now() / 1000);
  const header = toBase64Url(JSON.stringify({ alg: 'HS512', typ: 'JWT' }));
  const payload = toBase64Url(
    JSON.stringify({
      iss: args.issuer,
      sub: args.locatorRequest.id,
      aud: [args.issuer],
      jti: `test-${args.locatorRequest.id}`,
      iat: nowSeconds,
      exp: nowSeconds + (args.expiresInSeconds ?? 3600),
      payload: { request: args.locatorRequest },
    }),
  );
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(args.secret),
    { name: 'HMAC', hash: 'SHA-512' },
    false,
    ['sign'],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign(
      'HMAC',
      key,
      new TextEncoder().encode(`${header}.${payload}`),
    ),
  );
  return `${header}.${payload}.${toBase64Url(signature)}`;
}

function expectStubRendererRequestBody(
  body: string,
  canonicalUrl: string,
): void {
  const prefix = `png:${canonicalUrl}:`;
  expect(body.startsWith(prefix)).toBe(true);
  const renderRequest = JSON.parse(body.slice(prefix.length)) as unknown;

  expect(renderRequest).toHaveProperty('url', canonicalUrl);
  expect(renderRequest).not.toHaveProperty('html');
  expect(body).not.toContain('<template data-og-template>');
  expect(body).not.toContain('<div>OG ');
}

const SITE_MANIFEST: SiteDriverSiteManifest = {
  deploymentId: 'gen-1',
  siteName: 'Example',
  siteDescription: 'Test site',
  publicRouteRules: [{ pattern: '/*', routeClass: 'public-ssr' }],
  feeds: [
    {
      key: 'main',
      path: '/feed-main.xml',
      format: 'rss',
      title: 'Example Feed',
      description: 'Latest posts',
    },
  ],
};

async function putPresentationRecordForTest(args: {
  canonicalUrl: string;
  deploymentId: string;
  title: string;
  publishedTime?: string;
}) {
  const canonicalPage = new URL(args.canonicalUrl);
  const kv = (await mf.getKVNamespace(
    'SITE_DRIVER_DISCOVERY',
  )) as unknown as Parameters<typeof putPagePresentationRecord>[0];
  const sitemap = args.publishedTime
    ? { include: true, lastModified: args.publishedTime }
    : { include: true };
  const record = createPagePresentationRecord({
    deploymentId: args.deploymentId,
    host: canonicalPage.hostname,
    path: canonicalPage.pathname,
    canonicalUrl: args.canonicalUrl,
    presentation: {
      title: args.title,
      canonicalUrl: args.canonicalUrl,
      og: { hasTemplate: true },
      sitemap,
      feeds: [
        {
          key: 'main',
          entryId: `page:${canonicalPage.pathname}`,
          publishedTime: args.publishedTime ?? '2026-04-10T12:00:00.000Z',
        },
      ],
    },
  });
  await putPagePresentationRecord(kv, record);
  return { kv, record };
}

async function seedPreviouslyPublicOgArtifact(args: {
  canonicalUrl: string;
  cachedBody: string;
  deploymentId?: string;
  title?: string;
}) {
  const deploymentId = args.deploymentId ?? SITE_MANIFEST.deploymentId;
  const { kv, record } = await putPresentationRecordForTest({
    canonicalUrl: args.canonicalUrl,
    deploymentId,
    title: args.title ?? 'Previously Public',
  });
  const canonicalPage = new URL(args.canonicalUrl);
  const bucket = await mf.getR2Bucket('SITE_ASSET_BUCKET');
  const objectKey = createOgImageObjectKey(
    canonicalPage.hostname,
    args.canonicalUrl,
    deploymentId,
  );
  await bucket.put(objectKey, args.cachedBody, {
    httpMetadata: { contentType: 'image/png' },
  });
  return { bucket, kv, objectKey, record };
}

beforeAll(async () => {
  // Single origin that answers everything the worker proxies to it. The
  // origin reads X-Forwarded-Host to decide tenant context (in these tests
  // every request uses the same tenant, so we just echo).
  // Foreign origin: answers any path with valid OG template HTML and a
  // presentation header advertising a cross-host canonical. If self-heal ever
  // followed a redirect here, it would extract/persist this foreign content.
  foreignOriginServer = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const headers = new Headers({ 'Content-Type': 'text/html' });
      applyPagePresentationHeaders(headers, {
        title: `FOREIGN ${url.pathname}`,
        canonicalUrl: `https://foreign.example.com${url.pathname}`,
        og: { hasTemplate: true },
        sitemap: { include: true },
      });
      applyEdgePolicyHeaders(headers, {
        routeClass: 'public-ssr',
        canonicalKey: `page:${url.pathname}`,
        discoverability: { sitemap: true, feed: false, og: true },
      });
      return new Response(
        `<html><body><template data-og-template><div>FOREIGN OG ${url.pathname}</div></template>foreign</body></html>`,
        { headers },
      );
    },
  });

  originServer = Bun.serve({
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const forwardedHost = request.headers.get('X-Forwarded-Host');

      if (url.pathname === '/.well-known/site-driver.json') {
        return new Response(JSON.stringify(SITE_MANIFEST), {
          headers: {
            'Content-Type': 'application/json',
            'Cache-Control': 'public, max-age=60, stale-while-revalidate=240',
          },
        });
      }

      // Redirect trap: origin answers any `/redirect-trap*` path with a 30x
      // whose absolute Location points at the reachable FOREIGN origin above.
      // Following it (the pre-fix behavior) would fetch foreign OG template
      // HTML; the fail-closed guard must instead abort self-heal.
      if (url.pathname.startsWith('/redirect-trap')) {
        return new Response(null, {
          status: 302,
          headers: {
            Location: `http://localhost:${foreignOriginServer.port}/leaked`,
          },
        });
      }

      if (url.pathname.startsWith('/api/')) {
        return Response.json({ route: url.pathname, ok: true });
      }

      const pathAndQuery = `${url.pathname}${url.search}`;
      originPageRequests.push(pathAndQuery);
      if (url.pathname.startsWith('/public-looking-error/')) {
        const status = url.pathname.endsWith('/not-found') ? 404 : 500;
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        applyPagePresentationHeaders(headers, {
          title: `Public Looking Error ${status}`,
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
          feeds: [
            {
              key: 'main',
              entryId: `page:${url.pathname}`,
              publishedTime: '2026-04-10T12:00:00Z',
              visibility: 'public',
            },
          ],
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: true, og: true },
        });
        return new Response(`public-looking-error:${status}`, {
          status,
          headers,
        });
      }

      if (url.pathname === '/og-current-private-no-store-cached') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': PRIVATE_CACHE_CONTROL,
        });
        applyPagePresentationHeaders(headers, {
          title: 'Current Private No Store',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: false },
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'private',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: false, feed: false, og: false },
        });
        return new Response(
          `<html><body>private-no-store:${url.pathname}</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/og-current-missing-edge-policy-cached') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        applyPagePresentationHeaders(headers, {
          title: 'Current Missing Edge Policy',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
        });
        return new Response(
          `<html><body>missing-edge-policy:${url.pathname}</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/og-current-malformed-edge-policy-cached') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        headers.set(EDGE_POLICY_HEADER, 'not-base64-json');
        applyPagePresentationHeaders(headers, {
          title: 'Current Malformed Edge Policy',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
        });
        return new Response(
          `<html><body>malformed-edge-policy:${url.pathname}</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/og-current-missing-cache-control-cached') {
        const headers = new Headers({ 'Content-Type': 'text/html' });
        applyPagePresentationHeaders(headers, {
          title: 'Current Missing Cache Control',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: false, og: true },
        });
        return new Response(
          `<html><body>missing-cache-control:${url.pathname}</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/og-current-malformed-cache-control-cached') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=999',
        });
        applyPagePresentationHeaders(headers, {
          title: 'Current Malformed Cache Control',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: false, og: true },
        });
        return new Response(
          `<html><body>malformed-cache-control:${url.pathname}</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/og-generation-old-cache-hit') {
        return new Response(
          `<html><body>old-generation-no-current-origin:${url.pathname}</body></html>`,
          {
            headers: {
              'Content-Type': 'text/html',
              'Cache-Control': PRIVATE_CACHE_CONTROL,
            },
          },
        );
      }

      if (url.pathname === '/og-generation-current-cache-hit') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        applyPagePresentationHeaders(headers, {
          title: 'Current Generation Cached OG',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true },
          feeds: [
            {
              key: 'main',
              entryId: `page:${url.pathname}`,
              publishedTime: '2026-04-10T12:00:00Z',
              visibility: 'public',
            },
          ],
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: true, og: true },
        });
        return new Response(
          `<html><body><template data-og-template><div>OG ${url.pathname}</div></template>current-generation</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/generation-b-discovery-record') {
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        applyPagePresentationHeaders(headers, {
          title: 'Generation B Discovery Record',
          canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
          og: { hasTemplate: true },
          sitemap: { include: true, lastModified: '2026-04-10T12:00:00.000Z' },
          feeds: [
            {
              key: 'main',
              entryId: `page:${url.pathname}`,
              publishedTime: '2026-04-10T12:00:00.000Z',
              title: 'Generation B Discovery Record',
              visibility: 'public',
            },
          ],
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: true, og: true },
        });
        return new Response(
          `<html><body><template data-og-template><div>OG ${url.pathname}</div></template>generation-b</body></html>`,
          { headers },
        );
      }

      if (url.pathname === '/pdf-template') {
        if (request.headers.get('X-Inkibra-Pdf-Render') !== 'pdf-secret') {
          return new Response('Unauthorized', { status: 401 });
        }
        const canonicalUrl = `https://${forwardedHost ?? url.hostname}${url.pathname}${url.search}`;
        const headers = new Headers({
          'Content-Type': 'text/html',
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
        });
        applyPagePresentationHeaders(headers, {
          title: 'Field Guide — Edition One',
          canonicalUrl,
          pdf: { hasTemplate: true },
          sitemap: { include: false },
        });
        applyEdgePolicyHeaders(headers, {
          routeClass: 'public-ssr',
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: false, feed: false, og: false },
        });
        return new Response(
          '<html><body><template data-pdf-template><article>Field guide</article></template>preview</body></html>',
          { headers },
        );
      }

      const headers = new Headers({
        'Content-Type': 'text/html',
        'Cache-Control': 'public, max-age=60, stale-while-revalidate=300',
      });
      applyPagePresentationHeaders(headers, {
        title: `SSR ${url.pathname}`,
        canonicalUrl: `https://${forwardedHost ?? url.hostname}${url.pathname}`,
        og: { hasTemplate: true },
        sitemap: { include: true },
        feeds: [
          {
            key: 'main',
            entryId: `page:${url.pathname}`,
            publishedTime: '2026-04-10T12:00:00Z',
          },
        ],
      });
      applyEdgePolicyHeaders(headers, {
        routeClass: 'public-ssr',
        canonicalKey: `page:${url.pathname}`,
        discoverability: { sitemap: true, feed: true, og: true },
      });

      return new Response(
        `<html><body><template data-og-template><div>OG ${url.pathname}</div></template>ssr:${url.pathname}</body></html>`,
        { headers },
      );
    },
  });

  staticSiteOriginServer = Bun.serve({
    fetch(request) {
      const url = new URL(request.url);
      const pathAndQuery = `${url.pathname}${url.search}`;
      staticSiteOriginRequests.push(pathAndQuery);
      if (url.pathname.startsWith('/missing')) {
        return new Response('pages:missing', { status: 404 });
      }
      // Pages-project SPA fallback: unknown paths get the index shell with
      // 200 text/html (real Pages never 404s) — the fallthrough must key on
      // the content-type/Accept mismatch, not the status.
      if (url.pathname.startsWith('/spa')) {
        return new Response('<html>pages:shell</html>', {
          headers: { 'Content-Type': 'text/html; charset=utf-8' },
        });
      }
      return new Response(`static:${pathAndQuery}`, {
        headers: {
          'Content-Type': 'text/plain',
          'X-Origin-Name': 'static-site',
          'X-Static-Origin-Path': pathAndQuery,
        },
      });
    },
  });

  const config: SiteDriverConfig = {
    configVersion: 'test',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/media/*',
        handler: 'cdn',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/dist/*',
        handler: 'siteAssets',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/manifest-*',
        handler: 'siteAssets',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'router',
      },
    ],
    origin: `http://127.0.0.1:${originServer.port}`,
    bindings: {
      discoveryKv: 'SITE_DRIVER_DISCOVERY',
      renderedArtifactBucket: 'SITE_ASSET_BUCKET',
      siteAssetBucket: 'SITE_ASSET_BUCKET',
      blobBucketMap: { media: 'BLOB_BUCKET' },
    },
  };

  const buildResult = await Bun.build({
    entrypoints: ['./worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    packages: 'bundle',
    minify: false,
    // `cloudflare:workers` is provided by the real Workers runtime
    // (workerd, via Miniflare below) — never resolvable by Bun's bundler.
    external: ['cloudflare:workers'],
    plugins: [loadSchemasPlugin],
  });
  if (!buildResult.success || buildResult.outputs.length === 0) {
    throw new Error('Failed to bundle site-driver worker for Miniflare');
  }

  const [workerOutput] = buildResult.outputs;
  if (!workerOutput) {
    throw new Error('Expected bundled site-driver worker output');
  }

  workerCode = await workerOutput.text();

  mf = new Miniflare({
    modules: true,
    script: workerCode,
    bindings: {
      ...createWorkerConfigBinding(config),
      SITE_DRIVER_OG_RENDER_MODE: 'stub',
      SITE_DRIVER_PDF_RENDER_MODE: 'stub',
      SITE_DRIVER_PDF_RENDER_TOKEN: 'pdf-secret',
      CDN_SIGNATURE_SECRET: 'secret',
      CDN_SIGNATURE_ISSUER: 'issuer',
    },
    kvNamespaces: ['SITE_DRIVER_DISCOVERY'],
    r2Buckets: ['SITE_ASSET_BUCKET', 'BLOB_BUCKET'],
    compatibilityDate: SITE_DRIVER_COMPATIBILITY_DATE,
  });

  const staticSiteConfig: SiteDriverConfig = {
    configVersion: 'test-static-site',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/tt/*',
        handler: 'router',
      },
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'staticSite',
      },
    ],
    origin: `http://127.0.0.1:${originServer.port}`,
    staticSiteOrigin: `http://127.0.0.1:${staticSiteOriginServer.port}`,
    bindings: {
      discoveryKv: 'STATIC_SITE_DISCOVERY',
      renderedArtifactBucket: 'STATIC_SITE_OG_IMAGE_BUCKET',
    },
  };
  staticSiteMf = new Miniflare({
    modules: true,
    script: workerCode,
    bindings: {
      ...createWorkerConfigBinding(staticSiteConfig),
      SITE_DRIVER_OG_RENDER_MODE: 'stub',
      CDN_SIGNATURE_SECRET: 'secret',
      CDN_SIGNATURE_ISSUER: 'issuer',
    },
    kvNamespaces: ['STATIC_SITE_DISCOVERY'],
    r2Buckets: ['STATIC_SITE_OG_IMAGE_BUCKET'],
    compatibilityDate: SITE_DRIVER_COMPATIBILITY_DATE,
  });

  // Site-asset bucket keyed by host (127.0.0.1).
  const siteAssetBucket = await mf.getR2Bucket('SITE_ASSET_BUCKET');
  await siteAssetBucket.put(
    '127.0.0.1/dist/app.js',
    'console.log("site-driver");',
    {
      httpMetadata: { contentType: 'text/javascript' },
    },
  );
  // Publishers stamp Cache-Control at upload (per-publisher table gate);
  // the stamped object is the REAL fleet shape post-Phase 8.
  await siteAssetBucket.put(
    '127.0.0.1/dist/app.te9krpec.js',
    'console.log("hashed-site-driver");',
    {
      httpMetadata: {
        contentType: 'text/javascript',
        cacheControl: 'public, max-age=31536000, immutable',
      },
    },
  );
  await siteAssetBucket.put(
    '127.0.0.1/dist/example.com/favicon.ico',
    'favicon-site-driver',
    {
      httpMetadata: { contentType: 'image/x-icon' },
    },
  );
  await siteAssetBucket.put(
    '127.0.0.1/dist/app.template.js',
    'console.log("template-site-driver");',
    {
      httpMetadata: { contentType: 'text/javascript' },
    },
  );
  await siteAssetBucket.put(
    '127.0.0.1/manifest-v1.json',
    JSON.stringify({ version: 'v1' }),
    { httpMetadata: { contentType: 'application/json' } },
  );

  const mediaBucket = await mf.getR2Bucket('BLOB_BUCKET');
  await mediaBucket.put(
    'images/public/blog/system/2025/10/18/file.png',
    'pngdata',
    { httpMetadata: { contentType: 'image/png' } },
  );
  await mediaBucket.put(
    'media/private/nkconstructattachment/system/2025/10/18/private-file.txt',
    'secretdata',
    { httpMetadata: { contentType: 'text/plain' } },
  );
});

afterAll(async () => {
  await staticSiteMf.dispose();
  await mf.dispose();
  await originServer.stop(true);
  await foreignOriginServer.stop(true);
  await staticSiteOriginServer.stop(true);
});

describe('site-driver worker', () => {
  test('serves public CDN objects through configured blob routes', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/media/images/public/blog/system/2025/10/18/file.png',
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('pngdata');
    expect(response.headers.get('Content-Type')).toBe('image/png');
  });

  test('serves single byte ranges without downloading the full CDN object', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/media/images/public/blog/system/2025/10/18/file.png',
      { headers: { Range: 'bytes=1-3' } },
    );

    expect(response.status).toBe(206);
    expect(await response.text()).toBe('ngd');
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Length')).toBe('3');
    expect(response.headers.get('Content-Range')).toBe('bytes 1-3/7');
  });

  test('honors matching If-Range validators and ignores stale ones', async () => {
    const url =
      'https://127.0.0.1/media/images/public/blog/system/2025/10/18/file.png';
    const fullResponse = await mf.dispatchFetch(url);
    const etag = fullResponse.headers.get('ETag');
    if (!etag) throw new Error('CDN response did not include an ETag');

    const matched = await mf.dispatchFetch(url, {
      headers: { Range: 'bytes=1-3', 'If-Range': etag },
    });
    expect(matched.status).toBe(206);
    expect(await matched.text()).toBe('ngd');

    const stale = await mf.dispatchFetch(url, {
      headers: { Range: 'bytes=1-3', 'If-Range': '"stale"' },
    });
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe('pngdata');
  });

  test('ignores malformed and multipart CDN ranges', async () => {
    const url =
      'https://127.0.0.1/media/images/public/blog/system/2025/10/18/file.png';
    for (const range of ['bytes=garbage', 'bytes=0-1,3-4', 'items=0-1']) {
      const response = await mf.dispatchFetch(url, {
        headers: { Range: range },
      });
      expect(response.status).toBe(200);
      expect(await response.text()).toBe('pngdata');
    }
  });

  test('returns 416 for an unsatisfiable CDN byte range', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/media/images/public/blog/system/2025/10/18/file.png',
      { headers: { Range: 'bytes=99-' } },
    );

    expect(response.status).toBe(416);
    expect(response.headers.get('Accept-Ranges')).toBe('bytes');
    expect(response.headers.get('Content-Range')).toBe('bytes */7');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Access-Control-Allow-Methods')).toBe(
      'GET, HEAD, OPTIONS',
    );
    expect(response.headers.get('Access-Control-Expose-Headers')).toContain(
      'Content-Range',
    );
    expect(response.headers.get('ETag')).not.toBeNull();
  });

  test('serves private CDN objects with a valid signed access token', async () => {
    const locatorRequest = RemoteBinaryLocatorUtil.createRequest({
      contentType: 'nkconstructattachment',
      bucket: 'media',
      date: dateTimeForTest('2025-10-18T00:00:00.000Z'),
      ownerId: 'system',
      privacyLevel: 'private',
      contentMimeType: MimeType.TEXT_PLAIN,
      contentHash: 'hash-private',
      mediaType: 'media',
    });
    const mediaBucket = await mf.getR2Bucket('BLOB_BUCKET');
    await mediaBucket.put(
      RemoteBinaryLocatorUtil.buildStoragePathFromRequest(locatorRequest),
      'secretdata',
      { httpMetadata: { contentType: 'text/plain' } },
    );
    const accessToken = await signLocatorForTest({
      locatorRequest,
      issuer: 'issuer',
      secret: 'secret',
      expiresInSeconds: 3600,
    });

    const response = await mf.dispatchFetch(
      `https://127.0.0.1/media/${RemoteBinaryLocatorUtil.buildStoragePathFromRequest(locatorRequest)}?access_token=${accessToken}`,
    );

    expect(response.status).toBe(200);
    expect(await response.text()).toBe('secretdata');
    expect(response.headers.get('Content-Type')).toBe('text/plain');
  });

  test('serves site assets before router fallback on shared hosts', async () => {
    const response = await mf.dispatchFetch('https://127.0.0.1/dist/app.js');

    expect(response.status).toBe(200);
    expect(await response.text()).toContain('site-driver');
    expect(response.headers.get('X-Cache-Source')).toBe(
      'site-driver-site-assets',
    );
  });

  const siteAssetCacheControlCases = [
    {
      name: 'stamped content-hashed client bundle (metadata is the only immutability source)',
      path: '/dist/app.te9krpec.js',
      expectedBody: 'console.log("hashed-site-driver");',
      expectedCacheControl: 'public, max-age=31536000, immutable',
    },
    {
      name: 'unhashed favicon',
      path: '/dist/example.com/favicon.ico',
      expectedBody: 'favicon-site-driver',
      expectedCacheControl: 'public, max-age=60, stale-while-revalidate=300',
    },
    {
      name: 'UNSTAMPED all-letter 8-char segment serves the sentinel (regex fallback deleted)',
      path: '/dist/app.template.js',
      expectedBody: 'console.log("template-site-driver");',
      expectedCacheControl: 'public, max-age=60, stale-while-revalidate=300',
    },
  ] as const;

  for (const {
    name,
    path,
    expectedBody,
    expectedCacheControl,
  } of siteAssetCacheControlCases) {
    test(`sets site asset cache control for ${name}`, async () => {
      const firstResponse = await mf.dispatchFetch(`https://127.0.0.1${path}`);

      expect(firstResponse.status).toBe(200);
      expect(await firstResponse.text()).toBe(expectedBody);
      expect(firstResponse.headers.get('Cache-Control')).toBe(
        expectedCacheControl,
      );
      expect(firstResponse.headers.get('X-Cache-Storage')).toBe('r2');

      const secondResponse = await mf.dispatchFetch(`https://127.0.0.1${path}`);

      expect(secondResponse.status).toBe(200);
      expect(await secondResponse.text()).toBe(expectedBody);
      expect(secondResponse.headers.get('Cache-Control')).toBe(
        expectedCacheControl,
      );
      expect(secondResponse.headers.get('X-Cache-Storage')).toBe('edge');
    });
  }

  test('serves manifests from the site asset bucket', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/manifest-v1.json',
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version: 'v1' });
    expect(response.headers.get('X-Version')).toBe('v1');
  });

  test('routes non-asset requests to the origin with presentation propagation', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/blog/october-playlist',
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Site-Driver-Route-Class')).toBe(
      'public-ssr',
    );
    expect(response.headers.get('X-Site-Driver-Canonical-Key')).toBe(
      'page:/blog/october-playlist',
    );
    expect(response.headers.get('X-Site-Driver-Discoverability')).toBe(
      'sitemap,feed,og',
    );
    expect(response.headers.get('X-Site-Driver-Presentation-Title')).toBe(
      'SSR /blog/october-playlist',
    );
  });

  test('routes /api/* requests as api-private when configured', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/api/constructs/test/zerbly/preview',
      {
        method: 'POST',
        headers: {
          cookie: 'session=abc',
          'content-type': 'application/json',
        },
        body: JSON.stringify({ mode: 'summary' }),
      },
    );

    expect(response.headers.get('X-Site-Driver-Route-Class')).toBe('private');
    expect(await response.json()).toEqual({
      route: '/api/constructs/test/zerbly/preview',
      ok: true,
    });
  });

  test('canonicalizes public-looking origin 4xx and 5xx responses as private text errors', async () => {
    const cases = [
      { path: '/public-looking-error/not-found', status: 404 },
      { path: '/public-looking-error/server-error', status: 500 },
    ] as const;

    for (const { path, status } of cases) {
      const response = await mf.dispatchFetch(`https://127.0.0.1${path}`);
      const body = await response.text();

      expect(response.status).toBe(status);
      expect(body).toBe(`public-looking-error:${status}`);
      expectPrivateNoStoreEdgePolicy(response);
      expect(response.headers.get('Content-Type')).toBe(
        'text/plain; charset=utf-8',
      );
      expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      expect(response.headers.get('X-Site-Driver-Route-Class')).toBe('private');
      expect(response.headers.get('X-Site-Driver-Discoverability')).toBeNull();
      expect(response.headers.get('X-Site-Driver-Cache')).toBeNull();
    }
  });

  test('forwards service-token headers and strips client X-Forwarded-Host', async () => {
    const originalFetch = globalThis.fetch;
    const fetchCalls: Request[] = [];
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const request =
        input instanceof Request ? input : new Request(input, init);
      fetchCalls.push(request);
      const url = new URL(request.url);
      if (url.pathname === '/.well-known/site-driver.json') {
        return Response.json(SITE_MANIFEST, {
          headers: {
            'Cache-Control': 'public, max-age=60, stale-while-revalidate=240',
          },
        });
      }

      const headers = new Headers({ 'Content-Type': 'text/plain' });
      headers.append(
        'set-cookie',
        'CF_Authorization=origin-token; Path=/; Secure; HttpOnly',
      );
      headers.append(
        'set-cookie',
        'ctx-session-auth=%7B%22id%22%3A%22zerbly%22%7D; Path=/; HttpOnly',
      );
      return new Response('ok', { status: 200, headers });
    }) as typeof fetch;
    try {
      const config: SiteDriverConfig = {
        configVersion: 'test',
        scriptName: 'site-driver',
        routes: [
          {
            zoneName: 'example.com',
            hostPattern: '*',
            pathPattern: '/*',
            handler: 'router',
          },
        ],
        origin: 'https://origin.example.com',
        bindings: {},
      };

      const env = {
        CF_ACCESS_CLIENT_ID: 'service-client-id',
        CF_ACCESS_CLIENT_SECRET: 'service-client-secret',
      };
      const ctx = createRouterTestExecutionContext({ env, config });

      const request = new Request('https://example.com/workspace', {
        headers: { 'x-forwarded-host': 'malicious.example.com' },
      });

      const response = await handleRouterRequest(request, env, ctx, config);

      expect(fetchCalls.map((call) => new URL(call.url).pathname)).toEqual([
        '/.well-known/site-driver.json',
        '/workspace',
      ]);
      const pageFetch = fetchCalls.find(
        (call) => new URL(call.url).pathname === '/workspace',
      );
      if (!pageFetch) throw new Error('Expected worker to fetch the page');
      expect(pageFetch.headers.get('CF-Access-Client-Id')).toBe(
        'service-client-id',
      );
      expect(pageFetch.headers.get('CF-Access-Client-Secret')).toBe(
        'service-client-secret',
      );
      // X-Forwarded-Host overwritten with the request hostname, NOT the attacker value.
      expect(pageFetch.headers.get('X-Forwarded-Host')).toBe('example.com');
      expect(response.headers.get('set-cookie')).toContain('ctx-session-auth=');
      expect(response.headers.get('set-cookie')).not.toContain(
        'CF_Authorization=',
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('serves generated sitemap.xml from discovered public pages', async () => {
    await mf.dispatchFetch('https://127.0.0.1/blog/october-playlist');
    await Bun.sleep(50);

    const response = await mf.dispatchFetch('https://127.0.0.1/sitemap.xml');
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'application/xml; charset=utf-8',
    );
    expect(response.headers.get('X-Site-Driver-Artifact')).toBe('sitemap');
    expect(response.headers.get('Cache-Control')).toBe(PRIVATE_CACHE_CONTROL);
    expect(xml).toContain('<loc>https://127.0.0.1/blog/october-playlist</loc>');
  });

  test('serves rss feed from /feed-{key}.xml convention', async () => {
    await mf.dispatchFetch('https://127.0.0.1/blog/october-playlist');
    await Bun.sleep(50);

    const response = await mf.dispatchFetch('https://127.0.0.1/feed-main.xml');
    const xml = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe(
      'application/rss+xml; charset=utf-8',
    );
    expect(response.headers.get('X-Site-Driver-Artifact')).toBe('feed:main');
    expect(response.headers.get('Cache-Control')).toBe(PRIVATE_CACHE_CONTROL);
    expect(xml).toContain('<rss version="2.0"');
    expect(xml).toContain('<title>Example Feed</title>');
    expect(xml).toContain(
      '<guid isPermaLink="false">page:/blog/october-playlist</guid>',
    );
  });

  test('feed 404s when path does not match any manifest feed', async () => {
    const response = await mf.dispatchFetch(
      'https://127.0.0.1/feed-missing.xml',
    );
    expect(response.status).toBe(404);
    expectPrivateNoStoreEdgePolicy(response);
  });

  test('renders and caches declared PDF templates before router dispatch', async () => {
    const canonicalUrl = 'https://127.0.0.1/pdf-template?variant=edition-one';
    const pdfPath = createSiteDriverPdfPath(canonicalUrl);

    const firstResponse = await mf.dispatchFetch(`https://127.0.0.1${pdfPath}`);
    expect(firstResponse.status).toBe(200);
    expect(firstResponse.headers.get('Content-Type')).toBe('application/pdf');
    expect(firstResponse.headers.get('Content-Disposition')).toBe(
      'attachment; filename="field-guide-edition-one.pdf"',
    );
    expect(firstResponse.headers.get('X-Site-Driver-Pdf-Cache')).toBe('miss');
    expect(await firstResponse.text()).toStartWith('%PDF-1.7');

    const secondResponse = await mf.dispatchFetch(
      `https://127.0.0.1${pdfPath}`,
    );
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.headers.get('X-Site-Driver-Pdf-Cache')).toBe('hit');

    const headResponse = await mf.dispatchFetch(`https://127.0.0.1${pdfPath}`, {
      method: 'HEAD',
    });
    expect(headResponse.status).toBe(200);
    expect(headResponse.headers.get('Content-Disposition')).toBe(
      'attachment; filename="field-guide-edition-one.pdf"',
    );
    expect(await headResponse.text()).toBe('');

    const methodResponse = await mf.dispatchFetch(
      `https://127.0.0.1${pdfPath}`,
      { method: 'POST' },
    );
    expect(methodResponse.status).toBe(405);
    expect(methodResponse.headers.get('Allow')).toBe('GET, HEAD');
  });

  test('rejects cross-host and undeclared PDF sources', async () => {
    const crossHostPath = createSiteDriverPdfPath(
      'https://foreign.example.com/pdf-template',
    );
    expect(
      (await mf.dispatchFetch(`https://127.0.0.1${crossHostPath}`)).status,
    ).toBe(404);

    const undeclaredPath = createSiteDriverPdfPath(
      'https://127.0.0.1/no-pdf-template',
    );
    expect(
      (await mf.dispatchFetch(`https://127.0.0.1${undeclaredPath}`)).status,
    ).toBe(422);
  });

  test('og handler self-heals KV record on first visit', async () => {
    const canonicalUrl = 'https://127.0.0.1/blog/self-heal-post';
    const ogPath = createSiteDriverOgImagePath(canonicalUrl);

    const firstResponse = await mf.dispatchFetch(`https://127.0.0.1${ogPath}`);
    const firstBody = await firstResponse.text();

    expect(firstResponse.status).toBe(200);
    expect(firstResponse.headers.get('Content-Type')).toBe('image/png');
    expect(firstResponse.headers.get('X-Site-Driver-Og-Cache')).toBe('miss');
    expect(firstResponse.headers.get('Cache-Control')).toBe(
      EXPECTED_OG_CACHE_CONTROL,
    );
    expectStubRendererRequestBody(firstBody, canonicalUrl);

    const secondResponse = await mf.dispatchFetch(`https://127.0.0.1${ogPath}`);
    expect(secondResponse.status).toBe(200);
    expect(secondResponse.headers.get('X-Site-Driver-Og-Cache')).toBe('hit');
    expect(secondResponse.headers.get('Cache-Control')).toBe(
      EXPECTED_OG_CACHE_CONTROL,
    );
  });

  test('rejects excluded hostnames', async () => {
    const excludedConfig: SiteDriverConfig = {
      configVersion: 'test-exclude',
      scriptName: 'site-driver',
      routes: [
        {
          zoneName: 'example.com',
          hostPattern: '*',
          pathPattern: '/*',
          handler: 'router',
        },
      ],
      excludeHostnames: ['admin.example.com'],
      origin: `http://127.0.0.1:${originServer.port}`,
      bindings: {},
    };

    const ctx = createTestExecutionContext();

    const response = await handleSiteDriverRequest(
      new Request('https://admin.example.com/workspace'),
      createWorkerConfigBinding(excludedConfig),
      ctx,
      excludedConfig,
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toContain('Host not handled');
  });
});

describe('site-driver staticSite dispatch', () => {
  test('proxies catch-all routes to staticSiteOrigin with the original path and query', async () => {
    staticSiteOriginRequests = [];

    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/marketing-page?utm=summer&empty=',
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Origin-Name')).toBe('static-site');
    expect(response.headers.get('X-Static-Origin-Path')).toBe(
      '/marketing-page?utm=summer&empty=',
    );
    expect(await response.text()).toBe(
      'static:/marketing-page?utm=summer&empty=',
    );
    expect(staticSiteOriginRequests).toEqual([
      '/marketing-page?utm=summer&empty=',
    ]);
  });
  test('Pages 404 falls through to the router for a manifest-matching public rule', async () => {
    staticSiteOriginRequests = [];
    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/missing-public',
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ssr:/missing-public');
    expect(staticSiteOriginRequests).toEqual(['/missing-public']);
  });

  test('SPA 200 shell for a non-HTML request falls through when the manifest authorizes the path', async () => {
    staticSiteOriginRequests = [];
    // Script-tag fetch shape: Accept */*; Pages answers its HTML shell.
    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/spa-public',
      { headers: { accept: '*/*' } },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('ssr:/spa-public');
    expect(staticSiteOriginRequests).toEqual(['/spa-public']);
  });

  test('SPA 200 shell for a document navigation never falls through', async () => {
    staticSiteOriginRequests = [];
    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/spa-public',
      {
        headers: {
          accept:
            'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
        },
      },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('<html>pages:shell</html>');
    expect(staticSiteOriginRequests).toEqual(['/spa-public']);
  });

  // NOTE: the "no matching manifest rule" passthrough branch is covered by
  // lib/handlers/static-site.test.ts — Miniflare's dispatchFetch rewrites
  // the URL host to 127.0.0.1, so per-host manifest scenarios cannot run
  // through this harness (the fixture manifest allowlists '/*').

  test('non-HTML static responses (favicons) never fall through', async () => {
    staticSiteOriginRequests = [];
    // text/plain content type: the origin HAS the asset; the manifest rule
    // for the path must not override it.
    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/static-public.txt',
      { headers: { accept: '*/*' } },
    );
    expect(response.status).toBe(200);
    expect(await response.text()).toBe('static:/static-public.txt');
    expect(staticSiteOriginRequests).toEqual(['/static-public.txt']);
  });

  test('Pages 404 passes through when the manifest has no public rule', async () => {
    staticSiteOriginRequests = [];
    const host = 'no-rule.example';
    const kv = await staticSiteMf.getKVNamespace('STATIC_SITE_DISCOVERY');
    await kv.put(
      'site-manifest:no-rule.example',
      JSON.stringify({
        deploymentId: 'no-rule',
        siteName: 'No rule',
        publicRouteRules: [{ pattern: '/tt/*', routeClass: 'public-ssr' }],
      }),
      { metadata: { staleAt: Date.now() + 60_000 } },
    );
    const response = await staticSiteMf.dispatchFetch(
      `https://${host}/missing-private`,
      { method: 'POST' },
    );
    expect(response.status).toBe(404);
    expect(await response.text()).toBe('pages:missing');
    expect(staticSiteOriginRequests).toEqual(['/missing-private']);
  });

  test('keeps app-prefix router routes ahead of the staticSite catch-all', async () => {
    staticSiteOriginRequests = [];

    const response = await staticSiteMf.dispatchFetch(
      'https://127.0.0.1/tt/foo',
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Origin-Name')).toBeNull();
    expect(response.headers.get('X-Site-Driver-Route-Class')).toBe(
      'public-ssr',
    );
    expect(response.headers.get('X-Site-Driver-Presentation-Title')).toBe(
      'SSR /tt/foo',
    );
    expect(await response.text()).toContain('ssr:/tt/foo');
    expect(staticSiteOriginRequests).toEqual([]);
  });

  test('runs OG path-convention handling before the staticSite catch-all route', async () => {
    staticSiteOriginRequests = [];
    const canonicalUrl = 'https://127.0.0.1/tt/og-before-route-table';
    const ogPath = createSiteDriverOgImagePath(canonicalUrl);

    const response = await staticSiteMf.dispatchFetch(
      `https://127.0.0.1${ogPath}`,
    );
    const body = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('X-Origin-Name')).toBeNull();
    expectStubRendererRequestBody(body, canonicalUrl);
    expect(staticSiteOriginRequests).toEqual([]);
  });
});

describe('site-driver staticSite config guard', () => {
  test('rejects a staticSite route when staticSiteOrigin is missing', () => {
    expect(() =>
      parseSiteDriverConfig(
        JSON.stringify({
          configVersion: 'test-static-missing-origin',
          scriptName: 'site-driver',
          routes: [
            {
              zoneName: 'example.com',
              hostPattern: '*',
              pathPattern: '/*',
              handler: 'staticSite',
            },
          ],
          origin: 'https://ssr.example.com',
          bindings: {},
        }),
      ),
    ).toThrow(
      'SiteDriverConfig.staticSiteOrigin is required when a route uses the staticSite handler',
    );
  });
});

describe('site-driver OG self-heal hardening', () => {
  test('self-heal aborts on a cross-host 30x: 404 and no discovery record persisted', async () => {
    const canonicalUrl = 'https://127.0.0.1/redirect-trap-heal';
    const ogPath = createSiteDriverOgImagePath(canonicalUrl);

    const response = await mf.dispatchFetch(`https://127.0.0.1${ogPath}`);

    // fetchCanonicalPage saw a 30x (opaque redirect) and returned undefined,
    // so self-heal discovered nothing.
    expect(response.status).toBe(404);
    expectPrivateNoStoreEdgePolicy(response);
    const kv = (await mf.getKVNamespace(
      'SITE_DRIVER_DISCOVERY',
    )) as unknown as Parameters<typeof getPagePresentationRecord>[0];
    const record = await getPagePresentationRecord(
      kv,
      '127.0.0.1',
      '/redirect-trap-heal',
    );
    expect(record).toBeUndefined();
  });

  test('cache-empty policy rejection returns not-discovered before template refetch', async () => {
    const canonicalUrl = 'https://127.0.0.1/redirect-trap-refetch';
    const kv = (await mf.getKVNamespace(
      'SITE_DRIVER_DISCOVERY',
    )) as unknown as Parameters<typeof putPagePresentationRecord>[0];
    // Seed a renderable legacy record for the cross-host page. The current
    // origin-first policy check rejects it as not-discovered before the old
    // cache-empty template re-fetch path can use foreign content.
    await putPagePresentationRecord(
      kv,
      createPagePresentationRecord({
        host: '127.0.0.1',
        deploymentId: SITE_MANIFEST.deploymentId,
        path: '/redirect-trap-refetch',
        canonicalUrl,
        presentation: {
          title: 'Trap',
          canonicalUrl,
          og: { hasTemplate: true },
          sitemap: { include: true },
        },
      }),
    );
    const ogPath = createSiteDriverOgImagePath(canonicalUrl);

    // Precondition: the foreign redirect target is genuinely reachable and
    // serves OG template HTML. This makes the 404 below meaningful — the guard
    // aborted despite a redirect that WOULD have yielded a foreign template.
    const foreignProbe = await fetch(
      `http://localhost:${foreignOriginServer.port}/leaked`,
    );
    expect(foreignProbe.status).toBe(200);
    expect(await foreignProbe.text()).toContain('FOREIGN OG');

    const response = await mf.dispatchFetch(`https://127.0.0.1${ogPath}`);
    const body = await response.text();

    expect(response.status).toBe(404);
    expectPrivateNoStoreEdgePolicy(response);
    expect(body).toBe('OG page not discovered');
    expect(body).not.toContain('FOREIGN OG');
  });

  test('cached public OG artifacts are ignored when the current origin policy is not public cacheable', async () => {
    const policyFailures = [
      {
        path: '/og-current-private-no-store-cached',
        cachedBody: 'cached-public-png:private-no-store',
      },
      {
        path: '/og-current-missing-edge-policy-cached',
        cachedBody: 'cached-public-png:missing-edge-policy',
      },
      {
        path: '/og-current-malformed-edge-policy-cached',
        cachedBody: 'cached-public-png:malformed-edge-policy',
      },
      {
        path: '/og-current-missing-cache-control-cached',
        cachedBody: 'cached-public-png:missing-cache-control',
      },
      {
        path: '/og-current-malformed-cache-control-cached',
        cachedBody: 'cached-public-png:malformed-cache-control',
      },
    ] as const;

    for (const policyFailure of policyFailures) {
      const canonicalUrl = `https://127.0.0.1${policyFailure.path}`;
      const { bucket, kv, objectKey, record } =
        await seedPreviouslyPublicOgArtifact({
          canonicalUrl,
          cachedBody: policyFailure.cachedBody,
          title: `Previously Public ${policyFailure.path}`,
        });
      originPageRequests = [];

      const response = await mf.dispatchFetch(
        `https://127.0.0.1${createSiteDriverOgImagePath(canonicalUrl)}`,
      );
      const body = await response.text();

      expect(originPageRequests).toEqual([policyFailure.path]);
      expect(response.status).toBe(404);
      expectPrivateNoStoreEdgePolicy(response);
      expect(body).toBe('OG page not discovered');
      expect(body).not.toBe(policyFailure.cachedBody);
      expect(response.headers.get('X-Site-Driver-Og-Cache')).toBeNull();
      const recordAfter = await getPagePresentationRecord(
        kv,
        '127.0.0.1',
        policyFailure.path,
      );
      expect(recordAfter).toEqual(record);
      const objectAfter = await bucket.get(objectKey);
      if (!objectAfter) {
        throw new Error(`Missing seeded OG object for ${policyFailure.path}`);
      }
      expect(await objectAfter.text()).toBe(policyFailure.cachedBody);
    }
  });

  test('current public origin confirmation still permits a current-generation cached OG hit', async () => {
    const canonicalUrl = 'https://127.0.0.1/og-generation-current-cache-hit';
    const cachedBody = 'cached-public-png:current-generation';
    const { bucket, objectKey } = await seedPreviouslyPublicOgArtifact({
      canonicalUrl,
      cachedBody,
      deploymentId: SITE_MANIFEST.deploymentId,
      title: 'Current Generation Cached OG',
    });
    originPageRequests = [];

    const response = await mf.dispatchFetch(
      `https://127.0.0.1${createSiteDriverOgImagePath(canonicalUrl)}`,
    );
    const body = await response.text();

    expect(originPageRequests).toEqual(['/og-generation-current-cache-hit']);
    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('X-Site-Driver-Og-Cache')).toBe('hit');
    expect(response.headers.get('Cache-Control')).toBe(
      EXPECTED_OG_CACHE_CONTROL,
    );
    expect(body).toBe(cachedBody);
    const objectAfter = await bucket.get(objectKey);
    if (!objectAfter) {
      throw new Error('Missing current-generation cached OG object');
    }
    expect(await objectAfter.text()).toBe(cachedBody);
  });

  test('generation-A OG discovery records cannot satisfy generation-B requests', async () => {
    const canonicalUrl = 'https://127.0.0.1/og-generation-old-cache-hit';
    const cachedBody = 'cached-public-png:old-generation';
    const { bucket, objectKey } = await seedPreviouslyPublicOgArtifact({
      canonicalUrl,
      cachedBody,
      deploymentId: 'gen-A',
      title: 'Old Generation Cached OG',
    });
    originPageRequests = [];

    const response = await mf.dispatchFetch(
      `https://127.0.0.1${createSiteDriverOgImagePath(canonicalUrl)}`,
    );
    const body = await response.text();

    expect(originPageRequests).toEqual(['/og-generation-old-cache-hit']);
    expect(response.status).toBe(404);
    expectPrivateNoStoreEdgePolicy(response);
    expect(body).toBe('OG page not discovered');
    expect(body).not.toBe(cachedBody);
    expect(response.headers.get('X-Site-Driver-Og-Cache')).toBeNull();
    const oldObject = await bucket.get(objectKey);
    if (!oldObject) {
      throw new Error('Missing old-generation cached OG object');
    }
    expect(await oldObject.text()).toBe(cachedBody);
    const currentGenerationObject = await bucket.get(
      createOgImageObjectKey(
        '127.0.0.1',
        canonicalUrl,
        SITE_MANIFEST.deploymentId,
      ),
    );
    expect(currentGenerationObject).toBeNull();
  });

  test('OG object key is partitioned by host and deploymentId', () => {
    const canonicalUrl = 'https://127.0.0.1/blog/keyed';
    const keyGen1 = createOgImageObjectKey('127.0.0.1', canonicalUrl, 'gen-1');
    const keyGen2 = createOgImageObjectKey('127.0.0.1', canonicalUrl, 'gen-2');
    const tenantAKey = createOgImageObjectKey(
      'tenant-a.example.com',
      canonicalUrl,
      'gen-1',
    );
    const tenantBKey = createOgImageObjectKey(
      'tenant-b.example.com',
      canonicalUrl,
      'gen-1',
    );

    expect(keyGen1).toContain('/gen-1/');
    expect(keyGen2).toContain('/gen-2/');
    expect(keyGen1).not.toBe(keyGen2);
    expect(tenantAKey.startsWith('og/tenant-a.example.com/gen-1/')).toBe(true);
    expect(tenantBKey.startsWith('og/tenant-b.example.com/gen-1/')).toBe(true);
    expect(tenantAKey).not.toBe(tenantBKey);
  });

  test('rendered OG object is stored in the shared site-asset bucket under the manifest deploymentId', async () => {
    const canonicalUrl = 'https://127.0.0.1/og-gen-integration';
    const ogPath = createSiteDriverOgImagePath(canonicalUrl);

    const response = await mf.dispatchFetch(`https://127.0.0.1${ogPath}`);

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Site-Driver-Og-Cache')).toBe('miss');
    // Stored in the shared site-asset bucket under the manifest deploymentId ('gen-1' from SITE_MANIFEST).
    const bucket = await mf.getR2Bucket('SITE_ASSET_BUCKET');
    const objectKey = createOgImageObjectKey(
      '127.0.0.1',
      canonicalUrl,
      SITE_MANIFEST.deploymentId,
    );
    const renderedObject = await bucket.get(objectKey);
    if (!renderedObject) {
      throw new Error(`Missing rendered OG object at ${objectKey}`);
    }
    expect(await renderedObject.text()).toBe(await response.text());
    const existingSiteAsset = await bucket.get('127.0.0.1/dist/app.js');
    expect(await existingSiteAsset?.text()).toContain('site-driver');
  });
});

describe('site-driver discovery generation scoping', () => {
  test('sitemap and feed output exclude generation-A records while retaining generation-B records', async () => {
    const oldPath = '/generation-a-discovery-record';
    const currentPath = '/generation-b-discovery-record';
    await putPresentationRecordForTest({
      canonicalUrl: `https://127.0.0.1${oldPath}`,
      deploymentId: 'gen-A',
      title: 'Generation A Discovery Record',
      publishedTime: '2026-04-09T12:00:00.000Z',
    });
    await putPresentationRecordForTest({
      canonicalUrl: `https://127.0.0.1${currentPath}`,
      deploymentId: SITE_MANIFEST.deploymentId,
      title: 'Generation B Discovery Record',
      publishedTime: '2026-04-10T12:00:00.000Z',
    });

    const sitemapResponse = await mf.dispatchFetch(
      'https://127.0.0.1/sitemap.xml',
    );
    const sitemapXml = await sitemapResponse.text();
    expect(sitemapResponse.status).toBe(200);
    expect(sitemapXml).not.toContain(oldPath);
    expect(sitemapXml).toContain(currentPath);

    const feedResponse = await mf.dispatchFetch(
      'https://127.0.0.1/feed-main.xml',
    );
    const feedXml = await feedResponse.text();
    expect(feedResponse.status).toBe(200);
    expect(feedXml).not.toContain('Generation A Discovery Record');
    expect(feedXml).not.toContain(`page:${oldPath}`);
    expect(feedXml).toContain('Generation B Discovery Record');
    expect(feedXml).toContain(`page:${currentPath}`);
  });
});

describe('site-driver noindex edge flag', () => {
  test('omits X-Robots-Tag when the deployment is indexable', async () => {
    const response = await mf.dispatchFetch('https://127.0.0.1/blog/indexable');

    expect(response.status).toBe(200);
    expect(response.headers.get('X-Robots-Tag')).toBeNull();
  });

  test('emits X-Robots-Tag: noindex at the edge when the deployment is non-indexable', async () => {
    const noindexConfig: SiteDriverConfig = {
      configVersion: 'test',
      scriptName: 'site-driver',
      routes: [
        {
          zoneName: 'example.com',
          hostPattern: '*',
          pathPattern: '/*',
          handler: 'router',
        },
      ],
      origin: `http://127.0.0.1:${originServer.port}`,
      noindex: true,
      bindings: {
        discoveryKv: 'SITE_DRIVER_DISCOVERY',
        renderedArtifactBucket: 'SITE_ASSET_BUCKET',
        siteAssetBucket: 'SITE_ASSET_BUCKET',
      },
    };
    const noindexMf = new Miniflare({
      modules: true,
      script: workerCode,
      bindings: {
        ...createWorkerConfigBinding(noindexConfig),
        SITE_DRIVER_OG_RENDER_MODE: 'stub',
        CDN_SIGNATURE_SECRET: 'secret',
        CDN_SIGNATURE_ISSUER: 'issuer',
      },
      kvNamespaces: ['SITE_DRIVER_DISCOVERY'],
      r2Buckets: ['SITE_ASSET_BUCKET', 'BLOB_BUCKET'],
      compatibilityDate: SITE_DRIVER_COMPATIBILITY_DATE,
    });
    try {
      const response = await noindexMf.dispatchFetch(
        'https://127.0.0.1/blog/noindexed',
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('X-Robots-Tag')).toBe('noindex');
    } finally {
      await noindexMf.dispose();
    }
  });
});
