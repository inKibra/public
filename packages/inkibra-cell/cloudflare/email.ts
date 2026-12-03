// Cloudflare's `send_email` binding as an adapter over a mail provider
// (spike 11). On Cell, sending mail is application code: a provider's API
// called with `fetch`, so each send is an output the gate releases once the
// writes before it are durable. The provider is pluggable (not decided
// yet); `httpMailProvider` posts the message as JSON to an endpoint (the
// spikes' recorded mail service). Inbound mail arrives through the
// provider's webhook at the app process, not through this binding.
//
// `bridgeMailProvider` is the provider a fleet has out of the box: the
// Cloudflare bridge (bridge/worker.ts), which sends with Cloudflare's own
// `send_email` binding, so the sending domain stays where it is set up.

import { SEND_PATH, SIGNATURE_HEADER, sign } from './bridge/signature';
import { raw, type SendRestrictions, structured } from './mail/message';

/** A message as Cloudflare's structured `send()` takes it (attachments base64 on the wire). */
export type OutboundMail = Record<string, unknown>;

export type MailProvider = {
  /** Sends one message; answers the provider's message id. */
  send(message: OutboundMail): Promise<{ messageId: string }>;
};

/**
 * The Cloudflare bridge at `url`, with the secret it and the fleet hold
 * (read when a message is sent). A message Cloudflare refuses fails with
 * its reason.
 */
export function bridgeMailProvider(
  url: string,
  secret: () => unknown,
): MailProvider {
  return {
    async send(message) {
      const key = secret();
      if (typeof key !== 'string' || key === '')
        throw new Error("send_email: the bridge's secret is not in this env");
      const body = new TextEncoder().encode(
        JSON.stringify(
          typeof message.raw === 'string' ? { raw: message } : { message },
        ),
      );
      const response = await fetch(new URL(SEND_PATH, url), {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          [SIGNATURE_HEADER]: await sign(key, 'POST', SEND_PATH, body),
        },
        body,
      });
      const answer = (await response.json().catch(() => null)) as {
        messageId?: string | null;
        error?: string;
      } | null;
      if (!response.ok)
        throw new Error(
          `send_email: the bridge answered ${response.status}: ${answer?.error ?? 'no reason given'}`,
        );
      // (Cloudflare gives a raw message no id: the binding's answer has none either.)
      return { messageId: answer?.messageId ?? '' };
    },
  };
}

/** A provider whose API is one JSON POST (`{ messageId }` back). */
export function httpMailProvider(url: string): MailProvider {
  return {
    async send(message) {
      const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(message),
      });
      if (!response.ok)
        throw new Error(
          `send_email: ${response.status} ${(await response.text()).slice(0, 300)}`,
        );
      const accepted = (await response.json()) as { messageId?: unknown };
      if (typeof accepted.messageId !== 'string')
        throw new Error('send_email: the mail provider returned no messageId');
      return { messageId: accepted.messageId };
    },
  };
}

/**
 * `env.EMAIL.send(...)`: `new EmailMessage(from, to, raw)` or the
 * structured form, checked as Cloudflare checks it (mail/message.ts: the
 * same TypeErrors, then Email Service's `code`d errors, in Cloudflare's
 * order), with the binding's restrictions (`allowed_sender_addresses`,
 * `allowed_destination_addresses`, `destination_address`), then sent by
 * the provider in Cloudflare's wire form.
 */
export function sendEmailBinding(
  provider: MailProvider,
  restrictions: SendRestrictions = {},
) {
  return {
    async send(
      message: Record<string, unknown>,
    ): Promise<{ messageId: string }> {
      if (typeof message !== 'object' || message === null)
        throw new TypeError(
          'send(): expected an EmailMessage or a message object',
        );
      if (message.raw !== undefined) {
        const text = await new Response(message.raw as BodyInit).text();
        const checked = raw(
          String(message.from ?? ''),
          String(message.to ?? ''),
          text,
          restrictions,
        );
        return provider.send({
          from: checked.from,
          to: checked.to[0],
          raw: checked.raw,
        });
      }
      const checked = structured(message, restrictions);
      return provider.send({
        ...message,
        attachments: checked.attachments.map((attachment) => ({
          ...attachment,
        })),
      });
    },
  };
}

/** Spike 8's name for the HTTP provider's binding. */
export const sendEmail = (url: string) =>
  sendEmailBinding(httpMailProvider(url));
