/**
 * Per-host site manifest served by the origin at `/.well-known/site-driver.json`.
 *
 * The Site Driver worker fetches this document for each request host, caches
 * it in KV per the origin's `Cache-Control`, and uses `deploymentId` as part
 * of every response cache key so a new publish naturally invalidates stale
 * edge entries without a CF Cache Purge API call.
 */

import { err, ok, type Result } from 'neverthrow';
import type { IValidation } from 'typia/lib/module';
import type { JsonObject } from '@inkibra/api-base/json-value';
import { validateSiteDriverSiteManifestWire } from './site-manifest.schemas';
import type { RoutePolicyManifestEntry, RoutePolicyRule } from './artifacts';
export type SiteDriverFeedFormat = 'rss' | 'atom';

export type SiteDriverFeedVisibility = 'public' | 'private';

export type SiteDriverSiteFeed = {
  /** Stable identifier referenced by page presentation feed memberships. */
  key: string;
  /** URL path at which the feed is served.
   *  MUST match `/^\/feed-[a-z0-9-]+\.xml$/` — validated at parse time. */
  path: string;
  format: SiteDriverFeedFormat;
  title: string;
  description?: string;
  /** 'private' feeds are omitted from <link rel="alternate"> discovery
   *  but still served at their path. */
  visibility?: SiteDriverFeedVisibility;
};

/**
 * Reserved feed path convention. Tenants cannot serve content pages that
 * collide with this pattern.
 */
export const FEED_PATH_PATTERN = /^\/feed-[a-z0-9-]+\.xml$/;

/** Reserved sitemap path — tenants cannot override. */
export const SITEMAP_PATH = '/sitemap.xml';

/** Reserved static manifest path. */
export const WELL_KNOWN_MANIFEST_PATH = '/.well-known/site-driver.json';

export function isFeedPath(pathname: string): boolean {
  return FEED_PATH_PATTERN.test(pathname);
}

export function getFeedContentType(
  format: SiteDriverFeedFormat,
): 'application/rss+xml' | 'application/atom+xml' {
  return format === 'atom' ? 'application/atom+xml' : 'application/rss+xml';
}

export type SiteDriverSiteManifest = {
  /** Cache generation key. Changes on every publish. Every edge cache key for
   *  this host includes this value, so a new publish makes old entries
   *  unreachable (they LRU out naturally). */
  deploymentId: string;

  // Identity
  siteName?: string;
  siteDescription?: string;
  canonicalHost?: string;
  lang?: string;
  themeColor?: string;

  feeds?: SiteDriverSiteFeed[];

  ogDefaults?: {
    imageUrl?: string;
    type?: string;
    twitterCard?: 'summary' | 'summary_large_image';
    twitterSite?: string;
  };

  // Reserved for future edge handlers. Present in the type so the manifest
  // schema is complete; not read by the worker yet.
  robots?: { disallow?: string[]; sitemapUrl?: string };
  icons?: {
    favicon?: string;
    appleTouchIcon?: string;
    maskIcon?: { path: string; color?: string };
  };
  webManifest?: { path?: string; content?: JsonObject };

  /**
   * Positive allowlist of publicly cacheable routes for THIS host (Phase 8:
   * route-class truth rides the wire; the worker's config carries no route
   * payload). Patterns are rooted; classes are PUBLIC ONLY — everything
   * unmatched is private by default at the edge. The wire carries nothing
   * richer than pattern + routeClass.
   */
  publicRouteRules?: RoutePolicyRule[];
};

export type SiteDriverSiteManifestParseFailure =
  | {
      readonly kind: 'shape';
      readonly errors: readonly IValidation.IError[];
    }
  | {
      readonly kind: 'invariant';
      readonly message: string;
    };

export function buildSiteDriverSiteManifest<
  const T extends SiteDriverSiteManifest,
>(manifest: T): T {
  validateSiteDriverSiteManifest(manifest);
  return manifest;
}

export function validateSiteDriverSiteManifest(
  manifest: SiteDriverSiteManifest,
): SiteDriverSiteManifest {
  if (typeof manifest.deploymentId !== 'string' || !manifest.deploymentId) {
    throw new Error('Site manifest requires non-empty deploymentId');
  }

  const feedKeys = new Set<string>();
  for (const feed of manifest.feeds ?? []) {
    if (!FEED_PATH_PATTERN.test(feed.path)) {
      throw new Error(
        `Invalid feed path "${feed.path}"; must match ${FEED_PATH_PATTERN}`,
      );
    }
    if (feedKeys.has(feed.key)) {
      throw new Error(`Duplicate feed key "${feed.key}"`);
    }
    feedKeys.add(feed.key);
  }

  if (
    manifest.canonicalHost !== undefined &&
    !isBareHostname(manifest.canonicalHost)
  ) {
    throw new Error(
      `Invalid canonicalHost "${manifest.canonicalHost}"; must be a bare hostname, not a URL`,
    );
  }

  for (const rule of manifest.publicRouteRules ?? []) {
    if (typeof rule.pattern !== 'string' || !rule.pattern.startsWith('/')) {
      throw new Error(
        `Site manifest publicRouteRules pattern must be rooted: ${String(rule.pattern)}`,
      );
    }
    if (
      rule.routeClass !== 'public-ssr' &&
      rule.routeClass !== 'public-static'
    ) {
      throw new Error(
        `Site manifest publicRouteRules carry PUBLIC classes only; got "${String(rule.routeClass)}" for ${rule.pattern}`,
      );
    }
    if (
      rule.pattern === WELL_KNOWN_MANIFEST_PATH ||
      rule.pattern === SITEMAP_PATH ||
      FEED_PATH_PATTERN.test(rule.pattern)
    ) {
      throw new Error(
        `Site manifest publicRouteRules may not target reserved path ${rule.pattern}`,
      );
    }
  }
  return manifest;
}

export function parseSiteDriverSiteManifest(
  input: unknown,
): Result<SiteDriverSiteManifest, SiteDriverSiteManifestParseFailure> {
  const validation = validateSiteDriverSiteManifestWire(input);
  if (!validation.success) {
    return err({ kind: 'shape', errors: validation.errors });
  }

  try {
    return ok(validateSiteDriverSiteManifest(validation.data));
  } catch (error) {
    return err({
      kind: 'invariant',
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

/**
 * Project route-policy manifest entries to the WIRE rules: conflict
 * detection runs across ALL entries (a pattern claiming two classes is a
 * producer bug), then only PUBLIC classes survive — the manifest is a
 * positive allowlist and everything unmatched is private by default.
 */
export function toPublicRouteRules(
  entries: readonly RoutePolicyManifestEntry[],
): RoutePolicyRule[] {
  const rulesByPattern = new Map<string, RoutePolicyRule['routeClass']>();
  for (const entry of entries) {
    const pattern = entry.pattern ?? entry.path;
    if (pattern === undefined) {
      throw new Error(
        `RoutePolicyManifest entry ${entry.routeName ?? entry.kind} must include pattern or path`,
      );
    }
    const existingRouteClass = rulesByPattern.get(pattern);
    if (
      existingRouteClass !== undefined &&
      existingRouteClass !== entry.routeClass
    ) {
      throw new Error(
        `Conflicting public route classes for pattern "${pattern}": "${existingRouteClass}" and "${entry.routeClass}"`,
      );
    }
    rulesByPattern.set(pattern, entry.routeClass);
  }

  return [...rulesByPattern.entries()]
    .filter(
      ([, routeClass]) =>
        routeClass === 'public-ssr' || routeClass === 'public-static',
    )
    .sort(([patternA], [patternB]) => patternA.localeCompare(patternB))
    .map(([pattern, routeClass]) => ({ pattern, routeClass }));
}

function isBareHostname(hostname: string): boolean {
  if (
    hostname.length === 0 ||
    hostname !== hostname.trim() ||
    hostname.includes('/') ||
    hostname.includes(':') ||
    hostname.includes('?') ||
    hostname.includes('#') ||
    hostname.includes('://')
  ) {
    return false;
  }
  return hostname
    .split('.')
    .every(
      (label) =>
        label.length > 0 &&
        label.length <= 63 &&
        /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
    );
}

/**
 * Parse a Cache-Control header into max-age + stale-while-revalidate seconds.
 * Returns zero for missing directives.
 */
export function parseCacheControl(header: string | null | undefined): {
  maxAge: number;
  staleWhileRevalidate: number;
} {
  if (!header) return { maxAge: 0, staleWhileRevalidate: 0 };
  const lower = header.toLowerCase();
  const maxAge = extractDirectiveSeconds(lower, 'max-age');
  const swr = extractDirectiveSeconds(lower, 'stale-while-revalidate');
  return { maxAge, staleWhileRevalidate: swr };
}

function extractDirectiveSeconds(header: string, name: string): number {
  const match = header.match(new RegExp(`(?:^|[,\\s])${name}\\s*=\\s*(\\d+)`));
  if (!match) return 0;
  const value = Number.parseInt(match[1] ?? '0', 10);
  return Number.isFinite(value) && value >= 0 ? value : 0;
}
