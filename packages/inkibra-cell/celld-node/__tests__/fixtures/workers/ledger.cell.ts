// The fleet soak's `ledger` deployment (soak/fleet-soak.ts): the shop
// Worker's counter, a Durable Object that writes each hit to its own
// storage and then to the shared database, with nothing else of the shop.
// What it is for: a row in the database means a statement left the object,
// and a statement leaves only once the object's write before it is durable.

import { config, database, namespace, secret } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Counter } from './shop.worker';

declare const __RELEASE__: string;

database('app', { adapter: 'postgres', url: secret('DATABASE_URL'), pool: 4 });
config('REGION', { default: __RELEASE__ });
const counters = namespace('counters', {
  outbound: 'none',
  callers: ['app'],
  databases: ['app'],
  limits: { inFlight: 32 },
});

worker(module, {
  bindings: {
    COUNTER: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
      deadlineMs: 30_000,
    },
    APP_DB: { $binding: 'database', database: 'app' },
  },
  durableObjects: {
    counter: { class: Counter, options: { namespace: counters } },
  },
});
