import { describe, expect, test } from 'bun:test';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import { handleSiteAssetsRequest } from './site-assets';

type StoredObject = {
  body: string;
  etag?: string;
  httpMetadata?: { contentType?: string; cacheControl?: string };
};

/** Minimal R2Bucket double: records keys, mimics `writeHttpMetadata` the way
 *  the real binding does (only stamped fields are written). */
class FakeR2Bucket {
  readonly getKeys: string[] = [];
  constructor(private readonly objects: Record<string, StoredObject>) {}

  async get(key: string) {
    this.getKeys.push(key);
    const stored = this.objects[key];
    if (!stored) {
      return null;
    }
    return {
      body: stored.body,
      httpEtag: stored.etag ? `"${stored.etag}"` : '',
      etag: stored.etag ?? '',
      httpMetadata: stored.httpMetadata,
      async text() {
        return stored.body;
      },
      writeHttpMetadata(headers: Headers) {
        if (stored.httpMetadata?.contentType) {
          headers.set('Content-Type', stored.httpMetadata.contentType);
        }
        if (stored.httpMetadata?.cacheControl) {
          headers.set('Cache-Control', stored.httpMetadata.cacheControl);
        }
      },
    };
  }
}

async function serve(
  url: string,
  objects: Record<string, StoredObject>,
  method: 'GET' | 'HEAD' = 'GET',
): Promise<{
  response: Response;
  bucket: FakeR2Bucket;
  edgePuts: {
    url: string;
    method: string;
    cacheControl: string | null;
  }[];
}> {
  const bucket = new FakeR2Bucket(objects);
  const edgePuts: {
    url: string;
    method: string;
    cacheControl: string | null;
  }[] = [];
  const cacheStorage = {
    default: {
      async match() {
        return undefined;
      },
      async put(key: Request, response: Response) {
        if (key.method !== 'GET') {
          throw new TypeError('Cache API keys must use GET');
        }
        edgePuts.push({
          url: key.url,
          method: key.method,
          cacheControl: response.headers.get('Cache-Control'),
        });
      },
    },
  };
  const previousCaches = globalThis.caches;
  Object.assign(globalThis, { caches: cacheStorage });
  try {
    const config: SiteDriverConfig = {
      configVersion: 'site-assets-tests',
      scriptName: 'site-driver',
      routes: [
        {
          zoneName: 'example.com',
          hostPattern: '*',
          pathPattern: '/dist/*',
          handler: 'siteAssets',
        },
      ],
      origin: 'https://origin.example.test',
      bindings: { siteAssetBucket: 'SITE_ASSETS' },
      // app.example.com shares inkibra.com's build; any OTHER hostname falls
      // back to itself as the origin id (the tenant-per-host Zerbly shape).
      assetOriginMap: { 'app.example.com': 'inkibra.com' },
    };
    const response = await handleSiteAssetsRequest(
      new Request(url, { method }),
      { SITE_ASSETS: bucket },
      config,
    );
    return { response, bucket, edgePuts };
  } finally {
    Object.assign(globalThis, { caches: previousCaches });
  }
}

describe('site-assets asset requests', () => {
  test('publish-stamped Cache-Control wins (cache policy travels with the object)', async () => {
    const { response, edgePuts } = await serve(
      'https://app.example.com/dist/inkibra/app.client.x55hpwwv.js',
      {
        'inkibra.com/dist/inkibra/app.client.x55hpwwv.js': {
          body: 'js-bytes',
          etag: 'abc123',
          httpMetadata: {
            contentType: 'text/javascript',
            // Deliberately NOT the value the hashed-path heuristic would pick:
            // proves the stamp is preferred, not merely coincident.
            cacheControl: 'public, max-age=123',
          },
        },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe('public, max-age=123');
    expect(response.headers.get('Content-Type')).toBe('text/javascript');
    expect(response.headers.get('etag')).toBe('"abc123"');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(edgePuts).toHaveLength(1);
    expect(edgePuts[0]?.cacheControl).toBe('public, max-age=123');
  });

  test('AFTER the publisher-table gate: an unstamped object serves the sentinel even at a content-hashed path (regex fallback deleted)', async () => {
    const { response } = await serve(
      'https://app.example.com/dist/inkibra/app.client.x55hpwwv.js',
      {
        'inkibra.com/dist/inkibra/app.client.x55hpwwv.js': {
          body: 'js-bytes',
          etag: 'abc123',
        },
      },
    );
    // Pre-gate this served `public, max-age=31536000, immutable` from the
    // filename heuristic; the deletion makes metadata the ONLY immutability
    // source, so a metadata-less object degrades to the safe sentinel.
    expect(response.headers.get('Cache-Control')).toBe(
      'public, max-age=60, stale-while-revalidate=300',
    );
  });

  test('unstamped unhashed asset serves the sentinel (unchanged across the gate)', async () => {
    const { response, bucket } = await serve(
      'https://tenant.zerbly.site/dist/site/logo.png',
      {
        'tenant.zerbly.site/dist/site/logo.png': {
          body: 'png-bytes',
          etag: 'zzz',
          httpMetadata: { contentType: 'image/png' },
        },
      },
    );
    // Host-fallback origin id: the hostname itself keys the bucket.
    expect(bucket.getKeys).toEqual(['tenant.zerbly.site/dist/site/logo.png']);
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'public, max-age=60, stale-while-revalidate=300',
    );
    expect(response.headers.get('Content-Type')).toBe('image/png');
    expect(response.headers.get('etag')).toBe('"zzz"');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(response.headers.get('Cross-Origin-Resource-Policy')).toBe(
      'cross-origin',
    );
    expect(response.headers.get('Timing-Allow-Origin')).toBe('*');
    expect(response.headers.get('X-Cache-Source')).toBe(
      'site-driver-site-assets',
    );
  });

  test('missing asset object 404s', async () => {
    const { response } = await serve(
      'https://app.example.com/dist/inkibra/missing.js',
      {},
    );
    expect(response.status).toBe(404);
  });

  test('HEAD request caches an existing asset with a GET key', async () => {
    const { response, edgePuts } = await serve(
      'https://app.example.com/dist/inkibra/existing.js',
      {
        'inkibra.com/dist/inkibra/existing.js': {
          body: 'js-bytes',
          httpMetadata: { contentType: 'text/javascript' },
        },
      },
      'HEAD',
    );
    expect(response.status).toBe(200);
    expect(edgePuts).toEqual([
      {
        url: 'https://app.example.com/dist/inkibra/existing.js',
        method: 'GET',
        cacheControl: 'public, max-age=60, stale-while-revalidate=300',
      },
    ]);
  });
});

describe('site-assets manifest requests', () => {
  test('publish-stamped versioned manifest serves the stamp with X-Version from the body', async () => {
    const { response, edgePuts } = await serve(
      'https://app.example.com/dist/inkibra/manifest-1.0.0-dep1.json',
      {
        'inkibra.com/dist/inkibra/manifest-1.0.0-dep1.json': {
          body: JSON.stringify({ version: '1.0.0' }),
          httpMetadata: {
            contentType: 'application/json',
            cacheControl: 'public, max-age=31536000, immutable',
          },
        },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'public, max-age=31536000, immutable',
    );
    expect(response.headers.get('X-Version')).toBe('1.0.0');
    expect(response.headers.get('Content-Type')).toBe('application/json');
    expect(response.headers.get('Access-Control-Allow-Origin')).toBe('*');
    expect(edgePuts).toHaveLength(1);
    expect(edgePuts[0]?.cacheControl).toBe(
      'public, max-age=31536000, immutable',
    );
  });

  test('unstamped manifest (Zerbly shape) falls back to the manifest sentinel', async () => {
    const { response } = await serve(
      'https://tenant.zerbly.site/.ios-app-manifest.json',
      {
        'tenant.zerbly.site/.ios-app-manifest.json': {
          body: JSON.stringify({ version: '2.2.2' }),
        },
      },
    );
    expect(response.status).toBe(200);
    expect(response.headers.get('Cache-Control')).toBe(
      'public, max-age=60, stale-while-revalidate=300',
    );
    expect(response.headers.get('X-Version')).toBe('2.2.2');
  });

  test('missing manifest object 404s', async () => {
    const { response } = await serve(
      'https://app.example.com/dist/inkibra/manifest-9.9.9-nope.json',
      {},
    );
    expect(response.status).toBe(404);
  });
});
