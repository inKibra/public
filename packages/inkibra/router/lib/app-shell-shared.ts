import type {
  PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  PagePresentationSnapshot,
} from '@inkibra/site-driver-core';
import type {
  ClientApiRouteImplementations,
  ServerApiRouteImplementations,
} from './app-route';
import type {
  ApiRoutesFromMatchableTree,
  EventStreamImplementations,
  EventStreamsFromMatchableTree,
} from './app-routes';
import type {
  CapabilityDefinition,
  CapabilityImplementation,
} from './capability';
import type {
  ContextCodecMap,
  ContextCodecMapDataTypes,
} from './context-codec';
import type { SerializableResult } from './result';
import type { MatchableAppRouteNode } from './route-matcher';

/** Loader data stored by key (pattern::outletPath) - directly stores SerializableResult. */
export type InitialLoaderData = Record<
  string,
  SerializableResult<unknown, unknown>
>;

/** Runtime-neutral constraint for a matchable application route tree. */
export type AnyAppRouteNode = MatchableAppRouteNode;

export type RequiredClientApi<TTree extends AnyAppRouteNode> =
  ClientApiRouteImplementations<ApiRoutesFromMatchableTree<TTree>>;

export type RequiredServerApi<
  TTree extends AnyAppRouteNode,
  TRun,
> = ServerApiRouteImplementations<ApiRoutesFromMatchableTree<TTree>, TRun>;

export type RequiredEventStreams<TTree extends AnyAppRouteNode> =
  EventStreamImplementations<EventStreamsFromMatchableTree<TTree>>;

type UnionToIntersection<U> = (
  U extends unknown ? (value: U) => void : never
) extends (value: infer I) => void
  ? I
  : never;

type NonEmptyCapabilityDefinitions<T> = T extends undefined
  ? never
  : T extends Record<string, never>
    ? never
    : T;

type CapabilityDefinitionsFromOutlet<T> = T extends {
  readonly __config: { readonly providesCapabilities?: infer C };
  readonly __segments: infer S;
}
  ? NonEmptyCapabilityDefinitions<C> | CapabilityDefinitionsFromSegments<S>
  : never;

type CapabilityDefinitionsFromOutlets<T> =
  T extends Record<string | symbol, infer Outlet>
    ? CapabilityDefinitionsFromOutlet<Outlet>
    : never;

type CapabilityDefinitionsFromSegments<T> =
  T extends Record<string | symbol, infer Segment>
    ? Segment extends { readonly __outlets: infer Outlets }
      ? CapabilityDefinitionsFromOutlets<Outlets>
      : never
    : never;

type MergedCapabilityDefinitions<TTree extends AnyAppRouteNode> =
  UnionToIntersection<
    CapabilityDefinitionsFromOutlets<TTree['__outlets']>
  > extends infer Definitions
    ? Definitions extends Record<string, CapabilityDefinition<unknown, unknown>>
      ? Definitions
      : Record<string, never>
    : Record<string, never>;

export type StartupCapabilities<TTree extends AnyAppRouteNode> = {
  readonly [
    K in keyof MergedCapabilityDefinitions<TTree>
  ]?: MergedCapabilityDefinitions<TTree>[K] extends CapabilityDefinition<
    infer Params,
    infer Result
  >
    ? CapabilityImplementation<Params, Result>
    : never;
};

export type RuntimeStartupCapabilities<TTree extends AnyAppRouteNode> =
  StartupCapabilities<TTree>;

type FilterKeysByScope<
  TCodecs extends ContextCodecMap,
  TScope extends string,
> = {
  [K in keyof TCodecs]: TCodecs[K]['scope'] extends TScope ? K : never;
}[keyof TCodecs];

type ContextCodecValuesByScope<
  TCodecs extends ContextCodecMap,
  TScope extends string,
> = Partial<
  Pick<ContextCodecMapDataTypes<TCodecs>, FilterKeysByScope<TCodecs, TScope>>
>;

type CodecMapFromTree<TTree extends AnyAppRouteNode> = TTree['__contextCodecs'];

export type FinalCodecContext<TTree extends AnyAppRouteNode> = {
  session: ContextCodecValuesByScope<CodecMapFromTree<TTree>, 'session'>;
  device: ContextCodecValuesByScope<CodecMapFromTree<TTree>, 'device'>;
  /**
   * Response-scoped codec values. The first-party page-presentation slot is
   * always present (optional) because router auto-registers its response-scoped
   * codec on every tree, independent of whatever the app declared.
   */
  response: ContextCodecValuesByScope<CodecMapFromTree<TTree>, 'response'> & {
    [PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]?: PagePresentationSnapshot;
  };
};
