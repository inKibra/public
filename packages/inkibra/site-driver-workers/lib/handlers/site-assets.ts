import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import { getSiteAssetBucketBindingName } from '../config';

type CacheConfig = {
  /** Sentinel for metadata-less objects: short TTL, safe for mutable paths. */
  assetSentinelTtl: number;
  assetSentinelStaleWhileRevalidate: number;
  manifestTtl: number;
  manifestStaleWhileRevalidate: number;
};

const DEFAULT_CACHE_CONFIG: CacheConfig = {
  assetSentinelTtl: 60,
  assetSentinelStaleWhileRevalidate: 300,
  manifestTtl: 60,
  manifestStaleWhileRevalidate: 300,
};

/**
 * Serve site assets (client bundles + manifest files) from R2. The R2 key is
 * prefixed by an "origin id" resolved from `config.assetOriginMap` (falling
 * back to the request hostname), so several hostnames that share one build
 * resolve to the same objects — matching the `<originId>/dist/...` keys the
 * build uploads under.
 */
export async function handleSiteAssetsRequest(
  request: Request,
  env: Record<string, unknown>,
  config: SiteDriverConfig,
): Promise<Response> {
  const bindingName = getSiteAssetBucketBindingName(config);
  if (!bindingName) {
    return new Response('Missing site-assets bucket binding configuration', {
      status: 500,
    });
  }
  const bucket = getR2Bucket(env, bindingName);
  if (!bucket) {
    return new Response(`Missing R2 bucket binding: ${bindingName}`, {
      status: 500,
    });
  }

  const url = new URL(request.url);
  const cacheConfig = DEFAULT_CACHE_CONFIG;
  const originId = config.assetOriginMap?.[url.hostname] ?? url.hostname;
  const r2Key = buildR2Key(originId, url.pathname);

  if (isManifestPath(url.pathname)) {
    return handleManifestRequest(request, bucket, r2Key, cacheConfig);
  }

  return handleAssetRequest(request, bucket, r2Key, cacheConfig);
}

function getR2Bucket(
  env: Record<string, unknown>,
  bindingName: string,
): R2Bucket | undefined {
  const value = env[bindingName];
  if (!value || typeof value !== 'object' || !('get' in value)) {
    return undefined;
  }
  return value as R2Bucket;
}

async function handleManifestRequest(
  request: Request,
  bucket: R2Bucket,
  r2Key: string,
  cacheConfig: CacheConfig,
): Promise<Response> {
  // Manifests are mutable (they roll on publish), so unlike immutable hashed
  // assets they carry a short TTL rather than `immutable`. Still worth an
  // edge-cache hit: without it the worker reads R2 on every request. The Cache
  // API honors `max-age`, so entries self-expire after `manifestTtl` and re-read
  // R2 — bounding staleness to the same window `Cache-Control` already advertises
  // downstream.
  // Cache API keys MUST be GET requests: `cache.put` rejects a HEAD-method
  // key outright (worker routes serve HEAD too — Cloudflare strips the body
  // from the Response for HEAD automatically, so a GET key is correct for
  // both). Keying by bare URL also avoids fragmenting the cache by request
  // headers.
  const cacheKey = new Request(request.url);
  const cache = (caches as CacheStorage & { default: Cache }).default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set('X-Cache-Storage', 'edge');
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  }

  const manifestObject = await bucket.get(r2Key);
  if (!manifestObject) {
    return new Response('Manifest not found', { status: 404 });
  }

  // Publish-stamped objects carry their Cache-Control as R2 metadata (the
  // build's knowledge travels with the object). Honor it when present; the
  // sentinel below is the fallback for metadata-less objects only (e.g.
  // Zerbly-published manifests), preserving their pre-stamping behavior.
  const stampedCacheControl = manifestObject.httpMetadata?.cacheControl;
  const body = await manifestObject.text();
  let version = 'unknown';
  try {
    const parsed = JSON.parse(body) as { version?: string };
    if (parsed.version) {
      version = parsed.version;
    }
  } catch {
    // Serve raw manifest content even if it is not JSON.
  }

  const response = new Response(body, {
    headers: {
      'Content-Type': 'application/json',
      'X-Version': version,
      'Cache-Control':
        stampedCacheControl ??
        `public, max-age=${cacheConfig.manifestTtl}, stale-while-revalidate=${cacheConfig.manifestStaleWhileRevalidate}`,
      'Access-Control-Allow-Origin': '*',
      'Cross-Origin-Resource-Policy': 'cross-origin',
      'X-Cache-Source': 'site-driver-site-assets',
      'X-Cache-Hit': 'hit',
      'X-Cache-Storage': 'r2',
    },
  });
  await cache.put(cacheKey, response.clone());
  return response;
}

async function handleAssetRequest(
  request: Request,
  bucket: R2Bucket,
  r2Key: string,
  cacheConfig: CacheConfig,
): Promise<Response> {
  // GET cache key for the same reason as handleManifestRequest above.
  const cacheKey = new Request(request.url);
  const cache = (caches as CacheStorage & { default: Cache }).default;
  const cached = await cache.match(cacheKey);
  if (cached) {
    const headers = new Headers(cached.headers);
    headers.set('X-Cache-Storage', 'edge');
    return new Response(cached.body, {
      status: cached.status,
      statusText: cached.statusText,
      headers,
    });
  }

  const r2Object = await bucket.get(r2Key);
  if (!r2Object) {
    return new Response('Not Found', { status: 404 });
  }

  const headers = new Headers();
  r2Object.writeHttpMetadata(headers);
  headers.set('etag', r2Object.httpEtag || r2Object.etag || '');
  // Cache policy has ONE owner: the publisher stamps Cache-Control on the
  // object at upload (per-publisher table: deployments/
  // site-assets-publisher-table.json, CI-validated). The Phase 2 filename
  // regex fallback is DELETED behind that gate — a metadata-less object now
  // serves the short sentinel regardless of its filename (never a year of
  // `immutable` inferred from a name).
  const stampedCacheControl = r2Object.httpMetadata?.cacheControl;
  headers.set(
    'Cache-Control',
    stampedCacheControl ??
      `public, max-age=${cacheConfig.assetSentinelTtl}, stale-while-revalidate=${cacheConfig.assetSentinelStaleWhileRevalidate}`,
  );
  headers.set('Access-Control-Allow-Origin', '*');
  headers.set('Cross-Origin-Resource-Policy', 'cross-origin');
  headers.set('Timing-Allow-Origin', '*');
  headers.set('X-Cache-Source', 'site-driver-site-assets');
  headers.set('X-Cache-Hit', 'hit');
  headers.set('X-Cache-Storage', 'r2');

  const response = new Response(r2Object.body, { headers });
  await cache.put(cacheKey, response.clone());
  return response;
}

function isManifestPath(pathname: string): boolean {
  return (
    /\/manifest-[^/]+\.json$/.test(pathname) ||
    pathname.endsWith('/.ios-app-manifest.json') ||
    pathname.endsWith('/.ios-app-bundle-manifest.json')
  );
}

function buildR2Key(originId: string, pathname: string): string {
  const path = pathname.replace(/^\//, '');
  return `${originId}/${path}`;
}
