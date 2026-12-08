// The `mail` Worker as a Cell deployment: its mailbox is a cell, its mail
// goes out through the fleet's mail (the node sends it to the Cloudflare
// bridge, with the secret the node holds), and the bridge delivers inbound
// mail and delivery events to it, signed with the secret the Worker checks.

import { config, namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Mailbox } from './mail.worker';

config('MAIL_DOMAIN', { default: 'mail.example.com' });
// The mailbox reaches nothing itself: its mail is the fleet's to send.
const mailboxes = namespace('mailboxes', {
  callers: ['app'],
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
    EMAIL: { $binding: 'send-email' },
  },
  durableObjects: {
    counter: { class: Mailbox, options: { namespace: mailboxes } },
  },
});
