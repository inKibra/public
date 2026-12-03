import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import type { Result, ResultAsync } from 'neverthrow';
import type { StreamCursor } from './type-stream-cursor';
import type {
  StreamFamilyDefinition,
  StreamFamilyMismatchError,
  StreamInvalidEventError,
  StreamPayloadError,
  StreamUnknownEventError,
} from './type-stream-family';
import type {
  StreamAppendReceipt,
  StreamItem,
  StreamReadPage,
} from './type-stream-envelope';
import type {
  StreamAppendTarget,
  StreamArgs,
  StreamReadArgs,
} from './type-stream-reference';
import type { StreamEventInput } from './type-stream-family';

export const StreamTransportError = defineError<
  'STREAM_TRANSPORT',
  { reason: string }
>('STREAM_TRANSPORT').message<'Streams cell transport failed'>();
export type StreamTransportError = ErrorDescriptorType<
  typeof StreamTransportError
>;

export const StreamStorageError = defineError<
  'STREAM_STORAGE',
  { reason: string }
>('STREAM_STORAGE').message<'Streams storage operation failed'>();
export type StreamStorageError = ErrorDescriptorType<typeof StreamStorageError>;

export const StreamIdempotencyCollisionError = defineError<
  'STREAM_IDEMPOTENCY_COLLISION',
  { streamKey: string; idempotencyKey: string }
>(
  'STREAM_IDEMPOTENCY_COLLISION',
).message<'Stream idempotency key was already used for different data'>();
export type StreamIdempotencyCollisionError = ErrorDescriptorType<
  typeof StreamIdempotencyCollisionError
>;

/**
 * The cells front door refused the request: streams routes admit only this
 * deployment's signed internal callers.
 */
export const StreamAdmissionRefusedError = defineError<
  'STREAM_ADMISSION_REFUSED',
  { reason: string }
>('STREAM_ADMISSION_REFUSED').message<'Streams cell refused the request'>();
export type StreamAdmissionRefusedError = ErrorDescriptorType<
  typeof StreamAdmissionRefusedError
>;

export const StreamWireError = defineError<'STREAM_WIRE', { reason: string }>(
  'STREAM_WIRE',
).message<'Streams cell returned an invalid wire response'>();
export type StreamWireError = ErrorDescriptorType<typeof StreamWireError>;

export type StreamAppendFailure =
  | StreamFamilyMismatchError
  | StreamInvalidEventError
  | StreamUnknownEventError
  | StreamPayloadError
  | StreamTransportError
  | StreamWireError
  | StreamAdmissionRefusedError
  | StreamStorageError
  | StreamIdempotencyCollisionError;
export type StreamReadFailure =
  | StreamFamilyMismatchError
  | StreamUnknownEventError
  | StreamInvalidEventError
  | StreamTransportError
  | StreamWireError
  | StreamAdmissionRefusedError
  | StreamStorageError;
export type StreamIterationFailure = StreamReadFailure;

export type StreamsClient = {
  append<TEvents extends object>(
    args: StreamAppendTarget<TEvents> & NoInfer<StreamEventInput<TEvents>>,
  ): ResultAsync<StreamAppendReceipt, StreamAppendFailure>;
  latestCursor<TEvents extends object>(args: {
    readonly family: StreamFamilyDefinition<TEvents>;
    readonly streamKey: string;
  }): ResultAsync<StreamCursor, StreamReadFailure>;
  stream<TEvents extends object>(
    args: StreamArgs<TEvents>,
  ): AsyncGenerator<
    Result<StreamItem<TEvents>, StreamIterationFailure>,
    void,
    void
  >;
  read<TEvents extends object>(
    args: StreamReadArgs<TEvents>,
  ): ResultAsync<StreamReadPage<TEvents>, StreamReadFailure>;
};
