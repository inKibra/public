// The two ways Workers RPC (rpc.ts) travels on Cell:
//
// - `remoteCall` / `RpcReceiver`: between a caller and a cell (a Durable
//   Object stub's methods). A stream argument is pushed to the object as it
//   is read (the request-body calls of streamed-body.ts); a stream result
//   is pulled from it (its response-body calls); a function or `RpcTarget`
//   the object returns stays with the object, and the caller's stub of it
//   calls back (`rpcTarget`), until the result is disposed (`rpcDispose`).
//   A function or `RpcTarget` the caller passes as an argument stays with
//   the caller: the object's stub of it queues each call in the call's
//   callback session, the caller takes them (`rpcCallbacks`, a long poll it
//   holds while the session lives) and answers each (`rpcAnswer`). The
//   object's stubs of arguments are disposed when the call returns, unless
//   it `dup()`ed them; the caller hears each passing's end and runs the
//   target's disposer, and its poll ends with the session.
// - `localCall`: in the same process (`ctx.exports` loopback entrypoints):
//   values are copied as RPC copies them, streams passed as themselves,
//   and stubs with the same lifetimes.

import { localSockets } from './websockets';
import {
  decodeRpc,
  disposable,
  encodeRpc,
  invokeRpc,
  ObjectAborted,
  type RpcCarrier,
  type RpcOutcome,
  RpcPassing,
  remoteError,
  STUB,
} from './rpc';
import {
  BODY_HANDLE_HEADER,
  IncomingBodies,
  outgoingBody,
  pulledBody,
  StreamedBodies,
} from './streamed-body';
import { fromBase64 } from '../executor/protocol';

type Send = (method: string, args: unknown[]) => Promise<unknown>;
/** Something the caller keeps of a call (a stub, a stream, a callback session) holds its channel; the result releases it. */
type Hold = () => () => void;
const noHold: Hold = () => () => {};

type StreamRef = { whole: string } | { initial: string; handle: string };
/** A target the caller keeps: its call's callback session, and its name there. */
type CallerTarget = { session: string; id: string };

/** One request of a callback session, from the object to the caller. */
export type Callback =
  | {
      kind: 'call';
      seq: number;
      id: string;
      name: string;
      args: string | null;
    }
  | { kind: 'dispose'; id: string };
/** What a poll takes: the requests, whether the session ended, and whether any call has passed it targets yet. */
export type Callbacks = { items: Callback[]; ended: boolean; started: boolean };

/** How long a caller's poll for callbacks waits for one. */
const CALLBACK_POLL_MS = 20_000;

const bytesStream = (bytes: Uint8Array): ReadableStream<Uint8Array> =>
  new ReadableStream({
    start(controller) {
      if (bytes.length > 0) controller.enqueue(bytes);
      controller.close();
    },
  });

/** The object's side of one call's callback session: what it asks its caller, and the caller's answers. */
class CallbackSession {
  readonly #queue: Callback[] = [];
  #waiters: (() => void)[] = [];
  readonly #answers = new Map<
    number,
    { resolve: (encoded: string) => void; reject: (error: unknown) => void }
  >();
  #seq = 0;
  /** The caller's targets whose stubs the object still holds. */
  readonly passings = new Map<string, RpcPassing>();
  /** The calls that passed this session's targets and have not returned. */
  running = 0;
  /** A call has passed this session's targets (a poll may come first). */
  started = false;

  get ended(): boolean {
    return (
      this.started &&
      this.running === 0 &&
      this.passings.size === 0 &&
      this.#queue.length === 0 &&
      this.#answers.size === 0
    );
  }

  #wake(): void {
    const waiters = this.#waiters;
    this.#waiters = [];
    for (const wake of waiters) wake();
  }

  /** Asks the caller to run `name(args)` on its target `id`. */
  ask(id: string, name: string, args: string | null): Promise<string> {
    const seq = this.#seq++;
    return new Promise<string>((resolve, reject) => {
      this.#answers.set(seq, { resolve, reject });
      this.#queue.push({ kind: 'call', seq, id, name, args });
      this.#wake();
    });
  }

  /** The object holds no stub of `id` any more: the caller runs its disposer. */
  released(id: string): void {
    this.passings.delete(id);
    this.#queue.push({ kind: 'dispose', id });
    this.#wake();
  }

  /** Something changed that may end the session. */
  touched(): void {
    this.#wake();
  }

  answer(seq: number, encoded: string): void {
    const waiting = this.#answers.get(seq);
    this.#answers.delete(seq);
    waiting?.resolve(encoded);
    this.#wake();
  }

  /** The caller's next requests: waits up to `waitMs` for one, unless the session has ended. */
  async take(waitMs: number): Promise<Callbacks> {
    if (this.#queue.length === 0 && !this.ended)
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, waitMs);
        this.#waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    const items = this.#queue.splice(0);
    return { items, ended: this.ended, started: this.started };
  }

  /** The object went away (or the caller's poll found nothing): what waits on the caller fails. */
  fail(error: unknown): void {
    for (const waiting of this.#answers.values()) waiting.reject(error);
    this.#answers.clear();
  }
}

/** The object's side of RPC: dispatch to the object, and what its results keep for their callers. */
export class RpcReceiver {
  readonly #targets = new Map<string, object>();
  readonly #sessions = new Map<string, CallbackSession>();
  constructor(
    private readonly bodies: StreamedBodies,
    private readonly incoming: IncomingBodies,
  ) {}

  #session(id: string): CallbackSession {
    let session = this.#sessions.get(id);
    if (session === undefined) {
      session = new CallbackSession();
      this.#sessions.set(id, session);
    }
    return session;
  }

  /**
   * How a caller's values arrive (a call's arguments, a callback's answer).
   * `handles` collects the stubs of the caller's targets they make, which
   * the caller of `#inbound` disposes when their call returns; `sessions`
   * the sessions they belong to.
   */
  #inbound(
    handles: (() => void)[],
    sessions: Set<CallbackSession>,
  ): RpcCarrier {
    return {
      sendStream: () => Promise.reject(new Error('inbound only')),
      stream: (ref) => {
        const stream = ref as StreamRef;
        return 'whole' in stream
          ? bytesStream(fromBase64(stream.whole))
          : this.incoming.body(stream.handle);
      },
      sendTarget: () => {
        throw new Error('inbound only');
      },
      target: (ref, callable) => {
        const { session: sessionId, id } = ref as CallerTarget;
        const session = this.#session(sessionId);
        session.started = true;
        sessions.add(session);
        let passing = session.passings.get(id);
        if (passing === undefined) {
          const call = async (name: string, args: unknown[] | undefined) => {
            const encoded =
              args === undefined
                ? null
                : await encodeRpc(args, this.#outbound());
            const answer = await session.ask(id, name, encoded);
            const answerHandles: (() => void)[] = [];
            const outcome = decodeRpc(
              answer,
              this.#inbound(answerHandles, new Set()),
            ) as RpcOutcome;
            if (!outcome.ok) throw outcome.error;
            // Stubs in the answer are the result's: disposing it releases them.
            return disposable(outcome.value, () => {
              for (const release of answerHandles) release();
            });
          };
          passing = new RpcPassing(call, callable, () => session.released(id));
          session.passings.set(id, passing);
        }
        const handle = passing.handle();
        handles.push(handle.dispose);
        return handle.stub;
      },
    };
  }

  /** How results (and a callback's arguments) go back. */
  #outbound(): RpcCarrier {
    return {
      sendStream: async (stream) => {
        const answer = await this.bodies.respond(new Response(stream), true);
        const handle = answer.headers.find(
          ([name]) => name.toLowerCase() === BODY_HANDLE_HEADER,
        )?.[1];
        return handle === undefined
          ? { whole: answer.body }
          : { initial: answer.body, handle };
      },
      stream: () => {
        throw new Error('outbound only');
      },
      sendTarget: (target) => {
        const id = crypto.randomUUID();
        this.#targets.set(id, target);
        return id;
      },
      target: () => {
        throw new Error('outbound only');
      },
    };
  }

  /** The object aborted: every call after fails as the one that aborted it did, until the executor is gone. */
  #aborted: ObjectAborted | undefined;

  async #run(receiver: () => object, name: string, args: string | null) {
    // A call that comes while the aborted object goes is not run: its caller sends it again, to the object afresh.
    if (this.#aborted !== undefined)
      return await encodeRpc(
        {
          ok: false,
          error: new Error('the Durable Object is restarting'),
          retry: true,
        },
        this.#outbound(),
      );
    let outcome: RpcOutcome;
    const handles: (() => void)[] = [];
    const sessions = new Set<CallbackSession>();
    try {
      const decoded =
        args === null
          ? undefined
          : (decodeRpc(args, this.#inbound(handles, sessions)) as unknown[]);
      for (const session of sessions) session.running++;
      outcome = { ok: true, value: await invokeRpc(receiver(), name, decoded) };
    } catch (error) {
      outcome =
        error instanceof ObjectAborted
          ? ((this.#aborted = error),
            { ok: false, error: new Error(error.reason), broken: true })
          : { ok: false, error: remoteError(error) };
    } finally {
      // Stubs received as arguments are disposed when the call returns (a `dup()` lives on).
      for (const dispose of handles) dispose();
      for (const session of sessions) {
        session.running = Math.max(0, session.running - 1);
        session.touched();
      }
    }
    try {
      return await encodeRpc(outcome, this.#outbound());
    } catch (error) {
      return await encodeRpc(
        { ok: false, error: remoteError(error) },
        this.#outbound(),
      );
    }
  }

  /** `name(args)` on the object (`args` null: read the property `name`). */
  call(object: object, name: string, args: string | null): Promise<string> {
    return this.#run(() => object, name, args);
  }

  /** `name(args)` on a target a result handed out (`name` '' calls a function target). */
  callTarget(id: string, name: string, args: string | null): Promise<string> {
    return this.#run(
      () => {
        const target = this.#targets.get(id);
        if (target === undefined)
          throw new Error(
            'RPC stub used after being disposed or after its object restarted',
          );
        return target;
      },
      name,
      args,
    );
  }

  dispose(id: string): void {
    const target = this.#targets.get(id) as
      { [Symbol.dispose]?: () => void } | undefined;
    this.#targets.delete(id);
    try {
      target?.[Symbol.dispose]?.();
    } catch {}
  }

  /** The caller is gone (a service channel ended): every target it held is released. */
  disposeAll(): void {
    for (const id of [...this.#targets.keys()]) this.dispose(id);
    for (const session of this.#sessions.values())
      session.fail(new Error('the caller went away'));
    this.#sessions.clear();
  }

  /** The caller's poll of a callback session: what the object asks of its targets, and whether the session ended. */
  async callbacks(session: string, waitMs: number): Promise<Callbacks> {
    // (The caller's first poll may come before its call: the session is made here then.)
    const held = this.#session(session);
    const taken = await held.take(Math.min(waitMs, CALLBACK_POLL_MS));
    if (taken.ended || !taken.started) this.#sessions.delete(session);
    return taken;
  }

  /** The caller's answer to one callback. */
  answer(session: string, seq: number, encoded: string): void {
    this.#sessions.get(session)?.answer(seq, encoded);
  }
}

/** The caller's side of the callback sessions of its calls: its targets, run when the object asks. */
class CallerSession {
  readonly id = crypto.randomUUID();
  readonly #targets = new Map<string, object>();
  #polling = false;
  /** The calls that passed this session's targets have all answered. */
  settled = false;
  constructor(
    private readonly send: Send,
    private readonly hold: Hold = noHold,
  ) {}

  /** Keeps `target` for the object's stubs of it. */
  keep(target: object): CallerTarget {
    const id = crypto.randomUUID();
    this.#targets.set(id, target);
    return { session: this.id, id };
  }

  /** Answers the object's callbacks until the session ends. */
  poll(): void {
    if (this.#polling) return;
    this.#polling = true;
    const release = this.hold();
    void (async () => {
      try {
        for (;;) {
          const taken = (await this.send('rpcCallbacks', [
            this.id,
            CALLBACK_POLL_MS,
          ])) as Callbacks;
          for (const item of taken.items) {
            if (item.kind === 'dispose') this.#release(item.id);
            else void this.#run(item);
          }
          if (taken.ended) break;
          // The call answered and the object never took its targets (it restarted): nothing will call them.
          if (!taken.started && this.settled) break;
        }
      } catch (error) {
        console.error('RPC callbacks:', error);
      } finally {
        for (const id of [...this.#targets.keys()]) this.#release(id);
        this.#polling = false;
        release();
      }
    })();
  }

  #release(id: string): void {
    const target = this.#targets.get(id) as
      { [Symbol.dispose]?: () => void } | undefined;
    this.#targets.delete(id);
    // A stub passed on is the caller's own still; an RpcTarget's disposer runs when the object let go of it.
    if (target === undefined || STUB in target) return;
    try {
      target[Symbol.dispose]?.();
    } catch (error) {
      console.error('RpcTarget disposer:', error);
    }
  }

  async #run(item: Callback & { kind: 'call' }): Promise<void> {
    let outcome: RpcOutcome;
    try {
      const target = this.#targets.get(item.id);
      if (target === undefined)
        throw new Error('RPC stub used after being disposed.');
      const args =
        item.args === null
          ? undefined
          : (decodeRpc(
              item.args,
              inboundFrom(this.send, [], this.hold),
            ) as unknown[]);
      outcome = { ok: true, value: await invokeRpc(target, item.name, args) };
    } catch (error) {
      outcome = { ok: false, error: remoteError(error) };
    }
    const pushes: (() => Promise<void>)[] = [];
    let encoded: string;
    try {
      encoded = await encodeRpc(outcome, outboundTo(this.send, this, pushes));
    } catch (error) {
      encoded = await encodeRpc(
        { ok: false, error: remoteError(error) },
        outboundTo(this.send, this, pushes),
      );
    }
    await this.send('rpcAnswer', [this.id, item.seq, encoded]);
    for (const push of pushes) void push();
    // Targets in the answer keep the session open: poll on.
    this.poll();
  }
}

/** How a caller's values go to the object: streams pushed, targets kept in `session`. */
function outboundTo(
  send: Send,
  session: CallerSession | (() => CallerSession),
  pushes: (() => Promise<void>)[],
): RpcCarrier {
  return {
    sendStream: async (stream) => {
      const body = await outgoingBody(stream);
      if (body.type === 'whole')
        return { whole: Buffer.from(body.bytes).toString('base64') };
      pushes.push(() => body.send((m, a) => send(m, a)));
      return { initial: '', handle: body.handle };
    },
    stream: () => {
      throw new Error('outbound only');
    },
    sendTarget: (target) =>
      (typeof session === 'function' ? session() : session).keep(target),
    target: () => {
      throw new Error('outbound only');
    },
  };
}

/** How the object's values reach the caller: streams pulled, its targets as stubs that call back. */
function inboundFrom(
  send: Send,
  handles: (() => void)[],
  hold: Hold = noHold,
): RpcCarrier {
  return {
    sendStream: () => Promise.reject(new Error('inbound only')),
    stream: (ref) => {
      const stream = ref as StreamRef;
      if ('whole' in stream) return bytesStream(fromBase64(stream.whole));
      // A stream being pulled holds the channel until it is read or cancelled.
      const release = hold();
      const pulled = pulledBody(
        fromBase64(stream.initial),
        stream.handle,
        (m, a) => send(m, a),
      ).getReader();
      return new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const read = await pulled.read();
            if (read.done) {
              controller.close();
              release();
            } else controller.enqueue(read.value);
          } catch (error) {
            controller.error(error);
            release();
          }
        },
        async cancel(reason) {
          await pulled.cancel(reason).catch(() => {});
          release();
        },
      });
    },
    sendTarget: () => {
      throw new Error('inbound only');
    },
    target: (ref, callable) => {
      const id = ref as string;
      const release = hold();
      const passing = new RpcPassing(
        (member, memberArgs) =>
          remoteCall(send, 'rpcTarget', [id], member, memberArgs, {}, hold),
        callable,
        () => {
          void send('rpcDispose', [id])
            .catch(() => {})
            .finally(release);
        },
      );
      const handle = passing.handle();
      handles.push(handle.dispose);
      return handle.stub;
    },
  };
}

/**
 * The caller's side: calls `name(args)` through `send` (to the object's
 * `rpc`, or a target's `rpcTarget`), and decodes what comes back.
 */
export async function remoteCall(
  send: Send,
  method: 'rpc' | 'rpcTarget',
  prefix: unknown[],
  name: string,
  args: unknown[] | undefined,
  /** The stub's own state: once its object aborts, every call through it fails so. */
  stub: { broken?: unknown } = {},
  /** What keeps a service channel open (service-rpc.ts); a cell's calls need none. */
  hold: Hold = noHold,
): Promise<unknown> {
  if (stub.broken !== undefined) throw stub.broken;
  const pushes: (() => Promise<void>)[] = [];
  let session: CallerSession | undefined;
  const outbound = outboundTo(
    send,
    () => {
      session ??= new CallerSession(send, hold);
      return session;
    },
    pushes,
  );
  const encoded = args === undefined ? null : await encodeRpc(args, outbound);
  const answer = send(method, [...prefix, name, encoded]);
  for (const push of pushes) void push();
  // The object may call the targets passed to it: answer while the session lives.
  session?.poll();
  const handles: (() => void)[] = [];
  let answered: string;
  try {
    answered = (await answer) as string;
  } finally {
    if (session !== undefined) session.settled = true;
  }
  const outcome = decodeRpc(
    answered,
    inboundFrom(send, handles, hold),
  ) as RpcOutcome;
  if (!outcome.ok && 'retry' in outcome) {
    if (pushes.length > 0 || session !== undefined)
      throw new Error('the Durable Object was aborted; its call was not run');
    await Bun.sleep(100);
    return await remoteCall(send, method, prefix, name, args, stub, hold);
  }
  if (!outcome.ok) {
    if (outcome.broken) stub.broken = outcome.error;
    throw outcome.error;
  }
  return disposable(outcome.value, () => {
    for (const dispose of handles) dispose();
  });
}

/**
 * A call in this process, as RPC makes it: arguments and result are
 * copied; streams, Request/Response bodies pass as themselves; a function
 * or `RpcTarget` as a stub of it, which an argument's receiver holds until
 * the call returns (unless it `dup()`s it), and a result's until disposed.
 */
export async function localCall(
  receiver: () => object,
  name: string,
  args: unknown[] | undefined,
): Promise<unknown> {
  const carrier = (handles: (() => void)[]): RpcCarrier => {
    const held: unknown[] = [];
    return {
      sendStream: async (stream) => held.push(stream) - 1,
      stream: (ref) => held[ref as number] as ReadableStream,
      sendTarget: (target) => held.push(target) - 1,
      target: (ref, callable) => {
        const target = held[ref as number] as object;
        // A stub passed on in this process is the same stub.
        if (STUB in target) return target;
        const passing = new RpcPassing(
          (member, memberArgs) => localCall(() => target, member, memberArgs),
          callable,
          () => {
            // A stub passed on is its sender's still; a target's disposer runs when the last stub of this passing goes.
            if (STUB in target) return;
            try {
              (target as { [Symbol.dispose]?: () => void })[Symbol.dispose]?.();
            } catch (error) {
              console.error('RpcTarget disposer:', error);
            }
          },
        );
        const handle = passing.handle();
        handles.push(handle.dispose);
        return handle.stub;
      },
    };
  };
  const argumentHandles: (() => void)[] = [];
  const there = carrier(argumentHandles);
  let outcome: RpcOutcome;
  try {
    const copied =
      args === undefined
        ? undefined
        : (decodeRpc(await encodeRpc(args, there), there) as unknown[]);
    // A WebSocketPair the entrypoint makes answering a fetch is local: its
    // caller, in this process, holds the client's end (websockets.ts).
    outcome = {
      ok: true,
      value: await (name === 'fetch'
        ? localSockets.run(true, () => invokeRpc(receiver(), name, copied))
        : invokeRpc(receiver(), name, copied)),
    };
  } catch (error) {
    outcome = {
      ok: false,
      error: error instanceof DOMException ? error : remoteError(error),
    };
  } finally {
    for (const dispose of argumentHandles) dispose();
  }
  // A fetch's answer with a WebSocket passes as itself, as a service
  // binding's fetch hands the caller the socket (a copy would have none).
  if (
    name === 'fetch' &&
    outcome.ok &&
    (outcome.value as { webSocket?: unknown } | null)?.webSocket
  )
    return outcome.value;
  const resultHandles: (() => void)[] = [];
  const back = carrier(resultHandles);
  const returned = decodeRpc(
    await encodeRpc(outcome, back),
    back,
  ) as RpcOutcome;
  if (!returned.ok) throw returned.error;
  return disposable(returned.value, () => {
    for (const dispose of resultHandles) dispose();
  });
}
