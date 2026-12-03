// Cloudflare Queues on a fleet (docs/environments.md, "D1, KV and Queues").
// A queue is a cell: its messages are rows of the cell's SQLite, so a send
// is acknowledged once it is durable, delivery is at least once, and the
// queue is checkpointed and moved as any cell is.
//
// The broker cell and the producer's client are celld's own
// (`crates/celld/js/services/queue.js`), and every decision the broker
// makes (which rows to lease, when to wake, what a retry or an expiry
// does) is celld's Rust (`celld_logic::queue`), loaded into the cell's
// process as a library (`crates/policy`): this file is the host they run
// against here.
//
// - The queue's cell belongs to the deployment that consumes it (its
//   `worker(module, { queues: { consumers } })`); a producer in another
//   deployment binds it with `service`. A queue nobody consumes keeps
//   what it is sent, for the retention period.
// - A leased batch is handed to the deployment's app process, on the node
//   the cell runs on, which answers at once, runs the Worker's `queue()`
//   handler and settles the lease with a call back to the cell. An app
//   process that dies with a batch settles nothing: the lease expires and
//   the messages are delivered again.

import { deserialize, serialize } from 'node:v8';
import {
  appFetch,
  CALLER_HEADER,
  type CellOptions,
  handleOver,
  runtimeCall,
  SELF_CALLER,
} from '../cell/cell';
// celld's Queue service: a script (one function declaration), imported as its text.
import queueSource from '../crates/celld/js/services/queue.js' with { type: 'text' };
import { decode, encode, kvService } from './kv';
import { policy } from './policy';
import {
  type DurableObjectLike,
  durableObjectCell,
  type DurableObjectStateLike,
} from './workers';

/** The cell type every queue is a cell of. */
export const QUEUE_CELL = 'queue';
/** Where a queue's cell hands a batch to its deployment's app process. */
export const QUEUE_ROUTE = '/__cell/queue';

/** One consumer, as a Wrangler `queues.consumers` entry (in its units: seconds). */
export type QueueConsumer = {
  queue: string;
  /** Messages a batch, 1 to 100 (10). */
  maxBatchSize?: number;
  /** Seconds a short batch waits to fill, 0 to 60 (5). */
  maxBatchTimeout?: number;
  /** Deliveries after the first, 0 to 100 (3). */
  maxRetries?: number;
  /** Where a message that used its retries goes; dropped without one. */
  deadLetterQueue?: string;
  /** Batches in flight at once, 1 to 250. */
  maxConcurrency?: number;
  /** Seconds before a retried message is delivered again. */
  retryDelay?: number;
};

/** The bounds `celld_logic::queue` declares, as the service reads them. */
export const QUEUE_LIMITS = {
  maxMessageBytes: 128_000,
  maxBatchBytes: 256_000,
  maxBatchMessages: 100,
  producerGroupMs: 4,
  maxConcurrency: 250,
  maxDelaySeconds: 86_400,
  retentionMs: 4 * 24 * 60 * 60 * 1000,
  sweepBatchRows: 256,
} as const;
export type QueueLimits = { [K in keyof typeof QUEUE_LIMITS]: number };
/**
 * How long a batch's lease lasts: a second to reach the app, the handler's
 * five minutes, ten seconds to settle (celld's sum). A consumer that has
 * not settled by then has its messages delivered again.
 */
export const QUEUE_LEASE_MS = 1000 + 300_000 + 10_000;

type ConsumerFacts = {
  script: string;
  maxBatchSize: number;
  maxBatchTimeoutMs: number;
  maxRetries: number;
  deadLetterQueue?: string;
  maxConcurrency?: number;
  retryDelaySeconds?: number;
};
const within = (
  what: string,
  value: number,
  low: number,
  high: number,
): number => {
  if (!Number.isInteger(value) || value < low || value > high)
    throw new Error(
      `QUEUE_ERROR: ${what} must be an integer from ${low} to ${high}, got ${value}`,
    );
  return value;
};
/** A consumer entry as the broker reads it; celld's bounds (`validate_config`). */
function consumerFacts(consumer: QueueConsumer): ConsumerFacts {
  const at = `queue ${consumer.queue}:`;
  return {
    script: 'app',
    maxBatchSize: within(
      `${at} maxBatchSize`,
      consumer.maxBatchSize ?? 10,
      1,
      100,
    ),
    maxBatchTimeoutMs:
      within(`${at} maxBatchTimeout`, consumer.maxBatchTimeout ?? 5, 0, 60) *
      1000,
    maxRetries: within(`${at} maxRetries`, consumer.maxRetries ?? 3, 0, 100),
    ...(consumer.deadLetterQueue === undefined
      ? {}
      : { deadLetterQueue: consumer.deadLetterQueue }),
    ...(consumer.maxConcurrency === undefined
      ? {}
      : {
          maxConcurrency: within(
            `${at} maxConcurrency`,
            consumer.maxConcurrency,
            1,
            250,
          ),
        }),
    ...(consumer.retryDelay === undefined
      ? {}
      : {
          retryDelaySeconds: within(
            `${at} retryDelay`,
            consumer.retryDelay,
            0,
            86_400,
          ),
        }),
  };
}

// ---- celld's policy, as a library --------------------------------------------

type Policy = (request: string) => string;
let loaded: Policy | undefined;
/** `celld_logic::queue` behind one synchronous call: a JSON request, a JSON answer. */
export function queuePolicy(library = process.env.CELL_POLICY_LIB): Policy {
  loaded ??= policy('cell_queue_policy', 'QUEUE_ERROR', library);
  return loaded;
}

// ---- celld's service ---------------------------------------------------------

type Stub = Record<string, (payload: unknown) => Promise<unknown>>;
type CellClass = new (
  ctx: unknown,
) => DurableObjectLike & Record<string, (payload: unknown) => unknown>;
type Client = new (
  queue: string,
  cellName: string,
  deliveryDelay: number,
) => object;
type Service = (host: {
  cell: {
    queueLimits: QueueLimits;
    queueConsumers: Record<string, ConsumerFacts>;
    queueLeaseDurationMs: number;
    compat: { queueJsonMessages: boolean };
    makeNamespace(name: string): { getByName(name: string): Stub };
  };
  policy: Policy;
  dispatch: (script: string, queue: string, batch: string) => Promise<void>;
  alarmSetWait: (ctx: DurableObjectStateLike, at: number) => Promise<void>;
  encodeV8: (value: unknown) => Uint8Array;
  btoa: (bytes: Uint8Array) => string;
  sweepBatch: unknown;
}) => { QueueCell: CellClass; Queue: Client };

export type QueueHost = {
  consumers: readonly QueueConsumer[];
  /** The stub of a queue's cell: for the producer, and for a dead-letter transfer. */
  stub: (queue: string) => Stub;
  /** Hands one leased batch to the consumer; resolves when the handoff is made. */
  dispatch: (queue: string, batch: string) => Promise<void>;
  limits?: QueueLimits;
  leaseMs?: number;
  policy?: Policy;
};

/** celld's Queue service, hosted. */
export function queueService(host: QueueHost) {
  const consumers = Object.fromEntries(
    host.consumers.map((consumer) => [consumer.queue, consumerFacts(consumer)]),
  );
  const service = new Function(
    `${queueSource as string}\nreturn queueService;`,
  )() as Service;
  return service({
    cell: {
      queueLimits: host.limits ?? QUEUE_LIMITS,
      queueConsumers: consumers,
      queueLeaseDurationMs: host.leaseMs ?? QUEUE_LEASE_MS,
      // Cloudflare's current default: a message with no content type is JSON.
      compat: { queueJsonMessages: true },
      makeNamespace: () => ({ getByName: host.stub }),
    },
    // Loaded at the first decision: a producer's client makes none.
    policy: (request) => (host.policy ?? queuePolicy())(request),
    dispatch: (_script, queue, batch) => host.dispatch(queue, batch),
    // The alarm is durable with the cell's storage; what answers the
    // sender waits at the output gate for both.
    alarmSetWait: (ctx, at) => ctx.storage.setAlarm(at),
    encodeV8: (value) => new Uint8Array(serialize(value)),
    btoa: (bytes) => Buffer.from(bytes).toString('base64'),
    sweepBatch: (kvService() as unknown as { cellSweepBatch: unknown })
      .cellSweepBatch,
  });
}

// ---- the cell ------------------------------------------------------------------

/** What crosses to a queue's cell: the producer's and a transfer's calls, a settlement, an operator's request. */
const METHODS = new Set([
  '__queueSend',
  '__queueMetrics',
  '__queueDlqAcceptBatch',
]);
export type QueueOperation =
  'info' | 'purge' | 'pause' | 'resume' | 'peek' | 'redrive';
type QueueCellMethods = {
  queueCall(method: string, payload: unknown): Promise<unknown>;
  /** Settles a lease; false for one that is no longer the cell's (expired, and leased again). */
  queueSettle(settlement: unknown): Promise<boolean>;
  queueOperate(operation: QueueOperation, limit?: number): Promise<unknown>;
};
const stubOver = (handle: {
  queueCall(method: string, payload: unknown): Promise<unknown>;
}): Stub =>
  new Proxy(
    {},
    {
      get: (_target, method) =>
        typeof method === 'string'
          ? async (payload: unknown) =>
              decode(await handle.queueCall(method, encode(payload)))
          : undefined,
    },
  ) as Stub;

/** The deployment's queues: registered by `worker()` for its consumers and its own `queue` bindings. */
export function queueCell(
  consumers: readonly QueueConsumer[],
  options: Omit<CellOptions, 'id'> = {},
  tuning: Pick<QueueHost, 'limits' | 'leaseMs'> = {},
) {
  const { QueueCell } = queueService({
    ...tuning,
    consumers,
    stub: (queue) =>
      stubOver(
        handleOver<QueueCellMethods>((method, args) =>
          runtimeCall({ cell: QUEUE_CELL, key: queue }, method, args),
        ),
      ),
    async dispatch(queue, batch) {
      const response = await appFetch(
        new Request(
          `http://app${QUEUE_ROUTE}?queue=${encodeURIComponent(queue)}`,
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: batch,
          },
        ),
      );
      if (response.status !== 202)
        throw new Error(
          `QUEUE_ERROR: the consumer did not take the batch: ${response.status} ${(await response.text()).slice(0, 200)}`,
        );
    },
  });
  const post = (object: DurableObjectLike, path: string, body: unknown) =>
    object.fetch(
      new Request(`http://queue${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    );
  return durableObjectCell(
    QUEUE_CELL,
    (state: DurableObjectStateLike) => new QueueCell(state),
    (object): QueueCellMethods => ({
      async queueCall(method, payload) {
        const run = METHODS.has(method) ? object[method] : undefined;
        if (run === undefined)
          throw new Error(`QUEUE_ERROR: no such operation ${method}`);
        return encode(await run.call(object, decode(payload)));
      },
      async queueSettle(settlement) {
        return (await post(object, '/__qSettle', settlement)).status === 204;
      },
      async queueOperate(operation, limit) {
        const answer = (await (
          await post(object, '/', {
            op: operation,
            ...(limit === undefined ? {} : { limit }),
          })
        ).json()) as { result?: unknown; error?: string };
        if (answer.error !== undefined) throw new Error(answer.error);
        return answer.result;
      },
    }),
    {
      ...options,
      // A producer the namespace admits sends, and no more: an operator's
      // request comes by the node's internal route, and a settlement from
      // this deployment's own consumer.
      restricted: {
        queueOperate: ['ingress'],
        queueSettle: ['app'],
        ...options.restricted,
      },
    },
  );
}

// ---- the producer -----------------------------------------------------------------

type Call = (
  target: { cell: string; key: string },
  method: string,
  args: unknown[],
) => Promise<unknown>;

/** `env.QUEUE`: celld's client (`send`, `sendBatch`, `metrics`), over calls to the queue's cell. */
export function queueProducer(
  queue: string,
  call: Call,
  deliveryDelay = 0,
): object {
  const { Queue } = queueService({
    consumers: [],
    stub: (name) =>
      stubOver(
        handleOver<QueueCellMethods>((method, args) =>
          call({ cell: QUEUE_CELL, key: name }, method, args),
        ),
      ),
    dispatch: async () => {},
  });
  return new Queue(queue, queue, deliveryDelay);
}

// ---- the consumer --------------------------------------------------------------------

type Envelope = {
  leaseId: string;
  leases: unknown[];
  messages: {
    id: string;
    timestampMs: number;
    bodyBase64: string;
    contentType: string;
    attempts: number;
  }[];
  metrics: {
    backlogCount: number;
    backlogBytes: number;
    oldestMessageTimestamp?: number | null;
  };
};
type Handler<Env, Context> = (batch: never, env: Env, ctx: Context) => unknown;

/**
 * Runs the Worker's `queue()` handler on a batch and reports what it
 * decided, as celld's entrypoint dispatch does: a decision is the
 * handler's only while it runs; one that throws keeps the acks it made
 * and has the rest delivered again.
 */
export async function runConsumer<Env, Context>(
  handler: Handler<Env, Context>,
  queue: string,
  envelope: Envelope,
  env: Env,
  ctx: Context,
) {
  let active = true;
  let ackAll = false;
  const explicitAcks = new Set<string>();
  const retries = new Map<string, number | undefined>();
  const retryBatch: { retry: boolean; delaySeconds?: number } = {
    retry: false,
  };
  const checkActive = () => {
    if (!active)
      throw new Error(
        'Queue event methods cannot be called after the handler returns.',
      );
  };
  const retryDelay = (options?: { delaySeconds?: number }) => {
    const value = options?.delaySeconds;
    if (value === undefined) return undefined;
    if (!Number.isInteger(value) || value < -0x8000_0000 || value > 0x7fff_ffff)
      throw new TypeError('delaySeconds must be a 32-bit integer');
    return value;
  };
  const body = (message: Envelope['messages'][number]): unknown => {
    const bytes = new Uint8Array(Buffer.from(message.bodyBase64, 'base64'));
    switch (message.contentType) {
      case 'text':
        return new TextDecoder().decode(bytes);
      case 'bytes':
        return bytes;
      case 'json':
        return JSON.parse(new TextDecoder().decode(bytes));
      case 'v8':
        return deserialize(bytes);
      default:
        throw new TypeError(
          `Unknown queue content type: ${message.contentType}`,
        );
    }
  };
  let outcome: 'ok' | 'exception' = 'ok';
  let error: string | undefined;
  try {
    const oldest = envelope.metrics.oldestMessageTimestamp;
    const batch = {
      queue,
      messages: envelope.messages.map((message) => ({
        id: message.id,
        timestamp: new Date(message.timestampMs),
        body: body(message),
        attempts: message.attempts,
        ack() {
          checkActive();
          if (ackAll || retryBatch.retry || retries.has(message.id)) return;
          explicitAcks.add(message.id);
        },
        retry(options?: { delaySeconds?: number }) {
          checkActive();
          if (ackAll || explicitAcks.has(message.id)) return;
          const delaySeconds = retryDelay(options);
          if (delaySeconds !== undefined || !retries.has(message.id))
            retries.set(message.id, delaySeconds);
        },
      })),
      metadata: {
        metrics: {
          backlogCount: envelope.metrics.backlogCount,
          backlogBytes: envelope.metrics.backlogBytes,
          oldestMessageTimestamp:
            oldest === undefined || oldest === null
              ? undefined
              : new Date(oldest),
        },
      },
      ackAll() {
        checkActive();
        if (!retryBatch.retry) ackAll = true;
      },
      retryAll(options?: { delaySeconds?: number }) {
        checkActive();
        if (ackAll) return;
        retryBatch.retry = true;
        const delaySeconds = retryDelay(options);
        if (delaySeconds !== undefined) retryBatch.delaySeconds = delaySeconds;
      },
    };
    await handler(batch as never, env, ctx);
  } catch (thrown) {
    outcome = 'exception';
    error = String(thrown);
    console.error(`queue ${queue}:`, thrown);
  } finally {
    active = false;
  }
  return {
    leaseId: envelope.leaseId,
    leases: envelope.leases,
    outcome,
    ...(error === undefined ? {} : { error }),
    ackAll,
    retryBatch,
    explicitAcks: [...explicitAcks],
    retryMessages: [...retries].map(([msgId, delaySeconds]) => ({
      msgId,
      ...(delaySeconds === undefined ? {} : { delaySeconds }),
    })),
  };
}

/**
 * The app process's side of a queue's handoff: a request only one of the
 * deployment's own cells can make (the node names the caller, and strips
 * that header from anything outside). It is answered as soon as the batch
 * is taken; the handler runs after, and its decisions settle the lease.
 */
export function queueRoute<
  Env,
  Context extends { waitUntil(promise: Promise<unknown>): void },
>(
  handler: Handler<Env, Context> | undefined,
  settle: Call = (target, method, args) => runtimeCall(target, method, args),
) {
  return async (
    request: Request,
    env: () => Env,
    ctx: Context,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (
      url.pathname !== QUEUE_ROUTE ||
      request.method !== 'POST' ||
      request.headers.get(CALLER_HEADER) !== SELF_CALLER
    )
      return undefined;
    const queue = url.searchParams.get('queue') ?? '';
    if (handler === undefined)
      return new Response('this Worker has no queue() handler', {
        status: 501,
      });
    const envelope = (await request.json()) as Envelope;
    ctx.waitUntil(
      (async () => {
        const settlement = await runConsumer(
          handler,
          queue,
          envelope,
          env(),
          ctx,
        );
        // A settlement that does not arrive is the lease's expiry: the messages are delivered again.
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            const settled = await settle(
              { cell: QUEUE_CELL, key: queue },
              'queueSettle',
              [settlement],
            );
            if (settled !== true)
              console.error(
                `queue ${queue}: the lease ${envelope.leaseId} was no longer this consumer's; its messages are delivered again`,
              );
            return;
          } catch (failure) {
            if (attempt === 2)
              console.error(
                `queue ${queue}: settling ${envelope.leaseId} failed:`,
                failure,
              );
            else await Bun.sleep(200 * (attempt + 1));
          }
        }
      })(),
    );
    return new Response(null, { status: 202 });
  };
}
