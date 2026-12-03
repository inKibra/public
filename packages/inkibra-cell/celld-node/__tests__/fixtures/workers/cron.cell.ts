// The `cron` Worker as a Cell deployment: what its wrangler file says in
// `triggers.crons` (the drill builds it with different schedules).

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Log } from './cron.worker';

/** The schedule this build declares (`bun build --define`). */
declare const __CRONS__: string[];

const logs = namespace('logs', {
  outbound: 'none',
  callers: ['app'],
  limits: { inFlight: 8 },
});

worker(module, {
  bindings: {
    LOG: { $binding: 'durable-object-namespace', cell: 'log', prefix: '' },
  },
  // A preview environment (`pr-…`) runs none of them.
  triggers: {
    crons: ({ name }) => (name.startsWith('pr-') ? [] : __CRONS__),
  },
  durableObjects: { log: { class: Log, options: { namespace: logs } } },
});
