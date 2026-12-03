import {
  SITE_DRIVER_ROUTE_CLASSES,
  type SiteDriverRouteClass,
} from './route-class';

export type RouteResponseKind = 'ssr' | 'api' | 'event-stream';

export type RoutePolicyTaintCode =
  | 'missing-public-marker'
  | 'private-default'
  | 'explicit-private'
  | 'context-codec-read'
  | 'context-codec-create'
  | 'event-stream'
  | 'unbranded-api'
  | 'runtime-authorization-query'
  | 'glob-conflict'
  | 'glob-fallback-private';

export type RoutePolicyTaint = {
  code: RoutePolicyTaintCode;
  message: string;
  routeName?: string;
  path?: string;
  pattern?: string;
  codecKeys?: readonly string[];
  scope?: 'session' | 'device' | 'response';
};

export type RoutePolicyNoteCode =
  | 'response-codec-ignored'
  | 'deferred-descendant-ignored'
  | 'origin-policy-authoritative'
  | 'explicit-route-source'
  | 'glob-fallback-used';

export type RoutePolicyNote = {
  code: RoutePolicyNoteCode;
  message: string;
  pattern?: string;
  routeName?: string;
  codecKeys?: readonly string[];
};

export type OriginRoutePolicy = {
  kind: RouteResponseKind;
  routeClass: SiteDriverRouteClass;
  cacheControl: string;
  cacheTags?: readonly string[];
  taints: readonly RoutePolicyTaint[];
  notes: readonly RoutePolicyNote[];
};

export type PublicRouteCacheDefaults = {
  publicStatic: string;
  publicSsr: string;
  apiPublicCache: string;
};

export const DEFAULT_PUBLIC_ROUTE_CACHE_CONTROL: PublicRouteCacheDefaults = {
  publicStatic: 'public, max-age=31536000, immutable',
  publicSsr: 'public, max-age=60, stale-while-revalidate=300',
  apiPublicCache: 'public, max-age=60, stale-while-revalidate=300',
};

export const PRIVATE_ROUTE_CACHE_CONTROL = 'no-store';

export function cacheControlForRouteClass(
  routeClass: SiteDriverRouteClass,
  defaults: PublicRouteCacheDefaults = DEFAULT_PUBLIC_ROUTE_CACHE_CONTROL,
): string {
  switch (routeClass) {
    case 'public-static':
      return defaults.publicStatic;
    case 'public-ssr':
      return defaults.publicSsr;
    case 'api-public-cache':
    case 'metadata':
    case 'blob':
      return defaults.apiPublicCache;
    case 'private':
    case 'api-private':
      return PRIVATE_ROUTE_CACHE_CONTROL;
  }
}

export function isPublicCacheableRouteClass(
  routeClass: SiteDriverRouteClass,
): routeClass is 'public-static' | 'public-ssr' | 'api-public-cache' {
  return (
    routeClass === 'public-static' ||
    routeClass === 'public-ssr' ||
    routeClass === 'api-public-cache'
  );
}

export function isPrivateRouteClass(
  routeClass: SiteDriverRouteClass,
): routeClass is 'private' | 'api-private' {
  return routeClass === 'private' || routeClass === 'api-private';
}

export function cacheControlForbidsStorage(
  value: string | null | undefined,
): boolean {
  if (!value) return false;
  const directives = value
    .split(',')
    .map((directive) => directive.trim().toLowerCase());
  return directives.includes('no-store') || directives.includes('private');
}

/**
 * Statuses the edge may STORE when route policy allows it. One owner for the
 * storability-by-status fact: the origin's policy derivation (denzel-bun
 * domain assets) and the worker's response shaping (router-render) both
 * consult this predicate, so they cannot disagree about which statuses are
 * storable. Deliberately an explicit allowlist — 2xx successes plus the
 * redirects an origin emits on purpose (301/302/307/308). Heuristically
 * cacheable negatives (404/410/405 per RFC 9111 §4.2.2) are intentionally
 * excluded: cached negatives are a separate decision, never a side effect
 * of widening. Storing a redirect is safe under Workers Cache because
 * `deploymentId` participates in the cache key (`ctx.props`), so a publish
 * partitions cached redirects like every other entry.
 */
export function isStorableOriginStatus(status: number): boolean {
  return (
    (status >= 200 && status < 300) ||
    status === 301 ||
    status === 302 ||
    status === 307 ||
    status === 308
  );
}

export function hasRuntimeAuthorizationQuery(url: URL): boolean {
  return url.searchParams.has('authorization');
}

export function privateOriginRoutePolicy(input: {
  kind: RouteResponseKind;
  routeClass?: 'private' | 'api-private';
  taints: readonly RoutePolicyTaint[];
  notes?: readonly RoutePolicyNote[];
}): OriginRoutePolicy {
  return {
    kind: input.kind,
    routeClass: input.routeClass ?? privateRouteClassForKind(input.kind),
    cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
    taints: input.taints,
    notes: input.notes ?? [],
  };
}

export function publicOriginRoutePolicy(input: {
  kind: Exclude<RouteResponseKind, 'event-stream'>;
  routeClass: 'public-static' | 'public-ssr' | 'api-public-cache';
  cacheTags?: readonly string[];
  notes?: readonly RoutePolicyNote[];
}): OriginRoutePolicy {
  return {
    kind: input.kind,
    routeClass: input.routeClass,
    cacheControl: cacheControlForRouteClass(input.routeClass),
    cacheTags: input.cacheTags,
    taints: [],
    notes: input.notes ?? [],
  };
}

export type EffectiveWorkerRoutePolicy = OriginRoutePolicy & {
  source:
    | 'origin'
    | 'runtime-authorization-query'
    | 'glob-fallback'
    | 'glob-conflict'
    | 'default-private';
  cacheable: boolean;
};

export function effectiveWorkerRoutePolicy(input: {
  requestUrl: URL;
  originRouteClass?: SiteDriverRouteClass;
  originCacheControl?: string | null;
  fallbackRouteClass: SiteDriverRouteClass;
  fallbackTaints?: readonly RoutePolicyTaint[];
}): EffectiveWorkerRoutePolicy {
  const originRouteClass = isSiteDriverRouteClass(input.originRouteClass)
    ? input.originRouteClass
    : undefined;

  if (hasRuntimeAuthorizationQuery(input.requestUrl)) {
    const routeClass = originRouteClass ?? input.fallbackRouteClass;
    return privateEffectiveWorkerRoutePolicy({
      source: 'runtime-authorization-query',
      kind: routeKindForRouteClass(routeClass),
      routeClass: privateRouteClassForRouteClass(routeClass),
      taints: [
        ...(input.fallbackTaints ?? []),
        {
          code: 'runtime-authorization-query',
          message:
            'Runtime authorization query forces private no-store policy.',
          path: input.requestUrl.pathname,
        },
      ],
    });
  }

  if (input.originRouteClass && !originRouteClass) {
    return privateEffectiveWorkerRoutePolicy({
      source: 'default-private',
      kind: routeKindForRouteClass(input.fallbackRouteClass),
      routeClass: privateRouteClassForRouteClass(input.fallbackRouteClass),
      taints: [
        ...(input.fallbackTaints ?? []),
        {
          code: 'private-default',
          message:
            'Origin route class was not recognized; private default is used.',
          path: input.requestUrl.pathname,
        },
      ],
    });
  }

  if (
    !originRouteClass &&
    cacheControlForbidsStorage(input.originCacheControl)
  ) {
    return {
      kind: routeKindForRouteClass(input.fallbackRouteClass),
      routeClass: privateRouteClassForRouteClass(input.fallbackRouteClass),
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      taints: input.fallbackTaints ?? [],
      notes: [
        {
          code: 'origin-policy-authoritative',
          message:
            'Origin Cache-Control forbids storage and is authoritative for worker cache behavior.',
        },
      ],
      source: 'origin',
      cacheable: false,
    };
  }

  if (originRouteClass) {
    return originEffectiveWorkerRoutePolicy({
      requestUrl: input.requestUrl,
      originRouteClass,
      originCacheControl: input.originCacheControl,
      fallbackRouteClass: input.fallbackRouteClass,
      fallbackTaints: input.fallbackTaints,
    });
  }

  if (input.fallbackTaints?.some((taint) => taint.code === 'glob-conflict')) {
    return privateEffectiveWorkerRoutePolicy({
      source: 'glob-conflict',
      kind: routeKindForRouteClass(input.fallbackRouteClass),
      routeClass: privateRouteClassForRouteClass(input.fallbackRouteClass),
      taints: input.fallbackTaints,
    });
  }

  return fallbackEffectiveWorkerRoutePolicy(input);
}

function originEffectiveWorkerRoutePolicy(input: {
  requestUrl: URL;
  originRouteClass: SiteDriverRouteClass;
  originCacheControl?: string | null;
  fallbackRouteClass: SiteDriverRouteClass;
  fallbackTaints?: readonly RoutePolicyTaint[];
}): EffectiveWorkerRoutePolicy {
  if (
    isPublicCacheableRouteClass(input.originRouteClass) &&
    input.originCacheControl !==
      cacheControlForRouteClass(input.originRouteClass)
  ) {
    return privateEffectiveWorkerRoutePolicy({
      source: 'default-private',
      kind: routeKindForRouteClass(input.originRouteClass),
      routeClass: privateRouteClassForRouteClass(input.originRouteClass),
      taints: [
        ...(input.fallbackTaints ?? []),
        {
          code: 'private-default',
          message:
            'Public origin route policy did not carry its exact canonical Cache-Control value; private default is used.',
          path: input.requestUrl.pathname,
        },
      ],
    });
  }

  const originForbidsStorage =
    isPrivateRouteClass(input.originRouteClass) ||
    cacheControlForbidsStorage(input.originCacheControl);
  const routeClass = originForbidsStorage
    ? privateRouteClassForRouteClass(input.originRouteClass)
    : input.originRouteClass;
  const source = routeClassesConflict(routeClass, input.fallbackRouteClass)
    ? 'glob-conflict'
    : 'origin';
  const taints =
    source === 'glob-conflict'
      ? [
          ...(input.fallbackTaints ?? []),
          {
            code: 'glob-conflict',
            message:
              'Origin route policy conflicts with the route-rule fallback; the response is treated as private.',
            path: input.requestUrl.pathname,
          } satisfies RoutePolicyTaint,
        ]
      : (input.fallbackTaints ?? []);

  if (source === 'glob-conflict') {
    return {
      kind: routeKindForRouteClass(routeClass),
      routeClass: privateRouteClassForRouteClass(routeClass),
      cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
      taints,
      notes: [
        {
          code: 'origin-policy-authoritative',
          message:
            'Origin route policy was present, but a conflicting route-rule fallback forced private handling.',
        },
      ],
      source,
      cacheable: false,
    };
  }

  return {
    kind: routeKindForRouteClass(routeClass),
    routeClass,
    cacheControl: originForbidsStorage
      ? PRIVATE_ROUTE_CACHE_CONTROL
      : (input.originCacheControl ?? cacheControlForRouteClass(routeClass)),
    taints,
    notes: [
      {
        code: 'origin-policy-authoritative',
        message:
          'Origin route policy is authoritative for worker cache behavior.',
      },
    ],
    source,
    cacheable:
      !originForbidsStorage &&
      isPublicCacheableRouteClass(routeClass) &&
      !cacheControlForbidsStorage(input.originCacheControl),
  };
}

function fallbackEffectiveWorkerRoutePolicy(input: {
  fallbackRouteClass: SiteDriverRouteClass;
  fallbackTaints?: readonly RoutePolicyTaint[];
}): EffectiveWorkerRoutePolicy {
  const routeClass = input.fallbackRouteClass;
  const source = isPrivateRouteClass(routeClass)
    ? 'default-private'
    : 'glob-fallback';
  const taints = isPrivateRouteClass(routeClass)
    ? [
        ...(input.fallbackTaints ?? []),
        {
          code: 'glob-fallback-private',
          message:
            'No origin route policy was present; private fallback is used.',
        } satisfies RoutePolicyTaint,
      ]
    : (input.fallbackTaints ?? []);

  return {
    kind: routeKindForRouteClass(routeClass),
    routeClass,
    cacheControl: cacheControlForRouteClass(routeClass),
    taints,
    notes: [
      {
        code: 'glob-fallback-used',
        message:
          'No origin route policy was present; route-rule fallback is used.',
      },
    ],
    source,
    cacheable: isPublicCacheableRouteClass(routeClass),
  };
}

function privateEffectiveWorkerRoutePolicy(input: {
  source: EffectiveWorkerRoutePolicy['source'];
  kind: RouteResponseKind;
  routeClass: 'private' | 'api-private';
  taints: readonly RoutePolicyTaint[];
}): EffectiveWorkerRoutePolicy {
  return {
    kind: input.kind,
    routeClass: input.routeClass,
    cacheControl: PRIVATE_ROUTE_CACHE_CONTROL,
    taints: input.taints,
    notes: [],
    source: input.source,
    cacheable: false,
  };
}

function isSiteDriverRouteClass(value: unknown): value is SiteDriverRouteClass {
  return SITE_DRIVER_ROUTE_CLASSES.some((routeClass) => routeClass === value);
}

function privateRouteClassForKind(
  kind: RouteResponseKind,
): 'private' | 'api-private' {
  return kind === 'api' || kind === 'event-stream' ? 'api-private' : 'private';
}

function privateRouteClassForRouteClass(
  routeClass: SiteDriverRouteClass,
): 'private' | 'api-private' {
  return routeClass === 'api-public-cache' || routeClass === 'api-private'
    ? 'api-private'
    : 'private';
}

function routeKindForRouteClass(
  routeClass: SiteDriverRouteClass,
): RouteResponseKind {
  return routeClass === 'api-public-cache' || routeClass === 'api-private'
    ? 'api'
    : 'ssr';
}

function routeClassesConflict(
  routeClass: SiteDriverRouteClass,
  fallbackRouteClass: SiteDriverRouteClass,
): boolean {
  return routeClass !== fallbackRouteClass;
}
