// Serves a built site for measurement: its worker for pages, its client
// directory for assets, the way a Site Driver deployment serves them. Layout
// only; bindings beyond the declared env are absent.
import { join, resolve } from 'node:path';
import type { LayoutSeedConfig } from './config';

type Worker = {
  fetch(
    request: Request,
    env: Record<string, unknown>,
    context: {
      waitUntil(promise: Promise<unknown>): void;
      passThroughOnException(): void;
    },
  ): Promise<Response> | Response;
};

export async function serveBuiltSite(config: LayoutSeedConfig) {
  const workerModule: { default: Worker } = await import(
    `${resolve(config.root, config.serve.worker)}?seed=${Date.now()}`
  );
  const clientDirectory = resolve(config.root, config.serve.client);
  const asset = async (pathname: string) => {
    const file = Bun.file(join(clientDirectory, decodeURIComponent(pathname)));
    return (await file.exists()) ? new Response(file) : null;
  };
  const env = {
    ...config.serve.env,
    ASSETS: {
      fetch: async (input: Request | string) =>
        (await asset(
          new URL(typeof input === 'string' ? input : input.url).pathname,
        )) ?? new Response('Not found', { status: 404 }),
    },
  };
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const { pathname } = new URL(request.url);
      const file = pathname === '/' ? null : await asset(pathname);
      return (
        file ??
        workerModule.default.fetch(request, env, {
          waitUntil() {},
          passThroughOnException() {},
        })
      );
    },
  });
  return {
    url: `http://localhost:${server.port}`,
    stop: () => server.stop(true),
  };
}
