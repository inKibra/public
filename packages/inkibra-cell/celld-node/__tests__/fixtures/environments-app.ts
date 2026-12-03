// The release fixture's app process, for the environments drill
// (`drills/environments.ts`): each environment runs its own process of it,
// and its cell handles reach that environment's cells only.

import { counter } from './release-app';

// Which process answers. (Not its PID: each app process is the second
// process of a PID namespace of its own.)
const PROCESS = crypto.randomUUID().slice(0, 8);

Bun.serve({
  // Bun's default closes a connection idle for 10 s: `/slow` runs longer (as a Worker app may).
  idleTimeout: 255,
  async fetch(request) {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') ?? 'main';
    if (url.pathname === '/hit')
      return Response.json(
        await counter.get(key).hit(Number(url.searchParams.get('id'))),
      );
    // A request that takes `ms` (a model's answer): it answers after, from the same process.
    if (url.pathname === '/slow') {
      await Bun.sleep(Number(url.searchParams.get('ms') ?? 1000));
      return Response.json({ app: PROCESS, slept: true });
    }
    if (url.pathname === '/read')
      return Response.json({
        app: PROCESS,
        host: request.headers.get('host'),
        ...(await counter.get(key).read()),
      });
    return new Response('not found', { status: 404 });
  },
});
