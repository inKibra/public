import type { StreamCursor } from './type-stream-cursor';

export type StreamEnvelope<TEvent extends string, TData> = {
  readonly event: TEvent;
  readonly data: TData;
  readonly cursor: StreamCursor;
  readonly ts: string;
  readonly idempotencyKey?: string;
};

export type StreamMessage<TEvents extends object> = {
  readonly [K in keyof TEvents & string]: StreamEnvelope<K, TEvents[K]>;
}[keyof TEvents & string];

export type StreamAppendReceipt = { readonly cursor: StreamCursor };
export type StreamReadPage<TEvents extends object> = {
  readonly items: readonly StreamMessage<TEvents>[];
  readonly nextCursor?: StreamCursor;
  /** Retention removed events between the reader's cursor and this page: reload state. */
  readonly expired?: true;
};

export type StreamCursorStatus = {
  readonly cursor: StreamCursor;
  readonly phase: 'replay' | 'live';
  readonly source: 'sqlite';
};

export type StreamItem<TEvents extends object> =
  | { readonly type: 'event'; readonly item: StreamMessage<TEvents> }
  | { readonly type: 'cursor'; readonly status: StreamCursorStatus };
