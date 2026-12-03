/// <reference path="./cloudflare-email.d.ts" />
// The Cloudflare bridge: one small Worker, in a Cloudflare account, for
// the things only Cloudflare delivers (docs/environments.md, "The
// Cloudflare bridge"). It holds no state and knows nothing of the
// application:
//
//   - **mail out.** A fleet's `send_email` binding posts a message to
//     `/send`; the bridge sends it with its own `send_email` binding and
//     answers what Cloudflare answered.
//   - **mail in.** Email Routing hands a message to `email()`; the bridge
//     posts it, raw, to the fleet Worker's `email()` handler, and does
//     what that handler decided (reject, forward).
//   - **queues.** A Queue the bridge consumes (Email Sending's delivery
//     events, or any other) is posted, batch by batch, to the fleet
//     Worker's `queue()` handler; each message is acknowledged or retried
//     as that handler decided.
//
// Every request either way is signed (signature.ts). Deployed with
// Wrangler (wrangler.example.jsonc): `FLEET_URL` is the fleet deployment's
// public URL (absent for a bridge that only sends mail), `BRIDGE_SECRET`
// the secret the fleet holds too, `EMAIL` the `send_email` binding.
//
// This file imports nothing of Cell but the signature: it is a Worker.

import {
  EMAIL_PATH,
  QUEUE_PATH,
  SEND_PATH,
  SIGNATURE_HEADER,
  sign,
  verify,
} from './signature';

type SendResult = { messageId?: string } | undefined;
export type BridgeEnv = {
  EMAIL?: { send(message: unknown): Promise<SendResult> };
  /** The fleet Worker that takes mail in and queue batches; a bridge that only sends mail has none. */
  FLEET_URL?: string;
  BRIDGE_SECRET: string;
};
type InboundMail = {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  setReject(reason: string): void | Promise<void>;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
};
type QueuedMessage = {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
};
type Batch = {
  readonly queue: string;
  readonly messages: readonly QueuedMessage[];
  retryAll(): void;
};

/** What the fleet's `email()` decided. */
export type EmailAnswer = { reject: string | null; forward: string[] };
/** What the fleet's `queue()` decided: every message is in one list or the other. */
export type QueueAnswer = {
  acks: string[];
  retries: { id: string; delaySeconds?: number }[];
};
/** A message for `/send`: Cloudflare's structured form (attachment contents in base64), or a raw message. */
export type SendRequest =
  | { message: Record<string, unknown> }
  | { raw: { from: string; to: string; raw: string } };

const encoder = new TextEncoder();
const fromBase64 = (text: string): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(atob(text), (c) => c.charCodeAt(0));

/** A signed POST to the fleet. */
async function toFleet(
  env: BridgeEnv,
  target: string,
  body: Uint8Array<ArrayBuffer>,
  contentType: string,
): Promise<Response> {
  if (env.FLEET_URL === undefined || env.FLEET_URL === '')
    throw new Error('this bridge only sends mail: it has no FLEET_URL');
  return fetch(new URL(target, env.FLEET_URL), {
    method: 'POST',
    headers: {
      'content-type': contentType,
      [SIGNATURE_HEADER]: await sign(env.BRIDGE_SECRET, 'POST', target, body),
    },
    body,
  });
}

async function send(env: BridgeEnv, request: SendRequest): Promise<SendResult> {
  if (env.EMAIL === undefined)
    throw new Error('the bridge has no send_email binding (EMAIL)');
  if ('raw' in request) {
    const { EmailMessage } = await import('cloudflare:email');
    return env.EMAIL.send(
      new EmailMessage(request.raw.from, request.raw.to, request.raw.raw),
    );
  }
  const attachments = Array.isArray(request.message.attachments)
    ? (request.message.attachments as Record<string, unknown>[])
    : [];
  return env.EMAIL.send({
    ...request.message,
    ...(attachments.length === 0
      ? {}
      : {
          attachments: attachments.map((attachment) => ({
            ...attachment,
            content: fromBase64(String(attachment.content)),
          })),
        }),
  });
}

export default {
  async fetch(request: Request, env: BridgeEnv): Promise<Response> {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== SEND_PATH)
      return new Response('Not found', { status: 404 });
    const body = new Uint8Array(await request.arrayBuffer());
    if (
      !(await verify(
        env.BRIDGE_SECRET,
        request.headers.get(SIGNATURE_HEADER),
        'POST',
        url.pathname + url.search,
        body,
      ))
    )
      return Response.json(
        { error: "the request is not signed by this bridge's fleet" },
        { status: 401 },
      );
    try {
      const sent = await send(
        env,
        JSON.parse(new TextDecoder().decode(body)) as SendRequest,
      );
      return Response.json({ messageId: sent?.messageId ?? null });
    } catch (error) {
      // Cloudflare refused the message (a sender it does not allow, a bad address): the fleet is told why.
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 422 },
      );
    }
  },

  async email(message: InboundMail, env: BridgeEnv): Promise<void> {
    const raw = new Uint8Array(await new Response(message.raw).arrayBuffer());
    const target = `${EMAIL_PATH}?${new URLSearchParams({ from: message.from, to: message.to })}`;
    const response = await toFleet(env, target, raw, 'message/rfc822');
    // The fleet did not take it: failing here leaves the message with
    // Cloudflare, undelivered, rather than accepted and lost.
    if (!response.ok)
      throw new Error(
        `the fleet answered ${response.status} to an inbound message`,
      );
    const answer = (await response.json()) as EmailAnswer;
    // Awaited: where the message is a stub of another isolate (local
    // development), the call must land before this handler returns.
    if (answer.reject !== null) await message.setReject(answer.reject);
    for (const address of answer.forward) await message.forward(address);
  },

  async queue(batch: Batch, env: BridgeEnv): Promise<void> {
    const body = encoder.encode(
      JSON.stringify({
        queue: batch.queue,
        messages: batch.messages.map((m) => ({
          id: m.id,
          timestamp: m.timestamp.getTime(),
          body: m.body,
          attempts: m.attempts,
        })),
      }),
    );
    const response = await toFleet(
      env,
      QUEUE_PATH,
      body,
      'application/json',
    ).catch(() => undefined);
    // The fleet did not answer: the whole batch comes again.
    if (response === undefined || !response.ok) return batch.retryAll();
    const answer = (await response.json()) as QueueAnswer;
    const retries = new Map(answer.retries.map((retry) => [retry.id, retry]));
    for (const message of batch.messages) {
      const retry = retries.get(message.id);
      if (retry === undefined && answer.acks.includes(message.id))
        message.ack();
      else
        message.retry(
          retry?.delaySeconds === undefined
            ? undefined
            : { delaySeconds: retry.delaySeconds },
        );
    }
  },
};
