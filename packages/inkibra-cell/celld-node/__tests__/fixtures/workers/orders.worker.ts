// A Worker with a Workflow, written as for Cloudflare: an order is
// reserved, charged, packed and shipped, each a step. Every time a step's
// code runs it says so to a Durable Object, which the drill reads back.

import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from 'cloudflare:workers';
import { NonRetryableError } from 'cloudflare:workflows';

type Sql = {
  exec(
    query: string,
    ...bindings: unknown[]
  ): { toArray(): Record<string, unknown>[] };
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Status = {
  status: string;
  output?: unknown;
  error?: { name: string; message: string };
};
type Instance = {
  id: string;
  status(): Promise<Status>;
  sendEvent(event: { type: string; payload: unknown }): Promise<void>;
  pause(): Promise<void>;
  resume(): Promise<void>;
  terminate(): Promise<void>;
};
type Workflow = {
  create(options: { id: string; params: Order }): Promise<Instance>;
  get(id: string): Promise<Instance>;
};
type Env = { FULFILMENT: Workflow; LOG: Namespace };
type Order = {
  items: string[];
  /** The charge fails this many times before it goes through. */
  failures?: number;
  /** The card is declined: the charge is not tried again. */
  decline?: boolean;
  /** Packing takes this long, in one step. */
  packMs?: number;
  /** A pause after packing. */
  settleMs?: number;
  /** Shipping waits for someone to approve. */
  approval?: boolean;
};

/** The release this code is (the drill builds two). */
declare const __VERSION__: string;
const PROCESS = crypto.randomUUID().slice(0, 8);

/** Says a step's code ran; answers how many times that step has now run for the instance. */
async function ran(env: Env, instance: string, step: string): Promise<number> {
  const response = await env.LOG.get(env.LOG.idFromName('log')).fetch(
    new Request('http://log/ran', {
      method: 'POST',
      body: JSON.stringify({
        instance,
        step,
        process: PROCESS,
        version: __VERSION__,
      }),
    }),
  );
  return ((await response.json()) as { times: number }).times;
}

export class Fulfilment extends WorkflowEntrypoint<Env, Order> {
  async run(event: WorkflowEvent<Order>, step: WorkflowStep) {
    const order = event.payload;
    const id = event.instanceId;
    const reserved = await step.do('reserve', async () => {
      await ran(this.env, id, 'reserve');
      return {
        at: new Date(86_400_000),
        shelves: new Map(order.items.map((item, n) => [item, n])),
      };
    });
    const charged = await step.do(
      'charge',
      { retries: { limit: 4, delay: 200, backoff: 'constant' } },
      async () => {
        const attempt = await ran(this.env, id, 'charge');
        if (order.decline === true)
          throw new NonRetryableError('the card was declined');
        if (attempt <= (order.failures ?? 0))
          throw new Error(`the gateway failed (attempt ${attempt})`);
        return { attempt };
      },
    );
    if (order.packMs !== undefined)
      await step.do('pack', async () => {
        await ran(this.env, id, 'pack');
        await new Promise((resolve) => setTimeout(resolve, order.packMs));
      });
    if (order.settleMs !== undefined)
      await step.sleep('settle', order.settleMs);
    const approval =
      order.approval === true
        ? (
            await step.waitForEvent<{ by: string }>('approval', {
              type: 'approved',
              timeout: '10 minutes',
            })
          ).payload
        : null;
    const shipped = await step.do('ship', async () => {
      await ran(this.env, id, 'ship');
      return `shipped by ${__VERSION__}`;
    });
    return {
      // What a finished step returned is what a later run of this function sees, with its types.
      reserved: {
        date:
          reserved.at instanceof Date && reserved.at.getTime() === 86_400_000,
        shelves: reserved.shelves instanceof Map ? [...reserved.shelves] : null,
      },
      charged,
      approval,
      shipped,
    };
  }
}

/** Which steps ran, where. */
export class Log {
  private readonly sql: Sql;
  constructor(state: { storage: { sql: Sql } }) {
    this.sql = state.storage.sql;
    this.sql.exec(
      'CREATE TABLE IF NOT EXISTS ran (n INTEGER PRIMARY KEY AUTOINCREMENT, instance TEXT NOT NULL, step TEXT NOT NULL, process TEXT NOT NULL, version TEXT NOT NULL)',
    );
  }
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === '/ran') {
      const entry = (await request.json()) as {
        instance: string;
        step: string;
        process: string;
        version: string;
      };
      this.sql.exec(
        'INSERT INTO ran (instance, step, process, version) VALUES (?, ?, ?, ?)',
        entry.instance,
        entry.step,
        entry.process,
        entry.version,
      );
      return Response.json({
        times: this.sql
          .exec(
            'SELECT count(*) AS n FROM ran WHERE instance = ? AND step = ?',
            entry.instance,
            entry.step,
          )
          .toArray()[0]?.n,
      });
    }
    const instance = new URL(request.url).searchParams.get('instance') ?? '';
    return Response.json({
      ran: this.sql
        .exec(
          'SELECT step, process, version FROM ran WHERE instance = ? ORDER BY n',
          instance,
        )
        .toArray(),
    });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const id = url.searchParams.get('id') ?? '';
    try {
      if (url.pathname === '/orders' && request.method === 'POST') {
        const instance = await env.FULFILMENT.create({
          id,
          params: (await request.json()) as Order,
        });
        return Response.json({ id: instance.id });
      }
      if (url.pathname === '/ran')
        return env.LOG.get(env.LOG.idFromName('log')).fetch(
          new Request(`http://log/?instance=${encodeURIComponent(id)}`),
        );
      const instance = await env.FULFILMENT.get(id);
      switch (url.pathname) {
        case '/status':
          return Response.json(await instance.status());
        case '/approve':
          await instance.sendEvent({
            type: 'approved',
            payload: await request.json(),
          });
          return Response.json({ sent: true });
        case '/pause':
          await instance.pause();
          return Response.json(await instance.status());
        case '/resume':
          await instance.resume();
          return Response.json(await instance.status());
        case '/terminate':
          await instance.terminate();
          return Response.json(await instance.status());
        default:
          return new Response('Not found', { status: 404 });
      }
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 409 },
      );
    }
  },
};
