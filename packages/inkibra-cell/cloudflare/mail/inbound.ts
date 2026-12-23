// Provider-native inbound email webhooks for Cell Workers: runs directly
// inside the Worker's app process (no external bridge Worker or Lambda),
// verifies the provider's signature, fetches the original raw RFC-5322 MIME
// when the webhook carries metadata only, and invokes the Worker's standard
// Cloudflare `email(message, env, ctx)` handler.
//
// Today: Resend (`email.received` Svix webhook -> GET /emails/receiving/:id
// -> raw.download_url). Works identically on AWS, GCP, and bare metal.

import { type BridgeHandlers, deliverInboundEmail } from '../bridge/fleet';
import { toMime } from './message';

export const RESEND_INBOUND_PATH = '/__cell/inbound/resend';

export type ResendInboundOptions = {
  /** Env secret holding Resend's webhook signing secret (`whsec_...`). */
  webhookSecret: string;
  /** Env secret holding Resend's API key (`re_...`, same key as `resendMailProvider`). */
  apiKey: string;
  /** Override Resend API base URL (default `https://api.resend.com`; used in tests). */
  baseUrl?: string;
  /** Override route path (default `/__cell/inbound/resend`). */
  path?: string;
  /** Injectable fetch (for tests). */
  fetch?: typeof fetch;
};

export type InboundMailOptions = {
  resend?: ResendInboundOptions;
};

const encoder = new TextEncoder();

function decodeSvixSecret(secret: string): Uint8Array<ArrayBuffer> {
  const raw = secret.startsWith('whsec_') ? secret.slice('whsec_'.length) : secret;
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
  data?: {
    email_id?: string;
    from?: string;
    to?: readonly string[];
    subject?: string;
    message_id?: string;
  };
};

type ResendReceivedEmail = {
  id?: string;
  from?: string;
  to?: readonly string[];
  cc?: readonly string[];
  bcc?: readonly string[];
  reply_to?: readonly string[];
  received_for?: readonly string[];
  subject?: string;
  text?: string | null;
  html?: string | null;
  headers?: Readonly<Record<string, string>>;
  message_id?: string;
  raw?: {
    download_url?: string;
    expires_at?: string;
  } | null;
};

function bareEmail(address: string): string {
  const angle = /<([^>]+)>/.exec(address);
  return (angle ? angle[1]! : address).trim();
}

function synthesizeMimeFallback(
  received: ResendReceivedEmail,
  from: string,
  recipients: readonly string[],
): Uint8Array<ArrayBuffer> {
  const fromEmail = bareEmail(from);
  const domain = fromEmail.split('@')[1] ?? 'localhost';
  const id = (received.message_id ?? crypto.randomUUID()).replace(/^<|>$/g, '');
  const mime = toMime(
    {
      kind: 'structured',
      from: { email: fromEmail },
      to: recipients.map((r) => ({ email: bareEmail(r) })),
      cc: (received.cc ?? []).map((r) => ({ email: bareEmail(r) })),
      bcc: (received.bcc ?? []).map((r) => ({ email: bareEmail(r) })),
      subject: received.subject ?? '',
      ...(received.text != null ? { text: received.text } : {}),
      ...(received.html != null ? { html: received.html } : {}),
      headers: received.headers ?? {},
      attachments: [],
    },
    id,
    domain,
  );
  return encoder.encode(mime);
}

/**
 * Inbound mail webhook routes for a Cell Worker app process. Returns a
 * `Response` for matched inbound routes, `undefined` for everything else.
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

    const rawBody = await request.text();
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
      `${baseUrl}/emails/receiving/${encodeURIComponent(emailId)}`,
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

    const from = bareEmail(received.from ?? event.data?.from ?? '');
    const recipients =
      received.to && received.to.length > 0
        ? received.to
        : received.received_for && received.received_for.length > 0
          ? received.received_for
          : (event.data?.to ?? []);

    let rawBytes: Uint8Array<ArrayBuffer>;
    if (received.raw?.download_url) {
      const rawResponse = await send(received.raw.download_url, {
        method: 'GET',
      });
      if (!rawResponse.ok)
        return Response.json(
          {
            error: `Resend raw download failed (${rawResponse.status}) for ${emailId}`,
          },
          { status: 502 },
        );
      rawBytes = new Uint8Array(await rawResponse.arrayBuffer());
    } else {
      rawBytes = synthesizeMimeFallback(received, from, recipients);
    }

    const delivered: {
      to: string;
      reject: string | null;
      forward: string[];
    }[] = [];
    for (const rcpt of recipients) {
      const to = bareEmail(rcpt);
      const answer = await deliverInboundEmail(
        emailHandler,
        { from, to, raw: rawBytes },
        env,
        ctx,
      );
      delivered.push({ to, reject: answer.reject, forward: answer.forward });
    }
    return Response.json({ emailId, delivered });
  };
}
