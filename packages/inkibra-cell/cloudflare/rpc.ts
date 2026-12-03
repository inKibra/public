// Workers RPC over the Cell's calls (docs/environments.md, "Durable Objects":
// RPC). A Durable Object stub's methods (`env.NS.getByName(name).method(args)`)
// and the loopback entrypoints of `ctx.exports` follow Cloudflare's RPC
// (developers.cloudflare.com/workers/runtime-apis/rpc/):
//
// - arguments and results are copied with the structured clone algorithm,
//   plus what RPC adds to it: `ReadableStream`, `Request`, `Response` and
//   `Headers` travel as themselves (a body is streamed, not buffered), and
//   a function or an `RpcTarget` instance travels as a stub whose calls
//   reach the original where it lives;
// - only methods and accessors of the class's prototype are callable
//   (instance properties are not), never `constructor` or `Object`'s own;
// - an exception the method throws is thrown at the caller with its
//   type (for the built-in Error classes) and message;
// - a result that is an object has `Symbol.dispose` (stubs it holds are
//   released by it), as Workers' RPC results do;
// - a stub has `dup()`: each handle is disposed on its own, and the target's
//   disposer runs when the last is; a stub received as an argument is
//   disposed when the call returns, unless it was `dup()`ed;
// - a call's promise is pipelined: `stub.make().method()` and
//   `await stub.make().prop` reach into the result before it arrives;
// - a `WritableStream` travels as a stub of its writer.
//
// This module is the value codec and the receiver's dispatch; workers.ts
// carries it over a cell's calls, and in the same process (ctx.exports).

import { deserialize, serialize } from 'bun:jsc';
import { fromBase64, toBase64 } from '../executor/protocol';

/** Marks a value the codec replaced (an object key no clonable value of an application has). */
const MARK = '\u0000cell-rpc';

export class RpcTarget {}

/** What a stub of a function or an `RpcTarget` refers to, on the side that holds it. */
type StreamMarker = { readonly kind: 'stream'; readonly ref: unknown };
export type RpcMarker =
  | StreamMarker
  | {
      readonly kind: 'target';
      readonly ref: unknown;
      readonly callable: boolean;
    }
  | {
      readonly kind: 'request';
      readonly url: string;
      readonly method: string;
      readonly headers: [string, string][];
      readonly body: StreamMarker | null;
    }
  | {
      readonly kind: 'response';
      readonly status: number;
      readonly statusText: string;
      readonly headers: [string, string][];
      readonly body: StreamMarker | null;
    }
  | { readonly kind: 'headers'; readonly headers: [string, string][] }
  | { readonly kind: 'writable'; readonly ref: unknown }
  | {
      readonly kind: 'dom-exception' | 'error';
      readonly name: string;
      readonly message: string;
    };

/** How one direction of a connection carries what structured clone cannot: streams and stubs. */
export type RpcCarrier = {
  /** The sender's side of a stream: what the receiver's `stream()` gets back. */
  sendStream(stream: ReadableStream): Promise<unknown>;
  /** The receiver's side: the stream again. */
  stream(ref: unknown): ReadableStream;
  /** The sender keeps `target` (a function or an `RpcTarget`) and names it. */
  sendTarget(target: object): unknown;
  /** The receiver's stub of a target. */
  target(ref: unknown, callable: boolean): unknown;
};

const isPlain = (value: object): boolean => {
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/** Is this a stub or a target the codec passes by reference? */
const isTarget = (value: unknown): boolean =>
  typeof value === 'function' ||
  (typeof value === 'object' &&
    value !== null &&
    (value instanceof RpcTarget || STUB in value));

/** Marks a stub this codec made, so passing it on passes the reference. */
export const STUB = Symbol.for('inkibra-cell.rpc-stub');

/** `value` with what structured clone cannot carry replaced by markers. */
async function lower(
  value: unknown,
  carrier: RpcCarrier,
  seen: Map<object, unknown>,
): Promise<unknown> {
  if (typeof value !== 'object' && typeof value !== 'function') return value;
  if (value === null) return value;
  const known = seen.get(value);
  if (known !== undefined) return known;
  const mark = (marker: RpcMarker) => ({ [MARK]: marker });
  if (isTarget(value)) {
    const marked = mark({
      kind: 'target',
      ref: carrier.sendTarget(value as object),
      callable: typeof value === 'function',
    });
    seen.set(value, marked);
    return marked;
  }
  if (typeof value === 'function') throw DataCloneError('unreachable');
  // A WritableStream: the receiver writes through a stub of its writer.
  if (value instanceof WritableStream) {
    let writer: WritableStreamDefaultWriter | undefined;
    const sink = {
      write: (chunk: unknown) => {
        writer ??= value.getWriter();
        return writer.write(chunk);
      },
      close: () => {
        writer ??= value.getWriter();
        return writer.close();
      },
      abort: (reason: unknown) => {
        writer ??= value.getWriter();
        return writer.abort(reason);
      },
    };
    return mark({ kind: 'writable', ref: carrier.sendTarget(sink) });
  }
  if (value instanceof ReadableStream)
    return mark({ kind: 'stream', ref: await carrier.sendStream(value) });
  if (value instanceof DOMException)
    return mark({
      kind: 'dom-exception',
      name: value.name,
      message: value.message,
    });
  // An Error keeps its built-in class, its name and its message (not its stack), as on Workers.
  if (value instanceof Error)
    return mark({ kind: 'error', name: value.name, message: value.message });
  if (value instanceof Headers)
    return mark({ kind: 'headers', headers: [...value] });
  if (value instanceof Request)
    return mark({
      kind: 'request',
      url: value.url,
      method: value.method,
      headers: [...value.headers],
      body:
        value.body === null
          ? null
          : { kind: 'stream', ref: await carrier.sendStream(value.body) },
    });
  if (value instanceof Response)
    return mark({
      kind: 'response',
      status: value.status,
      statusText: value.statusText,
      headers: [...value.headers],
      body:
        value.body === null
          ? null
          : { kind: 'stream', ref: await carrier.sendStream(value.body) },
    });
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(await lower(item, carrier, seen));
    return out;
  }
  if (value instanceof Map) {
    const out = new Map();
    seen.set(value, out);
    for (const [k, v] of value)
      out.set(await lower(k, carrier, seen), await lower(v, carrier, seen));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set();
    seen.set(value, out);
    for (const item of value) out.add(await lower(item, carrier, seen));
    return out;
  }
  if (
    value instanceof Date ||
    value instanceof RegExp ||
    value instanceof Error ||
    value instanceof ArrayBuffer ||
    ArrayBuffer.isView(value) ||
    value instanceof Blob
  )
    return value;
  if (!isPlain(value))
    // Structured clone copies another class's instance as its own enumerable
    // properties; Workers RPC refuses it unless it is an RpcTarget.
    throw DataCloneError(
      `Could not serialize object of type "${value.constructor?.name ?? 'Object'}". This type does not support serialization.`,
    );
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [key, item] of Object.entries(value))
    out[key] = await lower(item, carrier, seen);
  return out;
}

/**
 * The value again on the receiver's side. `seen` maps each wire object to
 * what it became, so a value sent twice (one RpcTarget under two keys, a
 * cycle) is the same value twice here, as structured clone keeps identity.
 */
function raise(
  value: unknown,
  carrier: RpcCarrier,
  seen: Map<object, unknown>,
): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  if (MARK in value && Object.keys(value).length === 1) {
    const raised = fromMarker(
      (value as Record<string, RpcMarker>)[MARK]!,
      carrier,
    );
    seen.set(value, raised);
    return raised;
  }
  // Containers are raised in place, so each stands for itself.
  seen.set(value, value);
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index++)
      value[index] = raise(value[index], carrier, seen);
    return value;
  }
  if (value instanceof Map) {
    const entries = [...value];
    value.clear();
    for (const [k, v] of entries)
      value.set(raise(k, carrier, seen), raise(v, carrier, seen));
    return value;
  }
  if (value instanceof Set) {
    const items = [...value];
    value.clear();
    for (const item of items) value.add(raise(item, carrier, seen));
    return value;
  }
  if (isPlain(value)) {
    const record = value as Record<string, unknown>;
    for (const key of Object.keys(record))
      record[key] = raise(record[key], carrier, seen);
  }
  return value;
}

function fromMarker(marker: RpcMarker, carrier: RpcCarrier): unknown {
  switch (marker.kind) {
    case 'stream':
      return carrier.stream(marker.ref);
    case 'target':
      return carrier.target(marker.ref, marker.callable);
    case 'writable': {
      const sink = carrier.target(marker.ref, false) as {
        write(chunk: unknown): Promise<unknown>;
        close(): Promise<unknown>;
        abort(reason: unknown): Promise<unknown>;
        [Symbol.dispose](): void;
      };
      const release = () => {
        try {
          sink[Symbol.dispose]();
        } catch {}
      };
      return new WritableStream({
        write: async (chunk) => void (await sink.write(chunk)),
        close: async () => {
          await sink.close();
          release();
        },
        abort: async (reason) => {
          await sink.abort(
            reason instanceof Error ? reason.message : String(reason),
          );
          release();
        },
      });
    }
    case 'headers':
      return new Headers(marker.headers);
    case 'dom-exception':
      return new DOMException(marker.message, marker.name);
    case 'error':
      return remoteError(
        Object.assign(new Error(marker.message), { name: marker.name }),
      );
    case 'request':
      return new Request(marker.url, {
        method: marker.method,
        headers: marker.headers,
        body: marker.body === null ? null : carrier.stream(marker.body.ref),
        duplex: 'half',
      } as RequestInit);
    case 'response':
      return new Response(
        marker.body === null ? null : carrier.stream(marker.body.ref),
        {
          status: marker.status,
          statusText: marker.statusText,
          headers: marker.headers,
        },
      );
  }
}

/** Workers throws a `DOMException` named DataCloneError for what RPC cannot send. */
export function DataCloneError(message: string): DOMException {
  return new DOMException(message, 'DataCloneError');
}

/** `value`, encoded for the other side (base64 of its structured clone). */
export async function encodeRpc(
  value: unknown,
  carrier: RpcCarrier,
): Promise<string> {
  const lowered = await lower(value, carrier, new Map());
  try {
    return toBase64(new Uint8Array(serialize(lowered) as ArrayBufferLike));
  } catch (error) {
    throw DataCloneError(
      error instanceof Error ? error.message : String(error),
    );
  }
}

export function decodeRpc(encoded: string, carrier: RpcCarrier): unknown {
  return raise(deserialize(fromBase64(encoded)), carrier, new Map());
}

/** A call's outcome as it travels: its value, or the exception it threw. */
export type RpcOutcome =
  | { ok: true; value: unknown }
  /** `broken`: the object aborted (`ctx.abort`), and the caller's stub stays broken, as on Workers. */
  | { ok: false; error: unknown; broken?: true }
  /** Not run: the object is going away after an abort; the caller sends it again, to the object started afresh. */
  | { ok: false; error: unknown; retry: true };

/** What `ctx.abort(reason)` throws in the object: its calls in flight fail with the reason, and their stubs break. */
export class ObjectAborted extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

/** An error as the caller sees it: Workers keeps a built-in Error's type and message, not the callee's stack. */
export function remoteError(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  const Type =
    {
      TypeError,
      RangeError,
      SyntaxError,
      ReferenceError,
      EvalError,
      URIError,
    }[error.name] ?? Error;
  if (error instanceof DOMException)
    return new DOMException(error.message, error.name);
  const copy = new (Type as ErrorConstructor)(error.message);
  if (Type === Error && error.name !== 'Error') copy.name = error.name;
  return copy;
}

const RESERVED = new Set(['constructor', 'then']);

/**
 * The member `name` of `receiver` an RPC may reach: a method or accessor
 * of its class's prototype chain, not `Object.prototype`'s, not an
 * instance property (as on Workers).
 */
export function rpcMember(
  receiver: object,
  name: string,
):
  | { kind: 'method'; fn: (...args: unknown[]) => unknown }
  | { kind: 'value'; value: unknown } {
  const missing = () =>
    new TypeError(`The RPC receiver does not implement the method "${name}".`);
  if (RESERVED.has(name)) throw missing();
  if (typeof receiver === 'function') {
    throw missing();
  }
  for (
    let proto = Object.getPrototypeOf(receiver);
    proto !== null && proto !== Object.prototype;
    proto = Object.getPrototypeOf(proto)
  ) {
    const descriptor = Object.getOwnPropertyDescriptor(proto, name);
    if (descriptor === undefined) continue;
    if (descriptor.get !== undefined)
      return { kind: 'value', value: descriptor.get.call(receiver) };
    if (typeof descriptor.value === 'function')
      return {
        kind: 'method',
        fn: descriptor.value as (...args: unknown[]) => unknown,
      };
    return { kind: 'value', value: descriptor.value };
  }
  // A plain object (an RPC result's stubs' holder) exposes its own functions.
  if (isPlain(receiver)) {
    const value = (receiver as Record<string, unknown>)[name];
    if (typeof value === 'function')
      return { kind: 'method', fn: value as (...args: unknown[]) => unknown };
  }
  throw missing();
}

/** Runs `name(args)` on `receiver` (or a function target itself, for name `''`). */
export async function invokeRpc(
  receiver: object,
  name: string,
  args: unknown[] | undefined,
): Promise<unknown> {
  // A stub passed on: the call goes on to where it points.
  if (STUB in receiver) {
    const stub = receiver as unknown as ((...a: unknown[]) => unknown) &
      Record<string, (...a: unknown[]) => unknown>;
    if (name === '') return await stub(...(args ?? []));
    return args === undefined ? await stub[name] : await stub[name]!(...args);
  }
  if (typeof receiver === 'function' && name === '')
    return await (receiver as (...a: unknown[]) => unknown)(...(args ?? []));
  const member = rpcMember(receiver, name);
  if (member.kind === 'value') {
    if (args === undefined) return member.value;
    throw new TypeError(`"${name}" is not a method.`);
  }
  if (args === undefined)
    // Reading a method as a property: on Workers that is a stub of it.
    return member.fn.bind(receiver);
  return await member.fn.apply(receiver, args);
}

/**
 * A stub: `stub.method(...args)` calls `call(name, args)`; `await stub.prop`
 * reads a property (`call(name, undefined)`), as on Workers, where every
 * member of a stub is both callable and awaitable. `fixed` are members the
 * stub answers itself (`fetch`, `id`, `name` of a Durable Object stub).
 */
export type RpcMethods = Record<string, (...args: any[]) => Promise<any>>;
export function rpcStub<F extends Record<string | symbol, unknown>>(
  call: (name: string, args: unknown[] | undefined) => Promise<unknown>,
  fixed: F = {} as F,
  /** The stub's own disposer; none (a Durable Object stub's case) leaves `Symbol.dispose` unset, as on Workers. */
  dispose?: () => void,
  callable?: (...args: unknown[]) => unknown,
): F & RpcMethods {
  // Every member is both callable and awaitable (`await stub.prop` reads it).
  const member = (name: string) =>
    pipelined(
      () => call(name, undefined),
      (args) => pipelinedPromise(() => call(name, args)),
    );
  const target = callable ?? (() => {});
  return new Proxy(target, {
    get: (_target, name) => {
      if (Object.hasOwn(fixed, name)) return fixed[name as keyof typeof fixed];
      if (name === STUB) return true;
      if (name === Symbol.dispose) return dispose;
      if (typeof name !== 'string' || name === 'then') return undefined;
      return member(name);
    },
    has: (_target, name) =>
      name === STUB ||
      Object.hasOwn(fixed, name) ||
      (name === Symbol.dispose && dispose !== undefined),
    apply: (_target, _this, args: unknown[]) => {
      if (callable === undefined)
        throw new TypeError('this RPC stub is not a function');
      return callable(...args);
    },
  }) as unknown as F & RpcMethods;
}

/**
 * Pipelining, as Workers' `RpcPromise`: a call's promise is a real promise
 * (`instanceof Promise`, awaitable) whose other members reach into the
 * value once it arrives: `stub.make().prop` reads it, `stub.make().method()`
 * calls it. Its prototype is the Proxy that answers those members.
 */
const PIPELINE: object = new Proxy(Promise.prototype, {
  get: (target, name, receiver) => {
    if (typeof name !== 'string' || name in target)
      return Reflect.get(target, name, receiver);
    return pipelinedMember(receiver as Promise<unknown>, name);
  },
});

function pipelinedPromise(work: () => unknown): Promise<unknown> {
  const promise = Promise.resolve().then(work);
  Object.setPrototypeOf(promise, PIPELINE);
  return promise;
}

/**
 * The member `name` of what `parent` resolves to: awaited, its value;
 * called, a call of it on that value (pipelined in turn); and its own
 * members likewise.
 */
function pipelinedMember(parent: Promise<unknown>, name: string): any {
  return pipelined(
    () =>
      parent.then(
        (value) =>
          (value as Record<string, unknown> | null | undefined)?.[name],
      ),
    (args) =>
      pipelinedPromise(async () => {
        const value = (await parent) as Record<string, unknown>;
        const fn = value?.[name];
        if (typeof fn !== 'function')
          throw new TypeError(`"${name}" is not a function.`);
        // (Reflect.apply: a stub's `apply` would be an RPC method.)
        return await Reflect.apply(
          fn as (...a: unknown[]) => unknown,
          value,
          args,
        );
      }),
  );
}

/**
 * A member that is awaitable (`read`, run once) and callable (`invoke`),
 * as a stub's members and a pipelined promise's are.
 */
function pipelined(
  read: () => unknown,
  invoke: (args: unknown[]) => Promise<unknown>,
): any {
  let value: Promise<unknown> | undefined;
  const settled = () => {
    value ??= Promise.resolve().then(read);
    return value;
  };
  return new Proxy(function pipelinedRpc() {}, {
    get: (_target, name) => {
      if (name === 'then' || name === 'catch' || name === 'finally') {
        const promise = settled();
        return (promise[name as 'then'] as (...a: unknown[]) => unknown).bind(
          promise,
        );
      }
      if (typeof name !== 'string') return undefined;
      return pipelinedMember(settled(), name);
    },
    apply: (_target, _this, args: unknown[]) => invoke(args),
  });
}

/** The message Workers gives a call through a disposed stub. */
export const DISPOSED = 'RPC stub used after being disposed.';

/**
 * One passing of a target (a function or `RpcTarget`) across a boundary, on
 * the side that received it: its stubs (the first and every `dup()`) are
 * disposed one by one, and `release` (the holder's disposer) runs once the
 * last is.
 */
export class RpcPassing {
  #live = 0;
  #released = false;
  constructor(
    private readonly call: (
      name: string,
      args: unknown[] | undefined,
    ) => Promise<unknown>,
    private readonly callable: boolean,
    private readonly release: () => void,
  ) {}

  /** A new handle: its stub, and its disposer. */
  handle(): { stub: unknown; dispose: () => void } {
    this.#live++;
    let disposed = false;
    const guarded = (name: string, args: unknown[] | undefined) =>
      disposed ? Promise.reject(new Error(DISPOSED)) : this.call(name, args);
    const dispose = () => {
      if (disposed) return;
      disposed = true;
      if (--this.#live === 0 && !this.#released) {
        this.#released = true;
        this.release();
      }
    };
    const stub = rpcStub(
      guarded,
      { dup: () => this.handle().stub },
      dispose,
      this.callable
        ? (...args) => pipelinedPromise(() => guarded('', args))
        : undefined,
    );
    return { stub, dispose };
  }
}

/** Gives an RPC result `Symbol.dispose`, as Workers does for one that is an object. */
export function disposable<T>(value: T, dispose: () => void = () => {}): T {
  if (
    typeof value === 'object' &&
    value !== null &&
    !(Symbol.dispose in value) &&
    Object.isExtensible(value)
  )
    Object.defineProperty(value, Symbol.dispose, {
      value: dispose,
      enumerable: false,
      configurable: true,
    });
  return value;
}
