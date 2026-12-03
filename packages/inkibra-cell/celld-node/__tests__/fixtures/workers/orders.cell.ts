// The `orders` Worker as a Cell deployment: what its wrangler file says in
// `workflows` (the name and its class) and its bindings.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Fulfilment, Log } from './orders.worker';

const flows = namespace('flows', {
  outbound: 'none',
  callers: ['app', 'ingress'],
  limits: { inFlight: 16 },
});
// The log is the Worker's and its workflows' to write.
const logs = namespace('logs', {
  outbound: 'none',
  callers: ['app', 'namespace:flows'],
  limits: { inFlight: 16 },
});

worker(module, {
  bindings: {
    FULFILMENT: { $binding: 'workflow', workflow: 'fulfilment' },
    LOG: { $binding: 'durable-object-namespace', cell: 'log', prefix: '' },
  },
  workflows: {
    classes: { fulfilment: Fulfilment },
    cell: { namespace: flows },
  },
  durableObjects: { log: { class: Log, options: { namespace: logs } } },
});
