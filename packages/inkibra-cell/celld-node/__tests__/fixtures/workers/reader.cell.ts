// The `reader` Worker: the same code, binding the `notes` deployment's
// database (a D1 database several Workers bind).

import { worker } from '../../../../cloudflare/worker';
import module from './notes.worker';

worker(module, {
  bindings: { DB: { $binding: 'd1', database: 'notes', service: 'notes' } },
});
