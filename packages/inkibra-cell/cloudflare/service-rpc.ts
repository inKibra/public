// Workers RPC over a service binding to another deployment
// (`env.SVC.method(args)`, a named `entrypoint`; docs/environments.md,
// "Durable Objects as Cloudflare has them": RPC).
//
// A top-level call opens one service fetch to the other deployment's app
// process and keeps it as a duplex channel: the request body carries the
// caller's frames, the response body the callee's, one JSON object a line.
// Over it run the same calls a Durable Object stub makes to its cell (rpc.ts,
// rpc-carriers.ts: `rpc`, a result's targets, callback sessions, streamed
// bodies), answered by an RpcReceiver the callee keeps for the channel. So
// every follow-up of the call (a result's stub, a stream it returns, a
// function it calls back) reaches the same process, as on Workers, where
// the callee's execution context lasts until the caller has disposed of
// what the call handed it. The caller ends the channel once the call has
// answered and nothing it handed out is held; the callee then disposes of
// what it still keeps.
//
// The callee answers a channel only on a request the node marks as from a
// deployment (`x-cell-caller: deployment:<name>`, which the node sets on a
// service fetch and removes from anything outside).

import { CALLER_HEADER } from '../cell/cell';
import { remoteCall, RpcReceiver } from './rpc-carriers';
import { IncomingBodies, StreamedBodies } from './streamed-body';

/** On a service fetch: this is an RPC channel to the named entrypoint ('' for the default export). */
export const RPC_CHANNEL_HEADER = 'x-cell-rpc-entrypoint';
/** The URL a channel's fetch names (the callee never routes it). */
const CHANNEL_URL = 'https://service-rpc.cell.invalid/';

type Frame =
  | { id: number; method: string; args: unknown[] }
  | { id: number; ok: true; value: unknown }
  | { id: number; ok: false; error: { name: string; message: string } };

/** Lines of JSON out of a byte stream. */
async function* frames(
  body: ReadableStream<Uint8Array>,
): AsyncGenerator<Frame> {
  const decoder = new TextDecoder();
  let buffered = '';
  for await (const chunk of body) {
    buffered += decoder.decode(chunk, { stream: true });
    for (
      let end = buffered.indexOf('\n');
      end !== -1;
      end = buffered.indexOf('\n')
    ) {
      const line = buffered.slice(0, end);
      buffered = buffered.slice(end + 1);
      if (line.length > 0) yield JSON.parse(line) as Frame;
    }
  }
}

const asError = (error: { name: string; message: string }): Error => {
  const made = new Error(error.message);
  made.name = error.name;
  return made;
};

/**
 * The caller's side of one top-level call: `name(args)` on the entrypoint
 * `entrypoint` of the deployment `fetch` reaches.
 */
export async function serviceRpcCall(
  fetch: (request: Request) => Promise<Response>,
  entrypoint: string,
  name: string,
  args: unknown[] | undefined,
): Promise<unknown> {
  const encoder = new TextEncoder();
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  let ended = false;
  const outgoing = new ReadableStream<Uint8Array>({
    start(controller) {
      writer = controller;
    },
  });
  const pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  let next = 0;
  let broken: unknown;
  const answered = fetch(
    new Request(CHANNEL_URL, {
      method: 'POST',
      headers: {
        [RPC_CHANNEL_HEADER]: entrypoint,
        'content-type': 'application/x-ndjson',
      },
      body: outgoing,
      duplex: 'half',
    } as RequestInit),
  );
  // The callee's frames: each answers one of ours.
  const reading = (async () => {
    const response = await answered;
    if (!response.ok || response.body === null)
      throw new Error(
        `service RPC: the other deployment answered ${response.status} ${await response.text()}`,
      );
    for await (const frame of frames(response.body)) {
      if (!('ok' in frame)) continue;
      const waiting = pending.get(frame.id);
      pending.delete(frame.id);
      if (frame.ok) waiting?.resolve(frame.value);
      else waiting?.reject(asError(frame.error));
    }
    throw new Error('service RPC: the other deployment ended the call');
  })().catch((error: unknown) => {
    broken = error;
    for (const waiting of pending.values()) waiting.reject(error);
    pending.clear();
  });
  void reading;
  const send = (method: string, sent: unknown[]): Promise<unknown> => {
    if (broken !== undefined) return Promise.reject(broken);
    if (ended)
      return Promise.reject(new Error('RPC stub used after being disposed.'));
    const id = next++;
    return new Promise((resolve, reject) => {
      pending.set(id, { resolve, reject });
      writer.enqueue(
        encoder.encode(`${JSON.stringify({ id, method, args: sent })}\n`),
      );
    });
  };
  // What the call hands out keeps the channel: it ends when the call has answered and nothing is held.
  let held = 0;
  let settled = false;
  const end = () => {
    if (ended || !settled || held > 0) return;
    ended = true;
    try {
      writer.close();
    } catch {}
  };
  const hold = () => {
    held++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      held--;
      queueMicrotask(end);
    };
  };
  try {
    return await remoteCall(send, 'rpc', [], name, args, {}, hold);
  } finally {
    settled = true;
    queueMicrotask(end);
  }
}

/**
 * The callee's side: answers a channel's frames with `receiver` (a fresh
 * entrypoint instance), until the caller ends it; then disposes of what
 * the call still kept.
 */
export function serveRpcChannel(
  request: Request,
  receiver: () => object,
): Response {
  const caller = request.headers.get(CALLER_HEADER) ?? '';
  if (!caller.startsWith('deployment:') || request.body === null)
    return new Response('RPC is for service bindings', { status: 403 });
  const bodies = new StreamedBodies();
  const incoming = new IncomingBodies();
  const rpc = new RpcReceiver(bodies, incoming);
  let instance: object | undefined;
  const target = () => {
    instance ??= receiver();
    return instance;
  };
  const methods: Record<string, (...args: never[]) => unknown> = {
    rpc: (name: string, args: string | null) => rpc.call(target(), name, args),
    rpcTarget: (id: string, name: string, args: string | null) =>
      rpc.callTarget(id, name, args),
    rpcDispose: (id: string) => rpc.dispose(id),
    rpcCallbacks: (session: string, waitMs: number) =>
      rpc.callbacks(session, waitMs),
    rpcAnswer: (session: string, seq: number, encoded: string) =>
      rpc.answer(session, seq, encoded),
    readBody: (handle: string, waitMs: number) => bodies.read(handle, waitMs),
    cancelBody: (handle: string) => bodies.cancel(handle),
    writeBody: (handle: string, part: string) => incoming.write(handle, part),
    endBody: (handle: string) => incoming.end(handle),
    abortBody: (handle: string, reason: string) =>
      incoming.abort(handle, reason),
  };
  const encoder = new TextEncoder();
  const body = request.body;
  const response = new ReadableStream<Uint8Array>({
    async start(controller) {
      const answer = (frame: Frame) => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
        } catch {}
      };
      try {
        for await (const frame of frames(body)) {
          if (!('method' in frame)) continue;
          const method = methods[frame.method];
          // Each frame runs beside the others: a long poll does not hold the rest.
          void (async () => {
            try {
              if (method === undefined)
                throw new Error(`no RPC channel method ${frame.method}`);
              const value = await method(...(frame.args as never[]));
              answer({ id: frame.id, ok: true, value: value ?? null });
            } catch (error) {
              answer({
                id: frame.id,
                ok: false,
                error:
                  error instanceof Error
                    ? { name: error.name, message: error.message }
                    : { name: 'Error', message: String(error) },
              });
            }
          })();
        }
      } catch {
      } finally {
        // The caller let go: what the call still kept goes (an RpcTarget's disposer runs).
        rpc.disposeAll();
        try {
          controller.close();
        } catch {}
      }
    },
  });
  return new Response(response, {
    headers: { 'content-type': 'application/x-ndjson' },
  });
}
