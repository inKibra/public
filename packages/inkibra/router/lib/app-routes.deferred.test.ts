import { describe, expect, test } from 'bun:test';
import type { ComponentType } from 'react';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import { createAppRouteTree, type DeferredResolverArgs } from './app-routes';
import { createContextCodec } from './context-codec';
import type { ContextPair } from './context-runtime';
import { defineContextSchema } from './context-schema';
import { runDeferredFlow } from './deferred-runtime';
import { SerializableResult } from './result';
import { matchAppRoute } from './route-matcher';
import { type RouteComponent, strategy } from './strategy';

type AuthContext = { subject: string } | null;
type DeviceContext = { deviceId: string };

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

const emptyRecord: Record<string, never> = {};
const routeResponse = SerializableResult.toOk({ ok: true }, StatusCode.OK);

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

const contextualRoute = createAPIRoute({
  name: 'GetSession',
  method: HttpMethod.GET,
  path: '/api/session',
  schema: routeSchema,
  contextCodec: { auth: authCodec },
});

const PlainPage: ComponentType<Record<string, unknown>> = () => null;
const StrategyPage: ComponentType<never> = () => null;
const Placeholder: ComponentType = () => null;
const SyncPage = strategy.sync(async () => ({ default: StrategyPage }));
const LazyPage = strategy.lazy(async () => ({ default: StrategyPage }));

type TestContextCodecs = {
  readonly auth: typeof authCodec;
  readonly device: typeof deviceCodec;
};
type SelectedAuthResolverArgs = DeferredResolverArgs<
  Pick<TestContextCodecs, 'auth'>,
  readonly ['auth'],
  { readonly getSession: typeof contextualRoute }
>;

type NoApiResolverArgs = DeferredResolverArgs<
  Pick<TestContextCodecs, 'auth'>,
  readonly ['auth'],
  Record<string, never>
>;

describe('deferred app routes', () => {
  test('retains deferred config and exposes child pages and paths', () => {
    const selectedKeys = ['auth'] as const;
    const resolve = async () => {};

    const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
      .page({ component: PlainPage })
      .outlets((o) => ({
        member: o
          .deferred('member', {
            context: selectedKeys,
            api: { getSession: contextualRoute },
            resolve,
            placeholder: Placeholder,
          })
          .segments((s) => ({
            '': s.leaf('').page({ component: PlainPage }),
            profile: s.leaf('profile').page({ component: PlainPage }),
            sync: s.leaf('sync').page({ component: SyncPage }),
            lazy: s.leaf('lazy').page({ component: LazyPage }),
            plain: s.leaf('plain').page({ component: PlainPage }),
          })),
      }));

    const deferredNode = routes.__outlets.member;
    expect(deferredNode.__kind).toBe('deferredOutlet');
    if (deferredNode.__kind !== 'deferredOutlet') {
      throw new Error('Expected member outlet to be deferred');
    }

    expect(deferredNode.__config.deferred.selectedKeys).toEqual(['auth']);
    expect(deferredNode.__config.deferred.resolve).toBe(resolve);
    expect(deferredNode.__config.deferred.apiRoutes.getSession).toBe(
      contextualRoute,
    );
    expect(deferredNode.__config.deferred.placeholder).toBe(Placeholder);

    expect(routes.$paths).toMatchObject({
      '': { pattern: '/' },
      profile: { pattern: '/profile' },
    });
    expect(routes.$pages).toMatchObject({
      member: {
        '': { __kind: 'pageRef' },
        profile: { __kind: 'pageRef' },
        sync: { __kind: 'pageRef' },
        lazy: { __kind: 'pageRef' },
        plain: { __kind: 'pageRef' },
      },
    });
  });

  test('matched deferred config invokes the exact stored resolver with selected context and approved APIs', async () => {
    const expectedAuth: AuthContext = null;
    const resolverCalls: Array<{
      readonly ctxKeys: string[];
      readonly ctxResultKeys: string[];
      readonly apiKeys: string[];
    }> = [];
    const resolve = async ({
      ctx,
      ctxResult,
      api,
    }: SelectedAuthResolverArgs) => {
      expect(ctx.auth).toBe(expectedAuth);
      expect(api.getSession).toBeDefined();
      resolverCalls.push({
        ctxKeys: Object.keys(ctx),
        ctxResultKeys: Object.keys(ctxResult),
        apiKeys: Object.keys(api),
      });
    };

    const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
      .public()
      .page({ component: PlainPage })
      .outlets((o) => ({
        member: o
          .deferred('member', {
            context: ['auth'] as const,
            api: { getSession: contextualRoute },
            resolve,
            placeholder: Placeholder,
          })
          .segments(() => ({})),
      }));

    const deferredNode = routes.__outlets.member;
    if (deferredNode.__kind !== 'deferredOutlet') {
      throw new Error('Expected member outlet to be deferred');
    }
    const branch = matchAppRoute(routes, new URL('https://example.com/'))
      .outlets.member;
    if (!branch || branch.kind !== 'deferred') {
      throw new Error('Expected deferred branch');
    }

    expect(Object.is(branch.config, deferredNode.__config.deferred)).toBe(true);
    expect(Object.is(branch.config.resolve, resolve)).toBe(true);

    await runDeferredFlow({
      config: branch.config,
      outletName: 'member',
      childMatch: null,
      runtime: {
        appName: 'router-deferred-test',
        contextCodecs: { auth: authCodec, device: deviceCodec },
        apiImplementations: {
          getSession: {
            route: contextualRoute,
            execute: async () => routeResponse,
          },
        },
        readContext: (_appName, codec) => ({
          type: 'Ok',
          value: codec.defaultValue,
          decodeWarnings: [],
          warnings: [],
        }),
      },
    });

    expect(resolverCalls).toEqual([
      {
        ctxKeys: ['auth'],
        ctxResultKeys: ['auth'],
        apiKeys: ['getSession'],
      },
    ]);
  });

  test('omitted deferred API exposes an exact empty resolver API while retaining selected context', async () => {
    const resolverCalls: Array<{
      readonly ctx: ContextPair<Pick<TestContextCodecs, 'auth'>, 'auth'>['ctx'];
      readonly ctxResultKeys: string[];
      readonly apiKeys: string[];
    }> = [];
    const resolve = async ({ ctx, ctxResult, api }: NoApiResolverArgs) => {
      resolverCalls.push({
        ctx,
        ctxResultKeys: Object.keys(ctxResult),
        apiKeys: Object.keys(api),
      });
    };

    const routes = createAppRouteTree({ auth: authCodec, device: deviceCodec })
      .page({ component: PlainPage })
      .outlets((o) => ({
        member: o
          .deferred('member', {
            context: ['auth'] as const,
            resolve,
          })
          .segments(() => ({})),
      }));

    const deferredNode = routes.__outlets.member;
    if (deferredNode.__kind !== 'deferredOutlet') {
      throw new Error('Expected member outlet to be deferred');
    }
    const branch = matchAppRoute(routes, new URL('https://example.com/'))
      .outlets.member;
    if (!branch || branch.kind !== 'deferred') {
      throw new Error('Expected deferred branch');
    }
    expect(Object.is(branch.config, deferredNode.__config.deferred)).toBe(true);
    expect(branch.config.apiRoutes).toEqual({});

    await runDeferredFlow({
      config: branch.config,
      outletName: 'member',
      childMatch: null,
      runtime: {
        appName: 'router-deferred-no-api-test',
        contextCodecs: { auth: authCodec, device: deviceCodec },
        apiImplementations: {},
        readContext: (_appName, codec) => ({
          type: 'Ok',
          value: codec.defaultValue,
          decodeWarnings: [],
          warnings: [],
        }),
      },
    });

    expect(resolverCalls).toEqual([
      {
        ctx: { auth: null },
        ctxResultKeys: ['auth'],
        apiKeys: [],
      },
    ]);
  });

  test('throws when a static descendant is built below a deferred outlet', () => {
    const erasedStaticPage: RouteComponent = strategy.static(async () => ({
      default: StrategyPage,
    }));

    expect(() =>
      createAppRouteTree({ auth: authCodec })
        .page({ component: PlainPage })
        .outlets((o) => ({
          member: o
            .deferred('member', {
              context: ['auth'] as const,
              resolve: async () => {},
            })
            .segments((s) => ({
              // @ts-expect-error Error: strategy.static is not allowed below a deferred outlet
              staticChild: s
                .leaf('staticChild')
                .page({ component: erasedStaticPage }),
            })),
        })),
    ).toThrow('strategy.static is not allowed below a deferred outlet');
  });
});
