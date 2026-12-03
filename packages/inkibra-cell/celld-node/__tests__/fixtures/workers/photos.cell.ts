// The `photos` Worker as a Cell deployment: its Images binding is the
// node's (nothing to deploy for it).

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Album } from './photos.worker';

const albums = namespace('albums', {
  outbound: 'none',
  callers: ['app'],
  limits: { inFlight: 8 },
});

worker(module, {
  bindings: {
    IMAGES: { $binding: 'images' },
    ALBUM: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
      deadlineMs: 60_000,
    },
  },
  durableObjects: { counter: { class: Album, options: { namespace: albums } } },
});
