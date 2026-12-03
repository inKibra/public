// The `length` Worker as a Cell deployment, with its Durable Object.

import { namespace } from '../../../../cell/index';
import { worker } from '../../../../cloudflare/worker';
import module, { Writer } from './length.worker';

const writers = namespace('writers', { outbound: 'none', callers: ['app'] });

worker(module, {
  bindings: {
    WRITER: {
      $binding: 'durable-object-namespace',
      cell: 'writer',
      prefix: '',
    },
  },
  durableObjects: {
    writer: { class: Writer, options: { namespace: writers } },
  },
});
