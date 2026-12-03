/**
 * An app's navigation, independent of any presentation: it owns the
 * committed match, its loader data and context, and moves to each location
 * the source reports in the router's order. A navigation matches, shows the
 * pending phase, preloads the matched presentations, builds fresh context,
 * runs the matched loaders, then commits. A newer navigation supersedes an
 * older one; a failed one restores the committed location. `navigate`
 * carries query params the next match still declares, as the web's links do.
 *
 * Hosts present phases: the React client (`app-shell-client.tsx`) renders
 * them with `renderMatchTree`; the NSH binding draws them in a `NavStack`.
 */
import type { ApplicationApiRouteImplementations } from './app-route';
import type { ApiRoutesFromMatchableTree } from './app-routes';
import type { InitialLoaderData } from './app-shell-shared';
import type { ContextCodecMap } from './context-codec';
import {
  buildFullContextPair,
  type ContextPair,
  type ContextRuntimeDeps,
} from './context-runtime';
import { type LevelOptions, upPath } from './levels';
import type { LocationSource } from './location-source';
import type { RenderPhase, RenderTree } from './render-phase';
import {
  filterQueryParamsForNavigation,
  getActiveOutletPaths,
  type MatchedBranch,
  type MatchResult,
  matchAppRoute,
} from './route-matcher';
import type { RouterHref } from './router-href';
import { loadMatchedBranches } from './runtime';
import { isStaticComponent } from './strategy';

export type AppNavigateOptions = {
  readonly replace?: boolean;
  /** Query params to set (`null`: remove). */
  readonly params?: Record<string, string | null>;
  /** Start from no query params instead of carrying the active ones. */
  readonly clearParams?: boolean;
  readonly fragment?: string;
};

export type AppNavigateFn = (
  to: RouterHref,
  options?: AppNavigateOptions,
) => void;

/** What a host presents: a phase, at a path, with the context it read. */
export type AppNavigationState<TTree extends RenderTree> = {
  readonly phase: RenderPhase<TTree>;
  readonly path: string;
  /** The path with its query: where `restore` returns the source. */
  readonly location: string;
  /** `performance.now()` when its navigation started. */
  readonly startedAt: number;
  /** ms of its navigation: match, context, loaders, total (to its commit). */
  readonly timings: Readonly<Record<string, number>>;
  readonly ctx: ContextPair<CodecsOf<TTree>>['ctx'];
  readonly ctxResult: ContextPair<CodecsOf<TTree>>['ctxResult'];
};

type CodecsOf<TTree extends RenderTree> =
  TTree['__contextCodecs'] extends ContextCodecMap
    ? TTree['__contextCodecs']
    : {};

export type AppNavigationOptions<TTree extends RenderTree> = {
  readonly routes: TTree;
  readonly source: LocationSource;
  /** Where the app is mounted (`''`: at the root). */
  readonly mountPath?: string;
  /** Resolves relative hrefs (the web: `window.location.href`). */
  readonly baseUrl: string;
  readonly contextRuntimeDeps: ContextRuntimeDeps<CodecsOf<TTree>>;
  readonly apiImplementations: ApplicationApiRouteImplementations<
    ApiRoutesFromMatchableTree<TTree>
  >;
  readonly initialLoaderData?: InitialLoaderData;
  /** Loads the matched presentations before they show (strategy refs). */
  readonly preloadComponents: (match: MatchResult<TTree>) => Promise<void>;
  /** Presents a phase: the pending phase, then the committed one. */
  readonly present: (state: AppNavigationState<TTree>) => void;
  /**
   * A route whose static presentation has a loader cannot render on the
   * client: the host loads the document again (the web) or refuses.
   */
  readonly onStaticLoaderRoute?: (url: URL) => void;
  /** After a commit: the URL committed (the web scrolls to its fragment). */
  readonly onCommit?: (url: URL) => void;
  readonly onError?: (path: string, error: unknown) => void;
  /** A newer navigation started before this one committed: it was dropped. */
  readonly onSuperseded?: (path: string) => void;
  /** How `up` reads the match's levels (`levels.ts`). */
  readonly levels?: LevelOptions;
};

/**
 * Holds navigation while something must not be left (a workout in progress):
 * every navigation, up, back and deep link to a location it does not allow
 * is refused and reported, and the location stays.
 */
export type NavigationLock = {
  readonly allows: (destination: URL) => boolean;
  /** A refused destination (path and query): the holder may keep it. */
  readonly onRefused?: (location: string) => void;
};

export type AppNavigation<TTree extends RenderTree> = {
  readonly navigate: AppNavigateFn;
  readonly preload: (to: RouterHref) => Promise<void>;
  /** The state the app starts in: the source's location, committed. */
  readonly initial: AppNavigationState<TTree>;
  /** Follows the source from here on; returns the unsubscribe. */
  readonly start: () => () => void;
  /** What is committed now. */
  readonly committed: () => AppNavigationState<TTree>;
  /**
   * Returns to a state already committed (a native back gesture to a page
   * still on the stack): it becomes the committed one and the source moves
   * to its path, without loading again. A navigation in flight is dropped.
   */
  readonly restore: (state: AppNavigationState<TTree>) => void;
  /**
   * Up one level (`levels.ts`): to the location of the page below the top.
   * When history back would land there it goes back; otherwise it replaces
   * the location, so back afterwards does not return to the page left.
   * `false` at the first level.
   */
  readonly up: () => boolean;
  /** Where up goes, if anywhere. */
  readonly upLocation: () => string | undefined;
  /** History back one entry, whatever its place in the tree. */
  readonly back: () => boolean;
  /** Takes a lock; returns its release. */
  readonly lock: (lock: NavigationLock) => () => void;
  /** Whether every lock allows the destination. */
  readonly allows: (to: RouterHref) => boolean;
};

export function matchHasStaticLoader(match: MatchResult): boolean {
  const stringValues = Object.values(match.outlets);
  const symbolValues = Object.getOwnPropertySymbols(match.outlets).map(
    (s) => match.outlets[s],
  );
  for (const branch of [...stringValues, ...symbolValues]) {
    if (branch && branchContainsStaticLoader(branch)) return true;
  }
  return false;
}

function branchContainsStaticLoader(branch: MatchedBranch): boolean {
  const page = (branch.node as { __page?: unknown }).__page as
    | {
        loader?: { load?: unknown };
        component?: unknown;
      }
    | undefined;
  const hasLoader = !!page?.loader?.load;
  const isStatic = isStaticComponent(page?.component);
  if (hasLoader && isStatic) return true;
  if (branch.kind !== 'segment') {
    return false;
  }
  const stringValues = Object.values(branch.outlets);
  const symbolValues = Object.getOwnPropertySymbols(branch.outlets).map(
    (s) => branch.outlets[s],
  );
  return [...stringValues, ...symbolValues].some(
    (child) => child && branchContainsStaticLoader(child),
  );
}

const now = () =>
  typeof performance === 'undefined' ? Date.now() : performance.now();

export function createAppNavigation<TTree extends RenderTree>(
  options: AppNavigationOptions<TTree>,
): AppNavigation<TTree> {
  const { routes, source, contextRuntimeDeps, apiImplementations } = options;
  const mountPath = options.mountPath ?? '';
  const sourceUrl = () => {
    const query = source.getQuery();
    return new URL(
      `${source.getPath()}${
        Object.keys(query).length
          ? `?${new URLSearchParams(query).toString()}`
          : ''
      }`,
      options.baseUrl,
    );
  };

  const resolveDestinationUrl = (to: RouterHref) => {
    const resolvedTo =
      mountPath && to.startsWith('/') && !to.startsWith(mountPath)
        ? mountPath + to
        : to;
    return new URL(resolvedTo, options.baseUrl);
  };

  const locks = new Set<NavigationLock>();
  /** The lock that refuses the destination, if one does. */
  const refusing = (destination: URL) => {
    for (const lock of locks) if (!lock.allows(destination)) return lock;
    return undefined;
  };
  const locationOf = (url: URL) => `${url.pathname}${url.search}`;

  const navigate: AppNavigateFn = (to, navigateOptions) => {
    const nextUrl = resolveDestinationUrl(to);
    const refusedBy = refusing(nextUrl);
    if (refusedBy) {
      refusedBy.onRefused?.(locationOf(nextUrl));
      return;
    }
    if (navigateOptions?.fragment)
      nextUrl.hash = encodeURIComponent(navigateOptions.fragment);
    // Query params persist while the outlet that declares them stays active.
    if (!navigateOptions?.clearParams) {
      const nextMatch = matchAppRoute(routes, nextUrl, mountPath);
      const persisted = filterQueryParamsForNavigation(
        new URLSearchParams(source.getQuery()),
        getActiveOutletPaths(nextMatch),
      );
      for (const [key, value] of persisted.entries())
        if (!nextUrl.searchParams.has(key))
          nextUrl.searchParams.set(key, value);
    }
    if (navigateOptions?.params) {
      for (const [key, value] of Object.entries(navigateOptions.params)) {
        if (value === null) nextUrl.searchParams.delete(key);
        else nextUrl.searchParams.set(key, value);
      }
    }
    source.navigate(`${nextUrl.pathname}${nextUrl.search}${nextUrl.hash}`, {
      replace: navigateOptions?.replace,
    });
  };

  const preload = async (to: RouterHref) => {
    const nextMatch = matchAppRoute(
      routes,
      resolveDestinationUrl(to),
      mountPath,
    );
    if (matchHasStaticLoader(nextMatch)) return;
    await options.preloadComponents(nextMatch);
  };

  let loaderData: InitialLoaderData = { ...(options.initialLoaderData ?? {}) };
  const initialUrl = sourceUrl();
  const initialContext = buildFullContextPair(contextRuntimeDeps);
  let committed: AppNavigationState<TTree> = {
    phase: {
      kind: 'committed',
      match: matchAppRoute(routes, initialUrl, mountPath),
      loaderData,
    },
    path: initialUrl.pathname,
    location: initialUrl.pathname + initialUrl.search,
    startedAt: now(),
    timings: {},
    ctx: initialContext.ctx,
    ctxResult: initialContext.ctxResult,
  };
  const initial = committed;
  let committedSourcePath = source.getCheckpointState().path;

  let generation = 0;
  type Attempt = { readonly generation: number; readonly sourcePath: string };
  const isCurrent = (attempt: Attempt) =>
    attempt.generation === generation &&
    source.getCheckpointState().path === attempt.sourcePath;

  async function perform(nextUrl: URL, attempt: Attempt) {
    const startedAt = now();
    const nextMatch = matchAppRoute(routes, nextUrl, mountPath);
    const matched = now();
    if (matchHasStaticLoader(nextMatch)) {
      options.onStaticLoaderRoute?.(nextUrl);
      return;
    }
    const committedPhase = committed.phase;
    if (committedPhase.kind !== 'committed')
      throw new Error('The committed phase is pending');
    options.present({
      phase: {
        kind: 'pending',
        incoming: nextMatch,
        committed: committedPhase,
      },
      path: nextUrl.pathname,
      location: nextUrl.pathname + nextUrl.search,
      startedAt,
      timings: { match: matched - startedAt },
      ctx: committed.ctx,
      ctxResult: committed.ctxResult,
    });
    await options.preloadComponents(nextMatch);
    if (!isCurrent(attempt)) {
      options.onSuperseded?.(attempt.sourcePath);
      return;
    }
    // Fresh context from storage: a sign-in just written is read here.
    const contextStarted = now();
    const fresh = buildFullContextPair(contextRuntimeDeps);
    const contextRead = now();
    const loaderResults = await loadMatchedBranches(nextMatch, {
      apiImplementations,
      readContext: () => fresh.ctx,
      readContextResult: () => fresh.ctxResult,
    });
    if (!isCurrent(attempt)) {
      options.onSuperseded?.(attempt.sourcePath);
      return;
    }
    const loaded = now();
    loaderData = { ...loaderData };
    for (const result of loaderResults) loaderData[result.key] = result.result;
    committed = {
      phase: { kind: 'committed', match: nextMatch, loaderData },
      path: nextUrl.pathname,
      location: nextUrl.pathname + nextUrl.search,
      startedAt,
      timings: {
        match: matched - startedAt,
        context: contextRead - contextStarted,
        loaders: loaded - contextRead,
        total: loaded - startedAt,
      },
      ctx: fresh.ctx,
      ctxResult: fresh.ctxResult,
    };
    options.present(committed);
    options.onCommit?.(nextUrl);
    committedSourcePath = attempt.sourcePath;
  }

  /** The source moved because of `restore`: nothing to load. */
  let restoringPath: string | undefined;
  const restore = (state: AppNavigationState<TTree>) => {
    generation++;
    committed = state;
    if (state.phase.kind === 'committed') loaderData = state.phase.loaderData;
    restoringPath = state.location;
    committedSourcePath = restoringPath;
    if (source.getCheckpointState().path !== restoringPath)
      source.navigate(restoringPath, { replace: true });
    restoringPath = undefined;
  };

  const upLocation = () =>
    committed.phase.kind === 'committed'
      ? upPath(committed.phase.match, options.levels)
      : undefined;

  const back = () => {
    const previous = source.previous?.();
    if (previous === undefined || !source.back) return false;
    const refusedBy = refusing(new URL(previous, options.baseUrl));
    if (refusedBy) {
      refusedBy.onRefused?.(previous);
      return false;
    }
    return source.back();
  };

  const up = () => {
    const target = upLocation();
    if (target === undefined) return false;
    const previous = source.previous?.();
    // Came from the page below: going up is going back.
    if (
      previous !== undefined &&
      new URL(previous, options.baseUrl).pathname ===
        resolveDestinationUrl(target as RouterHref).pathname &&
      back()
    )
      return true;
    const destination = resolveDestinationUrl(target as RouterHref);
    const refusedBy = refusing(destination);
    if (refusedBy) {
      refusedBy.onRefused?.(locationOf(destination));
      return false;
    }
    navigate(target as RouterHref, { replace: true });
    return true;
  };

  /** The source moved somewhere a lock refuses: it is put back, unloaded. */
  let revertingTo: string | undefined;

  const start = () =>
    source.subscribe(() => {
      if (
        restoringPath !== undefined &&
        source.getCheckpointState().path === restoringPath
      )
        return;
      const moved = source.getCheckpointState().path;
      if (revertingTo !== undefined && moved === revertingTo) {
        revertingTo = undefined;
        return;
      }
      // Moved outside `navigate` (the browser's back button): a lock that
      // refuses the location puts the committed one back.
      const refusedBy =
        moved === committedSourcePath
          ? undefined
          : refusing(new URL(moved, options.baseUrl));
      if (refusedBy) {
        revertingTo = committedSourcePath;
        source.navigate(committedSourcePath, { replace: true });
        refusedBy.onRefused?.(moved);
        return;
      }
      const attempt: Attempt = {
        generation: ++generation,
        sourcePath: source.getCheckpointState().path,
      };
      const nextUrl = new URL(attempt.sourcePath, options.baseUrl);
      void perform(nextUrl, attempt).catch((error: unknown) => {
        options.onError?.(attempt.sourcePath, error);
        // A failed navigation restores the committed location.
        if (isCurrent(attempt) && attempt.sourcePath !== committedSourcePath)
          source.navigate(committedSourcePath, { replace: true });
      });
    });

  return {
    navigate,
    preload,
    initial,
    start,
    committed: () => committed,
    restore,
    up,
    upLocation,
    back,
    lock: (lock) => {
      locks.add(lock);
      return () => {
        locks.delete(lock);
      };
    },
    allows: (to) => refusing(resolveDestinationUrl(to)) === undefined,
  };
}
