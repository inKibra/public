// The `mail` Worker as a Cell deployment: its mailbox is a cell, its mail
// goes out through the Cloudflare bridge, and the bridge delivers inbound
// mail and delivery events to it.

import { config, namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Mailbox } from './mail.worker';

declare const __BRIDGE_URL__: string;

config('MAIL_DOMAIN', { default: 'mail.example.com' });
// The mailbox reaches the bridge and nothing else, and holds the secret the bridge holds too.
const mailboxes = namespace('mailboxes', {
  outbound: { hosts: [new URL(__BRIDGE_URL__).host] },
  callers: ['app'],
  secrets: ['BRIDGE_SECRET'],
  limits: { inFlight: 16 },
});

worker(module, {
  bridge: { secret: 'BRIDGE_SECRET' },
  secrets: ['BRIDGE_SECRET'],
  bindings: {
    MAILBOX: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
    },
    EMAIL: {
      $binding: 'send-email',
      bridge: __BRIDGE_URL__,
      secret: 'BRIDGE_SECRET',
    },
  },
  durableObjects: {
    counter: { class: Mailbox, options: { namespace: mailboxes } },
  },
});
