import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import { createMutation } from './create-mutation';
import { createQuery } from './create-query';
import { QueryClient } from './query-client';
import { observeQuery, observeRead } from './query-observer';
import {
  createQueryRuntime,
  pageQueryRuntime,
  QUERY_RUNTIME,
} from './query-runtime';
import { SerializableResult } from './result';
import { defineQueryView, observeQueryView, viewRead } from './query-view';

type Item = { type: string; id: string; label: string };
const item = (label: string) =>
  SerializableResult.toOk(
    { type: 'ObservedItem', id: 'one', label } satisfies Item,
    StatusCode.OK,
  );
const ok = <T>(data: T): IValidation<T> => ({ success: true, data });
const route = (name: string) =>
  createAPIRoute({
    name,
    method: HttpMethod.GET,
    path: `/api/observer/${name}`,
    schema: defineRouteSchema<
      Record<string, never>,
      Record<string, never>,
      undefined,
      ReturnType<typeof item>
    >({
      pathParams: () => ok({}),
      pathQuery: () => ok({}),
      body: () => ok(undefined),
      response: (input) => ok(input as ReturnType<typeof item>),
    }),
  });
const readRoute = route('read');
const saveRoute = route('save');
const args = {
  pathParams: {},
  pathQuery: {},
  body: undefined,
  files: undefined,
};
const selection = { type: 'ObservedItem', id: 'one' };

const itemQuery = createQuery({
  apiRoutes: { read: readRoute },
  map: (_args: Record<string, never>, ctx: { readonly who: string }) => ({
    read: { handle: [args, ctx], select: selection },
  }),
  reduce: (results) =>
    results.read.type === 'Ok' ? results.read.value.label : 'failed',
  config: { staleTime: 60_000 },
});
const saveMutation = createMutation({
  apiRoutes: { save: saveRoute },
  map: (_args: Record<string, never>, ctx: { readonly who: string }) => ({
    save: { handle: [args, ctx], select: selection },
  }),
});

function page() {
  let label = 'first';
  let reads = 0;
  const client = new QueryClient();
  const ctx = { who: 'member' };
  const apiImplementations = {
    read: {
      route: readRoute,
      execute: async () => {
        reads++;
        return item(label);
      },
    },
    save: {
      route: saveRoute,
      execute: async () => {
        label = 'saved';
        return item('saved');
      },
    },
  };
  const runtime = createQueryRuntime(
    { ctx, apiImplementations, pageScope: 'branch:/item', ssr: false },
    client,
  );
  const pageCtx = {
    ...ctx,
    [QUERY_RUNTIME]: {
      client,
      apiImplementations,
      pageScope: 'branch:/item',
      ctx,
      ssr: false,
    },
  };
  return { runtime, pageCtx, reads: () => reads };
}

describe('observeQuery', () => {
  test('reads through the page runtime and keeps one promise while nothing changes', async () => {
    const { pageCtx, reads } = page();
    const observer = observeQuery(pageCtx, itemQuery, {});
    const first = observer.current().promise;
    await expect(first).resolves.toBe('first');
    expect(observer.current().promise).toBe(first);
    expect(reads()).toBe(1);
    // A second observer within the stale time reads from the cache.
    const again = observeQuery(pageCtx, itemQuery, {});
    await expect(again.current().promise).resolves.toBe('first');
    expect(reads()).toBe(1);
  });

  test("a mutation that touches the query's selection reads it again and tells listeners", async () => {
    const { runtime, pageCtx, reads } = page();
    const observer = observeQuery(pageCtx, itemQuery, {});
    await observer.current().promise;
    let told = 0;
    observer.subscribe(() => told++);
    await runtime.mutation(saveMutation).run({});
    expect(told).toBeGreaterThan(0);
    await expect(observer.current().promise).resolves.toBe('saved');
    expect(reads()).toBe(2);
    observer.dispose();
  });
});

describe('observeRead', () => {
  /** A loader of two reads, the second depending on the first. */
  function loader() {
    const client = new QueryClient();
    let label = 'first';
    let reads = 0;
    const handler = {
      route: readRoute,
      execute: async () => {
        reads++;
        return item(label);
      },
    };
    const fetchItem = () =>
      client.fetchQuery(handler, args, {
        selection,
        queryName: 'loader:read',
        staleTime: 60_000,
        context: { who: 'member' },
      });
    const read = async () => {
      const first = await fetchItem();
      if (first.type !== 'Ok') return 'failed';
      const second = await fetchItem();
      return second.type === 'Ok'
        ? `${first.value.label}+${second.value.label}`
        : 'failed';
    };
    return {
      client,
      read,
      reads: () => reads,
      relabel: (next: string) => {
        label = next;
      },
    };
  }

  test('reads once through the cached reads, and again when its selection is invalidated', async () => {
    const { client, read, reads, relabel } = loader();
    const observer = observeRead({ client, selections: [selection], read });
    await expect(observer.current().promise).resolves.toBe('first+first');
    expect(observer.current().value).toBe('first+first');
    // Its second request was the cached first.
    expect(reads()).toBe(1);
    let told = 0;
    observer.subscribe(() => told++);
    relabel('saved');
    client.invalidateBySelection({ type: 'ObservedItem' });
    await expect(observer.current().promise).resolves.toBe('saved+saved');
    expect(observer.current().value).toBe('saved+saved');
    expect(told).toBeGreaterThan(0);
    expect(reads()).toBe(2);
    observer.dispose();
  });

  test('its own reads arriving do not read it again; refetch reads past the stale time', async () => {
    const { client, read, reads, relabel } = loader();
    const observer = observeRead({ client, selections: [selection], read });
    await observer.current().promise;
    await Promise.resolve();
    expect(reads()).toBe(1);
    relabel('again');
    await expect(observer.refetch()).resolves.toBe('again+again');
    expect(reads()).toBe(2);
    observer.dispose();
  });
});

describe('a client kept across runs', () => {
  test('what the last run read shows at once, is read again behind it, and its observers get what changed', async () => {
    let label = 'kept';
    let reads = 0;
    const handler = {
      route: readRoute,
      execute: async () => {
        reads++;
        return item(label);
      },
    };
    const fetchItem = (client: QueryClient) =>
      client.fetchQuery(handler, args, {
        selection,
        queryName: 'kept:read',
        context: { who: 'member' },
      });
    const lastRun = new QueryClient();
    await fetchItem(lastRun);
    // Kept as JSON between runs.
    const kept = JSON.parse(JSON.stringify(lastRun.dehydrate()));
    expect(kept.entries).toHaveLength(1);

    const client = new QueryClient();
    client.hydrate(kept);
    expect(client.getData<Item>(selection)).toEqual(item('kept').value);
    label = 'current';
    const observer = observeRead({
      client,
      selections: [selection],
      read: async () => {
        const read = await fetchItem(client);
        return read.type === 'Ok' ? read.value.label : 'failed';
      },
    });
    let told = 0;
    observer.subscribe(() => told++);
    // At once, from the last run: no request waited on.
    await expect(observer.current().promise).resolves.toBe('kept');
    for (let i = 0; i < 10 && observer.current().value !== 'current'; i++)
      await new Promise((resolve) => setTimeout(resolve, 1));
    expect(observer.current().value).toBe('current');
    expect(told).toBeGreaterThan(0);
    // One read behind the restored answer; the observer's re-read used it.
    expect(reads).toBe(2);
    observer.dispose();
  });

  test('a restored read still fresh for its stale time is not read again', async () => {
    let reads = 0;
    const handler = {
      route: readRoute,
      execute: async () => {
        reads++;
        return item('catalogue');
      },
    };
    const fetchItem = (client: QueryClient, staleTime: number) =>
      client.fetchQuery(handler, args, {
        selection,
        queryName: 'kept:fresh',
        staleTime,
        context: { who: 'member' },
      });
    const lastRun = new QueryClient();
    await fetchItem(lastRun, 0);
    const kept = JSON.parse(JSON.stringify(lastRun.dehydrate()));
    // Kept moments ago, fresh for a day: answered, and not read again.
    const client = new QueryClient();
    client.hydrate(kept);
    await expect(fetchItem(client, 24 * 60 * 60 * 1000)).resolves.toEqual(
      item('catalogue'),
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reads).toBe(1);
    // Fresh for no time at all: answered at once and read again behind it.
    const strict = new QueryClient();
    strict.hydrate(kept);
    await fetchItem(strict, 0);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(reads).toBe(2);
  });

  test('an error the route answered is answered, but read again on the next ask', async () => {
    let reads = 0;
    const handler = {
      route: readRoute,
      execute: async () => {
        reads++;
        // Refused once (signed out mid-deploy), then answered.
        return (
          reads === 1
            ? SerializableResult.toErr(
                { code: 'UNAUTHENTICATED', message: 'Sign in again' },
                StatusCode.NOT_AUTHENTICATED,
              )
            : item('trainer')
        ) as ReturnType<typeof item>;
      },
    };
    const client = new QueryClient();
    const read = () =>
      client.fetchQuery(handler, args, {
        selection,
        queryName: 'refused:read',
        staleTime: 5 * 60 * 1000,
        context: { who: 'member' },
      });
    expect((await read()).type).toBe('Err');
    await expect(read()).resolves.toEqual(item('trainer'));
    expect(reads).toBe(2);
    // Answered now: fresh for its stale time.
    await read();
    expect(reads).toBe(2);
  });

  test('two queries that read the same route with the same arguments share one request', async () => {
    let reads = 0;
    const runtime = createQueryRuntime(
      {
        ctx: { who: 'member' },
        apiImplementations: {
          read: {
            route: readRoute,
            execute: async () => {
              reads++;
              return item('shared');
            },
          },
        },
      },
      new QueryClient(),
    );
    const labelQuery = createQuery({
      apiRoutes: { read: readRoute },
      map: (_args: Record<string, never>, ctx: { readonly who: string }) => ({
        read: { handle: [args, ctx], select: selection },
      }),
      reduce: (results) =>
        results.read.type === 'Ok' ? results.read.value.label : 'failed',
      config: { staleTime: 60_000 },
    });
    const [label, item1] = await Promise.all([
      runtime.runQuery(labelQuery, {})[0],
      runtime.runQuery(itemQuery, {})[0],
    ]);
    expect(label).toBe('shared');
    expect(item1).toBe('shared');
    expect(reads).toBe(1);
  });

  test('failures and nothing read are not kept', async () => {
    const client = new QueryClient();
    await client.fetchQuery(
      {
        route: readRoute,
        execute: async () =>
          SerializableResult.toErr(
            { code: 'NOPE', message: 'no' },
            StatusCode.NOT_FOUND,
          ) as unknown as ReturnType<typeof item>,
      },
      args,
      { selection, queryName: 'failed:read', context: { who: 'member' } },
    );
    expect(client.dehydrate()).toEqual({ entries: [] });
  });

  test('kept within a size: the newest that fit, a read too big for what is left skipped', async () => {
    const client = new QueryClient();
    const keep = async (name: string, label: string) =>
      client.fetchQuery(
        { route: readRoute, execute: async () => item(label) },
        args,
        {
          selection: { ...selection, id: name },
          queryName: `kept:${name}`,
          context: { who: 'member' },
        },
      );
    await keep('small-old', 'a');
    await new Promise((resolve) => setTimeout(resolve, 2));
    await keep('big', 'b'.repeat(5000));
    await new Promise((resolve) => setTimeout(resolve, 2));
    await keep('small-new', 'c');
    const all = client.dehydrate();
    expect(all.entries).toHaveLength(3);
    const size = (entries: typeof all.entries) =>
      entries.reduce(
        (sum, entry) =>
          sum + new TextEncoder().encode(JSON.stringify(entry)).length + 1,
        0,
      );
    const smalls = all.entries.filter((entry) => !entry.key.includes('big'));
    const kept = client.dehydrate({ maxBytes: size(smalls) });
    // The big read did not fit; the older small one still did.
    expect(kept.entries.map((entry) => entry.key)).toEqual(
      smalls.map((entry) => entry.key),
    );
    expect(size(kept.entries)).toBeLessThanOrEqual(size(smalls));
  });
});

describe('pageQueryRuntime', () => {
  test("a page's handlers read and write through the page's cache", async () => {
    const { pageCtx, reads } = page();
    const runtime = pageQueryRuntime(pageCtx);
    const observer = observeQuery(pageCtx, itemQuery, {});
    await expect(observer.current().promise).resolves.toBe('first');
    // The same read from a handler is the page's cached one.
    await expect(runtime.runQuery(itemQuery, {})[0]).resolves.toBe('first');
    expect(reads()).toBe(1);
    // A write from a handler reads the page's query again.
    await runtime.mutation(saveMutation).run({});
    await expect(observer.current().promise).resolves.toBe('saved');
    expect(reads()).toBe(2);
    observer.dispose();
  });
});

describe('observeQueryView', () => {
  test('two reads side by side, combined in the view; a write reads its read again', async () => {
    const { runtime, pageCtx, reads } = page();
    const otherQuery = createQuery({
      apiRoutes: { read: readRoute },
      map: (_args: { readonly n: number }, ctx: { readonly who: string }) => ({
        read: { handle: [args, ctx], select: selection },
      }),
      reduce: (results) =>
        results.read.type === 'Ok' ? results.read.value.label.length : -1,
      config: { staleTime: 60_000 },
    });
    const view = defineQueryView({
      reads: (_args: Record<string, never>) => ({
        label: viewRead(itemQuery, {}),
        length: viewRead(otherQuery, { n: 1 }),
      }),
      view: ({ label, length }) => `${label}:${length}`,
    });
    const observer = observeQueryView(pageCtx, view, {});
    await expect(observer.current().promise).resolves.toBe('first:5');
    expect(observer.current().value).toBe('first:5');
    // One request: both reads are the same route with the same arguments.
    expect(reads()).toBe(1);
    let told = 0;
    observer.subscribe(() => told++);
    await runtime.mutation(saveMutation).run({});
    expect(told).toBeGreaterThan(0);
    await expect(observer.current().promise).resolves.toBe('saved:5');
    observer.dispose();
  });
});
