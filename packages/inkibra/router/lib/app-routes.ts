/**
 * App Routes V2 - Fluent Builder API
 *
 * Solves type inference by splitting definition steps:
 * 1. Define structure (segment/leaf)
 * 2. Define API dependencies (.api()) -> locks in TApi type
 * 3. Define page config (.page()) -> uses locked TApi for loader
 * 4. Define children (.outlets())
 *
 * Pattern:
 * createAppRouteTree(contextCodec)
 *   .page({...})
 *   .outlets(o => ({
 *     main: o.outlet('main').segments(s => ({
 *       boards: s.segment('boards')
 *         .api({ listBoards })
 *         .page({ loader: (api) => ... }) // api is typed!
 *         .outlets(o => ({...}))
 *     }))
 *   }))
 */

import type React from 'react';
import type { IValidation } from 'typia/lib/module';
import {
  type AnyApiRoute,
  isApiRoute,
  type PublicApiRouteMap,
} from './api-route';
import type {
  ApiRouteImplementations,
  ApplicationApiRouteHandler,
  ApiRouteMap as BaseApiRouteMap,
  InheritedContextCodecsFromApiRoutes,
  PathParamsSchema,
  RouteContextFromCodecs,
} from './app-route';
import type {
  CapabilityDefinition,
  CapabilityDefinitionMap,
  CapabilitySlotMap,
} from './capability';
import type {
  ContextCodecMap,
  ContextCodecMapPlainNonResponseCodecs,
} from './context-codec';
import type { ContextPair } from './context-runtime';
import {
  type AnyEventStreamRoute,
  isEventStreamRoute,
} from './event-stream-route';
import {
  PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  pagePresentationCodec,
} from './page-presentation-codec';
import { brandRouterHref, type RouterHref } from './router-href';
import type { MutationFn, RunQueryFn, WithQueryRuntime } from './query-runtime';
import type { SerializableResult } from './result';
import {
  isStaticComponent,
  type RouteComponent,
  type StaticComponentRef,
  type StrategyComponentRef,
} from './strategy';
import type { EventStreamHandler } from './use-event-stream-hooks';

// Symbol for parent outlet (replacement routes)
export const PARENT = Symbol.for('inkibra.router.parent');
export type PARENT = typeof PARENT;

// ---------------------------------------------------------------------------
// Basic helper types
// ---------------------------------------------------------------------------

type Validator<T> = (input: unknown) => IValidation<T>;

// Re-use ApiRouteMap from app-route.ts
type ApiRouteMap = BaseApiRouteMap;

// Empty context type - represents "no context requirements"
// Must be {} not Record<string, never> because Record<string, never> creates
// an index signature requiring all values to be never
type EmptyContext = {};

type ContextCodecKeysByScope<
  TCodecs extends ContextCodecMap,
  TScope extends string,
> = {
  readonly [
    K in Extract<keyof TCodecs, string>
  ]: TCodecs[K]['scope'] extends TScope ? K : never;
}[Extract<keyof TCodecs, string>];

type NonResponseContextCodecs<TCodecs extends ContextCodecMap> = Pick<
  TCodecs,
  | ContextCodecKeysByScope<TCodecs, 'session'>
  | ContextCodecKeysByScope<TCodecs, 'device'>
>;

type EmptyContextCodecs = Record<never, never>;

type ApiClientContextCodecs<T extends ApiRouteMap> =
  InheritedContextCodecsFromApiRoutes<T> extends infer TInherited
    ? [TInherited] extends [never]
      ? EmptyContext
      : TInherited extends ContextCodecMap
        ? ContextCodecMapPlainNonResponseCodecs<TInherited>
        : EmptyContext
    : EmptyContext;

// Extract the client-supplied context data type from API routes.
type ApiContextFromMap<T extends ApiRouteMap> = RouteContextFromCodecs<
  ApiClientContextCodecs<T>
>;

type EventStreamMap = Record<string, AnyEventStreamRoute>;

// ---------------------------------------------------------------------------
// Mixed Route Map - allows API routes and EventStream routes in same object
// ---------------------------------------------------------------------------

/**
 * A map that can contain both API routes and EventStream routes.
 * Users can pass: { getChannel, sendMessage, chatMessages }
 * where some are API routes and some are event streams.
 */
type MixedRouteMap = Record<string, AnyApiRoute | AnyEventStreamRoute>;

/**
 * Extract only the API routes from a mixed map.
 */
type ExtractApiFromMixed<T extends MixedRouteMap> = {
  [
    K in Extract<keyof T, string> as T[K]['routeKind'] extends 'api' ? K : never
  ]: Extract<T[K], AnyApiRoute>;
};

/**
 * Extract only the EventStream routes from a mixed map.
 */
type ExtractStreamsFromMixed<T extends MixedRouteMap> = {
  [
    K in Extract<keyof T, string> as T[K]['routeKind'] extends 'event-stream'
      ? K
      : never
  ]: Extract<T[K], AnyEventStreamRoute>;
};

// ---------------------------------------------------------------------------
// Event stream extraction from page/tree
// ---------------------------------------------------------------------------

type ExtractEventStreams<T> = T extends {
  __page: { eventStreams: EventStreamMap };
}
  ? LiteralRouteMap<T['__page']['eventStreams']>
  : T extends { eventStreams: EventStreamMap }
    ? LiteralRouteMap<T['eventStreams']>
    : {};
type EventStreamImplementations<T extends EventStreamMap> = {
  [K in keyof T]: EventStreamHandler<T[K]>;
};

export type LoaderSchema<TData, TError> = {
  readonly response: Validator<TData>;
  readonly error: Validator<TError>;
};

export type LoaderDataFromSchema<
  TSchema extends LoaderSchema<unknown, unknown>,
> = InferValidatorType<TSchema['response']>;

export type LoaderErrorFromSchema<
  TSchema extends LoaderSchema<unknown, unknown>,
> = InferValidatorType<TSchema['error']>;

export type LoaderResultFromSchema<
  TSchema extends LoaderSchema<unknown, unknown>,
> = SerializableResult<
  LoaderDataFromSchema<TSchema>,
  LoaderErrorFromSchema<TSchema>
>;

export type SegmentParserConfig<TParam = string> = {
  readonly schema?: PathParamsSchema<TParam>;
};

type QuerySchema = Record<string, Validator<unknown>>;

type InferValidatorType<V> = V extends Validator<infer T> ? T : never;
type TypeFromQuerySchema<S extends QuerySchema> = {
  [K in keyof S]?: InferValidatorType<S[K]>;
};

// Path parameter extraction
type ExtractParamName<T extends string> = T extends `:${infer Name}`
  ? Name
  : never;
type IsParam<T extends string> = T extends `:${string}` ? true : false;
type RouteParams = Record<string, unknown>;
type AddParam<TPath extends string, P extends RouteParams, TParam = string> =
  IsParam<TPath> extends true
    ? P & { readonly [K in ExtractParamName<TPath>]: TParam }
    : P;

// Union to Intersection helper for flattening $paths
// eslint-disable-next-line typescript/no-explicit-any -- utility type
type UnionToIntersection<U> = (U extends any ? (k: U) => void : never) extends (
  k: infer I,
) => void
  ? I
  : never;

// Any presentation: the web's React components, or a strategy reference to another
// host's presentation (`strategy.for<Screen>().sync(...)`).
// eslint-disable-next-line typescript/no-explicit-any -- props vary by component
type AnyRouteComponent = RouteComponent<any> | StrategyComponentRef<unknown>;

export type RouteSkeletonProps = Record<string, never>;
export type RoutePlaceholderComponent = React.ComponentType<RouteSkeletonProps>;

export type ErrorBoundaryWrapperProps = {
  ErrorBoundary: (props: {
    error: unknown;
    reset: () => void;
  }) => React.ReactNode;
};

// ---------------------------------------------------------------------------
// Accumulated context flowing through the tree
// ---------------------------------------------------------------------------

type AccCtx<
  TRootCodecs extends ContextCodecMap,
  P extends RouteParams,
  Q extends Record<string, Record<string, unknown>>,
  C extends CapabilityDefinitionMap,
  TAvailableCodecs extends ContextCodecMap = TRootCodecs,
  TPublic extends boolean = boolean,
> = {
  readonly rootCodecs: TRootCodecs;
  readonly rootCtx: ContextPair<TRootCodecs>['ctx'];
  readonly rootCtxResult: ContextPair<TRootCodecs>['ctxResult'];
  readonly params: P;
  readonly query: Q;
  readonly capabilities: C;
  readonly availableCodecs: TAvailableCodecs;
  readonly availableCtx: ContextPair<TAvailableCodecs>['ctx'];
  readonly availableCtxResult: ContextPair<TAvailableCodecs>['ctxResult'];
  readonly public: TPublic;
};

type AnyAccCtx = AccCtx<
  Record<never, never>,
  RouteParams,
  Record<string, Record<string, unknown>>,
  CapabilityDefinitionMap,
  Record<never, never>,
  boolean
>;

type EmptyCtx<
  TRootCodecs extends ContextCodecMap,
  TAvailableCodecs extends ContextCodecMap = TRootCodecs,
  TPublic extends boolean = false,
> = AccCtx<
  TRootCodecs,
  Record<string, never>,
  // Query namespaces accumulate by intersection; an index signature here
  // would forbid every namespace added by an outlet.
  Record<never, never>,
  Record<string, never>,
  TAvailableCodecs,
  TPublic
>;

type MergeCaps<
  Parent extends CapabilityDefinitionMap,
  Child extends CapabilityDefinitionMap,
> = Parent & Child;

// ---------------------------------------------------------------------------
// Page config - with typed apiRoutes and eventStreams
// ---------------------------------------------------------------------------

type PageLoaderBase = {
  readonly load: unknown;
};

/**
 * Shared page-presentation shape for page inputs with and without loaders.
 */
export type RoutePagePresentationBase = {
  readonly component: AnyRouteComponent;
  readonly skeleton?: RoutePlaceholderComponent;
  readonly errorBoundary?: ErrorBoundaryWrapperProps['ErrorBoundary'];
  readonly loader?: PageLoaderBase;
  readonly apiRoutes?: ApiRouteMap;
  readonly eventStreams?: EventStreamMap;
};

type PagePresentation<TComponent extends AnyRouteComponent> = Omit<
  RoutePagePresentationBase,
  'component' | 'apiRoutes' | 'eventStreams'
> & {
  readonly component: TComponent & AnyRouteComponent;
};

export function pageHasStaticLoader(
  page: RoutePagePresentationBase,
): page is RoutePagePresentationBase & { readonly loader: PageLoaderBase } {
  return page.loader !== undefined;
}

export function pageHasPlaceholder(
  page: RoutePagePresentationBase,
): page is RoutePagePresentationBase & {
  readonly skeleton: RoutePlaceholderComponent;
} {
  return page.skeleton !== undefined;
}

export type PageLoader<
  TRootCodecs extends ContextCodecMap,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TSchema extends LoaderSchema<unknown, unknown>,
  TPublic extends boolean,
> = {
  readonly schema: TSchema;
  readonly load: (
    api: TPublic extends true
      ? ApiRouteImplementations<PublicApiRouteMap<TApi>>
      : ApiRouteImplementations<TApi>,
    args: {
      readonly params: TParams;
      readonly query: TQuery;
      readonly ctx: ContextPair<TRootCodecs>['ctx'] & { capabilities: TCaps };
      readonly ctxResult: ContextPair<TRootCodecs>['ctxResult'];
    },
  ) => Promise<LoaderResultFromSchema<TSchema>>;
};

type PageWithoutLoader<TComponent extends AnyRouteComponent> =
  PagePresentation<TComponent> & { readonly loader?: undefined };

type PageWithLoader<
  TLoader,
  TComponent extends AnyRouteComponent,
> = PagePresentation<TComponent> & { readonly loader: TLoader };

type PageConfigInputWithLoader<
  TRootCodecs extends ContextCodecMap,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TSchema extends LoaderSchema<unknown, unknown>,
  TPublic extends boolean,
  TComponent extends AnyRouteComponent,
> = PageWithLoader<
  PageLoader<TRootCodecs, TParams, TQuery, TCaps, TApi, TSchema, TPublic>,
  TComponent
>;

type DistributiveOmit<T, TKeys extends PropertyKey> = T extends unknown
  ? Omit<T, TKeys>
  : never;

/**
 * PageConfigInput - what users pass to .page().
 * Does not include apiRoutes or eventStreams, which .api() adds to the stored page config.
 */

type PageConfigInput<
  TRootCodecs extends ContextCodecMap,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TPublic extends boolean,
  TComponent extends AnyRouteComponent,
> = DistributiveOmit<
  | PageWithoutLoader<TComponent>
  | PageConfigInputWithLoader<
      TRootCodecs,
      TParams,
      TQuery,
      TCaps,
      TApi,
      LoaderSchema<unknown, unknown>,
      TPublic,
      TComponent
    >,
  'apiRoutes' | 'eventStreams'
>;

/**
 * PageConfig - stored configuration with apiRoutes and eventStreams
 * NOTE: apiRoutes and eventStreams are included so tree extractors can find them
 */
export type PageConfig<
  TRootCodecs extends ContextCodecMap,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TStreams extends EventStreamMap = Record<string, never>,
  TLoaderSchema extends LoaderSchema<unknown, unknown> | undefined = undefined,
  TPublic extends boolean = false,
  TComponent extends AnyRouteComponent = AnyRouteComponent,
> = DistributiveOmit<
  | PageWithoutLoader<TComponent>
  | PageConfigInputWithLoader<
      TRootCodecs,
      TParams,
      TQuery,
      TCaps,
      TApi,
      Extract<TLoaderSchema, LoaderSchema<unknown, unknown>>,
      TPublic,
      TComponent
    >,
  'apiRoutes' | 'eventStreams'
> & {
  // API routes used by this page - enables structural extraction via ApiRoutesFromTree
  readonly apiRoutes: TApi;
  // Event streams used by this page - enables structural extraction and typed props
  readonly eventStreams: TStreams;
};

// ---------------------------------------------------------------------------
// Node shapes
// ---------------------------------------------------------------------------

type LeafNode<
  TPath extends string,
  TCtx extends AnyAccCtx,
  TPage extends RoutePagePresentationBase,
  TSegmentParam = string,
> = {
  readonly __kind: 'leaf';
  readonly path: TPath;
  readonly __ctx: TCtx;
  readonly __page: TPage;
  readonly __segment: SegmentParserConfig<TSegmentParam>;
  readonly __public?: boolean;
};
type SegmentNode<
  TPath extends string,
  TCtx extends AnyAccCtx,
  TOutlets extends OutletsMap,
  TPage extends RoutePagePresentationBase,
  TSegmentParam = string,
> = {
  readonly __kind: 'segment';
  readonly path: TPath;
  readonly __ctx: TCtx;
  readonly __outlets: TOutlets;
  readonly __page: TPage;
  readonly __segment: SegmentParserConfig<TSegmentParam>;
  readonly __public?: boolean;
};
type OutletNode<
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
  TSegments extends SegmentsMap,
> = {
  readonly __kind: 'outlet';
  readonly __childCtx: TChildCtx;
  readonly __config: { providesCapabilities?: TCaps; querySchema?: TQuery };
  readonly __segments: TSegments;
};

export type DeferredResolverArgs<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly string[],
  TResolverApi extends ApiRouteMap,
> = {
  readonly ctx: ContextPair<
    TCodecs,
    Extract<TSelected[number], keyof TCodecs & string>
  >['ctx'];
  readonly ctxResult: ContextPair<
    TCodecs,
    Extract<TSelected[number], keyof TCodecs & string>
  >['ctxResult'];
  readonly api: ApiRouteImplementations<TResolverApi>;
};

export type DeferredConfig<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly string[],
  TResolverApi extends ApiRouteMap,
> = {
  readonly selectedKeys: TSelected;
  readonly resolve: (
    args: DeferredResolverArgs<TCodecs, TSelected, TResolverApi>,
  ) => Promise<void>;
  readonly apiRoutes: TResolverApi;
  readonly placeholder?: React.ComponentType;
};

export type DeferredOutletNode<
  TCodecs extends ContextCodecMap,
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
  TSegments extends SegmentsMap,
  TSelected extends readonly string[],
  TResolverApi extends ApiRouteMap = Record<string, never>,
> = {
  readonly __kind: 'deferredOutlet';
  readonly __childCtx: TChildCtx;
  readonly __config: {
    providesCapabilities?: TCaps;
    querySchema?: TQuery;
    deferred: DeferredConfig<TCodecs, TSelected, TResolverApi>;
  };
  readonly __segments: TSegments;
};

type AppRouteNode<
  TRootCodecs extends ContextCodecMap,
  TOutlets extends OutletsMap,
  TRootPage extends RoutePagePresentationBase = RoutePagePresentationBase,
  TContextCodecs extends ContextCodecMap = TRootCodecs,
  TAvailableCodecs extends ContextCodecMap = TRootCodecs,
  TPublic extends boolean = boolean,
> = {
  readonly __kind: 'appRoute';
  readonly __ctx: EmptyCtx<TRootCodecs, TAvailableCodecs, TPublic>;
  readonly __outlets: TOutlets;
  readonly __page: TRootPage;
  readonly $paths: PathsFromOutlets<TOutlets>;
  /** Pages accessor - preserves outlet structure for component typing */
  readonly $pages: PagesFromOutlets<TOutlets, PathsFromOutlets<TOutlets>>;
  /** Runtime access to context codecs for context-result resolution */
  readonly __contextCodecs: TContextCodecs;
  /** Runtime access to context codec names for extraction */
  readonly __contextCodecNames: Array<keyof TContextCodecs & string>;
  readonly __public?: boolean;
};

type LiteralRouteMap<T> = string extends keyof T ? {} : T;

export type ApiRoutesFromPage<TPage> = TPage extends {
  readonly apiRoutes: infer TApi extends BaseApiRouteMap;
}
  ? LiteralRouteMap<TApi>
  : {};

type PageApiRoutes<TPage> = ApiRoutesFromPage<TPage>;

export function getPageApiRoutes(
  page: RoutePagePresentationBase,
): BaseApiRouteMap {
  return page.apiRoutes ?? {};
}

export function getPageEventStreams(
  page: RoutePagePresentationBase,
): EventStreamMap {
  return page.eventStreams ?? {};
}

/**
 * Runtime twin of {@link ApiRoutesFromMatchableTree}: the alias-keyed API
 * route map a tree declares, collected across page, outlets, segments and
 * deferred resolvers.
 *
 * This is the ONE place that knows a tree's alias -> route binding at
 * runtime. `.api({ alias: Route })` deliberately renames, so the alias a
 * component consumes and the canonical `route.name` a backend registers are
 * different namespaces; anything bridging them MUST read this map rather
 * than assume the two coincide.
 */
export function collectTreeApiRoutes<
  TTree extends { readonly __outlets: OutletsMap; readonly __page: unknown },
>(tree: TTree): ApiRoutesFromMatchableTree<TTree> {
  // Untyped while collecting: the alias keys come from the tree's own maps.
  // The single blessing at the return is the one place a type is asserted,
  // and it is earned by having walked that exact tree.
  const collected: Record<string, unknown> = {};
  const addPage = (page: unknown): void => {
    if (typeof page !== 'object' || page === null || !('apiRoutes' in page)) {
      return;
    }
    const apiRoutes = page.apiRoutes;
    if (typeof apiRoutes !== 'object' || apiRoutes === null) {
      return;
    }
    for (const [alias, route] of Object.entries(apiRoutes)) {
      collected[alias] = route;
    }
  };
  const walkSegments = (segments: SegmentsMap): void => {
    for (const node of Object.values(segments)) {
      addPage(node.__page);
      if (node.__kind === 'segment') {
        walkOutlets(node.__outlets);
      }
    }
  };
  const walkOutlets = (outlets: OutletsMap): void => {
    for (const outlet of [...Object.values(outlets), outlets[PARENT]]) {
      if (outlet === undefined) {
        continue;
      }
      if (outlet.__kind === 'deferredOutlet') {
        for (const [alias, route] of Object.entries(
          outlet.__config.deferred.apiRoutes,
        )) {
          collected[alias] = route;
        }
      }
      walkSegments(outlet.__segments);
    }
  };
  addPage(tree.__page);
  walkOutlets(tree.__outlets);
  // Producer blessing: this function walked the very tree whose type the
  // return annotation describes, using that tree's own alias keys.
  return collected as ApiRoutesFromMatchableTree<TTree>;
}

type ApiRoutesFromLeaf<T> =
  T extends LeafNode<any, any, infer P, unknown> ? PageApiRoutes<P> : {};

type ApiRoutesFromSegment<T> =
  T extends SegmentNode<any, any, infer O, infer P, unknown>
    ? PageApiRoutes<P> & ApiRoutesFromOutlets<O>
    : {};

type ApiRoutesFromDeferred<T> =
  T extends DeferredOutletNode<
    any,
    any,
    any,
    any,
    infer Segs,
    any,
    infer ResolverApi
  >
    ? ResolverApi & ApiRoutesFromSegments<Segs>
    : {};

type ApiRoutesFromSegments<TSegments> = UnionToIntersection<
  {
    [K in keyof TSegments]: TSegments[K] extends { __kind: infer KKind }
      ? KKind extends 'leaf'
        ? ApiRoutesFromLeaf<TSegments[K]>
        : KKind extends 'segment'
          ? ApiRoutesFromSegment<TSegments[K]>
          : {}
      : {};
  }[keyof TSegments]
>;

type ApiRoutesFromOutlets<TOutlets extends OutletsMap> = UnionToIntersection<
  {
    [K in keyof TOutlets]: TOutlets[K] extends OutletNode<
      any,
      any,
      any,
      infer Segs
    >
      ? ApiRoutesFromSegments<Segs>
      : TOutlets[K] extends DeferredOutletNode<
            any,
            any,
            any,
            any,
            any,
            any,
            any
          >
        ? ApiRoutesFromDeferred<TOutlets[K]>
        : {};
  }[keyof TOutlets]
>;

type CapabilityDefinitionsFromSegments<TSegments extends SegmentsMap> =
  UnionToIntersection<
    {
      [K in keyof TSegments]: TSegments[K] extends SegmentNode<
        any,
        any,
        infer Outlets,
        any
      >
        ? CapabilityDefinitionsFromOutlets<Outlets>
        : {};
    }[keyof TSegments]
  > extends infer Caps extends CapabilityDefinitionMap
    ? Caps
    : Record<string, never>;

type CapabilityDefinitionsFromOutlets<TOutlets extends OutletsMap> =
  UnionToIntersection<
    {
      [K in keyof TOutlets]: TOutlets[K] extends OutletNode<
        any,
        infer Caps,
        any,
        infer Segs
      >
        ? LiteralRouteMap<Caps> & CapabilityDefinitionsFromSegments<Segs>
        : TOutlets[K] extends DeferredOutletNode<
              any,
              any,
              infer Caps,
              any,
              infer Segs,
              any
            >
          ? LiteralRouteMap<Caps> & CapabilityDefinitionsFromSegments<Segs>
          : {};
    }[keyof TOutlets]
  > extends infer Caps extends CapabilityDefinitionMap
    ? Caps
    : Record<string, never>;

type RootCtxWithOutletCapabilities<
  TRootCtx extends ContextCodecMap,
  TOutlets extends OutletsMap,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
> = AccCtx<
  TRootCtx,
  {},
  Record<never, never>,
  CapabilityDefinitionsFromOutlets<TOutlets>,
  TAvailableCtx,
  TPublic
>;

export type ApiRoutesFromTree<
  TTree extends AppRouteNode<any, any, any, any, any>,
> =
  TTree extends AppRouteNode<any, infer O, infer P, any, any>
    ? PageApiRoutes<P> & ApiRoutesFromOutlets<O>
    : {};

export type ApiRoutesFromMatchableTree<
  TTree extends { readonly __outlets: OutletsMap; readonly __page: unknown },
> =
  TTree extends AppRouteNode<any, any, any, any, any>
    ? ApiRoutesFromTree<TTree>
    : PageApiRoutes<TTree['__page']> & ApiRoutesFromOutlets<TTree['__outlets']>;
export type EventStreamsFromMatchableTree<
  TTree extends { readonly __outlets: OutletsMap; readonly __page: unknown },
> = PageEventStreams<TTree['__page']> &
  EventStreamsFromOutlets<TTree['__outlets']>;

type EventStreamsFromSegments<TSegments extends SegmentsMap> =
  UnionToIntersection<
    {
      [K in keyof TSegments]: PageEventStreams<TSegments[K]['__page']> &
        (TSegments[K] extends {
          readonly __kind: 'segment';
          readonly __outlets: infer TOutlets extends OutletsMap;
        }
          ? EventStreamsFromOutlets<TOutlets>
          : {});
    }[keyof TSegments]
  >;

type EventStreamsFromOutlets<TOutlets extends OutletsMap> = UnionToIntersection<
  {
    [K in keyof TOutlets]: EventStreamsFromSegments<TOutlets[K]['__segments']>;
  }[keyof TOutlets]
>;

export type PageEventStreams<TPage> = TPage extends {
  eventStreams: EventStreamMap;
}
  ? LiteralRouteMap<TPage['eventStreams']>
  : {};

export type EventStreamsFromTree<
  TTree extends AppRouteNode<any, any, any, any, any>,
> = PageEventStreams<TTree['__page']> &
  EventStreamsFromOutlets<TTree['__outlets']>;

export type OutletsMap = {
  [key: string]:
    | OutletNode<any, any, any, SegmentsMap>
    | DeferredOutletNode<any, any, any, any, SegmentsMap, any, any>;
} & {
  [PARENT]?: OutletNode<any, any, any, SegmentsMap>;
};

export type AnyLeafNode = LeafNode<
  string,
  AnyAccCtx,
  RoutePagePresentationBase,
  unknown
>;
export type AnySegmentNode = SegmentNode<
  string,
  AnyAccCtx,
  OutletsMap,
  RoutePagePresentationBase,
  unknown
>;
export type SegmentsMap = Record<string, AnyLeafNode | AnySegmentNode>;

// ---------------------------------------------------------------------------
// Fluent Builders
// ---------------------------------------------------------------------------

/**
 * SegmentBuilder - entry point for defining a segment/leaf
 * 1. .api() - optional, sets TApi and TStreams (accepts mixed routes)
 * 2. .page() - required, uses TApi
 * 3. .outlets() - optional (only for segments)
 */
type SegmentDefinitionBuilder<TCtx extends AnyAccCtx> = {
  // Start defining a leaf
  leaf<TPath extends string>(
    path: TPath,
  ): RouteConfigBuilder<
    'leaf',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params']>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public']
  >;

  leaf<TPath extends `:${string}`, TParam>(
    path: TPath,
    config: { readonly schema: PathParamsSchema<TParam> },
  ): RouteConfigBuilder<
    'leaf',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  >;

  // Start defining a segment
  segment<TPath extends string>(
    path: TPath,
  ): RouteConfigBuilder<
    'segment',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params']>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public']
  >;

  segment<TPath extends `:${string}`, TParam>(
    path: TPath,
    config: { readonly schema: PathParamsSchema<TParam> },
  ): RouteConfigBuilder<
    'segment',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  >;
};

// Builder state for constructing a route
interface RouteConfigBuilder<
  Kind extends 'leaf' | 'segment',
  TRootCtx extends ContextCodecMap,
  TPath extends string,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TStreams extends EventStreamMap = Record<string, never>,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
  TSegmentParam = string,
> {
  public(): RouteConfigBuilder<
    Kind,
    EmptyContextCodecs,
    TPath,
    TParams,
    TQuery,
    TCaps,
    TApi,
    TStreams,
    TAvailableCtx,
    true,
    TSegmentParam
  >;

  api<TMixed extends MixedRouteMap>(
    routes: RouteContextFromCodecs<TAvailableCtx> extends ApiContextFromMap<
      ExtractApiFromMixed<TMixed>
    >
      ? TMixed
      : never,
  ): RouteConfigBuilder<
    Kind,
    TRootCtx,
    TPath,
    TParams,
    TQuery,
    TCaps,
    ExtractApiFromMixed<TMixed>,
    ExtractStreamsFromMixed<TMixed>,
    TAvailableCtx,
    TPublic,
    TSegmentParam
  >;

  page<TComponent extends AnyRouteComponent = AnyRouteComponent>(
    config: PageWithoutLoader<TComponent>,
  ): Kind extends 'leaf'
    ? LeafNode<
        TPath,
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          undefined,
          TPublic,
          TComponent
        >,
        TSegmentParam
      >
    : SegmentOutletsBuilder<
        TRootCtx,
        TPath,
        TParams,
        TQuery,
        TCaps,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          undefined,
          TPublic,
          TComponent
        >,
        TAvailableCtx,
        TPublic,
        TSegmentParam
      >;

  page<
    TSchema extends LoaderSchema<unknown, unknown>,
    TComponent extends AnyRouteComponent = AnyRouteComponent,
  >(
    config: PageConfigInputWithLoader<
      TRootCtx,
      TParams,
      TQuery,
      TCaps,
      TApi,
      TSchema,
      TPublic,
      TComponent
    >,
  ): Kind extends 'leaf'
    ? LeafNode<
        TPath,
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TSegmentParam
      >
    : SegmentOutletsBuilder<
        TRootCtx,
        TPath,
        TParams,
        TQuery,
        TCaps,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TAvailableCtx,
        TPublic,
        TSegmentParam
      >;
}

// Builder for adding outlets to a segment
interface SegmentOutletsBuilder<
  TRootCtx extends ContextCodecMap,
  TPath extends string,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TPage extends RoutePagePresentationBase,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
  TSegmentParam = string,
> {
  outlets<TOutlets extends OutletsMap>(
    build: (
      b: OutletContainerBuilder<
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>
      >,
    ) => TOutlets,
  ): SegmentNode<
    TPath,
    AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
    TOutlets,
    TPage,
    TSegmentParam
  >;
}

// Builder for creating outlets
type ResolverApiCompatible<
  TSelectedCodecs extends ContextCodecMap,
  TResolverApi extends ApiRouteMap,
> = [InheritedContextCodecsFromApiRoutes<TResolverApi>] extends [never]
  ? unknown
  : InheritedContextCodecsFromApiRoutes<TResolverApi> extends ContextCodecMap
    ? Exclude<
        keyof InheritedContextCodecsFromApiRoutes<TResolverApi>,
        keyof TSelectedCodecs
      > extends never
      ? unknown
      : never
    : never;

type SelectedContextCodecs<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
> =
  Pick<TCodecs, TSelected[number]> extends infer TPicked extends ContextCodecMap
    ? TPicked
    : Record<never, never>;

type DeferredCommonInput<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
> = {
  readonly context: TSelected;
  readonly placeholder?: React.ComponentType;
  readonly providesCapabilities?: TCaps;
  readonly querySchema?: TQuery;
};

type DeferredInputWithoutApi<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
> = DeferredCommonInput<TCodecs, TSelected, TCaps, TQuery> & {
  readonly api?: undefined;
  readonly resolve: (
    args: DeferredResolverArgs<TCodecs, TSelected, Record<string, never>>,
  ) => Promise<void>;
};

type DeferredInputWithApi<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
> = DeferredCommonInput<TCodecs, TSelected, TCaps, TQuery> & {
  readonly api: TResolverApi &
    ResolverApiCompatible<
      SelectedContextCodecs<TCodecs, TSelected>,
      TResolverApi
    >;
  readonly resolve: (
    args: DeferredResolverArgs<TCodecs, TSelected, TResolverApi>,
  ) => Promise<void>;
};

function hasDeferredApi<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
>(
  config:
    | DeferredInputWithoutApi<TCodecs, TSelected, TCaps, TQuery>
    | DeferredInputWithApi<TCodecs, TSelected, TResolverApi, TCaps, TQuery>,
): config is DeferredInputWithApi<
  TCodecs,
  TSelected,
  TResolverApi,
  TCaps,
  TQuery
> {
  return config.api !== undefined;
}

type OutletContainerBuilder<TParentCtx extends AnyAccCtx> = {
  outlet<
    TName extends string,
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config?: { providesCapabilities?: TCaps; querySchema?: TQuery },
  ): OutletContentBuilder<
    AccCtx<
      TParentCtx['rootCodecs'],
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      TParentCtx['availableCodecs'],
      TParentCtx['public']
    >,
    TCaps,
    TQuery
  >;

  deferred<
    TName extends string,
    TSelected extends readonly Extract<
      keyof TParentCtx['availableCodecs'],
      string
    >[],
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config: DeferredInputWithoutApi<
      TParentCtx['availableCodecs'],
      TSelected,
      TCaps,
      TQuery
    >,
  ): DeferredOutletContentBuilder<
    TParentCtx['availableCodecs'],
    AccCtx<
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      false
    >,
    TCaps,
    TQuery,
    TSelected,
    Record<string, never>
  >;

  deferred<
    TName extends string,
    TSelected extends readonly Extract<
      keyof TParentCtx['availableCodecs'],
      string
    >[],
    TResolverApi extends ApiRouteMap,
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config: DeferredInputWithApi<
      TParentCtx['availableCodecs'],
      TSelected,
      TResolverApi,
      TCaps,
      TQuery
    >,
  ): DeferredOutletContentBuilder<
    TParentCtx['availableCodecs'],
    AccCtx<
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      false
    >,
    TCaps,
    TQuery,
    TSelected,
    TResolverApi
  >;

  // Replacement outlet (renders in parent slot)
  replacement<TSegments extends SegmentsMap>(
    buildSegments: (
      b: SegmentDefinitionBuilder<TParentCtx>,
    ) => TSegments & EnforceKeyPathMatch<TSegments>,
  ): OutletNode<
    TParentCtx,
    Record<string, never>,
    Record<string, never>,
    TSegments
  >;
};

// Builder for filling an outlet with segments
type OutletContentBuilder<
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
> = {
  segments<TSegments extends SegmentsMap>(
    build: (
      b: SegmentDefinitionBuilder<TChildCtx>,
    ) => TSegments & EnforceKeyPathMatch<TSegments>,
  ): OutletNode<TChildCtx, TCaps, TQuery, TSegments>;
};

type DeferredOutletContentBuilder<
  TConfigCodecs extends ContextCodecMap,
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
  TSelected extends readonly string[],
  TResolverApi extends ApiRouteMap = Record<string, never>,
> = {
  segments<TSegments extends SegmentsMap>(
    build: (
      b: SegmentDefinitionBuilder<TChildCtx>,
    ) => TSegments &
      EnforceKeyPathMatch<TSegments> &
      EnforceNoStaticBelowDeferred<TSegments>,
  ): DeferredOutletNode<
    TConfigCodecs,
    TChildCtx,
    TCaps,
    TQuery,
    TSegments,
    TSelected,
    TResolverApi
  >;
};

// ---------------------------------------------------------------------------
// Key === Path enforcement
// ---------------------------------------------------------------------------

type EnforceKeyPathMatch<TMap extends SegmentsMap> = {
  [K in keyof TMap]: K extends string
    ? TMap[K] extends LeafNode<infer P, any, any>
      ? P extends K
        ? TMap[K]
        : `Error: path '${P & string}' must match key '${K}'`
      : TMap[K] extends SegmentNode<infer P, any, any, any>
        ? P extends K
          ? TMap[K]
          : `Error: path '${P & string}' must match key '${K}'`
        : TMap[K]
    : TMap[K];
};

type StaticBelowDeferredResult<TNode, TPage> = TPage extends {
  component: infer TComponent;
}
  ? [StaticComponentRef] extends [TComponent]
    ? [TComponent] extends [StaticComponentRef]
      ? 'Error: strategy.static is not allowed below a deferred outlet'
      : TNode
    : TNode
  : TNode;

type EnforceNoStaticBelowDeferred<TMap extends SegmentsMap> = {
  [K in keyof TMap]: TMap[K] extends LeafNode<any, any, infer Page>
    ? StaticBelowDeferredResult<TMap[K], Page>
    : TMap[K] extends SegmentNode<any, any, infer Outlets, infer Page>
      ? StaticBelowDeferredResult<
          TMap[K] & {
            __outlets: {
              [O in keyof Outlets]: Outlets[O] extends OutletNode<
                any,
                any,
                any,
                infer Segs
              >
                ? Outlets[O] & {
                    __segments: EnforceNoStaticBelowDeferred<Segs>;
                  }
                : Outlets[O] extends DeferredOutletNode<
                      any,
                      any,
                      any,
                      any,
                      infer Segs,
                      any
                    >
                  ? Outlets[O] & {
                      __segments: EnforceNoStaticBelowDeferred<Segs>;
                    }
                  : Outlets[O];
            };
          },
          Page
        >
      : TMap[K];
};

function isOutletMapEntry(value: unknown): value is OutletsMap[string] {
  return (
    typeof value === 'object' &&
    value !== null &&
    '__segments' in value &&
    '__kind' in value
  );
}

function assertNoStaticBelowDeferred(segments: SegmentsMap): void {
  for (const node of Object.values(segments)) {
    if (isStaticComponent(node.__page.component)) {
      throw new Error('strategy.static is not allowed below a deferred outlet');
    }
    if (node.__kind === 'segment') {
      for (const outlet of Object.values(node.__outlets)) {
        if (isOutletMapEntry(outlet)) {
          assertNoStaticBelowDeferred(outlet.__segments);
        }
      }
      if (node.__outlets[PARENT]) {
        assertNoStaticBelowDeferred(node.__outlets[PARENT].__segments);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// Implementations - Fully Generic
// ---------------------------------------------------------------------------

/**
 * Runtime helper to partition a mixed route map into API routes and event streams.
 */
type PartitionedMixedRoutes<TMixed extends MixedRouteMap> = {
  api: ExtractApiFromMixed<TMixed>;
  streams: ExtractStreamsFromMixed<TMixed>;
};

type PartitionedMixedRouteDraft<TMixed extends MixedRouteMap> = {
  api: Partial<Record<Extract<keyof TMixed, string>, AnyApiRoute>>;
  streams: Partial<Record<Extract<keyof TMixed, string>, AnyEventStreamRoute>>;
};

function partitionMixedRoutes<const TMixed extends MixedRouteMap>(
  mixed: TMixed,
): PartitionedMixedRoutes<TMixed> {
  const draft: PartitionedMixedRouteDraft<TMixed> = {
    api: {},
    streams: {},
  };

  for (const key in mixed) {
    const route = mixed[key];
    if (route === undefined) {
      throw new Error(`No route registered for "${key}"`);
    }
    if (isApiRoute(route)) {
      draft.api[key] = route;
      continue;
    }
    if (isEventStreamRoute(route)) {
      draft.streams[key] = route;
    }
  }

  return draft as PartitionedMixedRouteDraft<TMixed> &
    PartitionedMixedRoutes<TMixed>;
}

class RouteConfigBuilderImpl<
  Kind extends 'leaf' | 'segment',
  TRootCtx extends ContextCodecMap,
  TPath extends string,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TApi extends ApiRouteMap,
  TStreams extends EventStreamMap = Record<string, never>,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
  TSegmentParam = string,
> implements RouteConfigBuilder<
  Kind,
  TRootCtx,
  TPath,
  TParams,
  TQuery,
  TCaps,
  TApi,
  TStreams,
  TAvailableCtx,
  TPublic,
  TSegmentParam
> {
  constructor(
    private kind: Kind,
    private path: TPath,
    private readonly segmentConfig: SegmentParserConfig<TSegmentParam>,
    private apiRoutes: TApi,
    private eventStreams: TStreams = {} as TStreams,
    private readonly isPublic = false,
  ) {}

  public(): RouteConfigBuilder<
    Kind,
    EmptyContextCodecs,
    TPath,
    TParams,
    TQuery,
    TCaps,
    TApi,
    TStreams,
    TAvailableCtx,
    true,
    TSegmentParam
  > {
    return new RouteConfigBuilderImpl<
      Kind,
      EmptyContextCodecs,
      TPath,
      TParams,
      TQuery,
      TCaps,
      TApi,
      TStreams,
      TAvailableCtx,
      true,
      TSegmentParam
    >(
      this.kind,
      this.path,
      this.segmentConfig,
      this.apiRoutes,
      this.eventStreams,
      true,
    );
  }

  api<TMixed extends MixedRouteMap>(
    routes: RouteContextFromCodecs<TAvailableCtx> extends ApiContextFromMap<
      ExtractApiFromMixed<TMixed>
    >
      ? TMixed
      : never,
  ): RouteConfigBuilder<
    Kind,
    TRootCtx,
    TPath,
    TParams,
    TQuery,
    TCaps,
    ExtractApiFromMixed<TMixed>,
    ExtractStreamsFromMixed<TMixed>,
    TAvailableCtx,
    TPublic,
    TSegmentParam
  > {
    const { api, streams } = partitionMixedRoutes<TMixed>(routes);
    return new RouteConfigBuilderImpl<
      Kind,
      TRootCtx,
      TPath,
      TParams,
      TQuery,
      TCaps,
      ExtractApiFromMixed<TMixed>,
      ExtractStreamsFromMixed<TMixed>,
      TAvailableCtx,
      TPublic,
      TSegmentParam
    >(this.kind, this.path, this.segmentConfig, api, streams, this.isPublic);
  }

  page<TComponent extends AnyRouteComponent = AnyRouteComponent>(
    config: PageWithoutLoader<TComponent>,
  ): Kind extends 'leaf'
    ? LeafNode<
        TPath,
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          undefined,
          TPublic,
          TComponent
        >,
        TSegmentParam
      >
    : SegmentOutletsBuilder<
        TRootCtx,
        TPath,
        TParams,
        TQuery,
        TCaps,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          undefined,
          TPublic,
          TComponent
        >,
        TAvailableCtx,
        TPublic,
        TSegmentParam
      >;

  page<
    TSchema extends LoaderSchema<unknown, unknown>,
    TComponent extends AnyRouteComponent = AnyRouteComponent,
  >(
    config: PageConfigInputWithLoader<
      TRootCtx,
      TParams,
      TQuery,
      TCaps,
      TApi,
      TSchema,
      TPublic,
      TComponent
    >,
  ): Kind extends 'leaf'
    ? LeafNode<
        TPath,
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TSegmentParam
      >
    : SegmentOutletsBuilder<
        TRootCtx,
        TPath,
        TParams,
        TQuery,
        TCaps,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TAvailableCtx,
        TPublic,
        TSegmentParam
      >;

  page<
    TSchema extends LoaderSchema<unknown, unknown> | undefined,
    TComponent extends AnyRouteComponent = AnyRouteComponent,
  >(
    config: PageConfigInput<
      TRootCtx,
      TParams,
      TQuery,
      TCaps,
      TApi,
      TPublic,
      TComponent
    >,
  ):
    | LeafNode<
        TPath,
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TSegmentParam
      >
    | SegmentOutletsBuilder<
        TRootCtx,
        TPath,
        TParams,
        TQuery,
        TCaps,
        PageConfig<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TApi,
          TStreams,
          TSchema,
          TPublic,
          TComponent
        >,
        TAvailableCtx,
        TPublic,
        TSegmentParam
      > {
    const fullConfig = {
      ...config,
      apiRoutes: this.apiRoutes,
      eventStreams: this.eventStreams,
    } as PageConfig<
      TRootCtx,
      TParams,
      TQuery,
      TCaps,
      TApi,
      TStreams,
      TSchema,
      TPublic,
      TComponent
    >;

    if (this.kind === 'leaf') {
      return {
        __kind: 'leaf',
        path: this.path,
        __ctx: {} as AccCtx<
          TRootCtx,
          TParams,
          TQuery,
          TCaps,
          TAvailableCtx,
          TPublic
        >,
        __page: fullConfig,
        __segment: this.segmentConfig,
        __public: this.isPublic || undefined,
      };
    }

    return new SegmentOutletsBuilderImpl<
      TRootCtx,
      TPath,
      TParams,
      TQuery,
      TCaps,
      PageConfig<
        TRootCtx,
        TParams,
        TQuery,
        TCaps,
        TApi,
        TStreams,
        TSchema,
        TPublic,
        TComponent
      >,
      TAvailableCtx,
      TPublic,
      TSegmentParam
    >(this.path, this.segmentConfig, fullConfig, this.isPublic);
  }
}

class SegmentOutletsBuilderImpl<
  TRootCtx extends ContextCodecMap,
  TPath extends string,
  TParams extends RouteParams,
  TQuery extends Record<string, Record<string, unknown>>,
  TCaps extends CapabilityDefinitionMap,
  TPage extends RoutePagePresentationBase,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
  TSegmentParam = string,
> implements SegmentOutletsBuilder<
  TRootCtx,
  TPath,
  TParams,
  TQuery,
  TCaps,
  TPage,
  TAvailableCtx,
  TPublic,
  TSegmentParam
> {
  constructor(
    private path: TPath,
    private readonly segmentConfig: SegmentParserConfig<TSegmentParam>,
    private pageConfig: TPage,
    private readonly isPublic = false,
  ) {}

  outlets<TOutlets extends OutletsMap>(
    build: (
      b: OutletContainerBuilder<
        AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>
      >,
    ) => TOutlets,
  ): SegmentNode<
    TPath,
    AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>,
    TOutlets,
    TPage,
    TSegmentParam
  > {
    const outletBuilder = new OutletContainerBuilderImpl<
      AccCtx<TRootCtx, TParams, TQuery, TCaps, TAvailableCtx, TPublic>
    >();
    const outlets = build(outletBuilder);
    return {
      __kind: 'segment',
      path: this.path,
      __ctx: {} as AccCtx<
        TRootCtx,
        TParams,
        TQuery,
        TCaps,
        TAvailableCtx,
        TPublic
      >,
      __page: this.pageConfig,
      __segment: this.segmentConfig,
      __outlets: outlets,
      __public: this.isPublic || undefined,
    };
  }
}

class OutletContainerBuilderImpl<
  TParentCtx extends AnyAccCtx,
> implements OutletContainerBuilder<TParentCtx> {
  outlet<
    TName extends string,
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config?: { providesCapabilities?: TCaps; querySchema?: TQuery },
  ): OutletContentBuilder<
    AccCtx<
      TParentCtx['rootCodecs'],
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      TParentCtx['availableCodecs'],
      TParentCtx['public']
    >,
    TCaps,
    TQuery
  > {
    return new OutletContentBuilderImpl(name, config);
  }

  deferred<
    TName extends string,
    TSelected extends readonly Extract<
      keyof TParentCtx['availableCodecs'],
      string
    >[],
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config: DeferredInputWithoutApi<
      TParentCtx['availableCodecs'],
      TSelected,
      TCaps,
      TQuery
    >,
  ): DeferredOutletContentBuilder<
    TParentCtx['availableCodecs'],
    AccCtx<
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      false
    >,
    TCaps,
    TQuery,
    TSelected,
    Record<string, never>
  >;

  deferred<
    TName extends string,
    TSelected extends readonly Extract<
      keyof TParentCtx['availableCodecs'],
      string
    >[],
    TResolverApi extends ApiRouteMap,
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config: DeferredInputWithApi<
      TParentCtx['availableCodecs'],
      TSelected,
      TResolverApi,
      TCaps,
      TQuery
    >,
  ): DeferredOutletContentBuilder<
    TParentCtx['availableCodecs'],
    AccCtx<
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      false
    >,
    TCaps,
    TQuery,
    TSelected,
    TResolverApi
  >;

  deferred<
    TName extends string,
    TSelected extends readonly Extract<
      keyof TParentCtx['availableCodecs'],
      string
    >[],
    TResolverApi extends ApiRouteMap = Record<string, never>,
    TCaps extends CapabilityDefinitionMap = Record<string, never>,
    TQuery extends QuerySchema = Record<never, never>,
  >(
    name: TName,
    config:
      | DeferredInputWithoutApi<
          TParentCtx['availableCodecs'],
          TSelected,
          TCaps,
          TQuery
        >
      | DeferredInputWithApi<
          TParentCtx['availableCodecs'],
          TSelected,
          TResolverApi,
          TCaps,
          TQuery
        >,
  ):
    | DeferredOutletContentBuilder<
        TParentCtx['availableCodecs'],
        AccCtx<
          SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
          TParentCtx['params'],
          TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
          MergeCaps<TParentCtx['capabilities'], TCaps>,
          SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
          false
        >,
        TCaps,
        TQuery,
        TSelected,
        TResolverApi
      >
    | DeferredOutletContentBuilder<
        TParentCtx['availableCodecs'],
        AccCtx<
          SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
          TParentCtx['params'],
          TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
          MergeCaps<TParentCtx['capabilities'], TCaps>,
          SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
          false
        >,
        TCaps,
        TQuery,
        TSelected,
        Record<string, never>
      > {
    type ChildCtx = AccCtx<
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      TParentCtx['params'],
      TParentCtx['query'] & { [K in TName]: TypeFromQuerySchema<TQuery> },
      MergeCaps<TParentCtx['capabilities'], TCaps>,
      SelectedContextCodecs<TParentCtx['availableCodecs'], TSelected>,
      false
    >;
    if (hasDeferredApi(config)) {
      const deferredConfig: DeferredConfig<
        TParentCtx['availableCodecs'],
        TSelected,
        TResolverApi
      > = {
        selectedKeys: config.context,
        resolve: config.resolve,
        apiRoutes: config.api,
        placeholder: config.placeholder,
      };
      return new DeferredOutletContentBuilderImpl<
        TParentCtx['availableCodecs'],
        ChildCtx,
        TCaps,
        TQuery,
        TSelected,
        TResolverApi
      >(name, {
        providesCapabilities: config.providesCapabilities,
        querySchema: config.querySchema,
        deferred: deferredConfig,
      });
    }
    const deferredConfig: DeferredConfig<
      TParentCtx['availableCodecs'],
      TSelected,
      Record<string, never>
    > = {
      selectedKeys: config.context,
      resolve: config.resolve,
      apiRoutes: {},
      placeholder: config.placeholder,
    };
    return new DeferredOutletContentBuilderImpl<
      TParentCtx['availableCodecs'],
      ChildCtx,
      TCaps,
      TQuery,
      TSelected,
      Record<string, never>
    >(name, {
      providesCapabilities: config.providesCapabilities,
      querySchema: config.querySchema,
      deferred: deferredConfig,
    });
  }

  replacement<TSegments extends SegmentsMap>(
    buildSegments: (
      b: SegmentDefinitionBuilder<TParentCtx>,
    ) => TSegments & EnforceKeyPathMatch<TSegments>,
  ): OutletNode<
    TParentCtx,
    Record<string, never>,
    Record<string, never>,
    TSegments
  > {
    const segmentBuilder = new SegmentDefinitionBuilderImpl<TParentCtx>();
    const segments = buildSegments(segmentBuilder);
    return {
      __kind: 'outlet',
      __childCtx: {} as TParentCtx,
      __config: {},
      __segments: segments,
    };
  }
}

class OutletContentBuilderImpl<
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
> implements OutletContentBuilder<TChildCtx, TCaps, TQuery> {
  constructor(
    _name: string,
    private config:
      { providesCapabilities?: TCaps; querySchema?: TQuery } | undefined,
  ) {}

  segments<TSegments extends SegmentsMap>(
    build: (
      b: SegmentDefinitionBuilder<TChildCtx>,
    ) => TSegments & EnforceKeyPathMatch<TSegments>,
  ): OutletNode<TChildCtx, TCaps, TQuery, TSegments> {
    const segmentBuilder = new SegmentDefinitionBuilderImpl<TChildCtx>();
    const segments = build(segmentBuilder);
    return {
      __kind: 'outlet',
      __childCtx: {} as TChildCtx,
      __config: this.config ?? {},
      __segments: segments,
    };
  }
}

class DeferredOutletContentBuilderImpl<
  TConfigCodecs extends ContextCodecMap,
  TChildCtx extends AnyAccCtx,
  TCaps extends CapabilityDefinitionMap,
  TQuery extends QuerySchema,
  TSelected extends readonly string[],
  TResolverApi extends ApiRouteMap = ApiRouteMap,
> implements DeferredOutletContentBuilder<
  TConfigCodecs,
  TChildCtx,
  TCaps,
  TQuery,
  TSelected,
  TResolverApi
> {
  constructor(
    _name: string,
    private config: {
      providesCapabilities?: TCaps;
      querySchema?: TQuery;
      deferred: DeferredConfig<TConfigCodecs, TSelected, TResolverApi>;
    },
  ) {}

  segments<TSegments extends SegmentsMap>(
    build: (
      b: SegmentDefinitionBuilder<TChildCtx>,
    ) => TSegments &
      EnforceKeyPathMatch<TSegments> &
      EnforceNoStaticBelowDeferred<TSegments>,
  ): DeferredOutletNode<
    TConfigCodecs,
    TChildCtx,
    TCaps,
    TQuery,
    TSegments,
    TSelected,
    TResolverApi
  > {
    const segmentBuilder = new SegmentDefinitionBuilderImpl<TChildCtx>();
    const segments = build(segmentBuilder);
    assertNoStaticBelowDeferred(segments);
    return {
      __kind: 'deferredOutlet',
      __childCtx: {} as TChildCtx,
      __config: {
        providesCapabilities: this.config.providesCapabilities,
        querySchema: this.config.querySchema,
        deferred: this.config.deferred,
      },
      __segments: segments,
    };
  }
}

class SegmentDefinitionBuilderImpl<
  TCtx extends AnyAccCtx,
> implements SegmentDefinitionBuilder<TCtx> {
  leaf<TPath extends string>(
    path: TPath,
  ): RouteConfigBuilder<
    'leaf',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params']>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public']
  >;

  leaf<TPath extends `:${string}`, TParam>(
    path: TPath,
    config: { readonly schema: PathParamsSchema<TParam> },
  ): RouteConfigBuilder<
    'leaf',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  >;

  leaf<TPath extends string, TParam = string>(
    path: TPath,
    config?: SegmentParserConfig<TParam>,
  ): RouteConfigBuilder<
    'leaf',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  > {
    return new RouteConfigBuilderImpl<
      'leaf',
      TCtx['rootCodecs'],
      TPath,
      AddParam<TPath, TCtx['params'], TParam>,
      TCtx['query'],
      TCtx['capabilities'],
      Record<string, never>,
      Record<string, never>,
      TCtx['availableCodecs'],
      TCtx['public'],
      TParam
    >('leaf', path, config ?? {}, {}, {});
  }

  segment<TPath extends string>(
    path: TPath,
  ): RouteConfigBuilder<
    'segment',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params']>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public']
  >;

  segment<TPath extends `:${string}`, TParam>(
    path: TPath,
    config: { readonly schema: PathParamsSchema<TParam> },
  ): RouteConfigBuilder<
    'segment',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  >;

  segment<TPath extends string, TParam = string>(
    path: TPath,
    config?: SegmentParserConfig<TParam>,
  ): RouteConfigBuilder<
    'segment',
    TCtx['rootCodecs'],
    TPath,
    AddParam<TPath, TCtx['params'], TParam>,
    TCtx['query'],
    TCtx['capabilities'],
    Record<string, never>,
    Record<string, never>,
    TCtx['availableCodecs'],
    TCtx['public'],
    TParam
  > {
    return new RouteConfigBuilderImpl<
      'segment',
      TCtx['rootCodecs'],
      TPath,
      AddParam<TPath, TCtx['params'], TParam>,
      TCtx['query'],
      TCtx['capabilities'],
      Record<string, never>,
      Record<string, never>,
      TCtx['availableCodecs'],
      TCtx['public'],
      TParam
    >('segment', path, config ?? {}, {}, {});
  }
}

// ---------------------------------------------------------------------------
// Root Builder
// ---------------------------------------------------------------------------

/**
 * Auto-registers the first-party page-presentation codec onto every tree at
 * runtime. Apps never declare it. Router's codec supersedes any stale
 * app-supplied `'page-presentation'` entry (spread last).
 *
 * The codec is response-scoped, so the tree's ctx generic
 * (`ContextCodecMapNonResponseDataTypes<TCodecMap>`) is unchanged. The tree's
 * declared type intentionally understates the runtime map by this one
 * framework key; the render result exposes it via
 * `FinalCodecContext['response']`, which always carries the presentation slot
 * because router guarantees the codec on every tree.
 */
export function createAppRouteTree<TCodecMap extends ContextCodecMap>(
  contextCodecs: TCodecMap,
) {
  const merged = {
    ...contextCodecs,
    [PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]: pagePresentationCodec,
  } as TCodecMap;
  // contextCodecs is required so TRootCtx is explicit and enforced.
  return new AppRouteBuilderImpl<
    NonResponseContextCodecs<TCodecMap>,
    TCodecMap
  >(merged);
}

class AppRouteBuilderImpl<
  TRootCtx extends ContextCodecMap,
  TContextCodecs extends ContextCodecMap,
  TApi extends ApiRouteMap = Record<string, never>,
  TStreams extends EventStreamMap = Record<string, never>,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
> {
  constructor(
    private readonly _contextCodecs: TContextCodecs,
    private readonly _apiRoutes: TApi = {} as TApi,
    private readonly _eventStreams: TStreams = {} as TStreams,
    private readonly _public = false,
  ) {}

  public(): AppRouteBuilderImpl<
    EmptyContextCodecs,
    TContextCodecs,
    TApi,
    TStreams,
    TAvailableCtx,
    true
  > {
    return new AppRouteBuilderImpl<
      EmptyContextCodecs,
      TContextCodecs,
      TApi,
      TStreams,
      TAvailableCtx,
      true
    >(this._contextCodecs, this._apiRoutes, this._eventStreams, true);
  }

  api<TMixed extends MixedRouteMap>(
    routes: RouteContextFromCodecs<TAvailableCtx> extends ApiContextFromMap<
      ExtractApiFromMixed<TMixed>
    >
      ? TMixed
      : never,
  ): AppRouteBuilderImpl<
    TRootCtx,
    TContextCodecs,
    ExtractApiFromMixed<TMixed>,
    ExtractStreamsFromMixed<TMixed>,
    TAvailableCtx,
    TPublic
  > {
    const { api, streams } = partitionMixedRoutes<TMixed>(routes);
    return new AppRouteBuilderImpl<
      TRootCtx,
      TContextCodecs,
      ExtractApiFromMixed<TMixed>,
      ExtractStreamsFromMixed<TMixed>,
      TAvailableCtx,
      TPublic
    >(this._contextCodecs, api, streams, this._public);
  }
  page<TComponent extends AnyRouteComponent = AnyRouteComponent>(
    config: PageWithoutLoader<TComponent>,
  ): AppRouteOutletsBuilderImpl<
    TRootCtx,
    PageConfig<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TStreams,
      undefined,
      TPublic,
      TComponent
    >,
    TContextCodecs,
    TAvailableCtx,
    TPublic
  >;

  page<
    TSchema extends LoaderSchema<unknown, unknown>,
    TComponent extends AnyRouteComponent = AnyRouteComponent,
  >(
    config: PageConfigInputWithLoader<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TSchema,
      TPublic,
      TComponent
    >,
  ): AppRouteOutletsBuilderImpl<
    TRootCtx,
    PageConfig<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TStreams,
      TSchema,
      TPublic,
      TComponent
    >,
    TContextCodecs,
    TAvailableCtx,
    TPublic
  >;

  page<
    TSchema extends LoaderSchema<unknown, unknown> | undefined,
    TComponent extends AnyRouteComponent = AnyRouteComponent,
  >(
    config: PageConfigInput<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TPublic,
      TComponent
    >,
  ): AppRouteOutletsBuilderImpl<
    TRootCtx,
    PageConfig<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TStreams,
      TSchema,
      TPublic,
      TComponent
    >,
    TContextCodecs,
    TAvailableCtx,
    TPublic
  > {
    const fullConfig = {
      ...config,
      apiRoutes: this._apiRoutes,
      eventStreams: this._eventStreams,
    } as PageConfig<
      TRootCtx,
      Record<string, never>,
      Record<string, never>,
      Record<string, never>,
      TApi,
      TStreams,
      TSchema,
      TPublic,
      TComponent
    >;
    return new AppRouteOutletsBuilderImpl<
      TRootCtx,
      PageConfig<
        TRootCtx,
        Record<string, never>,
        Record<string, never>,
        Record<string, never>,
        TApi,
        TStreams,
        TSchema,
        TPublic,
        TComponent
      >,
      TContextCodecs,
      TAvailableCtx,
      TPublic
    >(fullConfig, this._contextCodecs, this._public);
  }
}

class AppRouteOutletsBuilderImpl<
  TRootCtx extends ContextCodecMap,
  TPage extends RoutePagePresentationBase,
  TContextCodecs extends ContextCodecMap,
  TAvailableCtx extends ContextCodecMap = TRootCtx,
  TPublic extends boolean = false,
> {
  constructor(
    private pageConfig: TPage,
    private _contextCodecs: TContextCodecs,
    private readonly _public = false,
  ) {}

  outlets<TOutlets extends OutletsMap>(
    build: (
      b: OutletContainerBuilder<
        AccCtx<
          TRootCtx,
          {},
          Record<never, never>,
          Record<string, never>,
          TAvailableCtx,
          TPublic
        >
      >,
    ) => TOutlets,
  ): AppRouteNode<
    TRootCtx,
    TOutlets,
    TPage,
    TContextCodecs,
    TAvailableCtx,
    TPublic
  > {
    const outletBuilder = new OutletContainerBuilderImpl<
      AccCtx<
        TRootCtx,
        {},
        Record<never, never>,
        Record<string, never>,
        TAvailableCtx,
        TPublic
      >
    >();
    const outlets = build(outletBuilder);
    const builtPaths = buildPathsAccessor(outlets);
    const $paths = builtPaths as PathsFromOutlets<TOutlets>;
    const $pages = buildPagesAccessor(outlets, builtPaths) as PagesFromOutlets<
      TOutlets,
      PathsFromOutlets<TOutlets>
    >;
    return {
      __kind: 'appRoute',
      __ctx: {} as EmptyCtx<TRootCtx, TAvailableCtx, TPublic>,
      __page: this.pageConfig,
      __outlets: outlets,
      $paths,
      $pages,
      __contextCodecs: this._contextCodecs,
      __contextCodecNames: Object.keys(this._contextCodecs) as Array<
        keyof TContextCodecs & string
      >,
      __public: this._public || undefined,
    };
  }
}

// ---------------------------------------------------------------------------
// $pages helper types - preserves outlet structure for component typing
// ---------------------------------------------------------------------------

/**
 * PageRef - carries full context and page config for RoutePageProps extraction
 */
type PageRef<
  TCtx extends AnyAccCtx,
  TPage extends RoutePagePresentationBase,
  TRootPaths = Record<string, never>,
> = {
  readonly __kind: 'pageRef';
  readonly __nodeCtx: TCtx;
  readonly __page: TPage;
  readonly __rootPaths: TRootPaths;
};

/**
 * Pages from outlets - preserves the outlet hierarchy
 * Each named outlet becomes a key, [PARENT] segments are merged at same level
 */
type PagesFromOutlets<
  T extends OutletsMap,
  TRootPaths = Record<string, never>,
> = {
  [K in keyof T as K extends string ? K : never]: T[K] extends OutletNode<
    any,
    any,
    any,
    any
  >
    ? PagesFromSegments<T[K]['__segments'], TRootPaths>
    : T[K] extends DeferredOutletNode<any, any, any, any, any, any, any>
      ? PagesFromSegments<T[K]['__segments'], TRootPaths>
      : never;
} & (T[typeof PARENT] extends OutletNode<any, any, any, any>
  ? PagesFromSegments<T[typeof PARENT]['__segments'], TRootPaths>
  : {});

/**
 * Pages from segments - each segment key maps to PageRef
 * Segments with child outlets include both page ref and child pages
 */
type PagesFromSegments<
  T extends SegmentsMap,
  TRootPaths = Record<string, never>,
> = {
  [K in keyof T]: T[K] extends LeafNode<any, any, any, any>
    ? PageRef<T[K]['__ctx'], T[K]['__page'], TRootPaths>
    : T[K] extends SegmentNode<any, any, any, any, any>
      ? PageRef<T[K]['__ctx'], T[K]['__page'], TRootPaths> &
          PagesFromOutlets<T[K]['__outlets'], TRootPaths>
      : never;
};

// ---------------------------------------------------------------------------
// $paths helper types
// ---------------------------------------------------------------------------

type PathsFromOutlets<T extends OutletsMap> = UnionToIntersection<
  | {
      [K in keyof T]: T[K] extends OutletNode<any, any, any, infer Segs>
        ? PathsFromSegments<Segs>
        : T[K] extends DeferredOutletNode<any, any, any, any, infer Segs, any>
          ? PathsFromSegments<Segs>
          : never;
    }[keyof T]
  | (T[PARENT] extends OutletNode<any, any, any, infer Segs>
      ? PathsFromSegments<Segs>
      : never)
>;

type PathsFromSegments<T extends SegmentsMap> = {
  [K in keyof T]: T[K] extends LeafNode<infer _P, infer Ctx, infer Page>
    ? PathLeaf<Ctx, Page>
    : T[K] extends SegmentNode<infer _P, infer Ctx, infer Outlets, infer Page>
      ? PathSegment<Ctx, Outlets, Page>
      : never;
};

type PathLeaf<TCtx extends AnyAccCtx, TPage> = {
  readonly __nodeCtx: TCtx;
  readonly pattern: string;
  getPath(
    params: TCtx['params'],
    query?: Partial<TCtx['query']> & Record<string, Record<string, unknown>>,
  ): RouterHref;
  makeLink(
    params: TCtx['params'],
    query?: Partial<TCtx['query']> & Record<string, Record<string, unknown>>,
  ): RouterHref;
  __page: TPage;
};

type PathSegment<TCtx extends AnyAccCtx, TOutlets extends OutletsMap, TPage> = {
  readonly __nodeCtx: TCtx;
  readonly pattern: string;
  getPath(
    params: TCtx['params'],
    query?: Partial<TCtx['query']> & Record<string, Record<string, unknown>>,
  ): RouterHref;
  makeLink(
    params: TCtx['params'],
    query?: Partial<TCtx['query']> & Record<string, Record<string, unknown>>,
  ): RouterHref;
  __page: TPage;
} & PathsFromOutlets<TOutlets>;

type OutletNames<T extends OutletsMap> = {
  [K in keyof T]: T[K] extends
    | OutletNode<any, any, any, any>
    | DeferredOutletNode<any, any, any, any, any, any, any>
    ? K
    : never;
}[keyof T] &
  string;

// ---------------------------------------------------------------------------
// RoutePageProps helper
// ---------------------------------------------------------------------------

/**
 * Extract API routes from a page config or path node
 */
type ExtractApiRoutes<T> = T extends { __page: infer Page }
  ? Page extends { apiRoutes: infer Api extends ApiRouteMap }
    ? Api
    : Record<string, AnyApiRoute>
  : T extends { apiRoutes: infer Api extends ApiRouteMap }
    ? Api
    : Record<string, AnyApiRoute>;

/**
 * Handler-shaped map keyed by the page's declared API route names. Types
 * ctx[QUERY_RUNTIME] so useQuery/useMutation enforce at compile time that a
 * query's routes are a subset of the page's .api() bindings — matching the
 * page-filtered implementations map the runtime receives at render time.
 */
type PageApiImplementationsShape<TApi extends ApiRouteMap> = {
  [K in keyof TApi]: ApplicationApiRouteHandler<TApi[K]>;
};

/**
 * RoutePageProps - derives component props from route definition.
 *
 * Accepts:
 * - AppRouteNode from createAppRouteTree (for root layouts)
 * - PageRef from $pages (recommended - preserves full type info)
 * - PathLeaf from $paths (fallback - may lose loader type info)
 * - PathSegment from $paths (fallback - may lose loader type info)
 */
export type RoutePageProps<T, TConfig = unknown> =
  T extends AppRouteNode<
    // AppRouteNode from createAppRouteTree - for root layouts
    infer TRootCtx,
    infer Outlets,
    infer Page,
    any,
    infer TAvailableCtx,
    infer TPublic
  >
    ? RoutePagePropsBase<
        RootCtxWithOutletCapabilities<
          TRootCtx,
          Outlets,
          TAvailableCtx,
          TPublic
        >,
        Page,
        Outlets,
        TConfig,
        PathsFromOutlets<Outlets>
      >
    : // PageRef from $pages - preferred, full type info
      T extends PageRef<infer Ctx, infer Page, infer RootPaths>
      ? RoutePagePropsBase<
          Ctx,
          Page,
          ExtractOutletsFromPage<T>,
          TConfig,
          RootPaths
        >
      : // PathLeaf from $paths - fallback
        T extends PathLeaf<infer Ctx, infer Page>
        ? RoutePagePropsBase<
            Ctx,
            Page,
            Record<string, never>,
            TConfig,
            Record<string, never>
          >
        : // PathSegment from $paths - fallback
          T extends PathSegment<infer Ctx, infer Outlets, infer Page>
          ? RoutePagePropsBase<
              Ctx,
              Page,
              Outlets,
              TConfig,
              Record<string, never>
            >
          : never;

// Helper to extract outlets from a PageRef that might have child pages
type ExtractOutletsFromPage<T> = T extends PageRef<any, any, any> &
  infer Children
  ? Children extends { [K: string]: unknown }
    ? OutletsMapFromChildren<Children>
    : Record<string, never>
  : Record<string, never>;

// Convert $pages children to outlet names
type OutletsMapFromChildren<T> = {
  [
    K in keyof T as K extends '__kind' | '__nodeCtx' | '__page' | '__rootPaths'
      ? never
      : K
  ]: OutletNode<any, any, any, any>;
};

// Shared props structure
type RoutePagePropsBase<
  Ctx extends AnyAccCtx,
  Page,
  Outlets,
  TConfig,
  TRootPaths,
> = {
  /** Path parameters */
  params: Ctx['params'];
  /** Query parameters */
  query: Ctx['query'];
  /** Capabilities provided by parent outlets */
  capabilities: ExtractCapabilityArgs<Ctx['capabilities']>;
  /** Validated app configuration passed through createApp/start/hydrate */
  appConfig: TConfig;
  /** Root route tree path accessors. Paths are relative to the app mount. */
  appPaths: TRootPaths;
  /** Data from loader (wrapped in SerializableResult) */
  loaderData: LoaderResultFromPage<Page>;
  /** Get an outlet component by name */
  getOutlet: Outlets extends OutletsMap
    ? OutletNames<Outlets> extends never
      ? (name: string) => React.FC<{ capabilities?: unknown }>
      : <K extends OutletNames<Outlets>>(
          name: K,
        ) => React.FC<{ capabilities?: unknown }>
    : (name: string) => React.FC<{ capabilities?: unknown }>;
  /** Root context (session, etc.) with query runtime attached via symbol */
  ctx: WithQueryRuntime<
    Ctx['rootCtx'],
    PageApiImplementationsShape<ExtractApiRoutes<Page>>
  >;
  /** Root context results (decode/enforcement outcomes) */
  ctxResult: Ctx['rootCtxResult'];
  /** API route definitions */
  apiRoutes: ExtractApiRoutes<Page>;
  /** API route implementations (handlers) */
  apiImplementations: ApiRouteImplementations<ExtractApiRoutes<Page>>;
  /** EventStream implementations available to this page */
  eventStreams: EventStreamImplementations<ExtractEventStreams<Page>>;
  /** Navigation function */
  navigate: NavigateFn;
  /** Outlet names that have no matched content for current URL */
  emptyOutlets: string[];
  /**
   * Run a query - type-safe, only allows queries using available routes.
   *
   * **Must be called at component render time (top-level, not in callbacks).**
   * Uses `useSyncExternalStore` internally for live optimistic updates.
   */
  runQuery: RunQueryFn<Ctx['rootCtx'], ExtractApiRoutes<Page>>;
  /**
   * Bind a mutation - type-safe, only allows mutations using available routes
   */
  mutation: MutationFn<Ctx['rootCtx'], ExtractApiRoutes<Page>>;
};

type ExtractCapabilityArgs<T extends CapabilityDefinitionMap> =
  CapabilitySlotMap<T>;

// Loader result type - wraps data in SerializableResult
type LoaderResultFromPage<TPage> = TPage extends {
  readonly loader: {
    readonly schema: infer TSchema extends LoaderSchema<unknown, unknown>;
  };
}
  ? LoaderResultFromSchema<TSchema> | undefined
  : undefined;

// ---------------------------------------------------------------------------
// Runtime $paths builder
// ---------------------------------------------------------------------------

function buildPathsAccessor(
  outlets: OutletsMap,
  basePath = '',
): Record<string, unknown> {
  const paths: Record<string, unknown> = {};

  // Process regular and deferred outlets
  for (const outletNode of Object.values(outlets)) {
    if (
      outletNode.__kind !== 'outlet' &&
      outletNode.__kind !== 'deferredOutlet'
    ) {
      continue;
    }
    Object.assign(paths, buildSegmentPaths(outletNode.__segments, basePath));
  }

  // Process [PARENT] outlet replacement segments
  if (outlets[PARENT] && outlets[PARENT].__kind === 'outlet') {
    Object.assign(
      paths,
      buildSegmentPaths(outlets[PARENT].__segments, basePath),
    );
  }

  return paths;
}

function buildSegmentPaths(
  segments: SegmentsMap,
  basePath: string,
): Record<string, unknown> {
  const paths: Record<string, unknown> = {};

  for (const [key, node] of Object.entries(segments)) {
    const segmentPath = `${basePath}/${node.path}`;

    const accessor = {
      pattern: segmentPath,
      getPath: (
        params: RouteParams,
        query?: Record<string, Record<string, unknown>>,
      ) => {
        let path = segmentPath;
        for (const [paramName, value] of Object.entries(params)) {
          path = path.replace(`:${paramName}`, String(value));
        }
        if (query && Object.keys(query).length > 0) {
          const searchParams = new URLSearchParams();
          for (const [namespace, values] of Object.entries(query)) {
            for (const [qKey, value] of Object.entries(values)) {
              searchParams.set(`${namespace}.${qKey}`, JSON.stringify(value));
            }
          }
          path += `?${searchParams.toString()}`;
        }
        return brandRouterHref(path);
      },
      makeLink: (
        params: RouteParams,
        query?: Record<string, Record<string, unknown>>,
      ) => {
        let path = segmentPath;
        for (const [paramName, value] of Object.entries(params)) {
          path = path.replace(`:${paramName}`, String(value));
        }
        if (query && Object.keys(query).length > 0) {
          const searchParams = new URLSearchParams();
          for (const [namespace, values] of Object.entries(query)) {
            for (const [qKey, value] of Object.entries(values)) {
              searchParams.set(`${namespace}.${qKey}`, JSON.stringify(value));
            }
          }
          path += `?${searchParams.toString()}`;
        }
        return brandRouterHref(path);
      },
    };

    if (node.__kind === 'segment') {
      paths[key] = {
        ...accessor,
        ...buildPathsAccessor(node.__outlets, segmentPath),
      };
    } else {
      paths[key] = accessor;
    }
  }

  return paths;
}

// ---------------------------------------------------------------------------
// Runtime $pages builder - preserves outlet structure
// ---------------------------------------------------------------------------

function buildPagesAccessor(
  outlets: OutletsMap,
  rootPaths: Record<string, unknown>,
): Record<string, unknown> {
  const pages: Record<string, unknown> = {};

  // Process named outlets (string keys)
  for (const [outletName, outletNode] of Object.entries(outlets)) {
    if (
      outletNode.__kind !== 'outlet' &&
      outletNode.__kind !== 'deferredOutlet'
    ) {
      continue;
    }
    pages[outletName] = buildSegmentPages(outletNode.__segments, rootPaths);
  }

  // Process [PARENT] outlet - merge segments at same level
  if (outlets[PARENT] && outlets[PARENT].__kind === 'outlet') {
    Object.assign(
      pages,
      buildSegmentPages(outlets[PARENT].__segments, rootPaths),
    );
  }

  return pages;
}

function buildSegmentPages(
  segments: SegmentsMap,
  rootPaths: Record<string, unknown>,
): Record<string, unknown> {
  const pages: Record<string, unknown> = {};

  for (const [key, node] of Object.entries(segments)) {
    // Create PageRef with context, page config, and its owning root paths.
    const pageRef = {
      __kind: 'pageRef' as const,
      __nodeCtx: node.__ctx,
      __page: node.__page,
      __rootPaths: rootPaths,
    };

    if (node.__kind === 'segment') {
      // Segment: merge PageRef with child outlet pages
      pages[key] = {
        ...pageRef,
        ...buildPagesAccessor(node.__outlets, rootPaths),
      };
    } else {
      // Leaf: just the PageRef
      pages[key] = pageRef;
    }
  }

  return pages;
}

// ---------------------------------------------------------------------------
// Query param helpers
// ---------------------------------------------------------------------------

export function parseNamespacedQuery(
  searchParams: URLSearchParams,
): Record<string, Record<string, unknown>> {
  const result: Record<string, Record<string, unknown>> = {};

  for (const [key, value] of searchParams.entries()) {
    const dotIndex = key.indexOf('.');
    if (dotIndex === -1) continue;

    const namespace = key.slice(0, dotIndex);
    const paramName = key.slice(dotIndex + 1);

    if (!result[namespace]) {
      result[namespace] = {};
    }

    try {
      result[namespace][paramName] = JSON.parse(value);
    } catch {
      result[namespace][paramName] = value;
    }
  }

  return result;
}

export function serializeNamespacedQuery(
  query: Record<string, Record<string, unknown>>,
): URLSearchParams {
  const params = new URLSearchParams();

  for (const [namespace, values] of Object.entries(query)) {
    for (const [key, value] of Object.entries(values)) {
      params.set(`${namespace}.${key}`, JSON.stringify(value));
    }
  }

  return params;
}

// ---------------------------------------------------------------------------
// Re-exports
// ---------------------------------------------------------------------------

export { createCapabilityDefinition } from './capability';
export { getImportPath, strategy } from './strategy';

/**
 * Navigate function type for V2 router.
 *
 * Options:
 * - `replace`: Use replaceState instead of pushState
 * - `params`: Explicit param overrides (set value) or clears (null)
 * - `clearParams`: Drop all params (don't persist any)
 */
export type NavigateFn = (
  to: string,
  options?: {
    replace?: boolean;
    params?: Record<string, string | null>;
    clearParams?: boolean;
  },
) => void;

export type {
  AccCtx,
  AnyAccCtx,
  EmptyCtx,
  LeafNode,
  SegmentNode,
  OutletNode,
  AppRouteNode,
  PathLeaf,
  PathSegment,
  PageRef,
  PagesFromOutlets,
  PagesFromSegments,
  EventStreamImplementations,
  QuerySchema,
  CapabilityDefinition,
  CapabilityDefinitionMap,
  ApiRouteMap,
  ApiRouteImplementations,
};
