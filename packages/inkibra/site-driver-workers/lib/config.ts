import {
  parseSiteDriverConfig,
  type RoutePolicyRule,
  type SiteDriverConfig,
  type SiteDriverRoute,
  type SiteDriverRouteClass,
} from '@inkibra/site-driver-core';

export { parseSiteDriverConfig } from '@inkibra/site-driver-core';

/** Cloudflare binding env shape shared by every Site Driver worker entrypoint. */
export type SiteDriverWorkerEnv = Record<
  string,
  string | R2Bucket | KVNamespace | ImagesBinding | Fetcher | undefined
>;

/** {@link SiteDriverWorkerEnv} plus the required compiled config binding. */
export type SiteDriverWorkerBindingEnv = SiteDriverWorkerEnv & {
  SITE_DRIVER_CONFIG_GZIP_BASE64: string;
};

const SITE_DRIVER_CONFIG_BINDING_VERSION = 'v1:';
let cachedConfigBinding:
  | {
      encoded: string;
      config: Promise<SiteDriverConfig>;
    }
  | undefined;

export function decodeSiteDriverConfigBinding(
  encoded: unknown,
): Promise<SiteDriverConfig> {
  if (typeof encoded !== 'string' || encoded.length === 0) {
    throw new Error('Missing Site Driver config binding');
  }
  if (
    cachedConfigBinding !== undefined &&
    cachedConfigBinding.encoded === encoded
  ) {
    return cachedConfigBinding.config;
  }
  const config = decodeSiteDriverConfigBindingValue(encoded);
  cachedConfigBinding = { encoded, config };
  return config;
}

async function decodeSiteDriverConfigBindingValue(
  encoded: string,
): Promise<SiteDriverConfig> {
  if (!encoded.startsWith(SITE_DRIVER_CONFIG_BINDING_VERSION)) {
    throw new Error('Unsupported Site Driver config binding version');
  }
  const base64 = encoded.slice(SITE_DRIVER_CONFIG_BINDING_VERSION.length);
  if (
    base64.length === 0 ||
    base64.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)
  ) {
    throw new Error('Invalid Site Driver config binding base64');
  }
  const binary = atob(base64);
  const compressed = Uint8Array.from(binary, (character) =>
    character.charCodeAt(0),
  );
  const body = new Response(compressed).body;
  if (body === null) {
    throw new Error('Failed to read Site Driver config binding');
  }
  const decompressed = body.pipeThrough(new DecompressionStream('gzip'));
  return parseSiteDriverConfig(await new Response(decompressed).text());
}

export type SiteDriverOriginRequestTarget = {
  origin: string;
  fetch(request: Request, init?: RequestInit): Promise<Response>;
};

type SiteDriverOriginFetcher = {
  fetch(request: Request, init?: RequestInit): Promise<Response>;
};

function isOriginFetcher(value: unknown): value is SiteDriverOriginFetcher {
  return (
    typeof value === 'object' &&
    value !== null &&
    'fetch' in value &&
    typeof value.fetch === 'function'
  );
}

/**
 * Resolve the concrete origin transport for a public hostname. A configured
 * Worker service binding is authoritative: if it is absent at runtime, fail
 * closed instead of silently fetching the legacy default origin.
 */
export function resolveOriginRequestTarget(
  env: Record<string, unknown>,
  config: SiteDriverConfig,
  host: string,
): SiteDriverOriginRequestTarget {
  const service = config.originServices?.[host];
  if (!service) {
    return {
      origin: new URL(config.origin).origin,
      fetch: (request, init) => fetch(request, init),
    };
  }

  const binding = env[service.binding];
  if (!isOriginFetcher(binding)) {
    throw new Error(
      `Missing Site Driver origin service binding: ${service.binding}`,
    );
  }

  return {
    origin: `https://${host}`,
    fetch: (request, init) => binding.fetch(request, init),
  };
}

/**
 * Return the most-specific matching route for the request, or undefined.
 * Specificity: exact host > wildcard host, then longer path pattern wins.
 */
export function findRouteForRequest(
  config: SiteDriverConfig,
  url: URL,
): SiteDriverRoute | undefined {
  let bestRoute: SiteDriverRoute | undefined;
  let bestSpecificity = Number.NEGATIVE_INFINITY;
  for (const route of config.routes) {
    if (!matchesGlob(url.hostname, route.hostPattern)) continue;
    if (!matchesPathPattern(url.pathname, route.pathPattern)) continue;
    const specificity = scoreSpecificity(route);
    if (specificity > bestSpecificity) {
      bestRoute = route;
      bestSpecificity = specificity;
    }
  }
  return bestRoute;
}

function scoreSpecificity(route: SiteDriverRoute): number {
  const hostScore = route.hostPattern.includes('*') ? 0 : 10_000_000;
  return hostScore + scorePathPatternSpecificity(route.pathPattern);
}

export type RouteClassRuleMatch = {
  pattern: string;
  routeClass: SiteDriverRouteClass;
};

export type RouteClassResolution = {
  routeClass: SiteDriverRouteClass;
  source: 'rule' | 'default-private' | 'conflict-private';
  matchedRules: RouteClassRuleMatch[];
};

/**
 * Resolve route-rule fallback diagnostics for worker-owned router paths. Rules
 * are a fallback safety class only: unmatched paths default private, and
 * same-specificity conflicts fail closed.
 */
export function resolveRouteClassForPathWithDiagnostics(
  rules: readonly RoutePolicyRule[] | undefined,
  pathname: string,
): RouteClassResolution {
  const matches = (rules ?? [])
    .filter((rule) => matchesPathPattern(pathname, rule.pattern))
    .map((rule) => ({
      pattern: rule.pattern,
      routeClass: rule.routeClass,
      specificity: scorePathPatternSpecificity(rule.pattern),
    }));

  if (matches.length === 0) {
    return {
      routeClass: 'private',
      source: 'default-private',
      matchedRules: [],
    };
  }

  const bestSpecificity = Math.max(
    ...matches.map((match) => match.specificity),
  );
  const bestMatches = matches.filter(
    (match) => match.specificity === bestSpecificity,
  );
  const matchedRules = bestMatches.map(({ pattern, routeClass }) => ({
    pattern,
    routeClass,
  }));
  const firstMatch = matchedRules[0];
  if (!firstMatch) {
    return {
      routeClass: 'private',
      source: 'default-private',
      matchedRules: [],
    };
  }
  const hasConflict = matchedRules.some(
    (rule) => rule.routeClass !== firstMatch.routeClass,
  );

  return {
    routeClass: hasConflict ? 'private' : firstMatch.routeClass,
    source: hasConflict ? 'conflict-private' : 'rule',
    matchedRules,
  };
}

export function resolveRouteClassForPath(
  rules: readonly RoutePolicyRule[] | undefined,
  pathname: string,
): SiteDriverRouteClass {
  return resolveRouteClassForPathWithDiagnostics(rules, pathname).routeClass;
}

function scorePathPatternSpecificity(pattern: string): number {
  const segments = splitPathSegments(pattern);
  let score = segments.length;
  for (const segment of segments) {
    if (segment === '*') {
      score += 1;
    } else if (isParameterSegment(segment)) {
      score += 100;
    } else {
      score += 10_000 + segment.length;
    }
  }
  return score;
}

export function getCdnBucketBindingName(
  config: SiteDriverConfig,
  bucketName: string,
): string | undefined {
  return config.bindings.blobBucketMap?.[bucketName];
}

export function getSiteAssetBucketBindingName(
  config: SiteDriverConfig,
): string | undefined {
  return config.bindings.siteAssetBucket;
}

export function getRenderedArtifactBucketBindingName(
  config: SiteDriverConfig,
): string | undefined {
  return config.bindings.renderedArtifactBucket;
}

export function getDiscoveryBindingName(
  config: SiteDriverConfig,
): string | undefined {
  return config.bindings.discoveryKv;
}

/**
 * Whether this deployment must not be indexed by crawlers. When true the
 * router handler emits `X-Robots-Tag: noindex` at the edge.
 */
export function isNoindexDeployment(config: SiteDriverConfig): boolean {
  return config.noindex === true;
}

/**
 * KV expiration (seconds) for discovery presentation records, or undefined for
 * durable (prod) records. Set on the shared preview worker so records for
 * torn-down ephemeral preview hosts expire rather than leak.
 */
export function getPreviewRecordTtlSeconds(
  config: SiteDriverConfig,
): number | undefined {
  const ttl = config.previewRecordTtlSeconds;
  return typeof ttl === 'number' && ttl > 0 ? ttl : undefined;
}

export function matchesPathPattern(pathname: string, pattern: string): boolean {
  if (!splitPathSegments(pattern).some(isParameterSegment)) {
    return matchesGlob(pathname, pattern);
  }

  const expression = pattern
    .split('/')
    .map((segment) => {
      if (isParameterSegment(segment)) {
        return '[^/]+';
      }
      return segment.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
    })
    .join('/');
  return new RegExp(`^${expression}$`).test(pathname);
}

function splitPathSegments(pathname: string): string[] {
  const pathWithoutLeadingSlash = pathname.startsWith('/')
    ? pathname.slice(1)
    : pathname;
  return pathWithoutLeadingSlash === ''
    ? []
    : pathWithoutLeadingSlash.split('/');
}

function isParameterSegment(segment: string): boolean {
  return segment.startsWith(':') && segment.length > 1;
}

/**
 * Minimal glob matcher: `*` matches any sequence within a single segment
 * boundary. Reused from the original implementation for back-compat.
 */
export function matchesGlob(value: string, pattern: string): boolean {
  if (pattern === '*' || pattern === '/*') {
    return true;
  }

  if (!pattern.includes('*')) {
    return value === pattern;
  }

  const parts = pattern.split('*');
  let position = 0;

  if (!pattern.startsWith('*')) {
    const prefix = parts[0] ?? '';
    if (!value.startsWith(prefix)) {
      return false;
    }
    position = prefix.length;
  }

  const startIndex = pattern.startsWith('*') ? 0 : 1;
  const endIndex = pattern.endsWith('*') ? parts.length : parts.length - 1;
  for (let index = startIndex; index < endIndex; index++) {
    const segment = parts[index] ?? '';
    if (segment === '') {
      continue;
    }
    const foundAt = value.indexOf(segment, position);
    if (foundAt === -1) {
      return false;
    }
    position = foundAt + segment.length;
  }

  if (!pattern.endsWith('*')) {
    const suffix = parts[parts.length - 1] ?? '';
    return value.slice(position).endsWith(suffix);
  }

  return true;
}
