// Queues (queues.ts): celld's broker cell and producer client on a native
// cell's Durable Object state, deciding through celld's policy library,
// with the consumer run as the app process runs it. A cell's alarm is
// fired here when it is due, as the node does.

import { afterAll, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CellAlarms } from '../executor/alarms';
import { createContext } from '../executor/context';
import { createLoader } from '../executor/loader';
import {
  openCellDatabase,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import { decode, encode } from './kv';
import {
  QUEUE_LIMITS,
  type QueueConsumer,
  queuePolicy,
  queueService,
  runConsumer,
} from './queues';
import { durableObjectState } from './workers';

const library =
  process.env.CELL_POLICY_LIB ??
  join(import.meta.dir, '../target/lab/libcellpolicy.so');
const dir = mkdtempSync(join(tmpdir(), 'cell-queues-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Message = {
  id: string;
  body: unknown;
  attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};
type Batch = {
  queue: string;
  messages: Message[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
};
type Producer = {
  send(
    body: unknown,
    options?: { contentType?: string; delaySeconds?: number },
  ): Promise<unknown>;
  sendBatch(messages: { body: unknown }[]): Promise<unknown>;
  metrics(): Promise<{ backlogCount: number }>;
};
type Cell = {
  alarm(): Promise<void>;
  fetch(request: Request): Promise<Response>;
} & Record<string, (payload: unknown) => unknown>;

/** Queues of one deployment, their consumer a function. */
function queues(
  consumers: QueueConsumer[],
  handler: (batch: Batch) => unknown,
  leaseMs?: number,
) {
  const policy = queuePolicy(library);
  const cells = new Map<string, { cell: Cell; alarms: CellAlarms }>();
  const wire = (value: unknown) =>
    value === undefined
      ? undefined
      : decode(JSON.parse(JSON.stringify(encode(value))));
  const stub = (queue: string) =>
    new Proxy(
      {},
      {
        get: (_target, method: string) => async (payload: unknown) =>
          wire(
            await (open(queue).cell[method] as (p: unknown) => unknown).call(
              open(queue).cell,
              wire(payload),
            ),
          ),
      },
    ) as Record<string, (payload: unknown) => Promise<unknown>>;
  let settling = true;
  const { QueueCell, Queue } = queueService({
    consumers,
    stub,
    policy,
    ...(leaseMs === undefined ? {} : { leaseMs }),
    limits: { ...QUEUE_LIMITS, producerGroupMs: 1 },
    async dispatch(queue, batch) {
      // As the app process: the handoff is made, the handler runs after.
      void (async () => {
        const settlement = await runConsumer(
          handler as never,
          queue,
          JSON.parse(batch),
          {},
          {},
        );
        if (!settling) return;
        await open(queue).cell.fetch(
          new Request('http://queue/__qSettle', {
            method: 'POST',
            body: JSON.stringify(settlement),
          }),
        );
      })();
    },
  });
  function open(queue: string) {
    const made = cells.get(queue);
    if (made !== undefined) return made;
    const path = join(dir, `${crypto.randomUUID()}.sqlite`);
    new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
    const token =
      process.env.CELL_GUARD === undefined
        ? undefined
        : `queue-test-${crypto.randomUUID()}`;
    const { db } = openCellDatabase(path, {
      busyTimeoutMs: 1000,
      synchronous: 'NORMAL',
      guardPath: process.env.CELL_GUARD,
      runtimeToken: token,
    });
    const sqlite = new RestrictedSqlite(db);
    const alarms = new CellAlarms(
      sqlite,
      sqlite.runtime(token),
      `queue:${queue}`,
      () => {},
    );
    alarms.initialize(1);
    const ctx = createContext({
      cell: 'queue',
      key: queue,
      sqlite,
      alarms,
      loader: createLoader({ fetch, setTimeout, clearTimeout }),
      env: {},
      release: { id: 'r1', deployment: 'test', environment: 'development' },
      block() {},
      unblock() {},
    });
    const cell = new QueueCell(durableObjectState(ctx, {})) as unknown as Cell;
    const entry = { cell, alarms };
    cells.set(queue, entry);
    return entry;
  }
  // The node's part: a cell's alarm, fired when due.
  let running = true;
  const pump = (async () => {
    while (running) {
      for (const { cell, alarms } of [...cells.values()])
        if (alarms.list().some((alarm) => alarm.at <= Date.now()))
          await alarms.fire(Date.now(), () => cell.alarm());
      await Bun.sleep(10);
    }
  })();
  return {
    producer: (queue: string) =>
      new Queue(queue, queue, 0) as unknown as Producer,
    info: async (queue: string) =>
      (
        (await (
          await open(queue).cell.fetch(
            new Request('http://queue/', {
              method: 'POST',
              body: JSON.stringify({ op: 'info' }),
            }),
          )
        ).json()) as { result: { backlogCount: number; stored: number } }
      ).result,
    stopSettling: () => void (settling = false),
    async stop() {
      running = false;
      await pump;
    },
  };
}
const until = async (what: () => boolean | Promise<boolean>, ms = 5000) => {
  const from = Date.now();
  while (!(await what())) {
    if (Date.now() - from > ms) throw new Error('timed out');
    await Bun.sleep(10);
  }
};

describe.skipIf(!existsSync(library))('Queues', () => {
  test('a message is delivered as its type and, acknowledged, is gone', async () => {
    const seen: unknown[] = [];
    const q = queues(
      [{ queue: 'jobs', maxBatchTimeout: 0 }],
      (batch) =>
        void seen.push(...batch.messages.map((message) => message.body)),
    );
    const jobs = q.producer('jobs');
    await jobs.send({ n: 1 });
    await jobs.send('plain', { contentType: 'text' });
    await jobs.send(new Uint8Array([1, 2, 255]), { contentType: 'bytes' });
    await jobs.send(new Map([['k', new Date(5)]]), { contentType: 'v8' });
    await until(() => seen.length === 4);
    expect(seen[0]).toEqual({ n: 1 });
    expect(seen[1]).toBe('plain');
    expect(seen[2]).toEqual(new Uint8Array([1, 2, 255]));
    expect(seen[3]).toEqual(new Map([['k', new Date(5)]]));
    await until(async () => (await q.info('jobs')).stored === 0);
    await q.stop();
  });

  test('a batch is sent whole, in order, and delivered in batches of the size asked for', async () => {
    const sizes: number[] = [];
    const order: number[] = [];
    const q = queues(
      [
        {
          queue: 'jobs',
          maxBatchSize: 4,
          maxBatchTimeout: 0,
          maxConcurrency: 1,
        },
      ],
      (batch) => {
        sizes.push(batch.messages.length);
        order.push(
          ...batch.messages.map((message) => (message.body as { n: number }).n),
        );
      },
    );
    await q
      .producer('jobs')
      .sendBatch(Array.from({ length: 10 }, (_, n) => ({ body: { n } })));
    await until(() => order.length === 10);
    expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    expect(sizes).toEqual([4, 4, 2]);
    await q.stop();
  });

  test('a retried message comes again with its attempt counted; out of retries, it goes to the dead-letter queue', async () => {
    const attempts: number[] = [];
    const q = queues(
      [
        {
          queue: 'jobs',
          maxBatchTimeout: 0,
          maxRetries: 2,
          deadLetterQueue: 'dead',
        },
      ],
      (batch) => {
        for (const message of batch.messages) {
          attempts.push(message.attempts);
          message.retry();
        }
      },
    );
    await q.producer('jobs').send({ poison: true });
    await until(async () => (await q.info('dead')).stored === 1);
    expect(attempts).toEqual([1, 2, 3]);
    expect((await q.info('jobs')).stored).toBe(0);
    await q.stop();
  });

  test('a handler that throws keeps the acks it made; the rest are delivered again', async () => {
    const deliveries: string[] = [];
    let first = true;
    const q = queues(
      [{ queue: 'jobs', maxBatchSize: 2, maxBatchTimeout: 0 }],
      (batch) => {
        deliveries.push(
          batch.messages
            .map(
              (message) =>
                `${(message.body as { n: string }).n}#${message.attempts}`,
            )
            .join(','),
        );
        if (!first) return;
        first = false;
        batch.messages[0]?.ack();
        throw new Error('halfway');
      },
    );
    await q
      .producer('jobs')
      .sendBatch([{ body: { n: 'a' } }, { body: { n: 'b' } }]);
    await until(() => deliveries.length === 2);
    expect(deliveries).toEqual(['a#1,b#1', 'b#2']);
    await until(async () => (await q.info('jobs')).stored === 0);
    await q.stop();
  });

  test('a delayed message waits; a consumer that never settles has the batch again when its lease ends', async () => {
    const at: number[] = [];
    const q = queues(
      [{ queue: 'jobs', maxBatchTimeout: 0 }],
      () => void at.push(Date.now()),
      400,
    );
    q.stopSettling();
    const sent = Date.now();
    await q.producer('jobs').send({ later: true }, { delaySeconds: 1 });
    await until(() => at.length === 2, 8000);
    expect((at[0] as number) - sent).toBeGreaterThanOrEqual(950);
    expect((at[1] as number) - (at[0] as number)).toBeGreaterThanOrEqual(350);
    await q.stop();
  });

  test('what Cloudflare refuses is refused', async () => {
    const q = queues([], () => {});
    const jobs = q.producer('jobs');
    const message = (work: () => unknown) =>
      Promise.resolve()
        .then(work)
        .then(
          () => null,
          (error: Error) => error.message,
        );
    expect(
      await message(() =>
        jobs.send('x'.repeat(128_001), { contentType: 'text' }),
      ),
    ).toContain('128000');
    expect(
      await message(() =>
        jobs.sendBatch(Array.from({ length: 101 }, () => ({ body: 1 }))),
      ),
    ).toContain('100');
    expect(
      await message(() => jobs.send(1, { delaySeconds: 90_000 })),
    ).toContain('86400');
    // A queue with no consumer keeps what it is sent.
    await jobs.send({ kept: true });
    expect((await q.info('jobs')).stored).toBe(1);
    await q.stop();
  });
});
