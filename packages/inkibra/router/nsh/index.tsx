/**
 * The router for NSH apps: what `@inkibra/router`'s React binding is for the
 * web. An app's pages read the same props a web page reads (`params`,
 * `query`, `loaderData`, `ctx` with the page's query runtime, `getOutlet`,
 * `emptyOutlets`, `capabilities`, `navigate`), each page module may export
 * a `skeleton` (shown while the page loads) and an `errorBoundary`, and
 * `query(ctx, …)` reads through the page's query runtime as `useQuery` does.
 *
 * The router's runtime (`createStackApp`, `observeQuery`) runs from the app's
 * logic bundle (it carries prepared schemas, which NSH's bundler cannot
 * load); this module is compiled by NSH and reaches it through the `StackApp`.
 * `RouterStack` draws the root page (the app's shell) once and, in its
 * stack outlet, a `NavStack` of the location's levels: each `[PARENT]`
 * replacement a page over its parent. The back button and swipe go up a
 * level through the router.
 */
import {
  cleanup,
  computed,
  effect,
  ErrorBoundary,
  type JSX,
  type Signal,
  signal,
  untracked,
  View,
} from 'nsh';
import { createNavStack, NavStack } from 'nsh/base';
import type {
  CapabilityImplementations,
  StackApp,
  StackLevel,
  StackNode,
  StackPageNode,
  StackPageProps,
} from '../lib/stack-types';
import type { QueryView } from '../lib/query-view';

/** What `observeQuery` reports (`lib/query-observer.ts`). */
type QueryObservation<TResult> = {
  readonly promise: Promise<TResult>;
  readonly value: TResult | undefined;
  readonly optimistic: boolean;
};

/** An outlet a page renders: the child page in it, with capabilities to hand down. */
export type NshOutlet = (props: {
  readonly capabilities?: CapabilityImplementations;
  /**
   * Keeps drawing the outlet's last page once it empties: for an outlet shown
   * in something that animates away (a sheet), which would close blank.
   */
  readonly retain?: boolean;
}) => JSX.Element;

/** What a page component receives: a web page's props, NSH components for outlets. */
export type NshPageProps = StackPageProps & {
  readonly capabilities: Readonly<Record<string, unknown>>;
  /**
   * The page's outlet as a component. The page is not drawn again when what
   * is in its outlets changes: the outlet draws its child in place.
   */
  readonly getOutlet: (name?: string) => NshOutlet;
  /** Whether a page is matched in the outlet now (a signal read): a sheet's `open`. */
  readonly outletFilled: (name?: string) => boolean;
};

/** A page module, as the web's: the page, and optionally its skeleton and error view. */
export type NshPageModule = {
  readonly default: (props: NshPageProps) => JSX.Element;
  readonly skeleton?: () => JSX.Element;
  readonly errorBoundary?: (props: {
    readonly error: unknown;
    readonly reset: () => void;
  }) => JSX.Element;
};

let activeApp: StackApp | undefined;

/**
 * A query read through the page's query runtime (`ctx` from page props), as
 * the web's `useQuery`: the cached value (live: a mutation that touches it
 * reads it again), the read's promise, and whether the value is optimistic.
 * Disposed with the component that read it.
 */
export function query<TResult>(
  ctx: object,
  definition: unknown,
  args: unknown,
  options?: {
    readonly staleTime?: number;
    /** Read at the global scope, sharing the cache with reads outside the page. */
    readonly globalOptimistic?: boolean;
  },
): PageRead<TResult> {
  const app = activeApp;
  if (!app) throw new Error('query(): no RouterStack is running');
  const observer = (
    app.observeQuery as unknown as (
      ctx: object,
      query: unknown,
      args: unknown,
      options?: {
        readonly staleTime?: number;
        /** Read at the global scope, sharing the cache with reads outside the page. */
        readonly globalOptimistic?: boolean;
      },
    ) => {
      current: () => QueryObservation<TResult>;
      subscribe: (listener: () => void) => () => void;
      refetch: () => Promise<TResult>;
      dispose: () => void;
    }
  )(ctx, definition, args, options);
  return observed(observer);
}

/**
 * A view over several reads (`defineQueryView`): each read its own query,
 * observed side by side through the page's query runtime; the view combines
 * their answers once all are in, and again when any is read again.
 */
export function queryView<TArgs, TView>(
  ctx: object,
  definition: QueryView<TArgs, TView>,
  args: TArgs,
): PageRead<TView> {
  const parts = Object.entries(definition.reads(args)).map(
    ([name, part]) =>
      [name, query<unknown>(ctx, part.query, part.args, part.options)] as const,
  );
  const combine = (answers: readonly unknown[]) =>
    definition.view(
      Object.fromEntries(parts.map(([name], index) => [name, answers[index]])),
      args,
    );
  const value = computed(() => {
    const answers = parts.map(([, read]) => read.value());
    return answers.some((answer) => answer === undefined)
      ? undefined
      : combine(answers);
  });
  return {
    value: () => value(),
    promise: () =>
      Promise.all(parts.map(([, read]) => read.promise())).then(combine),
    optimistic: () => parts.some(([, read]) => read.optimistic()),
    refetch: () =>
      Promise.all(parts.map(([, read]) => read.refetch())).then(combine),
  };
}

/** What a page reads through `query()` or `observed()`: signals over the read. */
export type PageRead<TResult> = {
  readonly value: () => TResult | undefined;
  readonly promise: () => Promise<TResult>;
  readonly optimistic: () => boolean;
  readonly refetch: () => Promise<TResult>;
};

/**
 * A read observer (`observeQuery`, `observeRead`) as signals, as `query()`
 * gives a query: the settled value (live: read again when what it selected
 * is invalidated), the read's promise and whether it is optimistic. Disposed
 * with the component that observes it.
 */
export function observed<TResult>(observer: {
  readonly current: () => {
    readonly promise: Promise<TResult>;
    readonly value: TResult | undefined;
    readonly optimistic: boolean;
  };
  readonly subscribe: (listener: () => void) => () => void;
  readonly refetch: () => Promise<TResult>;
  readonly dispose: () => void;
}): PageRead<TResult> {
  const state = signal(observer.current());
  const settled = signal<TResult | undefined>(observer.current().value);
  const follow = (observation: ReturnType<typeof observer.current>) => {
    void observation.promise.then(
      (value) => {
        if (untracked(state).promise === observation.promise)
          settled.set(value);
      },
      () => undefined,
    );
  };
  let followed = observer.current().promise;
  follow(observer.current());
  const unsubscribe = observer.subscribe(() => {
    const next = observer.current();
    state.set(next);
    if (next.value !== undefined) settled.set(next.value);
    // Only a read that started again is followed. The same read's promise
    // has (or will have) the server's answer, while `value` may show a
    // write ahead of it: following it again would put the old answer back.
    if (next.promise === followed) return;
    followed = next.promise;
    follow(next);
  });
  cleanup(() => {
    unsubscribe();
    observer.dispose();
  });
  return {
    value: () => settled(),
    promise: () => state().promise,
    optimistic: () => state().optimistic,
    refetch: () => observer.refetch(),
  };
}

/**
 * The implementation of a capability a page received (`props.capabilities.x`),
 * as the web's capability hooks give it; throws when no parent provides it.
 */
export function capability<TParams, TReturn>(
  slot: unknown,
): (params: TParams) => TReturn {
  const app = activeApp;
  if (!app) throw new Error('capability(): no RouterStack is running');
  return (
    app.requireCapability as (slot: unknown) => (params: TParams) => TReturn
  )(slot);
}

/** Navigates within the running router (the page's `navigate` prop does the same). */
export function navigate(...args: Parameters<StackApp['navigate']>): void {
  if (!activeApp) throw new Error('navigate(): no RouterStack is running');
  activeApp.navigate(...args);
}

/** The stack, drawn in the root page's stack outlet. */
type StackOutlet = {
  readonly name: string;
  readonly view: (provided: CapabilityImplementations) => JSX.Element;
};

type NodeProps = {
  readonly provided: CapabilityImplementations;
  readonly resolvePage: (component: unknown) => NshPageModule | undefined;
  readonly deferredFallback?: (state: 'pending' | 'failed') => JSX.Element;
};

/** `value` as text, for comparing what a page was made from. */
function contentOf(value: unknown): string {
  try {
    return JSON.stringify(value) ?? 'undefined';
  } catch {
    return String(value);
  }
}

/**
 * What a node's view is made from. The stack app makes new nodes at every
 * commit; the view is made again only when this changes (another page, its
 * placeholder, its params, query or loader data, a deferred outlet's state),
 * not when what is in the page's outlets does.
 */
function identityOf(node: StackNode | null): string {
  if (!node) return 'none';
  if (node.kind === 'deferred') return `deferred:${node.key}:${node.state}`;
  const props = node.props;
  return `page:${node.key}:${node.placeholder}:${
    props
      ? `${contentOf(props.params)}:${contentOf(props.query)}:${contentOf(props.loaderData)}`
      : 'none'
  }`;
}

/**
 * A node drawn in place: its view stays while its identity holds, and its
 * outlets follow the node (NSH components run once, so a node read as a
 * plain value would be drawn only as it first was).
 */
function NodeView(
  props: NodeProps & {
    readonly node: () => StackNode | null;
    /** Keeps the last node drawn once there is none (`NshOutlet.retain`). */
    readonly retain?: boolean;
    /** A level's making (`StackLevel.instance`): made again, drawn again. */
    readonly instance?: () => number;
  },
): JSX.Element {
  let last: StackNode | null = null;
  const current = (): StackNode | null => {
    const node = props.node();
    if (node) last = node;
    return node ?? (props.retain ? last : null);
  };
  const identity = computed(
    () => `${props.instance?.() ?? ''}:${identityOf(current())}`,
  );
  const passed: NodeProps = {
    provided: props.provided,
    resolvePage: props.resolvePage,
    ...(props.deferredFallback
      ? { deferredFallback: props.deferredFallback }
      : {}),
  };
  return (
    <View style={{ flex: 1 }}>
      {() => {
        identity();
        const node = untracked(current);
        if (!node) return <View />;
        if (node.kind === 'deferred') {
          if (node.state !== 'ready')
            return props.deferredFallback?.(node.state) ?? <View />;
          return (
            <NodeView
              {...passed}
              node={() => {
                const now = current();
                return now?.kind === 'deferred' ? now.child : null;
              }}
            />
          );
        }
        return (
          <PageView
            {...passed}
            node={node}
            live={() => {
              const now = current();
              return now?.kind === 'page' ? now : node;
            }}
          />
        );
      }}
    </View>
  );
}

function PageView(
  props: NodeProps & {
    readonly node: StackPageNode;
    /** The page's node now (its outlets change under it); `node` when absent. */
    readonly live?: () => StackPageNode;
    /** The root page's stack outlet: the levels' `NavStack`. */
    readonly stack?: StackOutlet;
  },
): JSX.Element {
  const { node } = props;
  const page = props.resolvePage(node.component);
  if (!page) throw new Error(`No NSH page for ${node.pattern}`);
  if (node.placeholder) return page.skeleton?.() ?? <View />;
  const pageProps = node.props;
  if (!pageProps) return <View />;
  const live = props.live ?? (() => node);
  const outlets = new Map<string, NshOutlet>();
  const getOutlet = (name = 'main'): NshOutlet => {
    const known = outlets.get(name);
    if (known) return known;
    const stack = props.stack;
    if (stack && name === stack.name) {
      const stackOutlet: NshOutlet = (outletProps) =>
        stack.view({ ...props.provided, ...outletProps.capabilities });
      outlets.set(name, stackOutlet);
      return stackOutlet;
    }
    const outlet: NshOutlet = (outletProps) => (
      <NodeView
        node={() => live().outlets[name] ?? null}
        {...(outletProps.retain ? { retain: true } : {})}
        // A parent's outlet capabilities add to what reached the parent.
        provided={{ ...props.provided, ...outletProps.capabilities }}
        resolvePage={props.resolvePage}
        {...(props.deferredFallback
          ? { deferredFallback: props.deferredFallback }
          : {})}
      />
    );
    outlets.set(name, outlet);
    return outlet;
  };
  const Page = page.default;
  const view = () => (
    <Page
      {...pageProps}
      capabilities={node.capabilities(props.provided)}
      getOutlet={getOutlet}
      outletFilled={(name = 'main') => (live().outlets[name] ?? null) !== null}
    />
  );
  const ErrorView = page.errorBoundary;
  return ErrorView ? (
    <ErrorBoundary
      fallback={(error, reset) => <ErrorView error={error} reset={reset} />}
    >
      {view()}
    </ErrorBoundary>
  ) : (
    view()
  );
}

/**
 * The app: the root page (the shell), drawn once, with the location's levels
 * in a `NavStack` in its stack outlet (`main`). `resolvePage` gives the page
 * module of a route's presentation (the app's screens, loaded before it
 * starts); `level` wraps each level's page (a host's header options).
 */
export function RouterStack(props: {
  readonly app: StackApp;
  readonly resolvePage: (component: unknown) => NshPageModule | undefined;
  /** Startup capabilities: the app's services, as the web's root provides them. */
  readonly capabilities?: CapabilityImplementations;
  readonly deferredFallback?: (state: 'pending' | 'failed') => JSX.Element;
  /**
   * Wraps each level's page; `view()` makes the page, inside the wrapper (so
   * what the wrapper provides, a context, reaches it).
   */
  readonly level?: (
    level: () => StackLevel,
    view: () => JSX.Element,
  ) => JSX.Element;
  /** The root page's outlet that holds the stack. */
  readonly stackOutlet?: string;
  readonly testID?: string;
}): JSX.Element {
  const { app } = props;
  activeApp = app;
  cleanup(() => {
    if (activeApp === app) activeApp = undefined;
  });
  const levels = new Map<string, Signal<StackLevel>>();
  const sync = () => {
    for (const level of app.levels()) {
      const known = levels.get(level.key);
      if (!known) levels.set(level.key, signal(level));
      else if (untracked(known) !== level) known.set(level);
    }
  };
  sync();
  const keys = () => app.levels().map((level) => level.key);
  const stack = createNavStack(keys());
  cleanup(
    app.subscribe((change) => {
      sync();
      const next = keys();
      const shown = untracked(stack.routes);
      if (change === 'update') return;
      // One level over the top: pushed (animated); else the stack becomes
      // the levels, keeping the pages that stay.
      if (
        change === 'push' &&
        next.length === shown.length + 1 &&
        next.slice(0, -1).every((key, index) => key === shown[index])
      ) {
        const top = next[next.length - 1];
        if (top !== undefined) stack.push(top);
      } else stack.setRoutes(next);
    }),
  );
  // A native back (a swipe, the back button) left a level: the router goes
  // up. Refused (a lock), the level comes back.
  effect(() => {
    const shown = stack.routes();
    untracked(() => {
      const current = keys();
      if (shown.length >= current.length) return;
      if (!app.up()) stack.setRoutes(current);
    });
  });
  cleanup(app.start());

  const fallback = props.deferredFallback
    ? { deferredFallback: props.deferredFallback }
    : {};
  const navStack = (provided: CapabilityImplementations) => (
    <NavStack
      state={stack}
      style={{ flex: 1 }}
      {...(props.testID ? { testID: props.testID } : {})}
    >
      {(key) => {
        const level = levels.get(key);
        if (!level) return <View />;
        // The level's node as it is now: its page is drawn again when the
        // page itself changes (its commit, a deferred outlet resolving), and
        // its outlets in place when only they do (`NodeView`).
        const view = () => (
          <NodeView
            node={() => level().node}
            instance={() => level().instance}
            provided={provided}
            resolvePage={props.resolvePage}
            {...fallback}
          />
        );
        return props.level ? props.level(level, view) : view();
      }}
    </NavStack>
  );
  const provided = props.capabilities ?? {};
  const mount = app.mount();
  if (!mount) return navStack(provided);
  return (
    <PageView
      node={mount}
      provided={provided}
      resolvePage={props.resolvePage}
      stack={{ name: props.stackOutlet ?? 'main', view: navStack }}
      {...fallback}
    />
  );
}
