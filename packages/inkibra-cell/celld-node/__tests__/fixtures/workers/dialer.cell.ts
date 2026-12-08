// The `dialer` Worker as a Cell deployment: its handler and its object may
// reach the same peers (`bun build --define`), each named.

import { app, namespace, objectStore, secret } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Dialer } from './dialer.worker';

declare const __HOSTS__: string[];
declare const __BUCKET__: { endpoint: string; bucket: string };

// The bucket is the node's: its keys are secrets of the environment that
// only the node reads; the handler and the object reach it through it.
objectStore('files', {
  ...__BUCKET__,
  accessKeyId: secret('FILES_KEY'),
  secretAccessKey: secret('FILES_SECRET'),
});
app({ objectStores: ['files'] });
const dialers = namespace('dialers', {
  outbound: { hosts: __HOSTS__ },
  callers: ['app'],
  objectStores: ['files'],
  limits: { inFlight: 16 },
});

worker(module, {
  outbound: { hosts: __HOSTS__ },
  bindings: {
    DIALER: {
      $binding: 'durable-object-namespace',
      cell: 'dialer',
      prefix: '',
      deadlineMs: 60_000,
    },
    // The bucket, by R2's interface: a declared store, which the node reaches.
    FILES_R2: { $binding: 'r2', objectStore: 'files' },
  },
  durableObjects: {
    dialer: { class: Dialer, options: { namespace: dialers } },
  },
});
