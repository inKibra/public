// A Durable Object's response body as it is written, as on Workers (an event
// stream, a long download), over the Cell's calls: a call is answered whole,
// so a body still being written comes back in parts the caller pulls.
//
// - The object's side (`StreamedBodies`, one per object) answers the fetch
//   with the response's head and what its body already holds. If the body
//   is still being written after IMMEDIATE_MS, its reader is kept under a
//   handle (BODY_HANDLE_HEADER on the answer); otherwise it comes whole, as
//   every body did before.
// - The caller's side (`pulledBody`) is the Response's body: each pull is a
//   call to the object (`readBody`), which answers with what the body has
//   written since, waiting up to PULL_WAIT_MS for more. The caller going
//   away (`cancel`) cancels the object's reader (`cancelBody`); a handle no
//   one pulls for IDLE_MS is cancelled too.
//
// A caller that can pull says so (BODY_STREAM_REQUEST_HEADER); an object
// answers any other caller whole, so releases of either side mix.

import { fromBase64, toBase64, type WireResponse } from '../executor/protocol';

/** On a fetch to an object: this caller pulls a body still being written. */
export const BODY_STREAM_REQUEST_HEADER = 'x-inkibra-cell-body-stream';
/** On an object's answer: the rest of the body follows under this handle. */
export const BODY_HANDLE_HEADER = 'x-inkibra-cell-body';
/**
 * The length the object's response named (`content-length`), on an answer
 * that carries only the body's start: the caller's response names it again
 * (`pulledHeaders`), as the object's did on Workers.
 */
export const BODY_LENGTH_HEADER = 'x-inkibra-cell-body-length';

/** How long a body may take to end before it is pulled rather than sent whole. */
const IMMEDIATE_MS = 5;
/** The longest one pull waits for the body to write more. */
const PULL_WAIT_MS = 25_000;
/** A body no one pulls for this long is cancelled. */
const IDLE_MS = 60_000;

/** One pull's answer: parts written since (base64, in order), and whether the body ended. */
export type PulledBodyParts = {
  readonly parts: readonly string[];
  readonly done: boolean;
  readonly error?: string;
};

type Reader = ReadableStreamDefaultReader<Uint8Array>;
type Read = Awaited<ReturnType<Reader['read']>>;
type Kept = {
  readonly reader: Reader;
  /** A read already asked for and not yet taken. */
  pending: Promise<Read> | undefined;
  idle: ReturnType<typeof setTimeout>;
};

const later = (ms: number) =>
  new Promise<'later'>((done) => setTimeout(() => done('later'), ms));

const concat = (parts: readonly Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** The object's side: its answers, and the bodies its callers are still pulling. */
export class StreamedBodies {
  readonly #kept = new Map<string, Kept>();

  /** The answer to a fetch: whole, or its head and a handle to pull the rest by. */
  async respond(
    response: Response,
    callerPulls: boolean,
  ): Promise<WireResponse> {
    const headers = [...response.headers];
    if (response.body === null)
      return { status: response.status, headers, body: '' };
    const reader: Reader = response.body.getReader();
    const parts: Uint8Array[] = [];
    const until = Date.now() + IMMEDIATE_MS;
    for (;;) {
      const next = reader.read();
      const read = callerPulls
        ? await Promise.race([next, later(Math.max(0, until - Date.now()))])
        : await next;
      if (read === 'later') {
        const handle = crypto.randomUUID();
        this.#keep(handle, reader, next);
        return {
          status: response.status,
          // Its length is not what this answer carries: it travels beside it.
          headers: [
            ...headers.map(([name, value]): [string, string] =>
              name.toLowerCase() === 'content-length'
                ? [BODY_LENGTH_HEADER, value]
                : [name, value],
            ),
            [BODY_HANDLE_HEADER, handle],
          ],
          body: toBase64(concat(parts)),
        };
      }
      if (read.done)
        return {
          status: response.status,
          headers,
          body: toBase64(concat(parts)),
        };
      parts.push(read.value);
    }
  }

  /** What the body has written since the last pull, waiting up to `waitMs` for more. */
  async read(handle: string, waitMs: number): Promise<PulledBodyParts> {
    const kept = this.#kept.get(handle);
    if (kept === undefined)
      return { parts: [], done: true, error: 'the body is gone' };
    clearTimeout(kept.idle);
    kept.idle = this.#idle(handle);
    const parts: string[] = [];
    try {
      let wait = Math.min(Math.max(waitMs, 0), PULL_WAIT_MS);
      for (;;) {
        const next = kept.pending ?? kept.reader.read();
        kept.pending = undefined;
        const read = await Promise.race([next, later(wait)]);
        if (read === 'later') {
          kept.pending = next;
          return { parts, done: false };
        }
        if (read.done) {
          this.#forget(handle);
          return { parts, done: true };
        }
        parts.push(toBase64(read.value));
        // Then whatever is written already, without waiting.
        wait = 0;
      }
    } catch (error) {
      this.#forget(handle);
      return {
        parts,
        done: true,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** The caller went away: the body is cancelled. */
  cancel(handle: string): void {
    const kept = this.#kept.get(handle);
    if (kept === undefined) return;
    this.#forget(handle);
    void kept.reader.cancel().catch(() => {});
  }

  #keep(handle: string, reader: Reader, pending: Promise<Read>): void {
    this.#kept.set(handle, { reader, pending, idle: this.#idle(handle) });
  }

  #idle(handle: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => this.cancel(handle), IDLE_MS);
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  #forget(handle: string): void {
    const kept = this.#kept.get(handle);
    if (kept !== undefined) clearTimeout(kept.idle);
    this.#kept.delete(handle);
  }
}

/** The caller's side: the headers of an answer that names a handle, as its response has them (its length named again). */
export function pulledHeaders(
  headers: readonly (readonly [string, string])[],
): [string, string][] {
  return headers
    .filter(([name]) => name.toLowerCase() !== BODY_HANDLE_HEADER)
    .map(([name, value]): [string, string] =>
      name.toLowerCase() === BODY_LENGTH_HEADER
        ? ['content-length', value]
        : [name, value],
    );
}

/** The caller's side: the body of an answer that names a handle, pulled from the object as it is read. */
export function pulledBody(
  initial: Uint8Array,
  handle: string,
  call: (
    method: 'readBody' | 'cancelBody',
    args: unknown[],
  ) => Promise<unknown>,
): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      if (initial.length > 0) controller.enqueue(initial);
    },
    async pull(controller) {
      const pulled = (await call('readBody', [
        handle,
        PULL_WAIT_MS,
      ])) as PulledBodyParts;
      for (const part of pulled.parts) controller.enqueue(fromBase64(part));
      if (pulled.error !== undefined)
        controller.error(new Error(`Durable Object body: ${pulled.error}`));
      else if (pulled.done) controller.close();
    },
    cancel() {
      void call('cancelBody', [handle]).catch(() => {});
    },
  });
}

// ---- Request bodies ------------------------------------------------------------
//
// A request's body the caller is still sending reaches the object the
// other way about: the fetch names a handle (REQUEST_BODY_HEADER) and
// carries no body; the caller pushes the body with `writeBody` calls, in
// order, each awaited (what it held first included), and `endBody` (or
// `abortBody`). The object's Request has a body that fills as they arrive.
// The fetch and the first write may reach the object in either order.

/** On a fetch to an object: the rest of its body follows under this handle. */
export const REQUEST_BODY_HEADER = 'x-inkibra-cell-request-body';

type Incoming = {
  readonly stream: ReadableStream<Uint8Array>;
  readonly controller: ReadableStreamDefaultController<Uint8Array>;
  idle: ReturnType<typeof setTimeout>;
};

/** The object's side: request bodies its callers are still sending. */
export class IncomingBodies {
  readonly #incoming = new Map<string, Incoming>();

  /** The body of a fetch that names `handle`. */
  body(handle: string): ReadableStream<Uint8Array> {
    return this.#take(handle).stream;
  }

  write(handle: string, part: string): void {
    this.#take(handle).controller.enqueue(fromBase64(part));
  }

  end(handle: string): void {
    const incoming = this.#incoming.get(handle);
    if (incoming === undefined) return;
    this.#forget(handle);
    incoming.controller.close();
  }

  abort(handle: string, reason: string): void {
    const incoming = this.#incoming.get(handle);
    if (incoming === undefined) return;
    this.#forget(handle);
    incoming.controller.error(new Error(`request body: ${reason}`));
  }

  /** The handle's body, made by whichever arrives first: the fetch or a write. */
  #take(handle: string): Incoming {
    const known = this.#incoming.get(handle);
    if (known !== undefined) {
      clearTimeout(known.idle);
      known.idle = this.#idle(handle);
      return known;
    }
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        controller = c;
      },
    });
    const incoming = { stream, controller, idle: this.#idle(handle) };
    this.#incoming.set(handle, incoming);
    return incoming;
  }

  #idle(handle: string): ReturnType<typeof setTimeout> {
    const timer = setTimeout(
      () => this.abort(handle, 'the caller stopped sending'),
      IDLE_MS,
    );
    (timer as { unref?: () => void }).unref?.();
    return timer;
  }

  #forget(handle: string): void {
    const incoming = this.#incoming.get(handle);
    if (incoming !== undefined) clearTimeout(incoming.idle);
    this.#incoming.delete(handle);
  }
}

/**
 * The caller's side: a request body, read for IMMEDIATE_MS; whole if it
 * ended by then, otherwise a handle and a `send` that pushes all of it to
 * the object (to run beside the fetch).
 */
export async function outgoingBody(body: ReadableStream<Uint8Array>): Promise<
  | { readonly type: 'whole'; readonly bytes: Uint8Array }
  | {
      readonly type: 'streaming';
      readonly handle: string;
      readonly send: (
        call: (
          method: 'writeBody' | 'endBody' | 'abortBody',
          args: unknown[],
        ) => Promise<unknown>,
      ) => Promise<void>;
    }
> {
  const reader: Reader = body.getReader();
  const parts: Uint8Array[] = [];
  const until = Date.now() + IMMEDIATE_MS;
  for (;;) {
    const next = reader.read();
    const read = await Promise.race([
      next,
      later(Math.max(0, until - Date.now())),
    ]);
    if (read === 'later') {
      const handle = crypto.randomUUID();
      const held = concat(parts);
      return {
        type: 'streaming',
        handle,
        send: async (call) => {
          try {
            if (held.length > 0)
              await call('writeBody', [handle, toBase64(held)]);
            let pending: Promise<Read> | undefined = next;
            for (;;) {
              const part = await (pending ?? reader.read());
              pending = undefined;
              if (part.done) break;
              await call('writeBody', [handle, toBase64(part.value)]);
            }
            await call('endBody', [handle]);
          } catch (error) {
            await call('abortBody', [
              handle,
              error instanceof Error ? error.message : String(error),
            ]).catch(() => {});
          }
        },
      };
    }
    if (read.done) return { type: 'whole', bytes: concat(parts) };
    parts.push(read.value);
  }
}
