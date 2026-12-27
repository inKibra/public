// The Hub's idle sweep (loader/workerd/bridge.js), its module run here with
// stand-ins for what workerd gives it, and the clock moved: which clients it
// drops, which never, and that a caller whose client was dropped does not
// notice, even with a body that can be sent only once.

import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  setSystemTime,
  spyOn,
  test,
} from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerdLoaderBinding } from './workerd-loader';

type Hub = {
  clients: Map<string, unknown>;
  fetch(request: Request): Promise<Response>;
};
type Entry = Record<string, (...args: unknown[]) => Promise<unknown>>;

const START = Date.parse('2026-01-01T00:00:00Z');
const dir = mkdtempSync(join(tmpdir(), 'workerd-hub-'));
let hubClass: new (ctx: unknown, env: unknown) => Hub;

beforeAll(async () => {
  const bridge = readFileSync(
    join(import.meta.dir, '../loader/workerd/bridge.js'),
    'utf8',
  );
  writeFileSync(
    join(dir, 'workers.mjs'),
    'export class DurableObject { constructor(ctx, env) { this.ctx = ctx; this.env = env; } }\nexport class WorkerEntrypoint {}\n',
  );
  writeFileSync(
    join(dir, 'bridge.mjs'),
    bridge.replace("'cloudflare:workers'", "'./workers.mjs'"),
  );
  // (Written above: a path only this run knows.)
  hubClass = (await import(join(dir, 'bridge.mjs'))).Hub;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => setSystemTime());

/** A Hub whose loaded Workers answer `answer`, whatever is called on them. */
const hub = (answer: () => Promise<unknown>) =>
  new hubClass(
    { waitUntil: () => {} },
    {
      LOADER: {
        get: () => ({
          getEntrypoint: () => new Proxy({}, { get: () => answer }),
        }),
      },
    },
  );
const post = (to: Hub, path: string, body: unknown) =>
  to.fetch(
    new Request(`http://workerd.internal${path}`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  );
const load = (to: Hub, client: string) =>
  post(to, '/load', {
    client,
    name: 'w',
    open: true,
    code: { mainModule: 'm.js', modules: { 'm.js': '' } },
  });

test('a silent client goes, with events nobody fetched; one with a call running stays', async () => {
  setSystemTime(START);
  const late = Promise.withResolvers<string>();
  let slow = false;
  const it = hub(() => (slow ? late.promise : Promise.resolve('ok')));
  await load(it, 'gone');
  // Its process ended before it fetched this call's result.
  await post(it, '/call', {
    client: 'gone',
    name: 'w',
    method: 'ask',
    args: [],
  });
  slow = true;
  await load(it, 'busy');
  await post(it, '/call', {
    client: 'busy',
    name: 'w',
    method: 'ask',
    args: [],
  });

  setSystemTime(START + 4 * 60_000);
  await load(it, 'new');
  expect([...it.clients.keys()]).toEqual(['gone', 'busy', 'new']);

  setSystemTime(START + 6 * 60_000);
  await load(it, 'newer');
  expect([...it.clients.keys()]).toEqual(['busy', 'new', 'newer']);
  late.resolve('late');
  const received = await post(it, '/receive', { client: 'busy' });
  expect(await received.json()).toEqual({
    events: [{ kind: 'result', call: 1, value: 'late' }],
  });
});

test('a client whose last poll timed out is swept', async () => {
  setSystemTime(START);
  const it = hub(() => Promise.resolve('ok'));
  await load(it, 'polled');
  await post(it, '/receive', { client: 'polled', waitMs: 1 });
  setSystemTime(START + 6 * 60_000);
  await load(it, 'other');
  expect([...it.clients.keys()]).toEqual(['other']);
});

test('a silent client goes with the streams it was reading; one that still polls keeps them', async () => {
  setSystemTime(START);
  const cancelled: number[] = [];
  let made = 0;
  const it = hub(async () => {
    const n = made++;
    return new ReadableStream({ cancel: () => void cancelled.push(n) });
  });
  for (const client of ['gone', 'reading']) {
    await load(it, client);
    await post(it, '/call', { client, name: 'w', method: 'ask', args: [] });
    await post(it, '/receive', { client, waitMs: 1 });
  }
  setSystemTime(START + 4 * 60_000);
  await post(it, '/receive', { client: 'reading', waitMs: 1 });
  setSystemTime(START + 6 * 60_000);
  await load(it, 'other');
  expect([...it.clients.keys()]).toEqual(['reading', 'other']);
  expect(cancelled).toEqual([0]);
});

test.each([
  ['by itself', (body: ReadableStream): unknown => body],
  ['in a Map', (body: ReadableStream): unknown => new Map([['body', body]])],
  ['in a Set', (body: ReadableStream): unknown => new Set([body])],
])(
  'a stream %s reaches the Worker after its idle client was swept',
  async (_how, carry) => {
    setSystemTime(START);
    const it = hub(() => Promise.resolve('ok'));
    let monotonic = 0;
    const clock = spyOn(performance, 'now').mockImplementation(() => monotonic);
    try {
      const worker = workerdLoaderBinding((request) => it.fetch(request))
        .get('w', () => ({ mainModule: 'm.js', modules: { 'm.js': '' } }))
        .getEntrypoint() as Entry;
      expect(await worker.ask!()).toBe('ok');
      const [first] = it.clients.keys();

      monotonic = 6 * 60_000;
      setSystemTime(START + monotonic);
      await load(it, 'other');
      expect(it.clients.has(first!)).toBe(false);
      const body = new ReadableStream({ start: (c) => c.close() });
      expect(await worker.upload!(carry(body))).toBe('ok');
    } finally {
      clock.mockRestore();
    }
  },
);

test('new code loads after the idle client was swept', async () => {
  setSystemTime(START);
  const it = hub(() => Promise.resolve('ok'));
  const code = () => ({ mainModule: 'm.js', modules: { 'm.js': '' } });
  const loader = workerdLoaderBinding((request) => it.fetch(request));
  const sweep = async (minutes: number) => {
    const [mine] = [...it.clients.keys()].filter((id) => id !== 'other');
    setSystemTime(START + minutes * 60_000);
    await load(it, 'other');
    expect(it.clients.has(mine!)).toBe(false);
  };
  const first = loader.load(code()).getEntrypoint() as Entry;
  expect(await first.ask!()).toBe('ok');

  await sweep(6);
  const second = loader.load(code()).getEntrypoint() as Entry;
  expect(await second.ask!()).toBe('ok');

  await sweep(12);
  let asked = 0;
  const getCode = () => {
    asked++;
    return code();
  };
  const third = loader.get('new', getCode).getEntrypoint() as Entry;
  expect(await third.ask!()).toBe('ok');
  const again = loader.get('new', getCode).getEntrypoint() as Entry;
  expect(await again.ask!()).toBe('ok');
  expect(asked).toBe(1);
});
