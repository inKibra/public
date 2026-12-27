// The node's loader helper through the Worker Loader binding, against a
// real `cell-loaderd` this test starts (a node starts one per environment,
// sandboxed; drills/loader.ts covers that).

import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workerLoaderBinding } from './loader';
import { nodeLoader, type ReachHelper } from './node-loader';

const BINARY = join(import.meta.dir, '../target/lab/cell-loaderd');
const dir = mkdtempSync(join(tmpdir(), 'cell-loader-'));
const socket = join(dir, 'loader.sock');
let helper: Bun.Subprocess | undefined;
const reach: ReachHelper = (request) =>
  fetch(request.url, {
    method: request.method,
    headers: request.headers,
    body: request.body,
    unix: socket,
  });
const binding = () => workerLoaderBinding(nodeLoader(reach), 'vm', true);

beforeAll(async () => {
  if (!(await Bun.file(BINARY).exists()))
    throw new Error(
      `${BINARY} is missing: cargo build --profile lab -p inkibra-cell-loader`,
    );
  helper = Bun.spawn([BINARY, socket], { stdout: 'ignore', stderr: 'inherit' });
  for (let n = 0; n < 200 && !(await Bun.file(socket).exists()); n++)
    await Bun.sleep(10);
});
afterAll(() => {
  helper?.kill(9);
  rmSync(dir, { recursive: true, force: true });
});

const code = (source: string, env?: Record<string, unknown>) => ({
  mainModule: 'main.js',
  modules: { 'main.js': source },
  globalOutbound: null,
  ...(env === undefined ? {} : { env }),
});

test('an entrypoint class is called with its env; values keep their types', async () => {
  const loaded = binding().load(
    code(
      `import { WorkerEntrypoint } from 'cloudflare:workers';
       export class Calc extends WorkerEntrypoint {
         add(a, b) { return { sum: a + b, unit: this.env.unit, at: new Date(0), big: 2n ** 70n, tags: new Set(['x']) }; }
       }`,
      { unit: 'cents' },
    ),
  );
  expect(await loaded.getEntrypoint('Calc').add?.(2, 3)).toEqual({
    sum: 5,
    unit: 'cents',
    at: new Date(0),
    big: 2n ** 70n,
    tags: new Set(['x']),
  });
});

test('a function in env runs in the caller; its error reaches the loaded code as an error', async () => {
  const calls: unknown[] = [];
  const loaded = binding().load(
    code(
      `import { env } from 'cloudflare:workers';
       export default {
         async run() {
           const price = await env.price('sku-1');
           let caught;
           try { await env.price('nope'); } catch (error) { caught = error.name + ': ' + error.message; }
           return { price, caught, now: env.now.sync() };
         },
       };`,
      {
        price: async (sku: string) => {
          calls.push(sku);
          if (sku === 'nope') throw new RangeError('no such sku');
          return 250;
        },
        now: () => 1234,
      },
    ),
  );
  expect(await loaded.getEntrypoint().run?.()).toEqual({
    price: 250,
    caught: 'RangeError: no such sku',
    now: 1234,
  });
  expect(calls).toEqual(['sku-1', 'nope']);
});

test('an error the loaded code throws is thrown to the caller', async () => {
  const loaded = binding().load(
    code(`export default { run() { throw new TypeError('bad input'); } };`),
  );
  expect(loaded.getEntrypoint().run?.()).rejects.toThrow('bad input');
});

test('a load written out while it waits goes on in another load, from the same wait', async () => {
  const source = `import { env } from 'cloudflare:workers';
    const seen = [];
    export default { async run(n) { for (let i = 0; i < n; i++) seen.push(await env.step(i)); return seen; } };`;
  const loader = binding();
  let snapshot:
    Awaited<ReturnType<ReturnType<typeof loader.load>['snapshot']>> | undefined;
  const first: number[] = [];
  const loaded = loader.load(
    code(source, {
      step: async (i: number) => {
        first.push(i);
        if (i === 2) {
          snapshot = await loaded.snapshot();
          // The first load never hears the answer.
          return new Promise(() => {});
        }
        return i * 10;
      },
    }),
  );
  void loaded.getEntrypoint().run?.(5);
  for (let n = 0; n < 200 && snapshot === undefined; n++) await Bun.sleep(10);
  if (snapshot === undefined) throw new Error('no snapshot was taken');
  loaded.dispose();
  const second: number[] = [];
  const restored = await loader.restore(snapshot, {
    step: async (i: number) => {
      second.push(i);
      return i * 10;
    },
  });
  expect(await restored.resume()).toEqual([0, 10, 20, 30, 40]);
  expect(first).toEqual([0, 1, 2]);
  expect(second).toEqual([2, 3, 4]);

  // One that says it may use more memory than any load is refused before any is taken.
  const kept = Buffer.from(snapshot.helper);
  const length = kept.readUInt32LE(4);
  const header = JSON.parse(kept.subarray(8, 8 + length).toString());
  const forged = Buffer.from(
    JSON.stringify({ ...header, memory: 2 ** 32 - 1 }),
  );
  const size = Buffer.alloc(4);
  size.writeUInt32LE(forged.length);
  await expect(
    loader.restore(
      {
        ...snapshot,
        helper: new Uint8Array(
          Buffer.concat([
            kept.subarray(0, 4),
            size,
            forged,
            kept.subarray(8 + length),
          ]),
        ),
      },
      { step: async () => 0 },
    ),
  ).rejects.toThrow("the snapshot's memory limit");
});

test('a load that was handed functions in an answer is not written out: no other process has them', async () => {
  const source = `import { env } from 'cloudflare:workers';
    export default { async run() { const file = await env.open(); return file.read(); } };`;
  let refused: unknown;
  const loaded = binding().load(
    code(source, {
      open: async () => ({
        read: async () => {
          refused = await loaded.snapshot().catch((error: unknown) => error);
          return 'text';
        },
      }),
    }),
  );
  expect(await loaded.getEntrypoint().run?.()).toBe('text');
  expect(String(refused)).toContain('cannot be written out');
});

test('a call keeps its loaded Worker: a garbage collection in the middle of one does not run the code again', async () => {
  for (let n = 0; n < 5; n++) {
    let writes = 0;
    // (The stub is held by nothing but the call.)
    const start = () =>
      binding()
        .load(
          code(
            `import { env } from 'cloudflare:workers';
             export default { async run() { await env.write(); return 'done'; } };`,
            {
              write: async () => {
                writes++;
                await Bun.sleep(1);
                Bun.gc(true);
                await Bun.sleep(5);
              },
            },
          ),
        )
        .getEntrypoint()
        .run?.();
    expect(await start()).toBe('done');
    expect(writes).toBe(1);
  }
});

test('code whose load is lost after it asked for something fails, and is not run again', async () => {
  let writes = 0;
  const loaded = binding().load(
    code(
      `import { env } from 'cloudflare:workers';
       export default { async run() { await env.write(); return 'done'; } };`,
      {
        write: async () => {
          writes++;
          if (writes === 1) loaded.dispose();
          await Bun.sleep(20);
        },
      },
    ),
  );
  let failure: unknown;
  await loaded
    .getEntrypoint()
    .run?.()
    .catch((error: unknown) => (failure = error));
  expect(String(failure)).toContain('the loaded code is gone from the helper');
  expect(writes).toBe(1);
});

test('answers reach the loaded code in the order the caller gave them', async () => {
  const loaded = binding().load(
    code(
      `import { env } from 'cloudflare:workers';
       export default { async run(n) {
         const order = [];
         await Promise.all(Array.from({ length: n }, (_, i) => env.get(i).then(() => order.push(i))));
         return order;
       } };`,
      { get: async (i: number) => i },
    ),
  );
  const expected = Array.from({ length: 100 }, (_, i) => i);
  for (let n = 0; n < 5; n++)
    expect(await loaded.getEntrypoint().run?.(100)).toEqual(expected);
});

test('an object keeps the order of its keys, and text that ends inside a character crosses', async () => {
  const loaded = binding().load(
    code(
      `import { env } from 'cloudflare:workers';
       export default { async run() {
         const row = await env.row('cut \\ud83d');
         return { text: JSON.stringify(row), row };
       } };`,
      { row: async (note: string) => ({ id: 1, by: 'ann', apple: 2, note }) },
    ),
  );
  const row = { id: 1, by: 'ann', apple: 2, note: 'cut \ud83d' };
  const answer = (await loaded.getEntrypoint().run?.()) as {
    text: string;
    row: object;
  };
  expect(answer.text).toBe(JSON.stringify(row));
  expect(JSON.stringify(answer.row)).toBe(JSON.stringify(row));
});

test('a property named __proto__ is a property, on both sides', async () => {
  const loaded = binding().load(
    code(
      `import { env } from 'cloudflare:workers';
       export default { async run() {
         const said = await env.get();
         return { admin: said.admin, plain: Object.getPrototypeOf(said) === Object.prototype, said };
       } };`,
      { get: async () => JSON.parse('{"__proto__":{"admin":true},"kept":1}') },
    ),
  );
  const answer = (await loaded.getEntrypoint().run?.()) as {
    admin: unknown;
    plain: boolean;
    said: Record<string, unknown>;
  };
  expect([answer.admin, answer.plain]).toEqual([undefined, true]);
  expect(answer.said.admin).toBeUndefined();
  expect(Object.keys(answer.said)).toEqual(['__proto__', 'kept']);
});

test('globalOutbound other than null is refused', () => {
  expect(() =>
    binding().load({ ...code('export default {}'), globalOutbound: {} }),
  ).toThrow('globalOutbound');
});
