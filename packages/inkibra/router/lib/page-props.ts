/**
 * What a matched page receives, independent of any presentation: its
 * capability slots, its loader data's key, which declared outlets matched
 * nothing, the API implementations and event streams it declared, its query
 * runtime scope and the context that carries it (`ctx[QUERY_RUNTIME]`), and
 * which presentation shows (the page, its skeleton while pending, or
 * nothing). The React renderer (`render.tsx`) and the NSH binding build
 * page props from these, so a page reads the same props on either host.
 */
import {
  type ApiRouteMap,
  type ApplicationApiRouteImplementations,
  type EventStreamRouteMap,
  selectAvailableApiRouteImplementations,
} from './app-route';
import {
  type OutletsMap,
  pageHasPlaceholder,
  getPageApiRoutes,
  getPageEventStreams,
  PARENT,
} from './app-routes';
import {
  type CapabilityDefinition,
  type CapabilityDefinitionMap,
  type CapabilityImplementation,
  type CapabilityParams,
  type CapabilityReturn,
  type CapabilitySlotMap,
  createRuntimeCapabilitySlot,
} from './capability';
import {
  createGuardedPublicSsrImplementations,
  EMPTY_PUBLIC_CTX,
  EMPTY_PUBLIC_CTX_RESULT,
} from './public-route-runtime';
import type { QueryClient } from './query-client';
import { QUERY_RUNTIME } from './query-runtime';
import {
  findBranch,
  type PlaceholderResolver,
  type RenderPhase,
  type RenderTree,
} from './render-phase';
import {
  isPageBranch,
  isSamePage,
  type MatchedBranch,
  type MatchedRoot,
} from './route-matcher';

export type RegisteredCapabilities<T extends CapabilityDefinitionMap> = {
  readonly [K in keyof T]?: CapabilityImplementation<
    CapabilityParams<T[K]>,
    CapabilityReturn<T[K]>
  >;
};

export type RuntimeCapabilityDefinitions = CapabilityDefinitionMap;
export type RuntimeRegisteredCapabilities =
  RegisteredCapabilities<RuntimeCapabilityDefinitions>;
export type CapabilitySlots<T extends CapabilityDefinitionMap> = Partial<
  CapabilitySlotMap<T>
>;

export type RuntimeCapabilityDefinitionOwners<
  T extends CapabilityDefinitionMap,
> = {
  readonly [K in keyof T]: CapabilityDefinition<
    CapabilityParams<T[K]>,
    CapabilityReturn<T[K]>
  >;
};

export function createCapabilitySlotForDefinition<
  TDefinitions extends CapabilityDefinitionMap,
  TKey extends keyof TDefinitions,
>(
  definitions: RuntimeCapabilityDefinitionOwners<TDefinitions>,
  implementations: RegisteredCapabilities<TDefinitions>,
  name: TKey,
): CapabilitySlotMap<TDefinitions>[TKey] {
  const definition = definitions[name];
  if (!definition) {
    throw new Error(`Missing capability definition for "${String(name)}"`);
  }
  return createRuntimeCapabilitySlot(definition, implementations[name]);
}

export function createCapabilitySlots<
  TDefinitions extends CapabilityDefinitionMap,
>(
  definitions: RuntimeCapabilityDefinitionOwners<TDefinitions>,
  implementations: RegisteredCapabilities<TDefinitions>,
): CapabilitySlots<TDefinitions> {
  const slots: Partial<CapabilitySlotMap<TDefinitions>> = {};
  for (const name in definitions) {
    slots[name] = createCapabilitySlotForDefinition(
      definitions,
      implementations,
      name,
    );
  }
  return slots;
}

export type OutletCapabilitySource = OutletsMap[string] & {
  readonly __config: {
    readonly providesCapabilities?: CapabilityDefinitionMap;
  };
};

export function isOutletCapabilitySource(
  outlet: unknown,
): outlet is OutletCapabilitySource {
  if (typeof outlet !== 'object' || outlet === null) return false;
  if (!('__kind' in outlet)) return false;
  return outlet.__kind === 'outlet' || outlet.__kind === 'deferredOutlet';
}

export function collectDeclaredOutletCapabilityDefinitions(
  routeNode: MatchedRoot['node'],
): CapabilityDefinitionMap {
  const definitions: CapabilityDefinitionMap = {};
  const outlets = routeNode.__outlets;
  if (!outlets) return definitions;
  for (const outlet of Object.values(outlets)) {
    if (isOutletCapabilitySource(outlet)) {
      Object.assign(definitions, outlet.__config.providesCapabilities ?? {});
    }
  }
  return definitions;
}

export function buildLoaderKey(pattern: string, outletPath: string[]): string {
  const outletPart = outletPath.length ? `::${outletPath.join('.')}` : '';
  return `${pattern}${outletPart}`;
}

/** Outlets the node declares that matched nothing (`[PARENT]` aside). */
export function emptyOutletsOf(
  node: { readonly __outlets?: OutletsMap },
  outlets: Readonly<Record<string | symbol, MatchedBranch | null>>,
): string[] {
  return Object.keys(node.__outlets ?? {})
    .filter((name) => name !== String(PARENT) && name !== '[PARENT]')
    .filter((name) => !outlets[name]);
}

/** The event streams a page declared, from the app's implementations. */
export function pageEventStreamsOf(
  page: Parameters<typeof getPageEventStreams>[0],
  implementations: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const declared: EventStreamRouteMap = getPageEventStreams(page);
  const streams: Record<string, unknown> = {};
  for (const name of Object.keys(declared)) {
    if (implementations[name]) streams[name] = implementations[name];
    else if (
      typeof window !== 'undefined' &&
      process.env.NODE_ENV !== 'production'
    )
      console.warn(
        `[render] Missing event stream implementation for "${name}"`,
      );
  }
  return streams;
}

/**
 * The API implementations a page reaches: only the routes it declared with
 * `.api()`, as its types say. A public page rendered on the server reaches
 * them through the public guard.
 */
export function pageApiImplementationsOf<TAllApi extends ApiRouteMap>(
  page: Parameters<typeof getPageApiRoutes>[0],
  implementations: ApplicationApiRouteImplementations<TAllApi>,
  options: { readonly isPublic: boolean; readonly ssr: boolean },
) {
  const routes = getPageApiRoutes(page);
  const selected = selectAvailableApiRouteImplementations(
    routes,
    implementations,
  );
  return {
    routes,
    implementations:
      options.isPublic && options.ssr
        ? createGuardedPublicSsrImplementations(routes, selected)
        : selected,
  };
}

/** A page's context: none on a public page (its reads carry no session). */
export function pageContextOf<TCtx, TCtxResult>(
  isPublic: boolean,
  ctx: TCtx,
  ctxResult: TCtxResult,
) {
  return isPublic
    ? { ctx: EMPTY_PUBLIC_CTX, ctxResult: EMPTY_PUBLIC_CTX_RESULT }
    : { ctx, ctxResult };
}

/**
 * The page's `ctx` prop: its context with the page-scoped query runtime
 * (`useQuery(ctx, …)` on the web, `query(ctx, …)` on NSH).
 */
export function pageContextWithRuntime<TCtx extends object>(input: {
  readonly ctx: TCtx;
  readonly client: QueryClient;
  readonly apiImplementations: unknown;
  readonly pageScope: string;
  readonly ssr: boolean;
}) {
  return {
    ...input.ctx,
    [QUERY_RUNTIME]: {
      client: input.client,
      apiImplementations: input.apiImplementations,
      pageScope: input.pageScope,
      ctx: input.ctx,
      ssr: input.ssr,
    },
  };
}

/**
 * Whether a branch shows its page (committed, or pending while the same page
 * stays) and which presentation: the page's component, its skeleton while
 * another page is coming, or nothing.
 */
export function branchPresentation<TTree extends RenderTree>(
  phase: RenderPhase<TTree>,
  branch: Exclude<MatchedBranch, { kind: 'deferred' }>,
  committedOutlets: Readonly<Record<string | symbol, MatchedBranch | null>>,
  hasPlaceholder: PlaceholderResolver = pageHasPlaceholder,
) {
  const page = branch.node.__page;
  const committedBranch =
    phase.kind === 'pending'
      ? findBranch(committedOutlets, branch.outletPath)
      : branch;
  const rendersCommittedPage =
    phase.kind === 'committed' ||
    (committedBranch !== null &&
      isPageBranch(committedBranch) &&
      isSamePage(branch, committedBranch));
  return {
    committedBranch,
    rendersCommittedPage,
    /** A page is coming: its placeholder shows (when it has one). */
    showsPlaceholder: !rendersCommittedPage && hasPlaceholder(page),
    /** The React host's presentation: the page, or its route `skeleton`. */
    componentRef: rendersCommittedPage
      ? page.component
      : pageHasPlaceholder(page)
        ? page.skeleton
        : undefined,
  };
}
