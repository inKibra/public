/** @jsxImportSource react */

import { describe, expect, test } from 'bun:test';
import initLogger from '@inkibra/logger';
import type { IValidation } from 'typia/lib/module';
import { renderToString } from 'react-dom/server';
import { StatusCode } from '../constants/status-code';
import { createAppRouteTree } from '../lib/app-routes';
import type { AppRouteNode, RoutePageProps } from '../lib/app-routes';
import { AppShell, runServerSideRender } from '../lib/app-shell-server';
import { createApp, prepare } from '../lib/create-app';
import {
  createEventStreamRoute,
  defineEventStreamSchema,
} from '../lib/event-stream-route';
import { SerializableResult } from '../lib/result';
import type { EventStreamHandler } from '../lib/use-event-stream-hooks';
import { useLive } from '../lib/use-event-stream-hooks';
import { defineAppSchema } from '../lib/create-app-shared';
import { createSegmentSource } from '../lib/location-source';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
} from '../lib/fetch-provider';

type Config = { name: string };
type LiveState = { count: number; label: string };
type LoaderResult = SerializableResult<LiveState, string>;

function ok<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function validateConfig(input: unknown): IValidation<Config> {
  if (
    typeof input === 'object' &&
    input !== null &&
    'name' in input &&
    typeof input.name === 'string'
  ) {
    return ok({ name: input.name });
  }
  return { success: false, errors: [], data: input };
}

function validateLiveState(input: unknown): IValidation<LiveState> {
  if (
    typeof input === 'object' &&
    input !== null &&
    'count' in input &&
    typeof input.count === 'number' &&
    'label' in input &&
    typeof input.label === 'string'
  ) {
    return ok({ count: input.count, label: input.label });
  }
  return { success: false, errors: [], data: input };
}

const appSchema = defineAppSchema<Config>({ config: validateConfig });
const loaderSchema = {
  response: validateLiveState,
  error: (input: unknown): IValidation<string> =>
    typeof input === 'string'
      ? ok(input)
      : { success: false, errors: [], data: input },
};

function validateChangedEvent(
  input: unknown,
): IValidation<Partial<{ changed: LiveState }>> {
  if (typeof input === 'object' && input !== null && 'changed' in input) {
    const validation = validateLiveState(input.changed);
    return validation.success ? ok({ changed: validation.data }) : validation;
  }
  return { success: false, errors: [], data: input };
}

const rootStream = createEventStreamRoute({
  name: 'RootLiveStream',
  path: '/events/root',
  schema: defineEventStreamSchema<
    Record<string, never>,
    Record<string, never>,
    { changed: LiveState }
  >({
    pathParams: () => ok({}),
    pathQuery: () => ok({}),
    eventTypes: validateChangedEvent,
  }),
});

const nestedStream = createEventStreamRoute({
  name: 'NestedLiveStream',
  path: '/events/nested',
  schema: defineEventStreamSchema<
    Record<string, never>,
    Record<string, never>,
    { changed: LiveState }
  >({
    pathParams: () => ok({}),
    pathQuery: () => ok({}),
    eventTypes: validateChangedEvent,
  }),
});

type RootOutletGetter = RoutePageProps<
  AppRouteNode<Record<string, never>, Record<string, never>>
>['getOutlet'];
type RootProps = {
  loaderData: LoaderResult | undefined;
  eventStreams: { rootAlias: EventStreamHandler<typeof rootStream> };
  getOutlet: RootOutletGetter;
};
type NestedProps = {
  loaderData: LoaderResult | undefined;
  eventStreams: { nestedAlias: EventStreamHandler<typeof nestedStream> };
};

function RootPage({
  loaderData,
  eventStreams,
  getOutlet,
}: RootProps): React.ReactNode {
  const live = useLive(
    loaderData,
    eventStreams.rootAlias,
    { pathParams: {}, pathQuery: {} },
    {},
  );
  const MainOutlet = getOutlet('main');
  return (
    <div
      data-root-live={
        live.data?.type === 'Ok'
          ? `${live.data.value.label}:${live.data.value.count}`
          : 'missing'
      }
      data-root-status={live.status}
    >
      root
      <MainOutlet />
    </div>
  );
}
function NestedPage({
  loaderData,
  eventStreams,
}: NestedProps): React.ReactNode {
  const live = useLive(
    loaderData,
    eventStreams.nestedAlias,
    { pathParams: {}, pathQuery: {} },
    {},
  );
  return (
    <div
      data-nested-live={
        live.data?.type === 'Ok'
          ? `${live.data.value.label}:${live.data.value.count}`
          : 'missing'
      }
      data-nested-status={live.status}
    >
      nested
    </div>
  );
}

function DirectLiveProbe({
  handler,
}: {
  handler: EventStreamHandler<typeof rootStream>;
}): React.ReactNode {
  const live = useLive(
    { count: 3, label: 'direct-ssr' },
    handler,
    { pathParams: {}, pathQuery: {} },
    {},
  );
  return (
    <span
      data-direct-live={`${live.data.label}:${live.data.count}`}
      data-direct-status={live.status}
    />
  );
}
function createRoutes() {
  return createAppRouteTree({})
    .api({ rootAlias: rootStream })
    .page<typeof loaderSchema>({
      component: RootPage,
      loader: {
        schema: loaderSchema,
        load: async () =>
          SerializableResult.toOk(
            { count: 7, label: 'root-loader' },
            StatusCode.OK,
          ),
      },
    })
    .outlets((outlets) => ({
      main: outlets.outlet('main').segments((segments) => ({
        nested: segments
          .leaf('nested')
          .api({ nestedAlias: nestedStream })
          .page<typeof loaderSchema>({
            component: NestedPage,
            loader: {
              schema: loaderSchema,
              load: async () =>
                SerializableResult.toOk(
                  { count: 11, label: 'nested-loader' },
                  StatusCode.OK,
                ),
            },
          }),
      })),
    }));
}

describe('SSR useLive event stream contract', () => {
  test('passes real root and nested aliased handlers while rendering loader-backed initial state without connecting', async () => {
    const routes = createRoutes();
    const app = createApp({
      appId: 'ssr-live-stream-contract',
      schema: appSchema,
      routes,
      defaultConfig: { name: 'test-app' },
    });

    const result = await runServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource('https://example.test/nested'),
        mountPath: '',
        mountPointId: 'app',
        hydration: 'static',
        apiImplementations: {},
      },
      <AppShell clientScript={null}>
        <AppShell.Head />
        <AppShell.Body>
          <AppShell.MountPoint />
        </AppShell.Body>
      </AppShell>,
    );

    expect(result.html).toContain('data-root-live="root-loader:7"');
    expect(result.html).toContain('data-nested-live="nested-loader:11"');
    expect(result.html).toContain('data-root-status="disconnected"');
    expect(result.html).toContain('data-nested-status="disconnected"');
  });
  test('does not acquire a real FetchProvider bus while SSR renders initial useLive state', () => {
    const transport = createFetchTransport({
      appName: 'ssr-live-direct',
      baseUrl: '',
      logger: initLogger('ssr-live-direct'),
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    });
    const handler = transport.createEventStreamHandler(rootStream);
    const html = renderToString(<DirectLiveProbe handler={handler} />);

    expect(html).toContain('data-direct-live="direct-ssr:3"');
    expect(html).toContain('data-direct-status="disconnected"');
    expect(transport.provider.activeEventStreamCount).toBe(0);
  });
});
