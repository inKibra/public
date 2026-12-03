/**
 * The router NSH binding's test app: a small route tree run by the real
 * router (`createStackApp`) over a real `FetchTransport`, whose network the
 * tests stub. Built by bun (`build.ts`) into `logic.bundle.js`, as an NSH
 * app's logic is: the router's runtime carries prepared schemas.
 *
 * - `/home`; `/home/item` an item page pushed over it (`[PARENT]`) with a
 *   loader (its skeleton shows while it loads), a query of the item and a
 *   mutation that saves it;
 * - `/parent/child` a parent whose outlet hands its child a capability;
 * - `/home/broken`, over home, a page that throws (its error view shows).
 */
import * as Logger from '@inkibra/logger';
import { stub } from '@inkibra/test-support';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../../constants/http-method';
import { StatusCode } from '../../constants/status-code';
import { createAPIRoute, defineRouteSchema } from '../../lib/api-route';
import {
  collectTreeApiRoutes,
  createAppRouteTree,
  type LoaderSchema,
  PARENT,
} from '../../lib/app-routes';
import { createCapabilityDefinition } from '../../lib/capability';
import { createMutation } from '../../lib/create-mutation';
import { createQuery } from '../../lib/create-query';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
  implementApiRoutes,
} from '../../lib/fetch-provider';
import { createVirtualSource } from '../../lib/location-source';
import { SerializableResult } from '../../lib/result';
import { createStackApp } from '../../lib/stack-app';
import type { StackApp } from '../../lib/stack-types';

type Item = {
  readonly type: 'TestItem';
  readonly id: string;
  readonly label: string;
};
type ItemResponse = SerializableResult.OkWithStatusCode<Item, StatusCode.OK>;

const ok = <T>(data: T): IValidation<T> => ({ success: true, data });
const isItemResponse = (input: unknown): IValidation<ItemResponse> => {
  const value = (input as { value?: Partial<Item> } | null)?.value;
  return typeof value?.label === 'string' && typeof value.id === 'string'
    ? ok(input as ItemResponse)
    : {
        success: false,
        data: input,
        errors: [{ path: '$input.value', expected: 'TestItem', value }],
      };
};
const itemRoute = (name: string, method: HttpMethod, path: string) =>
  createAPIRoute({
    name,
    method,
    path,
    schema: defineRouteSchema<
      Record<string, never>,
      Record<string, never>,
      undefined,
      ItemResponse
    >({
      pathParams: () => ok({}),
      pathQuery: () => ok({}),
      body: () => ok(undefined),
      response: isItemResponse,
    }),
  });

const getItem = itemRoute('getItem', HttpMethod.GET, '/api/test/item');
const saveItem = itemRoute('saveItem', HttpMethod.POST, '/api/test/item');
const noArgs = {
  pathParams: {},
  pathQuery: {},
  body: undefined,
  files: undefined,
};
const itemSelection = { type: 'TestItem', id: 'one' };

export const itemQuery = createQuery({
  apiRoutes: { getItem },
  map: (_args: Record<string, never>, ctx: object) => ({
    getItem: { handle: [noArgs, ctx], select: itemSelection },
  }),
  reduce: (results) =>
    results.getItem.type === 'Ok' ? results.getItem.value.label : 'failed',
  config: { staleTime: 60_000 },
});

export const saveItemMutation = createMutation({
  apiRoutes: { saveItem },
  map: (_args: Record<string, never>, ctx: object) => ({
    saveItem: { handle: [noArgs, ctx], select: itemSelection },
  }),
});

/** What the parent's outlet provides: a greeting by name. */
export const greeting = createCapabilityDefinition<{ name: string }, string>(
  'test.greeting',
);

const itemLoaderSchema = stub<LoaderSchema<string, never>>()({
  used: {},
  unused: { response: true, error: true },
});

/** Markers for each page's presentation: the app maps them to page modules. */
export const pages = {
  shell: () => null,
  home: () => null,
  item: () => null,
  parent: () => null,
  child: () => null,
  broken: () => null,
} as const;
export type PageKey = keyof typeof pages;

const routes = createAppRouteTree({})
  .page({ component: pages.shell })
  .outlets((o) => ({
    main: o.outlet('main').segments((s) => ({
      // Home, with the item and the broken page pushed over it.
      home: s
        .segment('home')
        .page({ component: pages.home })
        .outlets((h) => ({
          [PARENT]: h.replacement((r) => ({
            item: r
              .leaf('item')
              .api({ getItem, saveItem })
              .page({
                component: pages.item,
                loader: {
                  schema: itemLoaderSchema,
                  load: async (api) => {
                    const read = await api.getItem.execute(noArgs, {});
                    return read.type === 'Ok'
                      ? SerializableResult.toOk(read.value.label, StatusCode.OK)
                      : SerializableResult.toOk('unread', StatusCode.OK);
                  },
                },
              }),
            broken: r.leaf('broken').page({ component: pages.broken }),
          })),
        })),
      parent: s
        .segment('parent')
        .page({ component: pages.parent })
        .outlets((p) => ({
          detail: p
            .outlet('detail', { providesCapabilities: { greeting } })
            .segments((d) => ({
              child: d.leaf('child').page({ component: pages.child }),
            })),
        })),
    })),
  }));

export const paths = routes.$paths;

/** Which page a route presentation is. */
export function pageKeyOf(component: unknown): PageKey | undefined {
  for (const [key, marker] of Object.entries(pages))
    if (marker === component) return key as PageKey;
  return undefined;
}

export function createTestApp(options: {
  readonly path: string;
  readonly hasSkeleton: (page: PageKey) => boolean;
}): StackApp {
  const transport = createFetchTransport({
    baseUrl: 'https://router.test',
    fetch: (request) => fetch(request),
    logger: Logger.init('router-nsh-test'),
    appName: 'router-nsh-test',
    contextCodecs: {},
    storageAdapters: {
      session: createMemoryStorageAdapter(),
      device: createMemoryStorageAdapter(),
    },
  });
  return createStackApp({
    routes,
    source: createVirtualSource(
      `https://router.test/?nav=${encodeURIComponent(options.path)}`,
      'nav',
    ),
    baseUrl: 'https://router.test/',
    contextRuntimeDeps: { appName: 'router-nsh-test', contextCodecs: {} },
    apiImplementations: implementApiRoutes(
      transport.provider,
      collectTreeApiRoutes(routes),
    ),
    onError: (path, error) =>
      console.log(
        `ROUTER_NSH_NAVIGATION_FAILED ${path} ${error instanceof Error ? `${error.message}\n${error.stack}` : String(error)}`,
      ),
    hasPlaceholder: (page) => {
      const key = pageKeyOf(page.component);
      return key !== undefined && options.hasSkeleton(key);
    },
  });
}
