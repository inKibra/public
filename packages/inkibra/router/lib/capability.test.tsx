import { afterEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import type { ComponentType } from 'react';
import { act, useState } from 'react';
import { createRoot, hydrateRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import { createAppRoute, createPathTree } from './app-route';
import { createAppRouteTree } from './app-routes';
import type { StartupCapabilities } from './app-shell-shared';
import {
  type CapabilityImplementation,
  type CapabilitySlot,
  CapabilityUnavailableError,
  createCapabilityDefinition,
  createCapabilitySlot,
  createClientCapabilityProvider,
  requireCapability,
} from './capability';
import {
  CapabilityBoundary,
  useCapabilityCallback,
  useCapabilityValue,
  useLayoutCapabilityValue,
} from './capability-react';
import { lintCapabilityUsage } from './capability-lint';
import type { DeferredRuntime } from './deferred-runtime';
import { createSegmentSource } from './location-source';
import { renderMatchTree } from './render';
import { type MatchResult, matchAppRoute } from './route-matcher';
import { type RouteEntry, Router, RouterProvider } from './router';
import { preloadComponent, strategy } from './strategy';

const showToast = createCapabilityDefinition<{ message: string }, void>(
  'showToast',
);
const openModal = createCapabilityDefinition<{ id: string }, void>('openModal');
const liveActivityController = createCapabilityDefinition<
  { activityId: string },
  { stopped: boolean }
>('liveActivityController');

const expectedLiveActivityResult = { stopped: true };
const expectedLiveActivityImplementation: CapabilityImplementation<
  { activityId: string },
  { stopped: boolean }
> = () => expectedLiveActivityResult;

type RuntimeOutletCapabilities = {
  readonly showToast?: CapabilityImplementation<{ message: string }, void>;
  readonly openModal?: CapabilityImplementation<{ id: string }, void>;
  readonly liveActivityController?: CapabilityImplementation<
    { activityId: string },
    { stopped: boolean }
  >;
};

type RuntimeProps = {
  readonly capabilities: {
    readonly showToast: CapabilitySlot<unknown, unknown>;
    readonly openModal: CapabilitySlot<unknown, unknown>;
    readonly liveActivityController: CapabilitySlot<unknown, unknown>;
  };
  readonly getOutlet: (name: string) => ComponentType<{
    readonly capabilities?: RuntimeOutletCapabilities;
  }>;
};

let startupConstructed = 0;
let startupExecuted = 0;
let parentConstructed = 0;
let parentExecuted = 0;

function makeStartupCapability(): CapabilityImplementation<
  { message: string },
  void
> {
  startupConstructed += 1;
  return () => {
    startupExecuted += 1;
  };
}
function makeRuntimeStartupCapability(): CapabilityImplementation<
  { message: string },
  void
> {
  startupConstructed += 1;
  return () => {
    startupExecuted += 1;
  };
}

function makeParentCapability(): CapabilityImplementation<
  { id: string },
  void
> {
  parentConstructed += 1;
  return () => {
    parentExecuted += 1;
  };
}

function setClientRuntime(enabled: boolean) {
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: enabled
      ? { location: { pathname: '/', search: '', hash: '' } }
      : undefined,
  });
}

function makeRenderAuthority(appName: string):
  | {
      readonly mode: 'ssr';
      readonly deferredRuntime?: undefined;
    }
  | {
      readonly mode: 'client';
      readonly deferredRuntime: DeferredRuntime<
        Record<string, never>,
        Record<string, never>
      >;
    } {
  if (typeof window === 'undefined') {
    return { mode: 'ssr' };
  }
  const deferredRuntime: DeferredRuntime<
    Record<string, never>,
    Record<string, never>
  > = {
    appName,
    contextCodecs: {},
    apiImplementations: {},
  };
  return { mode: 'client', deferredRuntime };
}

afterEach(async () => {
  await GlobalRegistrator.unregister().catch(() => undefined);
});

function RootPage(props: RuntimeProps) {
  const Outlet = props.getOutlet('main');
  const capabilities = createClientCapabilityProvider<{
    readonly showToast: typeof showToast;
  }>({
    showToast: makeStartupCapability,
  });
  return <Outlet capabilities={capabilities} />;
}

function PublicRootPage(props: RuntimeProps) {
  const Outlet = props.getOutlet('main');
  const capabilities = createClientCapabilityProvider<{
    readonly showToast: typeof showToast;
  }>({
    showToast: makeStartupCapability,
  });
  return <Outlet capabilities={capabilities} />;
}

function StartupOnlyRootPage(props: RuntimeProps) {
  const Outlet = props.getOutlet('main');
  return <Outlet />;
}

function RootCapabilityProbePage(props: RuntimeProps) {
  return (
    <span>
      {props.capabilities.showToast.available
        ? 'root has startup'
        : 'root missing startup'}
    </span>
  );
}

function ChildPage(props: RuntimeProps) {
  return (
    <CapabilityBoundary
      capability={props.capabilities.showToast}
      fallback={<span>startup missing</span>}
    >
      <button
        type="button"
        onClick={() =>
          requireCapability(props.capabilities.showToast)({ message: 'ok' })
        }
      >
        use startup
      </button>
    </CapabilityBoundary>
  );
}
function StartupOmissionProbePage(props: RuntimeProps) {
  if (!props.capabilities.liveActivityController.available) {
    return <span>live activity unavailable</span>;
  }
  const implementation = requireCapability(
    props.capabilities.liveActivityController,
  );
  const result = implementation({ activityId: 'exact-startup' });
  return (
    <span>
      {implementation === expectedLiveActivityImplementation &&
      result === expectedLiveActivityResult
        ? 'live activity exact implementation'
        : 'live activity implementation changed'}
    </span>
  );
}

function ParentPage(props: RuntimeProps) {
  const Outlet = props.getOutlet('detail');
  const capabilities:
    Record<string, CapabilityImplementation<never, unknown>> | undefined =
    typeof window === 'undefined'
      ? undefined
      : { openModal: makeParentCapability() };
  return <Outlet capabilities={capabilities} />;
}

function StaticParentPage(props: RuntimeProps) {
  const Outlet = props.getOutlet('detail');
  const capabilities:
    Record<string, CapabilityImplementation<never, unknown>> | undefined =
    typeof window === 'undefined'
      ? undefined
      : { openModal: makeParentCapability() };
  return (
    <section>
      static parent
      <Outlet capabilities={capabilities} />
    </section>
  );
}

function NestedPage(props: RuntimeProps) {
  return (
    <CapabilityBoundary
      capabilities={[
        props.capabilities.showToast,
        props.capabilities.openModal,
      ]}
      fallback={<span>nested missing</span>}
    >
      <button
        type="button"
        onClick={() => {
          void requireCapability(props.capabilities.showToast)({
            message: 'nested',
          });
          void requireCapability(props.capabilities.openModal)({ id: 'modal' });
        }}
      >
        use nested
      </button>
    </CapabilityBoundary>
  );
}

const appRoutes = createAppRouteTree({})
  .page({ component: RootPage })
  .outlets((o) => ({
    main: o
      .outlet('main', { providesCapabilities: { showToast } })
      .segments((s) => ({
        child: s.leaf('child').page({ component: ChildPage }),
        parent: s
          .segment('parent')
          .page({ component: ParentPage })
          .outlets((o) => ({
            detail: o
              .outlet('detail', { providesCapabilities: { openModal } })
              .segments((s) => ({
                detail: s.leaf('detail').page({ component: NestedPage }),
              })),
          })),
      })),
  }));

const startupOnlyRoutes = createAppRouteTree({})
  .page({ component: StartupOnlyRootPage })
  .outlets((o) => ({
    main: o
      .outlet('main', {
        providesCapabilities: { liveActivityController, showToast },
      })
      .segments((s) => ({
        child: s.leaf('child').page({ component: ChildPage }),
        omission: s
          .leaf('omission')
          .page({ component: StartupOmissionProbePage }),
      })),
  }));

const rootCapabilityProbeRoutes = createAppRouteTree({})
  .page({ component: RootCapabilityProbePage })
  .outlets((o) => ({
    main: o
      .outlet('main', { providesCapabilities: { showToast } })
      .segments((s) => ({
        child: s.leaf('child').page({ component: ChildPage }),
      })),
  }));

const publicRouterRootPath = createPathTree({
  outlets: { main: { capabilities: { showToast } } },
});
const publicRouterChildPath = publicRouterRootPath
  .outlet('main')
  .addSegment('child');
const publicRouterParentPath = publicRouterRootPath
  .outlet('main')
  .addSegment('parent', {
    outlets: { detail: { capabilities: { openModal } } },
  });
const publicRouterNestedPath = publicRouterParentPath
  .outlet('detail')
  .addSegment('detail');

const publicRouterRootRoute = createAppRoute({
  name: 'capabilityPublicRoot',
  path: publicRouterRootPath,
  component: PublicRootPage,
});
const publicRouterChildRoute = createAppRoute({
  name: 'capabilityPublicChild',
  path: publicRouterChildPath,
  requestsCapabilities: [showToast] as const,
  component: ChildPage,
});
const publicRouterParentRoute = createAppRoute({
  name: 'capabilityPublicParent',
  path: publicRouterParentPath,
  requestsCapabilities: [showToast] as const,
  component: ParentPage,
});
const publicRouterNestedRoute = createAppRoute({
  name: 'capabilityPublicNested',
  path: publicRouterNestedPath,
  requestsCapabilities: [showToast, openModal] as const,
  component: NestedPage,
});

const publicRouterEntries: RouteEntry[] = [
  {
    appRoute: publicRouterRootRoute,
    component: PublicRootPage,
  },
  {
    appRoute: publicRouterChildRoute,
    component: ChildPage,
  },
  {
    appRoute: publicRouterParentRoute,
    component: ParentPage,
  },
  {
    appRoute: publicRouterNestedRoute,
    component: NestedPage,
  },
];

function renderPublicRouterPath(path: string) {
  return renderToString(
    <RouterProvider
      source={createSegmentSource(path)}
      apiImplementations={{}}
      eventStreamImplementations={{}}
      readContext={() => undefined}
      appName="capability-public-router-test"
      codecRegistry={{}}
    >
      <Router routes={publicRouterEntries} />
    </RouterProvider>,
  );
}

async function renderPublicRouterPathOnClient(path: string) {
  const element = (
    <RouterProvider
      source={createSegmentSource(path)}
      apiImplementations={{}}
      eventStreamImplementations={{}}
      readContext={() => undefined}
      appName="capability-public-router-test"
      codecRegistry={{}}
    >
      <Router routes={publicRouterEntries} />
    </RouterProvider>
  );

  GlobalRegistrator.register();
  document.body.innerHTML = '<div id="root"></div>';
  const rootElement = document.getElementById('root');
  if (!rootElement) throw new Error('Missing render root');

  let root: Root | undefined;
  await act(async () => {
    root = createRoot(rootElement);
    root.render(element);
    await Promise.resolve();
  });

  for (let attempt = 0; attempt < 10; attempt += 1) {
    if (document.body.textContent?.includes('use ')) break;
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  }

  const textContent = document.body.textContent ?? '';
  await act(async () => {
    root?.unmount();
  });
  return textContent;
}

function renderPath(path: string) {
  const match = matchAppRoute(appRoutes, new URL(`https://example.com${path}`));
  return renderMatchTree<typeof appRoutes>(
    { kind: 'committed', match, loaderData: {} },
    'capability-test',
    appRoutes.$paths,
    () => undefined,
    new Map(),
    path,
    {},
    {},
    {},
    {},
    undefined,
    '',
    undefined,
    {},
    makeRenderAuthority('capability-test'),
  ).element;
}

function renderPathWithStartupCapabilities(
  path: string,
  startupCapabilities: StartupCapabilities<typeof startupOnlyRoutes> = {
    showToast: makeStartupCapability(),
  },
) {
  const match = matchAppRoute(
    startupOnlyRoutes,
    new URL(`https://example.com${path}`),
  );
  return renderMatchTree<typeof startupOnlyRoutes>(
    { kind: 'committed', match, loaderData: {} },
    'capability-startup-test',
    startupOnlyRoutes.$paths,
    () => undefined,
    new Map(),
    path,
    {},
    {},
    {},
    {},
    undefined,
    '',
    undefined,
    startupCapabilities,
    makeRenderAuthority('capability-startup-test'),
  ).element;
}

function renderRootlessPathWithStartupCapabilities(path: string) {
  const match = matchAppRoute(
    startupOnlyRoutes,
    new URL(`https://example.com${path}`),
  );
  const rootlessMatch = {
    root: null,
    outlets: match.outlets,
    routeShape: match.routeShape,
  } satisfies MatchResult<typeof startupOnlyRoutes>;

  return renderMatchTree<typeof startupOnlyRoutes>(
    { kind: 'committed', match: rootlessMatch, loaderData: {} },
    'capability-rootless-startup-test',
    startupOnlyRoutes.$paths,
    () => undefined,
    new Map(),
    path,
    {},
    {},
    {},
    {},
    undefined,
    '',
    undefined,
    {
      showToast: makeRuntimeStartupCapability(),
    },
    makeRenderAuthority('capability-rootless-startup-test'),
  ).element;
}

function renderRootCapabilityProbeWithStartupCapabilities(path: string) {
  const match = matchAppRoute(
    rootCapabilityProbeRoutes,
    new URL(`https://example.com${path}`),
  );
  return renderMatchTree<typeof rootCapabilityProbeRoutes>(
    { kind: 'committed', match, loaderData: {} },
    'capability-root-probe-test',
    rootCapabilityProbeRoutes.$paths,
    () => undefined,
    new Map(),
    path,
    {},
    {},
    {},
    {},
    undefined,
    '',
    undefined,
    {
      showToast: makeRuntimeStartupCapability(),
    },
    makeRenderAuthority('capability-root-probe-test'),
  ).element;
}

describe('capability slots', () => {
  test('requireCapability returns implementation and throws typed error when unavailable', () => {
    const implementation = () => undefined;
    expect(
      requireCapability(createCapabilitySlot(showToast, implementation)),
    ).toBe(implementation);
    expect(() => requireCapability(createCapabilitySlot(showToast))).toThrow(
      CapabilityUnavailableError,
    );
  });

  test('CapabilityBoundary supports single and multiple slots without exposing implementations', () => {
    const first = createCapabilitySlot(showToast, () => undefined);
    const second = createCapabilitySlot(openModal, () => undefined);
    const missing = createCapabilitySlot(openModal);

    expect(
      renderToString(
        <CapabilityBoundary capability={first} fallback="missing">
          ready
        </CapabilityBoundary>,
      ),
    ).toContain('ready');
    expect(
      renderToString(
        <CapabilityBoundary capability={missing} fallback="missing">
          ready
        </CapabilityBoundary>,
      ),
    ).toContain('missing');
    expect(
      renderToString(
        <CapabilityBoundary capabilities={[first, second]} fallback="missing">
          ready
        </CapabilityBoundary>,
      ),
    ).toContain('ready');
    expect(
      renderToString(
        <CapabilityBoundary capabilities={[first, missing]} fallback="missing">
          ready
        </CapabilityBoundary>,
      ),
    ).toContain('missing');
  });

  test('rootless SSR omits startup capability implementations', () => {
    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(
      renderRootlessPathWithStartupCapabilities('/child'),
    );

    expect(html).toContain('startup missing');
    expect(html).not.toContain('use startup');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('root layout receives declared capability slots when no outlet branch matches', () => {
    setClientRuntime(true);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(
      renderRootCapabilityProbeWithStartupCapabilities('/missing'),
    );

    expect(html).toContain('root has startup');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('root layout capability slots remain empty during SSR', () => {
    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(
      renderRootCapabilityProbeWithStartupCapabilities('/missing'),
    );

    expect(html).toContain('root missing startup');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('SSR omits capability implementations and renders fallback without constructing or executing client/native capabilities', () => {
    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(renderPath('/child'));

    expect(html).toContain('startup missing');
    expect(html).not.toContain('use startup');
    expect(startupConstructed).toBe(0);
    expect(startupExecuted).toBe(0);
  });

  test('exported Router SSR omits parent outlet capability implementations even when providers pass them', () => {
    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderPublicRouterPath('/child');

    expect(html).toContain('startup missing');
    expect(html).not.toContain('use startup');
    expect(startupConstructed).toBe(0);
    expect(startupExecuted).toBe(0);
  });

  test('exported Router client app-startup provider path reaches requested child page', async () => {
    startupConstructed = 0;
    startupExecuted = 0;

    const textContent = await renderPublicRouterPathOnClient('/child');

    expect(textContent).toContain('use startup');
    expect(startupConstructed).toBeGreaterThan(0);
    expect(startupExecuted).toBe(0);
  });

  test('exported Router client parent-outlet provider path reaches requested nested page', async () => {
    startupConstructed = 0;
    startupExecuted = 0;
    parentConstructed = 0;
    parentExecuted = 0;

    const textContent = await renderPublicRouterPathOnClient('/parent/detail');

    expect(textContent).toContain('use nested');
    expect(startupConstructed).toBeGreaterThan(0);
    expect(startupExecuted).toBe(0);
    expect(parentConstructed).toBeGreaterThan(0);
    expect(parentExecuted).toBe(0);
  });

  test('client app-startup provider path reaches requested child page', () => {
    setClientRuntime(true);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(renderPath('/child'));

    expect(html).toContain('use startup');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('router startup capabilities reach child page without root custom props', () => {
    setClientRuntime(true);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(renderPathWithStartupCapabilities('/child'));

    expect(html).toContain('use startup');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('declared startup capability slots preserve omitted and exact implementations', () => {
    setClientRuntime(true);
    startupConstructed = 0;
    startupExecuted = 0;

    const omittedHtml = renderToString(
      renderPathWithStartupCapabilities('/omission', {
        showToast: makeStartupCapability(),
      }),
    );
    const availableHtml = renderToString(
      renderPathWithStartupCapabilities('/omission', {
        liveActivityController: expectedLiveActivityImplementation,
        showToast: makeStartupCapability(),
      }),
    );

    expect(omittedHtml).toContain('live activity unavailable');
    expect(availableHtml).toContain('live activity exact implementation');
    expect(availableHtml).not.toContain('live activity implementation changed');
    expect(startupConstructed).toBe(2);
    expect(startupExecuted).toBe(0);
  });

  test('router startup capabilities are omitted during SSR even when passed', () => {
    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;

    const html = renderToString(renderPathWithStartupCapabilities('/child'));

    expect(html).toContain('startup missing');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
  });

  test('static parent client portal path preserves registered outlet capabilities', async () => {
    const staticParentComponent = strategy.static(async () => ({
      default: StaticParentPage,
    }));
    await preloadComponent(staticParentComponent);

    const rootPath = createPathTree({
      outlets: { main: { capabilities: { showToast } } },
    });
    const staticParentPath = rootPath.outlet('main').addSegment('static', {
      outlets: { detail: { capabilities: { openModal } } },
    });
    const nestedPath = staticParentPath.outlet('detail').addSegment('detail');
    const rootRoute = createAppRoute({
      name: 'staticCapabilityRoot',
      path: rootPath,
      component: PublicRootPage,
    });
    const staticParentRoute = createAppRoute({
      name: 'staticCapabilityParent',
      path: staticParentPath,
      requestsCapabilities: [showToast] as const,
      component: StaticParentPage,
    });
    const nestedRoute = createAppRoute({
      name: 'staticCapabilityNested',
      path: nestedPath,
      requestsCapabilities: [showToast, openModal] as const,
      component: NestedPage,
    });
    const routes: RouteEntry[] = [
      { appRoute: rootRoute, component: PublicRootPage },
      { appRoute: staticParentRoute, component: staticParentComponent },
      { appRoute: nestedRoute, component: NestedPage },
    ];
    const element = (
      <RouterProvider
        source={createSegmentSource('/static/detail')}
        apiImplementations={{}}
        eventStreamImplementations={{}}
        readContext={() => undefined}
        appName="capability-static-router-test"
        codecRegistry={{}}
      >
        <Router routes={routes} />
      </RouterProvider>
    );

    setClientRuntime(false);
    startupConstructed = 0;
    startupExecuted = 0;
    parentConstructed = 0;
    parentExecuted = 0;
    (
      globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
    ).IS_REACT_ACT_ENVIRONMENT = true;
    const ssrHtml = renderToString(element);

    GlobalRegistrator.register();
    document.body.innerHTML = `<div id="root">${ssrHtml}</div>`;
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing hydration root');

    let root: Root | undefined;
    await act(async () => {
      root = hydrateRoot(rootElement, element);
      await Promise.resolve();
    });

    for (let attempt = 0; attempt < 10; attempt += 1) {
      if (document.body.textContent?.includes('use nested')) break;
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
    }

    expect(document.body.textContent).toContain('use nested');
    expect(document.body.textContent).not.toContain('nested missing');
    expect(document.body.textContent?.match(/use nested/g)?.length).toBe(1);
    expect(startupConstructed).toBeGreaterThan(0);
    expect(parentConstructed).toBeGreaterThan(0);

    const button = document.querySelector('button');
    if (!button) throw new Error('Missing nested capability button');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));

    expect(startupExecuted).toBe(1);
    expect(parentExecuted).toBe(1);

    await act(async () => {
      root?.unmount();
    });
  });

  test('client parent-outlet provider path reaches requested nested page', () => {
    setClientRuntime(true);
    startupConstructed = 0;
    startupExecuted = 0;
    parentConstructed = 0;
    parentExecuted = 0;

    const html = renderToString(renderPath('/parent/detail'));

    expect(html).toContain('use nested');
    expect(startupConstructed).toBe(1);
    expect(startupExecuted).toBe(0);
    expect(parentConstructed).toBe(1);
    expect(parentExecuted).toBe(0);
  });
});

describe('capability hooks', () => {
  const readValue = createCapabilityDefinition<{ id: string }, string>(
    'test.readValue',
  );
  const callbackCommand = createCapabilityDefinition<{ id: string }, void>(
    'test.callbackCommand',
  );
  const valueParams = { id: 'a' };

  function createDeferred<T>() {
    let resolve: (value: T) => void = () => undefined;
    const promise = new Promise<T>((resolvePromise) => {
      resolve = resolvePromise;
    });
    return { promise, resolve };
  }

  test('value hooks return fallback during SSR without invoking capability', () => {
    let invoked = 0;
    const slot = createCapabilitySlot(readValue, ({ id }) => {
      invoked += 1;
      return `value:${id}`;
    });

    function Probe() {
      const value = useCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      return <span>{value}</span>;
    }

    const html = renderToString(<Probe />);

    expect(html).toContain('fallback');
    expect(invoked).toBe(0);
  });

  test('layout value hook resolves only after first render', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    let invoked = 0;
    const slot = createCapabilitySlot(readValue, ({ id }) => {
      invoked += 1;
      return `value:${id}`;
    });

    function Probe() {
      const value = useLayoutCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      renderValues.push(value);
      return <span>{value}</span>;
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(renderValues[0]).toBe('fallback');
    expect(invoked).toBe(1);
    expect(document.body.textContent).toContain('value:a');

    await act(async () => {
      root?.unmount();
    });
  });

  test('passive value hook renders fallback before effect resolution', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    let invoked = 0;
    const slot = createCapabilitySlot(readValue, ({ id }) => {
      invoked += 1;
      return `value:${id}`;
    });

    function Probe() {
      const value = useCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      renderValues.push(value);
      return <span>{value}</span>;
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(renderValues[0]).toBe('fallback');
    expect(invoked).toBe(1);
    expect(document.body.textContent).toContain('value:a');

    await act(async () => {
      root?.unmount();
    });
  });

  test('value hook returns fallback for unavailable slots without throwing', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    const slot = createCapabilitySlot(readValue);

    function Probe() {
      const value = useCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      renderValues.push(value);
      return <span>{value}</span>;
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(renderValues.length).toBeGreaterThan(0);
    expect(renderValues.every((value) => value === 'fallback')).toBe(true);
    expect(document.body.textContent).toContain('fallback');

    await act(async () => {
      root?.unmount();
    });
  });

  test('value hook retains last resolved value across slot parameter transitions', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    const slot = createCapabilitySlot(readValue, ({ id }) => `value:${id}`);

    function Probe() {
      const [id, setId] = useState('a');
      const value = useCapabilityValue(slot, { id }, 'fallback', [id]);
      renderValues.push(`${id}:${value}`);
      return (
        <button type="button" onClick={() => setId('b')}>
          {value}
        </button>
      );
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    const button = document.querySelector('button');
    if (!button) throw new Error('Missing button');

    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(renderValues).toContain('a:fallback');
    expect(renderValues).toContain('a:value:a');
    expect(renderValues).toContain('b:value:a');
    expect(renderValues).not.toContain('b:fallback');
    expect(document.body.textContent).toContain('value:b');

    await act(async () => {
      root?.unmount();
    });
  });

  test('value hook retains last resolved value across slot identity transitions', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    const slotA = createCapabilitySlot(readValue, ({ id }) => `slot-a:${id}`);
    const slotB = createCapabilitySlot(readValue, ({ id }) => `slot-b:${id}`);
    const unavailableSlot = createCapabilitySlot(readValue);

    function Probe() {
      const [slotKey, setSlotKey] = useState<'a' | 'b' | 'unavailable'>('a');
      const slot =
        slotKey === 'a' ? slotA : slotKey === 'b' ? slotB : unavailableSlot;
      const value = useCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      renderValues.push(`${slotKey}:${value}`);
      return (
        <button
          type="button"
          onClick={() =>
            setSlotKey((current) => (current === 'a' ? 'b' : 'unavailable'))
          }
        >
          {value}
        </button>
      );
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    const button = document.querySelector('button');
    if (!button) throw new Error('Missing button');

    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(renderValues).toContain('a:fallback');
    expect(renderValues).toContain('a:slot-a:a');
    expect(renderValues).toContain('b:slot-a:a');
    expect(renderValues).not.toContain('b:fallback');
    expect(document.body.textContent).toContain('slot-b:a');

    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(renderValues).toContain('unavailable:slot-b:a');
    expect(renderValues).toContain('unavailable:fallback');
    expect(document.body.textContent).toContain('fallback');

    await act(async () => {
      root?.unmount();
    });
  });

  test('value hook avoids fallback flash when slot identity churns around one implementation', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    const resolveSharedValue = ({ id }: { id: string }) => `shared:${id}`;
    const slotA = createCapabilitySlot(readValue, resolveSharedValue);
    const slotB = createCapabilitySlot(readValue, resolveSharedValue);

    function Probe() {
      const [useSecondSlot, setUseSecondSlot] = useState(false);
      const value = useCapabilityValue(
        useSecondSlot ? slotB : slotA,
        valueParams,
        'fallback',
        [valueParams.id],
      );
      renderValues.push(`${useSecondSlot ? 'b' : 'a'}:${value}`);
      return (
        <button type="button" onClick={() => setUseSecondSlot(true)}>
          {value}
        </button>
      );
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    const button = document.querySelector('button');
    if (!button) throw new Error('Missing button');
    const firstResolvedIndex = renderValues.indexOf('a:shared:a');
    expect(firstResolvedIndex).toBeGreaterThanOrEqual(0);

    await act(async () => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await Promise.resolve();
    });

    expect(renderValues).toContain('b:shared:a');
    expect(renderValues.slice(firstResolvedIndex)).not.toContain('b:fallback');
    expect(
      renderValues
        .slice(firstResolvedIndex)
        .every((value) => !value.endsWith(':fallback')),
    ).toBe(true);
    expect(document.body.textContent).toContain('shared:a');

    await act(async () => {
      root?.unmount();
    });
  });

  // A slot whose identity changes on every consumer render re-runs the value
  // effect after each commit. Re-resolving an equal value must not schedule
  // another render: on the synchronous paths (missing or synchronously
  // throwing implementation, inside a layout effect) that loop throws React
  // error #185; on the async path it never settles. The probe stops churning
  // after CHURN_LIMIT renders so a regression fails on the render count
  // instead of hanging or tripping React's nested-update limit.
  const CHURN_LIMIT = 25;
  const churnCases = [
    {
      name: 'an async resolve',
      useValue: useCapabilityValue,
      implementation: (): string => 'stable',
      text: 'stable',
    },
    {
      name: 'a missing implementation',
      useValue: useLayoutCapabilityValue,
      implementation: undefined,
      text: '',
    },
    {
      name: 'a synchronously throwing implementation',
      useValue: useLayoutCapabilityValue,
      implementation: (): string => {
        throw new Error('capability failed');
      },
      text: '',
    },
  ];

  for (const churnCase of churnCases) {
    test(`value hook settles when a churning slot re-resolves an equal value from ${churnCase.name}`, async () => {
      GlobalRegistrator.register();
      document.body.innerHTML = '<div id="root"></div>';
      const rootElement = document.getElementById('root');
      if (!rootElement) throw new Error('Missing render root');
      let renderCount = 0;
      let churnedSlot = createCapabilitySlot(
        readValue,
        churnCase.implementation,
      );

      function Probe() {
        renderCount += 1;
        if (renderCount <= CHURN_LIMIT) {
          churnedSlot = createCapabilitySlot(
            readValue,
            churnCase.implementation,
          );
        }
        const value = churnCase.useValue(churnedSlot, valueParams, null, []);
        return <span>{value}</span>;
      }

      let root: Root | undefined;
      await act(async () => {
        root = createRoot(rootElement);
        root.render(<Probe />);
        await Promise.resolve();
      });

      expect(document.body.textContent).toBe(churnCase.text);
      expect(renderCount).toBeLessThan(5);

      await act(async () => {
        root?.unmount();
      });
    });
  }

  test('value hook ignores async resolutions after unmount', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    const renderValues: string[] = [];
    const deferred = createDeferred<string>();
    const slot = createCapabilitySlot(readValue, () => deferred.promise);

    function Probe() {
      const value = useCapabilityValue(slot, valueParams, 'fallback', [
        valueParams.id,
      ]);
      renderValues.push(value);
      return <span>{value}</span>;
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(renderValues).toEqual(['fallback']);

    await act(async () => {
      root?.unmount();
    });

    await act(async () => {
      deferred.resolve('late');
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(renderValues).toEqual(['fallback']);
    expect(document.body.textContent).not.toContain('late');
  });

  test('callback hook does not invoke capability until returned callback runs', async () => {
    GlobalRegistrator.register();
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');
    let invoked = 0;
    const slot = createCapabilitySlot(callbackCommand, () => {
      invoked += 1;
    });

    function Probe() {
      const callback = useCapabilityCallback(slot);
      return (
        <button type="button" onClick={() => callback?.({ id: 'a' })}>
          run
        </button>
      );
    }

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });

    expect(invoked).toBe(0);
    const button = document.querySelector('button');
    if (!button) throw new Error('Missing button');
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    expect(invoked).toBe(1);

    await act(async () => {
      root?.unmount();
    });
  });
});

describe('capability lint contract', () => {
  test('rejects direct calls and props.capabilities escape hatches', () => {
    const diagnostics = lintCapabilityUsage(`
      props.capabilities.showToast({ message: 'bad' });
      const { showToast } = props.capabilities;
      const caps = props.capabilities;
      props.capabilities = caps;
      props.capabilities[name];
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'direct-capability-call',
      'capabilities-destructure',
      'capabilities-alias',
      'capabilities-reassignment',
      'capabilities-dynamic-access',
    ]);
  });
  test('rejects parenthesized and optional direct calls plus mutable capability escapes', () => {
    const diagnostics = lintCapabilityUsage(`
      (props.capabilities.showToast)({ message: 'bad' });
      props.capabilities.showToast?.({ message: 'bad' });
      let { showToast } = props.capabilities;
      var { openModal } = props.capabilities;
      let toast = props.capabilities.showToast;
      props.capabilities.showToast = toast;
      delete props.capabilities.openModal;
      props.capabilities?.[name];
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('direct-capability-call');
    expect(rules).toContain('capabilities-destructure');
    expect(rules).toContain('capabilities-alias');
    expect(rules).toContain('capabilities-reassignment');
    expect(rules).toContain('capabilities-dynamic-access');
  });

  test('rejects typed capability aliases and optional-chain direct calls', () => {
    const diagnostics = lintCapabilityUsage(`
      const caps: Caps = props.capabilities;
      const toast: ToastSlot = props.capabilities.showToast;
      let { showToast }: Caps = props.capabilities;
      props.capabilities?.showToast?.({ message: 'bad' });
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('capabilities-alias');
    expect(rules).toContain('capabilities-destructure');
    expect(rules).toContain('direct-capability-call');
  });

  test('allows narrow native command capability names', () => {
    const diagnostics = lintCapabilityUsage(`
      const openSettings = createCapabilityDefinition<{}, void>('openNativeSettings');
      const nativeShare = createCapabilityDefinition<{ url: string }, void>('nativeShare');
    `);

    expect(diagnostics).toEqual([]);
  });

  test('rejects bracket and optional capability roots', () => {
    const diagnostics = lintCapabilityUsage(`
      props['capabilities'].showToast({ message: 'bad' });
      const toast = props['capabilities'].showToast;
      (props['capabilities'].showToast as any)({ message: 'bad' });
      props?.capabilities.showToast?.({ message: 'bad' });
      const maybeToast = props?.capabilities.showToast;
      props?.capabilities[name];
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('direct-capability-call');
    expect(rules).toContain('capabilities-alias');
    expect(rules).toContain('capabilities-dynamic-access');
  });
  test('rejects nested parenthesized capability calls and typed requireCapability aliases', () => {
    const diagnostics = lintCapabilityUsage(`
      ((props.capabilities.showToast))({ message: 'bad' });
      const req: typeof requireCapability = requireCapability;
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('direct-capability-call');
    expect(rules).toContain('require-capability-alias');
  });

  test('rejects parenthesized requireCapability invocations', () => {
    const diagnostics = lintCapabilityUsage(`
      const renderImpl = (requireCapability)(props.capabilities.showToast);
      const nestedRenderImpl = ((requireCapability))(props.capabilities.showToast);
      const toast = props.capabilities.showToast;
      const aliasedImpl = (requireCapability)(toast);
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('require-capability-render-use');
    expect(rules).toContain('capabilities-alias');
    expect(rules).toContain('require-capability-non-rooted');
  });

  test('rejects destructuring capabilities from props', () => {
    const diagnostics = lintCapabilityUsage(`
      const { capabilities } = props;
      const { capabilities: caps }: Props = props;
      capabilities.showToast({ message: 'bad' });
      caps.showToast({ message: 'bad' });
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('capabilities-destructure');
  });

  test('rejects parenthesized capability bag aliases', () => {
    const diagnostics = lintCapabilityUsage(`
      const caps = (props.capabilities);
      caps.showToast({ message: 'bad' });
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toContain(
      'capabilities-alias',
    );
  });
  test('rejects parameter destructuring and fake approved callbacks', () => {
    const diagnostics = lintCapabilityUsage(`
      notuseEffect(() => requireCapability(props.capabilities.showToast)({ message: 'bad' }), []);
      function Page({ capabilities }: Props) { capabilities.showToast({ message: 'bad' }); }
      const { showToast } = (props.capabilities);
      const toast:
        CapabilitySlot<{ message: string }, void>
        = props.capabilities.showToast;
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('require-capability-render-use');
    expect(rules).toContain('capabilities-destructure');
    expect(rules).toContain('capabilities-alias');
  });

  test('rejects type-asserted direct capability calls', () => {
    const diagnostics = lintCapabilityUsage(`
      (props.capabilities.showToast as any)({ message: 'bad' });
      (props.capabilities.showToast satisfies unknown)({ message: 'bad' });
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('direct-capability-call');
  });
  test('rejects property slot aliases and non-rooted requireCapability arguments', () => {
    const diagnostics = lintCapabilityUsage(`
      const toast = props.capabilities.showToast;
      const impl = requireCapability(toast);
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'capabilities-alias',
      'require-capability-non-rooted',
    ]);
  });

  test('rejects broad service-locator and render-data capability shapes', () => {
    const diagnostics = lintCapabilityUsage(`
      const services = createCapabilityDefinition<{}, { log: () => void }>('services');
      const config = createCapabilityDefinition<{}, { apiBaseUrl: string }>('configProvider');
      const cache = createCapabilityDefinition<{}, { get: () => unknown }>('cache');
      const userState = createCapabilityDefinition<{}, { currentUser: User; subscription: Subscription }>('getCurrentUser');
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'capability-taxonomy-broad-name',
      'capability-taxonomy-render-data-return',
    ]);
  });

  test('rejects varied service-locator names and render-data return fields', () => {
    const diagnostics = lintCapabilityUsage(`
      const nativeServices = createCapabilityDefinition<{}, void>('nativePlatformServices');
      const configBag = createCapability({ name: 'configCacheProvider', schema });
      const authShape = createCapabilityDefinition<{}, { authToken: string }>('openModal');
      const renderState = createCapabilityDefinition<{}, { config: Config; cache: Cache; context: AppContext; auth: Auth; state: State }>('showToast');
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('capability-taxonomy-broad-name');
    expect(rules).toContain('capability-taxonomy-render-data-return');
  });

  test('rejects aliases/wrappers and render-body requireCapability', () => {
    const diagnostics = lintCapabilityUsage(`
      const req = (requireCapability);
      function getCapability(slot) { return requireCapability(slot); }
      const impl = requireCapability(props.capabilities.showToast);
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'require-capability-alias',
      'require-capability-wrapper',
      'require-capability-non-rooted',
      'require-capability-render-use',
    ]);
  });

  test('rejects arrow/function-expression wrappers and non-rooted aliases', () => {
    const diagnostics = lintCapabilityUsage(`
      const toast = props.capabilities.showToast;
      const unwrapArrow = (slot) => requireCapability(slot);
      const unwrapBlock = (slot) => { return requireCapability(slot); };
      const unwrapFunction = function(slot) { return requireCapability(slot); };
      const impl = requireCapability(toast);
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('capabilities-alias');
    expect(rules).toContain('require-capability-wrapper');
    expect(rules).toContain('require-capability-non-rooted');
  });

  test('rejects requireCapability in render-derived non-imperative contexts', () => {
    const diagnostics = lintCapabilityUsage(`
      const memoized = useMemo(() => requireCapability(props.capabilities.showToast), []);
      const [impl] = useState(requireCapability(props.capabilities.showToast));
      export const loader = () => requireCapability(props.capabilities.showToast);
      export const serverOnly = requireCapability(props.capabilities.showToast);
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'require-capability-render-use',
      'require-capability-render-use',
      'require-capability-render-use',
      'require-capability-render-use',
    ]);
  });

  test('rejects requireCapability adjacent to approved callbacks', () => {
    const diagnostics = lintCapabilityUsage(`
      const handler = useCallback(() => {}, []);
      const impl = requireCapability(props.capabilities.showToast);
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'require-capability-render-use',
    ]);
  });

  test('rejects zero-argument requireCapability wrappers', () => {
    const diagnostics = lintCapabilityUsage(`
      const getToast = () => requireCapability(props.capabilities.showToast);
      const getModal = function() { return requireCapability(props.capabilities.openModal); };
    `);
    const rules = diagnostics.map((diagnostic) => diagnostic.rule);

    expect(rules).toContain('require-capability-wrapper');
    expect(rules).toContain('require-capability-render-use');
  });

  test('rejects parenthesized requireCapability aliases', () => {
    const diagnostics = lintCapabilityUsage(`
      const req = (requireCapability);
    `);

    expect(diagnostics.map((diagnostic) => diagnostic.rule)).toEqual([
      'require-capability-alias',
    ]);
  });

  test('allows requireCapability inside effects and event handlers', () => {
    const diagnostics = lintCapabilityUsage(`
      const handler = useCallback(() => {
        requireCapability(props.capabilities.showToast)({ message: 'ok' });
      }, [props.capabilities.showToast]);
      useEffect(() => {
        requireCapability(props.capabilities.showToast)({ message: 'ok' });
      }, [props.capabilities.showToast]);
      onClick={() => requireCapability(props.capabilities.showToast)({ message: 'ok' })}
    `);

    expect(diagnostics).toEqual([]);
  });
});
