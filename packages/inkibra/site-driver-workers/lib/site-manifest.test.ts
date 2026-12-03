import { describe, expect, mock, test } from 'bun:test';
import {
  applyEdgePolicyHeaders,
  cacheControlForRouteClass,
  type SiteDriverConfig,
  type SiteDriverSiteManifest,
} from '@inkibra/site-driver-core';
import { getSiteManifest } from './site-manifest';
import { fetchValidatedPublicOriginPage } from './handlers/public-origin-page';

type ManifestKvMetadata = { staleAt: number };

type ManifestPutCall = {
  key: string;
  value: string;
  options?: { expirationTtl?: number; metadata?: ManifestKvMetadata };
};

const HOST = 'tenant.example.com';
const NOW = 1_700_000_000_000;
const ORIGIN = 'https://origin.example.test';
const CONFIG_ORIGIN = `${ORIGIN}/internal-origin-path?tenant_secret=do-not-log`;
const MANIFEST_URL = `${ORIGIN}/.well-known/site-driver.json`;
const MANIFEST_UNAVAILABLE_LOG_MESSAGE =
  '[Site Driver] Origin manifest unavailable';

const CACHED_MANIFEST: SiteDriverSiteManifest = {
  deploymentId: 'cached-deployment',
  siteName: 'Cached Site',
  feeds: [],
};

const REFRESHED_MANIFEST: SiteDriverSiteManifest = {
  deploymentId: 'refreshed-deployment',
  siteName: 'Refreshed Site',
  feeds: [
    {
      key: 'main',
      path: '/feed-main.xml',
      format: 'rss',
      title: 'Main Feed',
    },
  ],
};

function createConfig(
  overrides: Partial<SiteDriverConfig> = {},
): SiteDriverConfig {
  return {
    configVersion: 'site-manifest-tests',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'router',
      },
    ],
    origin: CONFIG_ORIGIN,
    bindings: { discoveryKv: 'DISCOVERY' },
    ...overrides,
  };
}

function createManifestResponse(
  manifest: SiteDriverSiteManifest,
  cacheControl = 'public, max-age=120, stale-while-revalidate=30',
): Response {
  return Response.json(manifest, {
    headers: { 'Cache-Control': cacheControl },
  });
}

class ManifestKvFixture {
  readonly putCalls: ManifestPutCall[] = [];
  private cachedValue: SiteDriverSiteManifest | null = null;
  private cachedMetadata: ManifestKvMetadata | null = null;
  private readonly rawValues = new Map<string, string>();
  throwOnUnavailablePut = false;

  seed(value: SiteDriverSiteManifest, metadata: ManifestKvMetadata): void {
    this.cachedValue = value;
    this.cachedMetadata = metadata;
  }

  seedRaw(key: string, value: string): void {
    this.rawValues.set(key, value);
  }

  async get(key: string): Promise<string | null> {
    return this.rawValues.get(key) ?? null;
  }

  async list(): Promise<{ keys: []; list_complete: true }> {
    return { keys: [], list_complete: true };
  }

  async getWithMetadata<Value = unknown, Metadata = unknown>(
    _key: string,
    _type?: 'json',
  ): Promise<{ value: Value | null; metadata: Metadata | null }> {
    return {
      value: this.cachedValue as Value | null,
      metadata: this.cachedMetadata as Metadata | null,
    };
  }

  async put(
    key: string,
    value: string,
    options?: ManifestPutCall['options'],
  ): Promise<void> {
    this.putCalls.push({ key, value, options });
    if (key.startsWith('site-manifest-unavailable:')) {
      if (this.throwOnUnavailablePut) {
        throw new Error('tombstone write unavailable');
      }
      this.rawValues.set(key, value);
      return;
    }
    this.cachedValue = JSON.parse(value) as SiteDriverSiteManifest;
    this.cachedMetadata = options?.metadata ?? null;
  }
}

class OriginFetchFixture {
  readonly requests: Request[] = [];
  readonly inits: RequestInit[] = [];

  constructor(
    private readonly respond: (request: Request) => Promise<Response>,
  ) {}

  fetch: typeof fetch = Object.assign(
    async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const request =
        input instanceof Request ? input : new Request(input.toString(), init);
      this.requests.push(request);
      this.inits.push(init ?? {});
      return this.respond(request);
    },
    { preconnect() {} },
  );
}

async function withManifestHarness<T>(
  args: {
    kv: ManifestKvFixture;
    fetchFixture: OriginFetchFixture;
    env?: Record<string, unknown>;
    now?: number;
  },
  run: (env: Record<string, unknown>) => Promise<T>,
): Promise<T> {
  const previousFetch = globalThis.fetch;
  const previousDateNow = Date.now;
  globalThis.fetch = args.fetchFixture.fetch;
  Date.now = () => args.now ?? NOW;
  try {
    return await run({ DISCOVERY: args.kv, ...(args.env ?? {}) });
  } finally {
    globalThis.fetch = previousFetch;
    Date.now = previousDateNow;
  }
}

describe('getSiteManifest cache freshness', () => {
  test('returns a fresh cached manifest without contacting origin', async () => {
    const kv = new ManifestKvFixture();
    kv.seed(CACHED_MANIFEST, { staleAt: NOW + 1 });
    const origin = new OriginFetchFixture(async () => {
      throw new Error('fresh cache must not fetch origin manifest');
    });

    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toEqual(CACHED_MANIFEST);
    expect(origin.requests).toHaveLength(0);
    expect(kv.putCalls).toHaveLength(0);
  });

  test('fetches a cutover host manifest through its Worker service binding', async () => {
    const kv = new ManifestKvFixture();
    const globalOrigin = new OriginFetchFixture(async () => {
      throw new Error('configured service origin must bypass global fetch');
    });
    const serviceOrigin = new OriginFetchFixture(async () =>
      createManifestResponse(REFRESHED_MANIFEST),
    );
    const config = createConfig({
      bindings: {},
      originServices: {
        [HOST]: {
          binding: 'TENANT_ORIGIN',
          service: 'tenant-site',
        },
      },
    });

    const result = await withManifestHarness(
      {
        kv,
        fetchFixture: globalOrigin,
        env: { TENANT_ORIGIN: { fetch: serviceOrigin.fetch } },
      },
      (env) => getSiteManifest(env, config, HOST),
    );

    expect(result).toEqual(REFRESHED_MANIFEST);
    expect(globalOrigin.requests).toHaveLength(0);
    expect(serviceOrigin.requests).toHaveLength(1);
    expect(serviceOrigin.requests[0]?.url).toBe(
      `https://${HOST}/.well-known/site-driver.json`,
    );
  });

  test('does not fall back when a configured origin service binding is missing', async () => {
    const kv = new ManifestKvFixture();
    const globalOrigin = new OriginFetchFixture(async () =>
      createManifestResponse(REFRESHED_MANIFEST),
    );
    const config = createConfig({
      bindings: {},
      originServices: {
        [HOST]: {
          binding: 'TENANT_ORIGIN',
          service: 'tenant-site',
        },
      },
    });

    await expect(
      withManifestHarness({ kv, fetchFixture: globalOrigin }, (env) =>
        getSiteManifest(env, config, HOST),
      ),
    ).rejects.toThrow(
      'Missing Site Driver origin service binding: TENANT_ORIGIN',
    );
    expect(globalOrigin.requests).toHaveLength(0);
  });

  test('refreshes at the staleAt boundary and stores the refreshed manifest', async () => {
    const kv = new ManifestKvFixture();
    kv.seed(CACHED_MANIFEST, { staleAt: NOW });
    const origin = new OriginFetchFixture(async () =>
      createManifestResponse(REFRESHED_MANIFEST),
    );

    const result = await withManifestHarness(
      {
        kv,
        fetchFixture: origin,
        env: {
          CF_ACCESS_CLIENT_ID: 'client-id',
          CF_ACCESS_CLIENT_SECRET: 'client-secret',
          SITE_DRIVER_FORWARDED_HOST_TOKEN: 'manifest-forwarded-token',
        },
      },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toEqual(REFRESHED_MANIFEST);
    expect(origin.requests).toHaveLength(1);
    expect(origin.requests[0]?.url).toBe(MANIFEST_URL);
    expect(origin.requests[0]?.headers.get('x-forwarded-host')).toBe(HOST);
    expect(
      origin.requests[0]?.headers.get('x-site-driver-forwarded-token'),
    ).toBe('manifest-forwarded-token');
    expect(origin.requests[0]?.headers.get('cf-access-client-id')).toBe(
      'client-id',
    );
    expect(origin.requests[0]?.headers.get('cf-access-client-secret')).toBe(
      'client-secret',
    );
    expect(origin.inits[0]?.signal).toBeInstanceOf(AbortSignal);
    expect(kv.putCalls).toHaveLength(1);
    const putCall = kv.putCalls[0];
    expect(putCall?.key).toBe(`site-manifest:${HOST}`);
    expect(putCall ? JSON.parse(putCall.value) : undefined).toEqual(
      REFRESHED_MANIFEST,
    );
    expect(putCall?.options).toEqual({
      expirationTtl: 150,
      metadata: { staleAt: NOW + 120_000 },
    });
  });

  test('tombstone with a stale entry suppresses the origin refresh', async () => {
    const kv = new ManifestKvFixture();
    kv.seed(CACHED_MANIFEST, { staleAt: NOW });
    kv.seedRaw(`site-manifest-unavailable:${HOST}`, '1');
    const origin = new OriginFetchFixture(async () => {
      throw new Error('tombstoned refresh must not fetch origin manifest');
    });

    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toBeUndefined();
    expect(origin.requests).toHaveLength(0);
    expect(kv.putCalls).toHaveLength(0);
  });

  test('tombstone with a missing entry suppresses the origin refresh', async () => {
    const kv = new ManifestKvFixture();
    kv.seedRaw(`site-manifest-unavailable:${HOST}`, '1');
    const origin = new OriginFetchFixture(async () => {
      throw new Error('tombstoned refresh must not fetch origin manifest');
    });

    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toBeUndefined();
    expect(origin.requests).toHaveLength(0);
    expect(kv.putCalls).toHaveLength(0);
  });

  test('a fresh entry wins over a tombstone without contacting origin', async () => {
    const kv = new ManifestKvFixture();
    kv.seed(CACHED_MANIFEST, { staleAt: NOW + 1 });
    kv.seedRaw(`site-manifest-unavailable:${HOST}`, '1');
    const origin = new OriginFetchFixture(async () => {
      throw new Error('fresh cache must not fetch origin manifest');
    });

    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toEqual(CACHED_MANIFEST);
    expect(origin.requests).toHaveLength(0);
    expect(kv.putCalls).toHaveLength(0);
  });

  test('direct-fetches the origin manifest when no discovery KV binding is configured', async () => {
    const kv = new ManifestKvFixture();
    const origin = new OriginFetchFixture(async () =>
      createManifestResponse(REFRESHED_MANIFEST),
    );
    const config: SiteDriverConfig = { ...createConfig(), bindings: {} };

    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, config, HOST),
    );

    expect(result).toEqual(REFRESHED_MANIFEST);
    expect(origin.requests).toHaveLength(1);
    expect(origin.requests[0]?.url).toBe(MANIFEST_URL);
    expect(kv.putCalls).toHaveLength(0);
  });

  test('throws a controlled error when the configured discovery KV binding is unavailable', async () => {
    const kv = new ManifestKvFixture();
    const origin = new OriginFetchFixture(async () => {
      throw new Error('missing configured KV binding must not fetch origin');
    });

    await expect(
      withManifestHarness(
        {
          kv,
          fetchFixture: origin,
          env: { DISCOVERY: undefined },
        },
        (env) => getSiteManifest(env, createConfig(), HOST),
      ),
    ).rejects.toThrow('Missing Site Driver KV binding: DISCOVERY');
    expect(origin.requests).toHaveLength(0);
    expect(kv.putCalls).toHaveLength(0);
  });

  const staleRefreshFailures: Array<{
    name: string;
    respond: (request: Request) => Promise<Response>;
    expectedDetails: Record<string, unknown>;
  }> = [
    {
      name: 'fetch failure',
      respond: async () => {
        throw new TypeError(
          'origin unavailable at /internal-origin-path?tenant_secret=do-not-log',
        );
      },
      expectedDetails: {
        host: HOST,
        origin: ORIGIN,
        reason: 'fetch_failed',
        errorName: 'TypeError',
      },
    },
    {
      name: 'non-2xx response',
      respond: async () => new Response('origin error', { status: 503 }),
      expectedDetails: {
        host: HOST,
        origin: ORIGIN,
        status: 503,
        reason: 'non_2xx',
      },
    },
    {
      name: 'malformed JSON',
      respond: async () =>
        new Response('{', {
          headers: { 'Content-Type': 'application/json' },
        }),
      expectedDetails: {
        host: HOST,
        origin: ORIGIN,
        reason: 'malformed_json',
        errorName: 'SyntaxError',
      },
    },
    {
      name: 'invalid manifest',
      respond: async () => Response.json({ deploymentId: '' }),
      expectedDetails: {
        host: HOST,
        origin: ORIGIN,
        reason: 'manifest_validation_failed',
        errorName: 'Error',
      },
    },
  ];

  for (const { name, respond, expectedDetails } of staleRefreshFailures) {
    test(`returns undefined instead of a stale manifest when refresh returns ${name}`, async () => {
      const kv = new ManifestKvFixture();
      kv.seed(CACHED_MANIFEST, { staleAt: NOW });
      const origin = new OriginFetchFixture(respond);
      const originalError = console.error;
      const consoleErrorSpy = mock((..._args: unknown[]) => {});
      console.error = consoleErrorSpy;

      try {
        const result = await withManifestHarness(
          { kv, fetchFixture: origin },
          (env) => getSiteManifest(env, createConfig(), HOST),
        );

        expect(result).toBeUndefined();
        expect(origin.requests).toHaveLength(1);
        expect(
          origin.requests[0]?.headers.get('x-site-driver-forwarded-token'),
        ).toBeNull();
        expect(kv.putCalls).toEqual([
          {
            key: `site-manifest-unavailable:${HOST}`,
            value: '1',
            options: { expirationTtl: 60 },
          },
        ]);
        expect(await kv.get(`site-manifest-unavailable:${HOST}`)).toBe('1');
        expect(consoleErrorSpy.mock.calls[0]).toEqual([
          MANIFEST_UNAVAILABLE_LOG_MESSAGE,
          expectedDetails,
        ]);
        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
      } finally {
        console.error = originalError;
      }
    });
  }
});

test('tombstone write failure still resolves undefined and is logged', async () => {
  const kv = new ManifestKvFixture();
  kv.throwOnUnavailablePut = true;
  kv.seed(CACHED_MANIFEST, { staleAt: NOW });
  const origin = new OriginFetchFixture(
    async () => new Response('origin error', { status: 503 }),
  );
  const originalError = console.error;
  const consoleErrorSpy = mock((..._args: unknown[]) => {});
  console.error = consoleErrorSpy;

  try {
    const result = await withManifestHarness(
      { kv, fetchFixture: origin },
      (env) => getSiteManifest(env, createConfig(), HOST),
    );

    expect(result).toBeUndefined();
    expect(kv.putCalls).toEqual([
      {
        key: `site-manifest-unavailable:${HOST}`,
        value: '1',
        options: { expirationTtl: 60 },
      },
    ]);
    expect(consoleErrorSpy.mock.calls).toContainEqual([
      '[Site Driver] manifest tombstone write failed',
      { host: HOST, errorName: 'Error' },
    ]);
  } finally {
    console.error = originalError;
  }
});

test('fetches a PDF template page through the host origin service binding', async () => {
  const kv = new ManifestKvFixture();
  const globalOrigin = new OriginFetchFixture(async () => {
    throw new Error('configured service origin must bypass global fetch');
  });
  const serviceOrigin = new OriginFetchFixture(async () => {
    const headers = new Headers({
      'Cache-Control': cacheControlForRouteClass('public-ssr'),
      'Content-Type': 'text/html; charset=utf-8',
    });
    applyEdgePolicyHeaders(headers, {
      routeClass: 'public-ssr',
      canonicalKey: 'page:/labs/print/community-flyer',
      discoverability: { sitemap: false, feed: false, og: false },
    });
    return new Response('<template data-pdf-template>flyer</template>', {
      headers,
    });
  });
  const config = createConfig({
    bindings: {},
    originServices: {
      [HOST]: {
        binding: 'TENANT_ORIGIN',
        service: 'tenant-site',
      },
    },
  });
  const canonicalPage = new URL(`https://${HOST}/labs/print/community-flyer`);

  const result = await withManifestHarness(
    {
      kv,
      fetchFixture: globalOrigin,
      env: { TENANT_ORIGIN: { fetch: serviceOrigin.fetch } },
    },
    (env) =>
      fetchValidatedPublicOriginPage({
        env,
        config,
        host: HOST,
        canonicalPage,
        publicRouteRules: [
          { pattern: '/labs/print/*', routeClass: 'public-ssr' },
        ],
        readHtml: true,
        authorizePdfRender: true,
      }),
  );

  expect(result?.html).toContain('data-pdf-template');
  expect(globalOrigin.requests).toHaveLength(0);
  expect(serviceOrigin.requests).toHaveLength(1);
  expect(serviceOrigin.requests[0]?.url).toBe(canonicalPage.href);
});
