// The `shop` Worker as a Cell deployment: what its wrangler file would bind,
// declared over the native API. The bundle built from this file is the
// deployment's cells and its app (`cell deploy --worker`).

import { config, database, namespace, secret } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Counter, Room } from './shop.worker';

database('app', { adapter: 'postgres', url: secret('DATABASE_URL') });
config('REGION', { default: 'local' });
const counters = namespace('counters', {
  outbound: 'none',
  callers: ['app', 'deployment:front'],
  databases: ['app'],
  secrets: ['API_TOKEN'],
  services: ['shop'],
  limits: { inFlight: 32 },
});

const rooms = namespace('rooms', {
  outbound: 'none',
  callers: ['app', 'deployment:front'],
  limits: { inFlight: 64 },
});

worker(module, {
  bindings: {
    COUNTER: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
    },
    ROOM: { $binding: 'durable-object-namespace', cell: 'agent', prefix: '' },
    APP_DB: { $binding: 'database', database: 'app' },
    HYPERDRIVE: { $binding: 'hyperdrive', database: 'app' },
    SELF: { $binding: 'service', service: 'shop' },
  },
  secrets: ['API_TOKEN'],
  durableObjects: {
    counter: { class: Counter, options: { namespace: counters } },
    agent: { class: Room, options: { namespace: rooms } },
  },
});
