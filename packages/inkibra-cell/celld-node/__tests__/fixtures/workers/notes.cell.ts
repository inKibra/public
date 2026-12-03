// The `notes` Worker as a Cell deployment: it owns the D1 database `notes`
// (a cell of this deployment), and lets the `reader` deployment bind it too.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Auditor } from './notes.worker';

const databases = namespace('databases', {
  outbound: 'none',
  callers: ['app', 'ingress', 'namespace:auditors', 'deployment:reader'],
  limits: { inFlight: 32 },
});
const auditors = namespace('auditors', {
  outbound: 'none',
  callers: ['app'],
  limits: { inFlight: 8 },
});

worker(module, {
  d1: { namespace: databases },
  bindings: {
    DB: { $binding: 'd1', database: 'notes' },
    AUDITOR: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
    },
  },
  durableObjects: {
    counter: { class: Auditor, options: { namespace: auditors } },
  },
});
