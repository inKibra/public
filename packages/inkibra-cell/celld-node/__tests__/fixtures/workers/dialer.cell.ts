// The `dialer` Worker as a Cell deployment: its handler and its object may
// reach the same peers (`bun build --define`), each named.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Dialer } from './dialer.worker';

declare const __HOSTS__: string[];
declare const __BUCKET__: {
  endpoint: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
};

const dialers = namespace('dialers', {
  outbound: { hosts: __HOSTS__ },
  callers: ['app'],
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
    // One bucket, by Bun's S3 client and by R2's interface.
    FILES: { $binding: 's3', ...__BUCKET__ },
    FILES_R2: { $binding: 'r2', ...__BUCKET__ },
  },
  durableObjects: {
    dialer: { class: Dialer, options: { namespace: dialers } },
  },
});
