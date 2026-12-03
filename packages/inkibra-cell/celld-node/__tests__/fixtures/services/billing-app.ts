// The `billing` deployment's app process: it says who called (named by the
// node, never by the caller) and what its own environment's account holds.

import { account } from './billing';

Bun.serve({
  async fetch(request) {
    return Response.json({
      caller: request.headers.get('x-cell-caller'),
      path: new URL(request.url).pathname,
      ids: await account.get('main').ids(),
    });
  },
});
