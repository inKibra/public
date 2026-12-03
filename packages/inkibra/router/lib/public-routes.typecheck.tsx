import type { ComponentType } from 'react';
import type { IValidation } from 'typia/lib/module';
import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
  type PublicApiRouteMap,
} from './api-route';
import {
  createAppRouteTree,
  type LoaderResultFromSchema,
  type LoaderSchema,
  type PageRef,
  type RoutePageProps,
} from './app-routes';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from './event-stream-route';
import { createQueryRuntime } from './query-runtime';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import { SerializableResult } from './result';
import type { RouterHref } from './router-href';
import { strategy } from './strategy';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type AuthContext = { subject: string } | null;
type DeviceContext = { deviceId: string };

type LoaderData = { ok: true };
type LoaderError = { reason: 'failed' };

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

const emptyRecord: Record<string, never> = {};
const routeResponse = SerializableResult.toOk(
  { ok: true as const },
  StatusCode.OK,
);

const routeSchema = defineRouteSchema<
  Record<string, never>,
  Record<string, never>,
  undefined,
  typeof routeResponse
>({
  pathParams: () => okValidation(emptyRecord),
  pathQuery: () => okValidation(emptyRecord),
  body: () => okValidation(undefined),
  response: () => okValidation(routeResponse),
});

const loaderSchema = {
  response: () => okValidation<LoaderData>({ ok: true }),
  error: () => okValidation<LoaderError>({ reason: 'failed' }),
} satisfies LoaderSchema<LoaderData, LoaderError>;

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  defaultValue: null,
  schema: defineContextSchema<AuthContext>({
    dataValidator: () => okValidation<AuthContext>(null),
  }),
});

const deviceCodec = createContextCodec({
  name: 'device',
  scope: 'device',
  defaultValue: { deviceId: 'device-1' },
  schema: defineContextSchema<DeviceContext>({
    dataValidator: () => okValidation<DeviceContext>({ deviceId: 'device-1' }),
  }),
});

const publicRoute = createPublicAPIRoute({
  name: 'PublicPing',
  method: HttpMethod.GET,
  path: '/api/public-ping',
  schema: routeSchema,
});

const contextualRoute = createAPIRoute({
  name: 'GetSession',
  method: HttpMethod.GET,
  path: '/api/session',
  schema: routeSchema,
  contextCodec: { auth: authCodec },
});

const deviceRoute = createAPIRoute({
  name: 'GetDevice',
  method: HttpMethod.GET,
  path: '/api/device',
  schema: routeSchema,
  contextCodec: { device: deviceCodec },
});

const codecFreePrivateRoute = createAPIRoute({
  name: 'CodecFreePrivate',
  method: HttpMethod.GET,
  path: '/api/codec-free-private',
  schema: routeSchema,
});

createPublicAPIRoute({
  name: 'PublicCannotReadContext',
  method: HttpMethod.GET,
  path: '/api/public-cannot-read-context',
  schema: routeSchema,
  // @ts-expect-error public API routes cannot declare context codecs
  contextCodec: { auth: authCodec },
});

createPublicAPIRoute({
  name: 'PublicCannotCreateContext',
  method: HttpMethod.POST,
  path: '/api/public-cannot-create-context',
  schema: routeSchema,
  // @ts-expect-error public API routes cannot declare created-context codecs
  createsContextCodec: { auth: authCodec },
});

const routeMap = {
  pub: publicRoute,
  getSession: contextualRoute,
  codecFree: codecFreePrivateRoute,
};

export type _PublicApiRouteMapKeepsOnlyBranded = Expect<
  Equal<keyof PublicApiRouteMap<typeof routeMap>, 'pub'>
>;

const PlainPage: ComponentType<Record<string, unknown>> = () => null;
const StrategyPage: ComponentType<never> = () => null;
const Placeholder: ComponentType = () => null;
const SyncPage = strategy.sync(async () => ({ default: StrategyPage }));
const LazyPage = strategy.lazy(async () => ({ default: StrategyPage }));
const StaticPage = strategy.static(async () => ({ default: StrategyPage }));

const publicTree = createAppRouteTree({ auth: authCodec, device: deviceCodec })
  .public()
  .api(routeMap)
  .page({
    component: PlainPage,
    loader: {
      schema: loaderSchema,
      load: async (api, _args) => {
        void api.pub.execute;
        // @ts-expect-error public loaders expose only branded public API routes
        void api.getSession;
        // @ts-expect-error codec-free createAPIRoute remains private until branded
        void api.codecFree;
        return SerializableResult.toOk({ ok: true as const }, StatusCode.OK);
      },
    },
  })
  .outlets((o) => ({
    main: o.outlet('main').segments((s) => ({
      child: s
        .leaf('child')
        .api(routeMap)
        .page({
          component: PlainPage,
          loader: {
            schema: loaderSchema,
            load: async (api, _args) => {
              void api.pub.execute;
              // @ts-expect-error ordinary public children cannot regain contextual loader APIs
              void api.getSession;
              return SerializableResult.toOk(
                { ok: true as const },
                StatusCode.OK,
              );
            },
          },
        }),
    })),
    member: o
      .deferred('member', {
        context: ['auth'] as const,
        api: { getSession: contextualRoute },
        placeholder: Placeholder,
        resolve: async ({ ctx, ctxResult, api }) => {
          const selectedAuth: AuthContext = ctx.auth;
          void selectedAuth;
          void ctxResult.auth;
          void api.getSession.execute;
        },
      })
      .segments((s) => ({
        profile: s
          .leaf('profile')
          .api({ getSession: contextualRoute })
          .page({
            component: PlainPage,
            loader: {
              schema: loaderSchema,
              load: async (api, args) => {
                void api.getSession.execute;
                void args.ctx.auth;
                void args.ctxResult.auth;
                // @ts-expect-error deferred children receive only the selected context pair
                void args.ctx.device;
                return SerializableResult.toOk(
                  { ok: true as const },
                  StatusCode.OK,
                );
              },
            },
          }),
        sync: s.leaf('sync').page({ component: SyncPage }),
        lazy: s.leaf('lazy').page({ component: LazyPage }),
        plain: s.leaf('plain').page({ component: PlainPage }),
      })),
  }));

const nonPublicTree = createAppRouteTree({
  auth: authCodec,
  device: deviceCodec,
})
  .api(routeMap)
  .page({
    component: PlainPage,
    loader: {
      schema: loaderSchema,
      load: async (api, args) => {
        void api.pub.execute;
        void api.getSession.execute;
        void api.codecFree.execute;
        const auth: AuthContext = args.ctx.auth;
        const device: DeviceContext = args.ctx.device;
        void auth;
        void device;
        void args.ctxResult.auth;
        void args.ctxResult.device;
        return SerializableResult.toOk({ ok: true as const }, StatusCode.OK);
      },
    },
  })
  .outlets(() => ({}));

const unknownSelectionTree = createAppRouteTree({ auth: authCodec })
  .public()
  .page({ component: PlainPage })
  .outlets((o) => ({
    bad: o
      .deferred('bad', {
        // @ts-expect-error deferred context selection must come from the available codec pool
        context: ['nope'] as const,
        resolve: async () => {},
      })
      .segments(() => ({})),
  }));

const incompatibleResolverTree = createAppRouteTree({
  auth: authCodec,
  device: deviceCodec,
})
  .public()
  .page({ component: PlainPage })
  .outlets((o) => ({
    bad: o
      .deferred('bad', {
        context: ['auth'] as const,
        // @ts-expect-error resolver API routes may require only selected context codecs
        api: { getDevice: deviceRoute },
        resolve: async () => {},
      })
      .segments(() => ({})),
  }));

const staticBelowDeferredTree = createAppRouteTree({ auth: authCodec })
  .public()
  .page({ component: PlainPage })
  .outlets((o) => ({
    bad: o
      .deferred('bad', {
        context: ['auth'] as const,
        resolve: async () => {},
      })
      .segments((s) => ({
        // @ts-expect-error Error: strategy.static is not allowed below a deferred outlet
        staticChild: s.leaf('staticChild').page({ component: StaticPage }),
      })),
  }));

const noLoaderTree = createAppRouteTree({})
  .page({ component: PlainPage })
  .outlets(() => ({}));
const parameterizedTree = createAppRouteTree({})
  .page({ component: PlainPage })
  .outlets((o) => ({
    main: o.outlet('main').segments((s) => ({
      ':memberId': s
        .segment(':memberId', { schema: stringPathSchema })
        .page({ component: PlainPage })
        .outlets((o) => ({
          details: o.outlet('details').segments((s) => ({
            ':detailId': s
              .leaf(':detailId', { schema: stringPathSchema })
              .page({ component: PlainPage }),
          })),
        })),
    })),
  }));

type ParameterizedPageProps = RoutePageProps<
  (typeof parameterizedTree.$pages.main)[':memberId']['details'][':detailId']
>;
const parameterizedPagePathsAreExact: Expect<
  Equal<ParameterizedPageProps['appPaths'], typeof parameterizedTree.$paths>
> = true;

type PublicRootProps = RoutePageProps<typeof publicTree>;
type PublicOrdinaryChildProps = RoutePageProps<
  typeof publicTree.$pages.main.child
>;
type NonPublicRootProps = RoutePageProps<typeof nonPublicTree>;
type NoLoaderPage = Extract<
  (typeof noLoaderTree)['__page'],
  { readonly loader?: undefined }
>;
type NoLoaderRootProps = RoutePageProps<
  PageRef<(typeof noLoaderTree)['__ctx'], NoLoaderPage>
>;
const publicRootPathsAreExact: Expect<
  Equal<PublicRootProps['appPaths'], typeof publicTree.$paths>
> = true;
const publicChildPathsAreExact: Expect<
  Equal<PublicOrdinaryChildProps['appPaths'], typeof publicTree.$paths>
> = true;
type PublicLoaderResult = LoaderResultFromSchema<typeof loaderSchema>;
const publicLoaderDataIsExact: Expect<
  Equal<PublicRootProps['loaderData'], PublicLoaderResult | undefined>
> = true;
// @ts-expect-error no-loader pages cannot expose a loader result
const noLoaderResult: PublicLoaderResult = noLoaderRootProps.loaderData;
void noLoaderResult;

declare const publicRootProps: PublicRootProps;
declare const publicOrdinaryChildProps: PublicOrdinaryChildProps;
declare const nonPublicRootProps: NonPublicRootProps;
declare const noLoaderRootProps: NoLoaderRootProps;
// @ts-expect-error internal page-ref metadata is not an outlet name
publicRootProps.getOutlet('__rootPaths');

const nonPublicAuth: AuthContext = nonPublicRootProps.ctx.auth;
const nonPublicDevice: DeviceContext = nonPublicRootProps.ctx.device;
void nonPublicAuth;
void nonPublicDevice;
void nonPublicRootProps.apiImplementations.getSession.execute;
void nonPublicRootProps.apiImplementations.codecFree.execute;

const noLoaderData: undefined = noLoaderRootProps.loaderData;
void noLoaderData;

// @ts-expect-error public root props cannot read contextual auth values
void publicRootProps.ctx.auth;
// @ts-expect-error public root props cannot read contextual auth decode results
void publicRootProps.ctxResult.auth;
// @ts-expect-error ordinary public children cannot regain contextual auth values
void publicOrdinaryChildProps.ctx.auth;
// @ts-expect-error ordinary public children cannot regain contextual auth decode results
void publicOrdinaryChildProps.ctxResult.auth;

void publicTree.$pages.main.child;
void nonPublicTree;
void unknownSelectionTree;
void incompatibleResolverTree;
void staticBelowDeferredTree;
declare const parameterizedPageProps: ParameterizedPageProps;
const parameterizedDetailPath = parameterizedPageProps.appPaths[':memberId'][
  ':detailId'
].getPath({ memberId: 'member-1', detailId: 'detail-1' });
const _parameterizedDetailPath: Expect<
  Equal<typeof parameterizedDetailPath, RouterHref>
> = true;
void _parameterizedDetailPath;
void publicRootPathsAreExact;
void publicChildPathsAreExact;
void publicLoaderDataIsExact;
void parameterizedPagePathsAreExact;

const statusStreamSchema = defineEventStreamSchema<
  Record<string, never>,
  Record<string, never>,
  { ready: { value: string } }
>({
  pathParams: () => okValidation({}),
  pathQuery: () => okValidation({}),
  eventTypes: () => okValidation({ ready: { value: 'ready' } }),
});
const statusStreamRoute = createEventStreamRoute({
  name: 'TypecheckStatusStream',
  path: '/api/typecheck/status',
  schema: statusStreamSchema,
  contextCodec: { auth: authCodec },
});
const streamTree = createAppRouteTree({ auth: authCodec })
  .api({ status: statusStreamRoute })
  .page({ component: PlainPage })
  .outlets(() => ({}));
type StreamPageProps = RoutePageProps<typeof streamTree>;
type StreamKeys = keyof StreamPageProps['eventStreams'];
const streamKeyIsLiteral: Expect<Equal<StreamKeys, 'status'>> = true;
declare const streamPageProps: StreamPageProps;
void streamPageProps.eventStreams.status;
// @ts-expect-error event-stream implementations reject keys not declared by the page
void streamPageProps.eventStreams.other;
type StreamRouteContext = (typeof streamTree)['__ctx']['rootCtx'];
const streamRouteContext: StreamRouteContext = { auth: null };
const streamRuntime = createQueryRuntime({
  ctx: streamRouteContext,
  apiImplementations: {},
});
const streamRunQuery: StreamPageProps['runQuery'] = streamRuntime.runQuery;
const streamMutation: StreamPageProps['mutation'] = streamRuntime.mutation;
void [streamKeyIsLiteral, streamRunQuery, streamMutation];
