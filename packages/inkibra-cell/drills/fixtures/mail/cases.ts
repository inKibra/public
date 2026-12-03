// The send_email cases: the same messages through Cloudflare's binding
// (recorder.worker.ts) and Cell's (cloudflare/__tests__/mail.test.ts).

export type Binding = {
  send(message: unknown): Promise<{ messageId: string }>;
};
export type Env = {
  EMAIL: Binding;
  SENDERS: Binding;
  DESTINATIONS: Binding;
  FIXED: Binding;
};

const FROM = 'cell-conf@inkibra.com';
const raw = (headers: string[]) =>
  [...headers, 'Subject: conformance', '', 'body'].join('\r\n');

/** Each case, given the binding's `EmailMessage` class (Cloudflare's, or Cell's). */
export const mailCases = (
  EmailMessage: new (from: string, to: string, raw: string) => unknown,
): Record<string, (env: Env) => Promise<unknown>> => ({
  noRecipient: (env) => env.EMAIL.send({ from: FROM, subject: 's', text: 't' }),
  namelessAddress: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: { email: 'a@example.com' },
      subject: 's',
      text: 't',
    }),
  noFrom: (env) =>
    env.EMAIL.send({ to: 'a@example.com', subject: 's', text: 't' }),
  noSubject: (env) =>
    env.EMAIL.send({ from: FROM, to: 'a@example.com', text: 't' }),
  noContent: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: 'a@example.com',
      subject: 's',
    }),
  badAddress: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: 'not-an-address',
      subject: 's',
      text: 't',
    }),
  tooManyRecipients: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: Array.from({ length: 51 }, (_, i) => `r${i}@example.com`),
      subject: 's',
      text: 't',
    }),
  tooManyAttachments: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: 'a@example.com',
      subject: 's',
      text: 't',
      attachments: Array.from({ length: 33 }, (_, i) => ({
        content: 'aGk=',
        filename: `f${i}.txt`,
        type: 'text/plain',
        disposition: 'attachment',
      })),
    }),
  headerUsesField: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: 'a@example.com',
      subject: 's',
      text: 't',
      headers: { From: 'x@inkibra.com' },
    }),
  senderNotAllowed: (env) =>
    env.SENDERS.send({
      from: 'other@inkibra.com',
      to: 'a@example.com',
      subject: 's',
      text: 't',
    }),
  senderNotAllowedNamed: (env) =>
    env.SENDERS.send({
      from: { email: 'other@inkibra.com', name: 'Other' },
      to: 'a@example.com',
      subject: 's',
      text: 't',
    }),
  recipientNotAllowed: (env) =>
    env.DESTINATIONS.send({
      from: FROM,
      to: 'someone@example.com',
      subject: 's',
      text: 't',
    }),
  recipientNotAllowedCc: (env) =>
    env.DESTINATIONS.send({
      from: FROM,
      to: 'ops@inkibra.com',
      cc: 'someone@example.com',
      subject: 's',
      text: 't',
    }),
  fixedOther: (env) =>
    env.FIXED.send({
      from: FROM,
      to: 'someone@example.com',
      subject: 's',
      text: 't',
    }),
  rawNotAllowed: (env) =>
    env.DESTINATIONS.send(
      new EmailMessage(
        FROM,
        'someone@example.com',
        raw([
          `From: ${FROM}`,
          'To: someone@example.com',
          `Message-ID: <a@inkibra.com>`,
        ]),
      ),
    ),
  rawSenderNotAllowed: (env) =>
    env.SENDERS.send(
      new EmailMessage(
        'other@inkibra.com',
        'a@example.com',
        raw([
          'From: other@inkibra.com',
          'To: a@example.com',
          'Message-ID: <a@inkibra.com>',
        ]),
      ),
    ),
  rawNoMessageId: (env) =>
    env.SENDERS.send(
      new EmailMessage(
        'allowed@cell-conf.invalid',
        'a@example.com',
        raw(['From: allowed@cell-conf.invalid', 'To: a@example.com']),
      ),
    ),
  rawNoFrom: (env) =>
    env.SENDERS.send(
      new EmailMessage(
        'allowed@cell-conf.invalid',
        'a@example.com',
        raw(['To: a@example.com', 'Message-ID: <a@cell-conf.invalid>']),
      ),
    ),
  // Through the unrestricted binding, to an address the account has not verified (so nothing is delivered):
  // which checks come before Cloudflare's own refusal of the recipient.
  openNoContent: (env) =>
    env.EMAIL.send({ from: FROM, to: 'a@example.com', subject: 's' }),
  openTooManyRecipients: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: Array.from({ length: 51 }, (_, i) => `r${i}@example.com`),
      subject: 's',
      text: 't',
    }),
  openTooManyAttachments: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: 'a@example.com',
      subject: 's',
      text: 't',
      attachments: Array.from({ length: 33 }, (_, i) => ({
        content: 'aGk=',
        filename: `f${i}.txt`,
        type: 'text/plain',
        disposition: 'attachment',
      })),
    }),
  openHeaderUsesField: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: 'a@example.com',
      subject: 's',
      text: 't',
      headers: { From: 'x@inkibra.com' },
    }),
  openHeaderNotAllowed: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: 'a@example.com',
      subject: 's',
      text: 't',
      headers: { 'Return-Path': 'x@inkibra.com' },
    }),
  openBadAddress: (env) =>
    env.EMAIL.send({
      from: FROM,
      to: 'not-an-address',
      subject: 's',
      text: 't',
    }),
  openRawNoMessageId: (env) =>
    env.EMAIL.send(
      new EmailMessage(
        FROM,
        'a@example.com',
        raw([`From: ${FROM}`, 'To: a@example.com']),
      ),
    ),
  openRawNoFrom: (env) =>
    env.EMAIL.send(
      new EmailMessage(
        FROM,
        'a@example.com',
        raw(['To: a@example.com', 'Message-ID: <a@inkibra.com>']),
      ),
    ),
  domainNotOnboarded: (env) =>
    env.SENDERS.send({
      from: 'allowed@cell-conf.invalid',
      to: 'a@example.com',
      subject: 's',
      text: 't',
    }),
  rawDomainNotOnboarded: (env) =>
    env.SENDERS.send(
      new EmailMessage(
        'allowed@cell-conf.invalid',
        'a@example.com',
        raw([
          'From: allowed@cell-conf.invalid',
          'To: a@example.com',
          'Message-ID: <a@cell-conf.invalid>',
        ]),
      ),
    ),
});
