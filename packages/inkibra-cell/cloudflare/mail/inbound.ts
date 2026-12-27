// Provider-native inbound email webhooks for Cell Workers: runs directly
// inside the Worker's app process (no external bridge Worker or Lambda),
// verifies the provider's signature, fetches the original raw RFC-5322 MIME
// when the webhook carries metadata only, and invokes the Worker's standard
// Cloudflare `email(message, env, ctx)` handler.
//
// Today: Resend (`email.received` Svix webhook -> GET /emails/receiving/:id
// -> raw.download_url). Works identically on AWS, GCP, and bare metal.
//
// The route is open to the internet. Nothing of a request is used before its
// signature was checked, and the webhook only names a message: the message
// itself comes from Resend's API, with the Worker's key. What Resend found
// (SPF, DKIM, DMARC) decides whether the Worker sees it (authentication.ts),
// and goes on top of the message as its receiving server's
// `Authentication-Results`: any other line of that name came with the message.

import { resolve4, resolve6, resolveMx, resolveTxt } from 'node:dns/promises';
import { boundedBytes, MAX_MESSAGE_BYTES } from '../bridge/body';
import { type BridgeHandlers, deliverInboundEmail } from '../bridge/fleet';
import {
  type Authentication,
  dmarcPolicy,
  type MailDns,
  noSuchRecord,
  unauthenticated,
} from './authentication';

export const RESEND_INBOUND_PATH = '/__cell/inbound/resend';
/** A webhook's body: an event's fields, never a message's content. */
const MAX_EVENT_BYTES = 1024 * 1024;

export type ResendInboundOptions = {
  /** Env secret holding Resend's webhook signing secret (`whsec_...`). */
  webhookSecret: string;
  /** Env secret holding Resend's API key (`re_...`, same key as `resendMailProvider`). */
  apiKey: string;
  /**
   * The domain Resend receives mail for (e.g. `inbox.example.com`). Resend
   * names recipients from the message's headers, which its sender writes: the
   * Worker is given the message for this domain's addresses only.
   */
  domain: string;
  /** Override Resend API base URL (default `https://api.resend.com`; used in tests). */
  baseUrl?: string;
  /** Override route path (default `/__cell/inbound/resend`). */
  path?: string;
  /** Injectable fetch (for tests). */
  fetch?: typeof fetch;
  /** Injectable DNS (for tests). */
  dns?: MailDns;
};

export type InboundMailOptions = {
  resend?: ResendInboundOptions;
};

const encoder = new TextEncoder();

const systemDns: MailDns = {
  txt: resolveTxt,
  // (By its records: Bun answers ENOTFOUND for a name without this record as for no such name.)
  async exists(domain) {
    for (const lookup of [resolveMx, resolve4, resolve6, resolveTxt])
      try {
        if ((await lookup(domain)).length > 0) return true;
      } catch (error) {
        if (!noSuchRecord(error)) throw error;
      }
    return false;
  },
};

function decodeSvixSecret(secret: string): Uint8Array<ArrayBuffer> {
  const raw = secret.startsWith('whsec_')
    ? secret.slice('whsec_'.length)
    : secret;
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = '';
  for (let i = 0; i < view.length; i++) binary += String.fromCharCode(view[i]!);
  return btoa(binary);
}

function timingSafeEqual(a: string, b: string): boolean {
  let diff = a.length ^ b.length;
  for (let i = 0; i < a.length; i++)
    diff |= a.charCodeAt(i) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

/** Produce a Svix `svix-signature` header value (`v1,<base64>`) for testing or forwarding. */
export async function signSvixSignature(
  secret: string,
  id: string,
  timestampSec: number,
  body: string,
): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    decodeSvixSecret(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const payload = `${id}.${timestampSec}.${body}`;
  const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(payload));
  return `v1,${toBase64(mac)}`;
}

/**
 * Verify Resend's Svix webhook signature (`svix-id`, `svix-timestamp`,
 * `svix-signature`), tolerating up to `toleranceS` seconds of clock skew and
 * supporting multiple space-separated rotated `v1,<base64>` signatures.
 */
export async function verifySvixSignature(
  secret: string,
  headers: Headers,
  body: string,
  now = Date.now(),
  toleranceS = 300,
): Promise<boolean> {
  const id = headers.get('svix-id');
  const ts = headers.get('svix-timestamp');
  const sigHeader = headers.get('svix-signature');
  if (!secret || !id || !ts || !sigHeader) return false;
  const at = Number(ts);
  if (!Number.isInteger(at) || Math.abs(now / 1000 - at) > toleranceS)
    return false;
  let expected: string;
  try {
    expected = await signSvixSignature(secret, id, at, body);
  } catch {
    return false;
  }
  const expectedSig = expected.slice(3);
  for (const token of sigHeader.trim().split(/\s+/)) {
    const comma = token.indexOf(',');
    if (comma === -1) continue;
    const version = token.slice(0, comma);
    const given = token.slice(comma + 1);
    if (version === 'v1' && timingSafeEqual(expectedSig, given)) return true;
  }
  return false;
}

type ResendWebhookEvent = {
  type?: string;
  data?: { email_id?: string };
};

/** What `GET /emails/receiving/:id` answers, as far as it is read here. */
type ResendReceivedEmail = {
  from?: string;
  to?: readonly string[] | null;
  cc?: readonly string[] | null;
  bcc?: readonly string[] | null;
  /** From the message's `Received` headers: where a forwarded message was sent on to. */
  received_for?: readonly string[] | null;
  /** The receiving server's own results, not the message's; null on a message from before Resend had them. */
  authentication?: Partial<Authentication> | null;
  raw?: { download_url?: string } | null;
};

function bareEmail(address: string): string {
  const angle = /<([^>]+)>/.exec(address);
  return (angle ? angle[1]! : address).trim();
}

/** The addresses at `domain` a message names, each once. */
function recipientsAt(domain: string, received: ResendReceivedEmail): string[] {
  const at = `@${domain.toLowerCase()}`;
  const found = new Map<string, string>();
  for (const list of [
    received.to,
    received.cc,
    received.bcc,
    received.received_for,
  ])
    for (const entry of list ?? []) {
      const address = bareEmail(entry);
      const key = address.toLowerCase();
      if (key.endsWith(at) && !found.has(key)) found.set(key, address);
    }
  return [...found.values()];
}

/** RFC 8601's words for Resend's. */
const RESULTS: Readonly<Record<string, string>> = {
  pass: 'pass',
  fail: 'fail',
  gray: 'none',
};

/** The message with what Resend found as its first `Authentication-Results` line. */
function withResults(
  raw: Uint8Array<ArrayBuffer>,
  results: Authentication,
): Uint8Array<ArrayBuffer> {
  const line = encoder.encode(
    `Authentication-Results: resend.com; ${(['spf', 'dkim', 'dmarc'] as const)
      .map((method) => `${method}=${RESULTS[results[method]] ?? 'temperror'}`)
      .join('; ')}\r\n`,
  );
  const whole = new Uint8Array(line.byteLength + raw.byteLength);
  whole.set(line);
  whole.set(raw, line.byteLength);
  return whole;
}

/**
 * Inbound mail webhook routes for a Cell Worker app process. Returns a
 * `Response` for matched inbound routes, `undefined` for everything else.
 *
 * Resend sends a webhook again until it is answered with a 2xx: what trying
 * again may mend is answered 5xx, and a message that will never be taken 200,
 * with why. A message can arrive twice, as through the bridges.
 */
export function inboundMailRoutes<
  Env extends Readonly<Record<string, unknown>>,
  Context,
>(handlers: BridgeHandlers<Env, Context>, options: InboundMailOptions) {
  const resend = options.resend;
  const resendPath = resend?.path ?? RESEND_INBOUND_PATH;

  return async (
    request: Request,
    env: Env,
    ctx: Context,
  ): Promise<Response | undefined> => {
    if (!resend) return undefined;
    const url = new URL(request.url);
    if (url.pathname !== resendPath) return undefined;
    if (request.method !== 'POST')
      return new Response('Method not allowed', { status: 405 });

    const webhookSecret = env[resend.webhookSecret];
    if (typeof webhookSecret !== 'string' || webhookSecret === '')
      return Response.json(
        {
          error: `Resend inbound webhook secret (${resend.webhookSecret}) is not in this Worker's env`,
        },
        { status: 503 },
      );
    const apiKey = env[resend.apiKey];
    if (typeof apiKey !== 'string' || apiKey === '')
      return Response.json(
        {
          error: `Resend API key (${resend.apiKey}) is not in this Worker's env`,
        },
        { status: 503 },
      );

    const sent = await boundedBytes(request, MAX_EVENT_BYTES);
    if (sent === null)
      return Response.json(
        { error: 'larger than any Resend webhook' },
        { status: 413 },
      );
    const rawBody = new TextDecoder().decode(sent);
    if (!(await verifySvixSignature(webhookSecret, request.headers, rawBody)))
      return Response.json(
        { error: 'Invalid Resend webhook signature' },
        { status: 401 },
      );

    let event: ResendWebhookEvent;
    try {
      event = JSON.parse(rawBody) as ResendWebhookEvent;
    } catch {
      return Response.json(
        { error: 'Invalid JSON webhook body' },
        { status: 400 },
      );
    }

    if (event.type !== 'email.received')
      return Response.json({ ignored: true, type: event.type ?? null });

    const emailId = event.data?.email_id;
    if (!emailId)
      return Response.json(
        { error: 'Resend email.received event is missing data.email_id' },
        { status: 400 },
      );

    const emailHandler = handlers.email;
    if (emailHandler === undefined)
      return Response.json(
        { error: 'this Worker has no email() handler' },
        { status: 501 },
      );

    const send = resend.fetch ?? fetch;
    const baseUrl = (resend.baseUrl ?? 'https://api.resend.com').replace(
      /\/+$/,
      '',
    );
    const receivedResponse = await send(
      // (`cid`: without the inline images, which the raw message has.)
      `${baseUrl}/emails/receiving/${encodeURIComponent(emailId)}?html_format=cid`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${apiKey}` },
      },
    );
    if (!receivedResponse.ok)
      return Response.json(
        {
          error: `Resend GET /emails/receiving/${emailId} failed (${receivedResponse.status})`,
        },
        { status: 502 },
      );
    const received = (await receivedResponse.json()) as ResendReceivedEmail;

    // Resend keeps the message: it is in its dashboard under this id.
    const refuse = (refused: string) => {
      console.warn(`Resend inbound: ${emailId} was refused: ${refused}`);
      return Response.json({ emailId, refused });
    };
    const results: Authentication = {
      spf: received.authentication?.spf ?? 'unknown',
      dkim: received.authentication?.dkim ?? 'unknown',
      dmarc: received.authentication?.dmarc ?? 'unknown',
    };
    let dmarc = results.dmarc;
    if (dmarc === 'fail') {
      // Resend says `fail` whatever the domain asks for, and does not say
      // what that is. One whose policy is `none` asks for nothing.
      const domain = bareEmail(received.from ?? '')
        .split('@')
        .at(-1)!;
      try {
        const policy = await dmarcPolicy(domain, resend.dns ?? systemDns);
        if (policy === null || policy === 'none') dmarc = 'gray';
      } catch (error) {
        console.error(`Resend inbound: ${emailId}: DMARC of ${domain}:`, error);
        return Response.json(
          { error: `the DMARC policy of ${domain} could not be read` },
          { status: 502 },
        );
      }
    }
    const refused = unauthenticated({ ...results, dmarc });
    if (refused !== null) return refuse(refused);
    const recipients = recipientsAt(resend.domain, received);
    if (recipients.length === 0)
      return refuse(`it names no address at ${resend.domain}`);

    // The message as it arrived, or nothing: one put together from Resend's
    // fields would lack its attachments and carry its sender's headers as
    // the receiving server's.
    const downloadUrl = received.raw?.download_url;
    if (!downloadUrl)
      return Response.json(
        { error: `Resend has no raw message for ${emailId} yet` },
        { status: 502 },
      );
    const rawResponse = await send(downloadUrl, { method: 'GET' });
    if (!rawResponse.ok)
      return Response.json(
        {
          error: `Resend raw download failed (${rawResponse.status}) for ${emailId}`,
        },
        { status: 502 },
      );
    const raw = await boundedBytes(rawResponse, MAX_MESSAGE_BYTES);
    if (raw === null)
      return refuse(`it is larger than ${MAX_MESSAGE_BYTES} bytes`);
    const message = withResults(raw, results);

    const from = bareEmail(received.from ?? '');
    const delivered: { to: string; reject: string | null }[] = [];
    const failed: string[] = [];
    for (const to of recipients)
      try {
        const answer = await deliverInboundEmail(
          emailHandler,
          { from, to, raw: message, forwards: false },
          env,
          ctx,
        );
        delivered.push({ to, reject: answer.reject });
      } catch (error) {
        // The other recipients still get theirs.
        console.error(`Resend inbound: ${emailId} for ${to}:`, error);
        failed.push(to);
      }
    return Response.json(
      { emailId, delivered, ...(failed.length === 0 ? {} : { failed }) },
      { status: failed.length === 0 ? 200 : 500 },
    );
  };
}
