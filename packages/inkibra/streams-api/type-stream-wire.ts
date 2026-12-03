import type { tags } from 'typia/lib/module';
import type {
  StreamAdmissionRefusedError,
  StreamIdempotencyCollisionError,
  StreamStorageError,
} from './type-stream-client';
import type { StreamCursor } from './type-stream-cursor';
import type { StreamRetention } from './type-stream-family';

export type StreamWireValue =
  | boolean
  | number
  | string
  | null
  | readonly StreamWireValue[]
  | { readonly [key: string]: StreamWireValue | undefined };

export type StreamsWireAppendRequest = {
  readonly streamKey: string;
  readonly event: string;
  readonly data: StreamWireValue;
  readonly retention?: StreamRetention;
  readonly idempotencyKey?: string;
};
export type StreamsWireReadRequest = {
  readonly streamKey: string;
  readonly cursor?: StreamCursor;
  readonly limit?: number;
  /** Long-poll wait, at most {@link STREAMS_READ_MAXIMUM_BLOCK_MS}. */
  readonly blockMs?: number & tags.Maximum<60000>;
};
/** The longest a streams read may long-poll (`blockMs`). */
export const STREAMS_READ_MAXIMUM_BLOCK_MS = 60_000;
/**
 * A follow: the stream after `cursor`, pushed as it grows, over one event
 * stream. `follow` names this one follow (a reader's two follows of a
 * stream are two connections, never one shared).
 */
export type StreamsWireFollowQuery = {
  readonly streamKey: string;
  readonly cursor?: StreamCursor;
  readonly follow: string;
};
export type StreamsWireFollowEvents = {
  /** Events after the cursor (or a gap retention left: `expired`). */
  readonly page: StreamsWireReadPage;
  /** What was stored is replayed; what follows arrives as it is appended. */
  readonly live: { readonly cursor?: StreamCursor };
};
/** Where a follow ended: the reader follows again from `cursor`. */
export type StreamsWireFollowEnd = { readonly cursor?: StreamCursor };
/**
 * How long one follow stays open before it ends at its cursor and the
 * reader follows again: within a Durable Object request's deadline.
 */
export const STREAMS_FOLLOW_MAXIMUM_MS = 60_000;
export type StreamsWireLatestCursorRequest = { readonly streamKey: string };
export type StreamsWireErrorPayloads = {
  readonly STREAM_STORAGE: StreamStorageError['data'];
  readonly STREAM_IDEMPOTENCY_COLLISION: StreamIdempotencyCollisionError['data'];
  readonly STREAM_ADMISSION_REFUSED: StreamAdmissionRefusedError['data'];
};
export type StreamsWireMessage = {
  readonly event: string;
  readonly data: StreamWireValue;
  readonly cursor: StreamCursor;
  readonly ts: string;
  readonly idempotencyKey?: string;
};
export type StreamsWireReadPage = {
  readonly items: readonly StreamsWireMessage[];
  readonly nextCursor?: StreamCursor;
  /**
   * Retention removed events after the requested cursor: the page resumes
   * past a gap, and a reader that needs every event should reload.
   */
  readonly expired?: true;
};
