/** @jsxImportSource react */
/**
 * Server application shell and SSR runtime.
 *
 * Browser hydration and mounting live in app-shell-client.tsx so this module's
 * react-dom/server dependency can never enter a client graph.
 */

import createLogger from '@inkibra/logger';
import {
  PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  type PagePresentationSnapshot,
} from '@inkibra/site-driver-core';
import {
  createPagePresentationCollector,
  PagePresentationProvider,
} from '@inkibra/site-driver-react';
import type React from 'react';
import type { ReactElement } from 'react';
import { createContext, useContext } from 'react';
import { renderToString } from 'react-dom/server';
import type {
  AnyApiRoute,
  RouteContextType,
  RouteHandlerArgs,
} from './api-route';
import type { ApiRouteExecuteContext } from './api-route-handler';
import type {
  ApiRouteMap,
  ApplicationApiRouteHandler,
  ApplicationApiRouteImplementations,
  ServerApiRouteImplementations,
} from './app-route';
import {
  getPageEventStreams,
  type RoutePagePresentationBase,
} from './app-routes';
import type { ContextResult, ReadContextFn } from './context-codec';
import {
  buildContextPairFromDecodedValues,
  type DecodedContextValues,
} from './context-runtime';
import type { PreparedAppConfig } from './create-app';
import { getMetaProperties } from './create-app-shared';
import {
  createMemoryStorageAdapter,
  FetchProvider,
  implementEventStreamRoutes,
  type InitialStorageData,
} from './fetch-provider';
import type { LocationSource } from './location-source';
import { QueryClient } from './query-client';
import { renderMatchTree } from './render';
import {
  type MatchedBranch,
  type MatchResult,
  type MatchRouteShape,
  matchAppRoute,
} from './route-matcher';
import { outletBranches } from './route-matcher';
import {
  deriveSsrOriginRoutePolicy,
  type SsrOriginRoutePolicy,
} from './route-policy';
import { loadMatchedBranches } from './runtime';
import { isStaticComponent } from './strategy';

// ============================================================================
// Types
// ============================================================================
import {
  collectSyncChunkUrls,
  preloadMatchedComponents,
} from './app-shell-preload';
import type {
  AnyAppRouteNode,
  FinalCodecContext,
  InitialLoaderData,
  RequiredServerApi,
} from './app-shell-shared';

function createRenderResponseContext<TTree extends AnyAppRouteNode>(
  routes: TTree,
  pagePresentation: PagePresentationSnapshot | undefined,
): FinalCodecContext<TTree>['response'] {
  const pagePresentationCodec =
    routes.__contextCodecs[PAGE_PRESENTATION_CONTEXT_CHANGE_KEY];
  if (pagePresentationCodec?.scope !== 'response' || !pagePresentation) {
    return {};
  }

  return {
    [PAGE_PRESENTATION_CONTEXT_CHANGE_KEY]: pagePresentation,
  } as FinalCodecContext<TTree>['response'];
}

type ServerApiRouteHandlerFor<
  R extends ApiRouteMap[string],
  TRun,
> = ServerApiRouteImplementations<{ readonly route: R }, TRun>['route'];

function applyCreatedContext(
  route: ApiRouteMap[string],
  createdContext: Partial<Record<string, unknown>> | undefined,
  sessionContext: Record<string, unknown>,
  deviceContext: Record<string, unknown>,
  renderContext?: Record<string, unknown>,
  renderContextResult?: Record<
    string,
    ContextResult<unknown, unknown, unknown>
  >,
) {
  if (!createdContext) {
    return;
  }

  const createdContextCodec = route.createsContextCodec;
  if (!createdContextCodec) {
    return;
  }

  for (const [contextName, contextCodec] of Object.entries(
    createdContextCodec,
  )) {
    if (!Object.hasOwn(createdContext, contextName)) {
      continue;
    }
    if (
      !contextCodec ||
      typeof contextCodec !== 'object' ||
      !('scope' in contextCodec)
    ) {
      throw new TypeError(
        `Created context codec "${contextName}" has no scope`,
      );
    }

    const createdValue = createdContext[contextName];
    const targetContext =
      contextCodec.scope === 'device' ? deviceContext : sessionContext;
    targetContext[contextName] = createdValue;
    if (renderContext) {
      renderContext[contextName] = createdValue;
    }
    if (renderContextResult) {
      renderContextResult[contextName] = {
        type: 'Ok',
        value: createdValue,
        decodeWarnings: [],
        warnings: [],
      };
    }
  }
}

function createSsrApplicationApiHandler<R extends ApiRouteMap[string], TRun>(
  handler: ServerApiRouteHandlerFor<R, TRun>,
  createApiRunContext: () => TRun,
  consumeCreatedContext: (
    route: R,
    createdContext: Partial<Record<string, unknown>> | undefined,
  ) => void,
): ApplicationApiRouteHandler<R> {
  return {
    route: handler.route,
    execute: async (args, rawRouteContext) => {
      const routeArgs = args as RouteHandlerArgs<R>;
      const routeContext = rawRouteContext as RouteContextType<R>;
      const executeContext = {
        ...routeContext,
        run: createApiRunContext(),
      } as unknown as ApiRouteExecuteContext<R, TRun>;
      const result = await handler.execute(routeArgs, executeContext);

      const resultCtx =
        'ctx' in result ? (result as { ctx?: unknown }).ctx : undefined;
      const createdContext =
        typeof resultCtx === 'object' && resultCtx !== null
          ? (resultCtx as Partial<Record<string, unknown>>)
          : undefined;
      consumeCreatedContext(handler.route, createdContext);

      return result;
    },
  };
}

function createSsrApplicationApiImplementations<
  Routes extends ApiRouteMap,
  TRun,
>(
  serverImplementations: ServerApiRouteImplementations<Routes, TRun>,
  createApiRunContext: () => TRun,
  consumeCreatedContext: (
    route: Routes[Extract<keyof Routes, string>],
    createdContext: Partial<Record<string, unknown>> | undefined,
  ) => void,
): ApplicationApiRouteImplementations<Routes> {
  const applicationImplementations: ApplicationApiRouteImplementations<Routes> =
    Object.create(null);

  for (const routeName in serverImplementations) {
    const handler = serverImplementations[routeName];
    applicationImplementations[routeName] = createSsrApplicationApiHandler(
      handler,
      createApiRunContext,
      consumeCreatedContext,
    );
  }
  return applicationImplementations;
}

// ============================================================================
// Render Context (for shell rendering)
// ============================================================================

export type RenderContextValue = {
  /** Prepared app config (includes app name, config values) */
  // eslint-disable-next-line typescript/no-explicit-any -- Generic config type
  appConfig: PreparedAppConfig<any, any>;
  /** Mount point element ID for React hydration */
  mountPointId: string;
  /** Server-selected URL mount prefix */
  mountPath: string;
  /** Loader data from running server loaders */
  loaderData: InitialLoaderData;
  /** Decoded session-scoped context values used by server render. */
  sessionContext: Record<string, unknown>;
  /** Decoded device-scoped context values used by server render. */
  deviceContext: Record<string, unknown>;
  /** Storage-form session values emitted for client hydration. */
  initialSessionStorage: InitialStorageData;
  /** Storage-form device values emitted for client hydration. */
  initialDeviceStorage: InitialStorageData;
  /** Chunk URLs for sync strategy components that should be preloaded. */
  syncChunkUrls?: string[];
  /** Server-rendered route markup inserted into the hydration mount. */
  serverRouterHtml?: string;
};

const RenderContext = createContext<RenderContextValue | null>(null);

/**
 * Hook to read render context in shell components
 */
export function useRenderContext(): RenderContextValue {
  const ctx = useContext(RenderContext);
  if (!ctx) {
    throw new Error(
      'Shell components must be used within runServerSideRender (which provides RenderContext)',
    );
  }
  return ctx;
}

/**
 * Provider for render context (used internally by runServerSideRender)
 */
export function RenderContextProvider({
  value,
  children,
}: {
  value: RenderContextValue;
  children: React.ReactNode;
}): React.ReactNode {
  return (
    <RenderContext.Provider value={value}>{children}</RenderContext.Provider>
  );
}

// ============================================================================
// Shell Components
// ============================================================================

type AppShellContextValue = {
  clientScript: React.ReactNode;
};

const AppShellContext = createContext<AppShellContextValue | null>(null);

function useAppShellContext(): AppShellContextValue {
  const ctx = useContext(AppShellContext);
  if (!ctx) {
    throw new Error(
      'AppShell.Head/Body/MountPoint must be used within AppShell',
    );
  }
  return ctx;
}

type AppShellProps = Omit<
  React.HtmlHTMLAttributes<HTMLHtmlElement>,
  'children'
> & {
  clientScript: React.ReactNode;
  children: React.ReactNode;
};

type AppShellHeadProps = {
  children?: React.ReactNode;
};

type AppShellBodyProps = React.HTMLAttributes<HTMLBodyElement> & {
  children: React.ReactNode;
};

type AppShellMountPointProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'id'>;

/**
 * AppShell.Head - Renders the <head> element with meta tags
 */
function AppShellHead({ children }: AppShellHeadProps): React.ReactNode {
  const shellCtx = useAppShellContext();
  const renderCtx = useRenderContext();

  const props = getMetaProperties(renderCtx.appConfig.app.appId);

  // Build loader data meta tags
  const loaderMetaTags = Object.entries(renderCtx.loaderData).map(
    ([key, value]) => (
      <meta
        key={key}
        property={`${props.loaderPrefix}${key}`}
        content={JSON.stringify(value)}
      />
    ),
  );

  // Build modulepreload links for sync strategy chunks
  const preloadLinks = (renderCtx.syncChunkUrls || []).map((url) => (
    <link key={url} rel="modulepreload" href={url} />
  ));

  return (
    <head>
      {/* 1. Meta charset */}
      <meta charSet="utf-8" />

      {/* 2. App config meta tag */}
      <meta
        property={props.config}
        content={JSON.stringify(renderCtx.appConfig.config)}
      />

      {/* 3. Context meta tags (for client hydration) */}
      <meta
        property={`${renderCtx.appConfig.app.appId}:session`}
        content={JSON.stringify(renderCtx.initialSessionStorage)}
      />
      <meta
        property={`${renderCtx.appConfig.app.appId}:device`}
        content={JSON.stringify(renderCtx.initialDeviceStorage)}
      />

      {/* 4. Server-selected mount prefix for hydration and links */}
      <meta name="inkibra-app-mount" content={renderCtx.mountPath} />

      {/* 5. Loader data meta tags */}
      {loaderMetaTags}

      {/* 6. Mount point ID meta tag */}
      <meta
        property={props.mountPointId}
        content={JSON.stringify(renderCtx.mountPointId)}
      />

      {/* 6. Modulepreload links for sync strategy chunks */}
      {preloadLinks}

      {/* 7. User-provided head content */}
      {children}

      {/* 8. HMR Preamble - Smart delegating stubs for React Refresh
          These are required because chunks load during module evaluation,
          before the HMR client can initialize. The stubs delegate to the
          real RefreshRuntime once it's set by initReactRefresh(). */}
      {process.env.NODE_ENV !== 'production' && (
        <script
          dangerouslySetInnerHTML={{
            __html: `// Delegating stubs for React Refresh - will forward to real runtime when ready
window.$RefreshReg$ = function(type, id) {
  // The HMR client will set window.RefreshRuntime when it initializes
  if (window.RefreshRuntime?.register) {
    window.RefreshRuntime.register(type, id);
  }
};
window.$RefreshSig$ = function() {
  if (window.RefreshRuntime?.createSignatureFunctionForTransform) {
    return window.RefreshRuntime.createSignatureFunctionForTransform();
  }
  return function(type) { return type; };
};`,
          }}
        />
      )}

      {/* 9. Client script (always last in head) */}
      {shellCtx.clientScript}
    </head>
  );
}

/**
 * AppShell.Body - Renders the <body> element
 */
function AppShellBody({
  children,
  ...rest
}: AppShellBodyProps): React.ReactNode {
  return <body {...rest}>{children}</body>;
}

/**
 * AppShell.MountPoint - Renders the mount point div for React hydration
 */
function AppShellMountPoint(props: AppShellMountPointProps): React.ReactNode {
  const renderCtx = useRenderContext();
  return (
    <div
      id={renderCtx.mountPointId}
      {...props}
      dangerouslySetInnerHTML={
        renderCtx.serverRouterHtml === undefined
          ? undefined
          : { __html: renderCtx.serverRouterHtml }
      }
    />
  );
}

/**
 * AppShell - SSR Document Shell
 *
 * Usage:
 * ```tsx
 * <AppShell lang="en" clientScript={clientScript}>
 *   <AppShell.Head>...</AppShell.Head>
 *   <AppShell.Body>
 *     <AppShell.MountPoint />
 *   </AppShell.Body>
 * </AppShell>
 * ```
 */
function AppShellRoot({
  lang = 'en',
  clientScript,
  children,
  ...htmlProps
}: AppShellProps): React.ReactNode {
  return (
    <AppShellContext.Provider value={{ clientScript }}>
      <html {...htmlProps} lang={lang}>
        {children}
      </html>
    </AppShellContext.Provider>
  );
}

export const AppShell = Object.assign(AppShellRoot, {
  Head: AppShellHead,
  Body: AppShellBody,
  MountPoint: AppShellMountPoint,
});

// ============================================================================
// Server-Side Render
// ============================================================================

type RunServerSideRenderBaseOptions<
  TConfig,
  TTree extends AnyAppRouteNode,
  TRun,
> = {
  /** Prepared app config from prepare() */
  preparedApp: PreparedAppConfig<TConfig, TTree>;
  /** Location source (SegmentSource or VirtualSource) */
  source: LocationSource;
  /** Server API implementations - MUST include handlers for ALL API routes declared in routes */
  apiImplementations: RequiredServerApi<TTree, TRun>;
  /** Builds the per-request run context supplied to server API handlers. */
  createApiRunContext?: () => TRun;
  /** Context reader function */
  readContext?: ReadContextFn;
  /** Mount point ID for React hydration */
  mountPointId: string;
  /** Server-dispatched mount prefix for route matching and links */
  mountPath: string;
  /**
   * Chunk map from import path to chunk URL.
   * Used to inject modulepreload links for sync strategy components.
   * Note: getClientAssetTags() includes modulepreload links automatically.
   */
  chunkMap?: Record<string, string>;
};

type RunServerSideRenderContextOptions<TTree extends AnyAppRouteNode> =
  | {
      hydration: 'static';
      /** Decoded context values used for SSR only. */
      sessionContext?: FinalCodecContext<TTree>['session'];
      deviceContext?: FinalCodecContext<TTree>['device'];
    }
  | {
      hydration: 'client';
      /** Decoded context values used for SSR render/loaders. */
      sessionContext: FinalCodecContext<TTree>['session'];
      deviceContext: FinalCodecContext<TTree>['device'];
      /** Storage-form values emitted into app-scoped hydration meta tags. */
      initialSessionStorage: InitialStorageData;
      initialDeviceStorage: InitialStorageData;
    };

export type RunServerSideRenderOptions<
  TConfig,
  TTree extends AnyAppRouteNode,
  TRun = never,
> = RunServerSideRenderBaseOptions<TConfig, TTree, TRun> &
  RunServerSideRenderContextOptions<TTree>;

export type RunServerSideRenderShellRenderInput<TTree extends AnyAppRouteNode> =
  {
    finalCodecContext: FinalCodecContext<TTree>;
  };

export type RunServerSideRenderShell<TTree extends AnyAppRouteNode> =
  | ReactElement
  | ((input: RunServerSideRenderShellRenderInput<TTree>) => ReactElement);

export type RunServerSideRenderResult<TTree extends AnyAppRouteNode> = {
  /** Complete HTML string (includes <!DOCTYPE html>) */
  html: string;
  /** Initial loader data (for reference) */
  initialLoaderData: InitialLoaderData;
  /** Route shape metadata for executed prefix/deferred boundary handling */
  routeShape: MatchRouteShape;
  /** Authoritative origin route policy derived from executed SSR shape */
  routePolicy: SsrOriginRoutePolicy;
  /** Strongly typed grouped view of final codec values */
  finalCodecContext: FinalCodecContext<TTree>;
};

function collectSsrEventStreamRoutes(match: MatchResult) {
  const routes: NonNullable<RoutePagePresentationBase['eventStreams']> = {};
  if (match.root) {
    Object.assign(routes, getPageEventStreams(match.root.node.__page));
  }

  function visitBranch(branch: MatchedBranch): void {
    if (branch.kind === 'deferred') return;
    Object.assign(routes, getPageEventStreams(branch.node.__page));
    if (branch.kind === 'segment') {
      for (const child of outletBranches(branch.outlets)) visitBranch(child);
    }
  }

  for (const branch of outletBranches(match.outlets)) visitBranch(branch);
  return routes;
}

/**
 * Server-side render function
 *
 * 1. Matches URL against route tree
 * 2. Runs loaders in parallel
 * 3. Renders Router content
 * 4. Renders the shell and route markup in one React render
 * 5. Returns complete HTML with DOCTYPE
 */
export async function runServerSideRender<
  TConfig,
  TTree extends AnyAppRouteNode,
  TRun,
>(
  options: RunServerSideRenderOptions<TConfig, TTree, TRun>,
  shellElement: RunServerSideRenderShell<TTree>,
): Promise<RunServerSideRenderResult<TTree>> {
  const {
    preparedApp,
    source,
    apiImplementations,
    createApiRunContext = () => undefined as TRun,
    mountPointId,
    mountPath,
    chunkMap = {},
  } = options;

  const sessionContext =
    options.hydration === 'static'
      ? (options.sessionContext ?? {})
      : options.sessionContext;
  const deviceContext =
    options.hydration === 'static'
      ? (options.deviceContext ?? {})
      : options.deviceContext;
  const initialSessionStorage =
    options.hydration === 'client' ? options.initialSessionStorage : {};
  const initialDeviceStorage =
    options.hydration === 'client' ? options.initialDeviceStorage : {};

  const app = preparedApp.app;

  // Build the properly structured context object from decoded SSR values.
  const contextCodecs = app.routes.__contextCodecs ?? {};
  const decodedContextValues: DecodedContextValues<typeof contextCodecs> = {
    ...sessionContext,
    ...deviceContext,
  };
  const { ctx, ctxResult } = buildContextPairFromDecodedValues(
    contextCodecs,
    decodedContextValues,
  );

  // Loaders receive the decoded render context directly. Codec-aware storage
  // reading is reserved for browser hydration and runtime reconstruction.
  const effectiveReadContext = () => ctx;

  // 1. Build URL from source
  const resolvedUrl = `${source.getPath()}${
    Object.keys(source.getQuery()).length
      ? `?${new URLSearchParams(source.getQuery()).toString()}`
      : ''
  }`;
  const parsedUrl = new URL(resolvedUrl, 'http://localhost');
  // 2. Match URL against route tree
  const match = matchAppRoute(app.routes, parsedUrl, mountPath);
  const routePolicy = deriveSsrOriginRoutePolicy({
    match,
    requestUrl: parsedUrl,
    hydration: options.hydration,
  });
  const shellSessionContext = routePolicy.clean ? {} : sessionContext;
  const shellDeviceContext = routePolicy.clean ? {} : deviceContext;
  const storageForHydration =
    routePolicy.clean && options.hydration === 'client'
      ? { initialSessionStorage: {}, initialDeviceStorage: {} }
      : { initialSessionStorage, initialDeviceStorage };

  // 3. Run loaders in parallel
  const applicationApiImplementations = createSsrApplicationApiImplementations(
    apiImplementations,
    createApiRunContext,
    (route, createdContext) => {
      applyCreatedContext(
        route as AnyApiRoute,
        createdContext,
        sessionContext,
        deviceContext,
        ctx,
        ctxResult,
      );
    },
  );

  const loaderResults = await loadMatchedBranches(match, {
    apiImplementations: applicationApiImplementations,
    readContext: effectiveReadContext,
    readContextResult: () => ctxResult,
    publicExecution: routePolicy.clean,
  });

  // 4. Build initial loader data (full data for SSR rendering)
  const initialLoaderData: InitialLoaderData = {};
  for (const res of loaderResults) {
    initialLoaderData[res.key] = res.result;
  }

  // 5. Filter loader data for meta tags - skip static routes
  // Static routes preserve their SSR HTML on the client, so they don't need
  // loader data transferred to the client via meta tags.
  const loaderDataForMetaTags: InitialLoaderData = {};
  for (const [key, value] of Object.entries(initialLoaderData)) {
    // Check if this loader key corresponds to a static component
    // For now, include all - we can refine this later
    const isStatic = checkIfStaticByKey(match, key);
    if (!isStatic) {
      loaderDataForMetaTags[key] = value;
    }
  }

  // 6. Preload all matched components before rendering
  await preloadMatchedComponents(match);

  // 7. Create QueryClient for SSR (fresh instance per request)
  const queryClient = new QueryClient();
  const streamRoutes = collectSsrEventStreamRoutes(match);
  // Handlers are real but lazy: SSR reads metadata; browser effects acquire buses.
  const eventStreamImplementations =
    Object.keys(streamRoutes).length === 0
      ? {}
      : implementEventStreamRoutes(
          new FetchProvider({
            baseUrl: '',
            logger: createLogger('router.ssr'),
            appName: app.appId,
            contextCodecs,
            storageAdapters: {
              session: createMemoryStorageAdapter(initialSessionStorage),
              device: createMemoryStorageAdapter(initialDeviceStorage),
              response: createMemoryStorageAdapter(),
            },
          }),
          streamRoutes,
        );

  // 8. Render Router content
  const { element: routerElement } = renderMatchTree(
    { kind: 'committed', match, loaderData: initialLoaderData },
    app.appId,
    app.routes.$paths,
    () => {}, // No navigation on server
    new Map(),
    parsedUrl.pathname,
    ctx, // Flat Record<codecName, value>, not the grouped FinalCodecContext.
    ctxResult,
    applicationApiImplementations,
    eventStreamImplementations,
    queryClient, // queryClient
    mountPath,
    preparedApp.config,
    {},
    { mode: 'ssr' },
  );
  const pagePresentationCollector = createPagePresentationCollector();
  const routerHtml = renderToString(
    <PagePresentationProvider collector={pagePresentationCollector}>
      {routerElement}
    </PagePresentationProvider>,
  );
  const finalCodecContext: FinalCodecContext<TTree> = {
    session: shellSessionContext,
    device: shellDeviceContext,
    response: createRenderResponseContext(
      app.routes,
      pagePresentationCollector.getSnapshot(),
    ),
  };

  // 9. Collect sync chunk URLs for modulepreload links
  const syncChunkUrls = collectSyncChunkUrls(match, chunkMap);

  // 10. Render Shell wrapped in RenderContextProvider
  const resolvedShellElement =
    typeof shellElement === 'function'
      ? shellElement({ finalCodecContext })
      : shellElement;
  const shellHtml = renderToString(
    <RenderContextProvider
      value={{
        appConfig: preparedApp,
        mountPointId,
        mountPath,
        loaderData: loaderDataForMetaTags,
        sessionContext: shellSessionContext,
        deviceContext: shellDeviceContext,
        initialSessionStorage: storageForHydration.initialSessionStorage,
        initialDeviceStorage: storageForHydration.initialDeviceStorage,
        syncChunkUrls,
        serverRouterHtml: routerHtml,
      }}
    >
      {resolvedShellElement}
    </RenderContextProvider>,
  );

  return {
    html: `<!DOCTYPE html>${shellHtml}`,
    initialLoaderData,
    routeShape: match.routeShape,
    routePolicy,
    finalCodecContext,
  };
}

/**
 * Check if a loader key corresponds to a static component
 * Key format: "pattern::outletPath" or just "pattern"
 */
function checkIfStaticByKey(match: MatchResult, key: string): boolean {
  const stringValues = Object.values(match.outlets);
  const symbolValues = Object.getOwnPropertySymbols(match.outlets).map(
    (s) => match.outlets[s],
  );
  for (const branch of [...stringValues, ...symbolValues]) {
    if (branch && branchMatchesKey(branch, key)) {
      const page = (branch.node as { __page?: unknown }).__page as
        | {
            component?: unknown;
          }
        | undefined;
      if (page?.component && isStaticComponent(page.component)) {
        return true;
      }
    }
  }
  return false;
}

function branchMatchesKey(branch: MatchedBranch, key: string): boolean {
  const outletPart = branch.outletPath.length
    ? `::${branch.outletPath.join('.')}`
    : '';
  const branchKey = `${branch.pattern}${outletPart}`;
  if (branchKey === key) return true;
  if (branch.kind !== 'segment') {
    return false;
  }
  const stringValues = Object.values(branch.outlets);
  const symbolValues = Object.getOwnPropertySymbols(branch.outlets).map(
    (s) => branch.outlets[s],
  );
  for (const child of [...stringValues, ...symbolValues]) {
    if (child && branchMatchesKey(child, key)) return true;
  }
  return false;
}
