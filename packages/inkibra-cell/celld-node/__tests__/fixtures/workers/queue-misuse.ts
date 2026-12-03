// What a Worker that the queue's namespace admits must still not do: ask
// the queue's cell for an operator's request, or settle a lease. The
// queue's own Workers get this route so the drill can show both refused.

import { resources, runtimeCall } from '../../../../cell/cell';

type Fetch = (
  request: Request,
  env: never,
  ctx: never,
) => Response | Promise<Response>;

/** `module`, with `/misuse?method=…`: that method called on the `jobs` queue's cell (`service`: in that deployment). */
export function withMisuse<M extends { fetch: Fetch }>(
  module: M,
  service?: string,
): M {
  return {
    ...module,
    async fetch(request: Request, env: never, ctx: never): Promise<Response> {
      const url = new URL(request.url);
      if (url.pathname !== '/misuse') return module.fetch(request, env, ctx);
      const method = url.searchParams.get('method') ?? '';
      const args =
        method === 'queueOperate'
          ? ['purge']
          : [{ leaseId: 'none', acked: [], retried: [] }];
      const target = { cell: 'queue', key: 'jobs' };
      try {
        const value =
          service === undefined
            ? await runtimeCall(target, method, args)
            : await resources()
                .services.get(service)
                ?.call(target, method, args);
        return Response.json({ value });
      } catch (error) {
        return Response.json({
          refused: error instanceof Error ? error.message : String(error),
        });
      }
    },
  };
}
