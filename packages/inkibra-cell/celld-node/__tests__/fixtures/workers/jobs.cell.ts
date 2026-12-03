// The `jobs` Worker as a Cell deployment: it consumes the queue `jobs`
// (a cell of this deployment, with its dead-letter queue), produces to it,
// and lets the `sender` deployment produce to it too.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module from './jobs.worker';
import { withMisuse } from './queue-misuse';

const queues = namespace('queues', {
  outbound: 'none',
  callers: ['app', 'ingress', 'namespace:queues', 'deployment:sender'],
  limits: { inFlight: 64 },
});

worker(withMisuse(module), {
  queues: {
    cell: { namespace: queues },
    consumers: [
      {
        queue: 'jobs',
        maxBatchSize: 5,
        maxBatchTimeout: 1,
        maxRetries: 2,
        retryDelay: 0,
        deadLetterQueue: 'jobs-dead',
      },
    ],
  },
  bindings: {
    JOBS: { $binding: 'queue', queue: 'jobs' },
    DONE: { $binding: 'kv', namespace: 'done' },
  },
});
