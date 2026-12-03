// The `chatty` Worker as a Cell deployment.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Talker } from './chatty.worker';

const talkers = namespace('talkers', { outbound: 'none', callers: ['app'] });

worker(module, {
  bindings: {
    TALKER: {
      $binding: 'durable-object-namespace',
      cell: 'talker',
      prefix: '',
    },
  },
  durableObjects: {
    talker: { class: Talker, options: { namespace: talkers } },
  },
});
