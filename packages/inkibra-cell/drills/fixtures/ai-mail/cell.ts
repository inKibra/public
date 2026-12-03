// The AI and mail Worker as a Cell deployment: its providers are the
// drill's stand-ins (`bun build --define`), their credentials the
// environment's secrets, their hosts its outbound hosts.

import { namespace } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import module, * as exports from './worker';

declare const __CLOUDFLARE_API__: string;
declare const __SMTP_PORT__: number;

const hosts = [new URL(__CLOUDFLARE_API__).host, `127.0.0.1:${__SMTP_PORT__}`];
const assistants = namespace('assistants', {
  outbound: { hosts },
  callers: ['app'],
  secrets: ['CF_AI_TOKEN', 'SMTP_USER', 'SMTP_PASSWORD'],
});

worker(module, {
  exports,
  secrets: ['CF_AI_TOKEN', 'SMTP_USER', 'SMTP_PASSWORD'],
  outbound: { hosts },
  bindings: {
    AI: {
      $binding: 'ai',
      providers: {
        cloudflare: {
          kind: 'cloudflare',
          accountId: 'acct',
          token: 'CF_AI_TOKEN',
          baseUrl: `${__CLOUDFLARE_API__}/client/v4`,
        },
      },
    },
    EMAIL: {
      $binding: 'send-email',
      provider: 'smtp',
      host: '127.0.0.1',
      port: __SMTP_PORT__,
      security: 'none',
      username: 'SMTP_USER',
      password: 'SMTP_PASSWORD',
    },
    RESTRICTED: {
      $binding: 'send-email',
      provider: 'smtp',
      host: '127.0.0.1',
      port: __SMTP_PORT__,
      security: 'none',
      allowed_sender_addresses: ['ops@cell.example'],
    },
    ASSISTANT: {
      $binding: 'durable-object-namespace',
      cell: 'assistant',
      prefix: '',
    },
  },
  durableObjects: {
    assistant: { class: exports.Assistant, options: { namespace: assistants } },
  },
});
