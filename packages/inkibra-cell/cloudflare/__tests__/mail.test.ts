// `send_email` on Cell against Cloudflare's binding
// (drills/fixtures/mail/cloudflare.json, recorded by drills/mail-record.ts):
// the same messages refused the same way, and the same messages sent
// through each provider, by the node with the credentials it holds: Amazon
// SES, an SMTP server and Resend (stand-ins for their APIs: SES and Resend
// are not reached from tests).

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Socket } from 'bun';
import { netConnect } from '../outbound-websocket';
import { EmailMessage } from '../modules/email';
import {
  type MailProvider,
  nodeMailProvider,
  sendEmailBinding,
} from '../email';
import { capabilitiesServer } from '../capabilities/handler';
import { type Env, mailCases } from '../../drills/fixtures/mail/cases';
import { fromMime } from '../mail/message';
import type { MailProviderConfig } from '../mail/providers';

const recorded = JSON.parse(
  readFileSync(
    join(import.meta.dir, '../../drills/fixtures/mail/cloudflare.json'),
    'utf8',
  ),
) as Record<
  string,
  { threw?: string; name?: string; message?: string; code?: string | null }
>;

/** A provider that records what reaches it (refusals must not). */
function recording() {
  const sent: Record<string, unknown>[] = [];
  const provider: MailProvider = {
    async send(message) {
      sent.push(message);
      return { messageId: `m${sent.length}` };
    },
  };
  return { sent, provider };
}

/** The recorder's four bindings, over one provider. */
const bindings = (provider: MailProvider): Env => ({
  EMAIL: sendEmailBinding(provider),
  SENDERS: sendEmailBinding(provider, {
    allowed_sender_addresses: ['allowed@cell-conf.invalid'],
  }),
  DESTINATIONS: sendEmailBinding(provider, {
    allowed_destination_addresses: ['ops@inkibra.com'],
  }),
  FIXED: sendEmailBinding(provider, { destination_address: 'ops@inkibra.com' }),
});

// Cases Cloudflare refused for its account's own reasons (an unverified
// recipient, a domain not onboarded): on Cell the provider decides those.
const ACCOUNT_REFUSALS = new Set([
  'noSubject',
  'openNoContent',
  'openRawNoMessageId',
  'openRawNoFrom',
  'rawNoMessageId',
  'rawNoFrom',
  'domainNotOnboarded',
  'rawDomainNotOnboarded',
]);

describe('the binding refuses as Cloudflare’s does', () => {
  const cases = mailCases(EmailMessage as never);
  for (const [name, run] of Object.entries(cases)) {
    if (ACCOUNT_REFUSALS.has(name)) continue;
    test(name, async () => {
      const { sent, provider } = recording();
      const expected = recorded[name]!;
      let thrown:
        | { threw: string; name: string; message: string; code: string | null }
        | undefined;
      try {
        await run(bindings(provider));
      } catch (error) {
        const failure = error as Error & { code?: string };
        thrown = {
          threw: failure.constructor.name,
          name: failure.name,
          message: failure.message,
          code: failure.code ?? null,
        };
      }
      expect(thrown).toEqual(expected as never);
      expect(sent).toEqual([]);
    });
  }

  test('what Cloudflare refused for its account reaches the provider here, checked as far as Cloudflare checks it', async () => {
    const { sent, provider } = recording();
    const env = bindings(provider);
    // No subject is not the binding's to refuse (Cloudflare refused the unverified recipient).
    await env.EMAIL.send({
      from: 'cell-conf@inkibra.com',
      to: 'a@example.com',
      text: 't',
    });
    // A raw message needs From and Message-ID.
    await expect(
      env.EMAIL.send(
        new EmailMessage(
          'cell-conf@inkibra.com',
          'a@example.com',
          'To: a@example.com\r\n\r\nbody',
        ) as never,
      ),
    ).rejects.toMatchObject({ code: 'E_FIELD_MISSING' });
    // A raw message with an empty recipient goes to `destination_address`.
    await env.FIXED.send(
      new EmailMessage(
        'cell-conf@inkibra.com',
        '',
        'From: cell-conf@inkibra.com\r\nMessage-ID: <x@inkibra.com>\r\n\r\nbody',
      ) as never,
    );
    expect(sent.map((message) => message.to)).toEqual([
      'a@example.com',
      'ops@inkibra.com',
    ]);
  });
});

// ---- the same messages through each provider ---------------------------------

const PDF = Buffer.from('%PDF-1.4 cell').toString('base64');
const STRUCTURED = {
  from: { email: 'noreply@cell.example', name: 'Cell Mailer' },
  to: ['alice@example.com', { email: 'bob@example.com', name: 'Bob' }],
  cc: 'carol@example.com',
  bcc: 'dave@example.com',
  replyTo: 'support@cell.example',
  subject: 'Your invoice ✓',
  text: 'Invoice attached.',
  html: '<p>Invoice <b>attached</b>.</p>',
  headers: { 'X-Case-ID': '12345', 'In-Reply-To': '<a@cell.example>' },
  attachments: [
    {
      content: PDF,
      filename: 'invoice.pdf',
      type: 'application/pdf',
      disposition: 'attachment',
    },
    {
      content: new TextEncoder().encode('logo'),
      filename: 'logo.png',
      type: 'image/png',
      disposition: 'inline',
      contentId: 'logo',
    },
  ],
};
const RAW = [
  'From: Cell Mailer <noreply@cell.example>',
  'To: alice@example.com',
  'Subject: Raw hello',
  'Message-ID: <raw-1@cell.example>',
  'MIME-Version: 1.0',
  'Content-Type: text/plain; charset=utf-8',
  '',
  'Hello from a raw message.',
  '.a line that starts with a dot',
].join('\r\n');

/** What a delivered MIME message says, read back. */
function delivered(mime: string, envelope: { from: string; to: string[] }) {
  const mail = fromMime(mime, envelope);
  return {
    from: mail.from,
    to: mail.to.map((entry) => entry.email),
    cc: mail.cc.map((entry) => entry.email),
    bcc: mail.bcc.map((entry) => entry.email),
    replyTo: mail.replyTo?.email,
    subject: mail.subject,
    text: mail.text?.trim(),
    html: mail.html?.trim(),
    headers: mail.headers,
    attachments: mail.attachments.map((attachment) => ({
      ...attachment,
      content: Buffer.from(attachment.content, 'base64').toString(),
    })),
  };
}
const EXPECTED_STRUCTURED = {
  from: { email: 'noreply@cell.example', name: 'Cell Mailer' },
  to: ['alice@example.com', 'bob@example.com'],
  cc: ['carol@example.com'],
  bcc: ['dave@example.com'],
  replyTo: 'support@cell.example',
  subject: 'Your invoice ✓',
  text: 'Invoice attached.',
  html: '<p>Invoice <b>attached</b>.</p>',
  attachments: [
    {
      filename: 'invoice.pdf',
      type: 'application/pdf',
      disposition: 'attachment',
      content: '%PDF-1.4 cell',
    },
    {
      filename: 'logo.png',
      type: 'image/png',
      disposition: 'inline',
      contentId: 'logo',
      content: 'logo',
    },
  ],
};

const servers: { stop(close?: boolean): void }[] = [];
afterAll(() => {
  for (const server of servers) server.stop(true);
});

// SES's API v2, as a stand-in: a signed request, the raw message base64.
const sesSent: {
  from: string;
  destination: Record<string, string[]>;
  mime: string;
}[] = [];
const ses = Bun.serve({
  port: 0,
  async fetch(request) {
    if (
      !request.headers
        .get('authorization')
        ?.startsWith('AWS4-HMAC-SHA256 Credential=AKID/') ||
      !request.headers
        .get('authorization')
        ?.includes('/us-east-1/ses/aws4_request')
    )
      return Response.json(
        { message: 'unsigned' },
        {
          status: 403,
          headers: { 'x-amzn-ErrorType': 'UnrecognizedClientException' },
        },
      );
    const body = (await request.json()) as {
      FromEmailAddress: string;
      Destination: Record<string, string[]>;
      Content: { Raw: { Data: string } };
    };
    if (body.FromEmailAddress === 'unverified@cell.example')
      return Response.json(
        { message: 'Email address is not verified.' },
        { status: 400, headers: { 'x-amzn-ErrorType': 'MessageRejected' } },
      );
    sesSent.push({
      from: body.FromEmailAddress,
      destination: body.Destination,
      mime: Buffer.from(body.Content.Raw.Data, 'base64').toString(),
    });
    return Response.json({ MessageId: `ses-${sesSent.length}` });
  },
});
servers.push(ses);

// Resend's API, as a stand-in.
const resendSent: Record<string, any>[] = [];
const resend = Bun.serve({
  port: 0,
  async fetch(request) {
    if (request.headers.get('authorization') !== 'Bearer re_key')
      return Response.json(
        { name: 'invalid_api_key', message: 'API key is invalid' },
        { status: 403 },
      );
    const body = (await request.json()) as Record<string, any>;
    if (String(body.from).includes('unverified@'))
      return Response.json(
        {
          name: 'validation_error',
          message: 'The cell.example domain is not verified.',
        },
        { status: 403 },
      );
    resendSent.push(body);
    return Response.json({ id: `resend-${resendSent.length}` });
  },
});
servers.push(resend);

// An SMTP server: AUTH PLAIN, one refused recipient, dot-stuffed DATA.
const smtpSent: { from: string; to: string[]; data: string }[] = [];
type Session = {
  buffer: string;
  from: string;
  to: string[];
  data: string[] | undefined;
};
const smtp = Bun.listen<Session>({
  hostname: '127.0.0.1',
  port: 0,
  socket: {
    open(socket: Socket<Session>) {
      socket.data = { buffer: '', from: '', to: [], data: undefined };
      socket.write('220 cell.test ESMTP\r\n');
    },
    data(socket: Socket<Session>, chunk) {
      const session = socket.data;
      session.buffer += chunk.toString();
      for (
        let end = session.buffer.indexOf('\r\n');
        end !== -1;
        end = session.buffer.indexOf('\r\n')
      ) {
        const line = session.buffer.slice(0, end);
        session.buffer = session.buffer.slice(end + 2);
        if (session.data !== undefined) {
          if (line === '.') {
            smtpSent.push({
              from: session.from,
              to: session.to,
              data: session.data
                .map((entry) =>
                  entry.startsWith('..') ? entry.slice(1) : entry,
                )
                .join('\r\n'),
            });
            session.data = undefined;
            socket.write('250 2.0.0 Ok: queued as Q1\r\n');
          } else session.data.push(line);
          continue;
        }
        const [verb] = line.split(' ');
        if (verb === 'EHLO')
          socket.write(
            '250-cell.test\r\n250-AUTH PLAIN LOGIN\r\n250 8BITMIME\r\n',
          );
        else if (verb === 'AUTH')
          socket.write(
            Buffer.from(line.split(' ')[2] ?? '', 'base64').toString() ===
              '\u0000mailer\u0000hunter2'
              ? '235 2.7.0 Authenticated\r\n'
              : '535 5.7.8 Authentication failed\r\n',
          );
        else if (verb === 'MAIL') {
          session.from = /<(.*)>/.exec(line)?.[1] ?? '';
          session.to = [];
          socket.write('250 2.1.0 Ok\r\n');
        } else if (verb === 'RCPT') {
          const to = /<(.*)>/.exec(line)?.[1] ?? '';
          if (to.startsWith('blocked@'))
            socket.write('550 5.1.1 Recipient rejected\r\n');
          else {
            session.to.push(to);
            socket.write('250 2.1.5 Ok\r\n');
          }
        } else if (verb === 'DATA') {
          session.data = [];
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (verb === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else socket.write('502 Command not implemented\r\n');
      }
    },
  },
});
servers.push(smtp);

/**
 * A provider as an app reaches it: the binding hands the message to the
 * node (served here as the node serves its capabilities), which sends with
 * the fleet's provider and the values only it holds.
 */
const onNode = (
  config: MailProviderConfig,
  values: Record<string, string>,
): MailProvider => {
  const served = capabilitiesServer(
    { mail: { providers: { fleet: config } }, values },
    { send: fetch, connect: netConnect },
  );
  const node = Bun.serve({
    port: 0,
    fetch: served.fetch,
    websocket: served.websocket,
  });
  servers.push(node as never);
  return nodeMailProvider((request) => {
    const url = new URL(request.url);
    return fetch(new Request(new URL(url.pathname, node.url), request));
  }, 'fleet');
};

const providers = {
  ses: () =>
    onNode(
      {
        kind: 'ses',
        region: 'us-east-1',
        accessKeyId: 'SES_KEY',
        secretAccessKey: 'SES_SECRET',
        endpoint: ses.url.href,
      },
      { SES_KEY: 'AKID', SES_SECRET: 'secret' },
    ),
  smtp: (password = 'hunter2') =>
    onNode(
      {
        kind: 'smtp',
        host: '127.0.0.1',
        port: smtp.port,
        security: 'none',
        username: 'SMTP_USER',
        password: 'SMTP_PASSWORD',
      },
      { SMTP_USER: 'mailer', SMTP_PASSWORD: password },
    ),
  resend: (key = 're_key') =>
    onNode(
      { kind: 'resend', key: 'RESEND_KEY', baseUrl: resend.url.href },
      { RESEND_KEY: key },
    ),
};

describe('each provider sends the same messages', () => {
  test('SES: the structured message as MIME, Bcc only in the envelope; the raw one as it is', async () => {
    const binding = sendEmailBinding(providers.ses());
    expect(await binding.send(STRUCTURED)).toEqual({ messageId: 'ses-1' });
    const [first] = sesSent;
    expect(first!.destination).toEqual({
      ToAddresses: ['alice@example.com', 'bob@example.com'],
      CcAddresses: ['carol@example.com'],
      BccAddresses: ['dave@example.com'],
    });
    expect(first!.mime).not.toContain('dave@example.com');
    expect(
      delivered(first!.mime, {
        from: first!.from,
        to: [
          ...first!.destination.ToAddresses!,
          ...first!.destination.CcAddresses!,
          ...first!.destination.BccAddresses!,
        ],
      }),
    ).toMatchObject(EXPECTED_STRUCTURED);
    expect(delivered(first!.mime, { from: '', to: [] }).headers).toMatchObject({
      'X-Case-Id': '12345',
      'In-Reply-To': '<a@cell.example>',
    });
    await binding.send(
      new EmailMessage(
        'noreply@cell.example',
        'alice@example.com',
        RAW,
      ) as never,
    );
    expect(sesSent[1]!.mime).toBe(RAW);
    expect(sesSent[1]!.destination).toEqual({
      ToAddresses: ['alice@example.com'],
    });
    await expect(
      binding.send({ ...STRUCTURED, from: 'unverified@cell.example' }),
    ).rejects.toMatchObject({
      code: 'E_DELIVERY_FAILED',
      message: 'SES: Email address is not verified.',
    });
  });

  test('SMTP: AUTH, each recipient, the message dot-stuffed', async () => {
    const binding = sendEmailBinding(providers.smtp());
    const sent = await binding.send(STRUCTURED);
    expect(sent.messageId).toEndWith('@cell.example');
    const [first] = smtpSent;
    expect(first!.from).toBe('noreply@cell.example');
    expect(first!.to).toEqual([
      'alice@example.com',
      'bob@example.com',
      'carol@example.com',
      'dave@example.com',
    ]);
    expect(
      delivered(first!.data, { from: first!.from, to: first!.to }),
    ).toMatchObject(EXPECTED_STRUCTURED);
    expect(
      await binding.send(
        new EmailMessage(
          'noreply@cell.example',
          'alice@example.com',
          RAW,
        ) as never,
      ),
    ).toEqual({ messageId: 'raw-1@cell.example' });
    expect(smtpSent[1]!.data).toBe(RAW);
    await expect(
      binding.send({
        ...STRUCTURED,
        to: 'blocked@example.com',
        cc: undefined,
        bcc: undefined,
      }),
    ).rejects.toMatchObject({ code: 'E_RECIPIENT_NOT_ALLOWED' });
    await expect(
      sendEmailBinding(providers.smtp('wrong')).send(STRUCTURED),
    ).rejects.toMatchObject({ code: 'E_SENDER_NOT_VERIFIED' });
  });

  test('Resend: fields, the raw message read into them', async () => {
    const binding = sendEmailBinding(providers.resend());
    expect(await binding.send(STRUCTURED)).toEqual({ messageId: 'resend-1' });
    expect(resendSent[0]).toEqual({
      from: 'Cell Mailer <noreply@cell.example>',
      to: ['alice@example.com', 'Bob <bob@example.com>'],
      cc: ['carol@example.com'],
      bcc: ['dave@example.com'],
      reply_to: 'support@cell.example',
      subject: 'Your invoice ✓',
      html: '<p>Invoice <b>attached</b>.</p>',
      text: 'Invoice attached.',
      headers: { 'X-Case-ID': '12345', 'In-Reply-To': '<a@cell.example>' },
      attachments: [
        {
          filename: 'invoice.pdf',
          content: PDF,
          content_type: 'application/pdf',
        },
        {
          filename: 'logo.png',
          content: Buffer.from('logo').toString('base64'),
          content_type: 'image/png',
          content_id: 'logo',
        },
      ],
    });
    await binding.send(
      new EmailMessage(
        'noreply@cell.example',
        'alice@example.com',
        RAW,
      ) as never,
    );
    expect(resendSent[1]).toMatchObject({
      from: 'Cell Mailer <noreply@cell.example>',
      to: ['alice@example.com'],
      subject: 'Raw hello',
      text: 'Hello from a raw message.\r\n.a line that starts with a dot',
    });
    await expect(
      sendEmailBinding(providers.resend('nope')).send(STRUCTURED),
    ).rejects.toMatchObject({ code: 'E_SENDER_DOMAIN_NOT_CONFIGURED' });
  });

  test('every provider refuses a sender the binding does not allow, before sending', async () => {
    for (const make of [
      providers.ses,
      () => providers.smtp(),
      () => providers.resend(),
    ]) {
      const before = sesSent.length + smtpSent.length + resendSent.length;
      await expect(
        sendEmailBinding(make(), {
          allowed_sender_addresses: ['other@cell.example'],
        }).send(STRUCTURED),
      ).rejects.toMatchObject({
        code: 'E_SENDER_NOT_VERIFIED',
        message: 'email from noreply@cell.example not allowed',
      });
      expect(sesSent.length + smtpSent.length + resendSent.length).toBe(before);
    }
  });
});
