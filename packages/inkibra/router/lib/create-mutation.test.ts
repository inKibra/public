/**
 * A mutation's `optimisticUpdates`: what the member did shows at once, on
 * top of whatever the server says meanwhile, until it is read again. The
 * model is a check-in: logging something answers with the log entry, while
 * the day's total (another entity) is what the screen shows.
 */
import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import { createMutation, optimisticUpdate } from './create-mutation';
import { createQuery } from './create-query';
import { QueryClient } from './query-client';
import { observeRead } from './query-observer';
import { createQueryRuntime } from './query-runtime';
import { SerializableResult } from './result';

type Day = { type: 'Day'; id: 'today'; total: number };
type Entry = { type: 'Entry'; id: string; amount: number };
const ok = <T>(data: T): IValidation<T> => ({ success: true, data });
const dayAnswer = (day: Day) => SerializableResult.toOk(day, StatusCode.OK);
const entryAnswer = (entry: Entry) =>
  SerializableResult.toOk(entry, StatusCode.OK);
const refused = () =>
  SerializableResult.toErr(
    { code: 'REFUSED' as const, message: 'Refused', data: {} },
    StatusCode.CONFLICT,
  );
const dayRoute = createAPIRoute({
  name: 'day',
  method: HttpMethod.GET,
  path: '/api/optimistic/day',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    ReturnType<typeof dayAnswer>
  >({
    pathParams: () => ok({}),
    pathQuery: () => ok({}),
    body: () => ok(undefined),
    response: (input) => ok(input as ReturnType<typeof dayAnswer>),
  }),
});
type Logged = ReturnType<typeof entryAnswer> | ReturnType<typeof refused>;
const logRoute = createAPIRoute({
  name: 'log',
  method: HttpMethod.POST,
  path: '/api/optimistic/log',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    Logged
  >({
    pathParams: () => ok({}),
    pathQuery: () => ok({}),
    body: () => ok(undefined),
    response: (input) => ok(input as Logged),
  }),
});
const args = {
  pathParams: {},
  pathQuery: {},
  body: undefined,
  files: undefined,
};
type Ctx = { readonly who: string };
const daySelection = { type: 'DayRead', id: 'today' };

const dayQuery = createQuery({
  apiRoutes: { day: dayRoute },
  map: (_args: Record<string, never>, ctx: Ctx) => ({
    day: { handle: [args, ctx], select: daySelection },
  }),
  reduce: (results) =>
    results.day.type === 'Ok' ? results.day.value.total : Number.NaN,
  config: { staleTime: 60_000 },
});
const logMutation = createMutation({
  apiRoutes: { log: logRoute },
  map: (_args: { readonly amount: number }, ctx: Ctx) => ({
    log: { handle: [args, ctx], select: daySelection },
  }),
  // The day's total as it will count it, worked out from the cache.
  optimisticUpdates: ({ amount }, _ctx, read) => {
    const day = read.entity<Day>({ type: 'Day', id: 'today' });
    return day
      ? [
          optimisticUpdate<Day>(day, (current) => ({
            ...current,
            total: current.total + amount,
          })),
        ]
      : [];
  },
});

/** A server whose answers the test lets through one at a time. */
function server() {
  let total = 1;
  let entries = 0;
  const held: (() => void)[] = [];
  const hold = <T>(make: () => T) =>
    new Promise<T>((resolve) => held.push(() => resolve(make())));
  let refuse = false;
  const client = new QueryClient();
  const ctx: Ctx = { who: 'member' };
  const runtime = createQueryRuntime(
    {
      ctx,
      apiImplementations: {
        day: {
          route: dayRoute,
          // The total is read when the request arrives, answered when let through.
          execute: () => {
            const day: Day = { type: 'Day', id: 'today', total };
            return hold(() => dayAnswer(day));
          },
        },
        log: {
          route: logRoute,
          execute: () => {
            if (refuse) return hold((): Logged => refused());
            total += 0.25;
            entries += 1;
            const entry: Entry = {
              type: 'Entry',
              id: `entry-${entries}`,
              amount: 0.25,
            };
            return hold((): Logged => entryAnswer(entry));
          },
        },
      },
      ssr: false,
    },
    client,
  );
  /** Lets the oldest held answer through, and what follows it settle. */
  const next = async () => {
    held.shift()?.();
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return {
    runtime,
    client,
    next,
    held: () => held.length,
    refuseNext: () => {
      refuse = true;
    },
    /** Something else changed the total on the server (another device). */
    elsewhere: (amount: number) => {
      total += amount;
    },
  };
}

/** The day read once, as a screen that is open has it. */
async function opened() {
  const made = server();
  const first = made.runtime.runQuery(dayQuery, {})[0];
  await made.next();
  await first;
  const shown = () => made.runtime.cached(dayQuery, {});
  expect(shown()).toBe(1);
  return { ...made, shown };
}

describe('optimisticUpdates', () => {
  test('the change shows at once, stays through the answer, and gives way to the read that follows', async () => {
    const { runtime, next, shown, held } = await opened();
    const log = runtime.mutation(logMutation);
    const run = log.run({ amount: 0.25 });
    // At once: nothing was answered yet.
    expect(shown()).toBe(1.25);
    // The write is answered with its entry, not the day.
    await next();
    await run;
    expect(runtime.cached(dayQuery, {})).toBe(1.25);
    // Nothing reads the day by itself here; a screen does.
    expect(held()).toBe(0);
    const again = runtime.runQuery(dayQuery, {})[0];
    expect(shown()).toBe(1.25);
    await next();
    await again;
    // The server's total; the change is retired (not counted twice).
    expect(shown()).toBe(1.25);
    expect(runtime.cache.hasOptimisticType('Day')).toBe(false);
  });

  test('a read that lands while the write is under way keeps the change on it', async () => {
    const { runtime, next, shown, elsewhere, client } = await opened();
    // Another device added a litre; a read for it is under way.
    elsewhere(1);
    client.invalidateBySelection(daySelection);
    const read = runtime.runQuery(dayQuery, {})[0];
    const run = runtime.mutation(logMutation).run({ amount: 0.25 });
    expect(shown()).toBe(1.25);
    // The read lands first: the server's 2, with our glass still on it.
    await next();
    await read;
    expect(shown()).toBe(2.25);
    await next();
    await run;
    expect(shown()).toBe(2.25);
  });

  test('quick changes add up; a refused one goes back alone', async () => {
    const { runtime, next, shown, refuseNext } = await opened();
    const log = runtime.mutation(logMutation);
    const first = log.run({ amount: 0.25 });
    refuseNext();
    const second = log.run({ amount: 0.5 });
    expect(shown()).toBe(1.75);
    await next();
    await first;
    expect(shown()).toBe(1.75);
    // The second is refused: its half litre goes back, the first stays.
    await next();
    await second;
    expect(shown()).toBe(1.25);
  });

  test('observeRead shows the change at once from the cache, without a server read, then the server’s value', async () => {
    const { runtime, client, next, held } = await opened();
    let serverReads = 0;
    const observer = observeRead({
      client,
      selections: [daySelection],
      read: async () => {
        serverReads += 1;
        return `server ${await runtime.runQuery(dayQuery, {})[0]}`;
      },
      optimistic: {
        types: ['Day'],
        read: async () => `cache ${runtime.cached(dayQuery, {})}`,
      },
    });
    const told: string[] = [];
    observer.subscribe(() => {
      const now = observer.current();
      told.push(`${now.value}${now.optimistic ? ' (ahead)' : ''}`);
    });
    await observer.current().promise;
    expect(observer.current().value).toBe('server 1');
    const run = runtime.mutation(logMutation).run({ amount: 0.25 });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Shown from the cache; the only request under way is the write.
    expect(observer.current()).toMatchObject({
      value: 'cache 1.25',
      optimistic: true,
    });
    expect(serverReads).toBe(1);
    expect(held()).toBe(1);
    // Answered: the day is read again (the mutation names its selection).
    await next();
    await run;
    expect(observer.current().value).toBe('cache 1.25');
    expect(serverReads).toBe(2);
    await next();
    await observer.current().promise;
    expect(observer.current()).toMatchObject({
      value: 'server 1.25',
      optimistic: false,
    });
    expect(told.at(-1)).toBe('server 1.25');
    observer.dispose();
  });
});
