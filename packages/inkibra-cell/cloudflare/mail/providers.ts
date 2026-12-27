// `send_email` providers beyond the bridge and the plain HTTP one
// (../email.ts): Amazon SES (API v2, SigV4), any SMTP server, and Resend.
// Each takes the binding's message in Cloudflare's wire form (structured,
// attachment contents base64; or raw, `{ from, to, raw }`), sends it, and
// answers its provider's message id; its refusals are Email Service's
// errors (`EmailSendError` with Cloudflare's `code`).

import { signHeaders } from '../ai/aws';
import type {
  CellSocket,
  SocketAddress,
  SocketOptions,
} from '../../cell/sockets';
import {
  bridgeMailProvider,
  httpMailProvider,
  type MailProvider,
  type OutboundMail,
} from '../email';
import {
  EmailSendError,
  fromMime,
  type Mail,
  rawHeader,
  structured,
  toMime,
} from './message';

/** The binding's wire message, normalized again (it was checked when sent). */
export function mailOf(message: OutboundMail): Mail {
  if (typeof message.raw === 'string')
    return {
      kind: 'raw',
      from: String(message.from),
      to: (Array.isArray(message.to) ? message.to : [message.to]).map(String),
      raw: message.raw,
    };
  return structured(message);
}

const domainOf = (email: string) => email.split('@')[1] ?? 'localhost';

// ---- Amazon SES ------------------------------------------------------------

export type SesConfig = {
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  /** SES's endpoint (a stand-in in tests). */
  endpoint?: string;
  /** A configuration set every message is sent with. */
  configurationSet?: string;
};

/** SES's error types as Email Service's codes. */
const SES_ERRORS: Record<string, string> = {
  MessageRejected: 'E_DELIVERY_FAILED',
  MailFromDomainNotVerifiedException: 'E_SENDER_DOMAIN_NOT_AVAILABLE',
  NotFoundException: 'E_SENDER_DOMAIN_NOT_CONFIGURED',
  AccountSuspendedException: 'E_ACCOUNT_SUSPENDED',
  SendingPausedException: 'E_ACCOUNT_SUSPENDED',
  TooManyRequestsException: 'E_RATE_LIMIT_EXCEEDED',
  LimitExceededException: 'E_DAILY_LIMIT_EXCEEDED',
  BadRequestException: 'E_VALIDATION_ERROR',
};

/** Sends one MIME message through SES's API v2, as it is: its id there, if SES names one. */
export async function sendThroughSes(
  settings: SesConfig,
  message: {
    from: string;
    destination: Record<string, string[]>;
    mime: string | Uint8Array;
  },
  send: typeof fetch = fetch,
): Promise<string | undefined> {
  const body = JSON.stringify({
    FromEmailAddress: message.from,
    Destination: message.destination,
    Content: { Raw: { Data: Buffer.from(message.mime).toString('base64') } },
    ...(settings.configurationSet
      ? { ConfigurationSetName: settings.configurationSet }
      : {}),
  });
  const url = new URL(
    `${(settings.endpoint ?? `https://email.${settings.region}.amazonaws.com`).replace(/\/+$/, '')}/v2/email/outbound-emails`,
  );
  const headers = signHeaders(
    {
      accessKeyId: settings.accessKeyId,
      secretAccessKey: settings.secretAccessKey,
      ...(settings.sessionToken ? { sessionToken: settings.sessionToken } : {}),
    },
    settings.region,
    'ses',
    'POST',
    url,
    { 'content-type': 'application/json' },
    body,
  );
  delete headers.host;
  const response = await send(url, { method: 'POST', headers, body });
  const answer = (await response.json().catch(() => ({}))) as {
    MessageId?: string;
    message?: string;
    Message?: string;
  };
  if (!response.ok) {
    const type =
      (response.headers.get('x-amzn-errortype') ?? '').split(':')[0] ?? '';
    throw EmailSendError(
      SES_ERRORS[type] ??
        (response.status >= 500
          ? 'E_INTERNAL_SERVER_ERROR'
          : 'E_DELIVERY_FAILED'),
      `SES: ${answer.message ?? answer.Message ?? type ?? response.status}`,
    );
  }
  return answer.MessageId;
}

export function sesMailProvider(
  config: () => SesConfig,
  send: typeof fetch = fetch,
): MailProvider {
  return {
    async send(message) {
      const settings = config();
      const mail = mailOf(message);
      const messageId = `${crypto.randomUUID()}`;
      const sent = await sendThroughSes(
        settings,
        mail.kind === 'raw'
          ? {
              from: mail.from,
              destination: { ToAddresses: mail.to },
              mime: mail.raw,
            }
          : {
              from: mail.from.email,
              destination: {
                ToAddresses: mail.to.map((entry) => entry.email),
                CcAddresses: mail.cc.map((entry) => entry.email),
                BccAddresses: mail.bcc.map((entry) => entry.email),
              },
              mime: toMime(mail, messageId, domainOf(mail.from.email)),
            },
        send,
      );
      return { messageId: sent ?? messageId };
    },
  };
}

// ---- SMTP --------------------------------------------------------------------

export type SmtpConfig = {
  host: string;
  port: number;
  /** `tls`: TLS from the start (465); `starttls`: upgraded after EHLO (587); `none`: plain (a local relay). */
  security: 'tls' | 'starttls' | 'none';
  username?: string;
  password?: string;
  /** The name this sender gives in EHLO. */
  helo?: string;
};

type Connect = (address: SocketAddress, options?: SocketOptions) => CellSocket;

/** One SMTP conversation over a socket: replies read line by line. */
class SmtpSession {
  #socket: CellSocket;
  #reader: ReadableStreamDefaultReader<Uint8Array>;
  #writer: WritableStreamDefaultWriter<Uint8Array>;
  #buffer = '';
  constructor(socket: CellSocket) {
    this.#socket = socket;
    this.#reader = socket.readable.getReader();
    this.#writer = socket.writable.getWriter();
  }

  async reply(): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    for (;;) {
      const end = this.#buffer.indexOf('\r\n');
      if (end === -1) {
        const read = await this.#reader.read();
        if (read.done)
          throw EmailSendError(
            'E_DELIVERY_FAILED',
            'SMTP: the server closed the connection',
          );
        this.#buffer += new TextDecoder().decode(read.value);
        continue;
      }
      const line = this.#buffer.slice(0, end);
      this.#buffer = this.#buffer.slice(end + 2);
      lines.push(line);
      if (line[3] !== '-')
        return {
          code: Number(line.slice(0, 3)),
          text: lines.map((entry) => entry.slice(4)).join('\n'),
        };
    }
  }

  async command(
    line: string,
    expect: number[],
  ): Promise<{ code: number; text: string }> {
    await this.#writer.write(new TextEncoder().encode(`${line}\r\n`));
    const answer = await this.reply();
    if (!expect.includes(answer.code))
      throw smtpError(answer, line.split(' ')[0] ?? line);
    return answer;
  }

  async data(text: string): Promise<{ code: number; text: string }> {
    // Dot-stuffing: a line that starts with a dot gets another.
    const body = text.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    await this.#writer.write(
      new TextEncoder().encode(
        `${body}${body.endsWith('\r\n') ? '' : '\r\n'}.\r\n`,
      ),
    );
    const answer = await this.reply();
    if (answer.code !== 250) throw smtpError(answer, 'DATA');
    return answer;
  }

  /** STARTTLS: the same connection, TLS from here on. */
  upgrade(host: string): void {
    this.#reader.releaseLock();
    this.#writer.releaseLock();
    this.#socket = this.#socket.startTls({ expectedServerHostname: host });
    this.#reader = this.#socket.readable.getReader();
    this.#writer = this.#socket.writable.getWriter();
  }

  async close(): Promise<void> {
    await this.#writer
      .write(new TextEncoder().encode('QUIT\r\n'))
      .catch(() => {});
    await this.#socket.close().catch(() => {});
  }
}

/** An SMTP reply as Email Service's error. */
function smtpError(
  answer: { code: number; text: string },
  step: string,
): EmailSendError {
  const code =
    answer.code === 535 || answer.code === 530
      ? 'E_SENDER_NOT_VERIFIED'
      : answer.code === 552
        ? 'E_CONTENT_TOO_LARGE'
        : answer.code === 421 || answer.code === 451 || answer.code === 452
          ? 'E_RATE_LIMIT_EXCEEDED'
          : step === 'RCPT'
            ? 'E_RECIPIENT_NOT_ALLOWED'
            : step === 'MAIL'
              ? 'E_SENDER_NOT_VERIFIED'
              : 'E_DELIVERY_FAILED';
  return EmailSendError(code, `SMTP ${step}: ${answer.code} ${answer.text}`);
}

export function smtpMailProvider(
  config: () => SmtpConfig,
  connect: Connect,
): MailProvider {
  return {
    async send(message) {
      const settings = config();
      const mail = mailOf(message);
      const messageId = crypto.randomUUID();
      const from = mail.kind === 'raw' ? mail.from : mail.from.email;
      const recipients =
        mail.kind === 'raw'
          ? mail.to
          : [...mail.to, ...mail.cc, ...mail.bcc].map((entry) => entry.email);
      const text =
        mail.kind === 'raw'
          ? mail.raw
          : toMime(mail, messageId, domainOf(from));
      const session = new SmtpSession(
        connect(
          { hostname: settings.host, port: settings.port },
          {
            secureTransport:
              settings.security === 'tls'
                ? 'on'
                : settings.security === 'starttls'
                  ? 'starttls'
                  : 'off',
          },
        ),
      );
      try {
        const greeting = await session.reply();
        if (greeting.code !== 220) throw smtpError(greeting, 'CONNECT');
        const helo = `EHLO ${settings.helo ?? domainOf(from)}`;
        let hello = await session.command(helo, [250]);
        if (settings.security === 'starttls') {
          await session.command('STARTTLS', [220]);
          session.upgrade(settings.host);
          hello = await session.command(helo, [250]);
        }
        if (
          settings.username !== undefined &&
          settings.password !== undefined
        ) {
          if (/AUTH[ =][^\n]*PLAIN/i.test(hello.text))
            await session.command(
              `AUTH PLAIN ${Buffer.from(`\u0000${settings.username}\u0000${settings.password}`).toString('base64')}`,
              [235],
            );
          else {
            await session.command('AUTH LOGIN', [334]);
            await session.command(
              Buffer.from(settings.username).toString('base64'),
              [334],
            );
            await session.command(
              Buffer.from(settings.password).toString('base64'),
              [235],
            );
          }
        }
        await session.command(`MAIL FROM:<${from}>`, [250]);
        for (const recipient of recipients)
          await session.command(`RCPT TO:<${recipient}>`, [250, 251]);
        await session.command('DATA', [354]);
        const accepted = await session.data(text);
        // The id the message carries (a raw message's own), else the server's queue id.
        const own =
          mail.kind === 'raw'
            ? rawHeader(mail.raw, 'Message-ID')?.replace(/^<|>$/g, '')
            : `${messageId}@${domainOf(from)}`;
        return { messageId: own ?? accepted.text };
      } finally {
        await session.close();
      }
    },
  };
}

// ---- Resend ------------------------------------------------------------------

export type ResendConfig = { key: string; baseUrl?: string };

const RESEND_ERRORS: Record<string, string> = {
  validation_error: 'E_VALIDATION_ERROR',
  missing_required_field: 'E_VALIDATION_ERROR',
  invalid_from_address: 'E_VALIDATION_ERROR',
  invalid_attachment: 'E_VALIDATION_ERROR',
  rate_limit_exceeded: 'E_RATE_LIMIT_EXCEEDED',
  daily_quota_exceeded: 'E_DAILY_LIMIT_EXCEEDED',
  monthly_quota_exceeded: 'E_DAILY_LIMIT_EXCEEDED',
  invalid_api_key: 'E_SENDER_DOMAIN_NOT_CONFIGURED',
  restricted_api_key: 'E_SENDER_DOMAIN_NOT_CONFIGURED',
  security_error: 'E_SENDER_DOMAIN_NOT_AVAILABLE',
  application_error: 'E_INTERNAL_SERVER_ERROR',
  internal_server_error: 'E_INTERNAL_SERVER_ERROR',
};

const formatted = (entry: { email: string; name?: string }) =>
  entry.name ? `${entry.name} <${entry.email}>` : entry.email;

/** Resend's API takes fields, not MIME: a raw message is read into them (mail/message.ts `fromMime`). */
export function resendMailProvider(
  config: () => ResendConfig,
  send: typeof fetch = fetch,
): MailProvider {
  return {
    async send(message) {
      const settings = config();
      const parsed = mailOf(message);
      const mail =
        parsed.kind === 'raw'
          ? fromMime(parsed.raw, { from: parsed.from, to: parsed.to })
          : parsed;
      const response = await send(
        `${(settings.baseUrl ?? 'https://api.resend.com').replace(/\/+$/, '')}/emails`,
        {
          method: 'POST',
          headers: {
            authorization: `Bearer ${settings.key}`,
            'content-type': 'application/json',
          },
          body: JSON.stringify({
            from: formatted(mail.from),
            to: mail.to.map(formatted),
            ...(mail.cc.length ? { cc: mail.cc.map(formatted) } : {}),
            ...(mail.bcc.length ? { bcc: mail.bcc.map(formatted) } : {}),
            ...(mail.replyTo ? { reply_to: formatted(mail.replyTo) } : {}),
            subject: mail.subject,
            ...(mail.html !== undefined ? { html: mail.html } : {}),
            ...(mail.text !== undefined ? { text: mail.text } : {}),
            ...(Object.keys(mail.headers).length
              ? { headers: mail.headers }
              : {}),
            ...(mail.attachments.length
              ? {
                  attachments: mail.attachments.map((attachment) => ({
                    filename: attachment.filename,
                    content: attachment.content,
                    content_type: attachment.type,
                    ...(attachment.contentId
                      ? { content_id: attachment.contentId }
                      : {}),
                  })),
                }
              : {}),
          }),
        },
      );
      const answer = (await response.json().catch(() => ({}))) as {
        id?: string;
        name?: string;
        message?: string;
      };
      if (!response.ok || answer.id === undefined)
        throw EmailSendError(
          RESEND_ERRORS[answer.name ?? ''] ??
            (response.status >= 500
              ? 'E_INTERNAL_SERVER_ERROR'
              : 'E_DELIVERY_FAILED'),
          `Resend: ${answer.message ?? response.status}`,
        );
      return { messageId: answer.id };
    },
  };
}

// ---- The fleet's providers ---------------------------------------------------

/** Where a provider's credential is: a name, the node's value of it. */
type SecretName = string;

/**
 * A mail provider as the fleet declares it (its capabilities' `mail`): the
 * node sends with it, with the credentials it holds; an app's binding
 * names the provider, never its settings.
 */
export type MailProviderConfig =
  | { kind: 'bridge'; url: string; secret: SecretName }
  | {
      kind: 'ses';
      region: string;
      accessKeyId: SecretName;
      secretAccessKey: SecretName;
      sessionToken?: SecretName;
      endpoint?: string;
      configurationSet?: string;
    }
  | {
      kind: 'smtp';
      host: string;
      port?: number;
      security?: SmtpConfig['security'];
      username?: SecretName;
      password?: SecretName;
      helo?: string;
    }
  | { kind: 'resend'; key: SecretName; baseUrl?: string }
  | { kind: 'http'; url: string };

/** The fleet's mail: its providers by name, and the one a binding that names none sends with. */
export type MailSpec = {
  providers: Readonly<Record<string, MailProviderConfig>>;
  default?: string;
};

/** A provider from its configuration; `secret` answers the node's value of a name, read when a message is sent. */
export function mailProvider(
  config: MailProviderConfig,
  secret: (name: SecretName) => string,
  connect: Connect,
  send: typeof fetch = fetch,
): MailProvider {
  switch (config.kind) {
    case 'bridge':
      return bridgeMailProvider(config.url, () => secret(config.secret));
    case 'ses':
      return sesMailProvider(
        () => ({
          region: config.region,
          accessKeyId: secret(config.accessKeyId),
          secretAccessKey: secret(config.secretAccessKey),
          ...(config.sessionToken === undefined
            ? {}
            : { sessionToken: secret(config.sessionToken) }),
          ...(config.endpoint === undefined
            ? {}
            : { endpoint: config.endpoint }),
          ...(config.configurationSet === undefined
            ? {}
            : { configurationSet: config.configurationSet }),
        }),
        send,
      );
    case 'smtp':
      return smtpMailProvider(
        () => ({
          host: config.host,
          port: config.port ?? 587,
          security: config.security ?? 'starttls',
          ...(config.username === undefined
            ? {}
            : { username: secret(config.username) }),
          ...(config.password === undefined
            ? {}
            : { password: secret(config.password) }),
          ...(config.helo === undefined ? {} : { helo: config.helo }),
        }),
        connect,
      );
    case 'resend':
      return resendMailProvider(
        () => ({
          key: secret(config.key),
          ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
        }),
        send,
      );
    case 'http':
      return httpMailProvider(config.url);
  }
}
