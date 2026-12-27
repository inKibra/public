// The embeddings Worker as a Cell deployment: it binds AI by name, as on
// Cloudflare, and its `library` objects ask for sqlite-vec. The fleet's
// capabilities say what embeds (drills/embeddings.ts): the node's own
// models, and a stand-in for Workers AI's REST API.

import { namespace } from '../../../cell/index';
import { worker } from '../../../cloudflare/worker';
import module, * as exports from './worker';

const libraries = namespace('libraries', { callers: ['ingress', 'app'] });

worker(module, {
  exports,
  bindings: {
    AI: { $binding: 'ai' },
    LIBRARY: {
      $binding: 'durable-object-namespace',
      cell: 'library',
      prefix: '',
    },
  },
  durableObjects: {
    library: {
      class: exports.Library,
      options: { namespace: libraries, sqliteVec: true },
    },
  },
});
