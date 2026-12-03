import { describe, expect, test } from 'bun:test';
import {
  applyEdgePolicyHeaders,
  applyPagePresentationHeaders,
  cacheControlForRouteClass,
  PAGE_PRESENTATION_HEADER,
  type PagePresentationData,
  parseEdgePolicyHeader,
  type RoutePolicyRule,
  type SiteDriverConfig,
  type SiteDriverRouteClass,
  type SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import { handleFeedRequest } from './feeds';
import { handleRouterRequest } from './router';
import { type RouterCacheProps, routerCacheTags } from './router-render';
import {
  createRouterTestExecutionContext,
  createTestExecutionContext,
} from './router-test-support';
import { handleSitemapRequest } from './sitemap';

const PUBLIC_SSR_CACHE_CONTROL = cacheControlForRouteClass('public-ssr');
const PRIVATE_CACHE_CONTROL = 'no-store';

Reflect.set(globalThis, 'Span', class TestSpan {});

const SITE_MANIFEST: SiteDriverSiteManifest = {
  deploymentId: 'gen-route-policy-tests',
  siteName: 'Route Policy Tests',
  siteDescription: 'Manifest used by worker route-policy tests',
  feeds: [
    {
      key: 'main',
      path: '/feed-main.xml',
      format: 'rss',
      title: 'Route Policy Feed',
      description: 'Current public pages',
    },
  ],
};
let manifestFailure = false;
let activeManifest: SiteDriverSiteManifest = SITE_MANIFEST;

type EdgePolicyFixture =
  | { kind: 'missing' }
  | { kind: 'malformed' }
  | { kind: 'routeClass'; routeClass: SiteDriverRouteClass };

type OriginBehavior = {
  edgePolicy: EdgePolicyFixture;
  cacheControl?: string;
  status?: number;
  body?: string;
  setCookies?: string[];
  pagePresentation?: PagePresentationData;
  pagePresentationHeader?: string;
};

type RouterHarness = {
  cacheCalls: RouterCacheProps[];
  discovery: RecordingDiscoveryKv;
  origin: OriginFetchStub;
  dispatch(url: string, init?: RequestInit): Promise<Response>;
  feed(url: string): Promise<Response>;
  sitemap(url: string): Promise<Response>;
};

type RecordingKvListResult = {
  keys: Array<{ name: string; metadata?: unknown }>;
  list_complete: true;
};

function readKvMetadataOption(options: unknown): unknown {
  if (!options || typeof options !== 'object' || !('metadata' in options)) {
    return undefined;
  }
  return options.metadata;
}

function encodeJsonHeaderForTest(value: unknown): string {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  let binary = '';
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary)
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

class RecordingDiscoveryKv {
  readonly putCalls: Array<{
    key: string;
    value: string;
    options: unknown;
  }> = [];
  readonly deleteKeys: string[] = [];
  private readonly entries = new Map<string, string>();
  private readonly metadataByKey = new Map<string, unknown>();

  async get(key: string): Promise<string | null> {
    return this.entries.get(key) ?? null;
  }

  async getWithMetadata<Value = unknown, Metadata = unknown>(
    key: string,
    type?: 'json',
  ): Promise<{ value: Value | null; metadata: Metadata | null }> {
    const stored = this.entries.get(key);
    if (stored === undefined) {
      return { value: null, metadata: null };
    }
    const parsedValue = type === 'json' ? JSON.parse(stored) : stored;
    const value = parsedValue as Value;
    const storedMetadata = this.metadataByKey.get(key);
    const metadata =
      storedMetadata === undefined ? null : (storedMetadata as Metadata);
    return { value, metadata };
  }

  async list(options?: { prefix?: string }): Promise<RecordingKvListResult> {
    const prefix = options?.prefix ?? '';
    const keys = Array.from(this.entries.keys())
      .filter((name) => name.startsWith(prefix))
      .sort()
      .map((name) => ({
        name,
        metadata: this.metadataByKey.get(name),
      }));
    return { keys, list_complete: true };
  }

  async put(key: string, value: string, options?: unknown): Promise<void> {
    const metadata = readKvMetadataOption(options);
    this.putCalls.push({ key, value, options });
    this.entries.set(key, value);
    if (metadata !== undefined) {
      this.metadataByKey.set(key, metadata);
    } else {
      this.metadataByKey.delete(key);
    }
  }

  async delete(key: string): Promise<void> {
    this.deleteKeys.push(key);
    this.entries.delete(key);
    this.metadataByKey.delete(key);
  }

  seed(key: string, value: string, metadata?: unknown): void {
    this.entries.set(key, value);
    if (metadata !== undefined) {
      this.metadataByKey.set(key, metadata);
    } else {
      this.metadataByKey.delete(key);
    }
  }
}

class OriginFetchStub {
  readonly manifestUrls: string[] = [];
  readonly pageUrls: string[] = [];

  constructor(
    private readonly behaviorForRequest: (url: URL) => OriginBehavior,
  ) {}

  fetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request =
        input instanceof Request ? input : new Request(input.toString(), init);
      const url = new URL(request.url);
      if (url.pathname === '/.well-known/site-driver.json') {
        if (manifestFailure) return Response.json({ invalid: true });
        this.manifestUrls.push(url.toString());
        return Response.json(activeManifest, {
          headers: {
            'Cache-Control': 'public, max-age=59, stale-while-revalidate=240',
          },
        });
      }

      this.pageUrls.push(`${url.pathname}${url.search}`);
      const behavior = this.behaviorForRequest(url);
      const headers = new Headers({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': behavior.cacheControl ?? PUBLIC_SSR_CACHE_CONTROL,
      });

      if (behavior.edgePolicy.kind === 'routeClass') {
        applyEdgePolicyHeaders(headers, {
          routeClass: behavior.edgePolicy.routeClass,
          canonicalKey: `page:${url.pathname}`,
          discoverability: { sitemap: true, feed: false, og: true },
        });
      } else if (behavior.edgePolicy.kind === 'malformed') {
        headers.set('Edge-Policy', 'not-base64-json');
      }
      if (behavior.pagePresentationHeader !== undefined) {
        headers.set(PAGE_PRESENTATION_HEADER, behavior.pagePresentationHeader);
      } else if (behavior.pagePresentation) {
        applyPagePresentationHeaders(headers, behavior.pagePresentation);
      }
      for (const setCookie of behavior.setCookies ?? []) {
        headers.append('Set-Cookie', setCookie);
      }
      return new Response(
        behavior.body ?? `origin:${url.pathname}${url.search}`,
        { status: behavior.status ?? 200, headers },
      );
    },
    { preconnect() {} },
  );
}

function createConfig(
  rules:
    | readonly { pattern: string; routeClass: SiteDriverRouteClass }[]
    | undefined,
): SiteDriverConfig {
  const publicRouteRules: RoutePolicyRule[] = (rules ?? [])
    .filter(
      (rule): rule is RoutePolicyRule =>
        rule.routeClass === 'public-ssr' || rule.routeClass === 'public-static',
    )
    .map((rule) => ({ pattern: rule.pattern, routeClass: rule.routeClass }));
  activeManifest = { ...SITE_MANIFEST, publicRouteRules };
  return {
    configVersion: 'route-policy-tests',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'router',
      },
    ],
    origin: 'https://origin.example.test',
    bindings: {},
  };
}

async function withRouterHarness<T>(
  config: SiteDriverConfig,
  behaviorForRequest: (url: URL) => OriginBehavior,
  run: (harness: RouterHarness) => Promise<T>,
): Promise<T> {
  const previousFetch = globalThis.fetch;
  const discovery = new RecordingDiscoveryKv();
  const env = { DISCOVERY: discovery };
  const origin = new OriginFetchStub(behaviorForRequest);
  const cacheCalls: RouterCacheProps[] = [];

  try {
    globalThis.fetch = origin.fetch;
    return await run({
      cacheCalls,
      discovery,
      origin,
      async dispatch(url: string, init?: RequestInit) {
        const waitUntilPromises: Promise<unknown>[] = [];
        const ctx = createRouterTestExecutionContext({
          env,
          config,
          publicRouteRules: activeManifest.publicRouteRules,
          calls: cacheCalls,
          waitUntil(promise) {
            waitUntilPromises.push(Promise.resolve(promise));
          },
        });
        const response = await handleRouterRequest(
          new Request(url, init),
          env,
          ctx,
          config,
        );
        await Promise.all(waitUntilPromises);
        return response;
      },
      async feed(url: string) {
        const waitUntilPromises: Promise<unknown>[] = [];
        const ctx = createTestExecutionContext({
          waitUntil(promise) {
            waitUntilPromises.push(Promise.resolve(promise));
          },
        });
        const response = await handleFeedRequest(
          new Request(url),
          env,
          ctx,
          config,
        );
        await Promise.all(waitUntilPromises);
        return response;
      },
      async sitemap(url: string) {
        const waitUntilPromises: Promise<unknown>[] = [];
        const ctx = createTestExecutionContext({
          waitUntil(promise) {
            waitUntilPromises.push(Promise.resolve(promise));
          },
        });
        const response = await handleSitemapRequest(
          new Request(url),
          env,
          ctx,
          config,
        );
        await Promise.all(waitUntilPromises);
        return response;
      },
    });
  } finally {
    globalThis.fetch = previousFetch;
  }
}
function expectDecodedRouteClass(
  response: Response,
  expectedRouteClass: SiteDriverRouteClass,
): void {
  const edgePolicy = parseEdgePolicyHeader(response.headers.get('Edge-Policy'));
  expect(edgePolicy?.routeClass).toBe(expectedRouteClass);
}

async function expectPrivateOriginResponse(
  response: Response,
  expectedBody: string,
): Promise<void> {
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(expectedBody);
  expect(response.headers.get('Cache-Control')).toBe(PRIVATE_CACHE_CONTROL);
  expect(response.headers.get('Cache-Tag')).toBeNull();
  expectDecodedRouteClass(response, 'private');
}

function expectedCacheTag(): string {
  return routerCacheTags('example.com', SITE_MANIFEST.deploymentId).join(',');
}

function expectCacheDispatches(
  cacheCalls: RouterCacheProps[],
  count: number,
): void {
  expect(cacheCalls).toEqual(
    Array.from({ length: count }, () => ({
      host: 'example.com',
      deploymentId: SITE_MANIFEST.deploymentId,
    })),
  );
}

function publicPresentationForPath(
  path: string,
  visibility: 'public' | 'private' = 'public',
): PagePresentationData {
  const feed = {
    key: 'main',
    entryId: `page:${path}`,
    publishedTime: '2026-07-10T12:00:00.000Z',
    title: `Feed ${path}`,
    visibility,
  };
  return {
    title: `Public ${path}`,
    canonicalUrl: `https://example.com${path}`,
    sitemap: { include: true, lastModified: '2026-07-10' },
    feeds: [feed],
    og: { hasTemplate: true },
  };
}

function seedPresentationCandidate(args: {
  discovery: RecordingDiscoveryKv;
  path: string;
  deploymentId?: string;
  presentation?: PagePresentationData;
  feedKeys?: string[];
  sitemap?: boolean;
}): void {
  const deploymentId = args.deploymentId ?? SITE_MANIFEST.deploymentId;
  const presentation =
    args.presentation ?? publicPresentationForPath(args.path);
  args.discovery.seed(
    `presentation:example.com:${args.path}`,
    JSON.stringify({
      host: 'example.com',
      path: args.path,
      canonicalUrl: `https://example.com${args.path}`,
      deploymentId,
      presentation,
    }),
    {
      deploymentId,
      sitemap: args.sitemap ?? true,
      feedKeys: args.feedKeys ?? ['main'],
      lastModified: presentation.sitemap?.lastModified,
    },
  );
}

describe('site-driver worker route-policy enforcement', () => {
  test('origin no-store overrides a public origin policy and is never cached', async () => {
    await withRouterHarness(
      createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: 'no-store',
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/account');
        await expectPrivateOriginResponse(first, 'origin:/account');

        const second = await dispatch('https://example.com/account');
        await expectPrivateOriginResponse(second, 'origin:/account');

        expect(origin.pageUrls).toEqual(['/account', '/account']);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('origin private policy wins over a public fallback and is never cached', async () => {
    await withRouterHarness(
      createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'private' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/profile');
        await expectPrivateOriginResponse(first, 'origin:/profile');

        const second = await dispatch('https://example.com/profile');
        await expectPrivateOriginResponse(second, 'origin:/profile');

        expect(origin.pageUrls).toEqual(['/profile', '/profile']);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('missing and malformed origin policies cannot widen a private route-rule fallback', async () => {
    const cases: Array<{
      edgePolicy: EdgePolicyFixture;
      path: string;
    }> = [
      {
        edgePolicy: { kind: 'missing' },
        path: '/private/missing-policy',
      },
      {
        edgePolicy: { kind: 'malformed' },
        path: '/private/malformed-policy',
      },
    ];

    for (const { edgePolicy, path } of cases) {
      await withRouterHarness(
        createConfig([{ pattern: '/private/*', routeClass: 'private' }]),
        () => ({ edgePolicy, cacheControl: PUBLIC_SSR_CACHE_CONTROL }),
        async ({ cacheCalls, origin, dispatch }) => {
          const first = await dispatch(`https://example.com${path}`);
          await expectPrivateOriginResponse(first, `origin:${path}`);

          const second = await dispatch(`https://example.com${path}`);
          await expectPrivateOriginResponse(second, `origin:${path}`);

          expect(origin.pageUrls).toEqual([path, path]);
          expectCacheDispatches(cacheCalls, 2);
        },
      );
    }
  });

  test('missing and malformed origin policies cannot authorize a public fallback cache hit or put', async () => {
    const cases: Array<{
      edgePolicy: EdgePolicyFixture;
      path: string;
    }> = [
      {
        edgePolicy: { kind: 'missing' },
        path: '/public-fallback/missing-policy',
      },
      {
        edgePolicy: { kind: 'malformed' },
        path: '/public-fallback/malformed-policy',
      },
    ];

    for (const { edgePolicy, path } of cases) {
      await withRouterHarness(
        createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
        () => ({ edgePolicy, cacheControl: PUBLIC_SSR_CACHE_CONTROL }),
        async ({ cacheCalls, origin, dispatch }) => {
          const first = await dispatch(`https://example.com${path}`);
          await expectPrivateOriginResponse(first, `origin:${path}`);

          const second = await dispatch(`https://example.com${path}`);
          await expectPrivateOriginResponse(second, `origin:${path}`);

          expect(origin.pageUrls).toEqual([path, path]);
          expectCacheDispatches(cacheCalls, 2);
        },
      );
    }
  });

  test('origin and fallback route-class mismatch fails closed', async () => {
    await withRouterHarness(
      createConfig([{ pattern: '/workspace/*', routeClass: 'private' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/workspace/home');
        await expectPrivateOriginResponse(first, 'origin:/workspace/home');

        const second = await dispatch('https://example.com/workspace/home');
        await expectPrivateOriginResponse(second, 'origin:/workspace/home');

        expect(origin.pageUrls).toEqual(['/workspace/home', '/workspace/home']);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('exact authorization query bypasses cache while unrelated query parameters can cache', async () => {
    let publicCatalogGeneration = 0;
    await withRouterHarness(
      createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
      (url) => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
        body: url.searchParams.has('not_authorization')
          ? `public-catalog-generation-${++publicCatalogGeneration}`
          : undefined,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const authorizedFirst = await dispatch(
          'https://example.com/catalog?authorization=token',
        );
        await expectPrivateOriginResponse(
          authorizedFirst,
          'origin:/catalog?authorization=token',
        );

        const authorizedSecond = await dispatch(
          'https://example.com/catalog?authorization=token',
        );
        await expectPrivateOriginResponse(
          authorizedSecond,
          'origin:/catalog?authorization=token',
        );

        expect(origin.pageUrls).toEqual([
          '/catalog?authorization=token',
          '/catalog?authorization=token',
        ]);
        expectCacheDispatches(cacheCalls, 0);

        const publicFirst = await dispatch(
          'https://example.com/catalog?not_authorization=token',
        );
        expect(publicFirst.status).toBe(200);
        expect(await publicFirst.text()).toBe('public-catalog-generation-1');
        expect(publicFirst.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(publicFirst.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(publicFirst, 'public-ssr');

        const publicSecond = await dispatch(
          'https://example.com/catalog?not_authorization=token',
        );
        expect(publicSecond.status).toBe(200);
        expect(await publicSecond.text()).toBe('public-catalog-generation-2');
        expect(publicSecond.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(publicSecond.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(publicSecond, 'public-ssr');

        expect(origin.pageUrls).toEqual([
          '/catalog?authorization=token',
          '/catalog?authorization=token',
          '/catalog?not_authorization=token',
          '/catalog?not_authorization=token',
        ]);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('incoming credential headers force public-looking origin responses private without cache or discovery writes', async () => {
    const cases: Array<{ path: string; headers: HeadersInit }> = [
      {
        path: '/credential/cookie',
        headers: { Cookie: 'session=abc' },
      },
      {
        path: '/credential/authorization',
        headers: { Authorization: 'Bearer token' },
      },
    ];

    for (const { path, headers } of cases) {
      await withRouterHarness(
        {
          ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
          bindings: { discoveryKv: 'DISCOVERY' },
        },
        () => ({
          edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
          cacheControl: PUBLIC_SSR_CACHE_CONTROL,
          pagePresentation: publicPresentationForPath(path),
        }),
        async ({ cacheCalls, discovery, dispatch, origin }) => {
          const response = await dispatch(`https://example.com${path}`, {
            headers,
          });

          await expectPrivateOriginResponse(response, `origin:${path}`);
          expect(response.headers.get('X-Site-Driver-Route-Class')).toBe(
            'private',
          );
          expect(response.headers.get('Set-Cookie')).toBeNull();
          expect(origin.pageUrls).toEqual([path]);
          expectCacheDispatches(cacheCalls, 0);
          expect(discovery.putCalls).toEqual([]);
          expect(discovery.deleteKeys).toEqual([
            `presentation:example.com:${path}`,
          ]);
        },
      );
    }
  });

  test('non-Cloudflare response cookies, including CF-prefixed application cookies, force private delivery without cache or discovery writes', async () => {
    const cases: Array<{
      originBody: string;
      originCookie: string;
      path: string;
    }> = [
      {
        originBody: 'cookie-minting-origin',
        originCookie: 'session=abc; Path=/; HttpOnly; SameSite=Lax',
        path: '/credential/origin-cookie',
      },
      {
        originBody: 'cf-prefixed-cookie-minting-origin',
        originCookie: 'CF_session=abc; Path=/; HttpOnly; SameSite=Lax',
        path: '/credential/cf-prefixed-origin-cookie',
      },
    ];

    for (const { originBody, originCookie, path } of cases) {
      await withRouterHarness(
        {
          ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
          bindings: { discoveryKv: 'DISCOVERY' },
        },
        () => ({
          edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
          cacheControl: PUBLIC_SSR_CACHE_CONTROL,
          body: originBody,
          setCookies: [originCookie],
          pagePresentation: publicPresentationForPath(path),
        }),
        async ({ cacheCalls, discovery, dispatch, origin }) => {
          const response = await dispatch(`https://example.com${path}`);

          await expectPrivateOriginResponse(response, originBody);
          expect(response.headers.get('X-Site-Driver-Route-Class')).toBe(
            'private',
          );
          expect(response.headers.get('Set-Cookie')).toBe(originCookie);
          expect(origin.pageUrls).toEqual([path]);
          expectCacheDispatches(cacheCalls, 1);
          expect(discovery.putCalls).toEqual([]);
          expect(discovery.deleteKeys).toEqual([
            `presentation:example.com:${path}`,
          ]);
        },
      );
    }
  });

  test('Cloudflare Access cookies are stripped without tainting an otherwise public cacheable response', async () => {
    let publicGeneration = 0;
    const path = '/cf-only/cacheable';

    await withRouterHarness(
      createConfig([{ pattern: '/cf-only/*', routeClass: 'public-ssr' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
        body: `cf-public-generation-${++publicGeneration}`,
        setCookies: [
          'CF_Authorization=token; Path=/; HttpOnly; Secure',
          'CF_Clearance=clearance; Path=/; HttpOnly; Secure',
        ],
      }),
      async ({ cacheCalls, dispatch, origin }) => {
        const first = await dispatch(`https://example.com${path}`);
        expect(first.status).toBe(200);
        expect(await first.text()).toBe('cf-public-generation-1');
        expect(first.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(first.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expect(first.headers.get('Set-Cookie')).toBeNull();
        expectDecodedRouteClass(first, 'public-ssr');

        const second = await dispatch(`https://example.com${path}`);
        expect(second.status).toBe(200);
        expect(await second.text()).toBe('cf-public-generation-2');
        expect(second.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(second.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expect(second.headers.get('Set-Cookie')).toBeNull();
        expectDecodedRouteClass(second, 'public-ssr');

        expect(origin.pageUrls).toEqual([path, path]);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('same-specificity route-rule glob conflicts fail closed', async () => {
    await withRouterHarness(
      createConfig([
        { pattern: '/conflict/*', routeClass: 'public-ssr' },
        { pattern: '/conflict/*', routeClass: 'public-static' },
      ]),
      () => ({
        edgePolicy: { kind: 'missing' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/conflict/page');
        await expectPrivateOriginResponse(first, 'origin:/conflict/page');

        const second = await dispatch('https://example.com/conflict/page');
        await expectPrivateOriginResponse(second, 'origin:/conflict/page');

        expect(origin.pageUrls).toEqual(['/conflict/page', '/conflict/page']);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('route-rule parameters match one segment while exact literals outrank them', async () => {
    await withRouterHarness(
      createConfig([
        { pattern: '/waitlist/:waitlistId', routeClass: 'public-ssr' },
      ]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const parameterFirst = await dispatch(
          'https://example.com/waitlist/alpha',
        );
        expect(parameterFirst.status).toBe(200);
        expect(await parameterFirst.text()).toBe('origin:/waitlist/alpha');
        expect(parameterFirst.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(parameterFirst.headers.get('Cache-Tag')).toBe(
          expectedCacheTag(),
        );
        expectDecodedRouteClass(parameterFirst, 'public-ssr');

        const parameterSecond = await dispatch(
          'https://example.com/waitlist/alpha',
        );
        expect(parameterSecond.status).toBe(200);
        expect(await parameterSecond.text()).toBe('origin:/waitlist/alpha');
        expect(parameterSecond.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(parameterSecond.headers.get('Cache-Tag')).toBe(
          expectedCacheTag(),
        );
        expectDecodedRouteClass(parameterSecond, 'public-ssr');
        const literal = await dispatch('https://example.com/waitlist/demo');

        expect(literal.status).toBe(200);
        expect(literal.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expectDecodedRouteClass(literal, 'public-ssr');

        const nested = await dispatch('https://example.com/waitlist/a/b');
        await expectPrivateOriginResponse(nested, 'origin:/waitlist/a/b');

        expect(origin.pageUrls).toEqual([
          '/waitlist/alpha',
          '/waitlist/alpha',
          '/waitlist/demo',
          '/waitlist/a/b',
        ]);
        expectCacheDispatches(cacheCalls, 4);
      },
    );
  });

  test('the most-specific matching route rule wins over broader private globs', async () => {
    let docsGeneration = 0;
    await withRouterHarness(
      createConfig([
        { pattern: '/docs/*', routeClass: 'private' },
        { pattern: '/docs/public/*', routeClass: 'public-ssr' },
      ]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
        body: `docs-generation-${++docsGeneration}`,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/docs/public/guide');
        expect(first.status).toBe(200);
        expect(await first.text()).toBe('docs-generation-1');
        expect(first.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(first.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(first, 'public-ssr');

        const second = await dispatch('https://example.com/docs/public/guide');
        expect(second.status).toBe(200);
        expect(await second.text()).toBe('docs-generation-2');
        expect(second.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(second.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(second, 'public-ssr');

        expect(origin.pageUrls).toEqual([
          '/docs/public/guide',
          '/docs/public/guide',
        ]);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('eligible public routes with agreeing origin and fallback policies dispatch through CachedRouter', async () => {
    let publicGeneration = 0;
    await withRouterHarness(
      createConfig([{ pattern: '/blog/*', routeClass: 'public-ssr' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
        body: `public-generation-${++publicGeneration}`,
      }),
      async ({ cacheCalls, origin, dispatch }) => {
        const first = await dispatch('https://example.com/blog/cacheable');
        expect(first.status).toBe(200);
        expect(await first.text()).toBe('public-generation-1');
        expect(first.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(first.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(first, 'public-ssr');

        const second = await dispatch('https://example.com/blog/cacheable');
        expect(second.status).toBe(200);
        expect(await second.text()).toBe('public-generation-2');
        expect(second.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(second.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        expectDecodedRouteClass(second, 'public-ssr');

        expect(origin.pageUrls).toEqual(['/blog/cacheable', '/blog/cacheable']);
        expectCacheDispatches(cacheCalls, 2);
      },
    );
  });

  test('discovery records persist only for current public origin successes', async () => {
    const publishablePresentation: PagePresentationData = {
      title: 'Discoverable page',
      canonicalUrl: 'https://example.com/discover/public',
      sitemap: { include: true, lastModified: '2026-07-10' },
      og: { hasTemplate: true },
    };

    await withRouterHarness(
      {
        ...createConfig([{ pattern: '/discover/*', routeClass: 'public-ssr' }]),
        bindings: { discoveryKv: 'DISCOVERY' },
      },
      (url) => {
        const publicLooking = {
          edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
          cacheControl: PUBLIC_SSR_CACHE_CONTROL,
          pagePresentation: publishablePresentation,
        } satisfies OriginBehavior;
        if (url.pathname === '/discover/private') {
          return {
            ...publicLooking,
            cacheControl: 'no-store',
            body: 'private-public-looking',
          };
        }
        if (url.pathname === '/discover/error') {
          return {
            ...publicLooking,
            status: 500,
            body: 'error-public-looking',
          };
        }
        return { ...publicLooking, body: 'public-success' };
      },
      async ({ cacheCalls, discovery, dispatch }) => {
        const privateResponse = await dispatch(
          'https://example.com/discover/private',
        );
        await expectPrivateOriginResponse(
          privateResponse,
          'private-public-looking',
        );
        expect(
          privateResponse.headers.get('X-Site-Driver-Discoverability'),
        ).toBeNull();
        expect(discovery.deleteKeys).toEqual([
          'presentation:example.com:/discover/private',
        ]);
        expect(discovery.putCalls).toEqual([]);

        const errorResponse = await dispatch(
          'https://example.com/discover/error',
        );
        expect(errorResponse.status).toBe(500);
        expect(await errorResponse.text()).toBe('error-public-looking');
        expect(errorResponse.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expect(errorResponse.headers.get('Cache-Tag')).toBeNull();
        expect(
          errorResponse.headers.get('X-Site-Driver-Discoverability'),
        ).toBeNull();
        expectDecodedRouteClass(errorResponse, 'private');
        expect(discovery.deleteKeys).toEqual([
          'presentation:example.com:/discover/private',
          'presentation:example.com:/discover/error',
        ]);
        expect(discovery.putCalls).toEqual([]);

        const publicResponse = await dispatch(
          'https://example.com/discover/public',
        );
        expect(publicResponse.status).toBe(200);
        expect(await publicResponse.text()).toBe('public-success');
        expect(publicResponse.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expect(publicResponse.headers.get('Cache-Tag')).toBe(
          expectedCacheTag(),
        );
        expect(
          publicResponse.headers.get('X-Site-Driver-Discoverability'),
        ).toBe('sitemap,og');
        expect(
          publicResponse.headers.get('X-Site-Driver-Presentation-Title'),
        ).toBe('Discoverable page');
        expectDecodedRouteClass(publicResponse, 'public-ssr');

        expect(discovery.deleteKeys).toEqual([
          'presentation:example.com:/discover/private',
          'presentation:example.com:/discover/error',
        ]);
        expect(discovery.putCalls).toHaveLength(1);
        const publicPut = discovery.putCalls[0];
        if (!publicPut) {
          throw new Error('expected a discovery KV put for public success');
        }
        expect(publicPut.key).toBe('presentation:example.com:/discover/public');
        expect(JSON.parse(publicPut.value)).toEqual({
          host: 'example.com',
          path: '/discover/public',
          canonicalUrl: 'https://example.com/discover/public',
          deploymentId: SITE_MANIFEST.deploymentId,
          presentation: publishablePresentation,
        });
        expect(publicPut.options).toEqual({
          metadata: {
            deploymentId: SITE_MANIFEST.deploymentId,
            sitemap: true,
            feedKeys: [],
            lastModified: '2026-07-10',
          },
        });
        expectCacheDispatches(cacheCalls, 3);
      },
    );
  });

  test('feed and sitemap publish only candidates confirmed by live public origin presentation', async () => {
    const malformedPresentationHeader = encodeJsonHeaderForTest({
      title: 'Malformed presentation',
      sitemap: { include: 'yes' },
      feeds: [
        {
          key: 'main',
          entryId: 'page:/malformed-presentation',
          publishedTime: 123,
          visibility: 'public',
        },
      ],
    });
    const unknownFeedVisibilityHeader = encodeJsonHeaderForTest({
      title: 'Unknown feed visibility',
      canonicalUrl: 'https://example.com/unknown-feed-visibility',
      sitemap: { include: false },
      feeds: [
        {
          key: 'main',
          entryId: 'page:/unknown-feed-visibility',
          publishedTime: '2026-07-10T12:00:00.000Z',
          title: 'Unknown Feed Visibility',
          visibility: 'audience-only',
        },
      ],
    });
    const explicitlyPublicPresentation = publicPresentationForPath(
      '/live-public',
      'public',
    );

    await withRouterHarness(
      {
        ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
        bindings: { discoveryKv: 'DISCOVERY' },
      },
      (url) => {
        if (url.pathname === '/origin-unavailable') {
          throw new Error('origin unavailable');
        }
        if (url.pathname === '/stale-public-put-after-private-delete') {
          return {
            edgePolicy: { kind: 'routeClass', routeClass: 'private' },
            cacheControl: PRIVATE_CACHE_CONTROL,
            pagePresentation: publicPresentationForPath(url.pathname),
            body: 'private-after-delete',
          };
        }
        if (url.pathname === '/malformed-presentation') {
          return {
            edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
            cacheControl: PUBLIC_SSR_CACHE_CONTROL,
            pagePresentationHeader: malformedPresentationHeader,
          };
        }
        if (url.pathname === '/unknown-feed-visibility') {
          return {
            edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
            cacheControl: PUBLIC_SSR_CACHE_CONTROL,
            pagePresentationHeader: unknownFeedVisibilityHeader,
          };
        }
        if (url.pathname === '/live-public') {
          return {
            edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
            cacheControl: PUBLIC_SSR_CACHE_CONTROL,
            pagePresentation: explicitlyPublicPresentation,
          };
        }
        return {
          edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
          cacheControl: PRIVATE_CACHE_CONTROL,
          pagePresentation: publicPresentationForPath(url.pathname),
          body: 'private-no-store',
        };
      },
      async ({ discovery, feed, origin, sitemap }) => {
        const candidates = [
          '/live-private',
          '/malformed-presentation',
          '/origin-unavailable',
          '/stale-public-put-after-private-delete',
          '/unknown-feed-visibility',
          '/live-public',
        ];
        for (const path of candidates) {
          seedPresentationCandidate({ discovery, path });
        }
        seedPresentationCandidate({
          discovery,
          path: '/old-generation-live-public',
          deploymentId: 'old-generation',
        });

        const sitemapResponse = await sitemap(
          'https://example.com/sitemap.xml',
        );
        const sitemapXml = await sitemapResponse.text();
        expect(sitemapResponse.status).toBe(200);
        expect(sitemapResponse.headers.get('Cache-Control')).toBe('no-store');
        expect(sitemapXml).toContain(
          '<loc>https://example.com/live-public</loc>',
        );
        expect(sitemapXml).not.toContain('/live-private');
        expect(sitemapXml).not.toContain('/malformed-presentation');
        expect(sitemapXml).not.toContain('/origin-unavailable');
        expect(sitemapXml).not.toContain(
          '/stale-public-put-after-private-delete',
        );
        expect(sitemapXml).not.toContain('/unknown-feed-visibility');
        expect(sitemapXml).not.toContain('/old-generation-live-public');

        const feedResponse = await feed('https://example.com/feed-main.xml');
        const feedXml = await feedResponse.text();
        expect(feedResponse.status).toBe(200);
        expect(feedResponse.headers.get('Cache-Control')).toBe('no-store');
        expect(feedXml).toContain(
          '<guid isPermaLink="false">page:/live-public</guid>',
        );
        expect(feedXml).not.toContain('page:/live-private');
        expect(feedXml).not.toContain('page:/malformed-presentation');
        expect(feedXml).not.toContain('page:/origin-unavailable');
        expect(feedXml).not.toContain(
          'page:/stale-public-put-after-private-delete',
        );
        expect(feedXml).not.toContain('page:/unknown-feed-visibility');
        expect(feedXml).not.toContain('page:/old-generation-live-public');

        expect(origin.pageUrls).toEqual([
          '/live-private',
          '/live-public',
          '/malformed-presentation',
          '/origin-unavailable',
          '/stale-public-put-after-private-delete',
          '/unknown-feed-visibility',
          '/live-private',
          '/live-public',
          '/malformed-presentation',
          '/origin-unavailable',
          '/stale-public-put-after-private-delete',
          '/unknown-feed-visibility',
        ]);
      },
    );
  });

  test('feed and sitemap ignore malformed current-generation records without throwing', async () => {
    await withRouterHarness(
      {
        ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
        bindings: { discoveryKv: 'DISCOVERY' },
      },
      () => {
        throw new Error('malformed record should not be fetched from origin');
      },
      async ({ discovery, feed, origin, sitemap }) => {
        discovery.seed(
          'presentation:example.com:/malformed-current-record',
          JSON.stringify({
            host: 'example.com',
            path: '/malformed-current-record',
            canonicalUrl: 'https://example.com/malformed-current-record',
            deploymentId: SITE_MANIFEST.deploymentId,
            presentation: {
              title: 'Malformed current record',
              sitemap: { include: true, lastModified: '2026-07-10' },
              feeds: [
                {
                  key: 'main',
                  entryId: 'page:/malformed-current-record',
                  publishedTime: 123,
                  visibility: 'public',
                },
              ],
            },
          }),
          {
            deploymentId: SITE_MANIFEST.deploymentId,
            sitemap: true,
            feedKeys: ['main'],
            lastModified: '2026-07-10',
          },
        );

        const sitemapResponse = await sitemap(
          'https://example.com/sitemap.xml',
        );
        expect(sitemapResponse.status).toBe(200);
        expect(await sitemapResponse.text()).not.toContain(
          '/malformed-current-record',
        );

        const feedResponse = await feed('https://example.com/feed-main.xml');
        expect(feedResponse.status).toBe(200);
        expect(await feedResponse.text()).not.toContain(
          'page:/malformed-current-record',
        );
        expect(origin.pageUrls).toEqual([]);
      },
    );
  });

  test('feed and sitemap error responses are private no-store artifacts', async () => {
    await withRouterHarness(
      createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
      () => ({
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ feed, sitemap }) => {
        const missingNamespaceSitemap = await sitemap(
          'https://example.com/sitemap.xml',
        );
        expect(missingNamespaceSitemap.status).toBe(500);
        expect(await missingNamespaceSitemap.text()).toBe(
          'Missing discovery namespace for sitemap render',
        );
        expect(missingNamespaceSitemap.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(missingNamespaceSitemap, 'private');

        const missingNamespaceFeed = await feed(
          'https://example.com/feed-main.xml',
        );
        expect(missingNamespaceFeed.status).toBe(500);
        expect(await missingNamespaceFeed.text()).toBe(
          'Missing discovery namespace for feed render',
        );
        expect(missingNamespaceFeed.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(missingNamespaceFeed, 'private');

        const missingFeed = await withRouterHarness(
          {
            ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
            bindings: { discoveryKv: 'DISCOVERY' },
          },
          () => ({
            edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
            cacheControl: PUBLIC_SSR_CACHE_CONTROL,
          }),
          ({ feed: dispatchFeed }) =>
            dispatchFeed('https://example.com/feed-missing.xml'),
        );
        expect(missingFeed.status).toBe(404);
        expect(await missingFeed.text()).toBe('Feed not configured');
        expect(missingFeed.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(missingFeed, 'private');
      },
    );
  });

  test('non-2xx origin responses with public headers are canonical private text errors', async () => {
    const cases = [
      { path: '/missing-public-looking', status: 404 },
      { path: '/failed-public-looking', status: 500 },
    ] as const;

    for (const { path, status } of cases) {
      await withRouterHarness(
        {
          ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
          bindings: { discoveryKv: 'DISCOVERY' },
        },
        () => ({
          edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
          cacheControl: PUBLIC_SSR_CACHE_CONTROL,
          status,
          body: `public-looking-error:${status}`,
          pagePresentation: publicPresentationForPath(path),
        }),
        async ({ discovery, dispatch }) => {
          const response = await dispatch(`https://example.com${path}`);

          expect(response.status).toBe(status);
          expect(await response.text()).toBe(`public-looking-error:${status}`);
          expect(response.headers.get('Cache-Control')).toBe(
            PRIVATE_CACHE_CONTROL,
          );
          expect(response.headers.get('Content-Type')).toBe(
            'text/plain; charset=utf-8',
          );
          expect(response.headers.get('X-Content-Type-Options')).toBe(
            'nosniff',
          );
          expect(
            response.headers.get('X-Site-Driver-Discoverability'),
          ).toBeNull();
          expectDecodedRouteClass(response, 'private');
          expect(discovery.putCalls).toEqual([]);
          expect(discovery.deleteKeys).toEqual([
            `presentation:example.com:${path}`,
          ]);
        },
      );
    }
  });
  test('sitemap discovery excludes stale-generation metadata', async () => {
    const oldGenerationRecord = {
      host: 'example.com',
      path: '/generation-a',
      canonicalUrl: 'https://example.com/generation-a',
      deploymentId: 'generation-A',
      presentation: {
        title: 'Old generation',
        sitemap: { include: true, lastModified: '2026-07-09' },
      },
    };
    const currentGenerationRecord = {
      host: 'example.com',
      path: '/generation-b',
      canonicalUrl: 'https://example.com/generation-b',
      deploymentId: SITE_MANIFEST.deploymentId,
      presentation: {
        title: 'Current generation',
        sitemap: { include: true, lastModified: '2026-07-10' },
      },
    };

    await withRouterHarness(
      {
        ...createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
        bindings: { discoveryKv: 'DISCOVERY' },
      },
      (url) =>
        url.pathname === '/generation-b'
          ? {
              edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
              cacheControl: PUBLIC_SSR_CACHE_CONTROL,
              pagePresentation: currentGenerationRecord.presentation,
            }
          : {
              edgePolicy: { kind: 'missing' },
              cacheControl: PRIVATE_CACHE_CONTROL,
            },
      async ({ discovery, sitemap }) => {
        discovery.seed(
          'presentation:example.com:/generation-a',
          JSON.stringify(oldGenerationRecord),
          {
            deploymentId: 'generation-A',
            sitemap: true,
            feedKeys: [],
            lastModified: '2026-07-09',
          },
        );
        discovery.seed(
          'presentation:example.com:/generation-b',
          JSON.stringify(currentGenerationRecord),
          {
            deploymentId: SITE_MANIFEST.deploymentId,
            sitemap: true,
            feedKeys: [],
            lastModified: '2026-07-10',
          },
        );

        const response = await sitemap('https://example.com/sitemap.xml');
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain('<loc>https://example.com/generation-b</loc>');
        expect(body).not.toContain('generation-a');
        expect(discovery.putCalls).toEqual([]);
        expect(discovery.deleteKeys).toEqual([]);
      },
    );
  });
});

describe('storable-status semantics (Phase 1)', () => {
  const redirectConfig = {
    ...createConfig([
      { pattern: '/favicon.ico', routeClass: 'public-ssr' },
      { pattern: '/page', routeClass: 'public-ssr' },
    ]),
    bindings: { discoveryKv: 'DISCOVERY' },
  };

  function behaviorFor(url: URL): OriginBehavior {
    if (url.pathname === '/favicon.ico') {
      return {
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        status: 302,
        body: '',
      };
    }
    if (url.pathname === '/see-other') {
      return {
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        status: 303,
        body: '',
      };
    }
    if (url.pathname === '/boom') {
      return {
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        status: 500,
        body: 'origin exploded',
      };
    }
    if (url.pathname === '/gone') {
      return {
        edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
        status: 404,
        body: 'not here',
      };
    }
    return {
      edgePolicy: { kind: 'routeClass', routeClass: 'public-ssr' },
      pagePresentation: { title: 'Page' },
    };
  }

  const seeOtherConfig = {
    ...createConfig([
      { pattern: '/see-other', routeClass: 'public-ssr' },
      { pattern: '/boom', routeClass: 'public-ssr' },
      { pattern: '/gone', routeClass: 'public-ssr' },
    ]),
    bindings: { discoveryKv: 'DISCOVERY' },
  };

  test('storable 302 keeps public class, canonical Cache-Control, cache tag, and its own Content-Type', async () => {
    await withRouterHarness(
      redirectConfig,
      behaviorFor,
      async ({ dispatch, discovery }) => {
        const response = await dispatch('https://example.com/favicon.ico');
        expect(response.status).toBe(302);
        expect(response.headers.get('Cache-Control')).toBe(
          PUBLIC_SSR_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'public-ssr');
        expect(response.headers.get('Cache-Tag')).toBe(expectedCacheTag());
        // Job 4 split: error shaping must NOT stamp text/plain onto a 3xx.
        expect(response.headers.get('Content-Type')).toBe(
          'text/html; charset=utf-8',
        );
        // Job 3 split: presentation records are pages-only — a storable 302
        // must never persist one (and clears any prior record for the path).
        expect(discovery.putCalls).toEqual([]);
        expect(discovery.deleteKeys.length).toBeGreaterThan(0);
      },
    );
  });

  test('credentialed request downgrades a storable 302 to private/no-store', async () => {
    await withRouterHarness(
      redirectConfig,
      behaviorFor,
      async ({ dispatch }) => {
        const response = await dispatch('https://example.com/favicon.ico', {
          headers: { Cookie: 'session=secret' },
        });
        expect(response.status).toBe(302);
        expect(response.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'private');
        expect(response.headers.get('Cache-Tag')).toBeNull();
      },
    );
  });

  test('303 is not in the storable allowlist and degrades to private', async () => {
    await withRouterHarness(
      seeOtherConfig,
      behaviorFor,
      async ({ dispatch }) => {
        const response = await dispatch('https://example.com/see-other');
        expect(response.status).toBe(303);
        expect(response.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'private');
        expect(response.headers.get('Cache-Tag')).toBeNull();
      },
    );
  });

  test('500 stays private/no-store with shaped error body headers', async () => {
    await withRouterHarness(
      seeOtherConfig,
      behaviorFor,
      async ({ dispatch }) => {
        const response = await dispatch('https://example.com/boom');
        expect(response.status).toBe(500);
        expect(response.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'private');
        expect(response.headers.get('Content-Type')).toBe(
          'text/plain; charset=utf-8',
        );
        expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
      },
    );
  });

  test('404 stays private/no-store and clears the presentation record', async () => {
    await withRouterHarness(
      seeOtherConfig,
      behaviorFor,
      async ({ dispatch, discovery }) => {
        const response = await dispatch('https://example.com/gone');
        expect(response.status).toBe(404);
        expect(response.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'private');
        expect(discovery.putCalls).toEqual([]);
        expect(discovery.deleteKeys.length).toBeGreaterThan(0);
      },
    );
  });
});
describe('manifest fail-closed classification', () => {
  test('manifest without publicRouteRules defaults every route to private', async () => {
    await withRouterHarness(
      createConfig(undefined),
      () => ({
        edgePolicy: { kind: 'missing' },
        cacheControl: PUBLIC_SSR_CACHE_CONTROL,
      }),
      async ({ dispatch }) => {
        const response = await dispatch('https://example.com/unlisted');
        expect(response.headers.get('Cache-Control')).toBe(
          PRIVATE_CACHE_CONTROL,
        );
        expectDecodedRouteClass(response, 'private');
      },
    );
  });

  test('manifest parse failure prevents public caching', async () => {
    manifestFailure = true;
    try {
      await withRouterHarness(
        createConfig([{ pattern: '/*', routeClass: 'public-ssr' }]),
        () => ({
          edgePolicy: { kind: 'missing' },
          cacheControl: PUBLIC_SSR_CACHE_CONTROL,
        }),
        async ({ dispatch }) => {
          const response = await dispatch('https://example.com/public');
          expect(response.headers.get('Cache-Control')).toBe(
            PRIVATE_CACHE_CONTROL,
          );
          expectDecodedRouteClass(response, 'private');
        },
      );
    } finally {
      manifestFailure = false;
    }
  });
});
