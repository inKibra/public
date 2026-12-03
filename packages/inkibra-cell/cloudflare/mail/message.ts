// A `send_email` message as Cloudflare's Email Service takes it
// (developers.cloudflare.com/email-service/api/send-emails/workers-api/),
// checked as Cloudflare checks it, and the RFC 5322 text of it a provider
// that sends MIME needs (SES, SMTP); and the other way, a raw message's
// parts for a provider that takes only fields (Resend).

/**
 * Email Service's errors as the binding throws them (recorded:
 * drills/fixtures/mail/cloudflare.json): a plain `Error` with Cloudflare's
 * `code` (`E_SENDER_NOT_VERIFIED`, ...).
 */
export type EmailSendError = Error & { code: string };
export function EmailSendError(code: string, message: string): EmailSendError {
  return Object.assign(new Error(message), { code });
}

export type Address = { email: string; name?: string };
export type Attachment = {
  filename: string;
  type: string;
  disposition: 'attachment' | 'inline';
  contentId?: string;
  /** Base64 (the wire form). */
  content: string;
};
/** A structured message, normalized: addresses parsed, attachment contents base64. */
export type StructuredMail = {
  kind: 'structured';
  from: Address;
  to: Address[];
  cc: Address[];
  bcc: Address[];
  replyTo?: Address;
  subject: string;
  text?: string;
  html?: string;
  headers: Record<string, string>;
  attachments: Attachment[];
};
/** A raw RFC 5322 message, with its envelope. */
export type RawMail = { kind: 'raw'; from: string; to: string[]; raw: string };
export type Mail = StructuredMail | RawMail;

/** Email Service's limits. */
export const MAX_RECIPIENTS = 50;
export const MAX_ATTACHMENTS = 32;

/** What a binding may send: Wrangler's `send_email` restrictions. */
export type SendRestrictions = {
  destination_address?: string;
  allowed_destination_addresses?: readonly string[];
  allowed_sender_addresses?: readonly string[];
};

const ADDRESS = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+$/;
const invalid = () =>
  EmailSendError(
    'E_VALIDATION_ERROR',
    'Invalid email address: Missing domain or user',
  );

/** `string | { email, name }` as the binding reads it (a TypeError for the wrong shape, as workerd's). */
function addressOf(value: unknown): Address {
  if (value === undefined || value === null)
    throw new TypeError(
      'Cannot initialize EmailAddress with required members from an undefined or null value.',
    );
  if (typeof value === 'string') {
    const named = /^\s*(.*?)\s*<([^>]+)>\s*$/.exec(value);
    return named
      ? { email: named[2]!.trim(), name: named[1]!.replace(/^"|"$/g, '') }
      : { email: value.trim() };
  }
  if (typeof value === 'object') {
    const { email, name } = value as { email?: unknown; name?: unknown };
    if (typeof email !== 'string')
      throw new TypeError(
        "Incorrect type for the 'email' field on 'EmailAddress': the provided value is not of type 'string'.",
      );
    if (typeof name !== 'string')
      throw new TypeError(
        "Incorrect type for the 'name' field on 'EmailAddress': the provided value is not of type 'string'.",
      );
    return { email, name };
  }
  throw new TypeError(
    "Incorrect type for 'EmailAddress': the provided value is not of type 'string or EmailAddress'.",
  );
}
const listOf = (value: unknown): Address[] =>
  value === undefined || value === null
    ? []
    : (Array.isArray(value) ? value : [value]).map(addressOf);

/** A plain address (Resend's and the MIME reader's), checked. */
export function address(value: unknown, _field: string): Address {
  const parsed = addressOf(value);
  if (!ADDRESS.test(parsed.email)) throw invalid();
  return parsed.name ? parsed : { email: parsed.email };
}

/** Headers a raw message's reader leaves to the fields. */
const API_FIELDS = new Set([
  'from',
  'to',
  'cc',
  'bcc',
  'reply-to',
  'subject',
  'content-type',
  'mime-version',
  'message-id',
  'date',
  'content-transfer-encoding',
]);

/** Headers the `headers` field may set: Email Service's allowlist, and `X-` headers. */
const ALLOWED_HEADERS = new Set(
  [
    'In-Reply-To',
    'References',
    'Thread-Index',
    'Thread-Topic',
    'List-Unsubscribe',
    'List-Unsubscribe-Post',
    'List-Id',
    'List-Archive',
    'List-Help',
    'List-Owner',
    'List-Post',
    'List-Subscribe',
    'Precedence',
    'Auto-Submitted',
    'Content-Language',
    'Keywords',
    'Comments',
    'Importance',
    'Priority',
    'Sensitivity',
    'Organization',
    'Require-Recipient-Valid-Since',
    'Expires',
    'Reply-By',
    'Archived-At',
    'OTP-Token',
  ].map((name) => name.toLowerCase()),
);
const MAX_ALLOWLISTED = 20;

const base64Of = (content: unknown): string => {
  if (typeof content === 'string') return content;
  if (content instanceof ArrayBuffer)
    return Buffer.from(content).toString('base64');
  if (ArrayBuffer.isView(content))
    return Buffer.from(
      content.buffer,
      content.byteOffset,
      content.byteLength,
    ).toString('base64');
  throw new TypeError(
    "Incorrect type for the 'content' field on 'EmailAttachment': the provided value is not of type 'string or ArrayBuffer or ArrayBufferView'.",
  );
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/** The binding's own restrictions, as Cloudflare applies them: the sender first, then each recipient. */
export function restrict(
  from: string,
  recipients: readonly string[],
  restrictions: SendRestrictions,
): void {
  const senders = restrictions.allowed_sender_addresses;
  if (senders !== undefined && !senders.some((allowed) => same(allowed, from)))
    throw EmailSendError(
      'E_SENDER_NOT_VERIFIED',
      `email from ${from} not allowed`,
    );
  const allowed =
    restrictions.destination_address !== undefined
      ? [restrictions.destination_address]
      : restrictions.allowed_destination_addresses;
  if (allowed === undefined) return;
  for (const recipient of recipients)
    if (!allowed.some((entry) => same(entry, recipient)))
      throw EmailSendError(
        'E_RECIPIENT_NOT_ALLOWED',
        `email to ${recipient} not allowed`,
      );
}

/**
 * A structured `send()` argument, checked in the order Cloudflare checks
 * it: its shape (TypeError), the addresses, the binding's restrictions,
 * the limits, the custom headers, the content.
 */
export function structured(
  message: Record<string, unknown>,
  restrictions: SendRestrictions = {},
): StructuredMail {
  const to = listOf(message.to);
  const cc = listOf(message.cc);
  const bcc = listOf(message.bcc);
  if (to.length + cc.length + bcc.length === 0)
    throw new TypeError(
      'Email must have at least one recipient in "to", "cc", or "bcc".',
    );
  const from = addressOf(message.from);
  const replyTo =
    message.replyTo === undefined ? undefined : addressOf(message.replyTo);
  const attachments = (
    Array.isArray(message.attachments) ? message.attachments : []
  ) as Record<string, unknown>[];
  for (const entry of [
    from,
    ...to,
    ...cc,
    ...bcc,
    ...(replyTo ? [replyTo] : []),
  ])
    if (!ADDRESS.test(entry.email)) throw invalid();
  const recipients = [...to, ...cc, ...bcc].map((entry) => entry.email);
  restrict(from.email, recipients, restrictions);
  if (recipients.length > MAX_RECIPIENTS)
    throw EmailSendError(
      'E_TOO_MANY_RECIPIENTS',
      `maximum of recipients exceeded (given ${recipients.length} out of ${MAX_RECIPIENTS})`,
    );
  if (attachments.length > MAX_ATTACHMENTS)
    throw EmailSendError(
      'E_TOO_MANY_ATTACHMENTS',
      `maximum of attachments exceeded (given ${attachments.length} out of ${MAX_ATTACHMENTS})`,
    );
  const headers = (message.headers ?? {}) as Record<string, unknown>;
  let allowlisted = 0;
  let size = 0;
  for (const [name, value] of Object.entries(headers)) {
    const custom = /^x-/i.test(name);
    if (!custom && !ALLOWED_HEADERS.has(name.toLowerCase()))
      throw EmailSendError(
        'E_VALIDATION_ERROR',
        `custom header '${name}' is not allowed. Only whitelisted headers and X-* headers are accepted.`,
      );
    if (
      !(custom ? /^X-[A-Za-z0-9\-_]{1,98}$/i : /^[A-Za-z0-9-]{1,100}$/).test(
        name,
      )
    )
      throw EmailSendError(
        'E_HEADER_NAME_INVALID',
        `Header name '${name}' contains invalid characters.`,
      );
    if (typeof value !== 'string' || value === '' || /[\r\n]/.test(value))
      throw EmailSendError(
        'E_HEADER_VALUE_INVALID',
        `Header '${name}' value is invalid.`,
      );
    if (Buffer.byteLength(value) > 2048)
      throw EmailSendError(
        'E_HEADER_VALUE_TOO_LONG',
        `Header '${name}' value exceeds 2048 byte limit.`,
      );
    if (!custom) allowlisted += 1;
    size += Buffer.byteLength(name) + 2 + Buffer.byteLength(value) + 2;
  }
  if (allowlisted > MAX_ALLOWLISTED)
    throw EmailSendError(
      'E_HEADERS_TOO_MANY',
      `${allowlisted} allowlisted headers provided, maximum is ${MAX_ALLOWLISTED}.`,
    );
  if (size > 16 * 1024)
    throw EmailSendError(
      'E_HEADERS_TOO_LARGE',
      `Total custom headers payload (${(size / 1024).toFixed(1)}KB) exceeds 16KB limit.`,
    );
  if (typeof message.text !== 'string' && typeof message.html !== 'string')
    throw EmailSendError(
      'E_VALIDATION_ERROR',
      'Email must have a text or html body.',
    );
  return {
    kind: 'structured',
    from: from.name ? from : { email: from.email },
    to,
    cc,
    bcc,
    ...(replyTo === undefined ? {} : { replyTo }),
    subject: typeof message.subject === 'string' ? message.subject : '',
    ...(typeof message.text === 'string' ? { text: message.text } : {}),
    ...(typeof message.html === 'string' ? { html: message.html } : {}),
    headers: headers as Record<string, string>,
    attachments: attachments.map((attachment) => {
      if (typeof attachment.filename !== 'string')
        throw new TypeError(
          "Incorrect type for the 'filename' field on 'EmailAttachment': the provided value is not of type 'string'.",
        );
      if (typeof attachment.type !== 'string')
        throw new TypeError(
          "Incorrect type for the 'type' field on 'EmailAttachment': the provided value is not of type 'string'.",
        );
      return {
        filename: attachment.filename,
        type: attachment.type,
        disposition:
          attachment.disposition === 'inline' ? 'inline' : 'attachment',
        ...(typeof attachment.contentId === 'string'
          ? { contentId: attachment.contentId }
          : {}),
        content: base64Of(attachment.content),
      };
    }),
  };
}

/** A raw `EmailMessage`, checked: its envelope's addresses, the restrictions (an empty `to` is `destination_address`), From and Message-ID. */
export function raw(
  from: string,
  to: string,
  text: string,
  restrictions: SendRestrictions = {},
): RawMail {
  const recipient =
    to === '' && restrictions.destination_address !== undefined
      ? restrictions.destination_address
      : to;
  if (!ADDRESS.test(from) || !ADDRESS.test(recipient)) throw invalid();
  restrict(from, [recipient], restrictions);
  for (const header of ['From', 'Message-ID'])
    if (rawHeader(text, header) === undefined)
      throw EmailSendError(
        'E_FIELD_MISSING',
        `missing required header: ${header}`,
      );
  return { kind: 'raw', from, to: [recipient], raw: text };
}

/** A raw message's header (unfolded), or undefined. */
export function rawHeader(raw: string, name: string): string | undefined {
  const head = raw.split(/\r?\n\r?\n/, 1)[0] ?? '';
  const unfolded = head.replace(/\r?\n[ \t]+/g, ' ');
  const line = unfolded
    .split(/\r?\n/)
    .find((entry) => entry.toLowerCase().startsWith(`${name.toLowerCase()}:`));
  return line?.slice(name.length + 1).trim();
}

// ---- writing MIME ----------------------------------------------------------

const encodeWord = (text: string) =>
  /^[\x20-\x7e]*$/.test(text)
    ? text
    : `=?UTF-8?B?${Buffer.from(text).toString('base64')}?=`;
const formatAddress = (value: Address) =>
  value.name === undefined || value.name === ''
    ? value.email
    : `${/^[\w ]*$/.test(value.name) ? value.name : `"${encodeWord(value.name).replace(/"/g, '\\"')}"`} <${value.email}>`;
const wrap = (base64: string) => base64.replace(/.{76}/g, '$&\r\n');
const boundary = () => `cell-${crypto.randomUUID()}`;

function textPart(type: string, text: string): string {
  return `Content-Type: ${type}; charset=utf-8\r\nContent-Transfer-Encoding: base64\r\n\r\n${wrap(Buffer.from(text).toString('base64'))}\r\n`;
}

/** The RFC 5322 text of a structured message (Bcc left out of the headers, as a sender leaves it). */
export function toMime(
  mail: StructuredMail,
  messageId: string,
  domain: string,
): string {
  const headers = [
    `From: ${formatAddress(mail.from)}`,
    ...(mail.to.length ? [`To: ${mail.to.map(formatAddress).join(', ')}`] : []),
    ...(mail.cc.length ? [`Cc: ${mail.cc.map(formatAddress).join(', ')}`] : []),
    ...(mail.replyTo ? [`Reply-To: ${formatAddress(mail.replyTo)}`] : []),
    `Subject: ${encodeWord(mail.subject)}`,
    `Date: ${new Date().toUTCString()}`,
    `Message-ID: <${messageId}@${domain}>`,
    'MIME-Version: 1.0',
    ...Object.entries(mail.headers).map(([name, value]) => `${name}: ${value}`),
  ];
  let body: string;
  let type: string;
  const alternatives =
    mail.text !== undefined && mail.html !== undefined
      ? (() => {
          const b = boundary();
          return {
            type: `multipart/alternative; boundary="${b}"`,
            body: `--${b}\r\n${textPart('text/plain', mail.text!)}--${b}\r\n${textPart('text/html', mail.html!)}--${b}--\r\n`,
          };
        })()
      : undefined;
  if (mail.attachments.length === 0) {
    if (alternatives) ({ type, body } = alternatives);
    else {
      const [kind, text] =
        mail.html !== undefined
          ? ['text/html', mail.html]
          : ['text/plain', mail.text ?? ''];
      return `${headers.join('\r\n')}\r\n${textPart(kind, text)}`;
    }
  } else {
    const b = boundary();
    const first = alternatives
      ? `Content-Type: ${alternatives.type}\r\n\r\n${alternatives.body}`
      : textPart(
          mail.html !== undefined ? 'text/html' : 'text/plain',
          mail.html ?? mail.text ?? '',
        );
    const parts = mail.attachments.map(
      (attachment) =>
        `Content-Type: ${attachment.type}; name="${attachment.filename}"\r\nContent-Disposition: ${attachment.disposition}; filename="${attachment.filename}"\r\nContent-Transfer-Encoding: base64\r\n${attachment.contentId ? `Content-ID: <${attachment.contentId}>\r\n` : ''}\r\n${wrap(attachment.content)}\r\n`,
    );
    type = `multipart/mixed; boundary="${b}"`;
    body = `--${b}\r\n${first}${parts.map((part) => `--${b}\r\n${part}`).join('')}--${b}--\r\n`;
  }
  return `${headers.join('\r\n')}\r\nContent-Type: ${type}\r\n\r\n${body}`;
}

// ---- reading MIME ----------------------------------------------------------

type Part = { headers: Record<string, string>; body: string };

function splitPart(text: string): Part {
  const at = text.search(/\r?\n\r?\n/);
  const head = at === -1 ? text : text.slice(0, at);
  const body = at === -1 ? '' : text.slice(at).replace(/^\r?\n\r?\n/, '');
  const headers: Record<string, string> = {};
  for (const line of head.replace(/\r?\n[ \t]+/g, ' ').split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon > 0)
      headers[line.slice(0, colon).trim().toLowerCase()] = line
        .slice(colon + 1)
        .trim();
  }
  return { headers, body };
}

const param = (value: string | undefined, name: string) =>
  value === undefined
    ? undefined
    : new RegExp(`${name}="?([^";]+)"?`, 'i').exec(value)?.[1];

function decodeBody(part: Part): Buffer {
  const encoding = (
    part.headers['content-transfer-encoding'] ?? '7bit'
  ).toLowerCase();
  if (encoding === 'base64')
    return Buffer.from(part.body.replace(/\s+/g, ''), 'base64');
  if (encoding === 'quoted-printable')
    return Buffer.from(
      part.body
        .replace(/=\r?\n/g, '')
        .replace(/=([0-9A-F]{2})/gi, (_, hex: string) =>
          String.fromCharCode(Number.parseInt(hex, 16)),
        ),
      'latin1',
    );
  return Buffer.from(part.body);
}

const decodeWords = (text: string) =>
  text.replace(
    /=\?([^?]+)\?([BQ])\?([^?]*)\?=/gi,
    (_, _charset: string, kind: string, data: string) =>
      kind.toUpperCase() === 'B'
        ? Buffer.from(data, 'base64').toString()
        : Buffer.from(
            data
              .replace(/_/g, ' ')
              .replace(/=([0-9A-F]{2})/gi, (__, hex: string) =>
                String.fromCharCode(Number.parseInt(hex, 16)),
              ),
            'latin1',
          ).toString(),
  );

/** A raw message's fields, text, html and attachments (for a provider that takes no MIME). */
export function fromMime(
  raw: string,
  envelope: { from: string; to: string[] },
): StructuredMail {
  const top = splitPart(raw);
  const mail: StructuredMail = {
    kind: 'structured',
    from: address(decodeWords(top.headers.from ?? envelope.from), 'from'),
    to: (top.headers.to
      ? decodeWords(top.headers.to).split(/,(?=(?:[^"]*"[^"]*")*[^"]*$)/)
      : envelope.to
    ).map((entry) => address(entry, 'to')),
    cc: top.headers.cc
      ? decodeWords(top.headers.cc)
          .split(',')
          .map((entry) => address(entry, 'cc'))
      : [],
    bcc: [],
    ...(top.headers['reply-to']
      ? { replyTo: address(decodeWords(top.headers['reply-to']), 'replyTo') }
      : {}),
    subject: decodeWords(top.headers.subject ?? ''),
    headers: Object.fromEntries(
      Object.entries(top.headers)
        .filter(
          ([name]) =>
            !API_FIELDS.has(name) &&
            !['received', 'return-path', 'dkim-signature'].includes(name),
        )
        .map(([name, value]) => [
          name.replace(/(^|-)\w/g, (c) => c.toUpperCase()),
          value,
        ]),
    ),
    attachments: [],
  };
  // The envelope's recipients are who it goes to (Bcc among them).
  const listed = new Set(
    [...mail.to, ...mail.cc].map((entry) => entry.email.toLowerCase()),
  );
  mail.bcc = envelope.to
    .filter((email) => !listed.has(email.toLowerCase()))
    .map((email) => address(email, 'bcc'));
  if (envelope.to.length > 0) {
    const sent = new Set(envelope.to.map((email) => email.toLowerCase()));
    mail.to = mail.to.filter((entry) => sent.has(entry.email.toLowerCase()));
    mail.cc = mail.cc.filter((entry) => sent.has(entry.email.toLowerCase()));
  }
  const walk = (part: Part) => {
    const type = (part.headers['content-type'] ?? 'text/plain').toLowerCase();
    const split = param(part.headers['content-type'], 'boundary');
    if (type.startsWith('multipart/') && split !== undefined) {
      for (const child of part.body.split(`--${split}`).slice(1)) {
        if (child.startsWith('--')) break;
        walk(splitPart(child.replace(/^\r?\n/, '')));
      }
      return;
    }
    const disposition = part.headers['content-disposition'] ?? '';
    const filename =
      param(disposition, 'filename') ??
      param(part.headers['content-type'], 'name');
    if (filename !== undefined || /^attachment/i.test(disposition)) {
      const id = part.headers['content-id']?.replace(/^<|>$/g, '');
      mail.attachments.push({
        filename: filename ?? 'attachment',
        type: type.split(';')[0]!,
        disposition: /^inline/i.test(disposition) ? 'inline' : 'attachment',
        ...(id ? { contentId: id } : {}),
        content: decodeBody(part).toString('base64'),
      });
    } else if (type.startsWith('text/html'))
      mail.html = (mail.html ?? '') + decodeBody(part).toString();
    else if (type.startsWith('text/'))
      mail.text = (mail.text ?? '') + decodeBody(part).toString();
  };
  walk(top);
  return mail;
}
