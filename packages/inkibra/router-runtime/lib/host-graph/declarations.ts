/**
 * Host-graph member declarations.
 *
 * Declaration ≠ construction: `defineFrontend`/`defineBackend` carry static
 * metadata (route trees, route maps, assets) plus a DEFERRED constructor
 * (`render(apis)` / `handlers(infra)`). The declaration modules are therefore
 * importable by build and deploy tooling without touching infrastructure —
 * the deferred function runs only when a router is constructed.
 */

import type { RuntimeAssetDescriptor } from '../asset';
import { isRuntimeAssetDescriptor } from '../asset';
import type { Logger } from '@inkibra/logger';
import type {
  AnyApiRoute,
  AnyEventStreamRoute,
  ApiRoutesFromMatchableTree,
  ContextCodecMap,
  EventStreamChannelFactory,
  OutletsMap,
  RoutePolicyApp,
  ServerApiRouteImplementations,
} from '@inkibra/router';
import { collectTreeApiRoutes } from '@inkibra/router';
import type {
  JwtConfig,
  JwtConfigRequirementForContextCodecs,
} from '../context-transport';
import type { BackendRunContextBuilder } from '../create-backend';
import type { BackendHandlerRunContext } from '../../type-handler-run-context';
import type { AppRender } from './render-pipeline';
import { composeAppRender } from './render-pipeline';
import type {
  BackendRequestRouting,
  RequestExecutionContext,
} from '../request-context';
/** Responder for raw mounts and frontend assets. `hostname` is the verified
 *  bare host; `host` is the same authority WITH `:port` when nonstandard —
 *  use it when minting absolute URLs the client must fetch back through the
 *  same local authority. Execution capability belongs to this request only. */
export type RawResponder = (ctx: {
  readonly hostname: string;
  readonly host: string;
  readonly request: Request;
  readonly execution?: RequestExecutionContext;
}) => Response | Promise<Response>;

/** A frontend asset: descriptor bytes or a hostname-only handler. */
export type FrontendAsset = RuntimeAssetDescriptor | RawResponder;

// ============================================================================
// defineBackend
// ============================================================================

export type WebhookRouteDecl = {
  readonly method: string;
  readonly path: string;
};

export type BackendHandlers = {
  /** API handlers keyed by route name (createApiRouteHandler outputs). */
  readonly apiHandlers: Record<string, unknown>;
  /** The constructed backend's request entry. When present, the host-graph
   *  router dispatches through it directly — real webhook/event-stream/run
   *  context machinery — instead of re-wrapping the handler maps. */
  readonly fetch?: (
    request: Request,
    execution?: RequestExecutionContext,
    routing?: BackendRequestRouting,
  ) => Promise<Response>;
  /** EventStream handlers keyed by handler name. */
  readonly streamHandlers?: Record<string, unknown>;
  /** Webhook handlers keyed by handler name. */
  readonly webhookHandlers?: Record<string, unknown>;
  readonly channelFactory?: EventStreamChannelFactory;
  readonly jwtConfig?: JwtConfig;
  readonly logger?: Logger;
  readonly name?: string;
  /** Per-request run-context builder (clientMeta, …).
   *  Forwarded into the internally constructed backend so graph dispatch
   *  builds the SAME ctx.run the old direct constructions did. */
  readonly buildHandlerRunContext?: BackendRunContextBuilder<BackendHandlerRunContext>;
};

export type BackendDecl<
  TApiRoutes extends Readonly<Record<string, AnyApiRoute>> = Readonly<
    Record<string, AnyApiRoute>
  >,
  TStreams extends Readonly<Record<string, AnyEventStreamRoute>> = Readonly<
    Record<string, AnyEventStreamRoute>
  >,
  TInfra = unknown,
> = {
  readonly kind: 'backend-decl';
  readonly name: string;
  /** Static route metadata — importable without infrastructure. */
  readonly apiRoutes: TApiRoutes;
  readonly eventStreamRoutes: TStreams;
  readonly webhookRoutes: readonly WebhookRouteDecl[];
  /** Deferred: builds the concrete handler map when infra exists. The
   *  parameter type IS this declaration's infra contract, and it travels
   *  with the declaration through every container to the router — there is
   *  no erased twin to fall back to.
   *
   *  PROPERTY SYNTAX IS LOAD-BEARING: `strictFunctionTypes` makes parameters
   *  of function-typed PROPERTIES contravariant, but leaves parameters of
   *  METHOD declarations bivariant. Rewriting this as
   *  `handlers(infra: TInfra): BackendHandlers` silently reopens the hole
   *  this shape exists to close — a backend needing more infra than the root
   *  supplies would mount and route with a green build. */
  readonly handlers: (infra: TInfra) => BackendHandlers;
};

/**
 * Structure-only view of {@link BackendDecl} for heterogeneous containers.
 *
 * `TInfra` is the infra the READER can supply. `AnyBackendDecl<never>` (the
 * default) is the TOP of the family: `handlers` is a function-typed property,
 * so its parameter is contravariant, and `never` is assignable to every
 * parameter type — every concrete declaration is therefore assignable to it.
 * Readers that only walk structure (projection, inventory, caches) keep that
 * bound; a caller that HOLDS an infra value asks for `AnyBackendDecl<TInfra>`,
 * which admits exactly the declarations whose `handlers` accepts that value.
 */
export type AnyBackendDecl<TInfra = never> = {
  readonly kind: 'backend-decl';
  readonly name: string;
  readonly apiRoutes: Readonly<Record<string, AnyApiRoute>>;
  readonly eventStreamRoutes: Readonly<Record<string, AnyEventStreamRoute>>;
  readonly webhookRoutes: readonly WebhookRouteDecl[];
  readonly handlers: (infra: TInfra) => BackendHandlers;
};

export function defineBackend<
  const TApiRoutes extends Readonly<Record<string, AnyApiRoute>>,
  const TStreams extends Readonly<Record<string, AnyEventStreamRoute>>,
  TInfra,
>(input: {
  name: string;
  apiRoutes: TApiRoutes;
  eventStreamRoutes?: TStreams;
  webhookRoutes?: readonly WebhookRouteDecl[];
  handlers: (infra: TInfra) => BackendHandlers;
}): BackendDecl<TApiRoutes, TStreams, TInfra> {
  if (!input.name) {
    throw new TypeError('defineBackend requires a non-empty name');
  }
  const emptyStreams: Readonly<Record<string, AnyEventStreamRoute>> = {};
  return {
    kind: 'backend-decl',
    name: input.name,
    apiRoutes: input.apiRoutes,
    // Startup check for an erased fact: the generic default cannot prove the
    // omitted-argument case, so the empty map is materialized here.
    eventStreamRoutes: input.eventStreamRoutes ?? (emptyStreams as TStreams),
    webhookRoutes: input.webhookRoutes ?? [],
    handlers: input.handlers,
  };
}

// ============================================================================
// defineFrontend
// ============================================================================

/**
 * The frontend's page surface: either a route-tree app (policy entries are
 * derived from the tree) or a raw route class (frontends without a route
 * tree — the declaration names its class explicitly, once).
 */
export type FrontendSurface =
  | { readonly app: RoutePolicyApp }
  | { readonly routeClass: 'public-ssr' | 'private' };

/**
 * The tree's alias-keyed API ROUTE map (definitions). Intermediate: a
 * frontend's render receives implementations, not definitions.
 */
export type FrontendTreeApiRoutes<TSurface extends FrontendSurface> =
  TSurface extends {
    readonly app: { readonly routes: infer TTree };
  }
    ? TTree extends {
        readonly __outlets: OutletsMap;
        readonly __page: unknown;
      }
      ? ApiRoutesFromMatchableTree<TTree>
      : Record<string, never>
    : Record<string, never>;

/**
 * The apis a frontend's render receives: the HANDLER IMPLEMENTATIONS for the
 * routes its own tree declares, keyed by the tree's own aliases — exactly the
 * shape `runServerSideRender`'s `apiImplementations` demands.
 *
 * Least privilege is preserved: a render can only demand apis its own tree
 * declares. What changed is that this type now describes what the router
 * ACTUALLY hands over. It previously resolved to route DEFINITIONS keyed by
 * alias, while the router passed HANDLERS keyed by canonical route name —
 * wrong in both dimensions, and invisible only because no frontend consumed
 * the parameter.
 */
export type DerivedFrontendApis<
  TSurface extends FrontendSurface,
  TRun = unknown,
> = ServerApiRouteImplementations<FrontendTreeApiRoutes<TSurface>, TRun>;

/** The container-level render contract. `hostname` and `mountPath` are the
 *  router's facts (host resolution, the mount key); everything codec-shaped
 *  stays INSIDE the declaration via `composeAppRender`, so nothing here is
 *  erased — there is nothing to erase. */
export type FrontendRender = (
  request: Request,
  ctx: { readonly hostname: string; readonly mountPath: string },
) => Promise<Response>;

export type FrontendDecl<
  TSurface extends FrontendSurface = FrontendSurface,
  TRun = unknown,
> = {
  readonly kind: 'frontend-decl';
  readonly name: string;
  readonly surface: TSurface;
  /** Assets keyed RELATIVE to the mount (no host knowledge in the frontend). */
  readonly assets: Readonly<Record<string, FrontendAsset>>;
  /** Optional client build reference (opaque to the graph). */
  readonly build?: unknown;
  /** Deferred: produces the render function once apis are constructed. */
  readonly render: (
    apis: DerivedFrontendApis<TSurface, TRun>,
  ) => FrontendRender;
  /** Entry for the router. Its parameter is the HOST'S canonical-keyed
   *  handler union — a genuinely heterogeneous bag, honestly typed. This
   *  RESOLVES that union into this frontend's alias-keyed apis using the
   *  surface's own declared route list, and throws when the host does not
   *  provide a declared route. It is NOT `render` re-typed. */
  readonly renderErased: (
    apiHandlerUnion: Readonly<Record<string, unknown>>,
  ) => FrontendRender;
};

/** The apis type a concrete declaration's render receives — derived FROM the
 *  decl so consumers (tests, hosts) never restate the surface. */
export type FrontendApisOf<
  TDecl extends { readonly render: (apis: never) => FrontendRender },
> = TDecl extends {
  readonly render: (apis: infer TApis) => FrontendRender;
}
  ? TApis
  : never;

/**
 * Erasure of {@link FrontendDecl} for heterogeneous containers (`AnyMount`,
 * mounts maps): the typed deferred constructor is intentionally uncallable
 * here (`never` parameter) — containers dispatch through `renderErased`.
 */
export type AnyFrontendDecl = {
  readonly kind: 'frontend-decl';
  readonly name: string;
  readonly surface: FrontendSurface;
  readonly assets: Readonly<Record<string, FrontendAsset>>;
  readonly build?: unknown;
  readonly render: (apis: never) => FrontendRender;
  readonly renderErased: (
    apiHandlerUnion: Readonly<Record<string, unknown>>,
  ) => FrontendRender;
};

export type DefineFrontendInput<
  TSurface extends FrontendSurface,
  TRun,
  TCodecs extends ContextCodecMap = Record<never, never>,
> = {
  name: string;
  surface: TSurface;
  assets?: Readonly<Record<string, FrontendAsset>>;
  build?: unknown;
  /** Context codecs this frontend's pages read and write. The pipeline
   *  decodes them into `ctx.codecContext` (typed by THIS map) and signs the
   *  render's finalCodecContext into the response. Frontends without
   *  transported context declare an empty map explicitly. */
  contextCodecs: TCodecs;
  /** NoInfer: TCodecs is inferred from `contextCodecs` ALONE — a render
   *  demanding a codec context the declaration never declared is a compile
   *  error here, not a runtime surprise. */
  render: (
    apis: DerivedFrontendApis<TSurface, TRun>,
  ) => AppRender<NoInfer<TCodecs>>;
} & JwtConfigRequirementForContextCodecs<TCodecs>;

/**
 * Binds the composition root's handler run context ONCE, the way
 * `createRecordlessWebApiHandler` binds it for backend handlers. Returning
 * the inner generic function keeps `const TSurface` inference intact — a
 * caller writing `defineFrontend<TSurface, TRun>(…)` explicitly would lose it.
 */
export function bindDefineFrontend<TRun>() {
  return function defineFrontendFor<
    const TSurface extends FrontendSurface,
    TCodecs extends ContextCodecMap = Record<never, never>,
  >(
    input: DefineFrontendInput<TSurface, TRun, TCodecs>,
  ): FrontendDecl<TSurface, TRun> {
    if (!input.name) {
      throw new TypeError('defineFrontend requires a non-empty name');
    }
    const assets = input.assets ?? {};
    for (const [key, value] of Object.entries(assets)) {
      if (key.startsWith('/')) {
        throw new TypeError(
          `Frontend "${input.name}" asset key "${key}" must be mount-relative (no leading slash)`,
        );
      }
      if (typeof value !== 'function' && !isRuntimeAssetDescriptor(value)) {
        throw new TypeError(
          `Frontend "${input.name}" asset "${key}" must be a denzel-asset descriptor or a hostname-only handler`,
        );
      }
    }
    // Resolved LAZILY, on first construction — never at import.
    //
    // A declaration is a module constant, so anything done here runs while
    // the importing module graph is still initializing. Walking the route
    // tree eagerly dereferences an app object that a legitimate import cycle
    // may not have finished building yet (observed: `PartnerApp.routes`
    // undefined at import, defined by the time the router constructs). It is
    // also the property this whole shape exists to establish: declarations
    // do no work until something constructs them.
    let treeApiRoutes: Readonly<Record<string, AnyApiRoute>> | undefined;
    const resolveTreeApiRoutes = (): Readonly<Record<string, AnyApiRoute>> => {
      treeApiRoutes ??=
        'app' in input.surface
          ? collectTreeApiRoutes(input.surface.app.routes)
          : {};
      return treeApiRoutes;
    };
    // The composed render IS the pipeline: codec decode → author render →
    // finalize, all inside this generic scope where TCodecs is precise.
    const compose = (
      apis: DerivedFrontendApis<TSurface, TRun>,
    ): FrontendRender =>
      composeAppRender({
        name: input.name,
        contextCodecs: input.contextCodecs,
        jwtConfig: input.jwtConfig,
        render: input.render(apis),
      });
    const renderErased = (
      apiHandlerUnion: Readonly<Record<string, unknown>>,
    ): FrontendRender => {
      const selected: Record<string, unknown> = {};
      for (const [alias, route] of Object.entries(resolveTreeApiRoutes())) {
        const handler = apiHandlerUnion[route.name];
        if (handler === undefined) {
          throw new Error(
            `Frontend "${input.name}" declares API "${alias}" (route "${route.name}") but no apis mount on this host provides it`,
          );
        }
        selected[alias] = handler;
      }
      // Producer blessing: this function just built the map from the
      // surface's OWN declared route list, one entry per declared alias,
      // throwing on any miss. Nothing else can mint this value.
      return compose(selected as DerivedFrontendApis<TSurface, TRun>);
    };
    return {
      kind: 'frontend-decl',
      name: input.name,
      surface: input.surface,
      assets,
      build: input.build,
      render: compose,
      renderErased,
    };
  };
}

/** Run-context-agnostic entry (fixtures, raw surfaces). Composition roots
 *  that own a run context use `bindDefineFrontend<TRun>()`. */
export const defineFrontend = bindDefineFrontend<unknown>();
