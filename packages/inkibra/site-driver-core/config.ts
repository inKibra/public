/**
 * Site Driver edge worker configuration.
 *
 * The Site Driver is a **tenant-unaware authenticating edge proxy** for one
 * Cloudflare zone. It has no knowledge of individual tenants or sites.
 * Tenant identity lives entirely at the origin; the edge uses the request
 * hostname as the cache namespace.
 */

export type SiteDriverRouteHandler =
  'router' | 'cdn' | 'siteAssets' | 'staticSite';

/**
 * A single Cloudflare worker route binding.
 *
 * Routes match `{hostPattern}{pathPattern}` against incoming requests.
 * `handler` selects which in-worker handler serves the request.
 */
export type SiteDriverRoute = {
  zoneName: string;
  hostPattern: string;
  pathPattern: string;
  handler: SiteDriverRouteHandler;
};

/**
 * Static per-deployment config injected into the worker as
 * `SITE_DRIVER_CONFIG_JSON`. Contains zero tenant identity.
 */
export type SiteDriverConfig = {
  /** Config version tag for the worker script itself (not per-tenant).
   *  Distinct from `manifest.deploymentId` which is the per-tenant cache
   *  generation key. `configVersion` changes when the worker's static
   *  config changes (routes, origin, bindings); it has no runtime behavior
   *  and is only used as an audit/output tag. */
  configVersion: string;
  /** Wrangler/worker script name. */
  scriptName: string;
  /** Worker routes bound on the zone. */
  routes: SiteDriverRoute[];
  /** Hostnames the worker refuses to handle — exclusion routes should
   *  be installed at the CF level so these never reach the worker. */
  excludeHostnames?: string[];
  /** Single origin base URL all requests proxy to. Tenant dispatch happens
   *  at the origin via `X-Forwarded-Host`. */
  origin: string;
  /** Base URL for the `staticSite` handler — a static origin (e.g. a
   *  Cloudflare Pages project) that matched routes proxy to. Lets the Site
   *  Driver serve a marketing/static site alongside the SSR `origin` on the
   *  same zone, replacing a separate app-vs-pages router worker. Required when
   *  any route uses `handler: 'staticSite'`. */
  staticSiteOrigin?: string;
  /** When true, this deployment is non-indexable: the edge (router handler)
   *  emits `X-Robots-Tag: noindex` on responses. Used by preview/staging
   *  stacks so crawlers never index them. Applied at the edge, NOT the origin,
   *  so preview stacks never fork origin config for it. */
  noindex?: boolean;
  /** When set (the shared PREVIEW worker), discovery presentation records are
   *  written with this KV expiration (seconds) so records for torn-down
   *  ephemeral preview hosts expire rather than leak. Left unset on prod so
   *  records stay durable. OG R2 objects expire via a bucket lifecycle rule
   *  configured at deploy time (R2 has no per-object TTL API). */
  previewRecordTtlSeconds?: number;
  /** Optional map of request hostname → asset "origin id" (a shared asset
   *  namespace). The `siteAssets` handler keys R2 by this id instead of the
   *  raw hostname, so several hostnames that share one build (e.g. a root
   *  domain plus its `www`/app subdomains) resolve to the same objects — the
   *  keys the build uploads under (`<originId>/dist/...`). When a host is not
   *  listed (or the map is unset) the handler falls back to keying by the full
   *  request hostname, which is the tenant-per-host default (e.g. Zerbly). */
  assetOriginMap?: Record<string, string>;
  /** Optional map of alias hostname → canonical hostname for the static
   *  site. A `staticSite` request on an alias host (e.g. `www.tonetempo.com`)
   *  moves permanently to the canonical host, path and query kept, so the
   *  marketing site has one URL per page. Router routes on the alias (app
   *  prefixes) are unaffected. */
  staticSiteCanonicalHosts?: Record<string, string>;
  /** Optional map of public hostname → Worker service binding used as that
   * host's origin. Hosts not listed continue to use `origin`. */
  originServices?: Record<
    string,
    {
      /** Worker environment binding name. */
      binding: string;
      /** Target Cloudflare Worker service name. */
      service: string;
    }
  >;
  /** Worker binding names (wrangler will map them to concrete resources). */
  bindings: {
    /** KV namespace for per-host discovery records + manifest cache. */
    discoveryKv?: string;
    /** R2 bucket used for rendered OG and PDF artifact caches. */
    renderedArtifactBucket?: string;
    /** R2 bucket used for site-assets handler. */
    siteAssetBucket?: string;
    /** Map of URL-path bucket name → worker R2 binding name. */
    blobBucketMap?: Record<string, string>;
  };
};

export function parseSiteDriverConfig(json: string): SiteDriverConfig {
  const parsed = JSON.parse(json) as SiteDriverConfig;
  if (!parsed.scriptName)
    throw new Error('SiteDriverConfig.scriptName is required');
  if (!parsed.origin) throw new Error('SiteDriverConfig.origin is required');
  if (!Array.isArray(parsed.routes))
    throw new Error('SiteDriverConfig.routes must be an array');
  if (
    parsed.routes.some((route) => route.handler === 'staticSite') &&
    !parsed.staticSiteOrigin
  ) {
    throw new Error(
      'SiteDriverConfig.staticSiteOrigin is required when a route uses the staticSite handler',
    );
  }
  for (const [host, originService] of Object.entries(
    parsed.originServices ?? {},
  )) {
    if (
      host.length === 0 ||
      typeof originService?.binding !== 'string' ||
      originService.binding.length === 0 ||
      typeof originService.service !== 'string' ||
      originService.service.length === 0
    ) {
      throw new Error(
        `SiteDriverConfig.originServices.${host || '<empty>'} requires binding and service`,
      );
    }
  }
  // Phase 8: route-class payload no longer rides deploy config — per-host
  // publicRouteRules arrive on the site-manifest wire. A config that still
  // carries routeRules is a stale deploy generation; fail loudly.
  if (
    'routeRules' in parsed &&
    parsed['routeRules' as keyof SiteDriverConfig] !== undefined
  ) {
    throw new Error(
      'SiteDriverConfig.routeRules was removed; per-host publicRouteRules ride the site manifest',
    );
  }
  if (
    parsed.bindings &&
    'ogImageBucket' in parsed.bindings &&
    parsed.bindings['ogImageBucket' as keyof typeof parsed.bindings] !==
      undefined
  ) {
    throw new Error(
      'SiteDriverConfig.bindings.ogImageBucket was renamed to renderedArtifactBucket',
    );
  }
  return parsed;
}
