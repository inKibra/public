// The conformance Worker as a Cell deployment: what wrangler.jsonc says
// (two Durable Object classes, both SQLite) and its exports for ctx.exports.

import { namespace, service } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import module, * as exports from './worker';

const objects = namespace('objects', {
  outbound: 'none',
  callers: ['app', 'namespace:objects'],
});

// The other Worker (svc.ts), the deployment conformance-svc.
service('conformance-svc', { deployment: 'conformance-svc' });

worker(module, {
  exports,
  bindings: {
    SVC: { $binding: 'service', service: 'conformance-svc' },
    SVC_NAMED: {
      $binding: 'service',
      service: 'conformance-svc',
      entrypoint: 'Named',
    },
    CONF: { $binding: 'durable-object-namespace', cell: 'conf', prefix: '' },
    OTHER: { $binding: 'durable-object-namespace', cell: 'other', prefix: '' },
  },
  durableObjects: {
    conf: { class: exports.Conf, options: { namespace: objects } },
    other: { class: exports.Other, options: { namespace: objects } },
  },
});
