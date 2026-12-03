// The `plugins` Worker as a Cell deployment: what it loads at runtime runs
// in the node's loader helper, for its app process and for its Durable
// Object alike.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Runner } from './plugins.worker';

const runners = namespace('runners', {
  outbound: 'none',
  callers: ['app'],
  secrets: ['API_TOKEN'],
  limits: { inFlight: 8 },
});

worker(module, {
  secrets: ['API_TOKEN'],
  bindings: {
    LOADER: { $binding: 'worker-loader', isolation: 'node', hostCalls: true },
    RUNNER: {
      $binding: 'durable-object-namespace',
      cell: 'runner',
      prefix: '',
      deadlineMs: 120_000,
    },
  },
  durableObjects: {
    runner: { class: Runner, options: { namespace: runners } },
  },
});
