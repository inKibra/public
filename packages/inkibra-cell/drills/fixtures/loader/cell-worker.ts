// The Worker Loader conformance probe (probe.ts) as a Worker on Cell: the
// same module, its `LOADER` the node's workerd (`engine: 'workerd'`), its
// entrypoints its `ctx.exports`.

import { worker } from '../../../cloudflare/worker';
import * as probe from './probe';

worker(probe.default as never, {
  bindings: {
    LOADER: { $binding: 'worker-loader', isolation: 'node', engine: 'workerd' },
  },
  exports: probe,
  // What loaded code reaches with the default globalOutbound: the Worker's own outbound.
  outbound: { hosts: ['example.com'] },
});
