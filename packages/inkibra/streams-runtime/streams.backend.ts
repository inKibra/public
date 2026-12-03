import type { Logger } from '@inkibra/logger';
import { createEventStreamHandler, Err, Ok } from '@inkibra/router';
import { createApiRouteHandler } from '@inkibra/router/lib/api-route-handler';
import type { RouteResponse } from '@inkibra/router/lib/api-route';
import { SerializableResult } from '@inkibra/router/lib/result';
import { StatusCode } from '@inkibra/router/constants/status-code';
import {
  createBackend,
  defineBackend,
  type BackendRunContextArgs,
} from '@inkibra/router-runtime';
import {
  streamsEventStreamRoutes,
  streamsRoutes,
} from '@inkibra/streams-api/streams.routes';
import {
  STREAMS_FOLLOW_MAXIMUM_MS,
  STREAMS_READ_MAXIMUM_BLOCK_MS,
} from '@inkibra/streams-api/type-stream-wire';
import type { StreamsRuntime } from './streams-runtime';

/** What the streams backend needs: the runtime of the cell serving it. */
export type StreamsBackendInfra = {
  readonly streams: Pick<
    StreamsRuntime,
    'append' | 'readWhenAvailable' | 'latestCursor'
  >;
  readonly logger: Logger;
};

type StreamsRunContext = {
  readonly signal: AbortSignal;
  readonly logger: BackendRunContextArgs['logger'];
};

/** Events a follow sends at once: a replay page, or what one append brought. */
const FOLLOW_PAGE_LIMIT = 100;

const storageFailure = (error: { readonly data: { reason: string } }) =>
  SerializableResult.toErr(
    { code: 'STREAM_STORAGE' as const, data: error.data },
    StatusCode.UNPROCESSABLE_ENTITY,
  );

/** The streams cell's routes over one streams runtime. */
export function createStreamsRouterBackend({
  streams,
  logger,
}: StreamsBackendInfra) {
  return createBackend({
    name: 'Streams',
    logger,
    buildHandlerRunContext: ({
      request,
      logger: routeLogger,
    }: BackendRunContextArgs): StreamsRunContext => ({
      signal: request.signal,
      logger: routeLogger,
    }),
    apiHandlers: {
      appendStreamEvent: createApiRouteHandler<
        typeof streamsRoutes.appendStreamEvent,
        StreamsRunContext
      >({
        route: streamsRoutes.appendStreamEvent,
        handler: async ({ body }) =>
          (await streams.append(body)).match<
            RouteResponse<typeof streamsRoutes.appendStreamEvent>
          >(
            (receipt) => SerializableResult.toOk(receipt, StatusCode.OK),
            (error) =>
              error.code === 'STREAM_IDEMPOTENCY_COLLISION'
                ? SerializableResult.toErr(
                    { code: error.code, data: error.data },
                    StatusCode.CONFLICT,
                  )
                : storageFailure(error),
          ),
      }),
      readStream: createApiRouteHandler<
        typeof streamsRoutes.readStream,
        StreamsRunContext
      >({
        route: streamsRoutes.readStream,
        handler: async ({ body }, ctx) =>
          (
            await streams.readWhenAvailable({
              ...body,
              signal: ctx.run.signal,
            })
          ).match<RouteResponse<typeof streamsRoutes.readStream>>(
            (page) => SerializableResult.toOk(page, StatusCode.OK),
            storageFailure,
          ),
      }),
      latestStreamCursor: createApiRouteHandler<
        typeof streamsRoutes.latestStreamCursor,
        StreamsRunContext
      >({
        route: streamsRoutes.latestStreamCursor,
        handler: async ({ body }) =>
          (await streams.latestCursor(body.streamKey)).match<
            RouteResponse<typeof streamsRoutes.latestStreamCursor>
          >(
            (cursor) => SerializableResult.toOk(cursor, StatusCode.OK),
            storageFailure,
          ),
      }),
    },
    streamHandlers: {
      // Replays what is stored after the cursor, says it is live, then waits
      // on the stream here (the cell) and sends each append as it lands. It
      // ends at its cursor after STREAMS_FOLLOW_MAXIMUM_MS: the reader
      // follows again from there.
      followStream: createEventStreamHandler({
        route: streamsEventStreamRoutes.followStream,
        handler: async function* (
          { pathQuery },
          ctx: { run: StreamsRunContext },
        ) {
          const deadline = Date.now() + STREAMS_FOLLOW_MAXIMUM_MS;
          let cursor = pathQuery.cursor;
          let live = false;
          while (!ctx.run.signal.aborted) {
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            const page = await streams.readWhenAvailable({
              streamKey: pathQuery.streamKey,
              cursor,
              limit: FOLLOW_PAGE_LIMIT,
              ...(live
                ? {
                    blockMs: Math.min(remaining, STREAMS_READ_MAXIMUM_BLOCK_MS),
                  }
                : {}),
              signal: ctx.run.signal,
            });
            if (page.isErr())
              return Err({
                code: 'STREAM_STORAGE' as const,
                data: page.error.data,
              });
            if (page.value.items.length > 0 || page.value.expired === true)
              yield { event: 'page' as const, data: page.value };
            cursor = page.value.nextCursor ?? cursor;
            if (!live && page.value.items.length < FOLLOW_PAGE_LIMIT) {
              live = true;
              yield {
                event: 'live' as const,
                data: cursor === undefined ? {} : { cursor },
              };
            }
          }
          return Ok(cursor === undefined ? {} : { cursor });
        },
      }),
    },
  });
}

/**
 * The streams cell's router backend. A streams Durable Object mounts it with
 * `mount.apis`; tests and in-process hosts call `createStreamsRouterBackend`'s
 * `fetch`.
 */
export const streamsBackend = defineBackend({
  name: 'Streams',
  apiRoutes: streamsRoutes,
  eventStreamRoutes: streamsEventStreamRoutes,
  handlers: createStreamsRouterBackend,
});
