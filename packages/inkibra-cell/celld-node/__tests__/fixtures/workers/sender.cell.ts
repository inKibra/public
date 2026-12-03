// The `sender` Worker: the same code, producing to the `jobs` deployment's queue.

import { worker } from '../../../../cloudflare/worker';
import module from './jobs.worker';
import { withMisuse } from './queue-misuse';

worker(withMisuse(module, 'jobs'), {
  bindings: { JOBS: { $binding: 'queue', queue: 'jobs', service: 'jobs' } },
});
