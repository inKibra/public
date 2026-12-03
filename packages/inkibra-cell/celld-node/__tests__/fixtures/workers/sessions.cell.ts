// The `sessions` Worker as a Cell deployment: its KV namespace is a cell of this deployment.

import { worker } from '../../../../cloudflare/worker';
import module from './sessions.worker';

worker(module, {
  bindings: { SESSIONS: { $binding: 'kv', namespace: 'sessions' } },
});
