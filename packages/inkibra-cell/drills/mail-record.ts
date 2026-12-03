// Records how Cloudflare's `send_email` binding refuses messages:
// deploys fixtures/mail/recorder.worker.ts as `cell-conf-mail` with four
// bindings (unrestricted; `allowed_sender_addresses`;
// `allowed_destination_addresses`; `destination_address`), runs each case
// (none delivers a message), writes fixtures/mail/cloudflare.json and
// deletes the Worker. cloudflare/email.test.ts holds Cell's binding to it.
//
// usage: bun drills/mail-record.ts [--keep]

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { log, ROOT } from './fleet';

const { values } = parseArgs({
  options: { keep: { type: 'boolean', default: false } },
});
const ACCOUNT = '2ed07d2f77ecb2aa43ca99a9c970597c';
const SCRIPT = 'cell-conf-mail';
const FIXTURE = join(ROOT, 'drills/fixtures/mail');
const token = readFileSync(
  `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cf.token`,
  'utf8',
).trim();
const api = (path: string, init?: RequestInit) =>
  fetch(`https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}${path}`, {
    ...init,
    headers: {
      authorization: `Bearer ${token}`,
      ...(init?.headers as Record<string, string>),
    },
  }).then(async (response) => {
    const body = (await response.json()) as {
      success: boolean;
      errors: unknown;
      result: unknown;
    };
    if (!body.success)
      throw new Error(`${path}: ${JSON.stringify(body.errors)}`);
    return body.result;
  });

const built = await Bun.build({
  entrypoints: [join(FIXTURE, 'recorder.worker.ts')],
  target: 'browser',
  format: 'esm',
  external: ['cloudflare:email'],
});
if (!built.success) throw new Error(built.logs.join('\n'));
const form = new FormData();
form.append(
  'metadata',
  JSON.stringify({
    main_module: 'worker.js',
    compatibility_date: '2026-08-27',
    compatibility_flags: ['nodejs_compat'],
    bindings: [
      { type: 'send_email', name: 'EMAIL' },
      {
        type: 'send_email',
        name: 'SENDERS',
        allowed_sender_addresses: ['allowed@cell-conf.invalid'],
      },
      {
        type: 'send_email',
        name: 'DESTINATIONS',
        allowed_destination_addresses: ['ops@inkibra.com'],
      },
      {
        type: 'send_email',
        name: 'FIXED',
        destination_address: 'ops@inkibra.com',
      },
    ],
  }),
);
form.append(
  'worker.js',
  new Blob([await built.outputs[0]!.text()], {
    type: 'application/javascript+module',
  }),
  'worker.js',
);
await api(`/workers/scripts/${SCRIPT}`, { method: 'PUT', body: form });
await api(`/workers/scripts/${SCRIPT}/subdomain`, {
  method: 'POST',
  body: JSON.stringify({ enabled: true }),
  headers: { 'content-type': 'application/json' },
});
const url = `https://${SCRIPT}.inkibra.workers.dev`;
for (let attempt = 0; attempt < 60; attempt++) {
  const response = await fetch(`${url}/run/none`).catch(() => undefined);
  if ((await response?.text()) === 'no such case') break;
  await Bun.sleep(2000);
}
const recorded: Record<string, unknown> = {};
try {
  for (const name of [
    'noRecipient',
    'namelessAddress',
    'noFrom',
    'noSubject',
    'noContent',
    'badAddress',
    'tooManyRecipients',
    'tooManyAttachments',
    'headerUsesField',
    'senderNotAllowed',
    'senderNotAllowedNamed',
    'recipientNotAllowed',
    'recipientNotAllowedCc',
    'fixedOther',
    'rawNotAllowed',
    'rawSenderNotAllowed',
    'rawNoMessageId',
    'rawNoFrom',
    'domainNotOnboarded',
    'rawDomainNotOnboarded',
    'openNoContent',
    'openTooManyRecipients',
    'openTooManyAttachments',
    'openHeaderUsesField',
    'openHeaderNotAllowed',
    'openBadAddress',
    'openRawNoMessageId',
    'openRawNoFrom',
  ]) {
    recorded[name] = await (await fetch(`${url}/run/${name}`)).json();
    log(`${name}: ${JSON.stringify(recorded[name])}`);
  }
  writeFileSync(
    join(FIXTURE, 'cloudflare.json'),
    `${JSON.stringify(recorded, null, 2)}\n`,
  );
} finally {
  if (!values.keep)
    await api(`/workers/scripts/${SCRIPT}`, { method: 'DELETE' }).catch(
      (error) => log(`delete: ${error}`),
    );
}
process.exit(0);
