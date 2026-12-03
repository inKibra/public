import { sql, type SQL } from 'drizzle-orm';
import { Logger } from '@inkibra/logger';
import { DurableSqliteDriver } from '@inkibra/dal-connection/drivers/durable-sqlite-driver';
import type { Driver, Transaction } from '@inkibra/dal-connection';
import type { IValidation } from 'typia/lib/module';
import { ResultAsync, type Result } from 'neverthrow';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
} from '@inkibra/router/client';
import { defineStreamFamily } from '@inkibra/streams-api';
import { createStreamsClient } from '@inkibra/streams-api/lib';
import { StreamsRuntime } from '../../streams-runtime';
import {
  createStreamsRouterBackend,
  type StreamsBackendInfra,
} from '../../streams.backend';

const logger = Logger.createLogger('streams-runtime-test', {}, 'fatal');

/** A streams client served by the real streams router backend over `streams`. */
function routedStreamsClient(streams: StreamsBackendInfra['streams']) {
  const backend = createStreamsRouterBackend({ streams, logger });
  return createStreamsClient({
    transport: createFetchTransport({
      baseUrl: 'https://streams.test',
      fetch: (request) => backend.fetch(request),
      logger,
      appName: 'streams-fixture',
      storageAdapters: {
        session: createMemoryStorageAdapter(),
        device: createMemoryStorageAdapter(),
      },
    }),
  });
}

type ResultError = { readonly code: string; readonly data: unknown };

function collectError<T, E extends ResultError>(
  result: Result<T, E>,
): ResultError[] {
  return result.isErr()
    ? [{ code: result.error.code, data: result.error.data }]
    : [];
}
function rollbackAfterEventInsert(driver: Driver): Driver {
  return new Proxy(driver, {
    get(target, property, receiver) {
      if (property !== 'beginTransaction')
        return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Driver['beginTransaction']>) => {
        const transaction = await target.beginTransaction(...args);
        return new Proxy(transaction, {
          get(tx, txProperty, txReceiver) {
            if (txProperty !== 'upsert')
              return Reflect.get(tx, txProperty, txReceiver);
            return async (
              logger: Parameters<Transaction['upsert']>[0],
              collection: Parameters<Transaction['upsert']>[1],
              value: Parameters<Transaction['upsert']>[2],
              options: Parameters<Transaction['upsert']>[3],
            ) => {
              if (collection === 'streams' && value.type === 'HEAD') {
                throw new Error('forced failure after EVENT insert');
              }
              return transaction.upsert(logger, collection, value, options);
            };
          },
        });
      };
    },
  });
}

function wakeBetweenReadAndWaiter(
  driver: Driver,
  append: () => Promise<void>,
): Driver {
  let fired = false;
  return new Proxy(driver, {
    get(target, property, receiver) {
      if (property !== 'beginTransaction')
        return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Driver['beginTransaction']>) => {
        const transaction = await target.beginTransaction(...args);
        let readEvent = false;
        return new Proxy(transaction, {
          get(tx, txProperty, txReceiver) {
            if (txProperty === 'find') {
              return async (...findArgs: Parameters<Transaction['find']>) => {
                if (findArgs[1] === 'streams' && findArgs[2] === 'EVENT')
                  readEvent = true;
                return transaction.find(...findArgs);
              };
            }
            if (txProperty === 'commit') {
              return async () => {
                const result = await transaction.commit();
                if (readEvent && !fired) {
                  fired = true;
                  await append();
                }
                return result;
              };
            }
            return Reflect.get(tx, txProperty, txReceiver);
          },
        });
      };
    },
  });
}

function observeTransactionBegins(driver: Driver, onBegin: () => void): Driver {
  return new Proxy(driver, {
    get(target, property, receiver) {
      if (property !== 'beginTransaction')
        return Reflect.get(target, property, receiver);
      return async (...args: Parameters<Driver['beginTransaction']>) => {
        onBegin();
        return target.beginTransaction(...args);
      };
    },
  });
}

export class StreamsTestObject {
  readonly driver: DurableSqliteDriver;
  readonly runtime: Promise<StreamsRuntime>;

  constructor(state: DurableObjectState) {
    this.driver = DurableSqliteDriver.fromStorage(state.storage);
    this.runtime = StreamsRuntime.create({
      driver: this.driver,
      logger,
    });
  }

  async fetch(
    request: Request = new Request('https://do/'),
  ): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/transaction-read') {
      const streamKey = `transaction-read:${crypto.randomUUID()}`;
      const beganReads = Promise.withResolvers<void>();
      let beginCount = 0;
      const observed = observeTransactionBegins(this.driver, () => {
        beginCount += 1;
        if (beginCount === 2) beganReads.resolve();
      });
      const streams = await StreamsRuntime.create({ driver: observed, logger });
      const writer = await this.driver.beginTransaction({
        isolation: 'serializable',
      });
      const appended = await streams.appendInTransaction(writer, {
        streamKey,
        event: 'committed',
        data: { n: 1 },
      });
      const read = streams.read({ streamKey });
      const cursor = streams.latestCursor(streamKey);
      await beganReads.promise;
      const committed = await writer.commit();
      if (appended.isOk() && appended.value.type === 'appended')
        streams.notifyAppendCommitted(appended.value.notification);
      const readResult = await read;
      const cursorResult = await cursor;
      return Response.json({
        committed: committed.isOk(),
        read: readResult.isOk()
          ? readResult.value.items.map((item) => item.data)
          : { code: readResult.error.code, data: readResult.error.data },
        cursor: cursorResult.isOk()
          ? cursorResult.value
          : { code: cursorResult.error.code, data: cursorResult.error.data },
      });
    }
    if (path === '/queued-live-read') {
      const streamKey = `queued-live-read:${crypto.randomUUID()}`;
      const firstReadBegan = Promise.withResolvers<void>();
      let beginCount = 0;
      const observed = observeTransactionBegins(this.driver, () => {
        beginCount += 1;
        if (beginCount === 1) firstReadBegan.resolve();
      });
      const streams = await StreamsRuntime.create({ driver: observed, logger });
      const blocker = await this.driver.beginTransaction({
        isolation: 'serializable',
      });
      const pending = streams.readWhenAvailable({ streamKey, blockMs: 60_000 });
      await firstReadBegan.promise;
      const unrelated = this.driver.beginTransaction({
        isolation: 'serializable',
      });
      await blocker.commit();
      const unrelatedTx = await unrelated;
      const appended = await streams.appendInTransaction(unrelatedTx, {
        streamKey,
        event: 'ready',
        data: { n: 2 },
      });
      const unrelatedCommit = await unrelatedTx.commit();
      if (appended.isOk() && appended.value.type === 'appended')
        streams.notifyAppendCommitted(appended.value.notification);
      const deadline = Promise.withResolvers<never>();
      const timer = setTimeout(
        () => deadline.reject(new Error('queued live read deadline exceeded')),
        2_000,
      );
      let result: Awaited<typeof pending>;
      try {
        result = await Promise.race([pending, deadline.promise]);
      } finally {
        clearTimeout(timer);
      }
      return Response.json({
        unrelatedCommitted: unrelatedCommit.isOk(),
        result: result.isOk()
          ? result.value.items.map((item) => item.data)
          : { code: result.error.code, data: result.error.data },
      });
    }
    if (path === '/rollback') {
      const streamKey = `rollback:${crypto.randomUUID()}`;
      const failing = await StreamsRuntime.create({
        driver: rollbackAfterEventInsert(this.driver),
        logger,
      });
      const failed = await failing.append({
        streamKey,
        event: 'forced',
        data: { n: 1 },
        retention: { maxAgeMs: Number.NaN },
      });
      const empty = await (await this.runtime).read({ streamKey });
      const retry = await (
        await this.runtime
      ).append({
        streamKey,
        event: 'retry',
        data: { n: 2 },
      });
      const afterRetry = await (await this.runtime).read({ streamKey });
      return Response.json({
        failed: failed.isErr() ? failed.error.code : null,
        empty: empty.isOk() ? empty.value.items : null,
        retry: retry.isOk() ? retry.value.cursor : null,
        afterRetry: afterRetry.isOk()
          ? afterRetry.value.items.map((item) => item.data)
          : null,
      });
    }
    if (path === '/invalid') {
      const streamKey = `invalid:${crypto.randomUUID()}`;
      const family = defineStreamFamily<{ created: { readonly n: number } }>({
        name: 'invalid-fixture',
        match: /^invalid:/,
        cell: () => 'fixture',
        schema: {
          name: 'invalid-fixture',
          events: {
            created: (input): IValidation<{ readonly n: number }> => ({
              success: false,
              data: input,
              errors: [
                { path: '$input', expected: '{ n: number }', value: input },
              ],
            }),
          },
        },
      });
      const client = routedStreamsClient(await this.runtime);
      const invalid = await client.append({
        family,
        streamKey,
        event: 'created',
        data: { n: 1 },
      });
      const empty = await (await this.runtime).read({ streamKey });
      return Response.json({
        error: invalid.isErr()
          ? { code: invalid.error.code, data: invalid.error.data }
          : null,
        empty: empty.isOk() ? empty.value.items : null,
      });
    }
    if (path === '/wake-window') {
      const streamKey = `wake-window:${crypto.randomUUID()}`;
      let append!: () => ReturnType<StreamsRuntime['append']>;
      const runtime = await StreamsRuntime.create({
        driver: wakeBetweenReadAndWaiter(this.driver, async () => {
          const result = await append();
          if (result.isErr())
            throw new Error(`wake-window append failed: ${result.error.code}`);
        }),
        logger,
      });
      const wake = runtime.readWhenAvailable({ streamKey, blockMs: 10_000 });
      append = () =>
        runtime.append({
          streamKey,
          event: 'window',
          data: { n: 1 },
        });
      const result = await wake;
      return Response.json({
        items: result.isOk()
          ? result.value.items.map((item) => item.data)
          : null,
      });
    }
    if (path === '/client-stream-default') {
      const streamKey = `client-stream-default:${crypto.randomUUID()}`;
      const calls: Array<number | undefined> = [];
      let abortedAt: number | undefined;
      let waitAfterAbortMs: number | undefined;
      const family = defineStreamFamily<{ ready: boolean }>({
        name: 'client-stream-default',
        match: /^client-stream-default:/,
        cell: () => 'fixture',
        schema: {
          name: 'client-stream-default',
          events: {
            ready: (input): IValidation<boolean> => {
              if (input === true) return { success: true, data: true };
              return {
                success: false,
                data: false,
                errors: [{ path: '$input', expected: 'true', value: input }],
              };
            },
          },
        },
      });
      const streams = await this.runtime;
      const client = routedStreamsClient({
        append: (args) => streams.append(args),
        latestCursor: (key) => streams.latestCursor(key),
        readWhenAvailable: (args) => {
          calls.push(args.blockMs);
          const pending = streams.readWhenAvailable(args);
          if (args.blockMs !== undefined && calls.length > 2) {
            // The follow's next wait, after the event: it ends when the reader does.
            const started = Date.now();
            void pending.then(() => {
              waitAfterAbortMs = Date.now() - (abortedAt ?? started);
            });
          }
          if (args.blockMs === undefined || calls.length > 2) return pending;
          return new ResultAsync(
            (async () => {
              await Promise.resolve();
              const appended = await streams.append({
                streamKey,
                event: 'ready',
                data: true,
              });
              if (appended.isErr())
                throw new Error('Client stream append failed');
              return pending;
            })(),
          );
        },
      });
      const controller = new AbortController();
      const stream = client.stream({
        family,
        streamKey,
        signal: controller.signal,
      });
      const replay = (await stream.next()).value;
      const liveCursor = (await stream.next()).value;
      const liveEvent = (await stream.next()).value;
      await new Promise((done) => setTimeout(done, 50));
      abortedAt = Date.now();
      controller.abort();
      for (let i = 0; i < 40 && waitAfterAbortMs === undefined; i++)
        await new Promise((done) => setTimeout(done, 50));
      return Response.json({
        replayCursor:
          replay?.isOk() && replay.value.type === 'cursor'
            ? replay.value.status
            : null,
        liveCursor:
          liveCursor?.isOk() && liveCursor.value.type === 'cursor'
            ? liveCursor.value.status
            : null,
        liveEvent:
          liveEvent?.isOk() && liveEvent.value.type === 'event'
            ? liveEvent.value.item.data
            : null,
        calls,
        waitAfterAbortMs,
      });
    }
    if (new URL(request.url).pathname === '/retention-batches') {
      const streams = await this.runtime;
      const streamKey = `retention:${crypto.randomUUID()}`;
      const rows = () =>
        this.driver.database.all<{ rows: number }>(
          sql`SELECT count(*) AS "rows" FROM "streams" WHERE "type" = 'EVENT' AND "data" IS NOT NULL AND json_extract("data", '$.streamKey') = ${streamKey}`,
        )[0]?.rows ?? -1;
      for (let index = 1; index <= 2_500; index += 1) {
        const appended = await streams.append({
          streamKey,
          event: 'old',
          data: index,
        });
        if (appended.isErr()) throw appended.error;
      }
      const oldEnd = Date.now();
      await new Promise((resolve) => setTimeout(resolve, 20));
      // Every old event is past the window and every new one inside it:
      // each append retires at most one batch.
      const retiredLive: number[] = [];
      for (let pass = 0; pass < 4; pass += 1) {
        const appended = await streams.append({
          streamKey,
          event: 'new',
          data: -pass,
          retention: { maxAgeMs: Date.now() - oldEnd - 1 },
        });
        if (appended.isErr()) throw appended.error;
        const live = await streams.read({ streamKey, limit: 10_000 });
        if (live.isErr()) throw live.error;
        retiredLive.push(live.value.items.length);
      }
      const resumed = await streams.read({ streamKey, cursor: '5', limit: 1 });
      const tail = await streams.read({
        streamKey,
        cursor: '2502',
        limit: 10,
      });
      // A reader that saved the cursor of the then-empty stream resumes too;
      // one that names no cursor is starting fresh.
      const fromZero = await streams.read({ streamKey, cursor: '0', limit: 1 });
      const fresh = await streams.read({ streamKey, limit: 1 });
      // A retention that keeps nothing is refused.
      const keepsNothing = await streams.append({
        streamKey,
        event: 'new',
        data: 0,
        retention: { maxLen: 0 },
      });
      if (resumed.isErr() || tail.isErr() || fromZero.isErr() || fresh.isErr())
        throw new Error('read failed');
      const physicalBefore = rows();
      await new Promise((resolve) => setTimeout(resolve, 5));
      const purged: number[] = [];
      for (let pass = 0; pass < 4; pass += 1) {
        const removed = await streams.purgeRetained({
          streamKey,
          graceMs: 0,
        });
        if (removed.isErr()) throw removed.error;
        purged.push(removed.value.removed);
      }
      return Response.json({
        retiredLive,
        resumedExpired: resumed.value.expired === true,
        resumedFrom: resumed.value.items[0]?.cursor,
        tailExpired: tail.value.expired === true,
        zeroCursorExpired: fromZero.value.expired === true,
        freshExpired: fresh.value.expired === true,
        keepsNothingRefused: keepsNothing.isErr(),
        tail: tail.value.items.map((item) => item.data),
        physicalBefore,
        purged,
        physicalAfter: rows(),
      });
    }
    if (path === '/expiry') {
      // This cell's own object (one per path): only these streams are in it.
      const streams = await this.runtime;
      const kind = (
        result: Awaited<ReturnType<StreamsRuntime['expiry']>>,
        appendedAt: number,
      ) =>
        result.isErr()
          ? { error: result.error.code }
          : result.value.type === 'at'
            ? { type: 'at', afterAppendMs: result.value.at - appendedAt }
            : { type: result.value.type };
      const empty = kind(await streams.expiry(), 0);
      const aAt = Date.now();
      const a = await streams.append({
        streamKey: 'expiry:a',
        event: 'e',
        data: 1,
        retention: { maxAgeMs: 60_000 },
      });
      const afterA = kind(await streams.expiry(), aAt);
      // A stream whose newest event has no age retention keeps the cell.
      await streams.append({ streamKey: 'expiry:b', event: 'e', data: 2 });
      const afterB = kind(await streams.expiry(), aAt);
      // Its next event with a short retention: the latest expiry is a's.
      await streams.append({
        streamKey: 'expiry:b',
        event: 'e',
        data: 3,
        retention: { maxAgeMs: 1_000 },
      });
      const afterB2 = kind(await streams.expiry(), aAt);
      // A cursor past the head (issued before the cell emptied) reads as a
      // reset: from the start, the gap reported.
      const reset = await streams.read({ streamKey: 'expiry:a', cursor: '57' });
      const purged = await streams.purgeRetired({ graceMs: 0 });
      return Response.json({
        appended: a.isOk(),
        empty,
        afterA,
        afterB,
        afterB2,
        reset: reset.isOk()
          ? {
              items: reset.value.items.map((item) => item.cursor),
              expired: reset.value.expired ?? false,
            }
          : null,
        purgedMore: purged.isOk() ? purged.value.more : null,
      });
    }
    if (path === '/sequence-floor') {
      // A cell that issued up to 10 before it emptied: its streams go on
      // from 11, so an old cursor never names one of their events.
      const streams = await StreamsRuntime.create({
        driver: this.driver,
        logger,
        sequenceFloor: 10,
      });
      await streams.append({ streamKey: 'floor:a', event: 'e', data: 1 });
      await streams.append({ streamKey: 'floor:a', event: 'e', data: 2 });
      const page = async (cursor: string) => {
        const read = await streams.read({ streamKey: 'floor:a', cursor });
        return read.isOk()
          ? {
              items: read.value.items.map((item) => item.cursor),
              expired: read.value.expired ?? false,
            }
          : null;
      };
      const latest = await streams.latestCursor('floor:none');
      const highest = await streams.highestSequence();
      return Response.json({
        // A reader left at 3 before the emptying: a gap, not event 3.
        fromOld: await page('3'),
        // One at the floor missed nothing: the events follow on.
        fromFloor: await page('10'),
        // Past every sequence issued: a reset.
        fromBeyond: await page('57'),
        latestOfNewStream: latest.isOk() ? latest.value : null,
        highest: highest.isOk() ? highest.value : null,
      });
    }
    if (new URL(request.url).pathname === '/query-plan') {
      const streams = await this.runtime;
      const streamKey = `query-plan:${crypto.randomUUID()}`;
      const appended = await streams.append({
        streamKey,
        event: 'replay',
        data: { n: 1 },
      });
      const appendedAgain = await streams.append({
        streamKey,
        event: 'replay',
        data: { n: 2 },
      });
      if (appended.isErr() || appendedAgain.isErr()) {
        return Response.json({ error: 'append failed' }, { status: 500 });
      }

      let emitted: SQL | undefined;
      const originalAll = this.driver.database.all.bind(this.driver.database);
      Object.defineProperty(this.driver.database, 'all', {
        configurable: true,
        value: <T>(statement: SQL): T[] => {
          emitted = statement;
          return originalAll<T>(statement);
        },
      });
      const read = await (async () => {
        try {
          return await streams.read({ streamKey, cursor: '0', limit: 10 });
        } finally {
          Object.defineProperty(this.driver.database, 'all', {
            configurable: true,
            value: originalAll,
          });
        }
      })();
      if (read.isErr())
        return Response.json({ error: read.error }, { status: 500 });
      if (!emitted)
        return Response.json(
          { error: 'DAL query was not captured' },
          { status: 500 },
        );

      const plan = originalAll<{ detail: string }>(
        sql`EXPLAIN QUERY PLAN ${emitted}`,
      );
      return Response.json({
        readData: read.value.items.map((item) => item.data),
        plan,
      });
    }

    const streams = await this.runtime;
    const prefix = crypto.randomUUID();
    const alpha = `${prefix}:alpha`;
    const beta = `${prefix}:beta`;
    const first = await streams.append({
      streamKey: alpha,
      event: 'started',
      data: { n: 1 },
    });
    const second = await streams.append({
      streamKey: alpha,
      event: 'progress',
      data: { n: 2 },
    });
    const other = await streams.append({
      streamKey: beta,
      event: 'other',
      data: { n: 9 },
    });
    const ordered = await streams.read({ streamKey: alpha });
    const resumed = await streams.read({
      streamKey: alpha,
      cursor: first.isOk() ? first.value.cursor : '0',
    });
    const isolated = await streams.read({ streamKey: beta });
    const idem = await streams.append({
      streamKey: alpha,
      event: 'same',
      data: { stable: true },
      idempotencyKey: 'request-1',
    });
    const replay = await streams.append({
      streamKey: alpha,
      event: 'same',
      data: { stable: true },
      idempotencyKey: 'request-1',
    });
    const conflict = await streams.append({
      streamKey: alpha,
      event: 'same',
      data: { stable: false },
      idempotencyKey: 'request-1',
    });
    const retained = `${prefix}:retained`;
    const retainedFirst = await streams.append({
      streamKey: retained,
      event: 'message',
      data: 1,
      retention: { maxLen: 2 },
    });
    const retainedSecond = await streams.append({
      streamKey: retained,
      event: 'message',
      data: 2,
      retention: { maxLen: 2 },
    });
    const retainedThird = await streams.append({
      streamKey: retained,
      event: 'message',
      data: 3,
      retention: { maxLen: 2 },
    });
    const retention = await streams.read({ streamKey: retained });
    const live = `${prefix}:live`;
    const wake = streams.readWhenAvailable({ streamKey: live, blockMs: 1000 });
    await Promise.resolve();
    const liveAppend = await streams.append({
      streamKey: live,
      event: 'ready',
      data: true,
    });
    const woken = await wake;
    const controller = new AbortController();
    const aborted = streams.readWhenAvailable({
      streamKey: `${prefix}:abort`,
      blockMs: 1000,
      signal: controller.signal,
    });
    controller.abort();
    const abortResult = await aborted;
    const timeoutResult = await streams.readWhenAvailable({
      streamKey: `${prefix}:timeout`,
      blockMs: 0,
    });
    const invalid = await streams.read({ streamKey: alpha, cursor: '-1' });
    return Response.json({
      ordered: ordered.isOk()
        ? ordered.value.items.map((item) => item.data)
        : null,
      resumed: resumed.isOk()
        ? resumed.value.items.map((item) => item.data)
        : null,
      isolated: isolated.isOk()
        ? isolated.value.items.map((item) => item.data)
        : null,
      cursors: [
        first.isOk() ? first.value.cursor : null,
        second.isOk() ? second.value.cursor : null,
        other.isOk() ? other.value.cursor : null,
      ],
      idempotent:
        idem.isOk() &&
        replay.isOk() &&
        replay.value.cursor === idem.value.cursor,
      conflict:
        conflict.isErr() &&
        conflict.error.code === 'STREAM_IDEMPOTENCY_COLLISION',
      retention: retention.isOk()
        ? retention.value.items.map((item) => item.data)
        : null,
      lostWake: woken.isOk()
        ? woken.value.items.map((item) => item.data)
        : null,
      callerAbort: abortResult.isOk() && abortResult.value.items.length === 0,
      timeout: timeoutResult.isOk() && timeoutResult.value.items.length === 0,
      invalidCursor: invalid.isErr(),
      errors: [
        ...collectError(first),
        ...collectError(second),
        ...collectError(other),
        ...collectError(ordered),
        ...collectError(resumed),
        ...collectError(isolated),
        ...collectError(idem),
        ...collectError(replay),
        ...collectError(retainedFirst),
        ...collectError(retainedSecond),
        ...collectError(retainedThird),
        ...collectError(retention),
        ...collectError(liveAppend),
        ...collectError(woken),
        ...collectError(abortResult),
        ...collectError(timeoutResult),
      ],
    });
  }
}
export default {
  fetch(request: Request, env: { STREAMS: DurableObjectNamespace }) {
    const path = new URL(request.url).pathname;
    return env.STREAMS.get(env.STREAMS.idFromName(path)).fetch(
      new Request(`https://do${path}`),
    );
  },
};
