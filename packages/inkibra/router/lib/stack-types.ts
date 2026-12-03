/**
 * The contract between the router's stack app (`stack-app.ts`, which the
 * router's own check holds to it) and a host that draws it: the NSH binding
 * (`router/nsh`), compiled apart from the router's runtime, imports only
 * these types. Nothing here imports a renderer.
 */
import type { RouterHref } from './router-href';

/** Capability implementations a parent hands its outlet, by name. */
export type CapabilityImplementations = Readonly<
  Record<string, ((params: unknown) => unknown) | undefined>
>;

export type StackNavigateOptions = {
  /** Replaces the history entry (the levels follow the location either way). */
  readonly replace?: boolean;
  /** Query params to set (`null`: remove). */
  readonly params?: Record<string, string | null>;
  readonly clearParams?: boolean;
  readonly fragment?: string;
};

/** What a page receives: the router's page props, outlets aside. */
export type StackPageProps = {
  readonly params: Readonly<Record<string, unknown>>;
  readonly query: Readonly<Record<string, unknown>>;
  readonly loaderData: unknown;
  readonly ctx: object;
  readonly ctxResult: object;
  readonly apiRoutes: unknown;
  readonly apiImplementations: unknown;
  readonly eventStreams: Record<string, unknown>;
  readonly runQuery: unknown;
  readonly mutation: unknown;
  readonly emptyOutlets: readonly string[];
  readonly navigate: (to: RouterHref, options?: StackNavigateOptions) => void;
  /** Up one level (`StackApp.up`). */
  readonly up: () => boolean;
  /** History back (`StackApp.back`). */
  readonly back: () => boolean;
  /** Empties one of the page's outlets: goes to the page's own location. */
  readonly closeOutlet: (name?: string) => void;
  readonly appPaths: unknown;
  readonly appConfig: unknown;
};

export type StackPageNode = {
  readonly kind: 'page';
  /** Stable while the same page shows (its pattern and params). */
  readonly key: string;
  readonly pattern: string;
  /** The route's presentation (`component`): the host resolves it. */
  readonly component: unknown;
  /** A page is coming and this one stands in: its placeholder shows. */
  readonly placeholder: boolean;
  /** The page's props; absent while it is a placeholder. */
  readonly props: StackPageProps | undefined;
  /** Its capability slots, from what its parent's outlet provides. */
  readonly capabilities: (
    provided: CapabilityImplementations,
  ) => Record<string, unknown>;
  /** Named outlets, each with what matched in it (`[PARENT]` applied). */
  readonly outlets: Readonly<Record<string, StackNode | null>>;
};

export type StackDeferredNode = {
  readonly kind: 'deferred';
  readonly key: string;
  readonly outlet: string;
  readonly state: 'pending' | 'ready' | 'failed';
  readonly error?: unknown;
  readonly child: StackNode | null;
};

export type StackNode = StackPageNode | StackDeferredNode;

/**
 * One level of the stack: a page shown over the levels below it (a
 * `[PARENT]` replacement over its parent, `levels.ts`), with its named
 * outlets drawn inside it.
 */
export type StackLevel = {
  /** Its location's path: stable while it shows; a NavStack route. */
  readonly key: string;
  /** Its location (path), where up from the level above returns. */
  readonly path: string;
  /**
   * Which making of the level this is: it changes when the level is made
   * again (a reload, its commit after a placeholder), so a host draws its
   * page afresh; it stays when only the level's outlets change.
   */
  readonly instance: number;
  /** Loading: its page shows its placeholder. */
  readonly pending: boolean;
  /** The level's page (or the deferred outlet standing in its place). */
  readonly node: StackNode;
  /** `performance.now()` when the navigation that showed it started. */
  readonly startedAt: number;
  /** ms of that navigation: match, context, loaders, total. */
  readonly timings: Readonly<Record<string, number>>;
};

/**
 * How the levels changed: levels pushed over the top, the top levels popped,
 * levels replaced from where the old and new chains part, or a level
 * updated in place (a commit over its placeholder, a deferred outlet).
 */
export type StackChange = 'push' | 'pop' | 'replace' | 'update';

/** Holds navigation while something must not be left (`app-navigation.ts`). */
export type StackLock = {
  readonly allows: (destination: URL) => boolean;
  readonly onRefused?: (location: string) => void;
};

export type StackApp = {
  /**
   * The root page: the host mount (the app's shell), drawn once around the
   * stack. Its stack outlet (`main`) is the stack and is left out here.
   */
  readonly mount: () => StackPageNode | null;
  /** The levels, from the first to the top. */
  readonly levels: () => readonly StackLevel[];
  readonly subscribe: (listener: (change: StackChange) => void) => () => void;
  /** The location (path and query). */
  readonly location: () => string;
  /**
   * Goes to a location; the levels become its chain. Resolves when it
   * commits (or fails, is superseded, or a lock refuses it).
   */
  readonly navigate: (
    to: RouterHref,
    options?: StackNavigateOptions,
  ) => Promise<void>;
  /** Up one level (the native back button and swipe); `false` at the first. */
  readonly up: () => boolean;
  /** Where up goes, if anywhere. */
  readonly upLocation: () => string | undefined;
  /** History back one entry, whatever its place in the tree. */
  readonly back: () => boolean;
  /** Shows the location again, every level made afresh (Try again). */
  readonly reload: () => Promise<void>;
  /** A deep link: a navigation to it (its chain becomes the levels). */
  readonly openUrl: (to: RouterHref) => Promise<void>;
  /** Takes a lock; returns its release. */
  readonly lock: (lock: StackLock) => () => void;
  readonly allows: (to: RouterHref) => boolean;
  /** Counts of navigations superseded and deferred outlets dropped (their level left). */
  readonly stats: () => {
    readonly supersededNavigations: number;
    readonly droppedDeferredFlows: number;
  };
  readonly preload: (to: RouterHref) => Promise<void>;
  /** The app's shared query client (its queries and mutations meet there). */
  readonly queryClient: unknown;
  /**
   * `observeQuery`, for hosts that bind it without importing the router's
   * runtime (NSH compiles its pages apart from the bundle that holds it).
   */
  readonly observeQuery: unknown;
  /**
   * `requireCapability`: a capability slot's implementation (a page's
   * `capabilities.<name>`), for hosts that cannot import the router's runtime.
   */
  readonly requireCapability: unknown;
  /** Follows the source; returns the stop. */
  readonly start: () => () => void;
};
