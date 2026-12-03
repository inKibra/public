// Workers RPC on Cell (rpc.ts, rpc-carriers.ts): a Durable Object stub's
// methods over a cell's calls, and `ctx.exports` loopback entrypoints, with
// Cloudflare's rules (developers.cloudflare.com/workers/runtime-apis/rpc/).

import { expect, test } from 'bun:test';
import { installRuntime } from '../cell/cell';
import { RpcTarget } from './rpc';
import { RpcReceiver } from './rpc-carriers';
import { IncomingBodies, StreamedBodies } from './streamed-body';
import {
  DurableObject,
  durableObjectNamespace,
  registerWorkerExport,
  WorkerEntrypoint,
  workerExports,
} from './workers';

class Counter extends RpcTarget {
  #n = 0;
  increment(by: number) {
    this.#n += by;
    return this.#n;
  }
  get value() {
    return this.#n;
  }
  [Symbol.dispose]() {
    disposed.push('counter');
  }
}
const disposed: string[] = [];

class Ledger extends DurableObject {
  secret = 'instance properties are not exposed';
  echo(value: unknown) {
    return { value, at: new Date(7), tags: new Map([['a', 1]]) };
  }
  get region() {
    return 'local';
  }
  fail(kind: string) {
    if (kind === 'type') throw new TypeError('bad input');
    const error = new Error('custom');
    error.name = 'LedgerError';
    throw error;
  }
  counter() {
    return new Counter();
  }
  adder(base: number) {
    return (n: number) => base + n;
  }
  shared() {
    const counter = new Counter();
    const add = (n: number) => n + 1;
    return { a: counter, b: counter, list: [add, add] };
  }
  stream(parts: string[]) {
    const encoder = new TextEncoder();
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        const part = parts.shift();
        if (part === undefined) return controller.close();
        await Bun.sleep(10);
        controller.enqueue(encoder.encode(part));
      },
    });
  }
  async consume(stream: ReadableStream<Uint8Array>) {
    return await new Response(stream).text();
  }
  async request(request: Request) {
    return new Response(`${request.method} ${await request.text()}`, {
      status: 201,
      headers: { 'x-seen': request.headers.get('x-sent') ?? '' },
    });
  }
  fn(callback: () => void) {
    return typeof callback;
  }
  kept: unknown;
  async apply(fn: (n: number) => unknown, n: number) {
    return await fn(n);
  }
  async useTally(tally: Tally) {
    await tally.add(2);
    return await tally.total;
  }
  keep(fn: (n: number) => unknown) {
    this.kept = { fn };
  }
  keepDup(tally: Tally & { dup(): Tally }) {
    this.kept = { tally: tally.dup() };
  }
  async callKept() {
    const kept = this.kept as { tally?: Tally; fn?: (n: number) => unknown };
    return kept.tally !== undefined
      ? await kept.tally.add(1)
      : await kept.fn!(1);
  }
  drop() {
    (this.kept as { tally: { [Symbol.dispose](): void } }).tally[
      Symbol.dispose
    ]();
  }
  async writeTo(stream: WritableStream<Uint8Array>) {
    const writer = stream.getWriter();
    await writer.write(new TextEncoder().encode('a'));
    await writer.write(new TextEncoder().encode('b'));
    await writer.close();
  }
}

class Tally extends RpcTarget {
  #total = 0;
  constructor(readonly label: string) {
    super();
  }
  add(by: number) {
    this.#total += by;
    return this.#total;
  }
  get total() {
    return this.#total;
  }
  [Symbol.dispose]() {
    disposed.push(this.label);
  }
}

/** A namespace whose one object is `object`, its calls dispatched as celld dispatches them to the cell's methods. */
function ledger() {
  const object = new Ledger({} as never, {});
  const bodies = new StreamedBodies();
  const incoming = new IncomingBodies();
  const receiver = new RpcReceiver(bodies, incoming);
  const methods: Record<string, (...args: never[]) => unknown> = {
    rpc: (name: string, args: string | null) =>
      receiver.call(object, name, args),
    rpcTarget: (id: string, name: string, args: string | null) =>
      receiver.callTarget(id, name, args),
    rpcDispose: (id: string) => receiver.dispose(id),
    rpcCallbacks: (session: string, waitMs: number) =>
      receiver.callbacks(session, waitMs),
    rpcAnswer: (session: string, seq: number, encoded: string) =>
      receiver.answer(session, seq, encoded),
    readBody: (handle: string, waitMs: number) => bodies.read(handle, waitMs),
    cancelBody: (handle: string) => bodies.cancel(handle),
    writeBody: (handle: string, part: string) => incoming.write(handle, part),
    endBody: (handle: string) => incoming.end(handle),
    abortBody: (handle: string, reason: string) =>
      incoming.abort(handle, reason),
  };
  installRuntime({
    // The Cell protocol is JSON: what crosses is what JSON keeps.
    call: async (_target: unknown, method: string, args: unknown[]) =>
      JSON.parse(
        JSON.stringify(
          (await methods[method]!(
            ...(JSON.parse(JSON.stringify(args)) as never[]),
          )) ?? null,
        ),
      ),
  } as never);
  return durableObjectNamespace({ cell: 'ledger', prefix: '' }).getByName(
    'l1',
  ) as unknown as LedgerStub;
}

/** The stub's members this test calls (any member of a stub is an RPC method). */
type LedgerStub = {
  name: string;
  region: Promise<string>;
  // biome-ignore lint/suspicious/noExplicitAny: an RPC result is whatever the method answers.
  [method: string]: any;
};

test('a stub method is called with structured-clone arguments and results, which are disposable', async () => {
  const stub = ledger();
  const result = await stub.echo({
    when: new Date(1),
    bytes: new Uint8Array([1, 2]),
    big: 9n,
  });
  expect(result).toEqual({
    value: { when: new Date(1), bytes: new Uint8Array([1, 2]), big: 9n },
    at: new Date(7),
    tags: new Map([['a', 1]]),
  });
  expect(typeof result[Symbol.dispose]).toBe('function');
  // What GitSpace does with a result: copy it, then free it.
  const copy = structuredClone(result);
  result[Symbol.dispose]();
  expect(copy.at).toEqual(new Date(7));
  expect(stub.name).toBe('l1');
  expect(await stub.region).toBe('local');
});

test('only prototype methods and accessors are callable, as on Workers', async () => {
  const stub = ledger();
  await expect(stub.secret()).rejects.toThrow(
    'The RPC receiver does not implement the method "secret".',
  );
  await expect(stub.missing()).rejects.toThrow(
    'The RPC receiver does not implement the method "missing".',
  );
  await expect(stub.toString()).rejects.toThrow(/does not implement/);
  // A stub is not a thenable.
  expect((stub as { then?: unknown }).then).toBeUndefined();
});

test('an exception keeps its built-in type and message', async () => {
  const stub = ledger();
  const typed = await stub.fail('type').catch((error: unknown) => error);
  expect(typed).toBeInstanceOf(TypeError);
  expect((typed as Error).message).toBe('bad input');
  const custom = await stub.fail('other').catch((error: unknown) => error);
  expect(custom).toBeInstanceOf(Error);
  expect((custom as Error).message).toBe('custom');
});

test('an RpcTarget or a function in a result is a stub calling back to the object, until disposed', async () => {
  const stub = ledger();
  using counter = await stub.counter();
  expect(await counter.increment(2)).toBe(2);
  expect(await counter.increment(3)).toBe(5);
  expect(await counter.value).toBe(5);
  const add = await stub.adder(10);
  expect(await add(5)).toBe(15);
  counter[Symbol.dispose]();
  await Bun.sleep(5);
  expect(disposed).toContain('counter');
  await expect(counter.increment(1)).rejects.toThrow(/disposed/);
});

test('an RpcTarget or function referenced twice in one result is the same stub both times', async () => {
  const stub = ledger();
  const result = await stub.shared();
  expect(result.a).toBe(result.b);
  expect(await result.a.increment(2)).toBe(2);
  expect(await result.b.increment(3)).toBe(5);
  expect(result.list[0]).toBe(result.list[1]);
  expect(await result.list[1](4)).toBe(5);
});

test('streams travel as streams both ways, and Request and Response as themselves', async () => {
  const stub = ledger();
  const stream = (await stub.stream(['a', 'b', 'c'])) as ReadableStream;
  expect(stream).toBeInstanceOf(ReadableStream);
  expect(await new Response(stream).text()).toBe('abc');
  let sent = 0;
  const slow = new ReadableStream<Uint8Array>({
    async pull(controller) {
      if (sent === 3) return controller.close();
      await Bun.sleep(10);
      controller.enqueue(new TextEncoder().encode(String(sent++)));
    },
  });
  expect(await stub.consume(slow)).toBe('012');
  const response = (await stub.request(
    new Request('https://x/', {
      method: 'POST',
      body: 'hello',
      headers: { 'x-sent': 'yes' },
    }),
  )) as Response;
  expect(response.status).toBe(201);
  expect(response.headers.get('x-seen')).toBe('yes');
  expect(await response.text()).toBe('POST hello');
});

test('a class instance that is not an RpcTarget cannot be sent', async () => {
  const stub = ledger();
  class Point {
    x = 1;
  }
  await expect(stub.echo(new Point())).rejects.toThrow(
    /Could not serialize object of type "Point"/,
  );
});

class Reader extends WorkerEntrypoint<unknown, { workspace: string }> {
  read(reference: string) {
    const { workspace } = this.ctx.props;
    if (!reference.startsWith(workspace))
      throw new Error(`${reference} is not ${workspace}'s`);
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`bytes of ${reference}`));
        controller.close();
      },
    });
  }
  fetch(request: Request) {
    return new Response(
      `${this.ctx.props?.workspace ?? 'none'} ${request.url}`,
    );
  }
}

test('ctx.exports: a loopback entrypoint, specialized with props, a fresh instance per call', async () => {
  registerWorkerExport('Reader', {
    kind: 'entrypoint',
    Class: Reader as never,
  });
  const exports = workerExports as Record<string, any>;
  expect('Reader' in exports).toBe(true);
  expect(exports.Missing).toBeUndefined();
  const reader = await exports.Reader({ props: { workspace: 'w1' } });
  const stream = await reader.read('w1/image');
  expect(await new Response(stream).text()).toBe('bytes of w1/image');
  await expect(reader.read('w2/image')).rejects.toThrow("w2/image is not w1's");
  const response = await reader.fetch(new Request('https://reader/x'));
  expect(await response.text()).toBe('w1 https://reader/x');
  // A loopback names itself (containers' outbound intercepts).
  expect(reader[Symbol.for('inkibra-cell.loopback')]).toEqual({
    export: 'Reader',
    props: { workspace: 'w1' },
  });
  // The unspecialized binding has no props.
  const plain = await exports.Reader.fetch(new Request('https://reader/y'));
  expect(await plain.text()).toBe('none https://reader/y');
});

test('a function or RpcTarget passed as an argument is a stub calling back to the caller, disposed when the call returns', async () => {
  const stub = ledger();
  expect(await stub.apply((n: number) => n * 2, 21)).toBe(42);
  expect(await stub.useTally(new Tally('param'))).toBe(2);
  await Bun.sleep(20);
  expect(disposed).toContain('param');
  await stub.keep((n: number) => n + 1);
  await expect(stub.callKept()).rejects.toThrow(
    'RPC stub used after being disposed.',
  );
  // A dup lives on until the object disposes it; then the target's disposer runs.
  await stub.keepDup(new Tally('dup'));
  await Bun.sleep(20);
  expect(disposed).not.toContain('dup');
  expect(await stub.callKept()).toBe(1);
  await stub.drop();
  await Bun.sleep(20);
  expect(disposed).toContain('dup');
});

test('a WritableStream argument is written through, and promises are pipelined', async () => {
  const stub = ledger();
  const chunks: string[] = [];
  await stub.writeTo(
    new WritableStream<Uint8Array>({
      write: (chunk) => void chunks.push(new TextDecoder().decode(chunk)),
    }),
  );
  expect(chunks).toEqual(['a', 'b']);
  expect(await stub.counter().increment(3)).toBe(3);
  expect(await stub.echo(5).value).toBe(5);
  const counter = await stub.counter();
  const dup = counter.dup();
  counter[Symbol.dispose]();
  expect(await dup.increment(1)).toBe(1);
  await expect(counter.increment(1)).rejects.toThrow(
    'RPC stub used after being disposed.',
  );
});
