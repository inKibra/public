/** @jsxImportSource react */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import { renderToString } from 'react-dom/server';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  type AnyApiRoute,
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
} from '../lib/api-route';
import { createAppRouteTree, type LoaderSchema } from '../lib/app-routes';
import { getHydratedApp, hydrate } from '../lib/app-shell-client';
import {
  AppShell,
  runServerSideRender,
  useRenderContext,
} from '../lib/app-shell-server';
import { createContextCodec } from '../lib/context-codec';
import { defineContextSchema } from '../lib/context-schema';
import { createApp, prepare } from '../lib/create-app';
import { defineAppSchema } from '../lib/create-app-shared';
import { createMutation } from '../lib/create-mutation';
import { createQuery } from '../lib/create-query';
import {
  createContextStorageKey,
  type InitialStorageData,
} from '../lib/fetch-provider';
import { createSegmentSource } from '../lib/location-source';
import { PublicSsrExecutionError } from '../lib/public-route-runtime';
import { QueryClient } from '../lib/query-client';
import {
  type ApiImplementationsMap,
  QUERY_RUNTIME,
} from '../lib/query-runtime';
import { renderMatchTree } from '../lib/render';
import { SerializableResult } from '../lib/result';
import { matchAppRoute } from '../lib/route-matcher';
import { loadMatchedBranches } from '../lib/runtime';

type AuthContext = { subject: string } | null;
type DeviceContext = { deviceId: string };
type Locus = 'root' | 'segment' | 'leaf' | 'ordinaryOutlet';
type RenderMode =
  'record-only' | 'exercise-public-ssr-guards' | 'client-contextual-direct';
type RouteHandler = ApiImplementationsMap[string];
/**
 * Guard tests dispatch deliberately malformed args/ctx to prove the runtime
 * rejects them before reading either; raw params are the truthful type here.
 */
type RawDispatchHandler = {
  route: RouteHandler['route'];
  execute: (args: unknown, ctx: unknown) => Promise<unknown>;
};

type LoaderRecord = {
  locus: Locus;
  ctxKeys: string[];
  ctxResultKeys: string[];
  apiKeys: string[];
};

type RenderRecord = {
  locus: Locus;
  ctxKeys: string[];
  ctxResultKeys: string[];
  queryRuntimeSymbolPresent: boolean;
  queryRuntimeSsr: boolean | undefined;
  apiRoutesKeys: string[];
  apiImplementationKeys: string[];
};

type PublicOperationRecord = {
  contextualExecute: Promise<unknown>;
  codecFreeExecute: Promise<unknown>;
  contextualMutation: Promise<unknown>;
  contextualQuery: Promise<unknown>;
};

type Harness = {
  loaderRecords: Map<Locus, LoaderRecord>;
  renderRecords: Map<Locus, RenderRecord>;
  appPathsByLocus: Map<Locus, unknown>;
  publicOperations: Map<Locus, PublicOperationRecord>;
  clientDispatches: Promise<unknown>[];
  renderMode: RenderMode;
};
type ShellContextSnapshot = {
  callbackFinalCodecContext: {
    session: unknown;
    device: unknown;
  };
  renderContext: {
    sessionContext: Record<string, unknown>;
    deviceContext: Record<string, unknown>;
    initialSessionStorage: InitialStorageData;
    initialDeviceStorage: InitialStorageData;
  };
};

const emptyRecord: Record<string, never> = {};
const okResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);
const loaderOk = SerializableResult.toOk(
  { loaded: true as const },
  StatusCode.OK,
);
const declaredBindingKeys = ['publicApi', 'contextual', 'codecFree'];
const fullContextKeys = ['auth', 'device'];

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function okContextResult<T>(value: T) {
  return {
    type: 'Ok' as const,
    value,
    decodeWarnings: [],
    warnings: [],
  };
}

function createInitialStorageFixture(
  appId: string,
  authToken: string,
  device: DeviceContext,
) {
  return {
    initialSessionStorage: {
      [createContextStorageKey(appId, 'session', 'auth')]: authToken,
    },
    initialDeviceStorage: {
      [createContextStorageKey(appId, 'device', 'device')]:
        JSON.stringify(device),
    },
  };
}

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  secure: 'signed',
  signing: {
    classify: (data) =>
      data === null
        ? ({ kind: 'absent' } as const)
        : ({ kind: 'principal', value: data } as const),
    subject: (credential) => credential.value.subject,
    lifetimeSeconds: (_credential, runtime) => runtime.principalValiditySeconds,
    envelope: (credential) => ({
      contextType: 'AUTH',
      session: credential.value.subject,
    }),
  },
  defaultValue: null,
  schema: defineContextSchema<AuthContext>({
    dataValidator(input) {
      if (input === null) return okValidation<AuthContext>(null);
      if (
        input &&
        typeof input === 'object' &&
        'subject' in input &&
        typeof input.subject === 'string'
      ) {
        return okValidation({ subject: input.subject });
      }
      return { success: false, errors: [], data: input };
    },
  }),
});

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { deviceId: 'default-device' },
  schema: defineContextSchema<DeviceContext>({
    dataValidator(input) {
      if (
        input &&
        typeof input === 'object' &&
        'deviceId' in input &&
        typeof input.deviceId === 'string'
      ) {
        return okValidation({ deviceId: input.deviceId });
      }
      return { success: false, errors: [], data: input };
    },
  }),
});

const matrixContextCodecs = {
  auth: authCodec,
  device: deviceCodec,
};

const routeSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof okResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: (input) => okValidation(input as typeof okResponse),
});

const loaderSchema = {
  response: () => okValidation({ loaded: true as const }),
  error: () => okValidation({ reason: 'failed' }),
} satisfies LoaderSchema<{ loaded: true }, { reason: string }>;

const publicRootRoute = createPublicAPIRoute({
  name: 'PublicRoot',
  method: HttpMethod.GET,
  path: '/api/public/root',
  schema: routeSchema,
});
const undeclaredPublicRoute = createPublicAPIRoute({
  name: 'UndeclaredPublic',
  method: HttpMethod.GET,
  path: '/api/public/undeclared',
  schema: routeSchema,
});

const contextualRoute = createAPIRoute({
  name: 'ContextualRead',
  method: HttpMethod.GET,
  path: '/api/contextual/read',
  schema: routeSchema,
  contextCodec: { auth: authCodec },
});

const codecFreeRoute = createAPIRoute({
  name: 'CodecFreePrivate',
  method: HttpMethod.GET,
  path: '/api/private/codec-free',
  schema: routeSchema,
});

const contextualQuery = createQuery({
  apiRoutes: { contextual: contextualRoute },
  map: (args: { locus: Locus }, ctx: { auth?: AuthContext }) => ({
    contextual: {
      handle: [
        {
          pathParams: emptyRecord,
          pathQuery: emptyRecord,
          body: undefined,
          files: undefined,
        },
        ctx,
      ],
      select: { type: 'PublicRouteQueryProbe', id: args.locus },
    },
  }),
  reduce: () => 'contextual-query-result',
  config: { staleTime: 0 },
});

const contextualMutation = createMutation({
  apiRoutes: { contextual: contextualRoute },
  map: (args: { locus: Locus }, ctx: { auth?: AuthContext }) => ({
    contextual: {
      handle: [
        {
          pathParams: emptyRecord,
          pathQuery: emptyRecord,
          body: undefined,
          files: undefined,
        },
        ctx,
      ],
      select: { type: 'PublicRouteMutationProbe', id: args.locus },
    },
  }),
});

const appSchema = defineAppSchema<{ label: string }>({
  config(input) {
    if (
      input &&
      typeof input === 'object' &&
      'label' in input &&
      typeof input.label === 'string'
    ) {
      return okValidation({ label: input.label });
    }
    return { success: false, errors: [], data: input };
  },
});

const routeBindingsByLocus = {
  root: {
    publicApi: publicRootRoute,
    contextual: contextualRoute,
    codecFree: codecFreeRoute,
  },
  segment: {
    publicApi: publicRootRoute,
    contextual: contextualRoute,
    codecFree: codecFreeRoute,
  },
  leaf: {
    publicApi: publicRootRoute,
    contextual: contextualRoute,
    codecFree: codecFreeRoute,
  },
  ordinaryOutlet: {
    publicApi: publicRootRoute,
    contextual: contextualRoute,
    codecFree: codecFreeRoute,
  },
} as const;

function createHarness(renderMode: RenderMode = 'record-only'): Harness {
  return {
    loaderRecords: new Map(),
    renderRecords: new Map(),
    appPathsByLocus: new Map(),
    publicOperations: new Map(),
    clientDispatches: [],
    renderMode,
  };
}

function keysOf(value: unknown): string[] {
  return Object.keys((value ?? {}) as Record<string, unknown>);
}

function createHandler<const TRoute extends AnyApiRoute>(
  route: TRoute,
  contextWriteSpy = mock(() => {}),
) {
  const execute = mock(async (_args: unknown, _ctx: unknown) => {
    contextWriteSpy();
    return okResponse;
  });
  return { route, execute } satisfies RouteHandler;
}

function createImplementationSet(contextWriteSpy = mock(() => {})) {
  return {
    publicApi: createHandler(publicRootRoute),
    contextual: createHandler(contextualRoute, contextWriteSpy),
    codecFree: createHandler(codecFreeRoute),
    undeclaredPublic: createHandler(undeclaredPublicRoute),
  } satisfies ApiImplementationsMap;
}

function createQueryClientWithFetchSpy() {
  const queryClient = new QueryClient();
  const fetchQuery = mock(queryClient.fetchQuery.bind(queryClient));
  queryClient.fetchQuery = fetchQuery as typeof queryClient.fetchQuery;
  return { queryClient, fetchQuery };
}

function expectRouteHandler(value: unknown): RawDispatchHandler {
  expect(value).toBeDefined();
  expect(typeof value).toBe('object');
  expect(value).not.toBeNull();
  expect(typeof (value as { execute?: unknown }).execute).toBe('function');
  return value as RawDispatchHandler;
}

function recordRender(harness: Harness, locus: Locus, props: any) {
  const runtime = props.ctx?.[QUERY_RUNTIME] as { ssr?: boolean } | undefined;
  harness.appPathsByLocus.set(locus, props.appPaths);
  harness.renderRecords.set(locus, {
    locus,
    ctxKeys: keysOf(props.ctx),
    ctxResultKeys: keysOf(props.ctxResult),
    queryRuntimeSymbolPresent: Object.getOwnPropertySymbols(
      props.ctx ?? {},
    ).includes(QUERY_RUNTIME),
    queryRuntimeSsr: runtime?.ssr,
    apiRoutesKeys: keysOf(props.apiRoutes),
    apiImplementationKeys: keysOf(props.apiImplementations),
  });
}

function exercisePublicSsrGuards(harness: Harness, locus: Locus, props: any) {
  const contextual = expectRouteHandler(props.apiImplementations.contextual);
  const codecFree = expectRouteHandler(props.apiImplementations.codecFree);
  const directContextual = contextual.execute(
    { direct: true, locus },
    { auth: { subject: 'should-not-dispatch' } },
  );
  const directCodecFree = codecFree.execute({ direct: true, locus }, {});
  const mutation = props
    .mutation(contextualMutation)
    .run({ locus }) as Promise<unknown>;
  const [queryPromise] = props.runQuery(contextualQuery, { locus });

  void directContextual.catch(() => undefined);
  void directCodecFree.catch(() => undefined);
  void mutation.catch(() => undefined);
  void queryPromise.catch(() => undefined);

  harness.publicOperations.set(locus, {
    contextualExecute: directContextual,
    codecFreeExecute: directCodecFree,
    contextualMutation: mutation,
    contextualQuery: queryPromise,
  });
}

function exerciseClientContextualDispatch(
  harness: Harness,
  locus: Locus,
  props: any,
) {
  if (locus !== 'root') return;
  const contextual = expectRouteHandler(props.apiImplementations.contextual);
  const promise = contextual.execute(
    { direct: true, locus },
    { auth: { subject: 'client-dispatch' } },
  );
  void promise.catch(() => undefined);
  harness.clientDispatches.push(promise);
}

function createPage(
  harness: Harness,
  locus: Locus,
  outletNames: string[] = [],
) {
  return function MatrixPage(props: any) {
    recordRender(harness, locus, props);
    if (harness.renderMode === 'exercise-public-ssr-guards') {
      exercisePublicSsrGuards(harness, locus, props);
    } else if (harness.renderMode === 'client-contextual-direct') {
      exerciseClientContextualDispatch(harness, locus, props);
    }

    return (
      <section data-locus={locus}>
        <span>{locus}</span>
        {outletNames.map((outletName) => {
          const Outlet = props.getOutlet(outletName);
          return <Outlet key={outletName} />;
        })}
      </section>
    );
  };
}

function createLoader(harness: Harness, locus: Locus) {
  return async (api: Record<string, unknown>, args: any) => {
    harness.loaderRecords.set(locus, {
      locus,
      ctxKeys: keysOf(args.ctx),
      ctxResultKeys: keysOf(args.ctxResult),
      apiKeys: keysOf(api),
    });
    return loaderOk;
  };
}

function createMatrixRoutes(harness: Harness, publicRoot: boolean) {
  if (publicRoot) {
    return createAppRouteTree({
      auth: authCodec,
      device: deviceCodec,
    })
      .public()
      .api(routeBindingsByLocus.root)
      .page({
        component: createPage(harness, 'root', ['main']),
        loader: {
          schema: loaderSchema,
          load: createLoader(harness, 'root'),
        },
      })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          section: s
            .segment('section')
            .api(routeBindingsByLocus.segment)
            .page({
              component: createPage(harness, 'segment', ['detail', 'ordinary']),
              loader: {
                schema: loaderSchema,
                load: createLoader(harness, 'segment'),
              },
            })
            .outlets((o) => ({
              detail: o.outlet('detail').segments((s) => ({
                leaf: s
                  .leaf('leaf')
                  .api(routeBindingsByLocus.leaf)
                  .page({
                    component: createPage(harness, 'leaf'),
                    loader: {
                      schema: loaderSchema,
                      load: createLoader(harness, 'leaf'),
                    },
                  }),
              })),
              ordinary: o.outlet('ordinary').segments((s) => ({
                leaf: s
                  .leaf('leaf')
                  .api(routeBindingsByLocus.ordinaryOutlet)
                  .page({
                    component: createPage(harness, 'ordinaryOutlet'),
                    loader: {
                      schema: loaderSchema,
                      load: createLoader(harness, 'ordinaryOutlet'),
                    },
                  }),
              })),
            })),
        })),
      }));
  }

  return createAppRouteTree({
    auth: authCodec,
    device: deviceCodec,
  })
    .api(routeBindingsByLocus.root)
    .page({
      component: createPage(harness, 'root', ['main']),
      loader: {
        schema: loaderSchema,
        load: createLoader(harness, 'root'),
      },
    })
    .outlets((o) => ({
      main: o.outlet('main').segments((s) => ({
        section: s
          .segment('section')
          .api(routeBindingsByLocus.segment)
          .page({
            component: createPage(harness, 'segment', ['detail', 'ordinary']),
            loader: {
              schema: loaderSchema,
              load: createLoader(harness, 'segment'),
            },
          })
          .outlets((o) => ({
            detail: o.outlet('detail').segments((s) => ({
              leaf: s
                .leaf('leaf')
                .api(routeBindingsByLocus.leaf)
                .page({
                  component: createPage(harness, 'leaf'),
                  loader: {
                    schema: loaderSchema,
                    load: createLoader(harness, 'leaf'),
                  },
                }),
            })),
            ordinary: o.outlet('ordinary').segments((s) => ({
              leaf: s
                .leaf('leaf')
                .api(routeBindingsByLocus.ordinaryOutlet)
                .page({
                  component: createPage(harness, 'ordinaryOutlet'),
                  loader: {
                    schema: loaderSchema,
                    load: createLoader(harness, 'ordinaryOutlet'),
                  },
                }),
            })),
          })),
      })),
    }));
}

function expectLoaderRecord(
  records: Map<Locus, LoaderRecord>,
  locus: Locus,
  expected: { ctxKeys: string[]; ctxResultKeys: string[]; apiKeys: string[] },
) {
  const record = records.get(locus);
  expect(record).toEqual({ locus, ...expected });
}

function expectRenderRecord(
  records: Map<Locus, RenderRecord>,
  locus: Locus,
  expected: {
    ctxKeys: string[];
    ctxResultKeys: string[];
    apiRoutesKeys: string[];
    apiImplementationKeys: string[];
    queryRuntimeSsr: boolean;
  },
) {
  const record = records.get(locus);
  expect(record).toEqual({
    locus,
    queryRuntimeSymbolPresent: true,
    ...expected,
  });
}

async function expectPromiseStillPendingAfterMicrotask(
  promise: Promise<unknown>,
) {
  const stillPending = Symbol('still-pending');
  const result = await Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    ),
    Promise.resolve(stillPending),
  ]);
  expect(result).toBe(stillPending);
}

async function expectPublicSsrRejection(
  promise: Promise<unknown>,
  routeName: string,
  reason: 'contextual' | 'unbranded',
) {
  await expect(promise).rejects.toMatchObject({
    name: 'PublicSsrExecutionError',
    message: `Public SSR cannot execute ${reason} API route "${routeName}" before hydration`,
  });
  await expect(promise).rejects.toBeInstanceOf(PublicSsrExecutionError);
}

function renderMatrix(
  harness: Harness,
  options: {
    publicRoot: boolean;
    mode: 'ssr' | 'client';
    implementations: ApiImplementationsMap;
    queryClient?: QueryClient;
  },
) {
  const routes = createMatrixRoutes(harness, options.publicRoot);
  const match = matchAppRoute(
    routes,
    new URL('https://example.com/section/leaf'),
  );
  const authority =
    options.mode === 'ssr'
      ? { mode: 'ssr' as const }
      : {
          mode: 'client' as const,
          deferredRuntime: {
            appName: `public-routes-${options.mode}`,
            contextCodecs: matrixContextCodecs,
            apiImplementations: options.implementations,
          },
        };
  const result = renderMatchTree<typeof routes>(
    { kind: 'committed', match, loaderData: {} },
    `public-routes-${options.mode}`,
    routes.$paths,
    () => undefined,
    new Map(),
    '/section/leaf',
    {
      auth: { subject: 'private-render' },
      device: { deviceId: 'render-device' },
    },
    {
      auth: okContextResult({ subject: 'private-render' }),
      device: okContextResult({ deviceId: 'render-device' }),
    },
    options.implementations,
    {},
    options.queryClient ?? new QueryClient(),
    '',
    { label: 'render-config' },
    {},
    authority,
  );

  const html = renderToString(result.element);
  expect(html).toContain('root');
  expect(html).toContain('segment');
  expect(html).toContain('leaf');
  expect(html).toContain('ordinaryOutlet');
  return { routes, match, html };
}

function createShell(
  routes: ReturnType<typeof createMatrixRoutes>,
  appId: string,
) {
  return createApp({
    appId,
    schema: appSchema,
    routes,
    defaultConfig: { label: 'shell-config' },
  });
}

function createRecordingShell(records: ShellContextSnapshot[]) {
  return function RecordingShell({
    finalCodecContext,
  }: {
    finalCodecContext: {
      session: unknown;
      device: unknown;
    };
  }) {
    function ShellContextProbe() {
      const renderContext = useRenderContext();
      const snapshot: ShellContextSnapshot = {
        callbackFinalCodecContext: {
          session: finalCodecContext.session,
          device: finalCodecContext.device,
        },
        renderContext: {
          sessionContext: renderContext.sessionContext,
          deviceContext: renderContext.deviceContext,
          initialSessionStorage: renderContext.initialSessionStorage,
          initialDeviceStorage: renderContext.initialDeviceStorage,
        },
      };
      const serializedSnapshot = JSON.stringify(snapshot);
      records.push(snapshot);

      return (
        <AppShell clientScript={null}>
          <AppShell.Head>
            <meta name="shell-context-probe" content={serializedSnapshot} />
          </AppShell.Head>
          <AppShell.Body>
            <script id="shell-context-probe" type="application/json">
              {serializedSnapshot}
            </script>
            <AppShell.MountPoint />
          </AppShell.Body>
        </AppShell>
      );
    }

    return <ShellContextProbe />;
  };
}

function expectAllPublicLoaderRows(records: Map<Locus, LoaderRecord>) {
  expect(records.size).toBe(4);
  expectLoaderRecord(records, 'root', {
    ctxKeys: [],
    ctxResultKeys: [],
    apiKeys: ['publicApi'],
  });
  expectLoaderRecord(records, 'segment', {
    ctxKeys: [],
    ctxResultKeys: [],
    apiKeys: ['publicApi'],
  });
  expectLoaderRecord(records, 'leaf', {
    ctxKeys: [],
    ctxResultKeys: [],
    apiKeys: ['publicApi'],
  });
  expectLoaderRecord(records, 'ordinaryOutlet', {
    ctxKeys: [],
    ctxResultKeys: [],
    apiKeys: ['publicApi'],
  });
}

function expectAllPrivateLoaderRows(
  records: Map<Locus, LoaderRecord>,
  contextKeys = fullContextKeys,
) {
  expect(records.size).toBe(4);
  for (const locus of ['root', 'segment', 'leaf', 'ordinaryOutlet'] as const) {
    expectLoaderRecord(records, locus, {
      ctxKeys: contextKeys,
      ctxResultKeys: contextKeys,
      apiKeys: [...declaredBindingKeys, 'undeclaredPublic'],
    });
  }
}

function expectAllPublicRenderRows(
  records: Map<Locus, RenderRecord>,
  mode: 'ssr' | 'client',
) {
  expect(records.size).toBe(4);
  for (const locus of ['root', 'segment', 'leaf', 'ordinaryOutlet'] as const) {
    expectRenderRecord(records, locus, {
      ctxKeys: [],
      ctxResultKeys: [],
      queryRuntimeSsr: mode === 'ssr',
      apiRoutesKeys: declaredBindingKeys,
      apiImplementationKeys: declaredBindingKeys,
    });
  }
}

function expectAllPrivateRenderRows(
  records: Map<Locus, RenderRecord>,
  contextKeys = fullContextKeys,
) {
  expect(records.size).toBe(4);
  for (const locus of ['root', 'segment', 'leaf', 'ordinaryOutlet'] as const) {
    expectRenderRecord(records, locus, {
      ctxKeys: contextKeys,
      ctxResultKeys: contextKeys,
      queryRuntimeSsr: true,
      apiRoutesKeys: declaredBindingKeys,
      apiImplementationKeys: declaredBindingKeys,
    });
  }
}

afterEach(async () => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
  }
  Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('public route loader authority', () => {
  test('public loaders receive the empty context pair and only each page declared branded-public API implementation', async () => {
    const harness = createHarness();
    const routes = createMatrixRoutes(harness, true);
    const match = matchAppRoute(
      routes,
      new URL('https://example.com/section/leaf'),
    );
    const readContext = mock(() => ({
      auth: { subject: 'private-loader' },
      device: { deviceId: 'loader-device' },
    }));
    const readContextResult = mock(() => ({
      auth: okContextResult({ subject: 'private-loader' }),
      device: okContextResult({ deviceId: 'loader-device' }),
    }));

    const results = await loadMatchedBranches(match, {
      apiImplementations: createImplementationSet(),
      readContext,
      readContextResult,
    });

    expect(results).toHaveLength(4);
    expectAllPublicLoaderRows(harness.loaderRecords);
    expect(readContext).not.toHaveBeenCalled();
    expect(readContextResult).not.toHaveBeenCalled();
  });

  test('private loaders keep the decoded context pair and full implementation shape', async () => {
    const harness = createHarness();
    const routes = createMatrixRoutes(harness, false);
    const match = matchAppRoute(
      routes,
      new URL('https://example.com/section/leaf'),
    );

    const results = await loadMatchedBranches(match, {
      apiImplementations: createImplementationSet(),
      readContext: () => ({
        auth: { subject: 'private-loader' },
        device: { deviceId: 'loader-device' },
      }),
      readContextResult: () => ({
        auth: okContextResult({ subject: 'private-loader' }),
        device: okContextResult({ deviceId: 'loader-device' }),
      }),
    });

    expect(results).toHaveLength(4);
    expectAllPrivateLoaderRows(harness.loaderRecords);
  });
});

describe('public route render authority', () => {
  test('explicit SSR mode gives every public component an empty active pair, full declared bindings, and pre-dispatch guards', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });
    const harness = createHarness('exercise-public-ssr-guards');
    const contextWrite = mock(() => {});
    const implementations = createImplementationSet(contextWrite);
    const { queryClient, fetchQuery } = createQueryClientWithFetchSpy();

    renderMatrix(harness, {
      publicRoot: true,
      mode: 'ssr',
      implementations,
      queryClient,
    });

    expectAllPublicRenderRows(harness.renderRecords, 'ssr');
    expect(harness.publicOperations.size).toBe(4);
    for (const operations of harness.publicOperations.values()) {
      await expectPublicSsrRejection(
        operations.contextualExecute,
        'ContextualRead',
        'contextual',
      );
      await expectPublicSsrRejection(
        operations.codecFreeExecute,
        'CodecFreePrivate',
        'unbranded',
      );
      await expectPublicSsrRejection(
        operations.contextualMutation,
        'ContextualRead',
        'contextual',
      );
      await expectPromiseStillPendingAfterMicrotask(operations.contextualQuery);
    }
    expect(implementations.contextual.execute).not.toHaveBeenCalled();
    expect(implementations.codecFree.execute).not.toHaveBeenCalled();
    expect(implementations.undeclaredPublic.execute).not.toHaveBeenCalled();
    expect(contextWrite).not.toHaveBeenCalled();
    expect(fetchQuery).not.toHaveBeenCalled();
  });

  test('explicit client mode under Happy DOM keeps public props empty but dispatches declared contextual handlers live', async () => {
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });
    const harness = createHarness('client-contextual-direct');
    const contextWrite = mock(() => {});
    const implementations = createImplementationSet(contextWrite);

    renderMatrix(harness, {
      publicRoot: true,
      mode: 'client',
      implementations,
    });

    expectAllPublicRenderRows(harness.renderRecords, 'client');
    expect(harness.clientDispatches).toHaveLength(1);
    await expect(harness.clientDispatches[0]).resolves.toBe(okResponse);
    expect(implementations.contextual.execute).toHaveBeenCalledTimes(1);
    expect(implementations.contextual.execute.mock.calls[0]?.[1]).toEqual({
      auth: { subject: 'client-dispatch' },
    });

    expect(contextWrite).toHaveBeenCalledTimes(1);
  });
  test('passes one canonical route-tree paths object to root and nested pages', () => {
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });
    const harness = createHarness();
    const { routes } = renderMatrix(harness, {
      publicRoot: true,
      mode: 'ssr',
      implementations: createImplementationSet(),
    });

    expect(harness.appPathsByLocus.get('root')).toBe(routes.$paths);
    expect(harness.appPathsByLocus.get('segment')).toBe(routes.$paths);
    expect(harness.appPathsByLocus.get('leaf')).toBe(routes.$paths);
    expect(harness.appPathsByLocus.get('ordinaryOutlet')).toBe(routes.$paths);
  });

  test('private SSR components keep full context and declared implementation bindings', () => {
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });
    const harness = createHarness('record-only');

    renderMatrix(harness, {
      publicRoot: false,
      mode: 'ssr',
      implementations: createImplementationSet(),
    });

    expectAllPrivateRenderRows(harness.renderRecords);
  });
});

describe('public route shell integration', () => {
  test('actual hydrate restores live contextual handlers for public SSR markup', async () => {
    const appId = `public-hydrated-control-${crypto.randomUUID()}`;
    const mountPointId = 'public-hydrated-control-root';
    const interactionContext = { auth: { subject: 'hydrated-click' } };
    const hydrationRecords: RenderRecord[] = [];
    const interactionPromises: Promise<unknown>[] = [];
    const contextWrite = mock(() => {});
    const implementations = createImplementationSet(contextWrite);

    type HydrationPageProps = {
      ctx?: Record<string | symbol, unknown>;
      ctxResult?: Record<string, unknown>;
      apiRoutes: Record<string, unknown>;
      apiImplementations: Record<string, unknown>;
    };

    function HydratedPublicPage(props: HydrationPageProps) {
      const runtime = props.ctx?.[QUERY_RUNTIME] as
        { ssr?: boolean } | undefined;
      hydrationRecords.push({
        locus: 'root',
        ctxKeys: keysOf(props.ctx),
        ctxResultKeys: keysOf(props.ctxResult),
        queryRuntimeSymbolPresent: Object.getOwnPropertySymbols(
          props.ctx ?? {},
        ).includes(QUERY_RUNTIME),
        queryRuntimeSsr: runtime?.ssr,
        apiRoutesKeys: keysOf(props.apiRoutes),
        apiImplementationKeys: keysOf(props.apiImplementations),
      });

      const invokeContextual = () => {
        const contextual = expectRouteHandler(
          props.apiImplementations.contextual,
        );
        const promise = contextual.execute(
          { direct: true, phase: 'hydrated-click' },
          interactionContext,
        );
        void promise.catch(() => undefined);
        interactionPromises.push(promise);
      };

      return (
        <button
          data-public-hydration="contract"
          data-testid="public-hydration-contextual"
          type="button"
          onClick={invokeContextual}
        >
          public hydrate contextual
        </button>
      );
    }

    const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
      .public()
      .api({ contextual: contextualRoute })
      .page({ component: HydratedPublicPage })
      .outlets((outlets) => ({
        main: outlets.outlet('main').segments(() => ({})),
      }));
    const app = createApp({
      appId,
      schema: appSchema,
      routes,
      defaultConfig: { label: 'hydration-control' },
    });
    const preparedApp = prepare(app, {
      config: { label: 'hydration-control' },
    });
    const match = matchAppRoute(routes, new URL('https://example.com/'));
    const { element } = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      appId,
      routes.$paths,
      () => undefined,
      new Map(),
      '/',
      {
        auth: { subject: 'server-private-context' },
        device: { deviceId: 'server-device' },
      },
      {
        auth: okContextResult({ subject: 'server-private-context' }),
        device: okContextResult({ deviceId: 'server-device' }),
      },
      implementations,
      {},
      new QueryClient(),
      '',
      preparedApp.config,
      {},
      { mode: 'ssr' },
    );
    const serverMarkup = renderToString(element);

    expect(serverMarkup).toContain('data-public-hydration="contract"');
    expect(hydrationRecords).toEqual([
      {
        locus: 'root',
        ctxKeys: [],
        ctxResultKeys: [],
        queryRuntimeSymbolPresent: true,
        queryRuntimeSsr: true,
        apiRoutesKeys: ['contextual'],
        apiImplementationKeys: ['contextual'],
      },
    ]);
    expect(implementations.contextual.execute).not.toHaveBeenCalled();
    expect(contextWrite).not.toHaveBeenCalled();

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
    document.head.innerHTML = '<meta name="inkibra-app-mount" content="/">';
    document.body.innerHTML = `<div id="${mountPointId}">${serverMarkup}</div>`;

    try {
      await act(async () => {
        await hydrate({
          preparedApp: {
            ...preparedApp,
            mountPointId,
          },
          source: createSegmentSource('https://example.com/'),
          apiImplementations: implementations,
        });
      });

      expect(document.getElementById(mountPointId)?.innerHTML).toContain(
        'data-public-hydration="contract"',
      );
      expect(hydrationRecords).toEqual([
        {
          locus: 'root',
          ctxKeys: [],
          ctxResultKeys: [],
          queryRuntimeSymbolPresent: true,
          queryRuntimeSsr: true,
          apiRoutesKeys: ['contextual'],
          apiImplementationKeys: ['contextual'],
        },
        {
          locus: 'root',
          ctxKeys: [],
          ctxResultKeys: [],
          queryRuntimeSymbolPresent: true,
          queryRuntimeSsr: false,
          apiRoutesKeys: ['contextual'],
          apiImplementationKeys: ['contextual'],
        },
      ]);
      expect(implementations.contextual.execute).not.toHaveBeenCalled();
      expect(contextWrite).not.toHaveBeenCalled();

      const button = document.querySelector<HTMLButtonElement>(
        '[data-testid="public-hydration-contextual"]',
      );
      expect(button).not.toBeNull();
      if (!button) {
        throw new Error('hydrated public contextual button was not mounted');
      }

      await act(async () => {
        button.click();
        await Promise.resolve();
      });

      expect(interactionPromises).toHaveLength(1);
      await expect(interactionPromises[0]).resolves.toBe(okResponse);
      expect(implementations.contextual.execute).toHaveBeenCalledTimes(1);
      expect(implementations.contextual.execute.mock.calls[0]?.[1]).toEqual(
        interactionContext,
      );
      expect(contextWrite).toHaveBeenCalledTimes(1);
    } finally {
      const hydratedApp = getHydratedApp(appId);
      if (hydratedApp) {
        await act(async () => {
          hydratedApp.root.unmount();
        });
      }
    }
  });

  test('runServerSideRender is authoritative SSR under Happy DOM for public routes', async () => {
    const appId = 'public-shell';
    const harness = createHarness('exercise-public-ssr-guards');
    const shellRecords: ShellContextSnapshot[] = [];
    const contextWrite = mock(() => {});
    const implementations = createImplementationSet(contextWrite);
    const app = createShell(createMatrixRoutes(harness, true), appId);
    const preparedApp = prepare(app);
    const initialStorage = createInitialStorageFixture(appId, 'stored-public', {
      deviceId: 'stored-device',
    });
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });

    const result = await runServerSideRender(
      {
        preparedApp,
        source: createSegmentSource('https://example.com/section/leaf'),
        apiImplementations: implementations as never,
        mountPath: '/',
        mountPointId: 'public-shell-root',
        hydration: 'client',
        sessionContext: { auth: { subject: 'shell-public' } },
        deviceContext: { device: { deviceId: 'shell-device' } },
        ...initialStorage,
      },
      createRecordingShell(shellRecords),
    );

    expect(result.html).toContain('root');
    expect(result.html).toContain('segment');
    expect(result.html).toContain('leaf');
    expect(result.html).toContain('ordinaryOutlet');
    expect(result.html).toContain('shell-context-probe');
    expect(result.html).toContain(`property="${appId}:session" content="{}"`);
    expect(result.html).toContain(`property="${appId}:device" content="{}"`);
    expect(result.html).not.toContain('stored-public');
    expect(result.html).not.toContain('stored-device');
    expect(result.html).not.toContain(
      createContextStorageKey(appId, 'session', 'auth'),
    );
    expect(result.html).not.toContain(
      createContextStorageKey(appId, 'device', 'device'),
    );
    expect(result.finalCodecContext.session).toEqual({});
    expect(result.finalCodecContext.device).toEqual({});
    expect(shellRecords).toEqual([
      {
        callbackFinalCodecContext: {
          session: {},
          device: {},
        },
        renderContext: {
          sessionContext: {},
          deviceContext: {},
          initialSessionStorage: {},
          initialDeviceStorage: {},
        },
      },
    ]);
    expectAllPublicLoaderRows(harness.loaderRecords);
    expectAllPublicRenderRows(harness.renderRecords, 'ssr');
    for (const operations of harness.publicOperations.values()) {
      await expectPublicSsrRejection(
        operations.contextualExecute,
        'ContextualRead',
        'contextual',
      );
      await expectPublicSsrRejection(
        operations.codecFreeExecute,
        'CodecFreePrivate',
        'unbranded',
      );
      await expectPublicSsrRejection(
        operations.contextualMutation,
        'ContextualRead',
        'contextual',
      );
      await expectPromiseStillPendingAfterMicrotask(operations.contextualQuery);
    }
    expect(result.routeShape.publicPrefix).toBe(true);
    expect(implementations.contextual.execute).not.toHaveBeenCalled();
    expect(implementations.codecFree.execute).not.toHaveBeenCalled();
    expect(contextWrite).not.toHaveBeenCalled();
  });

  test('runServerSideRender keeps private route context and implementation shapes under Happy DOM', async () => {
    const appId = 'private-shell';
    const sessionContext = { auth: { subject: 'shell-private' } };
    const deviceContext = { device: { deviceId: 'shell-device' } };
    const initialStorage = createInitialStorageFixture(
      appId,
      'stored-private',
      {
        deviceId: 'stored-device',
      },
    );
    const harness = createHarness('record-only');
    const shellRecords: ShellContextSnapshot[] = [];
    const app = createShell(createMatrixRoutes(harness, false), appId);
    const preparedApp = prepare(app);
    GlobalRegistrator.register({ url: 'https://example.com/section/leaf' });

    const result = await runServerSideRender(
      {
        preparedApp,
        source: createSegmentSource('https://example.com/section/leaf'),
        apiImplementations: createImplementationSet() as never,
        mountPath: '/',
        mountPointId: 'private-shell-root',
        hydration: 'client',
        sessionContext,
        deviceContext,
        ...initialStorage,
      },
      createRecordingShell(shellRecords),
    );

    expect(result.html).toContain('root');
    expect(result.html).toContain('shell-context-probe');
    expect(result.html).toContain(`property="${appId}:session"`);
    expect(result.html).toContain(`property="${appId}:device"`);
    expect(result.html).toContain('stored-private');
    expect(result.html).toContain('stored-device');
    expect(result.finalCodecContext.session).toEqual(sessionContext);
    expect(result.finalCodecContext.device).toEqual(deviceContext);
    expect(shellRecords).toEqual([
      {
        callbackFinalCodecContext: {
          session: sessionContext,
          device: deviceContext,
        },
        renderContext: {
          sessionContext,
          deviceContext,
          initialSessionStorage: initialStorage.initialSessionStorage,
          initialDeviceStorage: initialStorage.initialDeviceStorage,
        },
      },
    ]);
    expectAllPrivateLoaderRows(harness.loaderRecords, [
      ...fullContextKeys,
      'page-presentation',
    ]);
    expectAllPrivateRenderRows(harness.renderRecords, [
      ...fullContextKeys,
      'page-presentation',
    ]);
    expect(result.routeShape.publicPrefix).toBe(false);
  });
});
