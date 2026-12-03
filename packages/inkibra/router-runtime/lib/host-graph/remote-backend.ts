import type { Logger } from '@inkibra/logger';
import type {
  AnyApiRoute,
  ContextCodecMap,
  RouteClientContextType,
  RouteHandlerArgs,
} from '@inkibra/router';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
} from '@inkibra/router/client';
import type { BackendDecl } from './declarations';
import { defineBackend } from './declarations';

/**
 * How a remote backend reaches the backend that serves its routes
 * (`createRemoteBackendTransport`), built per request so it can carry that
 * request's credentials.
 */
export type RemoteBackendTransport = {
  readonly createApiHandler: (route: AnyApiRoute) => unknown;
};

/**
 * A remote backend's transport: each route's handler calls the serving
 * backend over `fetch` and answers as a local handler would, with the
 * context the route created (a visitor credential, say) back in the
 * result's `ctx`. Server rendering takes created context from `ctx` only;
 * a plain client transport keeps it in its own storage, where the render
 * and the page's cookies never see it.
 */
export function createRemoteBackendTransport(config: {
  readonly baseUrl: string;
  readonly fetch: (request: Request) => Promise<Response>;
  readonly logger: Logger;
  readonly appName: string;
}): RemoteBackendTransport {
  const transport = createFetchTransport({
    baseUrl: config.baseUrl,
    fetch: config.fetch,
    logger: config.logger,
    appName: config.appName,
    storageAdapters: {
      session: createMemoryStorageAdapter(),
      device: createMemoryStorageAdapter(),
    },
  });
  return {
    createApiHandler: <R extends AnyApiRoute>(route: R) => {
      const client = transport.createApiHandler(route);
      return {
        route,
        execute: async (
          args: RouteHandlerArgs<R>,
          ctx: RouteClientContextType<R>,
        ) => {
          const result = await client.execute(args, ctx);
          const createsContextCodec: ContextCodecMap =
            route.createsContextCodec ?? {};
          const created = Object.entries(createsContextCodec);
          if (created.length === 0 || result.type !== 'Ok') return result;
          const createdContext: Record<string, unknown> = {};
          for (const [key, codec] of created) {
            const read = transport.readContext(config.appName, codec);
            if (read?.type === 'Ok') createdContext[key] = read.value;
          }
          return Object.keys(createdContext).length === 0
            ? result
            : { ...result, ctx: createdContext };
        },
      };
    },
  };
}

/** The infra a remote backend reads. */
export type RemoteBackendInfra = {
  readonly remoteApis: RemoteBackendTransport;
};

/**
 * A backend served by another Worker, declared where its routes are needed
 * locally: a frontend whose route tree loads another domain's APIs during
 * server rendering. Its handlers call the serving backend through the
 * transport; it answers no requests itself (every request for its routes is
 * routed to the serving Worker before reaching this one), so a misrouted
 * request is a 404, never a forwarding loop.
 */
export function defineRemoteBackend<
  const TApiRoutes extends Readonly<Record<string, AnyApiRoute>>,
>(input: {
  name: string;
  apiRoutes: TApiRoutes;
}): BackendDecl<
  TApiRoutes,
  Readonly<Record<string, never>>,
  RemoteBackendInfra
> {
  return defineBackend({
    name: input.name,
    apiRoutes: input.apiRoutes,
    eventStreamRoutes: {},
    handlers: (infra: RemoteBackendInfra) => ({
      name: input.name,
      apiHandlers: Object.fromEntries(
        Object.values(input.apiRoutes).map((route) => [
          route.name,
          infra.remoteApis.createApiHandler(route),
        ]),
      ),
      fetch: async () => new Response(null, { status: 404 }),
    }),
  });
}
