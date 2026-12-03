// The build's part of running a Worker on Cell: Cloudflare's built-in
// modules (`cloudflare:workers`, `cloudflare:workflows`, `cloudflare:sockets`,
// `cloudflare:email`) are the adapter's (modules/).

import { join } from 'node:path';
import type { BunPlugin } from 'bun';

export const cloudflareOnCell: BunPlugin = {
  name: 'cloudflare-on-cell',
  setup: (build) =>
    void build.onResolve(
      { filter: /^cloudflare:(workers|workflows|sockets|email)$/ },
      (args) => ({
        path: join(
          import.meta.dir,
          'modules',
          `${args.path.slice('cloudflare:'.length)}.ts`,
        ),
      }),
    ),
};
