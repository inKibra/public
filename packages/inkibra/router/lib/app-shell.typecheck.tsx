import type { AnyApiRoute } from './api-route';
import type {
  ClientApiRouteImplementations,
  ServerApiRouteImplementations,
} from './app-route';
import {
  type AppRouteNode,
  createAppRouteTree,
  type RoutePlaceholderComponent,
} from './app-routes';
import type { HydrateOptions } from './app-shell-client';
import type { RunServerSideRenderOptions } from './app-shell-server';
import type { StartupCapabilities } from './app-shell-shared';
import { createCapabilityDefinition } from './capability';
import type { PreparedAppConfig } from './create-app';
import type { LocationSource } from './location-source';
import { renderMatchTree, type RenderPhase } from './render';
import { matchAppRoute } from './route-matcher';
import { strategy } from './strategy';

type TestApiRoutes = {
  readonly foo: typeof fooRoute;
  readonly bar: typeof barRoute;
};

declare const fooRoute: AnyApiRoute;
declare const barRoute: AnyApiRoute;

type TestTree = AppRouteNode<
  Record<string, never>,
  Record<string, never>,
  {
    readonly component: typeof TypecheckRoutePage;
    readonly apiRoutes: TestApiRoutes;
  },
  Record<string, never>
>;

type TestRunContext = { readonly requestId: string };
declare const clientHandlers: ClientApiRouteImplementations<TestApiRoutes>;
declare const serverHandlers: ServerApiRouteImplementations<
  TestApiRoutes,
  TestRunContext
>;

declare const preparedApp: PreparedAppConfig<Record<string, never>, TestTree>;
declare const source: LocationSource;
const clientFooHandler = clientHandlers.foo;
const clientBarHandler = clientHandlers.bar;
const serverFooHandler = serverHandlers.foo;
const serverBarHandler = serverHandlers.bar;

const completeHydrateOptions: HydrateOptions<
  Record<string, never>,
  TestTree
> = {
  preparedApp,
  source,
  apiImplementations: {
    foo: clientFooHandler,
    bar: clientBarHandler,
  },
};
void completeHydrateOptions;

const completeServerOptions: RunServerSideRenderOptions<
  Record<string, never>,
  TestTree,
  TestRunContext
> = {
  preparedApp,
  mountPath: '/',
  hydration: 'static',
  source,
  apiImplementations: {
    foo: serverFooHandler,
    bar: serverBarHandler,
  },
  createApiRunContext: () => ({ requestId: 'request-1' }),
  mountPointId: 'app-root',
};
void completeServerOptions;

const missingHydrateOptions: HydrateOptions<Record<string, never>, TestTree> = {
  preparedApp,
  source,
  // @ts-expect-error missing required route implementation "bar"
  apiImplementations: {
    foo: clientFooHandler,
  },
};
void missingHydrateOptions;

const missingServerOptions: RunServerSideRenderOptions<
  Record<string, never>,
  TestTree,
  TestRunContext
> = {
  preparedApp,
  mountPath: '/',
  hydration: 'static',
  source,
  // @ts-expect-error missing required route implementation "bar"
  apiImplementations: {
    foo: serverFooHandler,
  },
  createApiRunContext: () => ({ requestId: 'request-1' }),
  mountPointId: 'app-root',
};
void missingServerOptions;

const extraHydrateOptions: HydrateOptions<Record<string, never>, TestTree> = {
  preparedApp,
  source,
  apiImplementations: {
    foo: clientFooHandler,
    bar: clientBarHandler,
    // @ts-expect-error unexpected route implementation "baz"
    baz: clientFooHandler,
  },
};
void extraHydrateOptions;

const startupCapability = createCapabilityDefinition<
  { message: string },
  boolean
>('test.startup');
const liveActivityControllerCapability = createCapabilityDefinition<
  { activityId: string },
  { stopped: boolean }
>('test.liveActivityController');

const startupRoutes = createAppRouteTree({})
  .page({ component: () => null })
  .outlets((o) => ({
    main: o
      .outlet('main', {
        providesCapabilities: {
          liveActivityControllerCapability,
          startupCapability,
        },
      })
      .segments((s) => ({
        child: s.leaf('child').page({ component: () => null }),
        parent: s
          .segment('parent')
          .page({ component: () => null })
          .outlets((parentOutlets) => ({
            detail: parentOutlets
              .outlet('detail')
              .segments((detailSegments) => ({
                child: detailSegments
                  .leaf('child')
                  .page({ component: () => null }),
              })),
          })),
      })),
  }));

function TypecheckRoutePage(): null {
  return null;
}

const validPlaceholderRoutes = createAppRouteTree({})
  .page({
    component: TypecheckRoutePage,
    skeleton: TypecheckRoutePage,
  })
  .outlets(() => ({}));
void validPlaceholderRoutes;
// @ts-expect-error a props-requiring placeholder cannot satisfy the route slot
const placeholderRequiresProps: RoutePlaceholderComponent =
  PlaceholderNeedsProps;
void placeholderRequiresProps;

function PlaceholderNeedsProps(props: { readonly label: string }) {
  return props.label;
}
const strategyPlaceholder = strategy.sync(async () => ({
  default: TypecheckRoutePage,
}));
const propsPlaceholderRoutes = createAppRouteTree({})
  .page({
    component: TypecheckRoutePage,
    // @ts-expect-error placeholders are synchronous zero-prop components
    skeleton: PlaceholderNeedsProps,
  })
  .outlets(() => ({}));
void propsPlaceholderRoutes;
const strategyPlaceholderRoutes = createAppRouteTree({})
  .page({
    component: TypecheckRoutePage,
    // @ts-expect-error strategy references are not synchronously renderable placeholders
    skeleton: strategyPlaceholder,
  })
  .outlets(() => ({}));
void strategyPlaceholderRoutes;
declare const pendingPhase: RenderPhase<typeof startupRoutes>;
if (pendingPhase.kind === 'pending') {
  // @ts-expect-error pending rendering cannot access loader data
  void pendingPhase.loaderData;
  void pendingPhase.incoming;
  void pendingPhase.committed.loaderData;
}

declare const startupPreparedApp: PreparedAppConfig<
  Record<string, never>,
  typeof startupRoutes
>;
const emptyStartupCapabilities = {} satisfies StartupCapabilities<
  typeof startupRoutes
>;
void emptyStartupCapabilities;

const oneKeyStartupCapabilities = {
  startupCapability: ({ message }) => message.length > 0,
} satisfies StartupCapabilities<typeof startupRoutes>;
void oneKeyStartupCapabilities;

const wrongStartupParamCapabilities = {
  // @ts-expect-error startup capability implementation params must match the route-tree capability definition
  startupCapability: ({ other }: { other: string }) => other.length > 0,
} satisfies StartupCapabilities<typeof startupRoutes>;
void wrongStartupParamCapabilities;

const extraStartupCapabilitySubset = {
  startupCapability: ({ message }) => message.length > 0,
  // @ts-expect-error startup capability keys must come from declared route-tree capabilities
  missingCapability: () => true,
} satisfies StartupCapabilities<typeof startupRoutes>;
void extraStartupCapabilitySubset;

const undefinedResultStartupCapabilities = {
  // @ts-expect-error concrete startup capabilities must preserve the declared result type
  liveActivityControllerCapability: () => undefined,
} satisfies StartupCapabilities<typeof startupRoutes>;
void undefinedResultStartupCapabilities;
const wrongStartupResultCapabilities = {
  // @ts-expect-error startup capability implementation results must match the route-tree capability definition
  startupCapability: () => 'not-boolean',
} satisfies StartupCapabilities<typeof startupRoutes>;
void wrongStartupResultCapabilities;

const partialStartupCapabilities = {
  liveActivityControllerCapability: ({ activityId }) => ({
    stopped: activityId.length > 0,
  }),
} satisfies StartupCapabilities<typeof startupRoutes>;
void partialStartupCapabilities;

const validStartupHydrateOptions: HydrateOptions<
  Record<string, never>,
  typeof startupRoutes
> = {
  preparedApp: startupPreparedApp,
  source,
  apiImplementations: {},
  startupCapabilities: {
    startupCapability: ({ message }) => message.length > 0,
  },
};
void validStartupHydrateOptions;

const wrongStartupParamHydrateOptions: HydrateOptions<
  Record<string, never>,
  typeof startupRoutes
> = {
  preparedApp: startupPreparedApp,
  source,
  apiImplementations: {},
  startupCapabilities: {
    // @ts-expect-error startup capability implementation params must match the route-tree capability definition
    startupCapability: ({ other }: { other: string }) => other.length > 0,
  },
};
void wrongStartupParamHydrateOptions;

const extraStartupCapabilityHydrateOptions: HydrateOptions<
  Record<string, never>,
  typeof startupRoutes
> = {
  preparedApp: startupPreparedApp,
  source,
  apiImplementations: {},
  startupCapabilities: {
    startupCapability: ({ message }) => message.length > 0,
    // @ts-expect-error startup capability keys must come from declared route-tree capabilities
    missingCapability: () => true,
  },
};
void extraStartupCapabilityHydrateOptions;

const wrongStartupResultHydrateOptions: HydrateOptions<
  Record<string, never>,
  typeof startupRoutes
> = {
  preparedApp: startupPreparedApp,
  source,
  apiImplementations: {},
  startupCapabilities: {
    // @ts-expect-error app-shell startup capabilities reject wrong implementation results before render
    startupCapability: () => 'not-boolean',
  },
};
void wrongStartupResultHydrateOptions;

const renderMatch = matchAppRoute(
  startupRoutes,
  new URL('https://example.com/parent/child'),
);

void renderMatchTree<typeof startupRoutes>(
  { kind: 'committed', match: renderMatch, loaderData: {} },
  'startup-render-typecheck',
  startupRoutes.$paths,
  () => undefined,
  new Map(),
  '/parent/child',
  {},
  {},
  {},
  {},
  undefined,
  '',
  undefined,
  {
    startupCapability: ({ message }) => message.length > 0,
  },
  { mode: 'ssr' },
);

void renderMatchTree<typeof startupRoutes>(
  { kind: 'committed', match: renderMatch, loaderData: {} },
  'startup-render-typecheck',
  startupRoutes.$paths,
  () => undefined,
  new Map(),
  '/parent/child',
  {},
  {},
  {},
  {},
  undefined,
  '',
  undefined,
  {
    // @ts-expect-error render startup capabilities reject wrong params before slot creation
    startupCapability: ({ other }: { other: string }) => other.length > 0,
  },
  { mode: 'ssr' },
);

void renderMatchTree<typeof startupRoutes>(
  { kind: 'committed', match: renderMatch, loaderData: {} },
  'startup-render-typecheck',
  startupRoutes.$paths,
  () => undefined,
  new Map(),
  '/parent/child',
  {},
  {},
  {},
  {},
  undefined,
  '',
  undefined,
  {
    // @ts-expect-error render startup capabilities reject wrong results before slot creation
    liveActivityControllerCapability: () => ({ missing: true }),
  },
  { mode: 'ssr' },
);

void renderMatchTree<typeof startupRoutes>(
  { kind: 'committed', match: renderMatch, loaderData: {} },
  'startup-render-typecheck',
  startupRoutes.$paths,
  () => undefined,
  new Map(),
  '/parent/child',
  {},
  {},
  {},
  {},
  undefined,
  '',
  undefined,
  {
    // @ts-expect-error render startup capability keys must come from declared route-tree capabilities
    missingCapability: () => true,
  },
  { mode: 'ssr' },
);
