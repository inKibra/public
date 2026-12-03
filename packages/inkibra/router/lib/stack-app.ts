/**
 * An app tree run as a navigation stack, independent of any presentation:
 * the router's navigation (`createAppNavigation`) shown as levels
 * (`levels.ts`). The root page is the host mount, drawn once; its `main`
 * outlet is the stack, whose levels are the location's chain of pages, each
 * `[PARENT]` replacement over its parent. Each page carries the props the
 * router gives a page on the web (`page-props.ts`): params, query, loader
 * data, `ctx` with the page's query runtime, the API and event streams it
 * declared, the outlets that matched nothing, its capabilities (made when
 * its parent's outlet provides them), and `up`, `back` and `closeOutlet`.
 *
 * The levels are a function of the location: a navigation pushes the levels
 * it adds, pops the ones it leaves, or replaces them from where the two
 * chains part; a deep link is a navigation, so its chain is the stack. Up
 * goes to the level below; back walks the history. While a navigation
 * loads, its new levels show their placeholders when every one has one;
 * otherwise the committed levels stay, as the web keeps the committed page.
 * Deferred outlets resolve after the commit, as on the web. The NSH binding
 * (`@inkibra/router/nsh`) draws the mount and the levels in a `NavStack`.
 */
import type { ApplicationApiRouteImplementations } from './app-route';
import {
  type AppNavigateOptions,
  type AppNavigation,
  type AppNavigationState,
  createAppNavigation,
} from './app-navigation';
import {
  chainPath,
  fillPattern,
  type LevelOptions,
  type MatchLevel,
  matchLevels,
} from './levels';
import type { ApiRoutesFromMatchableTree } from './app-routes';
import type { InitialLoaderData } from './app-shell-shared';
import type { ContextCodecMap } from './context-codec';
import type { ContextRuntimeDeps } from './context-runtime';
import { runMatchedDeferredFlow } from './deferred-runtime';
import type { LocationSource } from './location-source';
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
} from './page-props';
import { requireCapability } from './capability';
import { observeQuery } from './query-observer';
import { QueryClient } from './query-client';
import { createQueryRuntime } from './query-runtime';
import {
  type PlaceholderResolver,
  type RenderPhase,
  type RenderTree,
} from './render-phase';
import {
  isSamePage,
  type MatchedBranch,
  type MatchedDeferred,
  type MatchResult,
} from './route-matcher';
import type { RouterHref } from './router-href';
import type {
  StackApp,
  StackChange,
  StackDeferredNode,
  StackLevel,
  StackNode,
  StackPageNode,
  StackPageProps,
} from './stack-types';

export type {
  StackApp,
  StackChange,
  StackDeferredNode,
  StackLevel,
  StackNode,
  StackPageNode,
  StackPageProps,
} from './stack-types';
import { PARENT, pageHasPlaceholder } from './app-routes';

type CodecsOf<TTree extends RenderTree> =
  TTree['__contextCodecs'] extends ContextCodecMap
    ? TTree['__contextCodecs']
    : {};

export type StackAppOptions<TTree extends RenderTree> = {
  readonly routes: TTree;
  readonly source: LocationSource;
  readonly baseUrl: string;
  readonly contextRuntimeDeps: ContextRuntimeDeps<CodecsOf<TTree>>;
  readonly apiImplementations: ApplicationApiRouteImplementations<
    ApiRoutesFromMatchableTree<TTree>
  >;
  readonly eventStreamImplementations?: Readonly<Record<string, unknown>>;
  readonly initialLoaderData?: InitialLoaderData;
  readonly appConfig?: unknown;
  /** Loads the matched presentations before they show. */
  readonly preloadComponents?: (match: MatchResult<TTree>) => Promise<void>;
  /** Whether a page has a placeholder (NSH: its module exports `skeleton`). */
  readonly hasPlaceholder?: PlaceholderResolver;
  readonly onError?: (path: string, error: unknown) => void;
  /** Which presentations only render their outlet (no level of their own). */
  readonly levels?: LevelOptions;
  /**
   * No levels from the source's location: the host's first navigation
   * (after deciding where the app opens) makes them, with its loaders run.
   */
  readonly startEmpty?: boolean;
  /** Shared by every page: their queries and mutations meet here. */
  readonly queryClient?: QueryClient;
};

export function createStackApp<TTree extends RenderTree>(
  options: StackAppOptions<TTree>,
): StackApp {
  const queryClient = options.queryClient ?? new QueryClient();
  const hasPlaceholder = options.hasPlaceholder ?? pageHasPlaceholder;
  const eventStreamImplementations = options.eventStreamImplementations ?? {};
  const listeners = new Set<(change: StackChange) => void>();
  const notify = (change: StackChange) => {
    for (const listener of listeners) listener(change);
  };

  const stats = { supersededNavigations: 0, droppedDeferredFlows: 0 };
  /** Resolves the navigation in flight when it commits, fails or is superseded. */
  let settleNavigation: (() => void) | undefined;
  const settle = () => {
    const done = settleNavigation;
    settleNavigation = undefined;
    done?.();
  };

  /** A level as held: its snapshot, and the branch and state that made it. */
  type Held = {
    level: StackLevel;
    match: MatchLevel;
    state: AppNavigationState<TTree>;
  };
  let held: Held[] = [];
  /** How many levels have been made (`StackLevel.instance`). */
  let instances = 0;
  /** No levels until the host's first navigation (`startEmpty`). */
  let empty = options.startEmpty === true;
  /** The next commit makes every level afresh (`reload`). */
  let remakeLevels = false;

  let navigation: AppNavigation<TTree>;
  const navigate = (
    to: RouterHref,
    navigateOptions?: AppNavigateOptions,
  ): Promise<void> => {
    if (!navigation.allows(to)) {
      // Refused by a lock (which reported it): nothing changes.
      navigation.navigate(to, navigateOptions);
      return Promise.resolve();
    }
    // A navigation still in flight is superseded by this one.
    settle();
    const settled = new Promise<void>((resolve) => {
      settleNavigation = resolve;
    });
    navigation.navigate(to, navigateOptions);
    return settled;
  };

  // ---- page nodes ------------------------------------------------------------
  function pageProps(input: {
    readonly page: Parameters<typeof pageApiImplementationsOf>[0];
    readonly pattern: string;
    readonly path: string;
    readonly outletPath: readonly string[];
    readonly isPublic: boolean;
    readonly scope: string;
    readonly params: Readonly<Record<string, unknown>>;
    readonly query: Readonly<Record<string, unknown>>;
    readonly emptyOutlets: readonly string[];
    readonly state: AppNavigationState<TTree>;
    readonly loaderData: InitialLoaderData;
  }): StackPageProps {
    const { ctx, ctxResult } = pageContextOf(
      input.isPublic,
      input.state.ctx,
      input.state.ctxResult,
    );
    const api = pageApiImplementationsOf(
      input.page,
      options.apiImplementations,
      { isPublic: input.isPublic, ssr: false },
    );
    const runtime = createQueryRuntime(
      {
        ctx,
        pageScope: input.scope,
        apiImplementations: api.implementations,
      },
      queryClient,
    );
    return {
      params: input.params,
      query: input.query,
      loaderData:
        input.loaderData[buildLoaderKey(input.pattern, [...input.outletPath])],
      ctx: pageContextWithRuntime({
        ctx,
        client: runtime.client,
        apiImplementations: api.implementations,
        pageScope: input.scope,
        ssr: false,
      }),
      ctxResult,
      apiRoutes: api.routes,
      apiImplementations: api.implementations,
      eventStreams: pageEventStreamsOf(input.page, eventStreamImplementations),
      runQuery: runtime.runQuery,
      mutation: runtime.mutation,
      emptyOutlets: input.emptyOutlets,
      navigate: (to, navigateOptions) => void navigate(to, navigateOptions),
      up: () => navigation.up(),
      back: () => navigation.back(),
      closeOutlet: () =>
        void navigate((input.path || '/') as RouterHref, { replace: true }),
      appPaths: options.routes.$paths,
      appConfig: options.appConfig,
    };
  }

  type Phase = RenderPhase<TTree>;
  type Outlets = Readonly<Record<string | symbol, MatchedBranch | null>>;

  /** A page's named outlets as nodes (a replacement among them is a level). */
  function outletNodes(
    outlets: Outlets,
    path: string,
    phase: Phase,
    committedOutlets: Outlets,
    state: AppNavigationState<TTree>,
    loaderData: InitialLoaderData,
  ): Record<string, StackNode | null> {
    const nodes: Record<string, StackNode | null> = {};
    for (const name of Object.keys(outlets)) {
      const branch = outlets[name] ?? null;
      nodes[name] = branch
        ? branchNode(branch, path, phase, committedOutlets, state, loaderData)
        : null;
    }
    return nodes;
  }

  function deferredNode(branch: MatchedDeferred): StackDeferredNode {
    return {
      kind: 'deferred',
      key: `deferred:${branch.outletName}:${branch.pattern}`,
      outlet: branch.outletName,
      state: 'pending',
      child: null,
    };
  }

  /**
   * A branch drawn as a page. Inside a page (a named outlet) a replacement
   * takes its parent's place, as on the web; a level's own page is drawn
   * without its replacement, which is the level over it.
   */
  function branchNode(
    branch: MatchedBranch,
    prefix: string,
    phase: Phase,
    committedOutlets: Outlets,
    state: AppNavigationState<TTree>,
    loaderData: InitialLoaderData,
    asLevel = false,
  ): StackNode {
    if (branch.kind === 'deferred') return deferredNode(branch);
    const path = `${prefix}${fillPattern(branch.pattern, branch.params)}`;
    const replacement =
      branch.kind === 'segment' ? branch.outlets[PARENT] : undefined;
    if (replacement && !asLevel)
      return branchNode(
        replacement,
        path,
        phase,
        committedOutlets,
        state,
        loaderData,
      );
    const page = branch.node.__page;
    const presentation = branchPresentation(
      phase,
      branch,
      committedOutlets,
      hasPlaceholder,
    );
    const outlets = branch.kind === 'segment' ? branch.outlets : {};
    const childCommitted =
      presentation.committedBranch?.kind === 'segment'
        ? presentation.committedBranch.outlets
        : {};
    return {
      kind: 'page',
      key: `${branch.pattern}${JSON.stringify(branch.params)}`,
      pattern: branch.pattern,
      component: page.component,
      placeholder: presentation.showsPlaceholder,
      props: presentation.rendersCommittedPage
        ? pageProps({
            page,
            pattern: branch.pattern,
            path,
            outletPath: branch.outletPath,
            isPublic: branch.public === true,
            scope: `branch:${branch.pattern}`,
            params: branch.params,
            query: branch.query,
            emptyOutlets:
              branch.kind === 'segment'
                ? emptyOutletsOf(branch.node, branch.outlets)
                : [],
            state,
            loaderData,
          })
        : undefined,
      capabilities: (provided) =>
        createCapabilitySlots(branch.capabilityDefinitions ?? {}, provided),
      outlets: presentation.rendersCommittedPage
        ? outletNodes(outlets, path, phase, childCommitted, state, loaderData)
        : {},
    };
  }

  const stackOutlet = options.levels?.stackOutlet ?? 'main';

  /** The root page, its stack outlet left out (the stack draws it). */
  function mountNode(state: AppNavigationState<TTree>): StackPageNode | null {
    const phase = state.phase;
    if (phase.kind !== 'committed') return null;
    const match = phase.match;
    const root = match.root;
    if (!root) return null;
    const rootCapabilities = collectDeclaredOutletCapabilityDefinitions(
      root.node,
    );
    const others: Record<string | symbol, MatchedBranch | null> = {};
    for (const name of Object.keys(match.outlets))
      if (name !== stackOutlet) others[name] = match.outlets[name] ?? null;
    return {
      kind: 'page',
      key: root.pattern,
      pattern: root.pattern,
      component: root.node.__page.component,
      placeholder: false,
      props: pageProps({
        page: root.node.__page,
        pattern: root.pattern,
        path: '',
        outletPath: root.outletPath,
        isPublic: root.public === true,
        scope: `root:${root.pattern}`,
        params: {},
        query: {},
        emptyOutlets: emptyOutletsOf(root.node, match.outlets),
        state,
        loaderData: phase.loaderData,
      }),
      // The host's startup capabilities (the app's services), as the web's root.
      capabilities: (provided) =>
        createCapabilitySlots(rootCapabilities, provided),
      outlets: outletNodes(
        others,
        '',
        phase,
        match.outlets,
        state,
        phase.loaderData,
      ),
    };
  }

  /** The prefix a level's own pattern is joined to (its parent's path). */
  function prefixOf(level: MatchLevel): string {
    const own =
      level.branch.kind === 'deferred'
        ? chainPath(level.branch.childMatch)
        : fillPattern(level.branch.pattern, level.branch.params);
    return level.path === '/' && own === ''
      ? ''
      : level.path.slice(0, level.path.length - own.length);
  }

  /** A level's snapshot, from the navigation state that shows it. */
  function levelOf(
    level: MatchLevel,
    state: AppNavigationState<TTree>,
    pending: boolean,
    /** The level's making, kept when it is only shown again. */
    instance: number = ++instances,
  ): StackLevel {
    const phase = state.phase;
    const loaderData =
      phase.kind === 'committed'
        ? phase.loaderData
        : phase.committed.loaderData;
    const committedOutlets =
      phase.kind === 'committed'
        ? phase.match.outlets
        : phase.committed.match.outlets;
    return {
      key: level.key,
      path: level.path,
      instance,
      pending,
      node: branchNode(
        level.branch,
        prefixOf(level),
        phase,
        committedOutlets,
        state,
        loaderData,
        true,
      ),
      startedAt: state.startedAt,
      timings: state.timings,
    };
  }

  /** Whether a held level still shows the same page (kept as it is). */
  function sameLevel(held: Held, next: MatchLevel): boolean {
    if (held.match.key !== next.key) return false;
    const a = held.match.branch;
    const b = next.branch;
    if (a.kind === 'deferred' || b.kind === 'deferred') return a === b;
    return isSamePage(a, b);
  }

  /** Whether two branches draw the same pages, through their outlets. */
  function sameBranch(
    a: MatchedBranch | null,
    b: MatchedBranch | null,
  ): boolean {
    if (!a || !b) return a === b;
    if (a.kind === 'deferred' || b.kind === 'deferred') return a === b;
    return isSamePage(a, b) && sameOutlets(a, b, true);
  }

  /**
   * Whether two matches of a page have the same pages in its named outlets
   * (and, inside an outlet, the same replacement, which draws in its
   * parent's place there).
   */
  function sameOutlets(
    a: MatchedBranch,
    b: MatchedBranch,
    withReplacement: boolean,
  ): boolean {
    const mine: Outlets = a.kind === 'segment' ? a.outlets : {};
    const theirs: Outlets = b.kind === 'segment' ? b.outlets : {};
    for (const name of new Set([...Object.keys(mine), ...Object.keys(theirs)]))
      if (!sameBranch(mine[name] ?? null, theirs[name] ?? null)) return false;
    return (
      !withReplacement ||
      sameBranch(mine[PARENT] ?? null, theirs[PARENT] ?? null)
    );
  }

  /** How the chain changed from `before` to `after` (their keys). */
  function changeOf(
    before: readonly string[],
    after: readonly string[],
  ): StackChange {
    let common = 0;
    while (
      common < before.length &&
      common < after.length &&
      before[common] === after[common]
    )
      common++;
    if (common === before.length && common === after.length) return 'update';
    if (common === before.length) return 'push';
    if (common === after.length) return 'pop';
    return 'replace';
  }

  function show(next: Held[]) {
    const before = held.map((h) => h.level.key);
    held = next;
    empty = false;
    notify(
      changeOf(
        before,
        next.map((h) => h.level.key),
      ),
    );
  }

  // ---- deferred outlets ------------------------------------------------------
  function deferredBranches(
    outlets: Outlets,
    found: MatchedDeferred[] = [],
  ): MatchedDeferred[] {
    for (const name of Object.keys(outlets)) {
      const branch = outlets[name];
      if (!branch) continue;
      if (branch.kind === 'deferred') found.push(branch);
      else if (branch.kind === 'segment') {
        const replacement = branch.outlets[PARENT];
        deferredBranches(
          replacement ? { [PARENT.toString()]: replacement } : branch.outlets,
          found,
        );
      }
    }
    return found;
  }

  function withDeferred(
    node: StackNode,
    key: string,
    next: StackDeferredNode,
  ): StackNode {
    if (node.kind === 'deferred')
      return node.key === key
        ? next
        : node.child
          ? { ...node, child: withDeferred(node.child, key, next) }
          : node;
    const outlets: Record<string, StackNode | null> = {};
    for (const [name, child] of Object.entries(node.outlets))
      outlets[name] = child ? withDeferred(child, key, next) : null;
    return { ...node, outlets };
  }

  /** The deferred outlets a level draws: itself, or in its named outlets. */
  function levelDeferred(entry: Held): MatchedDeferred[] {
    const branch = entry.match.branch;
    if (branch.kind === 'deferred') return [branch];
    return branch.kind === 'segment'
      ? deferredBranches(namedOutlets(branch.outlets))
      : [];
  }

  function runDeferred(entry: Held) {
    const phase = entry.state.phase;
    if (phase.kind !== 'committed') return;
    for (const branch of levelDeferred(entry)) {
      const key = `deferred:${branch.outletName}:${branch.pattern}`;
      void runMatchedDeferredFlow({
        branch,
        outletName: branch.outletName,
        childMatch: branch.childMatch,
        runtime: {
          ...options.contextRuntimeDeps,
          apiImplementations: options.apiImplementations,
        },
      })
        .then((flow): StackDeferredNode => {
          const childState: AppNavigationState<TTree> = {
            ...entry.state,
            ctx: { ...entry.state.ctx, ...flow.materialized.ctx },
            ctxResult: {
              ...entry.state.ctxResult,
              ...flow.materialized.ctxResult,
            },
          };
          const loaderData = { ...phase.loaderData, ...flow.childLoaderData };
          const child = branch.childMatch;
          return {
            kind: 'deferred',
            key,
            outlet: branch.outletName,
            state: 'ready',
            child: child
              ? branchNode(
                  child,
                  // A deferred level's child chain draws inside it.
                  entry.match.branch === branch ? prefixOf(entry.match) : '',
                  { kind: 'committed', match: phase.match, loaderData },
                  {},
                  childState,
                  loaderData,
                )
              : null,
          };
        })
        .catch((error: unknown): StackDeferredNode => ({
          kind: 'deferred',
          key,
          outlet: branch.outletName,
          state: 'failed',
          error,
          child: null,
        }))
        .then((next) => {
          // Its level left the stack while the resolver ran: drop it.
          if (!held.includes(entry)) {
            stats.droppedDeferredFlows++;
            return;
          }
          entry.level = {
            ...entry.level,
            node: withDeferred(entry.level.node, key, next),
          };
          notify('update');
        });
    }
  }

  // ---- the stack -------------------------------------------------------------
  /**
   * The levels of a state: held ones kept where the page is the same. A kept
   * level whose named outlets changed (a page opened in one, or left it) is
   * shown again at the commit, in `refreshed`: the host keeps its page and
   * draws its outlets (the parent stays as it is while the child loads).
   */
  function levelsFor(
    state: AppNavigationState<TTree>,
    match: MatchResult,
    pending: boolean,
    refreshed?: Held[],
  ): Held[] {
    return matchLevels(match, options.levels).map((level, index) => {
      const known = remakeLevels ? undefined : held[index];
      if (!known || !sameLevel(known, level))
        return { level: levelOf(level, state, pending), match: level, state };
      if (
        !pending &&
        !known.level.pending &&
        !sameOutlets(known.match.branch, level.branch, false)
      ) {
        known.level = levelOf(level, state, false, known.level.instance);
        known.match = level;
        known.state = state;
        refreshed?.push(known);
      }
      return known;
    });
  }

  function present(state: AppNavigationState<TTree>) {
    const phase = state.phase;
    if (phase.kind === 'pending') {
      // The new levels show at once only when each has a placeholder; else
      // the committed levels stay until the commit, as on the web.
      if (empty) return;
      const next = levelsFor(state, phase.incoming, true);
      const added = next.filter((h) => !held.includes(h));
      // The levels that stay show as they are; each new one needs its own
      // placeholder (a level's parent stays under it, unlike the web, where
      // a replacement takes its parent's place).
      if (
        added.length > 0 &&
        added.every(
          (h) =>
            h.match.branch.kind !== 'deferred' &&
            hasPlaceholder(h.match.branch.node.__page),
        )
      )
        show(next);
      return;
    }
    // Levels shown as placeholders are made again from the commit.
    const kept = held.filter((h) => !h.level.pending);
    const before = held;
    held = kept;
    const refreshed: Held[] = [];
    const next = levelsFor(state, phase.match, false, refreshed);
    held = before;
    // A level shown again (its outlets changed) resolves its deferred
    // outlets again, as a new one does.
    const fresh = [...next.filter((h) => !before.includes(h)), ...refreshed];
    // A page may navigate as it draws (an empty outlet replacing itself):
    // that navigation's promise is its own, so this one's is taken first.
    const committed = settleNavigation;
    settleNavigation = undefined;
    remakeLevels = false;
    show(next);
    committed?.();
    for (const entry of fresh) runDeferred(entry);
  }

  navigation = createAppNavigation<TTree>({
    routes: options.routes,
    source: options.source,
    baseUrl: options.baseUrl,
    contextRuntimeDeps: options.contextRuntimeDeps,
    apiImplementations: options.apiImplementations,
    initialLoaderData: options.initialLoaderData,
    preloadComponents: options.preloadComponents ?? (async () => {}),
    present,
    ...(options.levels ? { levels: options.levels } : {}),
    onSuperseded: () => {
      stats.supersededNavigations++;
    },
    onError: (path, error) => {
      settle();
      // Placeholders shown for it go: the committed levels come back.
      if (held.some((h) => h.level.pending)) {
        const committed = navigation.committed();
        if (committed.phase.kind === 'committed')
          show(levelsFor(committed, committed.phase.match, false));
      }
      options.onError?.(path, error);
    },
  });

  if (!options.startEmpty && navigation.initial.phase.kind === 'committed')
    held = levelsFor(navigation.initial, navigation.initial.phase.match, false);
  const initialLevels = held;

  let mount: StackPageNode | null | undefined;
  return {
    // Made once: the shell is drawn once around the stack.
    mount: () => (mount ??= mountNode(navigation.committed())),
    levels: () => held.map((h) => h.level),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    location: () => navigation.committed().location,
    navigate,
    up: () => navigation.up(),
    upLocation: () => navigation.upLocation(),
    back: () => navigation.back(),
    reload: () => {
      remakeLevels = true;
      return navigate(navigation.committed().location as RouterHref, {
        replace: true,
      });
    },
    openUrl: (to) => navigate(to),
    lock: (lock) => navigation.lock(lock),
    allows: (to) => navigation.allows(to),
    stats: () => ({ ...stats }),
    preload: navigation.preload,
    queryClient,
    observeQuery,
    requireCapability,
    start: () => {
      const stop = navigation.start();
      for (const entry of initialLevels) runDeferred(entry);
      return stop;
    },
  };
}

/** A page's named outlets (its replacement left out: that is a level). */
function namedOutlets(
  outlets: Readonly<Record<string | symbol, MatchedBranch | null>>,
): Record<string, MatchedBranch | null> {
  const named: Record<string, MatchedBranch | null> = {};
  for (const name of Object.keys(outlets)) named[name] = outlets[name] ?? null;
  return named;
}
