// The AI and mail Worker as a Cell deployment: it binds AI and mail by
// name, as on Cloudflare. The fleet's capabilities are the drill's
// stand-ins, and the node calls them with the credentials it holds: this
// deployment has no secret, and no outbound host.

import { namespace } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import module, * as exports from './worker';

const assistants = namespace('assistants', { callers: ['app'] });

worker(module, {
  exports,
  bindings: {
    AI: { $binding: 'ai' },
    EMAIL: { $binding: 'send-email' },
    RESTRICTED: {
      $binding: 'send-email',
      provider: 'open',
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
