/** @jsxImportSource react */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import type { ComponentType } from 'react';
import { act } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import type { IValidation } from 'typia/lib/module';
import { stringPathSchema } from './fixtures/path.schemas';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from '../lib/api-route';
import type { ApiRouteImplementations } from '../lib/app-route';
import { createAppRouteTree } from '../lib/app-routes';
import { start } from '../lib/app-shell-client';
import { AppShell, runServerSideRender } from '../lib/app-shell-server';
import {
  type AnyContextCodec,
  type ContextCodecResult,
  createContextCodec,
  type ReadContextFn,
} from '../lib/context-codec';
import { defineContextSchema } from '../lib/context-schema';
import { createApp } from '../lib/create-app';
import { defineAppSchema } from '../lib/create-app-shared';
import { createQuery } from '../lib/create-query';
import { createContextStorageKey } from '../lib/fetch-provider';
import { createSegmentSource } from '../lib/location-source';
import { renderMatchTree } from '../lib/render';
import { SerializableResult } from '../lib/result';
import { matchAppRoute } from '../lib/route-matcher';
import { strategy } from '../lib/strategy';

type AuthContext = { subject: string } | null;
type DeviceContext = { deviceId: string };
type TestConfig = { label: string };
type ChildVariant = 'plain' | 'sync' | 'lazy';
type MaterializedAuthMode = 'ok' | 'missing' | 'malformed';
type DeferredValue<T = void> = PromiseWithResolvers<T>;

function deferred<T = void>(): DeferredValue<T> {
  return Promise.withResolvers<T>();
}

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function errValidation<T>(data: unknown): IValidation<T> {
  return {
    success: false,
    data,
    errors: [{ path: '$input', expected: 'valid test data', value: data }],
  };
}

const configSchema = defineAppSchema<TestConfig>({
  config(input) {
    if (
      typeof input === 'object' &&
      input !== null &&
      'label' in input &&
      typeof input.label === 'string'
    ) {
      return okValidation({ label: input.label });
    }
    return errValidation<TestConfig>(input);
  },
});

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
  defaultValue: null as AuthContext,
  schema: defineContextSchema<AuthContext>({
    dataValidator(input) {
      if (
        input === null ||
        (typeof input === 'object' &&
          input !== null &&
          'subject' in input &&
          typeof input.subject === 'string')
      ) {
        return okValidation(input as AuthContext);
      }
      return errValidation<AuthContext>(input);
    },
  }),
});

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { deviceId: 'device-default' } satisfies DeviceContext,
  schema: defineContextSchema<DeviceContext>({
    dataValidator(input) {
      if (
        typeof input === 'object' &&
        input !== null &&
        'deviceId' in input &&
        typeof input.deviceId === 'string'
      ) {
        return okValidation({ deviceId: input.deviceId });
      }
      return errValidation<DeviceContext>(input);
    },
  }),
});
const testContextCodecs = { auth: authCodec, device: deviceCodec };

function createOkContextResult<C extends AnyContextCodec>(
  codec: C,
  rawValue: unknown,
): ContextCodecResult<C> {
  const validation = codec.schema.dataValidator(rawValue);
  if (!validation.success) {
    throw new Error(`invalid fixture context "${codec.name}"`);
  }
  return {
    type: 'Ok',
    value: validation.data,
    decodeWarnings: [],
    warnings: [],
  };
}

function createFixtureReadContext(
  appId: string | undefined,
  readRawContext: (codec: AnyContextCodec, appName: string) => unknown,
): ReadContextFn {
  return (readAppId, codec) => {
    if (appId !== undefined && readAppId !== appId) {
      throw new Error(`unexpected app id ${readAppId}`);
    }
    const rawValue = readRawContext(codec, readAppId);
    if (rawValue === undefined) return undefined;
    return createOkContextResult(codec, rawValue);
  };
}

const apiResult = SerializableResult.toOk({ ok: true }, StatusCode.OK);
const apiRouteSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof apiResult
>({
  pathParams: () => okValidation({}),
  pathQuery: () => okValidation({}),
  body: () => okValidation(undefined),
  response: (input) => okValidation(input as typeof apiResult),
});

const establishAuthRoute = createAPIRoute({
  name: 'establishAuth',
  method: HttpMethod.POST,
  path: '/api/deferred/establish-auth',
  schema: apiRouteSchema,
  contextCodec: { auth: authCodec },
});

const childQueryRoute = createAPIRoute({
  name: 'childQuery',
  method: HttpMethod.GET,
  path: '/api/deferred/child-query',
  schema: apiRouteSchema,
  contextCodec: { auth: authCodec },
});

const loaderSchema = {
  response: (input: unknown) =>
    okValidation(input as { subject: string | null; source: 'loader' }),
  error: (input: unknown) => okValidation(input),
};

const childQuery = createQuery({
  apiRoutes: { childQuery: childQueryRoute },
  map: (_args: Record<string, never>, ctx: { auth: AuthContext }) => ({
    childQuery: {
      handle: [
        { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
        ctx,
      ] as const,
      select: { type: 'deferred-child-query', id: 'child' },
    },
  }),
  reduce: () => 'child-query-complete',
  config: { staleTime: 0 },
});

let appCounter = 0;

function subjectOf(value: unknown): string | null {
  if (
    typeof value === 'object' &&
    value !== null &&
    'subject' in value &&
    typeof value.subject === 'string'
  ) {
    return value.subject;
  }
  return null;
}

function recordKeys(value: unknown): string[] {
  return typeof value === 'object' && value !== null ? Object.keys(value) : [];
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function getProp(source: unknown, key: string): unknown {
  return isRecord(source) ? source[key] : undefined;
}

function queryString(value: unknown): IValidation<string> {
  if (typeof value === 'string') {
    return okValidation(value);
  }
  return errValidation<string>(value);
}

function authContextFrom(value: unknown): AuthContext | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  if (
    typeof value === 'object' &&
    value !== null &&
    'subject' in value &&
    typeof value.subject === 'string'
  ) {
    return { subject: value.subject };
  }
  return undefined;
}

function valueFromContextResult(value: unknown): unknown {
  return getProp(value, 'value');
}

function getOutletFromProps(
  props: Record<string, unknown>,
): (name?: string) => ComponentType {
  const getOutlet = props.getOutlet;
  if (typeof getOutlet !== 'function') {
    throw new Error('Router did not provide getOutlet');
  }
  return getOutlet as (name?: string) => ComponentType;
}

function runChildQueryFromProps(props: Record<string, unknown>) {
  const runQuery = props.runQuery;
  if (typeof runQuery !== 'function') {
    throw new Error('Router did not provide runQuery');
  }
  const typedRunQuery = runQuery as (
    query: typeof childQuery,
    args: Record<string, never>,
  ) => unknown;
  typedRunQuery(childQuery, {});
}

function setReactActEnvironment() {
  Reflect.set(globalThis, 'IS_REACT_ACT_ENVIRONMENT', true);
}

async function flushReactEffects() {
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 0);
  await promise;
}

function appShellElement(): React.ReactElement {
  return (
    <AppShell clientScript={null}>
      <AppShell.Head />
      <AppShell.Body>
        <AppShell.MountPoint />
      </AppShell.Body>
    </AppShell>
  );
}

function createImportFn(
  variant: Exclude<ChildVariant, 'plain'>,
  component: ComponentType<never>,
) {
  const importFn = mock(async () => ({ default: component }));
  Object.defineProperty(importFn, 'toString', {
    value: () => `() => import('../lib/__tests__/deferred-child-${variant}')`,
  });
  return importFn;
}

function createApiImplementations() {
  const establishExecute = mock(async () => apiResult);
  const childQueryExecute = mock(async () => apiResult);
  return {
    establishAuth: { route: establishAuthRoute, execute: establishExecute },
    childQuery: { route: childQueryRoute, execute: childQueryExecute },
    spies: { establishExecute, childQueryExecute },
  };
}

function createDeferredRouteFixture(options: {
  variant: ChildVariant;
  resolver: 'gated' | 'rejecting' | 'unused';
  childRunsQuery?: boolean;
  materializedAuthMode?: MaterializedAuthMode;
}) {
  const appId = `deferred-outlet-${options.variant}-${options.resolver}-${++appCounter}`;
  const resolverStarted = deferred<void>();
  const resolverGate = deferred<void>();
  const childRendered = deferred<void>();
  const order: string[] = [];
  let materializedAuth: unknown;
  let resolverStartedResolved = false;
  let childRenderedResolved = false;

  const parentCtxKeys: string[][] = [];
  const parentAuthValues: unknown[] = [];
  const placeholderPropKeys: string[][] = [];
  const placeholderAuthValues: unknown[] = [];
  const resolverBootstrap: Array<{
    ctxKeys: string[];
    ctxValue: AuthContext | undefined;
    ctxResultKeys: string[];
    ctxResultValue: unknown;
    apiKeys: string[];
  }> = [];
  const childLoaderContexts: Array<{
    ctxKeys: string[];
    ctxSubject: string | null;
    ctxResultKeys: string[];
    ctxResultSubject: string | null;
  }> = [];
  const childRenderContexts: Array<{
    ctxKeys: string[];
    ctxSubject: string | null;
    ctxResultKeys: string[];
    ctxResultSubject: string | null;
  }> = [];

  const parentRenderSpy = mock(() => {});
  const placeholderRenderSpy = mock(() => {});
  const childRenderSpy = mock(() => {});
  const childLoaderSpy = mock(() => {});
  const childQueryInvocationSpy = mock(() => {});
  let MainOutletComponent: ComponentType | undefined;
  let MemberOutletComponent: ComponentType | undefined;

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    MainOutletComponent ??= getOutletFromProps(props)('main');
    const MainOutlet = MainOutletComponent;
    return (
      <main data-deferred-root={options.variant}>
        <MainOutlet />
      </main>
    );
  };

  const ParentPage: ComponentType<Record<string, unknown>> = (props) => {
    parentRenderSpy();
    const ctxRecord = getProp(props, 'ctx');
    parentCtxKeys.push(recordKeys(ctxRecord));
    parentAuthValues.push(getProp(ctxRecord, 'auth'));
    MemberOutletComponent ??= getOutletFromProps(props)('member');
    const MemberOutlet = MemberOutletComponent;
    return (
      <section data-deferred-parent={options.variant}>
        parent {options.variant}
        <MemberOutlet />
      </section>
    );
  };

  const Placeholder: ComponentType<Record<string, unknown>> = (props) => {
    placeholderRenderSpy();
    placeholderPropKeys.push(Object.keys(props));
    placeholderAuthValues.push(props.auth ?? props.ctx);
    return (
      <span data-deferred-placeholder={options.variant}>
        placeholder {options.variant}
      </span>
    );
  };

  const ChildPage: ComponentType<Record<string, unknown>> = (props) => {
    childRenderSpy();
    order.push('child-render');
    const ctxRecord = getProp(props, 'ctx');
    const ctxResultRecord = getProp(props, 'ctxResult');
    const ctxAuth = getProp(ctxRecord, 'auth');
    const ctxResultAuth = getProp(ctxResultRecord, 'auth');
    childRenderContexts.push({
      ctxKeys: recordKeys(ctxRecord),
      ctxSubject: subjectOf(ctxAuth),
      ctxResultKeys: recordKeys(ctxResultRecord),
      ctxResultSubject: subjectOf(valueFromContextResult(ctxResultAuth)),
    });
    if (options.childRunsQuery) {
      childQueryInvocationSpy();
      runChildQueryFromProps(props);
    }
    if (!childRenderedResolved) {
      childRenderedResolved = true;
      childRendered.resolve();
    }
    return (
      <span data-deferred-child={options.variant}>
        child {options.variant} {subjectOf(ctxAuth)}
      </span>
    );
  };

  const strategyChildPage = ChildPage as unknown as ComponentType<never>;
  const importFn =
    options.variant === 'plain'
      ? undefined
      : createImportFn(options.variant, strategyChildPage);
  const childComponent =
    options.variant === 'plain'
      ? ChildPage
      : options.variant === 'sync'
        ? strategy.sync(importFn!)
        : strategy.lazy(importFn!);

  const resolve = async (args: {
    ctx: Record<string, unknown>;
    ctxResult: Record<string, { value?: unknown }>;
    api: Record<string, unknown>;
  }) => {
    order.push('resolver:start');
    resolverBootstrap.push({
      ctxKeys: Object.keys(args.ctx),
      ctxValue: authContextFrom(args.ctx.auth),
      ctxResultKeys: Object.keys(args.ctxResult),
      ctxResultValue: args.ctxResult.auth,
      apiKeys: Object.keys(args.api),
    });
    if (!resolverStartedResolved) {
      resolverStartedResolved = true;
      resolverStarted.resolve();
    }
    if (options.resolver === 'unused') {
      throw new Error('SSR must not run deferred resolver');
    }
    await resolverGate.promise;
    if (options.resolver === 'rejecting') {
      order.push('resolver:reject');
      throw new Error('deferred resolver rejected');
    }
    const materializedAuthMode = options.materializedAuthMode ?? 'ok';
    if (materializedAuthMode === 'missing') {
      materializedAuth = undefined;
      order.push('resolver:materialized-missing');
      return;
    }
    if (materializedAuthMode === 'malformed') {
      materializedAuth = { subject: 42 };
      order.push('resolver:materialized-malformed');
      return;
    }
    materializedAuth = { subject: `materialized-${options.variant}` };
    order.push('resolver:materialized-write');
  };

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .public()
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        parent: segments
          .segment('parent')
          .page({ component: ParentPage })
          .outlets((parentOutlets) => ({
            member: parentOutlets
              .deferred('member', {
                context: ['auth'] as const,
                api: { establishAuth: establishAuthRoute },
                resolve,
                placeholder: Placeholder,
              })
              .segments((deferredSegments) => ({
                '': deferredSegments
                  .leaf('')
                  .api({ childQuery: childQueryRoute })
                  .page<typeof loaderSchema>({
                    component: childComponent,
                    loader: {
                      schema: loaderSchema,
                      load: async (_api, { ctx, ctxResult }) => {
                        childLoaderSpy();
                        order.push('child-loader');
                        childLoaderContexts.push({
                          ctxKeys: Object.keys(ctx),
                          ctxSubject: subjectOf(ctx.auth),
                          ctxResultKeys: Object.keys(ctxResult),
                          ctxResultSubject: subjectOf(ctxResult.auth?.value),
                        });
                        return SerializableResult.toOk(
                          {
                            subject: subjectOf(ctx.auth),
                            source: 'loader' as const,
                          },
                          StatusCode.OK,
                        );
                      },
                    },
                  }),
                child: deferredSegments
                  .leaf('child')
                  .api({ childQuery: childQueryRoute })
                  .page<typeof loaderSchema>({
                    component: childComponent,
                    loader: {
                      schema: loaderSchema,
                      load: async (_api, { ctx, ctxResult }) => {
                        childLoaderSpy();
                        order.push('child-loader');
                        childLoaderContexts.push({
                          ctxKeys: Object.keys(ctx),
                          ctxSubject: subjectOf(ctx.auth),
                          ctxResultKeys: Object.keys(ctxResult),
                          ctxResultSubject: subjectOf(ctxResult.auth?.value),
                        });
                        return SerializableResult.toOk(
                          {
                            subject: subjectOf(ctx.auth),
                            source: 'loader' as const,
                          },
                          StatusCode.OK,
                        );
                      },
                    },
                  }),
              })),
          })),
      })),
    }));

  const app = createApp({
    appId,
    schema: configSchema,
    routes,
    defaultConfig: { label: 'default' },
  });
  const api = createApiImplementations();
  const readContext = createFixtureReadContext(appId, (codec) => {
    order.push(
      `read:${codec.name}:${materializedAuth ? 'materialized' : 'missing'}`,
    );
    if (codec.name === 'auth') {
      return materializedAuth;
    }
    if (codec.name === 'device') {
      return { deviceId: `${codec.scope}-device` };
    }
    return undefined;
  });

  const createDeferredRuntime = () => ({
    appName: appId,
    contextCodecs: testContextCodecs,
    readContext,
    apiImplementations: {
      establishAuth: api.establishAuth,
      childQuery: api.childQuery,
    },
  });
  const deferredRuntime = createDeferredRuntime();
  const renderPath = (
    path: '/app/parent' | '/app/parent/child',
    renderOptions?: { reconstructRuntime?: boolean },
  ) => {
    const match = matchAppRoute(
      routes,
      new URL(`https://example.com${path}`),
      '/app',
    );
    const { element } = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      appId,
      routes.$paths,
      () => {},
      new Map(),
      path,
      {},
      {},
      {
        establishAuth: api.establishAuth,
        childQuery: api.childQuery,
      },
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime: renderOptions?.reconstructRuntime
          ? createDeferredRuntime()
          : deferredRuntime,
      },
    );
    return element;
  };

  return {
    appId,
    app,
    routes,
    api,
    readContext,
    renderPath,
    materializedAuth: () => materializedAuth,
    resolverGate,
    resolverStarted,
    childRendered,
    order,
    importFn,
    parentCtxKeys,
    parentAuthValues,
    placeholderPropKeys,
    placeholderAuthValues,
    resolverBootstrap,
    childLoaderContexts,
    childRenderContexts,
    spies: {
      parentRenderSpy,
      placeholderRenderSpy,
      childRenderSpy,
      childLoaderSpy,
      childQueryInvocationSpy,
    },
  };
}

type NavigationChild = 'a' | 'b';
type NavigationLoaderPayload = {
  child: NavigationChild;
  subject: string | null;
  source: 'loader';
};

const navigationLoaderSchema = {
  response: (input: unknown) => okValidation(input as NavigationLoaderPayload),
  error: (input: unknown) => okValidation(input),
};

function navigationChildFrom(value: unknown): NavigationChild | undefined {
  return value === 'a' || value === 'b' ? value : undefined;
}

function navigationLoaderPayloadFromProps(
  props: Record<string, unknown>,
): NavigationLoaderPayload | undefined {
  const loaderData = getProp(props, 'loaderData');
  if (!isRecord(loaderData) || loaderData.type !== 'Ok') return undefined;
  const value = getProp(loaderData, 'value');
  if (!isRecord(value)) return undefined;
  const child = navigationChildFrom(getProp(value, 'child'));
  const source = getProp(value, 'source');
  if (!child || source !== 'loader') return undefined;
  return {
    child,
    source,
    subject: subjectOf(value),
  };
}

function createDeferredNavigationFixture(options?: {
  aLoaderRejectsAfterGate?: boolean;
  bPreloadRejects?: boolean;
}) {
  const appId = `deferred-navigation-${++appCounter}`;
  const aLoaderStarted = deferred<void>();
  const aLoaderGate = deferred<void>();
  const bLoaderStarted = deferred<void>();
  const bLoaderGate = deferred<void>();
  const aRendered = deferred<void>();
  const bRendered = deferred<void>();
  const order: string[] = [];
  const childRenderPayloads: Array<{
    child: NavigationChild;
    loaderChild: NavigationChild | undefined;
    subject: string | null | undefined;
  }> = [];
  let materializedAuth: AuthContext | undefined;
  let aLoaderStartedResolved = false;
  let bLoaderStartedResolved = false;
  let aRenderedResolved = false;
  let bRenderedResolved = false;

  const parentRenderSpy = mock(() => {});
  const placeholderRenderSpy = mock(() => {});
  const aRenderSpy = mock(() => {});
  const bRenderSpy = mock(() => {});
  const aLoaderSpy = mock(() => {});
  const bLoaderSpy = mock(() => {});
  let MainOutletComponent: ComponentType | undefined;
  let MemberOutletComponent: ComponentType | undefined;

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    MainOutletComponent ??= getOutletFromProps(props)('main');
    const MainOutlet = MainOutletComponent;
    return (
      <main data-deferred-navigation-root={appId}>
        <MainOutlet />
      </main>
    );
  };

  const ParentPage: ComponentType<Record<string, unknown>> = (props) => {
    parentRenderSpy();
    MemberOutletComponent ??= getOutletFromProps(props)('member');
    const MemberOutlet = MemberOutletComponent;
    return (
      <section data-deferred-navigation-parent={appId}>
        <MemberOutlet />
      </section>
    );
  };

  const Placeholder: ComponentType = () => {
    placeholderRenderSpy();
    return <span data-deferred-navigation-placeholder={appId}>loading</span>;
  };

  const createChildPage = (child: NavigationChild) => {
    const ChildPage: ComponentType<Record<string, unknown>> = (props) => {
      const payload = navigationLoaderPayloadFromProps(props);
      childRenderPayloads.push({
        child,
        loaderChild: payload?.child,
        subject: payload?.subject,
      });
      order.push(`${child}:render:${payload?.child ?? 'missing'}`);
      if (child === 'a') {
        aRenderSpy();
        if (!aRenderedResolved) {
          aRenderedResolved = true;
          aRendered.resolve();
        }
      } else {
        bRenderSpy();
        if (!bRenderedResolved) {
          bRenderedResolved = true;
          bRendered.resolve();
        }
      }
      return (
        <span data-deferred-navigation-child={child}>
          child {child} loader {payload?.child ?? 'missing'}{' '}
          {payload?.subject ?? 'missing'}
        </span>
      );
    };
    return ChildPage;
  };

  const APage = createChildPage('a');
  const BPage = createChildPage('b');
  const bImportFn = mock(async () => {
    order.push('b:preload');
    if (options?.bPreloadRejects) {
      throw new Error('deferred navigation B preload failed');
    }
    return { default: BPage as ComponentType<never> };
  });
  Object.defineProperty(bImportFn, 'toString', {
    value: () => "() => import('../lib/__tests__/deferred-navigation-b')",
  });

  const createChildLoader = (child: NavigationChild) => ({
    schema: navigationLoaderSchema,
    load: async () => {
      if (child === 'a') {
        aLoaderSpy();
      } else {
        bLoaderSpy();
      }
      order.push(`${child}:loader:start`);
      if (child === 'a' && options?.aLoaderRejectsAfterGate) {
        if (!aLoaderStartedResolved) {
          aLoaderStartedResolved = true;
          aLoaderStarted.resolve();
        }
        await aLoaderGate.promise;
        order.push('a:loader:reject');
        throw new Error('deferred navigation A loader failed after navigation');
      }
      if (child === 'b') {
        if (!bLoaderStartedResolved) {
          bLoaderStartedResolved = true;
          bLoaderStarted.resolve();
        }
        await bLoaderGate.promise;
      }
      order.push(`${child}:loader:finish`);
      return SerializableResult.toOk(
        {
          child,
          subject: subjectOf(materializedAuth),
          source: 'loader' as const,
        },
        StatusCode.OK,
      );
    },
  });

  const resolve = async () => {
    order.push('resolver:start');
    materializedAuth = { subject: 'materialized-navigation' };
    order.push('resolver:materialized-write');
  };

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .public()
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        parent: segments
          .segment('parent')
          .page({ component: ParentPage })
          .outlets((parentOutlets) => ({
            member: parentOutlets
              .deferred('member', {
                context: ['auth'] as const,
                api: { establishAuth: establishAuthRoute },
                resolve,
                placeholder: Placeholder,
              })
              .segments((deferredSegments) => ({
                a: deferredSegments
                  .leaf('a')
                  .page<typeof navigationLoaderSchema>({
                    component: APage,
                    loader: createChildLoader('a'),
                  }),
                b: deferredSegments
                  .segment('b')
                  .page<typeof navigationLoaderSchema>({
                    component: BPage,
                    loader: createChildLoader('b'),
                  })
                  .outlets((bOutlets) => ({
                    main: bOutlets.outlet('main').segments((bSegments) => ({
                      details: bSegments.leaf('details').page({
                        component: strategy.sync(bImportFn),
                      }),
                    })),
                  })),
              })),
          })),
      })),
    }));

  const api = createApiImplementations();
  const readContext = createFixtureReadContext(appId, (codec) => {
    if (codec.name === 'auth') return materializedAuth;
    if (codec.name === 'device') return { deviceId: 'navigation-device' };
    return undefined;
  });
  const deferredRuntime = {
    appName: appId,
    contextCodecs: testContextCodecs,
    readContext,
    apiImplementations: {
      establishAuth: api.establishAuth,
    },
  };
  const renderPath = (
    path: '/app/parent' | '/app/parent/a' | '/app/parent/b/details',
  ) => {
    const match = matchAppRoute(
      routes,
      new URL(`https://example.com${path}`),
      '/app',
    );
    const { element } = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      appId,
      routes.$paths,
      () => {},
      new Map(),
      path,
      {},
      {},
      {
        establishAuth: api.establishAuth,
      },
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime,
      },
    );
    return element;
  };

  return {
    renderPath,
    aLoaderStarted,
    aLoaderGate,
    bLoaderStarted,
    bLoaderGate,
    aRendered,
    bRendered,
    order,
    childRenderPayloads,
    spies: {
      parentRenderSpy,
      placeholderRenderSpy,
      aRenderSpy,
      bRenderSpy,
      aLoaderSpy,
      bLoaderSpy,
      bImportFn,
    },
  };
}

type IdentityLoaderPayload = {
  itemId: string;
  view: string;
  subject: string | null;
  source: 'loader';
};

const identityLoaderSchema = {
  response: (input: unknown) => okValidation(input as IdentityLoaderPayload),
  error: (input: unknown) => okValidation(input),
};

function identityViewFromQuery(query: unknown): string | undefined {
  const memberQuery = getProp(query, 'member');
  const view = getProp(memberQuery, 'view');
  return typeof view === 'string' ? view : undefined;
}

function identityLoaderPayloadFromProps(
  props: Record<string, unknown>,
): IdentityLoaderPayload | undefined {
  const loaderData = getProp(props, 'loaderData');
  if (!isRecord(loaderData) || loaderData.type !== 'Ok') return undefined;
  const value = getProp(loaderData, 'value');
  if (!isRecord(value) || getProp(value, 'source') !== 'loader') {
    return undefined;
  }
  const itemId = getProp(value, 'itemId');
  const view = getProp(value, 'view');
  if (typeof itemId !== 'string' || typeof view !== 'string') {
    return undefined;
  }
  return {
    itemId,
    view,
    subject: subjectOf(value),
    source: 'loader',
  };
}

function createDeferredIdentityFixture() {
  const appId = `deferred-identity-${++appCounter}`;
  const loaderInvocations: Array<{
    itemId: string;
    view: string;
    release: () => void;
  }> = [];
  const childRenderPayloads: Array<{
    paramItemId: string | undefined;
    queryView: string | undefined;
    loaderItemId: string | undefined;
    loaderView: string | undefined;
    subject: string | null | undefined;
  }> = [];
  const renderWaiters: Array<{ count: number; resolve: () => void }> = [];
  let materializedAuth: AuthContext | undefined;
  let MainOutletComponent: ComponentType | undefined;

  const placeholderRenderSpy = mock(() => {});
  const childRenderSpy = mock(() => {});
  const childLoaderSpy = mock(() => {});

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    MainOutletComponent ??= getOutletFromProps(props)('main');
    const MainOutlet = MainOutletComponent;
    return (
      <main data-deferred-identity-root={appId}>
        <MainOutlet />
      </main>
    );
  };

  const ItemsPage: ComponentType<Record<string, unknown>> = (props) => {
    const MemberOutlet = getOutletFromProps(props)('member');
    return (
      <section data-deferred-identity-parent={appId}>
        <MemberOutlet />
      </section>
    );
  };

  const Placeholder: ComponentType = () => {
    placeholderRenderSpy();
    return <span data-deferred-identity-placeholder={appId}>loading</span>;
  };

  const ChildPage: ComponentType<Record<string, unknown>> = (props) => {
    childRenderSpy();
    const params = getProp(props, 'params');
    const paramItemId = getProp(params, 'itemId');
    const queryView = identityViewFromQuery(getProp(props, 'query'));
    const payload = identityLoaderPayloadFromProps(props);
    childRenderPayloads.push({
      paramItemId: typeof paramItemId === 'string' ? paramItemId : undefined,
      queryView,
      loaderItemId: payload?.itemId,
      loaderView: payload?.view,
      subject: payload?.subject,
    });
    for (const waiter of renderWaiters.splice(0)) {
      if (childRenderPayloads.length >= waiter.count) {
        waiter.resolve();
      } else {
        renderWaiters.push(waiter);
      }
    }
    return (
      <span data-deferred-identity-child={appId}>
        item {typeof paramItemId === 'string' ? paramItemId : 'missing'} query{' '}
        {queryView ?? 'missing'} loader {payload?.itemId ?? 'missing'}{' '}
        {payload?.view ?? 'missing'} {payload?.subject ?? 'missing'}
      </span>
    );
  };

  const resolve = async () => {
    materializedAuth = { subject: 'materialized-identity' };
  };

  const createChildLoader = () => ({
    schema: identityLoaderSchema,
    load: async (
      _api: ApiRouteImplementations<Record<string, never>>,
      {
        params,
        query,
        ctx,
      }: {
        params: Record<string, string>;
        query: Record<string, unknown>;
        ctx: { auth?: AuthContext };
      },
    ) => {
      childLoaderSpy();
      const itemId = params.itemId ?? 'missing';
      const view = identityViewFromQuery(query) ?? 'missing';
      const gate = deferred<void>();
      loaderInvocations.push({
        itemId,
        view,
        release: gate.resolve,
      });
      await gate.promise;
      return SerializableResult.toOk(
        {
          itemId,
          view,
          subject: subjectOf(ctx.auth),
          source: 'loader' as const,
        },
        StatusCode.OK,
      );
    },
  });

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .public()
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        items: segments
          .segment('items')
          .page({ component: ItemsPage })
          .outlets((parentOutlets) => ({
            member: parentOutlets
              .deferred('member', {
                context: ['auth'] as const,
                querySchema: { view: queryString },
                resolve,
                placeholder: Placeholder,
              })
              .segments((deferredSegments) => ({
                ':itemId': deferredSegments
                  .leaf(':itemId', { schema: stringPathSchema })
                  .page<typeof identityLoaderSchema>({
                    component: ChildPage,
                    loader: createChildLoader(),
                  }),
              })),
          })),
      })),
    }));

  const readContext = createFixtureReadContext(appId, (codec) => {
    if (codec.name === 'auth') return materializedAuth;
    if (codec.name === 'device') return { deviceId: 'identity-device' };
    return undefined;
  });
  const deferredRuntime = {
    appName: appId,
    contextCodecs: testContextCodecs,
    readContext,
    apiImplementations: {},
  };
  const renderPath = (path: string) => {
    const match = matchAppRoute(
      routes,
      new URL(`https://example.com${path}`),
      '/app',
    );
    const { element } = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      appId,
      routes.$paths,
      () => {},
      new Map(),
      path,
      {},
      {},
      {},
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime,
      },
    );
    return element;
  };
  const waitForRenderCount = (count: number) => {
    if (childRenderPayloads.length >= count) return Promise.resolve();
    const waiter = deferred<void>();
    renderWaiters.push({ count, resolve: waiter.resolve });
    return waiter.promise;
  };

  return {
    renderPath,
    waitForRenderCount,
    loaderInvocations,
    childRenderPayloads,
    spies: {
      placeholderRenderSpy,
      childRenderSpy,
      childLoaderSpy,
    },
  };
}

type BoundaryParent = 'alpha' | 'bravo';

function createDeferredBoundaryIdentityFixture(options?: {
  bravoMaterializedAuthMode?: 'ok' | 'missing';
}) {
  const appId = `deferred-boundary-identity-${++appCounter}`;
  const order: string[] = [];
  const resolverGates: Record<BoundaryParent, DeferredValue> = {
    alpha: deferred(),
    bravo: deferred(),
  };
  const resolverStarted: Record<BoundaryParent, DeferredValue> = {
    alpha: deferred(),
    bravo: deferred(),
  };
  const resolverStartedResolved: Record<BoundaryParent, boolean> = {
    alpha: false,
    bravo: false,
  };
  const loaderInvocations: Array<{
    parent: BoundaryParent;
    itemId: string;
    view: string;
    subject: string | null;
    release: () => void;
  }> = [];
  const childRenderPayloads: Array<{
    paramItemId: string | undefined;
    queryView: string | undefined;
    loaderItemId: string | undefined;
    loaderView: string | undefined;
    subject: string | null | undefined;
  }> = [];
  const loaderWaiters: Array<{ count: number; resolve: () => void }> = [];
  const renderWaiters: Array<{ count: number; resolve: () => void }> = [];
  let materializedAuth: unknown;

  const placeholderRenderSpy = mock(() => {});
  const childRenderSpy = mock(() => {});
  const childLoaderSpy = mock(() => {});

  const resolveLoaderWaiters = () => {
    for (const waiter of loaderWaiters.splice(0)) {
      if (loaderInvocations.length >= waiter.count) {
        waiter.resolve();
      } else {
        loaderWaiters.push(waiter);
      }
    }
  };

  const resolveRenderWaiters = () => {
    for (const waiter of renderWaiters.splice(0)) {
      if (childRenderPayloads.length >= waiter.count) {
        waiter.resolve();
      } else {
        renderWaiters.push(waiter);
      }
    }
  };

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    const MainOutlet = getOutletFromProps(props)('main');
    return (
      <main data-deferred-boundary-root={appId}>
        <MainOutlet />
      </main>
    );
  };

  const ShellPage: ComponentType<Record<string, unknown>> = (props) => {
    const SectionOutlet = getOutletFromProps(props)('section');
    return (
      <section data-deferred-boundary-shell={appId}>
        <SectionOutlet />
      </section>
    );
  };

  const BoundaryParentPage: ComponentType<Record<string, unknown>> = (
    props,
  ) => {
    const MemberOutlet = getOutletFromProps(props)('member');
    return (
      <article data-deferred-boundary-parent={appId}>
        <MemberOutlet />
      </article>
    );
  };

  const Placeholder: ComponentType = () => {
    placeholderRenderSpy();
    return <span data-deferred-boundary-placeholder={appId}>loading</span>;
  };

  const ChildPage: ComponentType<Record<string, unknown>> = (props) => {
    childRenderSpy();
    const params = getProp(props, 'params');
    const paramItemId = getProp(params, 'itemId');
    const queryView = identityViewFromQuery(getProp(props, 'query'));
    const payload = identityLoaderPayloadFromProps(props);
    childRenderPayloads.push({
      paramItemId: typeof paramItemId === 'string' ? paramItemId : undefined,
      queryView,
      loaderItemId: payload?.itemId,
      loaderView: payload?.view,
      subject: payload?.subject,
    });
    resolveRenderWaiters();
    return (
      <span data-deferred-boundary-child={appId}>
        item {typeof paramItemId === 'string' ? paramItemId : 'missing'} query{' '}
        {queryView ?? 'missing'} loader {payload?.itemId ?? 'missing'}{' '}
        {payload?.view ?? 'missing'} {payload?.subject ?? 'missing'}
      </span>
    );
  };

  const strategyChildPage: ComponentType<never> = ChildPage;
  const createBoundaryImportFn = (parent: BoundaryParent) => {
    const importFn = mock(async () => {
      order.push(`${parent}:preload`);
      return { default: strategyChildPage };
    });
    Object.defineProperty(importFn, 'toString', {
      value: () =>
        `() => import('../lib/__tests__/deferred-boundary-${parent}')`,
    });
    return importFn;
  };
  const alphaImportFn = createBoundaryImportFn('alpha');
  const bravoImportFn = createBoundaryImportFn('bravo');

  const createResolve = (parent: BoundaryParent) => async () => {
    order.push(`${parent}:resolver:start`);
    if (!resolverStartedResolved[parent]) {
      resolverStartedResolved[parent] = true;
      resolverStarted[parent].resolve();
    }
    await resolverGates[parent].promise;
    if (
      parent === 'bravo' &&
      options?.bravoMaterializedAuthMode === 'missing'
    ) {
      materializedAuth = undefined;
      order.push(`${parent}:resolver:materialized-missing`);
      return;
    }
    materializedAuth = { subject: `materialized-${parent}` };
    order.push(`${parent}:resolver:materialized-write`);
  };

  const createChildLoader = (parent: BoundaryParent) => ({
    schema: identityLoaderSchema,
    load: async (
      _api: ApiRouteImplementations<Record<string, never>>,
      {
        params,
        query,
        ctx,
      }: {
        params: Record<string, string>;
        query: Record<string, unknown>;
        ctx: { auth?: AuthContext };
      },
    ) => {
      childLoaderSpy();
      const itemId = params.itemId ?? 'missing';
      const view = identityViewFromQuery(query) ?? 'missing';
      const subject = subjectOf(ctx.auth);
      const gate = deferred<void>();
      order.push(`${parent}:loader:start:${subject ?? 'missing'}`);
      loaderInvocations.push({
        parent,
        itemId,
        view,
        subject,
        release: gate.resolve,
      });
      resolveLoaderWaiters();
      await gate.promise;
      order.push(`${parent}:loader:finish`);
      return SerializableResult.toOk(
        {
          itemId,
          view,
          subject,
          source: 'loader' as const,
        },
        StatusCode.OK,
      );
    },
  });

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .public()
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        shell: segments
          .segment('shell')
          .page({ component: ShellPage })
          .outlets((shellOutlets) => ({
            section: shellOutlets.outlet('section').segments((section) => ({
              alpha: section
                .segment('alpha')
                .page({ component: BoundaryParentPage })
                .outlets((parentOutlets) => ({
                  member: parentOutlets
                    .deferred('member', {
                      context: ['auth'] as const,
                      querySchema: { view: queryString },
                      resolve: createResolve('alpha'),
                      placeholder: Placeholder,
                    })
                    .segments((deferredSegments) => ({
                      ':itemId': deferredSegments
                        .leaf(':itemId', { schema: stringPathSchema })
                        .page<typeof identityLoaderSchema>({
                          component: strategy.sync(alphaImportFn),
                          loader: createChildLoader('alpha'),
                        }),
                    })),
                })),
              bravo: section
                .segment('bravo')
                .page({ component: BoundaryParentPage })
                .outlets((parentOutlets) => ({
                  member: parentOutlets
                    .deferred('member', {
                      context: ['auth'] as const,
                      querySchema: { view: queryString },
                      resolve: createResolve('bravo'),
                      placeholder: Placeholder,
                    })
                    .segments((deferredSegments) => ({
                      ':itemId': deferredSegments
                        .leaf(':itemId', { schema: stringPathSchema })
                        .page<typeof identityLoaderSchema>({
                          component: strategy.sync(bravoImportFn),
                          loader: createChildLoader('bravo'),
                        }),
                    })),
                })),
            })),
          })),
      })),
    }));

  const readContext = createFixtureReadContext(appId, (codec) => {
    if (codec.name === 'auth') return materializedAuth;
    if (codec.name === 'device') return { deviceId: 'boundary-device' };
    return undefined;
  });
  const deferredRuntime = {
    appName: appId,
    contextCodecs: testContextCodecs,
    readContext,
    apiImplementations: {},
  };
  const renderPath = (path: string) => {
    const match = matchAppRoute(
      routes,
      new URL(`https://example.com${path}`),
      '/app',
    );
    const { element } = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      appId,
      routes.$paths,
      () => {},
      new Map(),
      path,
      {},
      {},
      {},
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime,
      },
    );
    return element;
  };
  const waitForLoaderCount = (count: number) => {
    if (loaderInvocations.length >= count) return Promise.resolve();
    const waiter = deferred<void>();
    loaderWaiters.push({ count, resolve: waiter.resolve });
    return waiter.promise;
  };
  const waitForRenderCount = (count: number) => {
    if (childRenderPayloads.length >= count) return Promise.resolve();
    const waiter = deferred<void>();
    renderWaiters.push({ count, resolve: waiter.resolve });
    return waiter.promise;
  };

  return {
    renderPath,
    resolverGates,
    resolverStarted,
    waitForLoaderCount,
    waitForRenderCount,
    loaderInvocations,
    childRenderPayloads,
    order,
    importFns: {
      alpha: alphaImportFn,
      bravo: bravoImportFn,
    },
    spies: {
      placeholderRenderSpy,
      childRenderSpy,
      childLoaderSpy,
    },
  };
}

type StorageBootstrapSnapshot = {
  authValue: AuthContext | undefined;
  authResultType: unknown;
  authResultValue: unknown;
  authErrorType: unknown;
  authErrorMessage: unknown;
  deviceValue: DeviceContext | undefined;
  deviceResultType: unknown;
  deviceResultValue: unknown;
  deviceErrorType: unknown;
};

function contextResultField(
  ctxResult: Record<string, unknown>,
  contextKey: string,
  field: string,
): unknown {
  return getProp(getProp(ctxResult, contextKey), field);
}

function snapshotStorageBootstrap(
  ctx: Record<string, unknown>,
  ctxResult: Record<string, unknown>,
): StorageBootstrapSnapshot {
  const authError = contextResultField(ctxResult, 'auth', 'error');
  const deviceError = contextResultField(ctxResult, 'device', 'error');
  return {
    authValue: authContextFrom(ctx.auth),
    authResultType: contextResultField(ctxResult, 'auth', 'type'),
    authResultValue: contextResultField(ctxResult, 'auth', 'value'),
    authErrorType: getProp(authError, 'type'),
    authErrorMessage: getProp(authError, 'message'),
    deviceValue:
      isRecord(ctx.device) && typeof ctx.device.deviceId === 'string'
        ? { deviceId: ctx.device.deviceId }
        : undefined,
    deviceResultType: contextResultField(ctxResult, 'device', 'type'),
    deviceResultValue: contextResultField(ctxResult, 'device', 'value'),
    deviceErrorType: getProp(deviceError, 'type'),
  };
}

type StorageInput =
  Record<string, string> | ((appId: string) => Record<string, string>);

function resolveStorageInput(
  input: StorageInput | undefined,
  appId: string,
): Record<string, string> | undefined {
  return typeof input === 'function' ? input(appId) : input;
}

async function runStorageBootstrapCase(options: {
  name: string;
  initialSessionStorage?: StorageInput;
  initialDeviceStorage?: StorageInput;
  readContext?: ReadContextFn;
}) {
  const appId = `deferred-storage-${options.name}-${++appCounter}`;
  const resolverStarted = deferred<void>();
  const snapshots: StorageBootstrapSnapshot[] = [];
  let resolverStartedResolved = false;
  const initialSessionStorage = resolveStorageInput(
    options.initialSessionStorage,
    appId,
  );
  const initialDeviceStorage = resolveStorageInput(
    options.initialDeviceStorage,
    appId,
  );

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    const MainOutlet = getOutletFromProps(props)('main');
    return (
      <main data-deferred-storage-root={options.name}>
        <MainOutlet />
      </main>
    );
  };
  const ParentPage: ComponentType<Record<string, unknown>> = (props) => {
    const MemberOutlet = getOutletFromProps(props)('member');
    return <MemberOutlet />;
  };
  const Placeholder: ComponentType = () => (
    <span data-deferred-storage-placeholder={options.name}>loading</span>
  );
  const ChildPage: ComponentType = () => (
    <span data-deferred-storage-child={options.name}>child</span>
  );

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        parent: segments
          .segment('parent')
          .page({ component: ParentPage })
          .outlets((parentOutlets) => ({
            member: parentOutlets
              .deferred('member', {
                context: ['auth', 'device'] as const,
                resolve: async ({ ctx, ctxResult }) => {
                  snapshots.push(snapshotStorageBootstrap(ctx, ctxResult));
                  if (!resolverStartedResolved) {
                    resolverStartedResolved = true;
                    resolverStarted.resolve();
                  }
                },
                placeholder: Placeholder,
              })
              .segments((deferredSegments) => ({
                child: deferredSegments
                  .leaf('child')
                  .page({ component: ChildPage }),
              })),
          })),
      })),
    }));

  const app = createApp({
    appId,
    schema: configSchema,
    routes,
    defaultConfig: { label: 'default' },
  });

  await GlobalRegistrator.unregister().catch(() => undefined);
  GlobalRegistrator.register({
    url: 'https://example.com/app/parent/child',
  });
  document.head.innerHTML = '<meta name="inkibra-app-mount" content="/app">';
  document.body.innerHTML = `<div id="${options.name}-root"></div>`;
  setReactActEnvironment();
  await act(async () => {
    await start({
      app,
      config: { label: 'client' },
      source: createSegmentSource(window.location.href),
      apiImplementations: {},
      readContext: options.readContext,
      initialSessionStorage,
      initialDeviceStorage,
      mountPointId: `${options.name}-root`,
      mountPath: '/app',
    });
  });
  await resolverStarted.promise;
  await act(async () => {
    await flushReactEffects();
  });

  return { appId, snapshots };
}

type UnmountRejectionMode = 'resolver' | 'child-load';

function createUnmountRejectionFixture(mode: UnmountRejectionMode) {
  const appId = `deferred-unmount-${mode}-${++appCounter}`;
  const resolverStarted = deferred<void>();
  const resolverGate = deferred<void>();
  const childLoadStarted = deferred<void>();
  const childLoadGate = deferred<void>();
  const childRenderSpy = mock(() => {});
  const order: string[] = [];
  let materializedAuth: AuthContext | undefined;
  let resolverStartedResolved = false;
  let childLoadStartedResolved = false;

  const RootPage: ComponentType<Record<string, unknown>> = (props) => {
    const MainOutlet = getOutletFromProps(props)('main');
    return <MainOutlet />;
  };
  const ParentPage: ComponentType<Record<string, unknown>> = (props) => {
    const MemberOutlet = getOutletFromProps(props)('member');
    return <MemberOutlet />;
  };
  const Placeholder: ComponentType = () => (
    <span data-deferred-unmount-placeholder={mode}>loading</span>
  );
  const ChildPage: ComponentType = () => {
    childRenderSpy();
    return <span data-deferred-unmount-child={mode}>child</span>;
  };
  const childImportFn = mock(async () => {
    order.push('child-load:start');
    if (!childLoadStartedResolved) {
      childLoadStartedResolved = true;
      childLoadStarted.resolve();
    }
    await childLoadGate.promise;
    return { default: ChildPage as ComponentType<never> };
  });
  Object.defineProperty(childImportFn, 'toString', {
    value: () => "() => import('../lib/__tests__/deferred-unmount-child')",
  });

  const resolve = async () => {
    order.push('resolver:start');
    if (!resolverStartedResolved) {
      resolverStartedResolved = true;
      resolverStarted.resolve();
    }
    if (mode === 'resolver') {
      await resolverGate.promise;
      throw new Error('resolver failed after unmount');
    }
    materializedAuth = { subject: 'materialized-unmount' };
  };

  const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
    .public()
    .page({ component: RootPage })
    .outlets((rootOutlets) => ({
      main: rootOutlets.outlet('main').segments((segments) => ({
        parent: segments
          .segment('parent')
          .page({ component: ParentPage })
          .outlets((parentOutlets) => ({
            member: parentOutlets
              .deferred('member', {
                context: ['auth'] as const,
                resolve,
                placeholder: Placeholder,
              })
              .segments((deferredSegments) => ({
                child: deferredSegments
                  .leaf('child')
                  .page({ component: strategy.lazy(childImportFn) }),
              })),
          })),
      })),
    }));

  const readContext = createFixtureReadContext(appId, (codec) => {
    if (codec.name === 'auth') return materializedAuth;
    if (codec.name === 'device') return { deviceId: 'unmount-device' };
    return undefined;
  });
  const match = matchAppRoute(
    routes,
    new URL('https://example.com/app/parent/child'),
    '/app',
  );
  const { element } = renderMatchTree<typeof routes>(
    { kind: 'committed', match, loaderData: {} },
    appId,
    routes.$paths,
    () => {},
    new Map(),
    '/app/parent/child',
    {},
    {},
    {},
    {},
    undefined,
    '/app',
    { label: 'client' },
    {},
    {
      mode: 'client',
      deferredRuntime: {
        appName: appId,
        contextCodecs: testContextCodecs,
        readContext,
        apiImplementations: {},
      },
    },
  );

  return {
    element,
    resolverStarted,
    resolverGate,
    childLoadStarted,
    childLoadGate,
    childRenderSpy,
    order,
  };
}

afterEach(async () => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
    document.head.innerHTML = '';
  }
  Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('deferred outlet SSR cutoffs', () => {
  for (const variant of ['plain', 'sync', 'lazy'] as const) {
    test(`server renders ${variant} direct deferred descendants as parent plus placeholder only`, async () => {
      const fixture = createDeferredRouteFixture({
        variant,
        resolver: 'unused',
        childRunsQuery: true,
      });

      const result = await runServerSideRender(
        {
          preparedApp: {
            app: fixture.app,
            config: { label: 'server' },
          },
          source: createSegmentSource('/app/parent/child'),
          apiImplementations: {
            establishAuth: fixture.api.establishAuth,
            childQuery: fixture.api.childQuery,
          },
          mountPath: '/app',
          mountPointId: 'deferred-root',
          hydration: 'client',
          sessionContext: { auth: { subject: 'server-auth' } },
          deviceContext: { device: { deviceId: 'server-device' } },
          initialSessionStorage: { auth: 'server-auth-storage' },
          initialDeviceStorage: { device: 'server-device-storage' },
          chunkMap: {
            [`./deferred-child-${variant}`]: `/assets/deferred-child-${variant}.js`,
          },
        },
        appShellElement(),
      );

      expect(result.html).toContain(`data-deferred-parent="${variant}"`);
      expect(result.html).toContain(`data-deferred-placeholder="${variant}"`);
      expect(result.html).not.toContain(`data-deferred-child="${variant}"`);
      expect(result.html).not.toContain('child-loader');
      expect(result.html).not.toContain(`/assets/deferred-child-${variant}.js`);
      expect(result.html).not.toContain('server-auth-storage');
      expect(result.html).not.toContain('server-device-storage');
      expect(result.html).toContain(
        `property="${fixture.appId}:session" content="{}"`,
      );
      expect(result.html).toContain(
        `property="${fixture.appId}:device" content="{}"`,
      );

      expect(result.initialLoaderData).toEqual({});
      expect(result.routeShape).toEqual({
        publicPrefix: true,
        executedPatterns: ['', '/parent', '/parent'],
        deferredBoundaries: [
          {
            outletName: 'member',
            outletPath: ['main', 'member'],
            boundaryPattern: '/parent',
            selectedKeys: ['auth'],
            descendantPattern: '/child',
            source: 'executed-public-prefix',
          },
        ],
        policyInspection: {
          responseCodecKeys: ['page-presentation'],
        },
      });

      expect(fixture.resolverBootstrap).toEqual([]);
      expect(fixture.spies.parentRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.placeholderRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.childQueryInvocationSpy).not.toHaveBeenCalled();
      expect(fixture.api.spies.childQueryExecute).not.toHaveBeenCalled();
      if (fixture.importFn) {
        expect(fixture.importFn).not.toHaveBeenCalled();
      } else {
        expect(fixture.importFn).toBeUndefined();
      }
      expect(fixture.parentCtxKeys).toEqual([[]]);
      expect(fixture.parentAuthValues).toEqual([undefined]);
      expect(fixture.placeholderPropKeys).toEqual([[]]);
      expect(fixture.placeholderAuthValues).toEqual([undefined]);
    });
  }

  test('server renders same-path index deferred descendants as parent plus placeholder only', async () => {
    const fixture = createDeferredRouteFixture({
      variant: 'plain',
      resolver: 'unused',
      childRunsQuery: true,
    });

    const result = await runServerSideRender(
      {
        preparedApp: {
          app: fixture.app,
          config: { label: 'server' },
        },
        source: createSegmentSource('/app/parent'),
        apiImplementations: {
          establishAuth: fixture.api.establishAuth,
          childQuery: fixture.api.childQuery,
        },
        mountPointId: 'deferred-index-root',
        mountPath: '/app',
        hydration: 'client',
        sessionContext: { auth: { subject: 'server-auth' } },
        deviceContext: { device: { deviceId: 'server-device' } },
        initialSessionStorage: { auth: 'server-auth-storage' },
        initialDeviceStorage: { device: 'server-device-storage' },
        chunkMap: {},
      },
      appShellElement(),
    );

    expect(result.html).toContain('data-deferred-parent="plain"');
    expect(result.html).toContain('data-deferred-placeholder="plain"');
    expect(result.html).not.toContain('data-deferred-child="plain"');
    expect(result.html).not.toContain('child-loader');
    expect(result.html).not.toContain('server-auth-storage');
    expect(result.html).not.toContain('server-device-storage');
    expect(result.initialLoaderData).toEqual({});
    expect(result.routeShape).toEqual({
      publicPrefix: true,
      executedPatterns: ['', '/parent', '/parent'],
      deferredBoundaries: [
        {
          outletName: 'member',
          outletPath: ['main', 'member'],
          boundaryPattern: '/parent',
          selectedKeys: ['auth'],
          descendantPattern: '',
          source: 'executed-public-prefix',
        },
      ],
      policyInspection: {
        responseCodecKeys: ['page-presentation'],
      },
    });

    expect(fixture.resolverBootstrap).toEqual([]);
    expect(fixture.spies.parentRenderSpy).toHaveBeenCalledTimes(1);
    expect(fixture.spies.placeholderRenderSpy).toHaveBeenCalledTimes(1);
    expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
    expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
    expect(fixture.spies.childQueryInvocationSpy).not.toHaveBeenCalled();
    expect(fixture.api.spies.childQueryExecute).not.toHaveBeenCalled();
    expect(fixture.parentCtxKeys).toEqual([[]]);
    expect(fixture.parentAuthValues).toEqual([undefined]);
    expect(fixture.placeholderPropKeys).toEqual([[]]);
    expect(fixture.placeholderAuthValues).toEqual([undefined]);
  });
});

describe('deferred outlet client navigation readiness', () => {
  test('keeps the current child mounted until the navigated child preloads and loads', async () => {
    const fixture = createDeferredNavigationFixture();

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/a',
    });
    document.body.innerHTML = '<div id="deferred-navigation-root"></div>';
    const rootElement = document.getElementById('deferred-navigation-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/a'));
        });
        await flushReactEffects();
      });
      await fixture.aRendered.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(document.body.textContent).toContain(
        'child a loader a materialized-navigation',
      );
      expect(fixture.spies.aLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.aRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.childRenderPayloads).toEqual([
        {
          child: 'a',
          loaderChild: 'a',
          subject: 'materialized-navigation',
        },
      ]);

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/b/details'));
        });
        await flushReactEffects();
      });
      await fixture.bLoaderStarted.promise;

      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="b"',
      );
      expect(fixture.spies.bRenderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.bLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.order.indexOf('b:preload')).toBeGreaterThanOrEqual(0);
      expect(fixture.order.indexOf('b:loader:start')).toBeGreaterThan(
        fixture.order.indexOf('b:preload'),
      );

      await act(async () => {
        fixture.bLoaderGate.resolve();
        await flushReactEffects();
      });
      await fixture.bRendered.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="b"',
      );
      expect(document.body.textContent).toContain(
        'child b loader b materialized-navigation',
      );
      expect(document.body.textContent).not.toContain('child b loader a');
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('loads B after a stale pending A child load rejects during same-boundary navigation', async () => {
    const fixture = createDeferredNavigationFixture({
      aLoaderRejectsAfterGate: true,
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/a',
    });
    document.body.innerHTML =
      '<div id="deferred-navigation-stale-a-root"></div>';
    const rootElement = document.getElementById(
      'deferred-navigation-stale-a-root',
    );
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    const originalError = console.error;
    const consoleErrorSpy = mock((..._args: unknown[]) => {});
    console.error = consoleErrorSpy;
    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/a'));
        });
        await flushReactEffects();
      });
      await fixture.aLoaderStarted.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(fixture.spies.aLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.aRenderSpy).not.toHaveBeenCalled();

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/b/details'));
        });
        await flushReactEffects();
      });
      await fixture.bLoaderStarted.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="b"',
      );
      expect(fixture.spies.bLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.bRenderSpy).not.toHaveBeenCalled();

      await act(async () => {
        fixture.aLoaderGate.resolve();
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(fixture.spies.aRenderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.bRenderSpy).not.toHaveBeenCalled();

      await act(async () => {
        fixture.bLoaderGate.resolve();
        await flushReactEffects();
      });
      await fixture.bRendered.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="b"',
      );
      expect(document.body.textContent).toContain(
        'child b loader b materialized-navigation',
      );
      expect(document.body.textContent).not.toContain('child a loader');
      expect(fixture.spies.aRenderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.bRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.childRenderPayloads).toEqual([
        {
          child: 'b',
          loaderChild: 'b',
          subject: 'materialized-navigation',
        },
      ]);
      expect(consoleErrorSpy).not.toHaveBeenCalled();
    } finally {
      console.error = originalError;
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('reloads A after visiting the same boundary without a child match', async () => {
    const fixture = createDeferredNavigationFixture();

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/a',
    });
    document.body.innerHTML =
      '<div id="deferred-navigation-null-child-root"></div>';
    const rootElement = document.getElementById(
      'deferred-navigation-null-child-root',
    );
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/a'));
        });
        await flushReactEffects();
      });
      await fixture.aRendered.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(fixture.spies.aLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.aRenderSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent'));
        });
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="a"',
      );

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/a'));
        });
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-child="a"',
      );
      expect(document.body.textContent).toContain(
        'child a loader a materialized-navigation',
      );
      expect(fixture.spies.aLoaderSpy).toHaveBeenCalledTimes(2);
      expect(fixture.spies.aRenderSpy).toHaveBeenCalledTimes(2);
      expect(fixture.childRenderPayloads).toEqual([
        {
          child: 'a',
          loaderChild: 'a',
          subject: 'materialized-navigation',
        },
        {
          child: 'a',
          loaderChild: 'a',
          subject: 'materialized-navigation',
        },
      ]);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('reloads a same-pattern deferred child before mounting changed params or query', async () => {
    const fixture = createDeferredIdentityFixture();

    GlobalRegistrator.register({
      url: 'https://example.com/app/items/alpha?member.view=%22list%22',
    });
    document.body.innerHTML = '<div id="deferred-identity-root"></div>';
    const rootElement = document.getElementById('deferred-identity-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(
            fixture.renderPath('/app/items/alpha?member.view=%22list%22'),
          );
        });
        await flushReactEffects();
      });

      expect(fixture.loaderInvocations).toHaveLength(1);
      expect(fixture.loaderInvocations[0]).toMatchObject({
        itemId: 'alpha',
        view: 'list',
      });
      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-identity-child=',
      );
      expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();

      await act(async () => {
        fixture.loaderInvocations[0]?.release();
        await flushReactEffects();
      });
      await fixture.waitForRenderCount(1);

      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-child=',
      );
      expect(document.body.textContent).toContain(
        'item alpha query list loader alpha list materialized-identity',
      );
      expect(fixture.childRenderPayloads).toEqual([
        {
          paramItemId: 'alpha',
          queryView: 'list',
          loaderItemId: 'alpha',
          loaderView: 'list',
          subject: 'materialized-identity',
        },
      ]);

      await act(async () => {
        flushSync(() => {
          root?.render(
            fixture.renderPath('/app/items/bravo?member.view=%22list%22'),
          );
        });
        await flushReactEffects();
      });

      expect(fixture.loaderInvocations).toHaveLength(2);
      expect(fixture.loaderInvocations[1]).toMatchObject({
        itemId: 'bravo',
        view: 'list',
      });
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-identity-placeholder=',
      );
      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-child=',
      );
      expect(document.body.textContent).not.toContain(
        'item bravo query list loader alpha list',
      );

      await act(async () => {
        fixture.loaderInvocations[1]?.release();
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-child=',
      );
      expect(document.body.textContent).toContain(
        'item bravo query list loader bravo list materialized-identity',
      );
      expect(document.body.textContent).not.toContain('loader alpha list');

      await act(async () => {
        flushSync(() => {
          root?.render(
            fixture.renderPath('/app/items/bravo?member.view=%22grid%22'),
          );
        });
        await flushReactEffects();
      });

      expect(fixture.loaderInvocations).toHaveLength(3);
      expect(fixture.loaderInvocations[2]).toMatchObject({
        itemId: 'bravo',
        view: 'grid',
      });
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-identity-placeholder=',
      );
      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-child=',
      );
      expect(document.body.textContent).not.toContain(
        'item bravo query grid loader bravo list',
      );

      await act(async () => {
        fixture.loaderInvocations[2]?.release();
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-identity-child=',
      );
      expect(document.body.textContent).toContain(
        'item bravo query grid loader bravo grid materialized-identity',
      );
      expect(document.body.textContent).not.toContain('loader bravo list');
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(3);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('invalidates a persistent nested deferred boundary when its parent route node changes', async () => {
    const fixture = createDeferredBoundaryIdentityFixture();
    const initialPath = '/app/shell/alpha/shared?member.view=%22same%22';
    const nextPath = '/app/shell/bravo/shared?member.view=%22same%22';

    GlobalRegistrator.register({
      url: `https://example.com${initialPath}`,
    });
    document.body.innerHTML = '<div id="deferred-boundary-root"></div>';
    const rootElement = document.getElementById('deferred-boundary-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath(initialPath));
        });
        await flushReactEffects();
      });

      expect(fixture.order).toContain('alpha:resolver:start');
      expect(fixture.order).not.toContain('alpha:preload');
      expect(fixture.loaderInvocations).toHaveLength(0);
      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );

      await act(async () => {
        fixture.resolverGates.alpha.resolve();
        await flushReactEffects();
      });
      await fixture.waitForLoaderCount(1);

      expect(fixture.loaderInvocations[0]).toMatchObject({
        parent: 'alpha',
        itemId: 'shared',
        view: 'same',
        subject: 'materialized-alpha',
      });
      expect(fixture.order.indexOf('alpha:preload')).toBeGreaterThan(
        fixture.order.indexOf('alpha:resolver:materialized-write'),
      );
      expect(
        fixture.order.indexOf('alpha:loader:start:materialized-alpha'),
      ).toBeGreaterThan(fixture.order.indexOf('alpha:preload'));
      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );

      await act(async () => {
        fixture.loaderInvocations[0]?.release();
        await flushReactEffects();
      });
      await fixture.waitForRenderCount(1);

      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).toContain(
        'item shared query same loader shared same materialized-alpha',
      );
      expect(fixture.childRenderPayloads).toEqual([
        {
          paramItemId: 'shared',
          queryView: 'same',
          loaderItemId: 'shared',
          loaderView: 'same',
          subject: 'materialized-alpha',
        },
      ]);

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath(nextPath));
        });
        await flushReactEffects();
      });

      expect(fixture.order).toContain('bravo:resolver:start');
      expect(fixture.order).not.toContain('bravo:preload');
      expect(
        fixture.order.find((entry) => entry.startsWith('bravo:loader:start')),
      ).toBeUndefined();
      expect(fixture.loaderInvocations).toHaveLength(1);
      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).not.toContain('materialized-alpha');
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        fixture.resolverGates.bravo.resolve();
        await flushReactEffects();
      });
      await fixture.waitForLoaderCount(2);

      expect(fixture.loaderInvocations[1]).toMatchObject({
        parent: 'bravo',
        itemId: 'shared',
        view: 'same',
        subject: 'materialized-bravo',
      });
      expect(fixture.order.indexOf('bravo:preload')).toBeGreaterThan(
        fixture.order.indexOf('bravo:resolver:materialized-write'),
      );
      expect(
        fixture.order.indexOf('bravo:loader:start:materialized-bravo'),
      ).toBeGreaterThan(fixture.order.indexOf('bravo:preload'));
      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).not.toContain('materialized-alpha');
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        fixture.loaderInvocations[1]?.release();
        await flushReactEffects();
      });
      await fixture.waitForRenderCount(2);

      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).toContain(
        'item shared query same loader shared same materialized-bravo',
      );
      expect(document.body.textContent).not.toContain('materialized-alpha');
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(2);
      expect(fixture.importFns.alpha).toHaveBeenCalledTimes(1);
      expect(fixture.importFns.bravo).toHaveBeenCalledTimes(1);
      expect(fixture.childRenderPayloads).toEqual([
        {
          paramItemId: 'shared',
          queryView: 'same',
          loaderItemId: 'shared',
          loaderView: 'same',
          subject: 'materialized-alpha',
        },
        {
          paramItemId: 'shared',
          queryView: 'same',
          loaderItemId: 'shared',
          loaderView: 'same',
          subject: 'materialized-bravo',
        },
      ]);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('keeps the previous child removed when the next boundary materialization fails', async () => {
    const fixture = createDeferredBoundaryIdentityFixture({
      bravoMaterializedAuthMode: 'missing',
    });
    const initialPath = '/app/shell/alpha/shared?member.view=%22same%22';
    const nextPath = '/app/shell/bravo/shared?member.view=%22same%22';

    GlobalRegistrator.register({
      url: `https://example.com${initialPath}`,
    });
    document.body.innerHTML = '<div id="deferred-boundary-failure-root"></div>';
    const rootElement = document.getElementById(
      'deferred-boundary-failure-root',
    );
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath(initialPath));
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.alpha.promise;

      await act(async () => {
        fixture.resolverGates.alpha.resolve();
        await flushReactEffects();
      });
      await fixture.waitForLoaderCount(1);
      await act(async () => {
        fixture.loaderInvocations[0]?.release();
        await flushReactEffects();
      });
      await fixture.waitForRenderCount(1);

      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).toContain(
        'item shared query same loader shared same materialized-alpha',
      );
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath(nextPath));
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.bravo.promise;

      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).not.toContain('materialized-alpha');
      expect(fixture.loaderInvocations).toHaveLength(1);
      expect(fixture.importFns.bravo).not.toHaveBeenCalled();
      expect(
        fixture.order.find((entry) => entry.startsWith('bravo:loader:start')),
      ).toBeUndefined();

      await act(async () => {
        fixture.resolverGates.bravo.resolve();
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-boundary-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-boundary-child=',
      );
      expect(document.body.textContent).not.toContain('materialized-alpha');
      expect(fixture.loaderInvocations).toHaveLength(1);
      expect(fixture.importFns.bravo).not.toHaveBeenCalled();
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.order).toContain('bravo:resolver:materialized-missing');
      expect(fixture.order).not.toContain('bravo:preload');
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('keeps the navigated child unmounted when its deferred child load rejects', async () => {
    const fixture = createDeferredNavigationFixture({
      bPreloadRejects: true,
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/a',
    });
    document.body.innerHTML =
      '<div id="deferred-navigation-reject-root"></div>';
    const rootElement = document.getElementById(
      'deferred-navigation-reject-root',
    );
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    const originalError = console.error;
    const consoleErrorSpy = mock((..._args: unknown[]) => {});
    console.error = consoleErrorSpy;
    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/a'));
        });
        await flushReactEffects();
      });
      await fixture.aRendered.promise;

      await act(async () => {
        flushSync(() => {
          root?.render(fixture.renderPath('/app/parent/b/details'));
        });
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain(
        'data-deferred-navigation-placeholder=',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-navigation-child="b"',
      );
      expect(document.body.textContent).not.toContain('child b loader a');
      expect(fixture.spies.bLoaderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.bRenderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.bImportFn).toHaveBeenCalledTimes(1);
      expect(consoleErrorSpy).toHaveBeenCalledWith(
        '[render] Deferred child load failed',
        expect.any(Error),
      );
      expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
    } finally {
      console.error = originalError;
      await act(async () => {
        root?.unmount();
      });
    }
  });
});

describe('deferred outlet prepared-storage bootstrap', () => {
  test('uses no-readContext unsigned storage and reports invalid unsigned/signed storage explicitly', async () => {
    const valid = await runStorageBootstrapCase({
      name: 'valid',
      initialDeviceStorage: (appId) => ({
        [createContextStorageKey(appId, 'device', 'device')]: JSON.stringify({
          deviceId: 'stored-device',
        }),
      }),
    });
    expect(valid.snapshots).toEqual([
      {
        authValue: null,
        authResultType: 'Ok',
        authResultValue: null,
        authErrorType: undefined,
        authErrorMessage: undefined,
        deviceValue: { deviceId: 'stored-device' },
        deviceResultType: 'Ok',
        deviceResultValue: { deviceId: 'stored-device' },
        deviceErrorType: undefined,
      },
    ]);

    const invalidJson = await runStorageBootstrapCase({
      name: 'invalid-json',
      initialDeviceStorage: (appId) => ({
        [createContextStorageKey(appId, 'device', 'device')]: '{"deviceId":',
      }),
    });
    expect(invalidJson.snapshots[0]?.deviceValue).toEqual({
      deviceId: 'device-default',
    });
    expect(invalidJson.snapshots[0]?.deviceResultType).toBe('Err');
    expect(invalidJson.snapshots[0]?.deviceErrorType).toBe('ContextParseError');

    const invalidSchema = await runStorageBootstrapCase({
      name: 'invalid-schema',
      initialDeviceStorage: (appId) => ({
        [createContextStorageKey(appId, 'device', 'device')]: JSON.stringify({
          deviceId: 7,
        }),
      }),
    });
    expect(invalidSchema.snapshots[0]?.deviceValue).toEqual({
      deviceId: 'device-default',
    });
    expect(invalidSchema.snapshots[0]?.deviceResultType).toBe('Err');
    expect(invalidSchema.snapshots[0]?.deviceErrorType).toBe(
      'ContextValidationError',
    );

    const signedStored = await runStorageBootstrapCase({
      name: 'signed',
      initialSessionStorage: (appId) => ({
        [createContextStorageKey(appId, 'session', 'auth')]: JSON.stringify({
          subject: 'stored-auth',
        }),
      }),
    });
    expect(signedStored.snapshots[0]?.authValue).toBeNull();
    expect(signedStored.snapshots[0]?.authResultType).toBe('Err');
    expect(signedStored.snapshots[0]?.authErrorType).toBe('ContextParseError');
    expect(signedStored.snapshots[0]?.authErrorMessage).toBe(
      'Signed context "auth" requires a codec-aware readContext decoder',
    );
  });

  test('uses readContext ahead of prepared storage when both are present', async () => {
    const readContextCalls: Array<{ appName: string; codec: AnyContextCodec }> =
      [];
    const readContext = createFixtureReadContext(
      undefined,
      (codec, readAppId) => {
        readContextCalls.push({ appName: readAppId, codec });
        if (codec.name === 'auth') return { subject: 'read-auth' };
        if (codec.name === 'device') return { deviceId: 'read-device' };
        return undefined;
      },
    );

    const result = await runStorageBootstrapCase({
      name: 'read-context',
      readContext,
      initialSessionStorage: (appId) => ({
        [createContextStorageKey(appId, 'session', 'auth')]: JSON.stringify({
          subject: 'stored-auth',
        }),
      }),
      initialDeviceStorage: (appId) => ({
        [createContextStorageKey(appId, 'device', 'device')]: '{"deviceId":',
      }),
    });

    expect(result.snapshots).toEqual([
      {
        authValue: { subject: 'read-auth' },
        authResultType: 'Ok',
        authResultValue: { subject: 'read-auth' },
        authErrorType: undefined,
        authErrorMessage: undefined,
        deviceValue: { deviceId: 'read-device' },
        deviceResultType: 'Ok',
        deviceResultValue: { deviceId: 'read-device' },
        deviceErrorType: undefined,
      },
    ]);
    expect(readContextCalls).toContainEqual({
      appName: result.appId,
      codec: authCodec,
    });
    expect(readContextCalls).toContainEqual({
      appName: result.appId,
      codec: deviceCodec,
    });
  });
});

describe('deferred outlet unmount rejection cleanup', () => {
  for (const mode of ['resolver', 'child-load'] as const) {
    test(`ignores ${mode} rejection after unmount without mounting the child`, async () => {
      const fixture = createUnmountRejectionFixture(mode);

      GlobalRegistrator.register({
        url: 'https://example.com/app/parent/child',
      });
      document.body.innerHTML = '<div id="deferred-unmount-reject-root"></div>';
      const rootElement = document.getElementById(
        'deferred-unmount-reject-root',
      );
      if (!rootElement) {
        throw new Error('test mount point was not created');
      }

      const originalError = console.error;
      const consoleErrorSpy = mock((..._args: unknown[]) => {});
      console.error = consoleErrorSpy;
      let root: Root | undefined;
      setReactActEnvironment();
      try {
        await act(async () => {
          root = createRoot(rootElement);
          flushSync(() => {
            root?.render(fixture.element);
          });
          await flushReactEffects();
        });
        if (mode === 'resolver') {
          await fixture.resolverStarted.promise;
        } else {
          await fixture.childLoadStarted.promise;
        }

        await act(async () => {
          root?.unmount();
        });
        expect(rootElement.innerHTML).toBe('');

        await act(async () => {
          if (mode === 'resolver') {
            fixture.resolverGate.resolve();
          } else {
            fixture.childLoadGate.reject(
              new Error('child load failed after unmount'),
            );
          }
          await flushReactEffects();
        });

        expect(consoleErrorSpy).not.toHaveBeenCalled();
        expect(rootElement.innerHTML).toBe('');
        expect(fixture.childRenderSpy).not.toHaveBeenCalled();
      } finally {
        console.error = originalError;
        await act(async () => {
          root?.unmount();
        });
      }
    });
  }
});

describe('deferred outlet hydration materialization', () => {
  test('client resolver bootstraps selected context, re-reads storage, then loads and mounts the child', async () => {
    const fixture = createDeferredRouteFixture({
      variant: 'plain',
      resolver: 'gated',
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/child',
    });
    document.body.innerHTML = '<div id="deferred-client-root"></div>';
    const rootElement = document.getElementById('deferred-client-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }
    const match = matchAppRoute(
      fixture.routes,
      new URL('https://example.com/app/parent/child'),
      '/app',
    );
    const { element } = renderMatchTree<typeof fixture.routes>(
      { kind: 'committed', match, loaderData: {} },
      fixture.appId,
      fixture.routes.$paths,
      () => {},
      new Map(),
      '/app/parent/child',
      {
        auth: { subject: 'outer-auth-must-not-reach-public-parent' },
        device: { deviceId: 'outer-device' },
      },
      {
        auth: {
          type: 'Ok',
          value: { subject: 'outer-auth-must-not-reach-public-parent' },
          decodeWarnings: [],
          warnings: [],
        },
        device: {
          type: 'Ok',
          value: { deviceId: 'outer-device' },
          decodeWarnings: [],
          warnings: [],
        },
      },
      {
        establishAuth: fixture.api.establishAuth,
        childQuery: fixture.api.childQuery,
      },
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime: {
          appName: fixture.appId,
          contextCodecs: testContextCodecs,
          readContext: fixture.readContext,
          apiImplementations: {
            establishAuth: fixture.api.establishAuth,
            childQuery: fixture.api.childQuery,
          },
        },
      },
    );

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(element);
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.promise;

      expect(document.body.innerHTML).toContain('data-deferred-parent="plain"');
      expect(document.body.innerHTML).toContain(
        'data-deferred-placeholder="plain"',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-child="plain"',
      );
      expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
      expect(fixture.resolverBootstrap).toEqual([
        {
          ctxKeys: ['auth'],
          ctxValue: null,
          ctxResultKeys: ['auth'],
          ctxResultValue: {
            type: 'Ok',
            value: null,
            decodeWarnings: [{ type: 'ContextNotFound' }],
            warnings: [],
          },
          apiKeys: ['establishAuth'],
        },
      ]);
      expect(fixture.parentCtxKeys.every((keys) => keys.length === 0)).toBe(
        true,
      );
      expect(
        fixture.parentAuthValues.every((value) => value === undefined),
      ).toBe(true);
      expect(
        fixture.placeholderPropKeys.every((keys) => keys.length === 0),
      ).toBe(true);
      expect(
        fixture.placeholderAuthValues.every((value) => value === undefined),
      ).toBe(true);

      await act(async () => {
        fixture.resolverGate.resolve();
        await flushReactEffects();
      });
      await fixture.childRendered.promise;

      expect(document.body.innerHTML).toContain('data-deferred-child="plain"');
      expect(document.body.textContent).toContain('materialized-plain');
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.childLoaderContexts).toEqual([
        {
          ctxKeys: ['auth'],
          ctxSubject: 'materialized-plain',
          ctxResultKeys: ['auth'],
          ctxResultSubject: 'materialized-plain',
        },
      ]);
      expect(fixture.childRenderContexts).toEqual([
        {
          ctxKeys: ['auth'],
          ctxSubject: 'materialized-plain',
          ctxResultKeys: ['auth'],
          ctxResultSubject: 'materialized-plain',
        },
      ]);

      const resolverStart = fixture.order.indexOf('resolver:start');
      const materializeRead = fixture.order.indexOf('read:auth:materialized');
      const childLoad = fixture.order.indexOf('child-loader');
      const childRender = fixture.order.indexOf('child-render');
      expect(resolverStart).toBeGreaterThanOrEqual(0);
      expect(materializeRead).toBeGreaterThan(resolverStart);
      expect(childLoad).toBeGreaterThan(materializeRead);
      expect(childRender).toBeGreaterThan(childLoad);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('same-path index child materializes after resolver context reread on the client', async () => {
    const fixture = createDeferredRouteFixture({
      variant: 'plain',
      resolver: 'gated',
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent',
    });
    document.body.innerHTML = '<div id="deferred-index-client-root"></div>';
    const rootElement = document.getElementById('deferred-index-client-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }
    const match = matchAppRoute(
      fixture.routes,
      new URL('https://example.com/app/parent'),
      '/app',
    );
    const { element } = renderMatchTree<typeof fixture.routes>(
      { kind: 'committed', match, loaderData: {} },
      fixture.appId,
      fixture.routes.$paths,
      () => {},
      new Map(),
      '/app/parent',
      {
        auth: { subject: 'outer-auth-must-not-reach-public-parent' },
        device: { deviceId: 'outer-device' },
      },
      {
        auth: {
          type: 'Ok',
          value: { subject: 'outer-auth-must-not-reach-public-parent' },
          decodeWarnings: [],
          warnings: [],
        },
        device: {
          type: 'Ok',
          value: { deviceId: 'outer-device' },
          decodeWarnings: [],
          warnings: [],
        },
      },
      {
        establishAuth: fixture.api.establishAuth,
        childQuery: fixture.api.childQuery,
      },
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime: {
          appName: fixture.appId,
          contextCodecs: testContextCodecs,
          readContext: fixture.readContext,
          apiImplementations: {
            establishAuth: fixture.api.establishAuth,
            childQuery: fixture.api.childQuery,
          },
        },
      },
    );

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(element);
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.promise;

      expect(document.body.innerHTML).toContain('data-deferred-parent="plain"');
      expect(document.body.innerHTML).toContain(
        'data-deferred-placeholder="plain"',
      );
      expect(document.body.innerHTML).not.toContain(
        'data-deferred-child="plain"',
      );
      expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
      expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
      expect(fixture.resolverBootstrap).toEqual([
        {
          ctxKeys: ['auth'],
          ctxValue: null,
          ctxResultKeys: ['auth'],
          ctxResultValue: {
            type: 'Ok',
            value: null,
            decodeWarnings: [{ type: 'ContextNotFound' }],
            warnings: [],
          },
          apiKeys: ['establishAuth'],
        },
      ]);
      expect(fixture.parentCtxKeys.every((keys) => keys.length === 0)).toBe(
        true,
      );
      expect(
        fixture.parentAuthValues.every((value) => value === undefined),
      ).toBe(true);
      expect(
        fixture.placeholderPropKeys.every((keys) => keys.length === 0),
      ).toBe(true);
      expect(
        fixture.placeholderAuthValues.every((value) => value === undefined),
      ).toBe(true);

      await act(async () => {
        fixture.resolverGate.resolve();
        await flushReactEffects();
      });
      await fixture.childRendered.promise;

      expect(document.body.innerHTML).toContain('data-deferred-child="plain"');
      expect(document.body.textContent).toContain('materialized-plain');
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.spies.childRenderSpy).toHaveBeenCalledTimes(1);
      expect(fixture.childLoaderContexts).toEqual([
        {
          ctxKeys: ['auth'],
          ctxSubject: 'materialized-plain',
          ctxResultKeys: ['auth'],
          ctxResultSubject: 'materialized-plain',
        },
      ]);
      expect(fixture.childRenderContexts).toEqual([
        {
          ctxKeys: ['auth'],
          ctxSubject: 'materialized-plain',
          ctxResultKeys: ['auth'],
          ctxResultSubject: 'materialized-plain',
        },
      ]);

      const resolverStart = fixture.order.indexOf('resolver:start');
      const materializeRead = fixture.order.indexOf('read:auth:materialized');
      const childLoad = fixture.order.indexOf('child-loader');
      const childRender = fixture.order.indexOf('child-render');
      expect(resolverStart).toBeGreaterThanOrEqual(0);
      expect(materializeRead).toBeGreaterThan(resolverStart);
      expect(childLoad).toBeGreaterThan(materializeRead);
      expect(childRender).toBeGreaterThan(childLoad);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });
  for (const materializedAuthMode of ['missing', 'malformed'] as const) {
    test(`resolver success keeps the placeholder when selected auth re-read is ${materializedAuthMode}`, async () => {
      const fixture = createDeferredRouteFixture({
        variant: 'sync',
        resolver: 'gated',
        materializedAuthMode,
      });

      GlobalRegistrator.register({
        url: 'https://example.com/app/parent/child',
      });
      document.body.innerHTML = `<div id="deferred-${materializedAuthMode}-root"></div>`;
      const rootElement = document.getElementById(
        `deferred-${materializedAuthMode}-root`,
      );
      if (!rootElement) {
        throw new Error('test mount point was not created');
      }

      const originalError = console.error;
      const errorLogged = deferred<void>();
      const consoleErrorSpy = mock((..._args: unknown[]) => {
        errorLogged.resolve();
      });
      console.error = consoleErrorSpy;
      let root: Root | undefined;
      setReactActEnvironment();
      try {
        await act(async () => {
          root = createRoot(rootElement);
          flushSync(() => {
            root?.render(fixture.renderPath('/app/parent/child'));
          });
          await flushReactEffects();
        });
        await fixture.resolverStarted.promise;

        expect(document.body.innerHTML).toContain(
          'data-deferred-placeholder="sync"',
        );
        expect(document.body.innerHTML).not.toContain(
          'data-deferred-child="sync"',
        );
        expect(fixture.importFn?.mock.calls.length ?? 0).toBe(0);
        expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
        expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();

        await act(async () => {
          fixture.resolverGate.resolve();
          await errorLogged.promise;
          await flushReactEffects();
        });

        expect(document.body.innerHTML).toContain(
          'data-deferred-placeholder="sync"',
        );
        expect(document.body.innerHTML).not.toContain(
          'data-deferred-child="sync"',
        );
        expect(fixture.importFn?.mock.calls.length ?? 0).toBe(0);
        expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
        expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
        expect(fixture.childLoaderContexts).toEqual([]);
        expect(fixture.childRenderContexts).toEqual([]);
        expect(fixture.order).toContain(
          `resolver:materialized-${materializedAuthMode}`,
        );
        expect(fixture.order).not.toContain('child-loader');
        expect(fixture.order).not.toContain('child-render');
        expect(consoleErrorSpy).toHaveBeenCalledWith(
          '[render] Deferred boundary resolution failed',
          expect.any(Error),
        );
      } finally {
        console.error = originalError;
        await act(async () => {
          root?.unmount();
        });
      }
    });
  }

  test('stable rerender with reconstructed authority does not rerun the resolver', async () => {
    const fixture = createDeferredRouteFixture({
      variant: 'sync',
      resolver: 'gated',
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/child',
    });
    document.body.innerHTML = '<div id="deferred-stable-rerender-root"></div>';
    const rootElement = document.getElementById(
      'deferred-stable-rerender-root',
    );
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }

    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(
            fixture.renderPath('/app/parent/child', {
              reconstructRuntime: true,
            }),
          );
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.promise;
      await act(async () => {
        fixture.resolverGate.resolve();
        await flushReactEffects();
      });
      await fixture.childRendered.promise;

      expect(document.body.innerHTML).toContain('data-deferred-child="sync"');
      expect(document.body.textContent).toContain('materialized-sync');
      expect(fixture.importFn?.mock.calls.length ?? 0).toBe(1);
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(1);
      expect(
        fixture.order.filter((entry) => entry === 'resolver:start'),
      ).toHaveLength(1);

      await act(async () => {
        flushSync(() => {
          root?.render(
            fixture.renderPath('/app/parent/child', {
              reconstructRuntime: true,
            }),
          );
        });
        await flushReactEffects();
      });

      expect(document.body.innerHTML).toContain('data-deferred-child="sync"');
      expect(document.body.textContent).toContain('materialized-sync');
      expect(
        fixture.order.filter((entry) => entry === 'resolver:start'),
      ).toHaveLength(1);
      expect(fixture.importFn?.mock.calls.length ?? 0).toBe(1);
      expect(fixture.spies.childLoaderSpy).toHaveBeenCalledTimes(1);
    } finally {
      await act(async () => {
        root?.unmount();
      });
    }
  });

  test('resolver rejection leaves the placeholder mounted and never loads the child', async () => {
    const fixture = createDeferredRouteFixture({
      variant: 'plain',
      resolver: 'rejecting',
    });

    GlobalRegistrator.register({
      url: 'https://example.com/app/parent/child',
    });
    document.body.innerHTML = '<div id="deferred-reject-root"></div>';
    const rootElement = document.getElementById('deferred-reject-root');
    if (!rootElement) {
      throw new Error('test mount point was not created');
    }
    const match = matchAppRoute(
      fixture.routes,
      new URL('https://example.com/app/parent/child'),
      '/app',
    );
    const { element } = renderMatchTree<typeof fixture.routes>(
      { kind: 'committed', match, loaderData: {} },
      fixture.appId,
      fixture.routes.$paths,
      () => {},
      new Map(),
      '/app/parent/child',
      {},
      {},
      {
        establishAuth: fixture.api.establishAuth,
        childQuery: fixture.api.childQuery,
      },
      {},
      undefined,
      '/app',
      { label: 'client' },
      {},
      {
        mode: 'client',
        deferredRuntime: {
          appName: fixture.appId,
          contextCodecs: testContextCodecs,
          readContext: fixture.readContext,
          apiImplementations: {
            establishAuth: fixture.api.establishAuth,
            childQuery: fixture.api.childQuery,
          },
        },
      },
    );

    const originalError = console.error;
    const errorLogged = deferred<void>();
    console.error = mock((..._args: unknown[]) => {
      errorLogged.resolve();
    });
    let root: Root | undefined;
    setReactActEnvironment();
    try {
      await act(async () => {
        root = createRoot(rootElement);
        flushSync(() => {
          root?.render(element);
        });
        await flushReactEffects();
      });
      await fixture.resolverStarted.promise;
      await act(async () => {
        fixture.resolverGate.resolve();
        await errorLogged.promise;
      });
    } finally {
      console.error = originalError;
    }

    expect(document.body.innerHTML).toContain(
      'data-deferred-placeholder="plain"',
    );
    expect(document.body.innerHTML).not.toContain(
      'data-deferred-child="plain"',
    );
    expect(fixture.spies.childLoaderSpy).not.toHaveBeenCalled();
    expect(fixture.spies.childRenderSpy).not.toHaveBeenCalled();
    expect(fixture.childLoaderContexts).toEqual([]);
    expect(fixture.childRenderContexts).toEqual([]);
    expect(fixture.order).toContain('resolver:reject');
    expect(fixture.order).not.toContain('child-loader');
    expect(fixture.order).not.toContain('child-render');

    await act(async () => {
      root?.unmount();
    });
  });
});
