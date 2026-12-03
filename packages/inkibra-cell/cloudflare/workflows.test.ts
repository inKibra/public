// Workflows (workflows.ts): celld's instance cell and client on a native
// cell's Durable Object state. A cell's alarm is fired here when it is due,
// as the node does; "the node is lost" is a new object over the same
// database. drills/workflows.ts runs the same on a fleet.

import { afterAll, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CellAlarms } from '../executor/alarms';
import { createContext } from '../executor/context';
import { createLoader } from '../executor/loader';
import {
  openCellDatabase,
  RestrictedSqlite,
} from '../sqlite/restricted-sqlite';
import { durableObjectState } from './workers';
import {
  instanceMethods,
  NonRetryableError,
  type WorkflowClass,
  WorkflowEntrypoint,
  workflowBinding,
  workflowInstance,
} from './workflows';

const dir = mkdtempSync(join(tmpdir(), 'cell-workflows-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

type Step = {
  do<T>(name: string, callback: () => T | Promise<T>): Promise<T>;
  do<T>(
    name: string,
    config: Record<string, unknown>,
    callback: () => T | Promise<T>,
  ): Promise<T>;
  sleep(name: string, duration: number | string): Promise<void>;
  waitForEvent<T>(
    name: string,
    options: { type: string; timeout?: number | string },
  ): Promise<{ payload: T; type: string }>;
};
type Event<P> = { payload: P; instanceId: string };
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
  restart(): Promise<void>;
};
type Binding = {
  create(options?: { id?: string; params?: unknown }): Promise<Instance>;
  get(id: string): Promise<Instance>;
};

/** The workflows of one deployment, each instance a cell with a database of its own. */
function deployment(classes: Record<string, WorkflowClass>) {
  type Open = {
    methods: ReturnType<typeof instanceMethods>;
    object: ReturnType<typeof workflowInstance>;
    alarms: CellAlarms;
  };
  const paths = new Map<string, string>();
  const cells = new Map<string, Open>();
  const call = async (
    target: { key: string },
    method: string,
    args: unknown[],
  ) => {
    if (method !== 'workflowCall') throw new Error(`unexpected ${method}`);
    // As a call crosses the wire: JSON.
    return JSON.parse(
      JSON.stringify(
        await open(target.key).methods.workflowCall(
          args[0] as string,
          args[1] as string,
        ),
      ),
    );
  };
  function open(key: string): Open {
    const made = cells.get(key);
    if (made !== undefined) return made;
    let path = paths.get(key);
    if (path === undefined) {
      path = join(dir, `${crypto.randomUUID()}.sqlite`);
      new Database(path, { create: true }).run('PRAGMA journal_mode = WAL');
      paths.set(key, path);
    }
    const token =
      process.env.CELL_GUARD === undefined
        ? undefined
        : `workflow-test-${crypto.randomUUID()}`;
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
      `cf-workflow:${key}`,
      () => {},
    );
    alarms.initialize(cells.size + paths.size);
    const ctx = createContext({
      cell: 'cf-workflow',
      key,
      sqlite,
      alarms,
      loader: createLoader({ fetch, setTimeout, clearTimeout }),
      env: {},
      release: { id: 'r1', deployment: 'test', environment: 'development' },
      block() {},
      unblock() {},
    });
    const object = workflowInstance(
      classes,
      call as never,
      durableObjectState(ctx, {}),
      { REGION: 'eu' },
    );
    const entry = { object, methods: instanceMethods(object), alarms };
    cells.set(key, entry);
    return entry;
  }
  // The node's part: a cell's alarm, fired when due.
  let running = true;
  const pump = (async () => {
    while (running) {
      for (const { object, alarms } of [...cells.values()])
        if (alarms.list().some((alarm) => alarm.at <= Date.now()))
          await alarms.fire(Date.now(), () => object.alarm?.()).catch(() => {});
      await Bun.sleep(5);
    }
  })();
  return {
    binding: (workflow: string) =>
      workflowBinding(workflow, call as never) as Binding,
    /** The instance's process is gone: its next event finds only what its database holds. */
    lose: (workflow: string, id: string) =>
      void cells.delete(`${workflow}.${id}`),
    async stop() {
      running = false;
      await pump;
    },
  };
}
async function settled(
  instance: Instance,
  until: (status: Status) => boolean = (status) =>
    ['complete', 'errored', 'terminated'].includes(status.status),
): Promise<Status> {
  for (let n = 0; n < 600; n++) {
    const status = await instance.status();
    if (until(status)) return status;
    await Bun.sleep(10);
  }
  throw new Error(
    `the instance did not settle: ${JSON.stringify(await instance.status())}`,
  );
}

test('steps run in order, each once; the output and what steps return keep their types; the class has its env', async () => {
  const ran: string[] = [];
  class Order extends WorkflowEntrypoint<{ REGION: string }> {
    async run(event: Event<{ items: string[] }>, step: Step) {
      const priced = await step.do('price', () => {
        ran.push('price');
        return {
          total: event.payload.items.length * 5,
          at: new Date(86_400_000),
          bySku: new Map(event.payload.items.map((sku) => [sku, 5])),
        };
      });
      const charged = await step.do('charge', async () => {
        ran.push('charge');
        return `charged ${priced.total} in ${this.env.REGION} at ${priced.at.toISOString()} for ${[...priced.bySku.keys()].join('+')}`;
      });
      return { charged, id: event.instanceId };
    }
  }
  const fleet = deployment({ orders: Order as never });
  const instance = await fleet
    .binding('orders')
    .create({ id: 'o-1', params: { items: ['a', 'b'] } });
  const done = await settled(instance);
  expect(done).toEqual({
    status: 'complete',
    rollback: null,
    output: {
      charged: 'charged 10 in eu at 1970-01-02T00:00:00.000Z for a+b',
      id: 'o-1',
    },
  } as never);
  expect(ran).toEqual(['price', 'charge']);
  // The same id again is refused, and an id nobody made is not an instance.
  expect(fleet.binding('orders').create({ id: 'o-1' })).rejects.toThrow(
    'already exists',
  );
  expect(fleet.binding('orders').get('nobody')).rejects.toThrow(
    'instance does not exist',
  );
  await fleet.stop();
});

test('a failing step is tried again with its delay; NonRetryableError ends the instance at once', async () => {
  let attempts = 0;
  let never = 0;
  class Flaky extends WorkflowEntrypoint {
    async run(event: Event<{ fatal: boolean }>, step: Step) {
      if (event.payload.fatal)
        return step.do('never', { retries: { limit: 5, delay: 10 } }, () => {
          never++;
          throw new NonRetryableError('the card was declined');
        });
      return step.do(
        'flaky',
        { retries: { limit: 5, delay: 20, backoff: 'constant' } },
        () => {
          attempts++;
          if (attempts < 3) throw new Error(`attempt ${attempts} failed`);
          return attempts;
        },
      );
    }
  }
  const fleet = deployment({ flaky: Flaky as never });
  expect(
    await settled(
      await fleet.binding('flaky').create({ params: { fatal: false } }),
    ),
  ).toMatchObject({ status: 'complete', output: 3 });
  const failed = await settled(
    await fleet.binding('flaky').create({ params: { fatal: true } }),
  );
  expect(failed).toMatchObject({
    status: 'errored',
    error: { name: 'NonRetryableError', message: 'the card was declined' },
  });
  expect(never).toBe(1);
  await fleet.stop();
});

test('a sleep and a wait for an event are the cell alone: its process can go, and the run goes on from its database without repeating a step', async () => {
  const ran: string[] = [];
  class Approval extends WorkflowEntrypoint {
    async run(_event: Event<unknown>, step: Step) {
      const requested = await step.do('request', () => {
        ran.push('request');
        return 'asked';
      });
      await step.sleep('cool off', 60);
      const answer = await step.waitForEvent<{ by: string }>('approval', {
        type: 'approved',
        timeout: '1 minute',
      });
      return step.do('finish', () => {
        ran.push('finish');
        return `${requested}, approved by ${answer.payload.by}`;
      });
    }
  }
  const fleet = deployment({ approvals: Approval as never });
  const instance = await fleet.binding('approvals').create({ id: 'a-1' });
  await settled(instance, (status) => status.status === 'waiting');
  expect(ran).toEqual(['request']);
  // The node is lost while the instance waits.
  fleet.lose('approvals', 'a-1');
  await instance.sendEvent({ type: 'approved', payload: { by: 'ann' } });
  expect(await settled(instance)).toMatchObject({
    status: 'complete',
    output: 'asked, approved by ann',
  });
  expect(ran).toEqual(['request', 'finish']);
  await fleet.stop();
});

test('a wait that nobody answers times out; a pause holds the next step until resume; terminate ends a run', async () => {
  const ran: string[] = [];
  class Slow extends WorkflowEntrypoint {
    async run(event: Event<{ wait: boolean }>, step: Step) {
      if (event.payload.wait)
        await step.waitForEvent('nobody', { type: 'never', timeout: 1000 });
      await step.do('one', () => void ran.push('one'));
      await step.sleep('gap', 150);
      await step.do('two', () => void ran.push('two'));
      return 'done';
    }
  }
  const fleet = deployment({ slow: Slow as never });
  const timedOut = await settled(
    await fleet.binding('slow').create({ params: { wait: true } }),
  );
  expect(timedOut.status).toBe('errored');
  expect(timedOut.error?.message).toContain('timed out');

  const paused = await fleet
    .binding('slow')
    .create({ id: 'p-1', params: { wait: false } });
  await settled(paused, (status) => status.status === 'waiting');
  await paused.pause();
  await Bun.sleep(300);
  expect((await paused.status()).status).toBe('paused');
  expect(ran).toEqual(['one']);
  await paused.resume();
  expect(await settled(paused)).toMatchObject({
    status: 'complete',
    output: 'done',
  });
  expect(ran).toEqual(['one', 'two']);

  const ended = await fleet
    .binding('slow')
    .create({ id: 't-1', params: { wait: false } });
  await settled(ended, (status) => status.status === 'waiting');
  await ended.terminate();
  await Bun.sleep(300);
  expect((await ended.status()).status).toBe('terminated');
  expect(ran).toEqual(['one', 'two', 'one']);
  await fleet.stop();
});

test('what cannot be kept is refused where it is made: a step inside a step, a result that does not clone, a workflow the deployment does not declare', async () => {
  class Wrong extends WorkflowEntrypoint {
    async run(event: Event<{ how: string }>, step: Step) {
      if (event.payload.how === 'nested')
        return step.do('outer', () => step.do('inner', () => 1));
      return step.do(
        'function',
        { retries: { limit: 3, delay: 5 } },
        () => () => 1,
      );
    }
  }
  const fleet = deployment({ wrong: Wrong as never });
  const nested = await settled(
    await fleet.binding('wrong').create({ params: { how: 'nested' } }),
  );
  expect(nested.status).toBe('errored');
  expect(nested.error?.message).toContain('inside');
  const uncloneable = await settled(
    await fleet.binding('wrong').create({ params: { how: 'function' } }),
  );
  expect(uncloneable.status).toBe('errored');
  expect(uncloneable.error?.message).toContain('not serializable');
  const undeclared = await settled(await fleet.binding('missing').create());
  expect(undeclared.error?.message).toContain('is not declared');
  expect(() => fleet.binding('not a name')).toThrow('is not a workflow name');
  await fleet.stop();
});
