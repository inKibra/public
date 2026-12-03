import type {
  RoutePolicyManifest,
  RoutePolicyManifestEntry,
} from '@inkibra/site-driver-core/artifacts';
import { type AnyApiRoute, isApiRoute } from './api-route';
import { type OutletsMap, PARENT } from './app-routes';
import type { AnyEventStreamRoute } from './event-stream-route';
import { type MatchableAppRouteNode, matchAppRoute } from './route-matcher';
import {
  deriveApiOriginRoutePolicy,
  deriveSsrOriginRoutePolicy,
} from './route-policy';
import { isStaticComponent } from './strategy';

type RoutePolicyOutletNode = NonNullable<
  OutletsMap[string] | OutletsMap[typeof PARENT]
>;
type RoutePolicySegmentNode = RoutePolicyOutletNode['__segments'][string];

export type RoutePolicyApp = {
  readonly appId: string;
  readonly mountPath?: string;
  readonly routes: MatchableAppRouteNode;
};

export type RoutePolicyApiRouteMap = Readonly<Record<string, AnyApiRoute>>;

export type RouteSignatureOf<TRoute> = TRoute extends {
  readonly method: infer M extends string;
  readonly path: infer P extends string;
}
  ? `${M} ${P}`
  : never;

export type MapRouteSignatures<TMap> =
  TMap extends Readonly<Record<string, AnyApiRoute>>
    ? RouteSignatureOf<TMap[keyof TMap]>
    : never;
type DuplicateWithinMap<TMap extends Readonly<Record<string, AnyApiRoute>>> = {
  [K in keyof TMap]: Extract<
    RouteSignatureOf<TMap[K]>,
    MapRouteSignatures<Omit<TMap, K>>
  >;
}[keyof TMap];

export type DuplicateApiRouteSignatures<
  TMaps extends readonly Readonly<Record<string, AnyApiRoute>>[],
> = TMaps extends readonly [
  infer Head extends Readonly<Record<string, AnyApiRoute>>,
  ...infer Rest extends readonly Readonly<Record<string, AnyApiRoute>>[],
]
  ? | DuplicateWithinMap<Head>
    | Extract<MapRouteSignatures<Head>, MapRouteSignatures<Rest[number]>>
    | DuplicateApiRouteSignatures<Rest>
  : never;

export type AssertNoDuplicateApiRoutes<
  TMaps extends readonly Readonly<Record<string, AnyApiRoute>>[],
> = [DuplicateApiRouteSignatures<TMaps>] extends [never]
  ? unknown
  : {
      readonly __error: `Duplicate API route (method path): ${DuplicateApiRouteSignatures<TMaps> & string}`;
    };

type IntersectRouteMaps<
  TMaps extends readonly Readonly<Record<string, AnyApiRoute>>[],
> = TMaps extends readonly [
  infer Head extends Readonly<Record<string, AnyApiRoute>>,
  ...infer Rest extends readonly Readonly<Record<string, AnyApiRoute>>[],
]
  ? Head & IntersectRouteMaps<Rest>
  : unknown;

export function mergeApiRouteMaps<
  const TMaps extends readonly Readonly<Record<string, AnyApiRoute>>[],
>(
  label: string,
  routeMaps: TMaps & AssertNoDuplicateApiRoutes<TMaps>,
): IntersectRouteMaps<TMaps> {
  const merged: Record<string, AnyApiRoute> = {};
  const seen = new Map<string, AnyApiRoute>();
  const signatures = new Map<string, string>();
  for (const routeMap of routeMaps) {
    for (const [name, route] of Object.entries(routeMap)) {
      const previous = seen.get(name);
      if (previous !== undefined && previous !== route) {
        throw new Error(`${label} route map name conflict for ${name}`);
      }
      const signature = `${route.method} ${route.path}`;
      const previousName = signatures.get(signature);
      if (previousName !== undefined && previousName !== name) {
        throw new Error(
          `${label} duplicate API route (method path): ${signature}`,
        );
      }
      if (previous === undefined) {
        seen.set(name, route);
        signatures.set(signature, name);
        merged[name] = route;
      }
    }
  }
  if (Object.keys(merged).length === 0) {
    throw new Error(`${label} route registry must not be empty`);
  }
  return Object.assign({}, ...routeMaps);
}

export type RoutePolicyEventStreamRouteMap = Readonly<
  Record<string, AnyEventStreamRoute>
>;

export type CreateRoutePolicyManifestInput = {
  appEntries?: readonly RoutePolicyManifestEntry[];
  apiRoutes?: RoutePolicyApiRouteMap;
  eventStreamRoutes?: RoutePolicyEventStreamRouteMap;
  generatedAt?: string;
  host?: string;
};

export function createRoutePolicyManifest(
  input: CreateRoutePolicyManifestInput,
): RoutePolicyManifest {
  const entries = [
    ...(input.appEntries ?? []),
    ...collectApiRoutePolicyEntries({
      apiRoutes: input.apiRoutes,
      eventStreamRoutes: input.eventStreamRoutes,
    }),
  ];
  return {
    version: 1,
    entries: normalizeManifestEntries(entries),
    ...(input.generatedAt !== undefined
      ? { generatedAt: input.generatedAt }
      : {}),
    ...(input.host !== undefined ? { host: input.host } : {}),
  };
}

export function collectAppRoutePolicyEntries(
  app: RoutePolicyApp,
): RoutePolicyManifestEntry[] {
  const routePatterns = appRoutePatterns(app.routes);
  if (routePatterns.length === 0) {
    throw new Error(
      `Route policy manifest source for app ${app.appId} produced no SSR routes`,
    );
  }
  return routePatterns.map((routePattern) => {
    const mountPath = app.mountPath ?? '';
    const pattern = joinRoutePattern(mountPath, routePattern.pattern);
    const samplePattern = joinRoutePattern(
      mountPath,
      routePattern.samplePattern,
    );
    const sampleUrl = new URL(
      samplePathFromPattern(samplePattern),
      'https://manifest.local',
    );
    const match = matchAppRoute(app.routes, sampleUrl, mountPath);
    if (match.routeShape.executedPatterns.length === 0) {
      throw new Error(
        `Route policy manifest could not represent SSR route ${pattern}`,
      );
    }
    const policy = deriveSsrOriginRoutePolicy({
      match,
      requestUrl: sampleUrl,
      hydration: routePattern.hydration,
    });
    return {
      kind: 'ssr',
      pattern,
      hydration: policy.hydration,
      routeClass: policy.routeClass,
      cacheControl: policy.cacheControl,
      publicIntent: policy.publicIntent,
      clean: policy.clean,
      servedBy: 'router',
      executedPatterns: policy.executedPatterns,
      deferredBoundaries: policy.deferredBoundaries,
      taints: policy.taints,
      notes: policy.notes,
    };
  });
}

export function collectApiRoutePolicyEntries(input: {
  apiRoutes?: RoutePolicyApiRouteMap;
  eventStreamRoutes?: RoutePolicyEventStreamRouteMap;
}): RoutePolicyManifestEntry[] {
  const apiEntries = Object.entries(input.apiRoutes ?? {}).map(
    ([routeName, route]) => apiRoutePolicyEntry(routeName, route),
  );
  const eventStreamEntries = Object.entries(input.eventStreamRoutes ?? {}).map(
    ([routeName, route]) => apiRoutePolicyEntry(routeName, route),
  );
  return [...apiEntries, ...eventStreamEntries];
}

function apiRoutePolicyEntry(
  routeName: string,
  route: AnyApiRoute | AnyEventStreamRoute,
): RoutePolicyManifestEntry {
  const path = route.path;
  const policy = deriveApiOriginRoutePolicy({
    routeName,
    route,
    path,
    runtimeAuthorizationQuery: false,
  });
  const servedBy: RoutePolicyManifestEntry['servedBy'] =
    policy.kind === 'event-stream' ? 'event-stream' : 'backend';
  const entry = {
    kind: policy.kind,
    routeName,
    path,
    pattern: path,
    routeClass: policy.routeClass,
    cacheControl: policy.cacheControl,
    publicIntent: policy.publicIntent,
    clean: policy.clean,
    servedBy,
    taints: policy.taints,
    notes: policy.notes,
  } satisfies RoutePolicyManifestEntry;
  if (isApiRoute(route)) {
    const method: string = route.method;
    return { ...entry, method };
  }
  return entry;
}

function normalizeManifestEntries(
  entries: readonly RoutePolicyManifestEntry[],
): RoutePolicyManifestEntry[] {
  if (entries.length === 0) {
    throw new Error('Route policy manifest source produced no entries');
  }
  const sorted = [...entries].sort(compareManifestEntries);
  const unique = new Map<string, RoutePolicyManifestEntry>();
  for (const entry of sorted) {
    const identity = entryIdentity(entry);
    const previous = unique.get(identity);
    if (!previous) {
      unique.set(identity, entry);
      continue;
    }
    if (previous.routeClass !== entry.routeClass) {
      throw new Error(
        `Route policy manifest conflict for ${identity}: ${previous.routeClass} vs ${entry.routeClass}`,
      );
    }
    if (stableEntryKey(previous) !== stableEntryKey(entry)) {
      throw new Error(
        `Route policy manifest metadata conflict for ${identity}`,
      );
    }
  }
  return [...unique.values()];
}

function appRoutePatterns(appRoute: MatchableAppRouteNode): RoutePattern[] {
  const patterns: RoutePattern[] = [];
  if (appRoute.__page.component !== undefined) {
    patterns.push({
      pattern: '/',
      samplePattern: '/',
      hydration: hydrationForPage(appRoute.__page),
    });
  }
  for (const outlet of routePolicyOutletValues(appRoute.__outlets)) {
    collectOutletPatterns(outlet, '', patterns);
  }
  return patterns;
}

type RoutePattern = {
  pattern: string;
  samplePattern: string;
  hydration: 'static' | 'client';
};
function routePolicyOutletValues(outlets: OutletsMap): RoutePolicyOutletNode[] {
  const values: RoutePolicyOutletNode[] = [];
  for (const outlet of Object.values(outlets)) {
    if (outlet !== undefined) values.push(outlet);
  }
  const parentOutlet = outlets[PARENT];
  if (parentOutlet !== undefined) values.push(parentOutlet);
  return values;
}

function collectOutletPatterns(
  outlet: RoutePolicyOutletNode,
  parentPattern: string,
  patterns: RoutePattern[],
): void {
  if (outlet.__kind === 'deferredOutlet') return;
  for (const segment of Object.values(outlet.__segments)) {
    collectSegmentPatterns(segment, parentPattern, patterns);
  }
}

function collectSegmentPatterns(
  node: RoutePolicySegmentNode,
  parentPattern: string,
  patterns: RoutePattern[],
): void {
  const pattern = joinRoutePattern(parentPattern, node.path);
  patterns.push({
    pattern,
    samplePattern: firstDeferredDescendantPattern(node, pattern) ?? pattern,
    hydration: hydrationForPage(node.__page),
  });
  if (node.__kind === 'segment') {
    for (const outlet of routePolicyOutletValues(node.__outlets)) {
      collectOutletPatterns(outlet, pattern, patterns);
    }
  }
}

function firstDeferredDescendantPattern(
  node: RoutePolicySegmentNode,
  parentPattern: string,
): string | undefined {
  if (node.__kind !== 'segment') return undefined;
  const deferredOutlet = routePolicyOutletValues(node.__outlets).find(
    (outlet) => outlet.__kind === 'deferredOutlet',
  );
  if (deferredOutlet === undefined) return undefined;
  const firstSegment = Object.values(deferredOutlet.__segments)[0];
  if (firstSegment === undefined) return undefined;
  return joinRoutePattern(parentPattern, firstSegment.path);
}
function hydrationForPage(
  page: RoutePolicySegmentNode['__page'],
): 'static' | 'client' {
  return isStaticComponent(page.component) ? 'static' : 'client';
}

function joinRoutePattern(left: string, right: string): string {
  const leftTrimmed = left.replace(/\/+$/, '');
  const rightTrimmed = right.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!leftTrimmed && !rightTrimmed) return '/';
  if (!leftTrimmed) return `/${rightTrimmed}`;
  if (!rightTrimmed) return leftTrimmed || '/';
  return `${leftTrimmed}/${rightTrimmed}`;
}

function samplePathFromPattern(pattern: string): string {
  const normalized = pattern.startsWith('/') ? pattern : `/${pattern}`;
  return normalized
    .split('/')
    .map((segment) => {
      if (segment.startsWith(':')) return `sample-${segment.slice(1)}`;
      if (segment === '*') return 'sample-wildcard';
      return segment;
    })
    .join('/');
}

function entryIdentity(entry: RoutePolicyManifestEntry): string {
  const pattern = entry.pattern ?? entry.path ?? missingEntryPattern(entry);
  return [entry.kind, entry.method ?? '', pattern].join(' ');
}

function missingEntryPattern(entry: RoutePolicyManifestEntry): never {
  throw new Error(
    `Route policy manifest entry ${entry.routeName ?? entry.kind} has no pattern or path`,
  );
}

function compareManifestEntries(
  left: RoutePolicyManifestEntry,
  right: RoutePolicyManifestEntry,
): number {
  return entryIdentity(left).localeCompare(entryIdentity(right));
}

function stableEntryKey(entry: RoutePolicyManifestEntry): string {
  return JSON.stringify(canonicalStableValue(entry));
}

function canonicalStableValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(canonicalStableValue);
  }

  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([leftKey], [rightKey]) => leftKey.localeCompare(rightKey))
        .map(([key, entryValue]) => [key, canonicalStableValue(entryValue)]),
    );
  }

  return value;
}
