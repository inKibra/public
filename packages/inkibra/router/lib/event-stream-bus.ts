/**
 * EventStream Bus - Client-side connection sharing
 *
 * The bus manages subscriptions to EventStream routes with connection ref counting.
 * Multiple subscribers to the same route+args share a single HTTP connection.
 *
 * First subscriber → opens HTTP connection
 * Last unsubscriber → closes HTTP connection
 */

import type {
  AnyEventStreamRoute,
  EventStreamRouteCompletionData,
  EventStreamRouteCompletionError,
  EventStreamRouteEventTypes,
} from './event-stream-route';
import type { Result } from './result';

// ============================================================================
// Bus Types
// ============================================================================

type EventStreamBusConnectionState =
  | { status: 'disconnected' }
  | { status: 'connecting'; connectDispatched: boolean }
  | { status: 'connected' }
  | { status: 'completed' }
  | { status: 'error' };

/**
 * Connection status
 */
export type EventStreamBusStatus = EventStreamBusConnectionState['status'];

/**
 * Event handler function
 */
export type EventHandler<T> = (data: T) => void;

/**
 * Completion handler function
 */
export type CompletionHandler<TData, TError> = (
  result: Result<TData, TError>,
) => void;

/**
 * EventStream Bus - manages subscriptions for a single route+args instance
 *
 * @template TEvents - Map of event names to event data types
 * @template TCompletionData - Completion success data type
 * @template TCompletionError - Completion error type
 */
export type EventStreamBus<
  TEvents extends object,
  TCompletionData,
  TCompletionError,
> = {
  /**
   * Subscribe to a specific event type
   * Returns unsubscribe function
   */
  subscribe<K extends keyof TEvents>(
    event: K,
    handler: EventHandler<TEvents[K]>,
  ): () => void;

  /**
   * Subscribe to completion (success or error)
   * Returns unsubscribe function
   */
  onComplete(
    handler: CompletionHandler<TCompletionData, TCompletionError>,
  ): () => void;

  /** Subscribe to connection status changes. */
  onStatus(handler: (status: EventStreamBusStatus) => void): () => void;

  /**
   * Current connection status
   */
  readonly status: EventStreamBusStatus;

  /**
   * Completion result (set when stream ends)
   */
  readonly result: Result<TCompletionData, TCompletionError> | undefined;

  /**
   * Number of active subscriptions
   */
  readonly refCount: number;

  /**
   * Force disconnect (even if there are active subscriptions)
   */
  disconnect(): void;
};

/**
 * Internal bus implementation
 */
type BusInternal<
  TEvents extends object,
  TCompletionData,
  TCompletionError,
> = EventStreamBus<TEvents, TCompletionData, TCompletionError> & {
  /**
   * Internal: Called when a new subscription is added
   */
  _onSubscribe(): void;

  /**
   * Internal: Called when a subscription is removed
   */
  _onUnsubscribe(): void;

  /**
   * Internal: Publish an event to all subscribers
   */
  _publish<K extends keyof TEvents>(event: K, data: TEvents[K]): void;

  /**
   * Internal: Set the completion result
   */
  _complete(result: Result<TCompletionData, TCompletionError>): void;

  /**
   * Internal: Set the status
   */
  _setStatus(status: EventStreamBusStatus): void;
};

type EventStreamRouteBusInternal<R extends AnyEventStreamRoute> = BusInternal<
  EventStreamRouteEventTypes<R>,
  EventStreamRouteCompletionData<R>,
  EventStreamRouteCompletionError<R>
>;

// ============================================================================
// Bus Factory
// ============================================================================

/**
 * Create an EventStream bus instance
 *
 * This is typically managed by the FetchProvider, not created directly.
 *
 * @example
 * ```typescript
 * const bus = createEventStreamBus<MyEvents, SuccessData, ErrorData>({
 *   onConnect: () => {
 *     // Open HTTP connection
 *   },
 *   onDisconnect: () => {
 *     // Close HTTP connection
 *   },
 * });
 *
 * // Subscribe to events
 * const unsub = bus.subscribe('progress', (data) => {
 *   console.log('Progress:', data.percent);
 * });
 *
 * // Later
 * unsub();
 * ```
 */
export function createEventStreamBus<
  TEvents extends object,
  TCompletionData,
  TCompletionError,
>(config: {
  onConnect: () => void;
  onDisconnect: () => void;
  onEventSubscribed?: (event: keyof TEvents) => void;
}): BusInternal<TEvents, TCompletionData, TCompletionError> {
  const eventSubscribers = new Map<keyof TEvents, Set<EventHandler<unknown>>>();
  const completionSubscribers = new Set<
    CompletionHandler<TCompletionData, TCompletionError>
  >();
  const statusSubscribers = new Set<(status: EventStreamBusStatus) => void>();

  let connectionState: EventStreamBusConnectionState = {
    status: 'disconnected',
  };
  let result: Result<TCompletionData, TCompletionError> | undefined;
  let refCount = 0;

  const bus: BusInternal<TEvents, TCompletionData, TCompletionError> = {
    subscribe(event, handler) {
      let handlers = eventSubscribers.get(event);
      if (handlers === undefined) {
        handlers = new Set();
        eventSubscribers.set(event, handlers);
      }
      const isFirstSubscriberForEvent = handlers.size === 0;
      handlers.add(handler as EventHandler<unknown>);
      bus._onSubscribe();
      if (isFirstSubscriberForEvent) config.onEventSubscribed?.(event);

      return () => {
        handlers.delete(handler as EventHandler<unknown>);
        bus._onUnsubscribe();
      };
    },

    onComplete(handler) {
      completionSubscribers.add(handler);

      const completedResult = result;
      const holdsConnectionReference = completedResult === undefined;
      if (holdsConnectionReference) {
        bus._onSubscribe();
      } else {
        handler(completedResult);
      }

      return () => {
        if (completionSubscribers.delete(handler) && holdsConnectionReference) {
          bus._onUnsubscribe();
        }
      };
    },

    onStatus(handler) {
      statusSubscribers.add(handler);
      handler(connectionState.status);
      return () => {
        statusSubscribers.delete(handler);
      };
    },

    get status() {
      return connectionState.status;
    },

    get result() {
      return result;
    },

    get refCount() {
      return refCount;
    },

    disconnect() {
      if (connectionState.status !== 'disconnected') {
        connectionState = { status: 'disconnected' };
        config.onDisconnect();
        statusSubscribers.forEach((handler) => {
          handler(connectionState.status);
        });
      }
    },

    _onSubscribe() {
      refCount++;
      if (refCount !== 1 || connectionState.status !== 'disconnected') return;
      connectionState = { status: 'connecting', connectDispatched: false };
      statusSubscribers.forEach((handler) => {
        handler(connectionState.status);
      });
      queueMicrotask(() => {
        if (
          refCount > 0 &&
          connectionState.status === 'connecting' &&
          !connectionState.connectDispatched
        ) {
          connectionState = { status: 'connecting', connectDispatched: true };
          config.onConnect();
        }
      });
    },

    _onUnsubscribe() {
      refCount--;
      // Already closed (disconnect(), a completion or an error): not again.
      if (
        refCount === 0 &&
        connectionState.status !== 'disconnected' &&
        connectionState.status !== 'completed' &&
        connectionState.status !== 'error'
      ) {
        connectionState = { status: 'disconnected' };
        config.onDisconnect();
        statusSubscribers.forEach((handler) => {
          handler(connectionState.status);
        });
      }
    },

    _publish(event, data) {
      const handlers = eventSubscribers.get(event);
      if (handlers) {
        handlers.forEach((handler) => {
          handler(data);
        });
      }
    },

    _setStatus(newStatus) {
      connectionState =
        newStatus === 'connecting'
          ? { status: 'connecting', connectDispatched: true }
          : { status: newStatus };
      statusSubscribers.forEach((handler) => {
        handler(connectionState.status);
      });
    },

    _complete(completionResult) {
      result = completionResult;
      connectionState = {
        status: completionResult.type === 'Ok' ? 'completed' : 'error',
      };
      completionSubscribers.forEach((handler) => {
        handler(completionResult);
      });
      statusSubscribers.forEach((handler) => {
        handler(connectionState.status);
      });
    },
  };

  return bus;
}

// ============================================================================
// Bus Manager
// ============================================================================

/**
 * Bus manager - manages multiple buses by route+args key
 *
 * Used by FetchProvider to manage shared connections.
 */
export type EventStreamBusManager = {
  /**
   * Get or create the bus owned by an exact route object and route+args key.
   */
  getBus<R extends AnyEventStreamRoute>(
    route: R,
    key: string,
    factory: () => EventStreamRouteBusInternal<R>,
  ): EventStreamRouteBusInternal<R>;

  /** Remove a bus when it is no longer needed. */
  removeBus(key: string): void;

  /** Get the number of active buses. */
  readonly busCount: number;
};

type ManagedBusEntry = {
  readonly route: AnyEventStreamRoute;
  readonly bus: unknown;
};

/**
 * Create a bus manager
 */
export function createEventStreamBusManager(): EventStreamBusManager {
  const buses = new Map<string, ManagedBusEntry>();

  return {
    getBus(route, key, factory) {
      const existing = buses.get(key);
      if (existing === undefined) {
        const bus = factory();
        buses.set(key, { route, bus });
        return bus;
      }
      if (existing.route !== route) {
        throw new Error(
          `EventStream bus key collision for route "${route.name}"`,
        );
      }
      // Route object identity is the runtime witness that the cached bus was
      // produced from this exact route's event and completion validators.
      return existing.bus as EventStreamRouteBusInternal<typeof route>;
    },

    removeBus(key) {
      buses.delete(key);
    },

    get busCount() {
      return buses.size;
    },
  };
}

// ============================================================================
// Type Utilities
// ============================================================================

/**
 * Extract events type from a bus
 */
export type BusEvents<T> =
  T extends EventStreamBus<infer E, unknown, unknown> ? E : never;

/**
 * Extract completion data type from a bus
 */
export type BusCompletionData<T> =
  T extends EventStreamBus<object, infer D, unknown> ? D : never;

/**
 * Extract completion error type from a bus
 */
export type BusCompletionError<T> =
  T extends EventStreamBus<object, unknown, infer E> ? E : never;

// ============================================================================
// Reading a bus in order
// ============================================================================

/** One event of a bus, its name and its data paired. */
export type BusEventOf<
  TEvents extends object,
  K extends Extract<keyof TEvents, string>,
> = {
  [E in K]: { readonly event: E; readonly data: TEvents[E] };
}[K];

/** How a bus read with {@link readEventStreamBus} ended. */
export type EventStreamBusEnd<TCompletionData, TCompletionError> =
  | {
      readonly type: 'complete';
      readonly result: Result<TCompletionData, TCompletionError>;
    }
  /** The stream failed or ended without its completion frame. */
  | { readonly type: 'error' }
  | { readonly type: 'aborted' };

/**
 * A bus's events, in order, as an async generator for a server-side caller
 * (one service reading another's event stream): it yields each event of
 * `events` and returns how the stream ended. Returning, or `signal`
 * aborting (even while the reader is not pulling), disconnects the bus.
 */
export async function* readEventStreamBus<
  TEvents extends object,
  TCompletionData,
  TCompletionError,
  const K extends Extract<keyof TEvents, string>,
>(
  bus: EventStreamBus<TEvents, TCompletionData, TCompletionError>,
  events: readonly K[],
  signal?: AbortSignal,
): AsyncGenerator<
  BusEventOf<TEvents, K>,
  EventStreamBusEnd<TCompletionData, TCompletionError>,
  void
> {
  type Item =
    | { readonly kind: 'event'; readonly frame: BusEventOf<TEvents, K> }
    | {
        readonly kind: 'end';
        readonly end: EventStreamBusEnd<TCompletionData, TCompletionError>;
      };
  const queue: Item[] = [];
  let wake: (() => void) | undefined;
  const push = (item: Item) => {
    queue.push(item);
    wake?.();
    wake = undefined;
  };
  // An abort closes the connection at once, whether or not the reader is
  // still pulling (one suspended at a `yield` never reaches `finally`).
  let closed = false;
  const close = () => {
    if (closed || bus.result !== undefined) return;
    closed = true;
    bus.disconnect();
  };
  const onAbort = () => {
    push({ kind: 'end', end: { type: 'aborted' } });
    close();
  };
  if (signal?.aborted === true) return { type: 'aborted' };
  signal?.addEventListener('abort', onAbort, { once: true });
  const unsubscribe = [
    bus.onStatus((status) => {
      if (status === 'error') push({ kind: 'end', end: { type: 'error' } });
    }),
    bus.onComplete((result) =>
      push({ kind: 'end', end: { type: 'complete', result } }),
    ),
    ...events.map((event) =>
      bus.subscribe(event, (data) =>
        push({
          kind: 'event',
          frame: { event, data } as BusEventOf<TEvents, K>,
        }),
      ),
    ),
  ];
  try {
    while (true) {
      const item = queue.shift();
      if (item === undefined) {
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
        continue;
      }
      if (item.kind === 'end') return item.end;
      yield item.frame;
    }
  } finally {
    signal?.removeEventListener('abort', onAbort);
    for (const stop of unsubscribe) stop();
    close();
  }
}
