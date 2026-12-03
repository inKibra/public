import type { PagePresentationData } from './page-presentation';
import {
  SITE_DRIVER_ROUTE_CLASSES,
  type SiteDriverRouteClass,
} from './route-class';
import {
  cacheControlForRouteClass,
  type OriginRoutePolicy,
  type RoutePolicyNote,
  type RoutePolicyTaint,
} from './route-policy';

export type ClientBuildArtifactFile = {
  path: string;
  contentType: string;
  bytes: Uint8Array;
};

export type ClientBuildArtifactBundle = {
  clientDir: string;
  version: string;
  files: ClientBuildArtifactFile[];
  manifest: unknown;
};

export type StaticSiteBundle = {
  host: string;
  files: ClientBuildArtifactFile[];
};

export type RouteManifest = {
  host: string;
  routes: Array<{
    path: string;
    routeClass: SiteDriverRouteClass;
    servedBy: 'router' | 'site-assets' | 'cdn' | 'origin';
  }>;
};

export type RoutePolicyManifest = {
  version: 1;
  generatedAt?: string;
  host?: string;
  entries: RoutePolicyManifestEntry[];
};

export type RoutePolicyManifestEntry = {
  kind: OriginRoutePolicy['kind'];
  routeName?: string;
  path?: string;
  pattern?: string;
  method?: string;
  hydration?: 'static' | 'client';
  routeClass: SiteDriverRouteClass;
  cacheControl: string;
  publicIntent: boolean;
  clean: boolean;
  servedBy: 'router' | 'backend' | 'event-stream' | 'zerbly-tenant-origin';
  executedPatterns?: readonly string[];
  deferredBoundaries?: readonly {
    outletName: string;
    outletPath: readonly string[];
    boundaryPattern: string;
    selectedKeys: readonly string[];
    descendantPattern: string | null;
    source: 'executed-public-prefix';
  }[];
  taints: readonly RoutePolicyTaint[];
  notes: readonly RoutePolicyNote[];
};

export type RoutePolicyRule = Pick<
  RoutePolicyManifestEntry,
  'pattern' | 'routeClass'
> & {
  pattern: string;
};

const ROUTE_POLICY_KINDS = ['ssr', 'api', 'event-stream'] as const;
const ROUTE_POLICY_SERVED_BY = [
  'router',
  'backend',
  'event-stream',
  'zerbly-tenant-origin',
] as const;
const ROUTE_POLICY_HYDRATION = ['static', 'client'] as const;
const ROUTE_POLICY_TAINT_CODES = [
  'missing-public-marker',
  'private-default',
  'explicit-private',
  'context-codec-read',
  'context-codec-create',
  'event-stream',
  'unbranded-api',
  'runtime-authorization-query',
  'glob-conflict',
  'glob-fallback-private',
] as const;
const ROUTE_POLICY_TAINT_SCOPES = ['session', 'device', 'response'] as const;
const ROUTE_POLICY_NOTE_CODES = [
  'response-codec-ignored',
  'deferred-descendant-ignored',
  'origin-policy-authoritative',
  'explicit-route-source',
  'glob-fallback-used',
] as const;
const DEFERRED_BOUNDARY_SOURCES = ['executed-public-prefix'] as const;

export function parseRoutePolicyManifest(input: unknown): RoutePolicyManifest {
  if (isRoutePolicyManifest(input)) {
    routePolicyRulesFromManifest(input);
    return input;
  }
  if (isPlainRecord(input) && Array.isArray(input.entries)) {
    const invalidEntryIndex = input.entries.findIndex(
      (entry) => !isRoutePolicyManifestEntry(entry),
    );
    if (invalidEntryIndex >= 0) {
      throw new Error(
        `Invalid RoutePolicyManifest entry at index ${invalidEntryIndex}`,
      );
    }
  }
  throw new Error('Invalid RoutePolicyManifest');
}

export function isRoutePolicyManifest(
  input: unknown,
): input is RoutePolicyManifest {
  if (!isPlainRecord(input)) return false;
  if (input.version !== 1) return false;
  if (!isOptionalString(input.generatedAt)) return false;
  if (!isOptionalString(input.host)) return false;
  if (!Array.isArray(input.entries) || input.entries.length === 0) {
    return false;
  }
  return input.entries.every(isRoutePolicyManifestEntry);
}

function isRoutePolicyManifestEntry(
  input: unknown,
): input is RoutePolicyManifestEntry {
  if (!isPlainRecord(input)) return false;
  if (!isOneOf(input.kind, ROUTE_POLICY_KINDS)) return false;
  if (!isOneOf(input.routeClass, SITE_DRIVER_ROUTE_CLASSES)) return false;
  if (!isOneOf(input.servedBy, ROUTE_POLICY_SERVED_BY)) return false;
  if (!isOptionalNonemptyString(input.routeName)) return false;
  if (
    !isOptionalRootedString(input.path) ||
    !isOptionalRootedString(input.pattern)
  ) {
    return false;
  }
  const identity = input.pattern ?? input.path;
  if (!isRootedPattern(identity)) return false;
  if (!isOptionalNonemptyString(input.method)) return false;
  if (!isOptionalHydration(input.hydration)) return false;
  if (input.cacheControl !== cacheControlForRouteClass(input.routeClass)) {
    return false;
  }
  if (typeof input.publicIntent !== 'boolean') return false;
  if (typeof input.clean !== 'boolean') return false;
  if (!isOptionalRouteShapePatternArray(input.executedPatterns)) return false;
  if (!isOptionalDeferredBoundaries(input.deferredBoundaries)) return false;
  if (!Array.isArray(input.taints) || !input.taints.every(isRoutePolicyTaint)) {
    return false;
  }
  if (!Array.isArray(input.notes) || !input.notes.every(isRoutePolicyNote)) {
    return false;
  }
  return (
    entryKindMatchesRouteClass(input.kind, input.routeClass) &&
    entryKindMatchesServedBy(input.kind, input.servedBy) &&
    entryPrivacyMatchesPolicy(
      input.routeClass,
      input.publicIntent,
      input.clean,
      input.cacheControl,
      input.taints,
    )
  );
}

function entryKindMatchesRouteClass(
  kind: OriginRoutePolicy['kind'],
  routeClass: SiteDriverRouteClass,
): boolean {
  switch (kind) {
    case 'ssr':
      return (
        routeClass === 'public-static' ||
        routeClass === 'public-ssr' ||
        routeClass === 'private'
      );
    case 'api':
      return (
        routeClass === 'api-public-cache' ||
        routeClass === 'api-private' ||
        routeClass === 'metadata' ||
        routeClass === 'blob'
      );
    case 'event-stream':
      return routeClass === 'api-private';
  }
}

function entryKindMatchesServedBy(
  kind: OriginRoutePolicy['kind'],
  servedBy: RoutePolicyManifestEntry['servedBy'],
): boolean {
  switch (kind) {
    case 'ssr':
      return servedBy === 'router' || servedBy === 'zerbly-tenant-origin';
    case 'api':
      return servedBy === 'backend' || servedBy === 'zerbly-tenant-origin';
    case 'event-stream':
      return servedBy === 'event-stream';
  }
}

function entryPrivacyMatchesPolicy(
  routeClass: SiteDriverRouteClass,
  publicIntent: boolean,
  clean: boolean,
  cacheControl: string,
  taints: readonly RoutePolicyTaint[],
): boolean {
  const privateClass = routeClass === 'private' || routeClass === 'api-private';
  if (privateClass) return !publicIntent && cacheControl === 'no-store';
  return publicIntent && clean && taints.length === 0;
}

function isRoutePolicyTaint(input: unknown): input is RoutePolicyTaint {
  if (!isPlainRecord(input)) return false;
  return (
    isOneOf(input.code, ROUTE_POLICY_TAINT_CODES) &&
    typeof input.message === 'string' &&
    input.message.length > 0 &&
    isOptionalNonemptyString(input.routeName) &&
    isOptionalRootedString(input.path) &&
    isOptionalRouteShapePattern(input.pattern) &&
    isOptionalStringArray(input.codecKeys) &&
    (input.scope === undefined ||
      isOneOf(input.scope, ROUTE_POLICY_TAINT_SCOPES))
  );
}

function isRoutePolicyNote(input: unknown): input is RoutePolicyNote {
  if (!isPlainRecord(input)) return false;
  return (
    isOneOf(input.code, ROUTE_POLICY_NOTE_CODES) &&
    typeof input.message === 'string' &&
    input.message.length > 0 &&
    isOptionalRouteShapePattern(input.pattern) &&
    isOptionalNonemptyString(input.routeName) &&
    isOptionalStringArray(input.codecKeys)
  );
}

function isOptionalDeferredBoundaries(input: unknown): boolean {
  return (
    input === undefined ||
    (Array.isArray(input) && input.every(isDeferredBoundary))
  );
}

function isDeferredBoundary(input: unknown): boolean {
  if (!isPlainRecord(input)) return false;
  return (
    typeof input.outletName === 'string' &&
    input.outletName.length > 0 &&
    isStringArray(input.outletPath) &&
    isRouteShapePattern(input.boundaryPattern) &&
    isStringArray(input.selectedKeys) &&
    (input.descendantPattern === null ||
      isRouteShapePattern(input.descendantPattern)) &&
    isOneOf(input.source, DEFERRED_BOUNDARY_SOURCES)
  );
}

function isPlainRecord(input: unknown): input is Record<string, unknown> {
  return typeof input === 'object' && input !== null && !Array.isArray(input);
}

function isOneOf<const T extends string>(
  input: unknown,
  values: readonly T[],
): input is T {
  return values.some((value) => value === input);
}

function isOptionalString(input: unknown): input is string | undefined {
  return input === undefined || typeof input === 'string';
}

function isOptionalNonemptyString(input: unknown): input is string | undefined {
  return input === undefined || (typeof input === 'string' && input.length > 0);
}

function isOptionalHydration(
  input: unknown,
): input is RoutePolicyManifestEntry['hydration'] | undefined {
  return input === undefined || isOneOf(input, ROUTE_POLICY_HYDRATION);
}

function isRootedPattern(input: unknown): input is string {
  return typeof input === 'string' && input.length > 0 && input.startsWith('/');
}

function isOptionalRootedString(input: unknown): input is string | undefined {
  return input === undefined || isRootedPattern(input);
}

function isOptionalStringArray(
  input: unknown,
): input is readonly string[] | undefined {
  return input === undefined || isStringArray(input);
}

function isRouteShapePattern(input: unknown): input is string {
  return input === '' || isRootedPattern(input);
}

function isOptionalRouteShapePattern(
  input: unknown,
): input is string | undefined {
  return input === undefined || isRouteShapePattern(input);
}

function isOptionalRouteShapePatternArray(
  input: unknown,
): input is readonly string[] | undefined {
  return (
    input === undefined ||
    (Array.isArray(input) && input.every(isRouteShapePattern))
  );
}

function isStringArray(input: unknown): input is readonly string[] {
  return (
    Array.isArray(input) &&
    input.every((value) => typeof value === 'string' && value.length > 0)
  );
}

export function routePolicyRulesFromManifest(
  manifest: RoutePolicyManifest,
): RoutePolicyRule[] {
  if (manifest.entries.length === 0) {
    throw new Error('RoutePolicyManifest.entries must not be empty');
  }
  const rulesByPattern = new Map<string, RoutePolicyRule>();
  for (const entry of manifest.entries) {
    const rule = {
      pattern:
        entry.pattern ?? entry.path ?? missingRoutePolicyEntryPattern(entry),
      routeClass: entry.routeClass,
    };
    const previous = rulesByPattern.get(rule.pattern);
    if (previous === undefined) {
      rulesByPattern.set(rule.pattern, rule);
      continue;
    }
    if (previous.routeClass !== rule.routeClass) {
      throw new Error(
        `RoutePolicyManifest route rule conflict for ${rule.pattern}: ${previous.routeClass} vs ${rule.routeClass}`,
      );
    }
  }
  return [...rulesByPattern.values()].sort((left, right) =>
    left.pattern.localeCompare(right.pattern),
  );
}

function missingRoutePolicyEntryPattern(
  entry: RoutePolicyManifestEntry,
): never {
  throw new Error(
    `RoutePolicyManifest entry ${entry.routeName ?? entry.kind} must include pattern or path`,
  );
}

/**
 * Record stored in discovery KV per (host, pagePath). The record body holds
 * the full presentation; the KV metadata is used by sitemap/feed handlers for
 * metadata-only list scans.
 */
export type PagePresentationRecord = {
  host: string;
  path: string;
  canonicalUrl: string;
  deploymentId: string;
  presentation: PagePresentationData;
  fingerprint?: string;
};

/**
 * KV metadata written alongside every PagePresentationRecord. Kept small so
 * `kv.list()` scans can pre-filter candidates by deployment generation and
 * feed membership before per-record KV reads and live-origin probes authorize
 * final sitemap or feed output.
 */
export type PagePresentationRecordMetadata = {
  deploymentId: string;
  /** Whether this page should appear in the sitemap. */
  sitemap: boolean;
  /** Public feed keys this page belongs to. Private feed memberships are
   *  intentionally omitted from metadata so sitemap/feed discovery cannot
   *  leak private feed contents. */
  feedKeys: string[];
  /** ISO-8601 last-modified timestamp for sitemap lastmod. */
  lastModified?: string;
};
