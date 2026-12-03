import React, {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createPortal } from 'react-dom';
import type {
  ApiRouteMap,
  ApplicationApiRouteImplementations,
} from './app-route';
import {
  type ApiRoutesFromMatchableTree,
  type DeferredConfig,
  type ErrorBoundaryWrapperProps as RouteErrorBoundaryWrapperProps,
  pageHasPlaceholder,
  PARENT,
} from './app-routes';
import type {
  InitialLoaderData,
  RuntimeStartupCapabilities,
} from './app-shell-shared';
import type { ContextCodecMap, ContextResult } from './context-codec';
import {
  type DeferredFlowResult,
  type DeferredRuntime,
  loadDeferredChildMatch,
  runMatchedDeferredFlow,
} from './deferred-runtime';
import type { QueryClient } from './query-client';
import { createQueryRuntime } from './query-runtime';
import {
  branchPresentation,
  buildLoaderKey,
  collectDeclaredOutletCapabilityDefinitions,
  createCapabilitySlots,
  emptyOutletsOf,
  pageApiImplementationsOf,
  pageContextOf,
  pageContextWithRuntime,
  pageEventStreamsOf,
  type RuntimeRegisteredCapabilities,
} from './page-props';
import {
  canRenderPending,
  type CommittedRender,
  EMPTY_MATCHED_OUTLETS,
  type RenderPhase,
  type RenderTree,
} from './render-phase';
import type {
  MatchedBranch,
  MatchedDeferred,
  MatchResult,
} from './route-matcher';
import {
  type NavigateFn,
  RouterContext,
  type RouterContextValue,
} from './router';

import {
  isPlainComponent,
  isStaticComponent,
  isStrategyComponent,
  resolveComponent,
} from './strategy';

// ---------------------------------------------------------------------------
// Static HTML preservation (from legacy router)
// ---------------------------------------------------------------------------

type SavedStaticHtmlMap = Map<string, string>;
const SavedStaticHtmlContext = createContext<SavedStaticHtmlMap>(new Map());

function StaticRouteWrapper({
  id,
  children,
}: {
  id: string;
  children: React.ReactNode;
}): React.ReactNode {
  const isServer = typeof window === 'undefined';
  const savedStaticHtml = useContext(SavedStaticHtmlContext);

  const memoizedHtml = useMemo(() => {
    if (isServer) return { __html: '' };
    const savedHtml = savedStaticHtml.get(id);
    if (savedHtml !== undefined) return { __html: savedHtml };
    const existingHtml = document.getElementById(id)?.innerHTML ?? '';
    return { __html: existingHtml };
  }, [id, isServer, savedStaticHtml]);

  if (isServer) {
    return (
      <div id={id} data-static-on-client="true">
        {children}
      </div>
    );
  }

  return (
    <div
      id={id}
      data-static-on-client="true"
      suppressHydrationWarning={true}
      dangerouslySetInnerHTML={memoizedHtml}
    />
  );
}

// ---------------------------------------------------------------------------
// Outlet registry
// ---------------------------------------------------------------------------

type OutletRegistryValue = {
  childElements: Map<string, React.ReactNode>;
  registerCapabilities: (
    name: string,
    capabilities: RuntimeRegisteredCapabilities,
  ) => void;
};

const OutletRegistryContext = createContext<OutletRegistryValue>({
  childElements: new Map(),
  registerCapabilities: () => {},
});

const OutletContext = createContext<{
  element: React.ReactNode;
  capabilities: RuntimeRegisteredCapabilities;
}>({
  element: null,
  capabilities: {},
});

type StaticParentContextValue = {
  isStatic: boolean;
  appId: string;
  routePath: string;
};

const StaticParentContext = createContext<StaticParentContextValue>({
  isStatic: false,
  appId: '',
  routePath: '',
});

function createStableOutletComponent<TTree extends RenderTree>(
  name: string,
  authority: RenderAuthority<TTree>,
) {
  const StableOutlet: React.FC<{
    capabilities?: RuntimeRegisteredCapabilities;
  }> = ({ capabilities = {} }) => {
    const registry = useContext(OutletRegistryContext);
    const staticParent = useContext(StaticParentContext);
    const parentOutlet = useContext(OutletContext);
    const childElement = registry.childElements.get(name) ?? null;

    const registeredCapabilities = useMemo(
      () =>
        authority.mode === 'ssr'
          ? {}
          : { ...parentOutlet.capabilities, ...capabilities },
      [authority.mode, parentOutlet.capabilities, capabilities],
    );

    registry.registerCapabilities(name, registeredCapabilities);

    const outletValue = useMemo(
      () => ({
        element: childElement,
        capabilities: registeredCapabilities,
      }),
      [childElement, registeredCapabilities],
    );

    if (staticParent.isStatic) {
      const outletId = generateOutletId(
        staticParent.appId,
        staticParent.routePath,
        name,
      );
      return (
        <div data-outlet-id={outletId} id={outletId}>
          <OutletContext.Provider value={outletValue}>
            {childElement}
          </OutletContext.Provider>
        </div>
      );
    }

    return (
      <OutletContext.Provider value={outletValue}>
        {childElement}
      </OutletContext.Provider>
    );
  };
  StableOutlet.displayName = `Outlet(${name})`;
  return StableOutlet;
}

// ---------------------------------------------------------------------------
// Portal renderer (for dynamic children of static parents)
// ---------------------------------------------------------------------------

function PortalRenderer({
  portals,
}: {
  portals: Map<string, React.ReactNode>;
}) {
  if (typeof window === 'undefined') return null;

  const portalElements: React.ReactNode[] = [];
  portals.forEach((element, outletId) => {
    const target = document.getElementById(outletId);
    if (target) {
      portalElements.push(createPortal(element, target, outletId));
    }
  });
  return <>{portalElements}</>;
}

// ---------------------------------------------------------------------------
// Error boundary
// ---------------------------------------------------------------------------

type ErrorBoundaryWrapperProps = RouteErrorBoundaryWrapperProps & {
  children: React.ReactNode;
};

type ErrorBoundaryState = { error: unknown | null };

class ErrorBoundaryWrapper extends React.Component<
  ErrorBoundaryWrapperProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryWrapperProps) {
    super(props);
    this.state = { error: null };
  }
  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error };
  }
  reset = () => this.setState({ error: null });
  render() {
    const { ErrorBoundary, children } = this.props;
    const { error } = this.state;
    if (error !== null) {
      return <ErrorBoundary error={error} reset={this.reset} />;
    }
    return children;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateOutletId(
  appId: string,
  routePath: string,
  outletName: string,
) {
  return `${appId}:outlet:${routePath}:${outletName}`;
}

// ---------------------------------------------------------------------------
// Render tree from a committed or pending render phase
// ---------------------------------------------------------------------------

type RenderResult = {
  element: React.ReactNode;
  portals: Map<string, React.ReactNode>;
};

export type { DeferredRuntime } from './deferred-runtime';

type RenderCodecsFromTree<TTree extends RenderTree> =
  TTree['__contextCodecs'] extends ContextCodecMap
    ? TTree['__contextCodecs']
    : {};

export {
  type CommittedRender,
  type RenderPhase,
  type RenderTree,
} from './render-phase';
export type RenderAuthority<TTree extends RenderTree> =
  | { readonly mode: 'ssr'; readonly deferredRuntime?: undefined }
  | {
      readonly mode: 'client';
      readonly deferredRuntime: DeferredRuntime<
        RenderCodecsFromTree<TTree>,
        ApiRoutesFromMatchableTree<TTree>
      >;
      /** The location source's current location, with query and fragment. */
      readonly readLocation?: () => string;
    };

// eslint-disable-next-line typescript/no-explicit-any -- Context type varies by app
type ContextValue = Record<string, any>;
// eslint-disable-next-line typescript/no-explicit-any -- Context result typing is dynamic at runtime
type ContextResultValue = Record<string, ContextResult<any, any, any>>;
type ApiImplementations<TAllApi extends ApiRouteMap> =
  ApplicationApiRouteImplementations<TAllApi>;
// eslint-disable-next-line typescript/no-explicit-any -- EventStream implementations vary by route
type EventStreamImplementations = Record<string, any>;

export function renderMatchTree<TTree extends RenderTree>(
  phase: RenderPhase<TTree>,
  appId: string,
  appPaths: TTree['$paths'],
  navigate: NavigateFn,
  savedStaticHtml: SavedStaticHtmlMap,
  currentPath: string,
  ctx: ContextValue,
  ctxResult: ContextResultValue,
  apiImplementations: ApiImplementations<
    ApiRoutesFromMatchableTree<NoInfer<TTree>>
  >,
  eventStreamImplementations: EventStreamImplementations = {},
  queryClient?: QueryClient,
  mountPath = '',
  appConfig: unknown = undefined,
  startupCapabilities: RuntimeStartupCapabilities<TTree> = {},
  authority: RenderAuthority<NoInfer<TTree>> = { mode: 'ssr' },
  preload?: RouterContextValue['preload'],
): RenderResult {
  const match = phase.kind === 'committed' ? phase.match : phase.incoming;
  const initialLoaderData =
    phase.kind === 'committed' ? phase.loaderData : phase.committed.loaderData;
  if (
    phase.kind === 'pending' &&
    !canRenderPending(phase.incoming, phase.committed.match)
  ) {
    return renderMatchTree(
      phase.committed,
      appId,
      appPaths,
      navigate,
      savedStaticHtml,
      currentPath,
      ctx,
      ctxResult,
      apiImplementations,
      eventStreamImplementations,
      queryClient,
      mountPath,
      appConfig,
      startupCapabilities,
      authority,
    );
  }
  const portals = new Map<string, React.ReactNode>();

  // Router context value for V1 compatibility (so V1's useNavigate/useCurrentPath work)
  const routerContextValue: RouterContextValue = {
    navigate,
    ...(preload ? { preload } : {}),
    currentPath,
    checkpoint: () => currentPath,
    ...(authority.mode === 'client' && authority.readLocation
      ? { readLocation: authority.readLocation }
      : {}),
    isPending: false,
    mountPath,
  };

  // If there's a root page, render it with its outlets as children
  if (match.root) {
    return {
      element: (
        <RouterContext.Provider value={routerContextValue}>
          <SavedStaticHtmlContext.Provider value={savedStaticHtml}>
            <RootRenderer<TTree, MatchResult<TTree>['outlets']>
              root={match.root}
              outlets={match.outlets}
              appId={appId}
              appPaths={appPaths}
              initialLoaderData={initialLoaderData}
              portals={portals}
              navigate={navigate}
              ctx={ctx}
              ctxResult={ctxResult}
              apiImplementations={apiImplementations}
              eventStreamImplementations={eventStreamImplementations}
              phase={phase}
              queryClient={queryClient}
              startupCapabilities={startupCapabilities}
              appConfig={appConfig}
              authority={authority}
            />
            <PortalRenderer portals={portals} />
          </SavedStaticHtmlContext.Provider>
        </RouterContext.Provider>
      ),
      portals,
    };
  }

  // Fallback: no root page, render outlets directly
  const rootCapabilities = authority.mode === 'ssr' ? {} : startupCapabilities;
  const rendered: React.ReactNode[] = [];

  for (const [name, branch] of Object.entries(match.outlets)) {
    if (!branch) continue;
    rendered.push(
      <BranchRenderer<TTree, typeof branch>
        key={buildLoaderKey(branch.pattern, branch.outletPath)}
        branch={branch}
        phase={phase}
        committedOutlets={
          phase.kind === 'pending'
            ? phase.committed.match.outlets
            : phase.match.outlets
        }
        outletName={String(name)}
        parentIsStatic={false}
        parentRoutePath=""
        appId={appId}
        appPaths={appPaths}
        initialLoaderData={initialLoaderData}
        portals={portals}
        navigate={navigate}
        ctx={ctx}
        ctxResult={ctxResult}
        apiImplementations={apiImplementations}
        eventStreamImplementations={eventStreamImplementations}
        queryClient={queryClient}
        parentCapabilities={rootCapabilities}
        appConfig={appConfig}
        authority={authority}
      />,
    );
  }

  const fallbackOutletValue = {
    element: null,
    capabilities: rootCapabilities,
  };

  return {
    element: (
      <RouterContext.Provider value={routerContextValue}>
        <SavedStaticHtmlContext.Provider value={savedStaticHtml}>
          <OutletContext.Provider value={fallbackOutletValue}>
            {rendered}
            <PortalRenderer portals={portals} />
          </OutletContext.Provider>
        </SavedStaticHtmlContext.Provider>
      </RouterContext.Provider>
    ),
    portals,
  };
}

// ---------------------------------------------------------------------------
// Root renderer component
// ---------------------------------------------------------------------------

type RootRendererProps<
  TTree extends RenderTree,
  TOutlets extends MatchResult<TTree>['outlets'],
> = {
  root: NonNullable<MatchResult<TTree>['root']>;
  outlets: TOutlets;
  phase: RenderPhase<TTree>;
  appId: string;
  appPaths: TTree['$paths'];
  initialLoaderData: InitialLoaderData;
  portals: Map<string, React.ReactNode>;
  navigate: NavigateFn;
  ctx: ContextValue;
  ctxResult: ContextResultValue;
  apiImplementations: ApiImplementations<ApiRoutesFromMatchableTree<TTree>>;
  authority: RenderAuthority<TTree>;
  eventStreamImplementations: EventStreamImplementations;
  queryClient?: QueryClient;
  startupCapabilities: RuntimeRegisteredCapabilities;
  appConfig: unknown;
};

function RootRenderer<
  TTree extends RenderTree,
  TOutlets extends MatchResult<TTree>['outlets'],
>({
  root,
  outlets,
  phase,
  appId,
  appPaths,
  initialLoaderData,
  portals,
  navigate,
  ctx,
  ctxResult,
  apiImplementations,
  authority,
  eventStreamImplementations,
  queryClient,
  startupCapabilities,
  appConfig,
}: RootRendererProps<TTree, TOutlets>): React.ReactNode {
  const page = root.node.__page;
  const committedRoot =
    phase.kind === 'pending' ? phase.committed.match.root : root;
  const rendersCommittedPage =
    phase.kind === 'committed' || committedRoot?.node === root.node;
  const componentRef = rendersCommittedPage
    ? page.component
    : pageHasPlaceholder(page)
      ? page.skeleton
      : undefined;

  // eslint-disable-next-line typescript/no-explicit-any -- Component props vary by route
  let Component: (props: any) => React.ReactElement | null;
  if (isStrategyComponent(componentRef)) {
    // eslint-disable-next-line typescript/no-explicit-any -- Component props vary by route
    Component = resolveComponent(componentRef) as (
      props: any,
    ) => React.ReactElement | null;
  } else if (isPlainComponent(componentRef)) {
    // eslint-disable-next-line typescript/no-explicit-any -- Component props vary by route
    Component = componentRef as (props: any) => React.ReactElement | null;
  } else {
    throw new Error('Invalid component for root route');
  }

  const isStatic = isStaticComponent(componentRef);
  const loaderKey = buildLoaderKey(root.pattern, root.outletPath);
  const loaderDataEntry = rendersCommittedPage
    ? initialLoaderData[loaderKey]
    : undefined;

  // Build outlet children only for a committed page.
  const outletChildren: Record<string, React.ReactNode> = {};
  if (rendersCommittedPage) {
    for (const [name, branch] of Object.entries(outlets)) {
      if (!branch) continue;
      outletChildren[name] =
        branch.kind === 'deferred' ? (
          <DeferredBoundary
            key={buildLoaderKey(branch.pattern, branch.outletPath)}
            branch={branch}
            phase={phase.kind === 'committed' ? phase : phase.committed}
            outletName={String(name)}
            parentIsStatic={isStatic}
            parentRoutePath={root.pattern}
            appId={appId}
            appPaths={appPaths}
            portals={portals}
            navigate={navigate}
            apiImplementations={apiImplementations}
            eventStreamImplementations={eventStreamImplementations}
            queryClient={queryClient}
            parentCapabilities={startupCapabilities}
            appConfig={appConfig}
            authority={authority}
          />
        ) : (
          <BranchRenderer
            key={buildLoaderKey(branch.pattern, branch.outletPath)}
            branch={branch}
            phase={phase}
            committedOutlets={
              phase.kind === 'pending'
                ? phase.committed.match.outlets
                : phase.match.outlets
            }
            outletName={String(name)}
            parentIsStatic={isStatic}
            parentRoutePath={root.pattern}
            appId={appId}
            appPaths={appPaths}
            initialLoaderData={initialLoaderData}
            portals={portals}
            navigate={navigate}
            ctx={ctx}
            ctxResult={ctxResult}
            apiImplementations={apiImplementations}
            eventStreamImplementations={eventStreamImplementations}
            queryClient={queryClient}
            parentCapabilities={startupCapabilities}
            appConfig={appConfig}
            authority={authority}
          />
        );
    }
  }

  // Declared outlets that matched nothing
  const emptyOutlets = emptyOutletsOf(root.node, outlets);

  const outletComponentsRef = useRef(
    new Map<
      string,
      React.FC<{ capabilities?: RuntimeRegisteredCapabilities }>
    >(),
  );
  const getOutlet = (name = 'main') => {
    const existing = outletComponentsRef.current.get(name);
    if (existing) return existing;
    const created = createStableOutletComponent(name, authority);
    outletComponentsRef.current.set(name, created);
    return created;
  };

  // Event streams the page declared
  const eventStreams = pageEventStreamsOf(page, eventStreamImplementations);

  // Create query runtime helpers (page-scoped)
  const pageScope = `root:${root.pattern}`;
  const isPublic = root.public === true;
  const { ctx: activeCtx, ctxResult: activeCtxResult } = pageContextOf(
    isPublic,
    ctx,
    ctxResult,
  );
  const {
    routes: pageApiRoutes,
    implementations: activeApiImplementationsForPage,
  } = useMemo(
    () =>
      pageApiImplementationsOf(page, apiImplementations, {
        isPublic,
        ssr: authority.mode === 'ssr',
      }),
    [page, apiImplementations, isPublic, authority.mode],
  );
  const isSsrRender = authority.mode === 'ssr';
  const { runQuery, mutation, client } = createQueryRuntime(
    {
      ctx: activeCtx,
      pageScope,
      // Page-scoped: queries/mutations may only reach routes this page
      // declared via .api() — matches the compile-time constraint.
      apiImplementations: activeApiImplementationsForPage,
      ssr: isSsrRender,
    },
    queryClient, // Pass shared QueryClient for optimistic update visibility
  );

  const rootStartupCapabilities =
    authority.mode === 'ssr' ? {} : startupCapabilities;
  const rootCapabilityDefinitions = useMemo(
    () => collectDeclaredOutletCapabilityDefinitions(root.node),
    [root.node],
  );
  const rootCapabilitySlots = useMemo(
    () =>
      createCapabilitySlots(rootCapabilityDefinitions, rootStartupCapabilities),
    [rootCapabilityDefinitions, rootStartupCapabilities],
  );

  // Augment ctx with query runtime (via symbol for cleanliness)
  const ctxWithRuntime = useMemo(
    () =>
      pageContextWithRuntime({
        ctx: activeCtx,
        client,
        apiImplementations: activeApiImplementationsForPage,
        pageScope,
        ssr: isSsrRender,
      }),
    [
      activeCtx,
      client,
      activeApiImplementationsForPage,
      pageScope,
      isSsrRender,
    ],
  );
  const props = {
    params: {},
    query: {},
    capabilities: rootCapabilitySlots,
    appConfig,
    appPaths,
    loaderData: loaderDataEntry, // Now directly the SerializableResult
    getOutlet,
    navigate,
    emptyOutlets,
    ctx: ctxWithRuntime,
    ctxResult: activeCtxResult,
    apiRoutes: pageApiRoutes,
    apiImplementations: activeApiImplementationsForPage,
    eventStreams,
    runQuery,
    mutation,
  };

  // Build outlet registry value for children
  const registryValue: OutletRegistryValue = {
    childElements: new Map(Object.entries(outletChildren)),
    registerCapabilities: () => {},
  };

  const staticParentValue: StaticParentContextValue = {
    isStatic,
    appId,
    routePath: root.pattern,
  };
  const rootOutletValue = useMemo(
    () => ({
      element: null,
      capabilities: rootStartupCapabilities,
    }),
    [rootStartupCapabilities],
  );

  const content = (
    <OutletContext.Provider value={rootOutletValue}>
      <OutletRegistryContext.Provider value={registryValue}>
        <StaticParentContext.Provider value={staticParentValue}>
          {rendersCommittedPage ? <Component {...props} /> : <Component />}
        </StaticParentContext.Provider>
      </OutletRegistryContext.Provider>
    </OutletContext.Provider>
  );

  if (isStatic) {
    const outletId = generateOutletId(appId, root.pattern, 'root');
    return <StaticRouteWrapper id={outletId}>{content}</StaticRouteWrapper>;
  }

  return content;
}

type DeferredBoundaryConfig<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TResolverApi extends ApiRouteMap,
> = DeferredConfig<TCodecs, TSelected, TResolverApi>;

type DeferredBoundaryState<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
> = {
  readonly boundaryKey: string;
  readonly result: DeferredFlowResult<TCodecs, TSelected>;
};

type DeferredChildBranch<TBranch extends MatchedDeferred> = NonNullable<
  TBranch['childMatch']
>;

type DeferredBoundaryProps<
  TTree extends RenderTree,
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TBranch extends MatchedDeferred & {
    readonly config: DeferredBoundaryConfig<TCodecs, TSelected, TResolverApi>;
  },
> = {
  branch: TBranch;
  outletName: string;
  phase: CommittedRender<TTree>;
  parentIsStatic: boolean;
  parentRoutePath: string;
  appId: string;
  appPaths: TTree['$paths'];
  portals: Map<string, React.ReactNode>;
  navigate: NavigateFn;
  apiImplementations: ApiImplementations<ApiRoutesFromMatchableTree<TTree>>;
  eventStreamImplementations: EventStreamImplementations;
  queryClient?: QueryClient;
  parentCapabilities?: RuntimeRegisteredCapabilities;
  appConfig: unknown;
  authority: RenderAuthority<TTree>;
};

const matchedRouteNodeIds = new WeakMap<object, number>();
let nextMatchedRouteNodeId = 1;

function getMatchedRouteNodeId(node: object): number {
  const existing = matchedRouteNodeIds.get(node);
  if (existing !== undefined) return existing;
  const id = nextMatchedRouteNodeId;
  nextMatchedRouteNodeId += 1;
  matchedRouteNodeIds.set(node, id);
  return id;
}

function getMatchedBranchRuntimeIdentity(branch: MatchedBranch): unknown {
  if (branch.kind === 'deferred') {
    return [
      branch.kind,
      getMatchedRouteNodeId(branch.node),
      branch.outletName,
      branch.pattern,
      branch.outletPath,
      branch.config.selectedKeys,
      branch.childMatch
        ? getMatchedBranchRuntimeIdentity(branch.childMatch)
        : null,
    ];
  }

  const ownIdentity = [
    branch.kind,
    getMatchedRouteNodeId(branch.node),
    branch.pattern,
    branch.outletPath,
    branch.params,
    branch.query,
  ];
  if (branch.kind === 'leaf') return ownIdentity;

  const childIdentities = [
    ...Object.entries(branch.outlets).map(([name, child]) => [
      name,
      child ? getMatchedBranchRuntimeIdentity(child) : null,
    ]),
    ...Object.getOwnPropertySymbols(branch.outlets).map((symbol) => [
      symbol.toString(),
      branch.outlets[symbol]
        ? getMatchedBranchRuntimeIdentity(branch.outlets[symbol])
        : null,
    ]),
  ];
  return [...ownIdentity, childIdentities];
}

function getDeferredBoundaryKey(
  branch: MatchedDeferred,
  parentRoutePath: string,
): string {
  return JSON.stringify([
    getMatchedRouteNodeId(branch.node),
    parentRoutePath,
    branch.outletName,
    branch.pattern,
    branch.outletPath,
    branch.config.selectedKeys,
  ]);
}

function getDeferredChildKey(
  branch: MatchedDeferred,
  parentRoutePath: string,
): string {
  return JSON.stringify([
    getDeferredBoundaryKey(branch, parentRoutePath),
    branch.childMatch
      ? getMatchedBranchRuntimeIdentity(branch.childMatch)
      : null,
  ]);
}

function DeferredBoundary<
  TTree extends RenderTree,
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TBranch extends MatchedDeferred & {
    readonly config: DeferredBoundaryConfig<TCodecs, TSelected, TResolverApi>;
  },
>({
  branch,
  phase,
  outletName,
  parentIsStatic,
  parentRoutePath,
  appId,
  appPaths,
  portals,
  navigate,
  apiImplementations,
  eventStreamImplementations,
  queryClient,
  parentCapabilities,
  appConfig,
  authority,
}: DeferredBoundaryProps<
  TTree,
  TCodecs,
  TSelected,
  TResolverApi,
  TBranch
>): React.ReactNode {
  const Placeholder = branch.config.placeholder;
  const boundaryKey = getDeferredBoundaryKey(branch, parentRoutePath);
  const childMatch = branch.childMatch;
  const childKey = getDeferredChildKey(branch, parentRoutePath);
  const [flowState, setFlowState] = useState<DeferredBoundaryState<
    TCodecs,
    TSelected
  > | null>(null);
  const flowResult: DeferredFlowResult<TCodecs, TSelected> | null =
    flowState?.boundaryKey === boundaryKey ? flowState.result : null;
  const [loadedChild, setLoadedChild] = useState<{
    match: DeferredChildBranch<TBranch>;
    loaderData: InitialLoaderData;
  } | null>(null);
  const loadedChildKeyRef = useRef<string | null>(null);
  const loadingChildKeyRef = useRef<string | null>(null);
  const resolutionGenerationRef = useRef(0);
  const childLoadGenerationRef = useRef(0);
  const hasDeferredRuntime =
    authority.mode !== 'ssr' && authority.deferredRuntime !== undefined;
  const deferredRuntimeRef = useRef(authority.deferredRuntime);
  deferredRuntimeRef.current = authority.deferredRuntime;
  const childMatchRef = useRef(childMatch);
  childMatchRef.current = childMatch;
  useEffect(() => {
    const runtime = deferredRuntimeRef.current;
    if (authority.mode === 'ssr' || !runtime) return;
    let cancelled = false;
    const generation = resolutionGenerationRef.current + 1;
    resolutionGenerationRef.current = generation;
    childLoadGenerationRef.current += 1;
    loadingChildKeyRef.current = null;
    loadedChildKeyRef.current = null;
    setFlowState(null);
    setLoadedChild(null);

    runMatchedDeferredFlow({
      branch,
      outletName,
      childMatch: null,
      runtime,
    })
      .then((result) => {
        if (cancelled || resolutionGenerationRef.current !== generation) return;
        setFlowState({ boundaryKey, result });
        setLoadedChild(null);
      })
      .catch((error: unknown) => {
        if (cancelled || resolutionGenerationRef.current !== generation) return;
        loadingChildKeyRef.current = null;
        loadedChildKeyRef.current = null;
        setFlowState(null);
        setLoadedChild(null);
        console.error('[render] Deferred boundary resolution failed', error);
      });

    return () => {
      cancelled = true;
    };
  }, [authority.mode, hasDeferredRuntime, boundaryKey, outletName]);

  useEffect(() => {
    const runtime = deferredRuntimeRef.current;
    const currentChildMatch = childMatchRef.current;
    if (authority.mode === 'ssr' || !runtime || !flowResult) {
      return;
    }
    if (!currentChildMatch) {
      childLoadGenerationRef.current += 1;
      loadingChildKeyRef.current = null;
      loadedChildKeyRef.current = null;
      setLoadedChild(null);
      return;
    }
    if (
      loadedChildKeyRef.current === childKey ||
      loadingChildKeyRef.current === childKey
    ) {
      return;
    }

    let cancelled = false;
    const generation = childLoadGenerationRef.current + 1;
    childLoadGenerationRef.current = generation;
    loadingChildKeyRef.current = childKey;

    loadDeferredChildMatch({
      outletName,
      childMatch: currentChildMatch,
      runtime,
      materialized: flowResult.materialized,
    })
      .then((loaderData) => {
        if (
          cancelled ||
          childLoadGenerationRef.current !== generation ||
          loadingChildKeyRef.current !== childKey
        ) {
          return;
        }
        loadingChildKeyRef.current = null;
        loadedChildKeyRef.current = childKey;
        setLoadedChild({ match: currentChildMatch, loaderData });
      })
      .catch((error: unknown) => {
        if (
          cancelled ||
          childLoadGenerationRef.current !== generation ||
          loadingChildKeyRef.current !== childKey
        ) {
          return;
        }
        loadingChildKeyRef.current = null;
        loadedChildKeyRef.current = null;
        setLoadedChild(null);
        console.error('[render] Deferred child load failed', error);
      });

    return () => {
      cancelled = true;
      if (loadingChildKeyRef.current === childKey) {
        loadingChildKeyRef.current = null;
      }
    };
  }, [authority.mode, hasDeferredRuntime, flowResult, childKey, outletName]);

  if (authority.mode === 'ssr' || !authority.deferredRuntime || !flowResult) {
    return Placeholder ? <Placeholder /> : null;
  }

  if (!childMatch || !loadedChild) {
    return Placeholder ? <Placeholder /> : null;
  }

  return (
    <BranchRenderer<TTree, DeferredChildBranch<TBranch>>
      branch={loadedChild.match}
      phase={phase}
      committedOutlets={EMPTY_MATCHED_OUTLETS}
      outletName={outletName}
      parentIsStatic={parentIsStatic}
      parentRoutePath={parentRoutePath}
      appId={appId}
      appPaths={appPaths}
      initialLoaderData={loadedChild.loaderData}
      portals={portals}
      navigate={navigate}
      ctx={flowResult.materialized.ctx}
      ctxResult={flowResult.materialized.ctxResult}
      apiImplementations={apiImplementations}
      eventStreamImplementations={eventStreamImplementations}
      queryClient={queryClient}
      parentCapabilities={parentCapabilities}
      appConfig={appConfig}
      authority={authority}
    />
  );
}

// ---------------------------------------------------------------------------
// Branch renderer component (uses hooks safely)
// ---------------------------------------------------------------------------

type BranchRendererProps<
  TTree extends RenderTree,
  TBranch extends MatchedBranch,
> = {
  branch: TBranch;
  phase: RenderPhase<TTree>;
  committedOutlets: Record<string | symbol, MatchedBranch | null>;
  outletName: string;
  parentIsStatic: boolean;
  parentRoutePath: string;
  appId: string;
  appPaths: TTree['$paths'];
  initialLoaderData: InitialLoaderData;
  portals: Map<string, React.ReactNode>;
  navigate: NavigateFn;
  ctx: ContextValue;
  ctxResult: ContextResultValue;
  apiImplementations: ApiImplementations<ApiRoutesFromMatchableTree<TTree>>;
  authority: RenderAuthority<TTree>;
  eventStreamImplementations: EventStreamImplementations;
  queryClient?: QueryClient;
  parentCapabilities?: RuntimeRegisteredCapabilities;
  appConfig: unknown;
};

function BranchRenderer<
  TTree extends RenderTree,
  TBranch extends MatchedBranch,
>(props: BranchRendererProps<TTree, TBranch>): React.ReactNode {
  const { branch, phase } = props;
  if (branch.kind === 'deferred') {
    return (
      <DeferredBoundary
        {...props}
        branch={branch}
        phase={phase.kind === 'committed' ? phase : phase.committed}
      />
    );
  }
  const replacement =
    branch.kind === 'segment' ? branch.outlets[PARENT] : undefined;
  if (replacement) {
    return <BranchRenderer {...props} branch={replacement} />;
  }
  return <PageBranchRenderer {...props} branch={branch} />;
}

function PageBranchRenderer<
  TTree extends RenderTree,
  TBranch extends Exclude<MatchedBranch, { kind: 'deferred' }>,
>({
  branch,
  phase,
  committedOutlets,
  outletName,
  parentIsStatic,
  parentRoutePath,
  appId,
  appPaths,
  initialLoaderData,
  portals,
  navigate,
  ctx,
  ctxResult,
  apiImplementations,
  authority,
  eventStreamImplementations,
  queryClient,
  parentCapabilities,
  appConfig,
}: BranchRendererProps<TTree, TBranch>): React.ReactNode {
  const parentOutlet = useContext(OutletContext);
  const outletComponentsRef = useRef<Map<string, React.ComponentType<any>>>(
    new Map(),
  );
  const effectiveParentCapabilities =
    parentOutlet.capabilities ?? parentCapabilities ?? {};
  const capabilityDefinitions = branch.capabilityDefinitions;
  const capabilities = useMemo(
    () =>
      createCapabilitySlots(
        capabilityDefinitions ?? {},
        effectiveParentCapabilities,
      ),
    [capabilityDefinitions, effectiveParentCapabilities],
  );

  const page = branch.node.__page;
  const { committedBranch, rendersCommittedPage, componentRef } =
    branchPresentation(phase, branch, committedOutlets);

  // eslint-disable-next-line typescript/no-explicit-any -- Component props vary by route
  let Component: (props: any) => React.ReactElement | null;
  if (isStrategyComponent(componentRef)) {
    Component = resolveComponent(componentRef) as (
      props: any,
    ) => React.ReactElement | null;
  } else if (isPlainComponent(componentRef)) {
    Component = componentRef as (props: any) => React.ReactElement | null;
  } else {
    throw new Error('Invalid component for route');
  }

  const isStatic = isStaticComponent(componentRef);
  const outletId = generateOutletId(appId, branch.pattern, 'main');
  const loaderKey = buildLoaderKey(branch.pattern, branch.outletPath);
  const loaderDataEntry = rendersCommittedPage
    ? initialLoaderData[loaderKey]
    : undefined;
  const emptyOutlets: string[] =
    branch.kind === 'segment'
      ? emptyOutletsOf(branch.node, branch.outlets)
      : [];

  const outletChildren: Record<string, React.ReactNode> = {};
  if (rendersCommittedPage && branch.kind === 'segment') {
    for (const [name, child] of Object.entries(branch.outlets)) {
      if (!child) continue;
      outletChildren[name] =
        child.kind === 'deferred' ? (
          <DeferredBoundary
            key={name}
            branch={child}
            outletName={String(name)}
            parentIsStatic={isStatic}
            parentRoutePath={branch.pattern}
            appId={appId}
            appPaths={appPaths}
            portals={portals}
            navigate={navigate}
            apiImplementations={apiImplementations}
            phase={phase.kind === 'committed' ? phase : phase.committed}
            eventStreamImplementations={eventStreamImplementations}
            queryClient={queryClient}
            parentCapabilities={parentCapabilities}
            appConfig={appConfig}
            authority={authority}
          />
        ) : (
          <BranchRenderer
            key={name}
            branch={child}
            phase={phase}
            committedOutlets={
              committedBranch?.kind === 'segment'
                ? committedBranch.outlets
                : EMPTY_MATCHED_OUTLETS
            }
            outletName={String(name)}
            parentIsStatic={isStatic}
            parentRoutePath={branch.pattern}
            appId={appId}
            appPaths={appPaths}
            initialLoaderData={initialLoaderData}
            portals={portals}
            navigate={navigate}
            ctx={ctx}
            ctxResult={ctxResult}
            apiImplementations={apiImplementations}
            eventStreamImplementations={eventStreamImplementations}
            queryClient={queryClient}
            parentCapabilities={parentCapabilities}
            appConfig={appConfig}
            authority={authority}
          />
        );
    }
  }

  const getOutlet = (name = 'main') => {
    const existing = outletComponentsRef.current.get(name);
    if (existing) return existing;
    const created = createStableOutletComponent(name, authority);
    outletComponentsRef.current.set(name, created);
    return created;
  };

  const outletValue = {
    element: outletChildren['main'] ?? null,
    capabilities: parentOutlet.capabilities,
  };
  const registryValue: OutletRegistryValue = {
    childElements: new Map(Object.entries(outletChildren)),
    registerCapabilities: () => {},
  };

  // Event streams the page declared
  const eventStreams = pageEventStreamsOf(page, eventStreamImplementations);

  // Create query runtime helpers (page-scoped)
  // Pass shared queryClient so optimistic updates are visible across pages
  const pageScope = `branch:${branch.pattern}`;
  const isPublic = branch.public === true;
  const { ctx: activeCtx, ctxResult: activeCtxResult } = pageContextOf(
    isPublic,
    ctx,
    ctxResult,
  );
  const {
    routes: pageApiRoutes,
    implementations: activeApiImplementationsForPage,
  } = useMemo(
    () =>
      pageApiImplementationsOf(page, apiImplementations, {
        isPublic,
        ssr: authority.mode === 'ssr',
      }),
    [page, apiImplementations, isPublic, authority.mode],
  );
  const isSsrRender = authority.mode === 'ssr';
  const { runQuery, mutation, client } = createQueryRuntime(
    {
      ctx: activeCtx,
      pageScope,
      // Page-scoped: queries/mutations may only reach routes this page
      // declared via .api() — matches the compile-time constraint.
      apiImplementations: activeApiImplementationsForPage,
      ssr: isSsrRender,
    },
    queryClient, // Pass shared QueryClient for optimistic update visibility
  );

  // Augment ctx with query runtime (via symbol for cleanliness)
  const ctxWithRuntime = useMemo(
    () =>
      pageContextWithRuntime({
        ctx: activeCtx,
        client,
        apiImplementations: activeApiImplementationsForPage,
        pageScope,
        ssr: isSsrRender,
      }),
    [
      activeCtx,
      client,
      activeApiImplementationsForPage,
      pageScope,
      isSsrRender,
    ],
  );

  const componentElement = rendersCommittedPage ? (
    <Component
      params={branch.params}
      query={branch.query}
      capabilities={capabilities}
      loaderData={loaderDataEntry}
      getOutlet={getOutlet}
      navigate={navigate}
      emptyOutlets={emptyOutlets}
      ctx={ctxWithRuntime}
      ctxResult={activeCtxResult}
      appConfig={appConfig}
      appPaths={appPaths}
      apiRoutes={pageApiRoutes}
      apiImplementations={activeApiImplementationsForPage}
      eventStreams={eventStreams}
      runQuery={runQuery}
      mutation={mutation}
    />
  ) : (
    <Component />
  );

  const wrapped = page.errorBoundary ? (
    <ErrorBoundaryWrapper
      ErrorBoundary={page.errorBoundary}
      children={componentElement}
    />
  ) : (
    componentElement
  );

  const staticWrapped =
    isStatic && outletId ? (
      <StaticRouteWrapper id={outletId}>{wrapped}</StaticRouteWrapper>
    ) : (
      wrapped
    );

  if (parentIsStatic) {
    const targetId = generateOutletId(appId, parentRoutePath, outletName);
    portals.set(targetId, staticWrapped);
  }

  return (
    <StaticParentContext.Provider
      value={{ isStatic, appId, routePath: branch.pattern }}
    >
      <OutletRegistryContext.Provider value={registryValue}>
        <OutletContext.Provider value={outletValue}>
          {staticWrapped}
        </OutletContext.Provider>
      </OutletRegistryContext.Provider>
    </StaticParentContext.Provider>
  );
}
