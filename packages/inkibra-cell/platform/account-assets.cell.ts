// The account frontend of a direct GitSpace install (install-platform.ts's
// neighbour): what GitSpace's account Worker reaches as `ASSETS`, a service
// binding to its operator Worker's static assets on Cloudflare, which keep
// the account web app under `/__account/`. Here a deployment of its own
// whose release's static assets are that tree, every request answered from
// them (deployments/01-inkibra-cell-aws/gitspace.ts, `accountFrontend`).

import { worker } from '../cloudflare/worker';

type Env = { ASSETS: { fetch(request: Request): Promise<Response> } };

worker(
  { fetch: (request: Request, env: Env) => env.ASSETS.fetch(request) },
  { bindings: { ASSETS: { $binding: 'assets' } } },
);
