// The conformance probe (probe.ts) as a Worker on Cell: the same module,
// with `env.BROWSER` the Cell's `browser` binding. `Holder` is a Durable
// Object that drives the browser from inside its cell, as GitSpace's
// BrowserSessionDO does: `/do/<route>` runs a probe route there.
//
// `__BROWSER_DOCKERFILE__` is browser/Dockerfile's path, for the deploy;
// `__WARM_POOL__` the warm pool's size.

import { worker } from '../../../cloudflare/worker';
import probe from './probe';

declare const __BROWSER_DOCKERFILE__: string;
/** Browsers kept started for the next acquisitions (the drill's `warm` environment). */
declare const __WARM_POOL__: number;

type Env = {
  BROWSER: unknown;
  HOLDER: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
};

export class Holder {
  readonly #env: Env;
  constructor(_state: unknown, env: Env) {
    this.#env = env;
  }
  fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    url.pathname = url.pathname.replace(/^\/do/, '');
    return probe.fetch(new Request(url, request), this.#env as never);
  }
}

worker(
  {
    fetch(request: Request, env: Env): Promise<Response> {
      if (new URL(request.url).pathname.startsWith('/do/'))
        return env.HOLDER.getByName('holder').fetch(request);
      return probe.fetch(request, env as never);
    },
  },
  {
    bindings: {
      BROWSER: { $binding: 'browser' },
      HOLDER: {
        $binding: 'durable-object-namespace',
        cell: 'holder',
        deadlineMs: 120_000,
      },
    },
    browser: {
      image: __BROWSER_DOCKERFILE__,
      limits: { warmPool: __WARM_POOL__ },
    },
    durableObjects: { holder: { class: Holder } },
  },
);
