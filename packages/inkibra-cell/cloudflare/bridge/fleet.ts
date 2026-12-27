// The fleet's side of the bridges (bridge/worker.ts, Cloudflare's, and
// bridge/ses.ts, AWS SES's): a Worker on Cell takes inbound mail and queue
// batches as it does on Cloudflare, in its `email()` and `queue()` handlers.
// The bridge posts them, signed, to the Worker's app process; `bridgeRoutes`
// checks the signature, runs the handler, and answers what it decided.

import { boundedBytes, MAX_BATCH_BYTES, MAX_MESSAGE_BYTES } from './body';
import type { EmailAnswer, QueueAnswer } from './worker';
import { EMAIL_PATH, QUEUE_PATH, SIGNATURE_HEADER, verify } from './signature';

/** An inbound message, as a Worker's `email()` handler receives it. */
export type InboundEmail = {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string): Promise<void>;
  reply(message: unknown): Promise<never>;
};
export type BridgedMessage = {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};
export type BridgedBatch = {
  readonly queue: string;
  readonly messages: readonly BridgedMessage[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
};

export type BridgeHandlers<Env, Context> = {
  email?(message: never, env: Env, ctx: Context): unknown;
  queue?(batch: never, env: Env, ctx: Context): unknown;
};
/** `secret`: the name, in the Worker's env, of the secret the bridge holds too. */
export type BridgeOptions = { secret: string };

/** A message's header block, as `Headers` (folded lines joined). */
function headersOf(raw: Uint8Array): Headers {
  const text = new TextDecoder().decode(raw.subarray(0, 256 * 1024));
  const end = text.search(/\r?\n\r?\n/);
  const headers = new Headers();
  for (const line of (end === -1 ? text : text.slice(0, end))
    .replace(/\r?\n[ \t]+/g, ' ')
    .split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    try {
      headers.append(line.slice(0, colon).trim(), line.slice(colon + 1).trim());
    } catch {
      // A header `Headers` does not take (a name or value outside its grammar) is left out.
    }
  }
  return headers;
}

/** Build a Cloudflare-compatible InboundEmail from raw RFC-5322 bytes and run a Worker's `email()` handler. */
export async function deliverInboundEmail<Env, Context>(
  email: NonNullable<BridgeHandlers<Env, Context>['email']>,
  input: {
    from: string;
    to: string;
    raw: Uint8Array<ArrayBuffer>;
    /** Whether what delivers the message carries out `forward()`: the handler is told when it does not. */
    forwards: boolean;
  },
  env: Env,
  ctx: Context,
): Promise<EmailAnswer> {
  const answer: EmailAnswer = { reject: null, forward: [] };
  const message: InboundEmail = {
    from: input.from,
    to: input.to,
    headers: headersOf(input.raw),
    raw: new Response(input.raw).body as ReadableStream<Uint8Array>,
    rawSize: input.raw.byteLength,
    setReject: (reason) => void (answer.reject = reason),
    forward: async (rcptTo) => {
      if (!input.forwards)
        throw new Error(
          'forward() is not available for this message: send it with the send_email binding',
        );
      answer.forward.push(rcptTo);
    },
    reply: () =>
      Promise.reject(
        new Error(
          'reply() is not available through the bridge: send a message with the send_email binding',
        ),
      ),
  };
  await email(message as never, env, ctx);
  return answer;
}

type Wire = {
  queue: string;
  messages: {
    id: string;
    timestamp: number;
    body: unknown;
    attempts: number;
  }[];
};
type Decision = { ack: boolean; delaySeconds?: number };
const again = (options?: { delaySeconds?: number }): Decision => ({
  ack: false,
  ...(options?.delaySeconds === undefined
    ? {}
    : { delaySeconds: options.delaySeconds }),
});

/**
 * The bridge's requests, for a Worker's app process: a `Response` for a
 * request to one of the bridge's paths, `undefined` for any other.
 */
export function bridgeRoutes<
  Env extends Readonly<Record<string, unknown>>,
  Context,
>(handlers: BridgeHandlers<Env, Context>, options: BridgeOptions) {
  return async (
    request: Request,
    env: Env,
    ctx: Context,
  ): Promise<Response | undefined> => {
    const url = new URL(request.url);
    if (url.pathname !== EMAIL_PATH && url.pathname !== QUEUE_PATH)
      return undefined;
    if (request.method !== 'POST')
      return new Response('Method not allowed', { status: 405 });
    const secret = env[options.secret];
    if (typeof secret !== 'string' || secret === '')
      return Response.json(
        {
          error: `the bridge's secret (${options.secret}) is not in this Worker's env`,
        },
        { status: 503 },
      );
    const signature = request.headers.get(SIGNATURE_HEADER);
    const target = url.pathname + url.search;
    // (A request without a signature is not read at all.)
    const body =
      signature === null
        ? new Uint8Array()
        : await boundedBytes(
            request,
            url.pathname === QUEUE_PATH ? MAX_BATCH_BYTES : MAX_MESSAGE_BYTES,
          );
    if (body === null)
      return Response.json(
        { error: 'larger than anything a bridge carries' },
        { status: 413 },
      );
    if (!(await verify(secret, signature, 'POST', target, body)))
      return Response.json(
        { error: "the request is not signed by this fleet's bridge" },
        { status: 401 },
      );

    if (url.pathname === EMAIL_PATH) {
      const email = handlers.email;
      if (email === undefined)
        return Response.json(
          { error: 'this Worker has no email() handler' },
          { status: 501 },
        );
      const answer = await deliverInboundEmail(
        email,
        {
          from: url.searchParams.get('from') ?? '',
          to: url.searchParams.get('to') ?? '',
          raw: body,
          forwards: true,
        },
        env,
        ctx,
      );
      return Response.json(answer);
    }

    const queue = handlers.queue;
    if (queue === undefined)
      return Response.json(
        { error: 'this Worker has no queue() handler' },
        { status: 501 },
      );
    const wire = JSON.parse(new TextDecoder().decode(body)) as Wire;
    // What the handler decides for each message; undecided ones follow the batch.
    const decided = new Map<string, Decision>();
    let rest: Decision | undefined;
    const batch: BridgedBatch = {
      queue: wire.queue,
      messages: wire.messages.map((message) => ({
        id: message.id,
        timestamp: new Date(message.timestamp),
        body: message.body,
        attempts: message.attempts,
        ack: () => void decided.set(message.id, { ack: true }),
        retry: (retry) => void decided.set(message.id, again(retry)),
      })),
      ackAll: () => void (rest = { ack: true }),
      retryAll: (retry) => void (rest = again(retry)),
    };
    let failed = false;
    try {
      await queue(batch as never, env, ctx);
    } catch (error) {
      // As on Workers: a handler that throws has its undecided messages delivered again.
      console.error(`queue ${wire.queue}:`, error);
      failed = true;
    }
    const answer: QueueAnswer = { acks: [], retries: [] };
    for (const { id } of wire.messages) {
      const decision =
        decided.get(id) ?? (failed ? { ack: false } : (rest ?? { ack: true }));
      if (decision.ack) answer.acks.push(id);
      else
        answer.retries.push({
          id,
          ...(decision.delaySeconds === undefined
            ? {}
            : { delaySeconds: decision.delaySeconds }),
        });
    }
    return Response.json(answer);
  };
}
