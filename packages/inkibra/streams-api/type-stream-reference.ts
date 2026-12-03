import type { StreamCursor } from './type-stream-cursor';
import type {
  StreamEventInput,
  StreamFamilyDefinition,
  StreamRetention,
} from './type-stream-family';

export type StreamAppendTarget<TEvents extends object> = {
  readonly family: StreamFamilyDefinition<TEvents>;
  readonly streamKey: string;
  readonly retention?: StreamRetention;
  readonly idempotencyKey?: string;
};

export type StreamAppendArgsFor<
  TEvents extends object,
  TEvent extends keyof TEvents & string,
> = {
  readonly event: TEvent;
  readonly data: TEvents[TEvent];
} & StreamAppendTarget<TEvents>;

export type StreamAppendArgs<TEvents extends object> =
  StreamEventInput<TEvents> & StreamAppendTarget<TEvents>;

export type StreamReadArgs<TEvents extends object> = {
  readonly family: StreamFamilyDefinition<TEvents>;
  readonly streamKey: string;
  readonly cursor?: StreamCursor;
  readonly limit?: number;
};

export type StreamArgs<TEvents extends object> = Omit<
  StreamReadArgs<TEvents>,
  'limit'
> & {
  readonly signal?: AbortSignal;
};
