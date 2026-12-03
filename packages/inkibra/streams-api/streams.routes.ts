// Narrow router entry points: this contract is imported by Durable Object
// bundles and the browser-free server client, never by server rendering.
import type { CellAddress } from '@inkibra/cell';
import { createAPIRoute } from '@inkibra/router/lib/api-route';
import { createEventStreamRoute } from '@inkibra/router/lib/event-stream-route';
import type { SerializableResult } from '@inkibra/router/lib/result';
import { HttpMethod } from '@inkibra/router/constants/http-method';
import type { StatusCode } from '@inkibra/router/constants/status-code';
import type { StreamCursor } from './type-stream-cursor';
import type { StreamAppendReceipt } from './type-stream-envelope';
import type {
  StreamsWireAppendRequest,
  StreamsWireErrorPayloads,
  StreamsWireFollowEnd,
  StreamsWireFollowEvents,
  StreamsWireFollowQuery,
  StreamsWireLatestCursorRequest,
  StreamsWireReadPage,
  StreamsWireReadRequest,
} from './type-stream-wire';
import {
  appendStreamEventSchema,
  followStreamSchema,
  latestStreamCursorSchema,
  readStreamSchema,
} from './streams.routes.schemas';

/** The streams cell that owns a stream; it is the Durable Object identity. */
export type StreamsCellPathParams = {
  readonly address: CellAddress<'streams'>;
};

export type StreamsRouteError<TCode extends keyof StreamsWireErrorPayloads> = {
  readonly [K in TCode]: {
    readonly code: K;
    readonly data: StreamsWireErrorPayloads[K];
  };
}[TCode];

type EmptyObject = Record<string, never>;
type Ok<T> = SerializableResult.OkWithStatusCode<T, StatusCode.OK>;
// Domain failures are 4xx: the router client treats any 5xx as an opaque
// transport failure and would drop the typed error.
type StorageFailure = SerializableResult.ErrWithStatusCode<
  StreamsRouteError<'STREAM_STORAGE'>,
  StatusCode.UNPROCESSABLE_ENTITY
>;
/**
 * The cells front door's refusal: streams routes admit only this deployment's
 * signed internal callers, never a public request.
 */
type AdmissionRefused = SerializableResult.ErrWithStatusCode<
  StreamsRouteError<'STREAM_ADMISSION_REFUSED'>,
  StatusCode.NOT_AUTHENTICATED
>;
type Contract<Body, Response> = {
  pathParams: StreamsCellPathParams;
  pathQuery: EmptyObject;
  body: Body;
  response: Response | AdmissionRefused;
};

export type AppendStreamEventContract = Contract<
  StreamsWireAppendRequest,
  | Ok<StreamAppendReceipt>
  | StorageFailure
  | SerializableResult.ErrWithStatusCode<
      StreamsRouteError<'STREAM_IDEMPOTENCY_COLLISION'>,
      StatusCode.CONFLICT
    >
>;
export type ReadStreamContract = Contract<
  StreamsWireReadRequest,
  Ok<StreamsWireReadPage> | StorageFailure
>;
export type LatestStreamCursorContract = Contract<
  StreamsWireLatestCursorRequest,
  Ok<StreamCursor> | StorageFailure
>;

/** A stream followed as it grows (one event stream, not a poll per wait). */
export type FollowStreamContract = {
  pathParams: StreamsCellPathParams;
  pathQuery: StreamsWireFollowQuery;
  eventTypes: StreamsWireFollowEvents;
  completionData: StreamsWireFollowEnd;
  completionError: StreamsRouteError<
    'STREAM_STORAGE' | 'STREAM_ADMISSION_REFUSED'
  >;
};

/**
 * Streams cell routes. Each streams Durable Object serves these through its
 * own router backend; callers reach it through `createFetchTransport` with the
 * Durable Object stub's `fetch`, or through the cells front door, which admits
 * only requests signed by this deployment (never a browser or public client).
 */
export const streamsRoutes = {
  appendStreamEvent: createAPIRoute({
    name: 'appendStreamEvent',
    method: HttpMethod.POST,
    path: '/cells/:address/streams/append',
    schema: appendStreamEventSchema,
  }),
  /** Long-polls for up to `blockMs` when the stream has nothing after `cursor`. */
  readStream: createAPIRoute({
    name: 'readStream',
    method: HttpMethod.POST,
    path: '/cells/:address/streams/read',
    schema: readStreamSchema,
  }),
  latestStreamCursor: createAPIRoute({
    name: 'latestStreamCursor',
    method: HttpMethod.POST,
    path: '/cells/:address/streams/latest-cursor',
    schema: latestStreamCursorSchema,
  }),
} as const;

/**
 * Streams cell event streams, served and reached as `streamsRoutes` are.
 * `followStream` replays the stream after `cursor`, says when it is live,
 * then pushes each event as it is appended; it ends at its cursor after
 * STREAMS_FOLLOW_MAXIMUM_MS, and the reader follows again from there.
 */
export const streamsEventStreamRoutes = {
  followStream: createEventStreamRoute({
    name: 'followStream',
    path: '/cells/:address/streams/follow',
    schema: followStreamSchema,
  }),
} as const;
