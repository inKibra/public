import {
  parseCacheControl,
  parseSiteDriverSiteManifest,
  type SiteDriverConfig,
  type SiteDriverSiteManifest,
  WELL_KNOWN_MANIFEST_PATH,
} from '@inkibra/site-driver-core';
import {
  resolveOriginRequestTarget,
  type SiteDriverOriginRequestTarget,
} from './config';
import { getDiscoveryNamespace } from './discovery-registry';
import {
  applyForwardedHostToken,
  applyServiceTokenHeaders,
} from './service-token';

type ManifestKvMetadata = { staleAt: number };

const MANIFEST_KEY_PREFIX = 'site-manifest:';
const MANIFEST_UNAVAILABLE_KEY_PREFIX = 'site-manifest-unavailable:';
/** CF Workers KV rejects expirationTtl < 60s; honor that floor. */
const MIN_EXPIRATION_TTL_SECONDS = 60;
/**
 * Origin manifest fetch budget. Without it, a wedged origin holds the
 * subrequest (and the user's fall-through request with it) for ~2 minutes
 * until Cloudflare kills it. 2s is generous for a healthy origin serving a
 * small JSON route and small enough that a sick origin degrades fast.
 */
const MANIFEST_FETCH_TIMEOUT_MS = 2_000;
/**
 * Negative-cache window after a failed refresh. One request per host per
 * window pays the (timeout-bounded) origin probe; everyone else inside the
 * window fails fast without contacting the origin. KV's TTL floor is the
 * natural retry cadence.
 */
const MANIFEST_UNAVAILABLE_TTL_SECONDS = MIN_EXPIRATION_TTL_SECONDS;

/**
 * Fetch the site manifest for a given host.
 *
 * KV-cached only when the origin's Cache-Control max-age meets KV's 60-second TTL floor. Once an entry reaches `staleAt`,
 * the current origin must successfully refresh it before it can authorize a
 * public cache generation or discovery artifact. Refresh failures return
 * `undefined`; stale public authority is never reused.
 *
 * Fetch failures, non-2xx, malformed JSON, and validation errors return
 * `undefined` and are negative-cached for MANIFEST_UNAVAILABLE_TTL_SECONDS:
 * while the tombstone lives, refresh is skipped entirely and callers get
 * `undefined` without an origin round-trip. Successful manifests are written
 * only when Cache-Control's max-age meets KV's TTL floor; failures are never
 * stored as manifests.
 */
export async function getSiteManifest(
  env: Record<string, unknown>,
  config: SiteDriverConfig,
  host: string,
  _ctx?: ExecutionContext,
): Promise<SiteDriverSiteManifest | undefined> {
  const bindingName = config.bindings.discoveryKv;
  if (!bindingName) {
    return fetchManifestDirect(env, config, host);
  }
  const kv = getDiscoveryNamespace(env, bindingName);
  if (!kv) {
    throw new Error(`Missing Site Driver KV binding: ${bindingName}`);
  }

  const cacheKey = manifestCacheKey(host);
  const entry = await kv.getWithMetadata<unknown, ManifestKvMetadata>(
    cacheKey,
    'json',
  );
  const now = Date.now();
  if (entry.value !== null) {
    const parsed = parseSiteDriverSiteManifest(entry.value);
    if (parsed.isErr()) {
      console.error('[Site Driver] Origin manifest unavailable', {
        host,
        origin: new URL(config.origin).origin,
        reason: 'manifest_validation_failed',
        errorName: 'Error',
      });
      return refreshUnlessTombstoned(env, config, host, kv);
    }
    if (entry.metadata && now >= entry.metadata.staleAt) {
      return refreshUnlessTombstoned(env, config, host, kv);
    }
    return parsed.value;
  }

  return refreshUnlessTombstoned(env, config, host, kv);
}

/**
 * Refresh gate: a live tombstone means a refresh failed within the last
 * MANIFEST_UNAVAILABLE_TTL_SECONDS — skip the origin entirely and fail fast.
 * On a failed refresh, write the tombstone (best-effort) so followers inside
 * the window don't re-probe a sick origin.
 */
async function refreshUnlessTombstoned(
  env: Record<string, unknown>,
  config: SiteDriverConfig,
  host: string,
  kv: KVNamespace,
): Promise<SiteDriverSiteManifest | undefined> {
  if ((await kv.get(manifestUnavailableKey(host))) !== null) {
    return undefined;
  }
  const manifest = await refreshAndStoreManifest(env, config, host, kv);
  if (!manifest) {
    // Best-effort: the tombstone is an optimization, not an answer. A KV
    // write failure must not convert the documented fail-closed `undefined`
    // into a thrown Worker error for callers that don't catch (router,
    // feeds, sitemap, OG).
    try {
      await kv.put(manifestUnavailableKey(host), '1', {
        expirationTtl: MANIFEST_UNAVAILABLE_TTL_SECONDS,
      });
    } catch (error) {
      console.error('[Site Driver] manifest tombstone write failed', {
        host,
        errorName: error instanceof Error ? error.name : 'UnknownError',
      });
    }
  }
  return manifest;
}

async function refreshAndStoreManifest(
  env: Record<string, unknown>,
  config: SiteDriverConfig,
  host: string,
  kv: KVNamespace,
): Promise<SiteDriverSiteManifest | undefined> {
  const target = resolveOriginRequestTarget(env, config, host);
  const response = await fetchManifestResponse(env, target, host);
  const manifest = await parseManifestResponse(response, host, target.origin);
  if (!manifest) return undefined;

  const { maxAge, staleWhileRevalidate } = parseCacheControl(
    response?.headers.get('Cache-Control'),
  );
  if (maxAge >= MIN_EXPIRATION_TTL_SECONDS) {
    const staleAt = Date.now() + maxAge * 1000;
    const expirationTtl = Math.max(
      MIN_EXPIRATION_TTL_SECONDS,
      maxAge + staleWhileRevalidate,
    );
    await kv.put(manifestCacheKey(host), JSON.stringify(manifest), {
      expirationTtl,
      metadata: { staleAt } satisfies ManifestKvMetadata,
    });
  }

  return manifest;
}

async function fetchManifestDirect(
  env: Record<string, unknown>,
  config: SiteDriverConfig,
  host: string,
): Promise<SiteDriverSiteManifest | undefined> {
  const target = resolveOriginRequestTarget(env, config, host);
  const response = await fetchManifestResponse(env, target, host);
  return parseManifestResponse(response, host, target.origin);
}

async function fetchManifestResponse(
  env: Record<string, unknown>,
  target: SiteDriverOriginRequestTarget,
  host: string,
): Promise<Response | undefined> {
  const url = new URL(WELL_KNOWN_MANIFEST_PATH, target.origin);
  const request = new Request(url.toString(), {
    method: 'GET',
    headers: { 'X-Forwarded-Host': host },
  });
  applyServiceTokenHeaders(request, env);
  applyForwardedHostToken(request, env);
  try {
    return await target.fetch(request, {
      signal: AbortSignal.timeout(MANIFEST_FETCH_TIMEOUT_MS),
    });
  } catch (error) {
    console.error('[Site Driver] Origin manifest unavailable', {
      host,
      origin: target.origin,
      reason: 'fetch_failed',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return undefined;
  }
}

async function parseManifestResponse(
  response: Response | undefined,
  host: string,
  origin: string,
): Promise<SiteDriverSiteManifest | undefined> {
  if (!response) return undefined;
  if (!response.ok) {
    console.error('[Site Driver] Origin manifest unavailable', {
      host,
      origin,
      reason: 'non_2xx',
      status: response.status,
    });
    return undefined;
  }

  let json: unknown;
  try {
    json = await response.json();
  } catch (error) {
    console.error('[Site Driver] Origin manifest unavailable', {
      host,
      origin,
      reason: 'malformed_json',
      errorName: error instanceof Error ? error.name : 'UnknownError',
    });
    return undefined;
  }

  const parsed = parseSiteDriverSiteManifest(json);
  if (parsed.isErr()) {
    console.error('[Site Driver] Origin manifest unavailable', {
      host,
      origin,
      reason: 'manifest_validation_failed',
      errorName: 'Error',
    });
    return undefined;
  }
  return parsed.value;
}

function manifestCacheKey(host: string): string {
  return `${MANIFEST_KEY_PREFIX}${host}`;
}

function manifestUnavailableKey(host: string): string {
  return `${MANIFEST_UNAVAILABLE_KEY_PREFIX}${host}`;
}
