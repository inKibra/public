import {
  clientTransportFailureMessage,
  isClientTransportFailure,
  type ClientTransportFailure,
} from '@inkibra/router/lib/api-route-handler';
import {
  createFetchTransport,
  createMemoryStorageAdapter,
  type FetchTransport,
} from '@inkibra/router/client';
import type { Logger } from '@inkibra/logger';
import type { Immutable } from '@inkibra/query-cache';
import type { BackendRunContextArgs } from '@inkibra/router-runtime';

/** Run context a forwarding backend needs: the caller's cancellation. */
export type DurableObjectForwardingRunContext = {
  readonly signal: AbortSignal;
  readonly logger: BackendRunContextArgs['logger'];
};

export function buildDurableObjectForwardingRunContext({
  request,
  logger,
}: BackendRunContextArgs): DurableObjectForwardingRunContext {
  return { signal: request.signal, logger };
}

/**
 * Which Durable Object a transport reaches: by the name its id derives from,
 * or by the id itself (an operator path that lists objects by id). An id
 * must be one `DurableObjectId.toString()` produced for that namespace.
 */
export type DurableObjectTarget =
  | { readonly name: string }
  | { readonly id: string };

/**
 * A router transport whose `fetch` is a Durable Object stub's `fetch`. The
 * Durable Object serves the routes through its own router backend.
 */
export function createDurableObjectTransport(
  args: DurableObjectTarget & {
    readonly namespace: DurableObjectNamespace;
    readonly logger: Logger;
    /** Headers every request carries, such as a credential the object checks. */
    readonly headers?: Readonly<Record<string, string>>;
    /**
     * The request deadline (router client default: 30 s). Routes that long-poll
     * set one that covers their longest wait.
     */
    readonly timeoutMs?: number;
  },
): FetchTransport {
  const stub = args.namespace.get(
    'name' in args
      ? args.namespace.idFromName(args.name)
      : args.namespace.idFromString(args.id),
  );
  return createFetchTransport({
    // Durable Object stubs ignore the authority; the path selects the route.
    baseUrl: 'https://durable-object.internal',
    fetch: (request) => {
      for (const [name, value] of Object.entries(args.headers ?? {}))
        request.headers.set(name, value);
      return stub.fetch(request);
    },
    logger: args.logger,
    ...(args.timeoutMs === undefined ? {} : { timeoutMs: args.timeoutMs }),
    appName: 'durable-object',
    storageAdapters: {
      session: createMemoryStorageAdapter(),
      device: createMemoryStorageAdapter(),
    },
  });
}

/**
 * The result of calling a Durable Object's route from a Worker route that
 * serves the same contract. Failing to reach the Durable Object is an internal
 * error of the forwarding Worker, not a domain outcome: it throws, and the
 * router answers 500.
 */
export function forwardedRouteResult<
  TResponse extends {
    readonly type: 'Ok' | 'Err';
    readonly origin?: undefined;
  },
>(
  route: { readonly name: string },
  result: TResponse | Immutable<ClientTransportFailure>,
): TResponse {
  if (isClientTransportFailure(result))
    throw new Error(
      `Durable Object route ${route.name} failed: ${clientTransportFailureMessage(result)}`,
    );
  return result;
}
