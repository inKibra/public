// The front door Worker as a Cell deployment.

import { worker } from '../../../../cloudflare/worker';
import module from './front.worker';

worker(module, {
  bindings: {
    SHOP: { $binding: 'service', service: 'shop' },
    SHOP_COUNTER: {
      $binding: 'durable-object-namespace',
      cell: 'counter',
      prefix: '',
      service: 'shop',
    },
    SHOP_ROOM: {
      $binding: 'durable-object-namespace',
      cell: 'agent',
      prefix: '',
      service: 'shop',
    },
  },
});
