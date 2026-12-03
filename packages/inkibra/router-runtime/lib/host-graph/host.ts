/**
 * defineHost / defineHosts — the host graph.
 *
 * A host owns its namespace: root assets and a mounts map declared ONCE.
 * Everything else (routing dispatch, route-policy projection, edge cache
 * rules, CORS, publish lists) is DERIVED from this graph, never redeclared.
 *
 * Static checks are TYPE-LEVEL (branded `__error` diagnostics); the runtime
 * checks below exist only for facts the type system cannot see after
 * widening (JS callers, dynamic composition) — never as a substitute.
 *
 * Open-host deployments (tenant-per-host fleets) are expressed as ORDERED
 * DYNAMIC HOST SOURCES — `{ name, resolve, serve }` members consulted after
 * static labels, in declaration order — NOT as a wildcard host.
 */

import { isRuntimeAssetDescriptor } from '../asset';
import {
  FEED_PATH_PATTERN,
  SITEMAP_PATH,
  WELL_KNOWN_MANIFEST_PATH,
} from '@inkibra/site-driver-core';
import type {
  FrontendAsset,
  FrontendDecl,
  FrontendTreeApiRoutes,
} from './declarations';
import type { RawResponder } from './declarations';
import type { RequestExecutionContext } from '../request-context';
import type { AnyMount, ApisMount, AppMount } from './mounts';

// ============================================================================
// Static checks (type-level, branded)
// ============================================================================

type ReservedMountPath =
  typeof WELL_KNOWN_MANIFEST_PATH | typeof SITEMAP_PATH | `/feed-${string}.xml`;

type MountKeyShapeViolation<TKey extends string> = TKey extends `/${string}`
  ? never
  : `mount path "${TKey}" must start with "/"`;

type ReservedMountViolation<TKey extends string> =
  TKey extends ReservedMountPath ? `mount path "${TKey}" is reserved` : never;

type NestedUnder<
  TKey extends string,
  TOther extends string,
> = TOther extends '/'
  ? never
  : TKey extends `${TOther}/${string}`
    ? `mount "${TKey}" is nested inside mount "${TOther}"`
    : never;

type PrefixMountKeys<TMounts> = {
  [K in keyof TMounts]: TMounts[K] extends {
    readonly kind: 'app' | 'published';
  }
    ? K
    : never;
}[keyof TMounts] &
  string;

type NestedMountViolation<
  TMounts,
  TKey extends keyof TMounts & string = keyof TMounts & string,
> = TKey extends unknown
  ? NestedUnder<TKey, Exclude<PrefixMountKeys<TMounts>, TKey>>
  : never;

/** The tree's alias-keyed route map for an app mount. */
type TreeApiRoutesOfMount<TMount> =
  TMount extends AppMount<infer TFrontend>
    ? TFrontend extends FrontendDecl<infer TSurface, infer _TRun>
      ? FrontendTreeApiRoutes<TSurface>
      : never
    : never;

/**
 * Both sides of the coverage check speak CANONICAL route names.
 * `.api({ alias: Route })` renames deliberately, so the tree's alias keys and
 * a backend's map keys are different namespaces; comparing them compared two
 * things that never coincide. Reading `['name']` on both sides asks the
 * routes themselves, which is the same bridge the router walks at runtime.
 */
type RequiredApiNamesOfMount<TMount> =
  TMount extends AppMount<FrontendDecl<infer TSurface, infer _TRun>>
    ? TSurface extends { readonly app: unknown }
      ? TreeApiRoutesOfMount<TMount>[keyof TreeApiRoutesOfMount<TMount>]['name'] &
          string
      : never
    : never;

type ProvidedApiNames<TMounts> = {
  [K in keyof TMounts]: TMounts[K] extends ApisMount<infer TBackend>
    ? TBackend['apiRoutes'][keyof TBackend['apiRoutes']]['name'] & string
    : never;
}[keyof TMounts];

type MissingApiViolation<TMounts> = {
  // `-?`: an optional mount key must not leak `undefined` into the violation
  // union (a phantom violation that renders as `__error: never`). Optional
  // mounts may be absent at runtime, so they neither require nor provide
  // coverage here; the startup checks own the constructed graph.
  [K in keyof TMounts]-?: Exclude<
    RequiredApiNamesOfMount<TMounts[K]>,
    ProvidedApiNames<TMounts>
  > extends infer TMissing
    ? [TMissing] extends [never]
      ? never
      : `mounted app requires API "${TMissing & string}" but no apis mount provides it`
    : never;
}[keyof TMounts];

type HostMountViolations<TMounts> = string extends keyof TMounts
  ? // Widened map: the literal key facts are erased, so the static checks
    // cannot speak; the runtime startup checks in defineHost own this case.
    never
  : | MountKeyShapeViolation<keyof TMounts & string>
    | ReservedMountViolation<keyof TMounts & string>
    | NestedMountViolation<TMounts>
    | MissingApiViolation<TMounts>;

/** Branded static host check: resolves to `unknown` (no-op intersection)
 *  when the mounts map is valid, otherwise to a `__error` carrier that makes
 *  the `defineHost` argument unassignable with a readable message. The
 *  `extends infer V` indirection forces tsc to print the expanded literal
 *  union instead of the alias name when several violations coexist. */
export type AssertValidHostMounts<TMounts> = [
  HostMountViolations<TMounts>,
] extends [never]
  ? unknown
  : {
      readonly __error: `invalid host mounts: ${HostMountViolations<TMounts> & string}`;
    };

type HostLabelViolation<TLabel extends string> = TLabel extends
  `${string}*${string}` | ''
  ? `host "${TLabel}" is invalid: wildcard hosts are expressed as ordered dynamic sources, not host labels`
  : TLabel extends Lowercase<TLabel>
    ? never
    : `host "${TLabel}" must be lowercase`;

export type AssertValidHostLabels<THosts> = string extends keyof THosts
  ? // Widened map: the literal label facts are erased (`Lowercase<string>`
    // never reduces), so the static check cannot speak; the runtime startup
    // checks in defineHosts own this case.
    unknown
  : [HostLabelViolation<keyof THosts & string>] extends [never]
    ? unknown
    : {
        readonly __error: `invalid host labels: ${HostLabelViolation<keyof THosts & string> & string}`;
      };

// ============================================================================
// defineHost
// ============================================================================

export type HostDecl<
  TMounts extends Readonly<Record<string, AnyMount>> = Readonly<
    Record<string, AnyMount>
  >,
> = {
  readonly kind: 'host-decl';
  /** Root assets served at host-root paths (favicons, touch icons). */
  readonly assets: Readonly<Record<string, FrontendAsset>>;
  readonly mounts: TMounts;
  /** Private host ingress after all declared mounts; never handles unknown hosts. */
  readonly fallback?: RawResponder;
};

export function defineHost<
  const TMounts extends Readonly<Record<string, AnyMount>>,
>(input: {
  assets?: Readonly<Record<string, FrontendAsset>>;
  mounts: TMounts & AssertValidHostMounts<TMounts>;
  fallback?: RawResponder;
}): HostDecl<TMounts> {
  const assets = input.assets ?? {};
  for (const [key, value] of Object.entries(assets)) {
    if (key.startsWith('/')) {
      throw new TypeError(
        `Host asset key "${key}" must be root-relative (no leading slash)`,
      );
    }
    if (typeof value !== 'function' && !isRuntimeAssetDescriptor(value)) {
      throw new TypeError(
        `Host asset "${key}" must be a denzel-asset descriptor or a hostname-only handler`,
      );
    }
  }
  // Runtime re-checks of the erased facts only (JS callers, widened maps).
  const paths = Object.keys(input.mounts);
  for (const path of paths) {
    if (!path.startsWith('/')) {
      throw new TypeError(`Mount path "${path}" must start with "/"`);
    }
    if (
      path === WELL_KNOWN_MANIFEST_PATH ||
      path === SITEMAP_PATH ||
      FEED_PATH_PATTERN.test(path)
    ) {
      throw new TypeError(`Mount path "${path}" is reserved`);
    }
    for (const other of paths) {
      const parent = input.mounts[other];
      if (
        (parent?.kind === 'app' || parent?.kind === 'published') &&
        other !== '/' &&
        other !== path &&
        path.startsWith(`${other}/`)
      ) {
        throw new TypeError(
          `Mount "${path}" is nested inside mount "${other}"`,
        );
      }
    }
  }
  return {
    kind: 'host-decl',
    assets,
    mounts: input.mounts,
    fallback: input.fallback,
  };
}

// ============================================================================
// defineHosts
// ============================================================================

/** Ingress trust for the public hostname. `token` trusts X-Forwarded-Host
 *  only when the forwarded-token header matches; `never` ignores forwarded
 *  hosts entirely. There is deliberately no `always`: the old fail-open
 *  default (no token => trust) is inverted behind this entry. */
export type TrustForwardedHost =
  | { readonly mode: 'token'; readonly token: string }
  | { readonly mode: 'never' };

/** A dynamic host source: resolves late-bound hostnames (tenant domains,
 *  generated previews) AFTER static labels, in declaration order. The
 *  stored (erased) form types the resolution as `unknown`; author typed
 *  sources through {@link dynamicHostSource}, which ties `resolve`'s output
 *  to `serve`'s input. */
export type DynamicHostSource<TResolution = unknown> = {
  readonly name: string;
  readonly resolve: (
    hostname: string,
  ) => Promise<TResolution | undefined> | TResolution | undefined;
  readonly serve: (
    request: Request,
    resolution: TResolution,
    execution?: RequestExecutionContext,
  ) => Promise<Response> | Response;
};

export function dynamicHostSource<TResolution>(
  source: DynamicHostSource<TResolution>,
): DynamicHostSource {
  // Widening the resolution parameter is safe at THIS site only: the router
  // hands `serve` exactly the value `resolve` returned, so the pairing is
  // preserved by construction.
  return source as DynamicHostSource;
}

/** Late-bound deployment hosts with ordinary mounts and host-scoped ingress.
 * Unlike a raw dynamic source, these use the same backend construction,
 * route policy and request execution context as a statically named host. */
export type DynamicHostRoutes<TInfra = never> = {
  readonly name: string;
  readonly resolve: (hostname: string) => boolean | Promise<boolean>;
  readonly host: HostDeclFor<TInfra>;
};

export type HostGraph<
  THosts extends Readonly<Record<string, HostDecl>> = Readonly<
    Record<string, HostDecl>
  >,
  TDynamicHosts extends readonly DynamicHostRoutes[] =
    readonly DynamicHostRoutes[],
> = {
  readonly kind: 'host-graph';
  readonly hosts: THosts;
  readonly dynamicSources: readonly DynamicHostSource[];
  readonly dynamicHosts: TDynamicHosts;
  readonly trustForwardedHost: TrustForwardedHost;
  readonly corsAdditions: readonly string[];
};

/**
 * Infra-indexed views of the containers above. These are what a composition
 * ROOT declares: assignability to `HostGraphFor<TInfra>` IS the statement
 * "this graph's root supplies everything its mounted backends need", checked
 * mount by mount, at the one call where both the graph type and the infra
 * value are known.
 *
 * They satisfy the plain containers' bounds because `AnyMount<TInfra>` is
 * assignable to `AnyMount<never>` for every `TInfra` (contravariant
 * parameter), so structure-only readers keep their bare `HostGraph`
 * parameters and are unaffected.
 */
export type MountsFor<TInfra> = Readonly<Record<string, AnyMount<TInfra>>>;

/** A host declaration every one of whose backends accepts `TInfra`. */
export type HostDeclFor<TInfra> = HostDecl<MountsFor<TInfra>>;

/** A host map every one of whose hosts accepts `TInfra`. */
export type HostsFor<TInfra> = Readonly<Record<string, HostDeclFor<TInfra>>>;

/** A host graph every one of whose mounted backends accepts `TInfra`. */
export type HostGraphFor<TInfra> = HostGraph<
  HostsFor<TInfra>,
  readonly DynamicHostRoutes<TInfra>[]
>;

export function defineHosts<
  const THosts extends Readonly<Record<string, HostDecl>>,
  const TDynamicHosts extends readonly DynamicHostRoutes[] = readonly [],
>(input: {
  hosts: THosts & AssertValidHostLabels<THosts>;
  dynamicSources?: readonly DynamicHostSource[];
  dynamicHosts?: TDynamicHosts;
  trustForwardedHost: TrustForwardedHost;
  corsAdditions?: readonly string[];
}): HostGraph<THosts, NoInfer<TDynamicHosts> | readonly []> {
  const dynamicSources = input.dynamicSources ?? [];
  const dynamicHosts = input.dynamicHosts ?? [];
  const seenSources = new Set<string>();
  for (const source of [...dynamicHosts, ...dynamicSources]) {
    if (!source.name) {
      throw new TypeError('Dynamic host sources require a non-empty name');
    }
    if (seenSources.has(source.name)) {
      throw new TypeError(`Duplicate dynamic host source "${source.name}"`);
    }
    seenSources.add(source.name);
  }
  if (
    input.trustForwardedHost.mode === 'token' &&
    !input.trustForwardedHost.token
  ) {
    throw new TypeError(
      'trustForwardedHost mode "token" requires a non-empty token',
    );
  }
  for (const label of Object.keys(input.hosts)) {
    if (!label || label.includes('*') || label !== label.toLowerCase()) {
      throw new TypeError(
        `Host label "${label}" is invalid: labels are concrete lowercase hostnames; wildcards are dynamic sources`,
      );
    }
  }
  return {
    kind: 'host-graph',
    hosts: input.hosts,
    dynamicSources,
    dynamicHosts,
    trustForwardedHost: input.trustForwardedHost,
    corsAdditions: input.corsAdditions ?? [],
  };
}

export function isHostGraph(value: unknown): value is HostGraph {
  return (
    typeof value === 'object' &&
    value !== null &&
    'kind' in value &&
    value.kind === 'host-graph'
  );
}

/**
 * CORS derivation: allowed origins ARE the host graph's static membership
 * plus explicit additions — replacing hand-built global unions. Dynamic
 * sources resolve tenants late, so their origins cannot be enumerated here;
 * dynamic-host CORS is the serving member's concern.
 *
 * `withScheme` completes each entry into a real origin: entries already
 * carrying a scheme pass through; plain-HTTP shapes (localhost / 127.0.0.1 /
 * `*.localhost`) get `http`, everything else `https`. Scheme is derived from
 * host shape, never stored — the graph's membership stays scheme-free.
 */
export function deriveAllowedOrigins(
  graph: HostGraph,
  options?: { withScheme?: boolean },
): readonly string[] {
  const origins = new Set<string>();
  for (const label of Object.keys(graph.hosts)) {
    origins.add(label);
  }
  for (const addition of graph.corsAdditions) {
    origins.add(addition);
  }
  const sorted = [...origins].sort();
  if (!options?.withScheme) {
    return sorted;
  }
  return sorted.map((origin) => {
    if (origin.includes('://')) {
      return origin;
    }
    const plainHttp =
      origin === 'localhost' ||
      origin === '127.0.0.1' ||
      origin.endsWith('.localhost');
    return `${plainHttp ? 'http' : 'https'}://${origin}`;
  });
}
