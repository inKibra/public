/**
 * EventStream Channel - Abstract pub/sub interface
 *
 * The channel provides the core abstraction for EventStream pub/sub.
 * This is transport-agnostic - implementations can be in-memory (testing)
 * or Redis-backed (production).
 *
 * Supports the `using` syntax for automatic cleanup via Symbol.asyncDispose.
 */

import type {
  AnyEventStreamRoute,
  EventStreamRouteArgs,
  EventStreamRouteCompletionData,
  EventStreamRouteCompletionError,
  EventStreamRouteEventTypes,
} from './event-stream-route';
import { validateEventStreamRouteEvent } from './event-stream-route';
import type { Result } from './result';

// ============================================================================
// Channel Types
// ============================================================================

/**
 * Completion type definition for a channel
 */
export type ChannelCompletion<TData, TError> = {
  data: TData;
  error: TError;
};

export type ChannelEvent<TEvents extends object> = {
  [K in Extract<keyof TEvents, string>]: {
    readonly event: K;
    readonly data: TEvents[K];
  };
}[Extract<keyof TEvents, string>];

export type ChannelMessage<
  TEvents extends object,
  TCompletion extends ChannelCompletion<unknown, unknown>,
> =
  | ({ readonly type: 'event' } & ChannelEvent<TEvents>)
  | {
      readonly type: 'complete';
      readonly result: Result<TCompletion['data'], TCompletion['error']>;
    };

/** JSON envelope shared by external EventStream channel transports. */
export type EventStreamChannelWireMessage =
  | {
      readonly type: 'event';
      readonly event: string;
      readonly data: unknown;
    }
  | {
      readonly type: 'complete';
      readonly result: unknown;
    };

/**
 * EventStream Channel - pub/sub interface
 *
 * @template TEvents - Map of event names to event data types
 * @template TCompletion - Completion type (data and error)
 */
export type EventStreamChannel<
  TEvents extends object,
  TCompletion extends ChannelCompletion<unknown, unknown>,
> = {
  /**
   * Publish an event to all subscribers
   */
  publish<K extends Extract<keyof TEvents, string>>(
    event: K,
    data: TEvents[K],
  ): Promise<void>;

  /**
   * Complete the channel with a result (success or error)
   * After completion, no more events can be published
   */
  complete(
    result: Result<TCompletion['data'], TCompletion['error']>,
  ): Promise<void>;

  /**
   * Async iterator for consuming events
   * Yields events until completion, then returns
   */
  [Symbol.asyncIterator](): AsyncIterableIterator<ChannelEvent<TEvents>>;

  /**
   * Cleanup when done (unsubscribe, close connections)
   * Supports `using` syntax
   */
  [Symbol.asyncDispose](): Promise<void>;
};

declare const EVENT_STREAM_CHANNEL_CONTRACT: unique symbol;

type EventStreamChannelContract<R extends AnyEventStreamRoute> = {
  readonly route: R;
  readonly events: EventStreamRouteEventTypes<R>;
  readonly completionData: EventStreamRouteCompletionData<R>;
  readonly completionError: EventStreamRouteCompletionError<R>;
};

type CompletionFromRoute<R extends AnyEventStreamRoute> = ChannelCompletion<
  EventStreamRouteCompletionData<R>,
  EventStreamRouteCompletionError<R>
>;

export type EventStreamRouteChannel<R extends AnyEventStreamRoute> =
  EventStreamChannel<EventStreamRouteEventTypes<R>, CompletionFromRoute<R>> & {
    readonly [EVENT_STREAM_CHANNEL_CONTRACT]?: EventStreamChannelContract<R>;
  };

export type EventStreamChannelFactory = {
  get<R extends AnyEventStreamRoute>(
    route: R,
    args: EventStreamRouteArgs<R>,
  ): EventStreamRouteChannel<R>;
};

// ============================================================================
// In-Memory Channel Implementation
// ============================================================================

type RuntimeChannelMessage =
  | { readonly type: 'event'; readonly event: string; readonly data: unknown }
  | { readonly type: 'complete' };

type RuntimeChannelSubscriber = (message: RuntimeChannelMessage) => void;

type RuntimeChannelCore = {
  readonly subscribers: Set<RuntimeChannelSubscriber>;
  completed: boolean;
};

function bindInMemoryChannel<R extends AnyEventStreamRoute>(
  route: R,
  core: RuntimeChannelCore,
): EventStreamRouteChannel<R> {
  let subscriber: RuntimeChannelSubscriber | undefined;

  return {
    async publish(event, data) {
      if (core.completed) {
        throw new Error('Cannot publish to completed channel');
      }
      const message: RuntimeChannelMessage = {
        type: 'event',
        event,
        data,
      };
      core.subscribers.forEach((handler) => {
        handler(message);
      });
    },

    async complete() {
      if (core.completed) {
        throw new Error('Channel already completed');
      }
      core.completed = true;
      core.subscribers.forEach((handler) => {
        handler({ type: 'complete' });
      });
    },

    async *[Symbol.asyncIterator]() {
      const queue: RuntimeChannelMessage[] = [];
      let resolve: (() => void) | undefined;
      subscriber = (message) => {
        queue.push(message);
        resolve?.();
      };
      core.subscribers.add(subscriber);

      try {
        while (true) {
          const message = queue.shift();
          if (message === undefined) {
            await new Promise<void>((next) => {
              resolve = next;
            });
            continue;
          }
          if (message.type === 'complete') return;

          const parsed = validateEventStreamRouteEvent(
            route,
            message.event,
            message.data,
          );
          if (parsed.type === 'invalid') {
            throw new Error(parsed.message);
          }
          yield parsed;
        }
      } finally {
        if (subscriber !== undefined) {
          core.subscribers.delete(subscriber);
          subscriber = undefined;
        }
      }
    },

    async [Symbol.asyncDispose]() {
      if (subscriber !== undefined) {
        core.subscribers.delete(subscriber);
        subscriber = undefined;
      }
    },
  };
}

/**
 * Create an in-memory channel factory
 *
 * For testing and single-process usage. Does not support multi-server.
 *
 * @example
 * ```typescript
 * const channelFactory = createInMemoryChannelFactory();
 *
 * // Get a channel
 * const channel = channelFactory.get(myRoute, { pathParams: { id: '123' } });
 *
 * // Publish events
 * await channel.publish('progress', { percent: 50 });
 *
 * // Complete the channel
 * await channel.complete(Ok({ summary: 'Done' }));
 * ```
 */
export function createInMemoryChannelFactory(): EventStreamChannelFactory {
  const channelCores = new Map<string, RuntimeChannelCore>();

  return {
    get(route, args) {
      const key = `${route.name}:${stableStringify(args)}`;
      let core = channelCores.get(key);
      if (core === undefined) {
        core = { subscribers: new Set(), completed: false };
        channelCores.set(key, core);
      }
      return bindInMemoryChannel(route, core);
    },
  };
}

// ============================================================================
// Utility Functions
// ============================================================================

/**
 * Create a stable string key from route args
 * Used for channel identification
 */
export function stableStringify(obj: unknown): string {
  if (obj === null || obj === undefined) {
    return String(obj);
  }

  if (typeof obj !== 'object') {
    return JSON.stringify(obj);
  }

  if (Array.isArray(obj)) {
    return `[${obj.map(stableStringify).join(',')}]`;
  }

  const keys = Object.keys(obj as object).sort();
  const pairs = keys.map(
    (k) =>
      `${JSON.stringify(k)}:${stableStringify((obj as Record<string, unknown>)[k])}`,
  );
  return `{${pairs.join(',')}}`;
}

// ============================================================================
// Type Extraction Utilities
// ============================================================================

/**
 * Extract events type from a channel
 */
export type ChannelEvents<T> =
  T extends EventStreamChannel<infer E, ChannelCompletion<unknown, unknown>>
    ? E
    : never;

/**
 * Extract completion type from a channel
 */
export type ChannelCompletionType<T> =
  T extends EventStreamChannel<object, infer C> ? C : never;
