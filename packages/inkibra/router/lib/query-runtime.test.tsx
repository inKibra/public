/** @jsxImportSource react */

import { afterEach, describe, expect, mock, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToString } from 'react-dom/server';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import {
  type ClientApiExecutionResult,
  createAPIRoute,
  defineRouteSchema,
} from './api-route';
import { createClientTransportFailure } from './api-route-handler';
import { createAppRouteTree } from './app-routes';
import { createMutation } from './create-mutation';
import { createQuery } from './create-query';
import { AwaitResult } from './await-result';
import { buildQueryKey, QueryClient } from './query-client';
import {
  type ApiImplementationsMap,
  createQueryRuntime,
  QUERY_RUNTIME,
  skipQuery,
  routeQueryName,
} from './query-runtime';
import { useQuery } from './query-runtime-react';
import { renderMatchTree } from './render';
import { SerializableResult } from './result';
import { matchAppRoute } from './route-matcher';

type QueryRuntimeItem = {
  type: string;
  id: string;
  label: string;
  subject: string;
};

type QueryContext = {
  subject: string;
};

const responseFixture = SerializableResult.toOk(
  {
    type: 'QueryRuntimeItem',
    id: 'fixture',
    label: 'fixture',
    subject: 'fixture',
  } satisfies QueryRuntimeItem,
  StatusCode.OK,
);

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

function createItemRoute(name: string, path: string) {
  return createAPIRoute({
    name,
    method: HttpMethod.GET,
    path,
    schema: defineRouteSchema<
      Record<string, never>,
      Record<string, never>,
      undefined,
      typeof responseFixture
    >({
      pathParams: () => okValidation({}),
      pathQuery: () => okValidation({}),
      body: () => okValidation(undefined),
      response: (input) => okValidation(input as typeof responseFixture),
    }),
  });
}

const itemRoute = createItemRoute('item', '/api/query-runtime/item');
const declaredRoute = createItemRoute(
  'declared',
  '/api/query-runtime/declared',
);
const hiddenRoute = createItemRoute('hidden', '/api/query-runtime/hidden');

const handlerArgs = {
  pathParams: {},
  pathQuery: {},
  body: undefined,
  files: undefined,
};

const itemSelection = (id: string) => ({
  type: 'QueryRuntimeItem',
  id,
});

const itemQuery = createQuery({
  apiRoutes: { item: itemRoute },
  map: (args: { id: string }, ctx: QueryContext) => ({
    item: {
      handle: [handlerArgs, ctx],
      select: itemSelection(args.id),
    },
  }),
  reduce: (results) => {
    const routeResult = results.item;
    if (routeResult.type !== 'Ok') {
      throw new Error(`unexpected transport error: ${routeResult.error.type}`);
    }

    return `${routeResult.value.id}:${routeResult.value.label}:${routeResult.value.subject}`;
  },
  config: { staleTime: 0 },
});

const hiddenQuery = createQuery({
  apiRoutes: { hidden: hiddenRoute },
  map: (args: { id: string }, ctx: QueryContext) => ({
    hidden: {
      handle: [handlerArgs, ctx],
      select: itemSelection(args.id),
    },
  }),
  reduce: (results) => {
    const routeResult = results.hidden;
    if (routeResult.type !== 'Ok') {
      throw new Error(`unexpected transport error: ${routeResult.error.type}`);
    }

    return routeResult.value.label;
  },
  config: { staleTime: 0 },
});

const mixedQuery = createQuery({
  apiRoutes: { item: itemRoute, hidden: hiddenRoute },
  map: (_args: Record<string, never>, ctx: QueryContext) => ({
    item: {
      handle: [handlerArgs, ctx],
      select: itemSelection('item-1'),
    },
    hidden: {
      handle: [handlerArgs, ctx],
      select: itemSelection('hidden-1'),
    },
  }),
  reduce: (results) => ({
    item: results.item,
    hidden: results.hidden,
  }),
  config: { staleTime: 0 },
});
function readQuerySubject(ctx: unknown): string {
  if (
    ctx &&
    typeof ctx === 'object' &&
    'subject' in ctx &&
    typeof ctx.subject === 'string'
  ) {
    return ctx.subject;
  }

  throw new Error('query test handler received ctx without a subject');
}

function createItemHandler(route = itemRoute) {
  const execute = mock(async (_args: unknown, ctx: unknown) => {
    const subject = readQuerySubject(ctx);
    return SerializableResult.toOk(
      {
        type: 'QueryRuntimeItem',
        id: 'item-1',
        label: 'loaded',
        subject,
      } satisfies QueryRuntimeItem,
      StatusCode.OK,
    );
  });

  return {
    execute,
    handler: { route, execute } satisfies ApiImplementationsMap[string],
  };
}

async function expectPromiseToRemainPending<T>(promise: Promise<T>) {
  const stillPending = Symbol('still pending');
  const result = await Promise.race([
    promise.then(
      () => 'resolved' as const,
      () => 'rejected' as const,
    ),
    new Promise<typeof stillPending>((resolve) => {
      setTimeout(() => resolve(stillPending), 20);
    }),
  ]);

  expect(result).toBe(stillPending);
}

afterEach(async () => {
  if (typeof document !== 'undefined') {
    document.body.innerHTML = '';
  }
  Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('query runtime SSR suppression', () => {
  test('runQuery with ssr true returns an unresolved committed promise without executing the handler', async () => {
    const { execute, handler } = createItemHandler();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'server' },
        apiImplementations: { item: handler },
        ssr: true,
      },
      new QueryClient(),
    );

    const [promise, optimistic] = runtime.runQuery(itemQuery, { id: 'item-1' });

    expect(optimistic).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    await expectPromiseToRemainPending(promise);
    expect(execute).not.toHaveBeenCalled();
  });

  test('runQuery with ssr false still executes once and resolves the reduced result', async () => {
    const { execute, handler } = createItemHandler();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { item: handler },
        ssr: false,
      },
      new QueryClient(),
    );

    const [promise, optimistic] = runtime.runQuery(itemQuery, { id: 'item-1' });

    expect(optimistic).toBeUndefined();
    await expect(promise).resolves.toBe('item-1:loaded:client');
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]?.[1]).toEqual({ subject: 'client' });
  });

  test('runQuery reducer receives keyed direct route results with mixed success and failure', async () => {
    const item = createItemHandler(itemRoute);
    const hiddenExecute = mock(
      async (): Promise<ClientApiExecutionResult<typeof hiddenRoute>> =>
        createClientTransportFailure({
          type: 'TransportError',
          message: 'offline',
        }),
    );
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: {
          item: item.handler,
          hidden: {
            route: hiddenRoute,
            execute: hiddenExecute,
          },
        },
        ssr: false,
      },
      new QueryClient(),
    );

    const [promise, optimistic] = runtime.runQuery(mixedQuery, {});

    expect(optimistic).toBeUndefined();
    const result = await promise;
    expect(result.item.type).toBe('Ok');
    if (result.item.type !== 'Ok') {
      throw new Error('expected item success');
    }
    expect(result.item.value.id).toBe('item-1');
    expect(result.hidden.type).toBe('Err');
    if (result.hidden.type !== 'Err') {
      throw new Error('expected hidden failure');
    }
    expect(result.hidden.error.type).toBe('TransportError');
    expect(item.execute).toHaveBeenCalledTimes(1);
    expect(hiddenExecute).toHaveBeenCalledTimes(1);
  });

  test('useQuery with an ssr runtime keeps hook execution pending without executing the handler', async () => {
    const { execute, handler } = createItemHandler();
    const client = new QueryClient();
    const ctx = {
      [QUERY_RUNTIME]: {
        client,
        apiImplementations: { item: handler },
        pageScope: 'ssr-hook-test',
        ctx: { subject: 'server-hook' },
        ssr: true,
      },
    };
    let committedPromise: Promise<string> | undefined;
    let optimisticValue: string | undefined | 'not-rendered' = 'not-rendered';

    function Probe() {
      const [promise, optimistic] = useQuery(ctx, itemQuery, { id: 'item-1' });
      committedPromise = promise;
      optimisticValue = optimistic;
      return <span>{optimistic ?? 'pending'}</span>;
    }

    const html = renderToString(<Probe />);

    expect(html).toContain('pending');
    expect(optimisticValue).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
    expect(committedPromise).toBeDefined();
    await expectPromiseToRemainPending(committedPromise as Promise<string>);
    expect(execute).not.toHaveBeenCalled();
  });

  test('rendered page queries cannot use handlers omitted from the page api map', async () => {
    const declared = createItemHandler(declaredRoute);
    const hidden = createItemHandler(hiddenRoute);
    let rejectedPromise: Promise<string> | undefined;

    function Page(props: {
      runQuery: (
        query: typeof hiddenQuery,
        args: { id: string },
      ) => [Promise<string>, string | undefined];
    }) {
      const [promise] = props.runQuery(hiddenQuery, { id: 'hidden-1' });
      rejectedPromise = promise;
      void promise.catch(() => undefined);
      return <span>filtered page</span>;
    }

    const routes = createAppRouteTree({})
      .api({ declared: declaredRoute })
      .page({ component: Page })
      .outlets((outlets) => ({
        main: outlets.outlet('main').segments(() => ({})),
      }));
    const match = matchAppRoute(routes, new URL('https://example.com/'));
    const apiImplementations = {
      declared: declared.handler,
      hidden: hidden.handler,
    };
    const renderResult = renderMatchTree<typeof routes>(
      { kind: 'committed', match, loaderData: {} },
      'query-runtime-page-scope-test',
      routes.$paths,
      () => undefined,
      new Map(),
      '/',
      { subject: 'client-page' },
      {},
      apiImplementations,
      {},
      new QueryClient(),
      '',
      undefined,
      {},
      {
        mode: 'client',
        deferredRuntime: {
          appName: 'query-runtime-page-scope-test',
          contextCodecs: {},
          apiImplementations,
          readContext: () => undefined,
        },
      },
    );

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(renderResult.element);
      await Promise.resolve();
    });

    expect(document.body.textContent).toContain('filtered page');
    expect(rejectedPromise).toBeDefined();
    await expect(rejectedPromise as Promise<string>).rejects.toThrow(
      'runQuery: No handler for route "hidden"',
    );
    expect(hidden.execute).not.toHaveBeenCalled();
    expect(declared.execute).not.toHaveBeenCalled();

    await act(async () => {
      root?.unmount();
    });
  });
});

describe('useQuery promise memoization', () => {
  test('a query rejected before its boundary mounts still renders that rejection', async () => {
    const failure = createClientTransportFailure({
      type: 'TransportError',
      message: 'offline',
    });
    const ctx = {
      [QUERY_RUNTIME]: {
        client: new QueryClient(),
        apiImplementations: {
          item: { route: itemRoute, execute: async () => failure },
        },
        pageScope: 'delayed-error-boundary',
        ctx: { subject: 'client' },
      },
    };
    let showBoundary: (() => void) | undefined;
    function Probe() {
      const [promise] = useQuery(ctx, itemQuery, { id: 'item-1' });
      const [ready, setReady] = useState(false);
      showBoundary = () => setReady(true);
      return ready ? (
        <AwaitResult
          resolve={promise}
          initialLoading={<span>Loading query</span>}
          initialError={(error) => <span role="alert">{error.message}</span>}
        >
          {(value) => <span>{value}</span>}
        </AwaitResult>
      ) : (
        <span>Waiting for parent query</span>
      );
    }
    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    const container = document.createElement('div');
    document.body.append(container);
    const root = createRoot(container);
    try {
      await act(async () => {
        root.render(<Probe />);
      });
      // Cross an event-loop turn before mounting the consumer. An unobserved
      // rejection fails the test runner even if a later boundary handles it.
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(container.textContent).toBe('Waiting for parent query');
      await act(async () => {
        showBoundary?.();
      });
      expect(container.querySelector('[role="alert"]')?.textContent).toBe(
        'unexpected transport error: TransportError',
      );
      expect(container.textContent).not.toContain('Loading query');
    } finally {
      await act(async () => root.unmount());
    }
  });

  test('useQuery returns a stable promise identity across re-renders', async () => {
    const { execute, handler } = createItemHandler();
    const client = new QueryClient();
    const ctx = {
      [QUERY_RUNTIME]: {
        client,
        apiImplementations: { item: handler },
        pageScope: 'memoized-promise-test',
        ctx: { subject: 'client' },
        ssr: false,
      },
    };
    const promises: Promise<string>[] = [];
    let forceRender: (() => void) | undefined;

    function Probe() {
      const [promise] = useQuery(ctx, itemQuery, { id: 'item-1' });
      promises.push(promise);
      return <span>probe</span>;
    }

    function Parent() {
      const [, setRevision] = useState(0);
      forceRender = () => setRevision((revision) => revision + 1);
      return <Probe />;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Parent />);
      await Promise.resolve();
    });
    const firstPromise = promises[0];
    if (!firstPromise) throw new Error('Probe did not render');
    await expect(firstPromise).resolves.toBe('item-1:loaded:client');

    await act(async () => {
      forceRender?.();
      forceRender?.();
      forceRender?.();
      await Promise.resolve();
    });

    expect(promises.length).toBeGreaterThan(1);
    expect(promises.every((promise) => promise === firstPromise)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.unmount();
    });
  });

  test('invalidateBySelection busts the memoized promise and refetches', async () => {
    const { execute, handler } = createItemHandler();
    const client = new QueryClient();
    const ctx = {
      [QUERY_RUNTIME]: {
        client,
        apiImplementations: { item: handler },
        pageScope: 'invalidation-promise-test',
        ctx: { subject: 'client' },
        ssr: false,
      },
    };
    const promises: Promise<string>[] = [];

    function Probe() {
      const [promise] = useQuery(ctx, itemQuery, { id: 'item-1' });
      promises.push(promise);
      return <span>probe</span>;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });
    const firstPromise = promises[0];
    if (!firstPromise) throw new Error('Probe did not render');
    await expect(firstPromise).resolves.toBe('item-1:loaded:client');
    expect(execute).toHaveBeenCalledTimes(1);

    await act(async () => {
      client.invalidateBySelection(itemSelection('item-1'));
      await Promise.resolve();
    });

    const refetchedPromise = promises[promises.length - 1];
    if (!refetchedPromise) throw new Error('Probe did not re-render');
    expect(refetchedPromise).not.toBe(firstPromise);
    await expect(refetchedPromise).resolves.toBe('item-1:loaded:client');
    expect(execute).toHaveBeenCalledTimes(2);
    await act(async () => {
      root?.unmount();
    });
  });

  test('invalidating a composed query second selection rebuilds and refetches the query', async () => {
    const item = createItemHandler(itemRoute);
    const hidden = createItemHandler(hiddenRoute);
    const client = new QueryClient();
    const ctx = {
      [QUERY_RUNTIME]: {
        client,
        apiImplementations: { item: item.handler, hidden: hidden.handler },
        pageScope: 'composed-second-selection-invalidation',
        ctx: { subject: 'client' },
        ssr: false,
      },
    };
    const promises: Promise<unknown>[] = [];

    function Probe() {
      const [promise] = useQuery(ctx, mixedQuery, {});
      promises.push(promise);
      return <span>probe</span>;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });
    const firstPromise = promises[0];
    if (!firstPromise) throw new Error('Probe did not render');
    await firstPromise;
    expect(item.execute).toHaveBeenCalledTimes(1);
    expect(hidden.execute).toHaveBeenCalledTimes(1);

    await act(async () => {
      client.invalidateBySelection(itemSelection('hidden-1'));
      await Promise.resolve();
    });

    const refetchedPromise = promises[promises.length - 1];
    if (!refetchedPromise) throw new Error('Probe did not re-render');
    expect(refetchedPromise).not.toBe(firstPromise);
    await refetchedPromise;
    expect(item.execute).toHaveBeenCalledTimes(2);
    expect(hidden.execute).toHaveBeenCalledTimes(2);
    await act(async () => {
      root?.unmount();
    });
  });

  test('useQuery returns a new promise when query args change', async () => {
    const { execute, handler } = createItemHandler();
    const client = new QueryClient();
    const ctx = {
      [QUERY_RUNTIME]: {
        client,
        apiImplementations: { item: handler },
        pageScope: 'args-promise-test',
        ctx: { subject: 'client' },
        ssr: false,
      },
    };
    const promises: Promise<string>[] = [];
    let changeArgs: (() => void) | undefined;

    function Parent() {
      const [id, setId] = useState('item-1');
      changeArgs = () => setId('item-2');
      const [promise] = useQuery(ctx, itemQuery, { id });
      promises.push(promise);
      return <span>probe</span>;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Parent />);
      await Promise.resolve();
    });
    const firstPromise = promises[0];
    if (!firstPromise) throw new Error('Probe did not render');
    await expect(firstPromise).resolves.toBe('item-1:loaded:client');

    await act(async () => {
      changeArgs?.();
      await Promise.resolve();
    });

    const changedPromise = promises[promises.length - 1];
    if (!changedPromise) throw new Error('Probe did not re-render');
    expect(changedPromise).not.toBe(firstPromise);
    await expect(changedPromise).resolves.toBe('item-1:loaded:client');
    expect(execute).toHaveBeenCalledTimes(2);
    await act(async () => {
      root?.unmount();
    });
  });
});

describe('useQuery skipQuery', () => {
  test('a skipped query executes nothing and stays pending until it gets args', async () => {
    const { execute, handler } = createItemHandler();
    const ctx = {
      [QUERY_RUNTIME]: {
        client: new QueryClient(),
        apiImplementations: { item: handler },
        pageScope: 'skip-query-test',
        ctx: { subject: 'client' },
        ssr: false,
      },
    };
    const rendered: Array<{
      promise: Promise<string>;
      snapshot: string | undefined;
    }> = [];
    let start: (() => void) | undefined;

    function Probe() {
      const [id, setId] = useState<string | null>(null);
      start = () => setId('item-1');
      const [promise, snapshot] = useQuery(
        ctx,
        itemQuery,
        id === null ? skipQuery : { id },
      );
      rendered.push({ promise, snapshot });
      return <span>probe</span>;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });
    const skipped = rendered[0];
    if (!skipped) throw new Error('Probe did not render');
    expect(skipped.snapshot).toBeUndefined();
    await expectPromiseToRemainPending(skipped.promise);
    expect(execute).toHaveBeenCalledTimes(0);

    await act(async () => {
      start?.();
      await Promise.resolve();
    });
    const running = rendered[rendered.length - 1];
    if (!running) throw new Error('Probe did not re-render');
    await expect(running.promise).resolves.toBe('item-1:loaded:client');
    expect(execute).toHaveBeenCalledTimes(1);
    await act(async () => {
      root?.unmount();
    });
  });
});

describe('QueryClient runtime semantics', () => {
  test('fetchQuery reuses fresh successful responses', async () => {
    const firstResult = SerializableResult.toOk(
      {
        type: 'QueryRuntimeItem',
        id: 'fresh-success',
        label: 'first',
        subject: 'cache',
      } satisfies QueryRuntimeItem,
      StatusCode.OK,
    );
    const execute = mock(async () => firstResult);
    const client = new QueryClient();
    const selection = itemSelection('fresh-success');

    await expect(
      client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
        selection,
        queryName: 'fresh-query',
        staleTime: 60_000,
      }),
    ).resolves.toBe(firstResult);
    await expect(
      client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
        selection,
        queryName: 'fresh-query',
        staleTime: 60_000,
      }),
    ).resolves.toBe(firstResult);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  test('invalidateBySelection marks matching fresh queries stale and causes refetch', async () => {
    const loaded: QueryRuntimeItem[] = [];
    const execute = mock(async () => {
      const id = `invalidated-${loaded.length + 1}`;
      const item = {
        type: 'QueryRuntimeItem',
        id,
        label: id,
        subject: 'cache',
      } satisfies QueryRuntimeItem;
      loaded.push(item);
      return SerializableResult.toOk(item, StatusCode.OK);
    });
    const client = new QueryClient();
    const selection = itemSelection('invalidated');

    await client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
      selection,
      queryName: 'invalidated-query',
      staleTime: 60_000,
    });
    client.invalidateBySelection(selection);
    await client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
      selection,
      queryName: 'invalidated-query',
      staleTime: 60_000,
    });

    expect(execute).toHaveBeenCalledTimes(2);
    expect(loaded.map((item) => item.id)).toEqual([
      'invalidated-1',
      'invalidated-2',
    ]);
  });

  test('transport failures retain prior success data while setting lifecycle error state', async () => {
    const success = SerializableResult.toOk(
      {
        type: 'QueryRuntimeItem',
        id: 'retained',
        label: 'retained success',
        subject: 'cache',
      } satisfies QueryRuntimeItem,
      StatusCode.OK,
    );
    const failure = createClientTransportFailure({
      type: 'TransportError',
      message: 'offline',
    });
    const execute = mock<
      () => Promise<ClientApiExecutionResult<typeof itemRoute>>
    >(async () => success);
    const client = new QueryClient();
    const selection = itemSelection('retained');
    const key = buildQueryKey(
      'retained-query',
      selection,
      handlerArgs,
      undefined,
    );

    await client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
      selection,
      queryName: 'retained-query',
      staleTime: 0,
    });
    client.invalidateBySelection(selection);
    execute.mockImplementationOnce(async () => failure);
    await expect(
      client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
        selection,
        queryName: 'retained-query',
        staleTime: 0,
      }),
    ).resolves.toBe(failure);

    const state = client.getQueryState<typeof success, typeof failure>(key);
    expect(state?.data).toBe(success);
    expect(state?.error).toBe(failure);
    expect(state?.phase).toBe('revalidationError');
    expect(client.getData<QueryRuntimeItem>(selection)).toEqual(success.value);
    expect(client.getRouteSnapshot(key, selection, 'global')).toEqual({
      data: failure,
      available: true,
      optimistic: false,
    });
  });

  test('a reducer-rejected response stays on the promise error path during cached renders', async () => {
    const failure = createClientTransportFailure({
      type: 'TransportError',
      message: 'offline',
    });
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: {
          item: { route: itemRoute, execute: async () => failure },
        },
        ssr: false,
      },
      new QueryClient(),
    );
    await expect(
      runtime.runQuery(itemQuery, { id: 'item-1' })[0],
    ).rejects.toThrow('unexpected transport error');
    const [promise, current] = runtime.runQuery(itemQuery, { id: 'item-1' });
    expect(current).toBeUndefined();
    await expect(promise).rejects.toThrow('unexpected transport error');
  });

  test('unexpected handler exceptions reject fetchQuery and set lifecycle error state without conversion', async () => {
    const unexpected = new Error('handler exploded');
    const execute = mock(async () => {
      throw unexpected;
    });
    const client = new QueryClient();
    const selection = itemSelection('throws');
    const key = buildQueryKey(
      'throwing-query',
      selection,
      handlerArgs,
      undefined,
    );

    await expect(
      client.fetchQuery({ route: itemRoute, execute }, handlerArgs, {
        selection,
        queryName: 'throwing-query',
      }),
    ).rejects.toBe(unexpected);

    const state = client.getQueryState<unknown, Error>(key);
    expect(state?.phase).toBe('error');
    expect(state?.error).toBe(unexpected);
  });

  test('mutations replace optimistic overlays with canonical responses and preserve run ordering', async () => {
    const selection = itemSelection('optimistic-item');
    const client = new QueryClient();
    const committed = SerializableResult.toOk(
      {
        type: 'QueryRuntimeItem',
        id: 'optimistic-item',
        label: 'committed',
        subject: 'mutation',
      } satisfies QueryRuntimeItem,
      StatusCode.OK,
    );
    const completionOrder: string[] = [];
    const execute = mock(async (_args: unknown, ctx: unknown) => {
      const label = readQuerySubject(ctx);
      completionOrder.push(label);
      return SerializableResult.toOk(
        {
          type: 'QueryRuntimeItem',
          id: 'optimistic-item',
          label,
          subject: 'mutation',
        } satisfies QueryRuntimeItem,
        StatusCode.OK,
      );
    });
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'runtime' },
        apiImplementations: {
          item: { route: itemRoute, execute },
        },
        ssr: false,
      },
      client,
    );
    await client.fetchQuery(
      { route: itemRoute, execute: mock(async () => committed) },
      handlerArgs,
      { selection, queryName: 'mutation-base', staleTime: 60_000 },
    );

    const mutationPlan = createMutation({
      apiRoutes: { item: itemRoute },
      map: (args: { label: string }, _ctx: QueryContext) => ({
        item: {
          handle: [handlerArgs, { subject: args.label }],
          select: selection,
        },
      }),
      optimistic: (args: { label: string }, current) =>
        current ? { ...current, label: args.label } : undefined,
    });
    const boundMutation = runtime.mutation(mutationPlan, {
      defaultScope: 'page',
    });

    const first = boundMutation.run({ label: 'first' });
    expect(client.getData<QueryRuntimeItem>(selection, ['page'])?.label).toBe(
      'first',
    );
    await expect(first).resolves.toEqual({
      item: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({ label: 'first' }),
      }),
    });
    expect(client.getData<QueryRuntimeItem>(selection, ['page'])?.label).toBe(
      'first',
    );

    const second = boundMutation.run({ label: 'second' });
    expect(client.getData<QueryRuntimeItem>(selection, ['page'])?.label).toBe(
      'second',
    );
    await expect(second).resolves.toEqual({
      item: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({ label: 'second' }),
      }),
    });
    expect(completionOrder).toEqual(['first', 'second']);
    expect(client.getData<QueryRuntimeItem>(selection, ['page'])?.label).toBe(
      'second',
    );
    expect(boundMutation.result).toEqual({
      item: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({ label: 'second' }),
      }),
    });
  });
  test('runQuery exposes the reduced scalar snapshot after all route selections are cached', async () => {
    const { handler } = createItemHandler();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { item: handler },
        ssr: false,
      },
      new QueryClient(),
    );

    const first = runtime.runQuery(itemQuery, { id: 'item-1' });
    await expect(first[0]).resolves.toBe('item-1:loaded:client');
    const second = runtime.runQuery(itemQuery, { id: 'item-1' });

    expect(second[1]).toBe('item-1:loaded:client');
    expect(second[2].optimistic).toBe(false);
  });

  test('an empty non-entity array is not replaced by a cache selection', async () => {
    const values: string[] = [];
    const response = SerializableResult.toOk(values, StatusCode.OK);
    const route = createAPIRoute({
      name: 'string-list',
      method: HttpMethod.GET,
      path: '/api/query-runtime/string-list',
      schema: defineRouteSchema({
        pathParams: () => okValidation({}),
        pathQuery: () => okValidation({}),
        body: () => okValidation(undefined),
        response: () => okValidation(response),
      }),
    });
    const query = createQuery({
      apiRoutes: { list: route },
      map: (_args: Record<string, never>, ctx: QueryContext) => ({
        list: {
          handle: [handlerArgs, ctx],
          select: { type: 'QueryRuntimeItem' },
        },
      }),
      reduce: (results) => results.list,
      config: { staleTime: Infinity },
    });
    const client = new QueryClient();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { list: { route, execute: async () => response } },
        ssr: false,
      },
      client,
    );
    await runtime.runQuery(query, {})[0];
    client.cache.set('QueryRuntimeItem', 'committed', {
      type: 'QueryRuntimeItem',
      id: 'committed',
      label: 'Committed',
      subject: 'client',
    });
    client.applyOptimistic(
      {
        type: 'QueryRuntimeItem',
        id: 'optimistic',
        label: 'Optimistic',
        subject: 'client',
      },
      'global',
      Symbol('insert'),
    );
    const snapshot = runtime.runQuery(query, {});
    expect(snapshot[1]).toEqual(response);
    expect(snapshot[2].optimistic).toBe(false);
  });

  test('loaded empty lists remain available across optimistic-only insertion and rollback', async () => {
    const items: QueryRuntimeItem[] = [];
    const empty = SerializableResult.toOk(items, StatusCode.OK);
    const route = createAPIRoute({
      name: 'empty-list',
      method: HttpMethod.GET,
      path: '/api/query-runtime/empty-list',
      schema: defineRouteSchema<
        Record<string, never>,
        Record<string, never>,
        undefined,
        typeof empty
      >({
        pathParams: () => okValidation({}),
        pathQuery: () => okValidation({}),
        body: () => okValidation(undefined),
        response: () => okValidation(empty),
      }),
    });
    const query = createQuery({
      apiRoutes: { list: route },
      map: (_args: Record<string, never>, ctx: QueryContext) => ({
        list: {
          handle: [handlerArgs, ctx],
          projection: 'entity-list',
          select: { type: 'QueryRuntimeItem' },
        },
      }),
      reduce: (results) => {
        if (results.list.type !== 'Ok') throw new Error('List request failed');
        return { labels: results.list.value.map((item) => item.label) };
      },
      config: { staleTime: Infinity },
    });
    const client = new QueryClient();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { list: { route, execute: async () => empty } },
        ssr: false,
      },
      client,
    );
    const initial = runtime.runQuery(query, {});
    expect(initial[1]).toBeUndefined();
    await expect(initial[0]).resolves.toEqual({ labels: [] });
    expect(runtime.runQuery(query, {})[1]).toEqual({ labels: [] });
    const token = Symbol('optimistic insertion');
    client.applyOptimistic(
      { type: 'QueryRuntimeItem', id: 'new', label: 'New', subject: 'client' },
      'global',
      token,
    );
    const optimistic = runtime.runQuery(query, {});
    expect(optimistic[1]).toEqual({ labels: ['New'] });
    expect(optimistic[2].optimistic).toBe(true);
    const responseQuery = createQuery({
      ...query._definition,
      map: (_args: Record<string, never>, ctx: QueryContext) => ({
        list: {
          handle: [handlerArgs, ctx],
          projection: 'response',
          select: { type: 'QueryRuntimeItem' },
        },
      }),
    });
    const serverOwned = runtime.runQuery(responseQuery, {});
    expect(serverOwned[1]).toEqual({ labels: [] });
    expect(serverOwned[2].optimistic).toBe(false);
    client.removeOptimistic(token);
    const reverted = runtime.runQuery(query, {});
    expect(reverted[1]).toEqual({ labels: [] });
    expect(reverted[2].optimistic).toBe(false);
  });

  test('response projection keeps server membership and order while showing current entity versions', async () => {
    const item = (id: string, label: string): QueryRuntimeItem => ({
      type: 'QueryRuntimeItem',
      id,
      label,
      subject: 'client',
    });
    const page = SerializableResult.toOk(
      [item('b', 'B'), item('a', 'A')],
      StatusCode.OK,
    );
    const route = createAPIRoute({
      name: 'server-page',
      method: HttpMethod.GET,
      path: '/api/query-runtime/server-page',
      schema: defineRouteSchema<
        Record<string, never>,
        Record<string, never>,
        undefined,
        typeof page
      >({
        pathParams: () => okValidation({}),
        pathQuery: () => okValidation({}),
        body: () => okValidation(undefined),
        response: () => okValidation(page),
      }),
    });
    const query = createQuery({
      apiRoutes: { list: route },
      map: (_args: Record<string, never>, ctx: QueryContext) => ({
        list: {
          handle: [handlerArgs, ctx],
          projection: 'response',
          select: { type: 'QueryRuntimeItem' },
        },
      }),
      reduce: (results) => {
        if (results.list.type !== 'Ok') throw new Error('List request failed');
        return results.list.value.map((entry) => entry.label);
      },
      config: { staleTime: Infinity },
    });
    const client = new QueryClient();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { list: { route, execute: async () => page } },
        ssr: false,
      },
      client,
    );
    await runtime.runQuery(query, {})[0];
    client.cache.set('QueryRuntimeItem', 'c', item('c', 'Unlisted'));

    const rename = Symbol('rename');
    client.applyOptimistic(item('a', 'A renamed'), 'global', rename);
    client.applyOptimistic(item('d', 'Created'), 'global', Symbol('create'));
    const optimistic = runtime.runQuery(query, {});
    expect(optimistic[1]).toEqual(['B', 'A renamed']);
    expect(optimistic[2].optimistic).toBe(true);
    const key = buildQueryKey(
      routeQueryName('list'),
      { type: 'QueryRuntimeItem' },
      handlerArgs,
      'global',
    );
    expect(
      client.getRouteSnapshot(
        key,
        { type: 'QueryRuntimeItem' },
        false,
        'response',
      ),
    ).toEqual({ data: page, available: true, optimistic: false });

    client.removeOptimistic(rename);
    expect(runtime.runQuery(query, {})[1]).toEqual(['B', 'A']);
    expect(runtime.runQuery(query, {})[2].optimistic).toBe(false);
    client.cache.set('QueryRuntimeItem', 'a', item('a', 'Committed rename'));
    expect(runtime.runQuery(query, {})[1]).toEqual(['B', 'Committed rename']);

    const removal = client.cache.setOptimistic(
      'QueryRuntimeItem',
      'b',
      null,
      'global',
    );
    expect(runtime.runQuery(query, {})[1]).toEqual(['Committed rename']);
    expect(runtime.runQuery(query, {})[2].optimistic).toBe(true);
    client.removeOptimistic(removal);
    expect(runtime.runQuery(query, {})[1]).toEqual(['B', 'Committed rename']);
    expect(runtime.runQuery(query, {})[2].optimistic).toBe(false);

    client.cache.delete('QueryRuntimeItem', 'a');
    expect(runtime.runQuery(query, {})[1]).toEqual(['B', 'A']);

    client.cache.setStatus('QueryRuntimeItem', 'b', 'deleted');
    expect(runtime.runQuery(query, {})[1]).toEqual(['A']);
  });
  test('optimistic route snapshots replace entity payload but preserve committed metadata', async () => {
    const client = new QueryClient();
    const selection = itemSelection('metadata');
    const committed = SerializableResult.toOk(
      {
        type: 'QueryRuntimeItem',
        id: 'metadata',
        label: 'committed',
        subject: 'metadata',
      } satisfies QueryRuntimeItem,
      StatusCode.OK,
    );
    const key = buildQueryKey(
      'metadata-query',
      selection,
      handlerArgs,
      undefined,
    );
    await client.fetchQuery(
      { route: itemRoute, execute: mock(async () => committed) },
      handlerArgs,
      { selection, queryName: 'metadata-query', staleTime: 60_000 },
    );
    const token = Symbol('metadata');
    client.applyOptimistic(
      {
        type: 'QueryRuntimeItem',
        id: 'metadata',
        label: 'optimistic',
        subject: 'metadata',
      },
      'global',
      token,
    );

    const snapshot = client.getRouteSnapshot(key, selection, 'global');
    expect(snapshot.data).toEqual({
      ...committed,
      value: expect.objectContaining({ label: 'optimistic' }),
    });
    expect(snapshot.optimistic).toBe(true);
    client.removeOptimistic(token);
  });

  test('runQuery composes current values from every cached route selection', async () => {
    const item = createItemHandler(itemRoute);
    const hiddenExecute = mock(async (_args: unknown, ctx: unknown) =>
      SerializableResult.toOk(
        {
          type: 'QueryRuntimeItem',
          id: 'hidden-1',
          label: 'hidden-loaded',
          subject: readQuerySubject(ctx),
        } satisfies QueryRuntimeItem,
        StatusCode.OK,
      ),
    );
    const hidden = { handler: { route: hiddenRoute, execute: hiddenExecute } };
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { item: item.handler, hidden: hidden.handler },
        ssr: false,
      },
      new QueryClient(),
    );

    const first = runtime.runQuery(mixedQuery, {});
    await first[0];
    const second = runtime.runQuery(mixedQuery, {});

    expect(second[1]).toEqual({
      item: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({ id: 'item-1', label: 'loaded' }),
      }),
      hidden: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({
          id: 'hidden-1',
          label: 'hidden-loaded',
        }),
      }),
    });
  });

  test('refetch invalidates an infinitely fresh query key and returns fresh data', async () => {
    let version = 0;
    const execute = mock(async () =>
      SerializableResult.toOk(
        {
          type: 'QueryRuntimeItem',
          id: 'refetch',
          label: `version-${++version}`,
          subject: 'refetch',
        } satisfies QueryRuntimeItem,
        StatusCode.OK,
      ),
    );
    const route = { route: itemRoute, execute };
    const query = createQuery({
      apiRoutes: { item: itemRoute },
      map: (_args: Record<string, never>, _ctx: QueryContext) => ({
        item: {
          handle: [handlerArgs, { subject: 'client' }],
          select: itemSelection('refetch'),
        },
      }),
      reduce: (results) => {
        if (results.item.type !== 'Ok') throw new Error('expected success');
        return results.item.value.label;
      },
      config: { staleTime: Infinity },
    });
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: { item: route },
        ssr: false,
      },
      new QueryClient(),
    );

    const first = runtime.runQuery(query, {});
    await expect(first[0]).resolves.toBe('version-1');
    const refreshed = first[2].refetch();

    await expect(refreshed).resolves.toBe('version-2');
    expect(execute).toHaveBeenCalledTimes(2);
  });

  test.each(['success', 'failure'] as const)(
    'refetch during an in-flight %s waits for a post-invalidation response',
    async (outcome) => {
      const pending =
        Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>();
      let requests = 0;
      const fresh = SerializableResult.toOk(
        {
          type: 'QueryRuntimeItem',
          id: 'pending-refetch',
          label: 'fresh',
          subject: 'client',
        } satisfies QueryRuntimeItem,
        StatusCode.OK,
      );
      const execute = async () => {
        requests++;
        return requests === 1 ? pending.promise : fresh;
      };
      const query = createQuery({
        apiRoutes: { item: itemRoute },
        map: (_args: Record<string, never>, ctx: QueryContext) => ({
          item: {
            handle: [handlerArgs, ctx],
            select: itemSelection('pending-refetch'),
          },
        }),
        reduce: (results) => {
          if (results.item.type !== 'Ok') throw new Error('read failed');
          return results.item.value.label;
        },
        config: { staleTime: Infinity },
      });
      const runtime = createQueryRuntime({
        ctx: { subject: 'client' },
        apiImplementations: { item: { route: itemRoute, execute } },
        ssr: false,
      });
      const initial = runtime.runQuery(query, {});
      const initialOutcome = initial[0].catch(() => 'failed initial read');
      const refreshed = initial[2].refetch();
      const sameKey = runtime.runQuery(query, {});
      const coalescedRefresh = initial[2].refetch();
      expect(requests).toBe(1);
      if (outcome === 'success') {
        pending.resolve(
          SerializableResult.toOk(
            { ...fresh.value, label: 'stale' },
            StatusCode.OK,
          ),
        );
      } else {
        pending.reject(new Error('obsolete request failed'));
      }
      await expect(
        Promise.all([refreshed, sameKey[0], coalescedRefresh, initialOutcome]),
      ).resolves.toEqual(['fresh', 'fresh', 'fresh', 'fresh']);
      expect(requests).toBe(2);
      expect(runtime.runQuery(query, {})[1]).toBe('fresh');
      expect(requests).toBe(2);
    },
  );

  test('rejected mutation records lastError and rolls back optimistic data', async () => {
    const selection = itemSelection('rejected-state');
    const failure = new Error('mutation rejected');
    const execute = mock(async () => {
      throw failure;
    });
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'runtime' },
        apiImplementations: { item: { route: itemRoute, execute } },
        ssr: false,
      },
      new QueryClient(),
    );
    const mutationPlan = createMutation({
      apiRoutes: { item: itemRoute },
      map: (_args: Record<string, never>, _ctx: QueryContext) => ({
        item: {
          handle: [handlerArgs, { subject: 'runtime' }],
          select: selection,
        },
      }),
      optimistic: () => ({
        type: 'QueryRuntimeItem',
        id: 'rejected-state',
        label: 'optimistic',
        subject: 'mutation',
      }),
    });
    const mutation = runtime.mutation(mutationPlan);

    await expect(mutation.run({})).rejects.toBe(failure);
    expect(mutation.lastError).toBe(failure);
    expect(mutation.result).toBeUndefined();
    expect(runtime.client.getData<QueryRuntimeItem>(selection)).toBeUndefined();
  });

  test('removing one rejected optimistic token leaves a concurrent token visible', async () => {
    const selection = itemSelection('concurrent-state');
    let rejectFirst!: (error: Error) => void;
    let resolveSecond!: (
      value: ClientApiExecutionResult<typeof itemRoute>,
    ) => void;
    const firstPending = new Promise<
      ClientApiExecutionResult<typeof itemRoute>
    >((_resolve, reject) => {
      rejectFirst = reject;
    });
    const secondPending = new Promise<
      ClientApiExecutionResult<typeof itemRoute>
    >((resolve) => {
      resolveSecond = resolve;
    });
    const execute = mock(async (_args: unknown, ctx: unknown) => {
      const label = readQuerySubject(ctx);
      return label === 'first' ? firstPending : secondPending;
    });
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'runtime' },
        apiImplementations: { item: { route: itemRoute, execute } },
        ssr: false,
      },
      new QueryClient(),
    );
    const mutationPlan = createMutation({
      apiRoutes: { item: itemRoute },
      map: (args: { label: string }, _ctx: QueryContext) => ({
        item: {
          handle: [handlerArgs, { subject: args.label }],
          select: selection,
        },
      }),
      optimistic: (args: { label: string }) => ({
        type: 'QueryRuntimeItem',
        id: 'concurrent-state',
        label: args.label,
        subject: 'mutation',
      }),
    });
    const mutation = runtime.mutation(mutationPlan);
    const first = mutation.run({ label: 'first' });
    const second = mutation.run({ label: 'second' });

    expect(runtime.client.getData<QueryRuntimeItem>(selection)?.label).toBe(
      'second',
    );
    const failure = new Error('first failed');
    rejectFirst(failure);
    await expect(first).rejects.toBe(failure);
    expect(runtime.client.getData<QueryRuntimeItem>(selection)?.label).toBe(
      'second',
    );

    resolveSecond(
      SerializableResult.toOk(
        {
          type: 'QueryRuntimeItem',
          id: 'concurrent-state',
          label: 'committed',
          subject: 'mutation',
        } satisfies QueryRuntimeItem,
        StatusCode.OK,
      ),
    );
    await expect(second).resolves.toBeDefined();
  });

  test('clears an optimistic overlay when a mutation handler throws and rethrows the same error', async () => {
    const selection = itemSelection('optimistic-throw');
    const unexpected = new Error('mutation exploded');
    const execute = mock(async () => {
      throw unexpected;
    });
    const client = new QueryClient();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'runtime' },
        apiImplementations: { item: { route: itemRoute, execute } },
        ssr: false,
      },
      client,
    );
    const mutationPlan = createMutation({
      apiRoutes: { item: itemRoute },
      map: (_args: Record<string, never>, _ctx: QueryContext) => ({
        item: {
          handle: [handlerArgs, { subject: 'mutation' }],
          select: selection,
        },
      }),
      optimistic: () => ({
        type: 'QueryRuntimeItem',
        id: 'optimistic-throw',
        label: 'optimistic',
        subject: 'mutation',
      }),
    });
    const mutation = runtime.mutation(mutationPlan, { defaultScope: 'page' });

    const pending = mutation.run({});
    expect(client.getData<QueryRuntimeItem>(selection, ['page'])?.label).toBe(
      'optimistic',
    );
    await expect(pending).rejects.toBe(unexpected);
    expect(
      client.getData<QueryRuntimeItem>(selection, ['page']),
    ).toBeUndefined();
  });
  test('a pre-mutation read cannot overwrite canonical data after mutation invalidation', async () => {
    const staleRead =
      Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>();
    const entity = {
      type: 'QueryRuntimeItem',
      id: 'race',
      label: 'saved',
      subject: 'client',
    };
    let reads = 0;
    const client = new QueryClient();
    const runtime = createQueryRuntime(
      {
        ctx: { subject: 'client' },
        apiImplementations: {
          item: {
            route: itemRoute,
            execute: async () => {
              reads++;
              return reads === 1
                ? staleRead.promise
                : SerializableResult.toOk(entity, StatusCode.OK);
            },
          },
          hidden: {
            route: hiddenRoute,
            execute: async () => SerializableResult.toOk(entity, StatusCode.OK),
          },
        },
        ssr: false,
      },
      client,
    );
    const query = runtime.runQuery(itemQuery, { id: entity.id });
    const mutation = runtime.mutation(
      createMutation({
        apiRoutes: { hidden: hiddenRoute },
        map: (_args: Record<string, never>, ctx: QueryContext) => ({
          hidden: {
            handle: [handlerArgs, ctx],
            select: itemSelection(entity.id),
          },
        }),
      }),
    );
    await mutation.run({});
    const observed: Array<string | undefined> = [];
    const unsubscribe = client.cache.subscribe<QueryRuntimeItem>(
      entity.type,
      entity.id,
      (entry) => observed.push(entry.data?.label),
    );
    try {
      staleRead.resolve(
        SerializableResult.toOk(
          { ...entity, label: 'before-save' },
          StatusCode.OK,
        ),
      );
      await expect(query[0]).resolves.toBe('race:saved:client');
      expect(reads).toBe(2);
      expect(
        client.getData<QueryRuntimeItem>(itemSelection(entity.id))?.label,
      ).toBe('saved');
      expect(observed).toEqual(['saved']);
    } finally {
      unsubscribe();
    }
  });

  test('clearAll forgets responses and entities and drops pre-clear reads and commits', async () => {
    const read =
      Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>();
    const write =
      Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>();
    const loaded = (subject: string) =>
      SerializableResult.toOk(
        { type: 'QueryRuntimeItem', id: 'item-1', label: 'loaded', subject },
        StatusCode.OK,
      );
    let reads = 0;
    const client = new QueryClient();
    const context: { subject: string } = { subject: 'first-user' };
    const runtime = createQueryRuntime(
      {
        ctx: context,
        apiImplementations: {
          item: {
            route: itemRoute,
            execute: async (_args: unknown, ctx: unknown) => {
              reads++;
              return reads === 2 ? read.promise : loaded(readQuerySubject(ctx));
            },
          },
          hidden: { route: hiddenRoute, execute: async () => write.promise },
        },
        ssr: false,
      },
      client,
    );
    const query = createQuery({
      ...itemQuery._definition,
      config: { staleTime: Number.POSITIVE_INFINITY },
    });
    await runtime.runQuery(query, { id: 'item-1' })[0];
    expect(runtime.runQuery(query, { id: 'item-1' })[1]).toBe(
      'item-1:loaded:first-user',
    );

    client.invalidateBySelection(itemSelection('item-1'));
    const pendingRead = runtime.runQuery(query, { id: 'item-1' })[0];
    const pendingWrite = runtime
      .mutation(
        createMutation({
          apiRoutes: { hidden: hiddenRoute },
          map: (_args: Record<string, never>, ctx: QueryContext) => ({
            hidden: {
              handle: [handlerArgs, ctx],
              select: itemSelection('item-1'),
            },
          }),
        }),
      )
      .run({});

    client.clearAll();
    context.subject = 'second-user';
    expect(client.getData(itemSelection('item-1'))).toBeUndefined();
    const clearedVersion = client.getSelectionVersion(itemSelection('item-1'));

    // The pre-clear callers still settle, but nothing reaches the client.
    read.resolve(loaded('first-user'));
    write.resolve(loaded('first-user'));
    await expect(pendingRead).resolves.toBe('item-1:loaded:first-user');
    await pendingWrite;
    expect(client.getData(itemSelection('item-1'))).toBeUndefined();
    // Nor does the pre-clear mutation invalidate (refetch) the next identity's queries.
    expect(client.getSelectionVersion(itemSelection('item-1'))).toBe(
      clearedVersion,
    );

    await expect(runtime.runQuery(query, { id: 'item-1' })[0]).resolves.toBe(
      'item-1:loaded:second-user',
    );
    expect(reads).toBe(3);
    expect(
      client.getData<QueryRuntimeItem>(itemSelection('item-1'))?.subject,
    ).toBe('second-user');
  });

  test('clearAll makes a mounted query drop its snapshot and refetch', async () => {
    const { execute, handler } = createItemHandler();
    const client = new QueryClient();
    const runtimeContext = {
      client,
      apiImplementations: { item: handler },
      pageScope: 'clear-all-test',
      ctx: { subject: 'first-user' },
      ssr: false,
    };
    const ctx = { [QUERY_RUNTIME]: runtimeContext };
    const renders: Array<{ promise: Promise<string>; value?: string }> = [];

    function Probe() {
      const [promise, value] = useQuery(ctx, itemQuery, { id: 'item-1' });
      renders.push({ promise, value });
      return <span>probe</span>;
    }

    GlobalRegistrator.register({ url: 'https://example.com/' });
    Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
      configurable: true,
      value: true,
    });
    document.body.innerHTML = '<div id="root"></div>';
    const rootElement = document.getElementById('root');
    if (!rootElement) throw new Error('Missing render root');

    let root: Root | undefined;
    await act(async () => {
      root = createRoot(rootElement);
      root.render(<Probe />);
      await Promise.resolve();
    });
    const first = renders[0];
    if (!first) throw new Error('Probe did not render');
    await act(async () => {
      await first.promise;
    });
    expect(renders.at(-1)?.value).toBe('item-1:loaded:first-user');

    runtimeContext.ctx = { subject: 'second-user' };
    await act(async () => {
      client.clearAll();
      await Promise.resolve();
    });
    const cleared = renders.find(
      (render, index) => index > 0 && render.promise !== first.promise,
    );
    if (!cleared) throw new Error('clearAll did not rebuild the query');
    expect(cleared.value).toBeUndefined();
    await act(async () => {
      await cleared.promise;
    });
    expect(renders.at(-1)?.value).toBe('item-1:loaded:second-user');
    expect(execute).toHaveBeenCalledTimes(2);
    await act(async () => {
      root?.unmount();
    });
  });

  test.each([
    { firstOk: true, secondOk: true, secondFirst: false },
    { firstOk: true, secondOk: true, secondFirst: true },
    { firstOk: true, secondOk: false, secondFirst: false },
    { firstOk: true, secondOk: false, secondFirst: true },
    { firstOk: false, secondOk: true, secondFirst: false },
    { firstOk: false, secondOk: true, secondFirst: true },
    { firstOk: false, secondOk: false, secondFirst: false },
    { firstOk: false, secondOk: false, secondFirst: true },
  ])(
    'overlap preserves tokens, scopes and settlement state: %j',
    async (scenario) => {
      const pending = [
        Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>(),
        Promise.withResolvers<ClientApiExecutionResult<typeof itemRoute>>(),
      ];
      const base: QueryRuntimeItem = {
        type: 'QueryRuntimeItem',
        id: 'overlap-matrix',
        label: 'baseline',
        subject: 'client',
      };
      const selection = itemSelection(base.id);
      const client = new QueryClient();
      client.cache.set(base.type, base.id, base);
      const runtime = createQueryRuntime(
        {
          ctx: { subject: 'client' },
          apiImplementations: {
            item: {
              route: itemRoute,
              execute: async (_args: unknown, ctx: unknown) => {
                const operation =
                  readQuerySubject(ctx) === 'first' ? pending[0] : pending[1];
                if (!operation) throw new Error('Missing pending operation');
                return operation.promise;
              },
            },
          },
          ssr: false,
        },
        client,
      );
      const mutation = runtime.mutation(
        createMutation({
          apiRoutes: { item: itemRoute },
          map: (args: { label: string }, _ctx: QueryContext) => ({
            item: {
              handle: [handlerArgs, { subject: args.label }],
              select: selection,
            },
          }),
          optimistic: (args: { label: string }, current) =>
            current ? { ...current, label: args.label } : undefined,
        }),
        { defaultScope: 'editor' },
      );
      const runs = [
        mutation.run({ label: 'first' }),
        mutation.run({ label: 'second' }),
      ];
      expect(mutation.isPending).toBe(true);
      expect(
        client.getData<QueryRuntimeItem>(selection, ['editor'])?.label,
      ).toBe('second');
      expect(
        client.getData<QueryRuntimeItem>(selection, ['other-editor'])?.label,
      ).toBe('baseline');
      expect(client.getData<QueryRuntimeItem>(selection, false)?.label).toBe(
        'baseline',
      );
      let committed = 'baseline';
      let latestSuccess: string | undefined;
      let latestFailure: ClientApiExecutionResult<typeof itemRoute> | undefined;
      const order = scenario.secondFirst ? [1, 0] : [0, 1];
      for (const [settledCount, index] of order.entries()) {
        const label = index === 0 ? 'first' : 'second';
        const succeeded = index === 0 ? scenario.firstOk : scenario.secondOk;
        const response = succeeded
          ? SerializableResult.toOk(
              { ...base, label: `${label}-canonical` },
              StatusCode.OK,
            )
          : createClientTransportFailure({
              type: 'TransportError',
              message: `${label} failed`,
            });
        const operation = pending[index];
        const run = runs[index];
        if (!operation || !run) throw new Error('Missing operation');
        operation.resolve(response);
        await expect(run).resolves.toEqual({ item: response });
        if (succeeded) {
          committed = `${label}-canonical`;
          latestSuccess = committed;
        } else {
          latestFailure = response;
        }
        expect(mutation.isPending).toBe(settledCount === 0);
        expect(client.getData<QueryRuntimeItem>(selection, false)?.label).toBe(
          committed,
        );
        expect(
          client.getData<QueryRuntimeItem>(selection, ['other-editor'])?.label,
        ).toBe(committed);
        expect(
          client.getData<QueryRuntimeItem>(selection, ['editor'])?.label,
        ).toBe(
          settledCount === 0 ? (index === 0 ? 'second' : 'first') : committed,
        );
        expect(mutation.lastError).toEqual(latestFailure);
        expect(mutation.result).toEqual(
          latestSuccess === undefined
            ? undefined
            : {
                item: expect.objectContaining({
                  type: 'Ok',
                  value: expect.objectContaining({ label: latestSuccess }),
                }),
              },
        );
      }
    },
  );
});
