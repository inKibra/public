/** @jsxImportSource react */

import type { Root } from 'react-dom/client';
import type { RouteClientContextType } from './api-route';
import type {
  ApiRouteMap,
  ApplicationApiRouteImplementations,
  ClientApiRouteImplementations,
} from './app-route';
import type { ApiRoutesFromMatchableTree } from './app-routes';
import type { ReadContextFn } from './context-codec';
import { type AppNavigationState, createAppNavigation } from './app-navigation';
import type { ContextRuntimeDeps } from './context-runtime';
import type { AppDefinition, PreparedAppConfig } from './create-app';
import { readMountPathMeta } from './create-app-shared';
import type { DeferredRuntime } from './deferred-runtime';
import type { InitialStorageData } from './fetch-provider';
import type { LocationSource } from './location-source';
import { scheduleFragmentScroll } from './fragment-navigation';
import { QueryClient } from './query-client';
import { renderMatchTree } from './render';
import type { RouterHref } from './router-href';
import { preloadMatchedComponents } from './app-shell-preload';
import type {
  AnyAppRouteNode,
  InitialLoaderData,
  RequiredClientApi,
  RequiredEventStreams,
  StartupCapabilities,
} from './app-shell-shared';

function createClientApplicationApiImplementations<Routes extends ApiRouteMap>(
  clientImplementations: ClientApiRouteImplementations<Routes>,
): ApplicationApiRouteImplementations<Routes> {
  const applicationImplementations: ApplicationApiRouteImplementations<Routes> =
    Object.create(null);

  for (const routeName in clientImplementations) {
    const handler = clientImplementations[routeName];
    applicationImplementations[routeName] = {
      route: handler.route,
      execute(args, rawRouteContext) {
        // The renderer supplies the complete application context; this handler
        // consumes only the codec keys declared by its own route.
        const routeContext =
          rawRouteContext as unknown as RouteClientContextType<
            Routes[typeof routeName]
          >;
        return handler.execute(args, routeContext);
      },
    };
  }

  return applicationImplementations;
}

// ============================================================================
// Client Hydration
// ============================================================================

// HMR Registry - tracks hydrated apps to prevent duplicate roots
// Key: appId, Value: { root, navigate }
type ClientNavigateFn = (
  to: RouterHref,
  options?: {
    replace?: boolean;
    params?: Record<string, string | null>;
    clearParams?: boolean;
    fragment?: string;
  },
) => void;

const hmrHydratedApps = new Map<
  string,
  {
    root: Root;
    navigate: ClientNavigateFn;
  }
>();

/**
 * Check if an app is already hydrated (for HMR awareness)
 */
export function isAppHydrated(appId: string): boolean {
  return hmrHydratedApps.has(appId);
}

/**
 * Get the hydrated app info for HMR (internal use)
 */
export function getHydratedApp(appId: string) {
  return hmrHydratedApps.get(appId);
}

export type HydrateOptions<TConfig, TTree extends AnyAppRouteNode> = {
  preparedApp: PreparedAppConfig<TConfig, TTree>;
  source: LocationSource;
  apiImplementations: RequiredClientApi<TTree>;
  readContext?: ReadContextFn;
  eventStreamImplementations?: RequiredEventStreams<TTree>;
  startupCapabilities?: StartupCapabilities<TTree>;
};

export type StartOptions<TConfig, TTree extends AnyAppRouteNode> = {
  app: AppDefinition<TConfig, TTree>;
  config?: Partial<TConfig>;
  source: LocationSource;
  apiImplementations: RequiredClientApi<TTree>;
  readContext?: ReadContextFn;
  eventStreamImplementations?: RequiredEventStreams<TTree>;
  initialSessionStorage?: InitialStorageData;
  initialDeviceStorage?: InitialStorageData;
  loaderData?: InitialLoaderData;
  mountPointId: string;
  mountPath: string;
  startupCapabilities?: StartupCapabilities<TTree>;
};

type ClientMountOptions<TConfig, TTree extends AnyAppRouteNode> =
  | (HydrateOptions<TConfig, TTree> & { mountMode: 'hydrate' })
  | (HydrateOptions<TConfig, TTree> & {
      mountMode: 'start';
      mountPath: string;
    });

// HMR auto-initialization state (runs once)
let hmrInitialized = false;

export async function hydrate<TConfig, TTree extends AnyAppRouteNode>(
  options: HydrateOptions<TConfig, TTree>,
) {
  return mountClientApp({ ...options, mountMode: 'hydrate' });
}

export async function start<TConfig, TTree extends AnyAppRouteNode>({
  app,
  config,
  source,
  apiImplementations,
  readContext,
  eventStreamImplementations = {} as RequiredEventStreams<TTree>,
  initialSessionStorage = {},
  initialDeviceStorage = {},
  loaderData,
  mountPointId,
  mountPath,
  startupCapabilities,
}: StartOptions<TConfig, TTree>) {
  const mergedConfig = config
    ? { ...app.defaultConfig, ...config }
    : app.defaultConfig;
  const validation = app.schema.config(mergedConfig);
  if (!validation.success) {
    throw new Error(`Invalid app config: ${JSON.stringify(validation.errors)}`);
  }

  return mountClientApp({
    preparedApp: {
      app,
      config: validation.data,
      initialSessionStorage,
      initialDeviceStorage,
      loaderData,
      mountPointId,
    },
    source,
    apiImplementations,
    readContext,
    eventStreamImplementations,
    startupCapabilities,
    mountMode: 'start',
    mountPath,
  });
}

async function mountClientApp<TConfig, TTree extends AnyAppRouteNode>(
  options: ClientMountOptions<TConfig, TTree>,
) {
  const {
    preparedApp,
    source,
    apiImplementations,
    readContext,
    eventStreamImplementations = {} as RequiredEventStreams<TTree>,
    startupCapabilities = {},
    mountMode,
  } = options;
  // React DOM's client entry touches `document` at module load in Worker bundles.
  const { createRoot, hydrateRoot } = await import('./react-dom-client');
  // Development builds show uncaught errors, rejections and console errors on
  // the page; native web views have no reachable console.
  if (process.env.NODE_ENV === 'development' && typeof window !== 'undefined') {
    const { installDevErrorOverlay } = await import('./dev-error-overlay');
    installDevErrorOverlay();
  }
  // Auto-initialize HMR only for explicit HMR builds. Normal development
  // starts use rebuild mode and must not try to connect to /_hmr.
  if (
    !hmrInitialized &&
    typeof window !== 'undefined' &&
    import.meta.env?.ASSET_BUILD_MODE === 'hmr'
  ) {
    hmrInitialized = true;
    try {
      // Client-only HMR modules do not exist in the server execution path.
      const { connectHmr, initReactRefresh } = await import('./hmr-client');
      await initReactRefresh();
      await connectHmr();
      console.log('[HMR] Auto-initialized');
    } catch (err) {
      console.warn('[HMR] Auto-initialization failed:', err);
    }
  }

  const appId = preparedApp.app.appId;

  // HMR Check: If app is already hydrated, skip re-hydration
  // This prevents the "createRoot on already-passed container" error
  // when HMR imports a new bundle that re-runs the entry point
  const existingApp = hmrHydratedApps.get(appId);
  if (existingApp) {
    console.log(`[HMR] App "${appId}" already hydrated, skipping re-hydration`);
    // Return the existing navigate function so the app can still work
    return {
      navigate: existingApp.navigate,
    };
  }

  const target = document.getElementById(
    preparedApp.mountPointId ?? 'app-root',
  );
  if (!target) {
    throw new Error(
      `${mountMode}: cannot find mount node "${preparedApp.mountPointId ?? 'app-root'}" for appId "${appId}"`,
    );
  }

  const initialLoaderData = (preparedApp.loaderData ?? {}) as InitialLoaderData;
  const mountPath =
    mountMode === 'hydrate' ? readMountPathMeta() : options.mountPath;

  // Create QueryClient for client-side (singleton for app lifetime)
  const queryClient = new QueryClient();
  const savedStaticHtml = new Map<string, string>();

  const appName = preparedApp.app.appId;
  const contextCodecs = preparedApp.app.routes.__contextCodecs ?? {};
  const contextRuntimeDeps: ContextRuntimeDeps<typeof contextCodecs> = {
    appName,
    contextCodecs,
    readContext,
    initialSessionStorage: preparedApp.initialSessionStorage,
    initialDeviceStorage: preparedApp.initialDeviceStorage,
  };
  const applicationApiImplementations =
    createClientApplicationApiImplementations(apiImplementations);
  const deferredRuntime: DeferredRuntime<
    typeof contextCodecs,
    ApiRoutesFromMatchableTree<TTree>
  > = {
    ...contextRuntimeDeps,
    apiImplementations: applicationApiImplementations,
  };

  let root: Root | undefined;
  const element = (state: AppNavigationState<TTree>) =>
    renderMatchTree(
      state.phase,
      appId,
      preparedApp.app.routes.$paths,
      navigation.navigate,
      savedStaticHtml,
      state.path,
      state.ctx,
      state.ctxResult,
      applicationApiImplementations,
      eventStreamImplementations,
      queryClient,
      mountPath,
      preparedApp.config,
      startupCapabilities,
      {
        mode: 'client',
        deferredRuntime,
        readLocation: () => source.getCheckpointState().path,
      },
      navigation.preload,
    ).element;
  const navigation = createAppNavigation<TTree>({
    routes: preparedApp.app.routes,
    source,
    mountPath,
    baseUrl: window.location.href,
    contextRuntimeDeps,
    apiImplementations: applicationApiImplementations,
    initialLoaderData,
    preloadComponents: preloadMatchedComponents,
    present: (state) => root?.render(element(state)),
    // A static route with a loader renders only on the server. In client-only
    // start mode the LocationSource owns the browser URL (for native this may
    // be a hash route), so reload the current document instead of assigning a
    // path URL that can escape the source.
    onStaticLoaderRoute: (url) => {
      if (mountMode === 'start') window.location.reload();
      else window.location.assign(url.toString());
    },
    onCommit: (url) =>
      scheduleFragmentScroll(url.hash ? url.hash.slice(1) : undefined),
    onError: (path, error) =>
      console.error(`[Router] Navigation to "${path}" failed`, error),
  });

  // Preload all matched components before hydration
  const initial = navigation.initial;
  if (initial.phase.kind === 'committed')
    await preloadMatchedComponents(initial.phase.match);

  const initialElement = element(initial);
  root =
    mountMode === 'hydrate'
      ? hydrateRoot(target, initialElement)
      : createRoot(target);
  if (mountMode === 'start') {
    root.render(initialElement);
  }

  // Store root for HMR - prevents duplicate hydration on bundle reload
  hmrHydratedApps.set(appId, { root, navigate: navigation.navigate });
  console.log(`[Router] App "${appId}" mounted with ${mountMode} mode`);

  navigation.start();

  return {
    navigate: navigation.navigate,
  };
}
