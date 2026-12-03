import { CellAddress } from '@inkibra/cell';
import type { FetchTransport } from '@inkibra/router/client';
import { readEventStreamBus } from '@inkibra/router/lib/event-stream-bus';
import {
  clientTransportFailureMessage,
  isClientTransportFailure,
} from '@inkibra/router/lib/api-route-handler';
import { err, errAsync, ok, ResultAsync } from 'neverthrow';
import type { Result } from 'neverthrow';
import { validateStreamWireValue } from '../type-streams.schemas';
import {
  streamsEventStreamRoutes,
  streamsRoutes,
  type StreamsRouteError,
} from '../streams.routes';
import {
  StreamAdmissionRefusedError,
  StreamIdempotencyCollisionError,
  StreamStorageError,
  StreamTransportError,
  StreamWireError,
  type StreamIterationFailure,
  type StreamReadFailure,
  type StreamsClient,
} from '../type-stream-client';
import type { StreamCursor } from '../type-stream-cursor';
import {
  StreamFamilyMismatchError,
  StreamPayloadError,
  streamKeyMatchesFamily,
  validateStreamFamilyEvent,
  type StreamFamilyDefinition,
} from '../type-stream-family';
import type {
  StreamItem,
  StreamMessage,
  StreamReadPage,
} from '../type-stream-envelope';
import type { StreamArgs, StreamReadArgs } from '../type-stream-reference';
import type {
  StreamsWireAppendRequest,
  StreamsWireReadPage,
  StreamsWireReadRequest,
} from '../type-stream-wire';

type ReadOptions = Pick<StreamsWireReadRequest, 'blockMs'> & {
  readonly signal?: AbortSignal;
};

function mapReadError(
  error: StreamsRouteError<'STREAM_STORAGE' | 'STREAM_ADMISSION_REFUSED'>,
) {
  switch (error.code) {
    case 'STREAM_STORAGE':
      return StreamStorageError.create(
        'Streams storage operation failed',
        error.data,
      );
    case 'STREAM_ADMISSION_REFUSED':
      return StreamAdmissionRefusedError.create(
        'Streams cell refused the request',
        error.data,
      );
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function mapAppendError(
  error: StreamsRouteError<
    | 'STREAM_STORAGE'
    | 'STREAM_IDEMPOTENCY_COLLISION'
    | 'STREAM_ADMISSION_REFUSED'
  >,
) {
  switch (error.code) {
    case 'STREAM_STORAGE':
    case 'STREAM_ADMISSION_REFUSED':
      return mapReadError(error);
    case 'STREAM_IDEMPOTENCY_COLLISION':
      return StreamIdempotencyCollisionError.create(
        'Stream idempotency key was already used for different data',
        error.data,
      );
    default: {
      const exhaustive: never = error;
      return exhaustive;
    }
  }
}

function transportError(
  failure: Parameters<typeof clientTransportFailureMessage>[0],
) {
  return failure.error.type === 'TransportError'
    ? StreamTransportError.create('Streams cell transport failed', {
        reason: failure.error.message,
      })
    : StreamWireError.create('Streams cell returned an invalid wire response', {
        reason: clientTransportFailureMessage(failure),
      });
}

/**
 * The cell a stream lives in: `streams/<id>`, the id its family derives from
 * the key. A key its family does not accept, or one that names no cell, is a
 * mismatch.
 */
function streamCell(
  family: StreamFamilyDefinition<object>,
  streamKey: string,
): Result<
  { readonly address: CellAddress<'streams'> },
  StreamFamilyMismatchError
> {
  const address = streamKeyMatchesFamily(family.match, streamKey)
    ? CellAddress.create('streams', family.cell(streamKey))
    : undefined;
  if (address === undefined || address.isErr())
    return err(
      StreamFamilyMismatchError.create('Stream key does not match its family', {
        family: family.name,
        streamKey,
      }),
    );
  return ok({ address: address.value });
}

/** A wire page as its family's events, each validated. */
function familyPage<TEvents extends object>(
  family: StreamFamilyDefinition<TEvents>,
  page: StreamsWireReadPage,
): Result<StreamReadPage<TEvents>, StreamReadFailure> {
  const items: StreamMessage<TEvents>[] = [];
  for (const item of page.items) {
    const event = validateStreamFamilyEvent(family, item);
    if (event.isErr()) return err(event.error);
    items.push({
      ...event.value,
      cursor: item.cursor,
      ts: item.ts,
      ...(item.idempotencyKey === undefined
        ? {}
        : { idempotencyKey: item.idempotencyKey }),
    });
  }
  return ok({
    items,
    ...(page.nextCursor === undefined ? {} : { nextCursor: page.nextCursor }),
    ...(page.expired === true ? { expired: true } : {}),
  });
}

/**
 * The streams client. Each stream lives in the streams cell its family names
 * for its key. `transport` is a router fetch transport whose `fetch` reaches
 * the cells: the front-door Worker that routes each request by its address.
 */
export function createStreamsClient(args: {
  readonly transport: FetchTransport;
}): StreamsClient {
  const routes = {
    append: args.transport.createApiHandler(streamsRoutes.appendStreamEvent),
    read: args.transport.createApiHandler(streamsRoutes.readStream),
    latestCursor: args.transport.createApiHandler(
      streamsRoutes.latestStreamCursor,
    ),
    follow: args.transport.createEventStreamHandler(
      streamsEventStreamRoutes.followStream,
    ),
  };

  const read = <TEvents extends object>(
    input: StreamReadArgs<TEvents>,
    options: ReadOptions,
  ): ResultAsync<StreamReadPage<TEvents>, StreamReadFailure> => {
    const cell = streamCell(input.family, input.streamKey);
    if (cell.isErr()) return errAsync(cell.error);
    const pathParams = cell.value;
    const body: StreamsWireReadRequest = {
      streamKey: input.streamKey,
      cursor: input.cursor,
      limit: input.limit,
      blockMs: options.blockMs,
    };
    return ResultAsync.fromPromise(
      routes.read.execute(
        { body, files: undefined, pathParams, pathQuery: {} },
        {},
        { signal: options.signal },
      ),
      (cause) =>
        StreamTransportError.create('Streams cell transport failed', {
          reason: cause instanceof Error ? cause.message : String(cause),
        }),
    ).andThen(
      (response): Result<StreamReadPage<TEvents>, StreamReadFailure> => {
        if (isClientTransportFailure(response))
          return err(transportError(response));
        if (response.type === 'Err') return err(mapReadError(response.error));
        return familyPage(input.family, response.value);
      },
    );
  };

  return {
    append(input) {
      const cell = streamCell(input.family, input.streamKey);
      if (cell.isErr()) return errAsync(cell.error);
      const pathParams = cell.value;
      const event = validateStreamFamilyEvent(input.family, input);
      if (event.isErr()) return errAsync(event.error);
      const wireData = validateStreamWireValue(event.value.data);
      if (!wireData.success) {
        return errAsync(
          StreamPayloadError.create(
            'Stream event payload is not wire-representable',
            {
              family: input.family.name,
              event: event.value.event,
              reason: wireData.errors
                .map((error) => `${error.path} expected ${error.expected}`)
                .join('; '),
            },
          ),
        );
      }
      const body: StreamsWireAppendRequest = {
        streamKey: input.streamKey,
        event: event.value.event,
        data: wireData.data,
        retention: input.retention ?? input.family.retention,
        idempotencyKey: input.idempotencyKey,
      };
      return ResultAsync.fromPromise(
        routes.append.execute(
          { body, files: undefined, pathParams, pathQuery: {} },
          {},
        ),
        (cause) =>
          StreamTransportError.create('Streams cell transport failed', {
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
      ).andThen((response) => {
        if (isClientTransportFailure(response))
          return err(transportError(response));
        if (response.type === 'Err') return err(mapAppendError(response.error));
        return ok(response.value);
      });
    },
    latestCursor(input) {
      const cell = streamCell(input.family, input.streamKey);
      if (cell.isErr()) return errAsync(cell.error);
      const pathParams = cell.value;
      return ResultAsync.fromPromise(
        routes.latestCursor.execute(
          {
            body: { streamKey: input.streamKey },
            files: undefined,
            pathParams,
            pathQuery: {},
          },
          {},
        ),
        (cause) =>
          StreamTransportError.create('Streams cell transport failed', {
            reason: cause instanceof Error ? cause.message : String(cause),
          }),
      ).andThen((response) => {
        if (isClientTransportFailure(response))
          return err(transportError(response));
        if (response.type === 'Err') return err(mapReadError(response.error));
        return ok(response.value);
      });
    },
    read(input) {
      return read(input, {});
    },
    // One follow of the stream at a time (an event stream the cell pushes
    // to): the replay, then each event as it is appended. A follow ends at
    // its cursor after STREAMS_FOLLOW_MAXIMUM_MS; the next resumes there.
    async *stream<TEvents extends object>(
      input: StreamArgs<TEvents>,
    ): AsyncGenerator<
      Result<StreamItem<TEvents>, StreamIterationFailure>,
      void,
      void
    > {
      const cell = streamCell(input.family, input.streamKey);
      if (cell.isErr()) {
        yield err(cell.error);
        return;
      }
      let cursor: StreamCursor | undefined = input.cursor;
      let live = false;
      yield ok({
        type: 'cursor',
        status: { cursor: cursor ?? '0', phase: 'replay', source: 'sqlite' },
      });
      while (input.signal?.aborted !== true) {
        const bus = routes.follow.getBus({
          pathParams: cell.value,
          pathQuery: {
            streamKey: input.streamKey,
            ...(cursor === undefined ? {} : { cursor }),
            follow: crypto.randomUUID(),
          },
        });
        const following = readEventStreamBus(
          bus,
          ['page', 'live'],
          input.signal,
        );
        let step = await following.next();
        try {
          while (step.done !== true) {
            const frame = step.value;
            if (frame.event === 'page') {
              const page = familyPage(input.family, frame.data);
              if (page.isErr()) {
                await following.return({ type: 'aborted' });
                yield err(page.error);
                return;
              }
              for (const item of page.value.items)
                yield ok({ type: 'event', item });
              cursor = page.value.nextCursor ?? cursor;
            } else if (!live) {
              live = true;
              cursor = frame.data.cursor ?? cursor;
              yield ok({
                type: 'cursor',
                status: {
                  cursor: cursor ?? '0',
                  phase: 'live',
                  source: 'sqlite',
                },
              });
            }
            step = await following.next();
          }
        } finally {
          // The caller stopped mid-stream (it returned this generator): end
          // this follow too, or it would go on beside the next.
          if (step.done !== true) await following.return({ type: 'aborted' });
        }
        const end = step.value;
        if (end.type === 'aborted') return;
        if (end.type === 'error') {
          yield err(
            StreamTransportError.create('Streams cell transport failed', {
              reason: 'the follow ended without completing',
            }),
          );
          return;
        }
        if (end.result.type === 'Err') {
          yield err(mapReadError(end.result.error));
          return;
        }
        cursor = end.result.value.cursor ?? cursor;
      }
    },
  };
}
