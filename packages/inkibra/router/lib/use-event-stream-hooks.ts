/**
 * EventStream Hooks - React hooks for Server-Sent Event streams
 *
 * Two levels of hooks:
 * - useEventStream: Low-level hook with event handlers
 * - useEventStreamReducer: High-level hook with managed state via reducer + completion
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { EventStreamBus } from './event-stream-bus';
import type {
  AnyEventStreamRoute,
  EventStreamRouteArgs,
  EventStreamRouteCompletion,
  EventStreamRouteCompletionData,
  EventStreamRouteCompletionError,
  EventStreamRouteEventTypes,
} from './event-stream-route';
import type { Result } from './result';

function shouldDebugEventStreamHooks(): boolean {
  try {
    return globalThis.localStorage?.getItem('inkibraEventStreamDebug') === '1';
  } catch {
    return false;
  }
}

// ============================================================================
// EventStream Handler Type
// ============================================================================

declare const EVENT_STREAM_HANDLER_CONTRACT: unique symbol;

/**
 * EventStream handler - passed to components via props
 *
 * Contains everything needed to get a bus for a specific route.
 * Pre-bound to the route and base URL via FetchProvider.
 */
type EventStreamHandlerContract<R extends AnyEventStreamRoute> = {
  readonly args: EventStreamRouteArgs<R>;
  readonly events: EventStreamRouteEventTypes<R>;
  readonly completionData: EventStreamRouteCompletionData<R>;
  readonly completionError: EventStreamRouteCompletionError<R>;
};

export type EventStreamHandler<R extends AnyEventStreamRoute> = {
  /** Compile-time contract; no owner route instance crosses the client boundary. */
  readonly [EVENT_STREAM_HANDLER_CONTRACT]?: EventStreamHandlerContract<R>;
  readonly name: R['name'];
  /** Get a validated shared bus for the route-derived arguments. */
  getBus: (
    args: EventStreamRouteArgs<R>,
    ctx?: Record<string, unknown>,
  ) => EventStreamBus<
    EventStreamRouteEventTypes<R>,
    EventStreamRouteCompletionData<R>,
    EventStreamRouteCompletionError<R>
  >;
};

/**
 * Any EventStream handler (for generic constraints)
 */
export type AnyEventStreamHandler = EventStreamHandler<AnyEventStreamRoute>;

// ============================================================================

type EventStreamHandlerContractFromHandler<H extends AnyEventStreamHandler> =
  NonNullable<H[typeof EVENT_STREAM_HANDLER_CONTRACT]>;

type EventStreamHandlerArgs<H extends AnyEventStreamHandler> =
  EventStreamHandlerContractFromHandler<H>['args'];

type EventStreamHandlerEvents<H extends AnyEventStreamHandler> =
  EventStreamHandlerContractFromHandler<H>['events'];
// Types
// ============================================================================

/**
 * EventStream connection status
 */
export type EventStreamStatus =
  'disconnected' | 'connecting' | 'connected' | 'completed' | 'error';

/**
 * EventStream error type
 */
export type EventStreamError = {
  type: 'connection' | 'parse' | 'server';
  message: string;
  cause?: unknown;
};

/**
 * Event handlers for EventStream
 */
export type EventStreamEventHandlers<TEventTypes extends object> = {
  [K in keyof TEventTypes]?: (data: TEventTypes[K]) => void;
};

/**
 * Args for EventStream hooks.
 * A value auto-connects, null waits, and undefined enables imperative mode.
 */
export type EventStreamArgsOption<R extends AnyEventStreamRoute> =
  EventStreamRouteArgs<R> | null | undefined;

// ============================================================================
// useEventStream - Low-level EventStream Hook
// ============================================================================

/** Return type for the route-derived EventStream hook. */
export type UseEventStreamReturn<R extends AnyEventStreamRoute> = {
  status: EventStreamStatus;
  error: EventStreamError | undefined;
  result: EventStreamRouteCompletion<R> | undefined;
  disconnect: () => void;
  connect?: (args: EventStreamRouteArgs<R>) => void;
};

/**
 * Options for useEventStream
 */
export type UseEventStreamOptions<R extends AnyEventStreamRoute> = {
  handlers: EventStreamEventHandlers<EventStreamRouteEventTypes<R>>;
  autoRetry?: boolean;
  retryDelayMs?: number;
  maxRetries?: number;
  onComplete?: (result: EventStreamRouteCompletion<R>) => void;
};

/**
 * Low-level EventStream hook with event handlers
 *
 * Three modes based on args:
 * - args provided: auto-connect when args change
 * - args is null: wait state, don't connect
 * - args is undefined: imperative mode, must call connect()
 *
 * @example
 * ```tsx
 * // Auto-connect mode
 * const { status, error, result, disconnect } = useEventStream(
 *   renderStatusStream,
 *   { pathParams: { renderJobId: '123' }, pathQuery: {} },
 *   {
 *     baseUrl: 'https://api.example.com',
 *     handlers: {
 *       progress: (data) => setProgress(data.percent),
 *       delta: (data) => appendLog(data.text),
 *     },
 *     onComplete: (result) => {
 *       if (result.type === 'Ok') {
 *         handleSuccess(result.value);
 *       } else {
 *         handleError(result.error);
 *       }
 *     },
 *   },
 * );
 *
 * // Wait mode (pass null)
 * const { status } = useEventStream(
 *   renderStatusStream,
 *   renderJobId ? { pathParams: { renderJobId }, pathQuery: {} } : null,
 *   { ... },
 * );
 *
 * // Imperative mode (pass undefined)
 * const { status, connect } = useEventStream(
 *   renderStatusStream,
 *   undefined,
 *   { ... },
 * );
 * // Later: connect({ pathParams: { renderJobId: '123' }, pathQuery: {} });
 * ```
 */
export function useEventStream<R extends AnyEventStreamRoute>(
  handler: EventStreamHandler<R>,
  args: EventStreamArgsOption<R>,
  options: UseEventStreamOptions<R>,
): UseEventStreamReturn<R> {
  const {
    handlers,
    autoRetry = true,
    retryDelayMs = 3000,
    maxRetries = 5,
    onComplete,
  } = options;
  const [status, setStatus] = useState<EventStreamStatus>('disconnected');
  const [error, setError] = useState<EventStreamError | undefined>();
  const [result, setResult] = useState<EventStreamRouteCompletion<R>>();
  const unsubscribersRef = useRef<Array<() => void>>([]);
  const retriesRef = useRef(0);
  const handlersRef = useRef(handlers);
  /**
   * The handler is read through a ref so its object identity is not a reconnect
   * dependency: a caller that builds the handler inline would otherwise tear the
   * stream down and reopen it on every render. The route name below carries the
   * dependency, and it is what the bus is keyed by.
   */
  const handlerRef = useRef(handler);
  const onCompleteRef = useRef(onComplete);
  const isMountedRef = useRef(true);
  const argsRef = useRef(args);
  argsRef.current = args;
  const argsKey = stableSerialize(args);
  handlersRef.current = handlers;
  handlerRef.current = handler;
  onCompleteRef.current = onComplete;

  const disconnect = useCallback(() => {
    for (const unsubscribe of unsubscribersRef.current) unsubscribe();
    unsubscribersRef.current = [];
    if (isMountedRef.current) setStatus('disconnected');
  }, []);

  const connectImpl = useCallback(
    (connectArgs: EventStreamRouteArgs<R>) => {
      disconnect();
      if (isMountedRef.current) {
        setStatus('connecting');
        setError(undefined);
        setResult(undefined);
      }

      const bus = handlerRef.current.getBus(connectArgs);
      const unsubscribers: Array<() => void> = [];
      unsubscribers.push(
        bus.onStatus((nextStatus) => {
          if (!isMountedRef.current || nextStatus === 'disconnected') return;
          setStatus(nextStatus);
          if (nextStatus === 'connected') retriesRef.current = 0;
          if (nextStatus === 'error') {
            setError({
              type: 'connection',
              message: 'EventStream connection or wire validation error',
            });
            if (autoRetry && retriesRef.current < maxRetries) {
              retriesRef.current++;
              setTimeout(() => {
                if (isMountedRef.current) connectImpl(connectArgs);
              }, retryDelayMs);
            }
          }
        }),
      );
      unsubscribers.push(
        bus.onComplete((completion) => {
          if (!isMountedRef.current) return;
          setResult(completion);
          onCompleteRef.current?.(completion);
        }),
      );
      for (const eventName of Object.keys(handlersRef.current) as Array<
        keyof EventStreamRouteEventTypes<R>
      >) {
        const eventHandler = handlersRef.current[eventName];
        if (eventHandler) {
          unsubscribers.push(bus.subscribe(eventName, eventHandler));
        }
      }
      unsubscribersRef.current = unsubscribers;
    },
    [handler.name, disconnect, autoRetry, retryDelayMs, maxRetries],
  );

  useEffect(() => {
    isMountedRef.current = true;
    const currentArgs = argsRef.current;
    if (currentArgs !== null && currentArgs !== undefined) {
      connectImpl(currentArgs);
    }
    return () => {
      isMountedRef.current = false;
      disconnect();
    };
  }, [argsKey, connectImpl, disconnect]);

  return args === undefined
    ? { status, error, result, disconnect, connect: connectImpl }
    : { status, error, result, disconnect };
}

// ============================================================================
// useEventStreamReducer - High-level EventStream Hook with State Management
// ============================================================================

/**
 * Reducer action for EventStream events
 */
export type EventStreamReducerAction<TEventTypes extends object> = {
  [K in keyof TEventTypes]: {
    type: K;
    data: TEventTypes[K];
  };
}[keyof TEventTypes];

/**
 * Reducer function for EventStream state
 */
export type EventStreamReducerFn<TState, TEventTypes extends object> = (
  state: TState,
  action: EventStreamReducerAction<TEventTypes>,
) => TState;

/**
 * Completion reducer function
 */
export type EventStreamCompletionReducerFn<
  TState,
  TCompletionData,
  TCompletionError,
> = (
  state: TState,
  result: Result<TCompletionData, TCompletionError>,
) => TState;

/**
 * Return type for useEventStreamReducer
 */
export type UseEventStreamReducerReturn<
  R extends AnyEventStreamRoute,
  TState,
> = {
  data: TState;
  status: EventStreamStatus;
  error: EventStreamError | undefined;
  disconnect: () => void;
  resetState: () => void;
  connect?: (args: EventStreamRouteArgs<R>) => void;
};

/**
 * Reducer config for useEventStreamReducer
 */
export type EventStreamReducerConfig<
  TState,
  TEventTypes extends object,
  TCompletionData,
  TCompletionError,
> = {
  initialData: TState;
  reducers: {
    [K in keyof TEventTypes]?: (state: TState, data: TEventTypes[K]) => TState;
  };
  onComplete?: EventStreamCompletionReducerFn<
    TState,
    TCompletionData,
    TCompletionError
  >;
};

/**
 * High-level EventStream hook with managed state via reducer
 *
 * @example
 * ```tsx
 * type RenderState = {
 *   progress: number;
 *   log: string;
 *   output: RenderOutput | null;
 *   error: string | null;
 * };
 *
 * const { data, status, disconnect } = useEventStreamReducer(
 *   renderStatusStream,
 *   {
 *     initialData: { progress: 0, log: '', output: null, error: null },
 *
 *     // Event reducers
 *     progress: (state, event) => ({ ...state, progress: event.overall }),
 *     delta: (state, event) => ({ ...state, log: state.log + event.text }),
 *
 *     // Completion reducer
 *     onComplete: (state, result) => {
 *       if (result.type === 'Ok') {
 *         return { ...state, output: result.value.output };
 *       } else {
 *         return { ...state, error: result.error.message };
 *       }
 *     },
 *   },
 *   renderJobId ? { pathParams: { renderJobId }, pathQuery: {} } : null,
 *   { baseUrl: 'https://api.example.com' },
 * );
 * ```
 */
export function useEventStreamReducer<R extends AnyEventStreamRoute, TState>(
  handler: EventStreamHandler<R>,
  config: EventStreamReducerConfig<
    TState,
    EventStreamRouteEventTypes<R>,
    EventStreamRouteCompletionData<R>,
    EventStreamRouteCompletionError<R>
  >,
  args: EventStreamArgsOption<R>,
  options: Omit<UseEventStreamOptions<R>, 'handlers' | 'onComplete'>,
): UseEventStreamReducerReturn<R, TState> {
  const { initialData, reducers, onComplete: onCompleteReducer } = config;
  const [state, setState] = useState<TState>(initialData);
  const eventReducersRef = useRef(reducers);
  const onCompleteReducerRef = useRef(onCompleteReducer);
  eventReducersRef.current = reducers;
  onCompleteReducerRef.current = onCompleteReducer;

  const eventHandlers: EventStreamEventHandlers<EventStreamRouteEventTypes<R>> =
    {};
  for (const eventName of Object.keys(reducers) as Array<
    keyof EventStreamRouteEventTypes<R>
  >) {
    const eventReducer = reducers[eventName];
    if (eventReducer) {
      eventHandlers[eventName] = (eventData) => {
        const currentReducer = eventReducersRef.current[eventName];
        if (currentReducer) {
          setState((current) => currentReducer(current, eventData));
        }
      };
    }
  }

  const handleComplete = useCallback(
    (result: EventStreamRouteCompletion<R>) => {
      if (onCompleteReducerRef.current) {
        setState((current) => onCompleteReducerRef.current!(current, result));
      }
    },
    [],
  );
  const streamResult = useEventStream(handler, args, {
    ...options,
    handlers: eventHandlers,
    onComplete: handleComplete,
  });
  const resetState = useCallback(() => setState(initialData), [initialData]);

  return {
    data: state,
    status: streamResult.status,
    error: streamResult.error,
    disconnect: streamResult.disconnect,
    resetState,
    connect: streamResult.connect,
  };
}

// ============================================================================
// useLive - Unified EventStream Hook with Live Data
// ============================================================================

/**
 * Serialize params/ctx to a stable key for dependency tracking.
 * Handles objects with consistent key ordering.
 */
function stableSerialize(value: unknown): string {
  if (value === null || value === undefined) {
    return String(value);
  }
  if (typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(stableSerialize).join(',')}]`;
  }
  // Sort keys for consistent ordering
  const sortedKeys = Object.keys(value as Record<string, unknown>).sort();
  const pairs = sortedKeys.map(
    (key) =>
      `${JSON.stringify(key)}:${stableSerialize((value as Record<string, unknown>)[key])}`,
  );
  return `{${pairs.join(',')}}`;
}

/**
 * Reducer for useLive - maps event types to state transformers
 */
export type LiveReducer<TState, TEventTypes extends Record<string, unknown>> = {
  [K in keyof TEventTypes]?: (state: TState, data: TEventTypes[K]) => TState;
};

/**
 * Options for useLive
 */
export type UseLiveOptions = {
  /** Auto-retry on disconnect (default: true) */
  retry?: boolean;
  /** Delay between retries in ms (default: 3000) */
  retryDelay?: number;
  /** Max retry attempts before giving up (default: 5) */
  maxRetries?: number;
  /** Callback when an error occurs */
  onError?: (error: EventStreamError) => void;
  /** Callback when connected */
  onConnect?: () => void;
  /** Callback when disconnected */
  onDisconnect?: () => void;
};

/**
 * Return type for useLive
 */
export type UseLiveReturn<TState, TArgs> = {
  /** Current data state */
  data: TState;
  /** Connection status */
  status: EventStreamStatus;
  /** Last error (if any) */
  error: EventStreamError | undefined;
  /** Disconnect from stream */
  disconnect: () => void;
  /** Apply a local functional update without resetting live state */
  mutate: (updater: (current: TState) => TState) => void;
  /** Connect to stream (only available if params was undefined) */
  connect?: (params: TArgs, ctxOverride?: Record<string, unknown>) => void;
};

/**
 * Unified EventStream hook with live data management.
 *
 * Uses EventStreamHandler (from eventStreams props) which manages
 * connections via getBus internally.
 *
 * Two modes:
 * - Replace mode (no reducer): Latest event data replaces state
 * - Reduce mode (with reducer): Events accumulate via reducer functions
 *
 * Imperative mode (params = undefined): Call connect() manually
 *
 * @example Replace mode - latest event replaces data
 * ```tsx
 * const { data, status } = useLive(
 *   initialData,
 *   eventStreams.notifications,
 *   { pathParams: { userId }, pathQuery: {} },
 *   ctx,
 * );
 * ```
 *
 * @example Reduce mode - accumulate events
 * ```tsx
 * const { data: messages, status } = useLive(
 *   loaderData.messages,
 *   eventStreams.chatMessages,
 *   { pathParams: { channelId }, pathQuery: {} },
 *   ctx,
 *   {
 *     message_created: (msgs, event) => [...msgs, event.message],
 *     message_deleted: (msgs, event) => msgs.filter(m => m.id !== event.messageId),
 *   },
 * );
 * ```
 *
 * @example Imperative mode - manual connect
 * ```tsx
 * const { data, status, connect, disconnect } = useLive(
 *   null,
 *   eventStreams.liveUpdates,
 *   undefined,
 *   ctx,
 * );
 * // Later: connect({ pathParams: { id }, pathQuery: {} });
 * ```
 */
export function useLive<TState, H extends AnyEventStreamHandler>(
  initialData: TState,
  handler: H,
  params: EventStreamHandlerArgs<NoInfer<H>> | undefined,
  ctx: Record<string, unknown>,
  reducer?: LiveReducer<TState, EventStreamHandlerEvents<NoInfer<H>>>,
  options?: UseLiveOptions,
): UseLiveReturn<TState, EventStreamHandlerArgs<H>> {
  const {
    retry = true,
    retryDelay = 3000,
    maxRetries = 5,
    onError,
    onConnect,
    onDisconnect,
  } = options ?? {};

  const [data, setData] = useState<TState>(initialData);
  const [status, setStatus] = useState<EventStreamStatus>('disconnected');
  const [error, setError] = useState<EventStreamError | undefined>(undefined);
  const appliedInitialDataKeyRef = useRef(stableSerialize(initialData));

  const unsubscribersRef = useRef<Array<() => void>>([]);
  const retriesRef = useRef(0);
  const retryTimerRef = useRef<NodeJS.Timeout | number | undefined>(undefined);
  const isMountedRef = useRef(true);
  /**
   * Read through a ref for the same reason as `useEventStream` above: an inline
   * handler must not make every render a disconnect and reconnect.
   */
  const handlerRef = useRef(handler);
  const reducerRef = useRef(reducer);
  const onErrorRef = useRef(onError);
  const onConnectRef = useRef(onConnect);
  const onDisconnectRef = useRef(onDisconnect);

  // Keep refs updated
  handlerRef.current = handler;
  reducerRef.current = reducer;
  onErrorRef.current = onError;
  onConnectRef.current = onConnect;
  onDisconnectRef.current = onDisconnect;

  // Serialize params/ctx for stable dependency tracking
  const paramsKey = stableSerialize(params);
  const ctxKey = stableSerialize(ctx);
  const initialDataKey = stableSerialize(initialData);

  // Disconnect from stream
  const disconnect = useCallback(() => {
    if (retryTimerRef.current !== undefined) {
      clearTimeout(retryTimerRef.current);
      retryTimerRef.current = undefined;
    }
    // Unsubscribe all handlers
    for (const unsub of unsubscribersRef.current) {
      unsub();
    }
    unsubscribersRef.current = [];
    if (isMountedRef.current) {
      setStatus('disconnected');
      onDisconnectRef.current?.();
      if (shouldDebugEventStreamHooks()) {
        console.debug('[useLive] disconnected', {
          handler: handler?.name ?? 'unknown',
        });
      }
    }
  }, []);

  const mutate = useCallback((updater: (current: TState) => TState) => {
    if (!isMountedRef.current) return;
    setData((current) => updater(current));
  }, []);

  // Connect to stream
  const connectImpl = useCallback(
    (
      connectParams: EventStreamHandlerArgs<H>,
      connectCtx: Record<string, unknown>,
    ) => {
      // Clean up existing subscriptions
      disconnect();

      if (isMountedRef.current) {
        setStatus('connecting');
        setError(undefined);
      }

      if (shouldDebugEventStreamHooks()) {
        console.debug('[useLive] connectImpl invoked', {
          handler: handler?.name ?? 'unknown',
          params: connectParams,
        });
      }

      try {
        // Get bus from handler - the bus manages the connection internally
        const bus = handlerRef.current.getBus(connectParams, connectCtx);

        if (shouldDebugEventStreamHooks()) {
          console.debug('[useLive] bus acquired', {
            handler: handler?.name ?? 'unknown',
            status: bus.status,
            refCount: bus.refCount,
          });
        }

        // Track all unsubscribe functions
        const unsubs: Array<() => void> = [];
        unsubs.push(
          bus.onStatus((nextStatus) => {
            if (!isMountedRef.current || nextStatus === 'disconnected') return;
            setStatus(nextStatus);
            if (nextStatus === 'connected') {
              retriesRef.current = 0;
              onConnectRef.current?.();
            } else if (nextStatus === 'error') {
              const streamError: EventStreamError = {
                type: 'connection',
                message: 'EventStream connection or wire validation error',
              };
              setError(streamError);
              onErrorRef.current?.(streamError);
              if (
                retry &&
                retriesRef.current < maxRetries &&
                retryTimerRef.current === undefined
              ) {
                retriesRef.current++;
                retryTimerRef.current = setTimeout(() => {
                  retryTimerRef.current = undefined;
                  if (isMountedRef.current) {
                    connectImpl(connectParams, connectCtx);
                  }
                }, retryDelay);
              }
            }
          }),
        );

        // Subscribe to each event type in the reducer
        if (reducerRef.current) {
          for (const eventType of Object.keys(reducerRef.current) as Array<
            keyof EventStreamHandlerEvents<H>
          >) {
            const eventReducer = reducerRef.current[eventType];
            if (eventReducer) {
              const unsub = bus.subscribe(eventType, (eventData) => {
                if (shouldDebugEventStreamHooks()) {
                  console.debug('[useLive] event received', {
                    handler: handler?.name ?? 'unknown',
                    eventType,
                  });
                }
                if (isMountedRef.current) {
                  setData((current) => eventReducer(current, eventData));
                }
              });
              unsubs.push(unsub);

              if (shouldDebugEventStreamHooks()) {
                console.debug('[useLive] subscribed to event', {
                  handler: handler?.name ?? 'unknown',
                  eventType,
                  refCount: bus.refCount,
                });
              }
            }
          }
        }

        // Subscribe to completion
        const unsubComplete = bus.onComplete((result) => {
          if (isMountedRef.current) {
            if (result.type === 'Ok') {
              setStatus('completed');
            } else {
              const err: EventStreamError = {
                type: 'server',
                message: 'Stream completed with error',
                cause: result.error,
              };
              setStatus('error');
              setError(err);
              onErrorRef.current?.(err);
            }
          }
        });
        unsubs.push(unsubComplete);

        // Store unsubscribers
        unsubscribersRef.current = unsubs;
      } catch (err) {
        if (!isMountedRef.current) return;

        const streamError: EventStreamError = {
          type: 'connection',
          message: 'Failed to connect to stream',
          cause: err,
        };
        setStatus('error');
        setError(streamError);
        onErrorRef.current?.(streamError);

        console.warn('[useLive] connection error', {
          handler: handler?.name ?? 'unknown',
          error: err,
        });

        // Auto-retry logic
        if (
          retry &&
          retriesRef.current < maxRetries &&
          retryTimerRef.current === undefined
        ) {
          retriesRef.current++;
          retryTimerRef.current = setTimeout(() => {
            retryTimerRef.current = undefined;
            if (isMountedRef.current) {
              connectImpl(connectParams, connectCtx);
            }
          }, retryDelay);
        }
      }
    },
    [handler.name, disconnect, retry, retryDelay, maxRetries],
  );

  // Effect for auto-connect mode (when params is provided)
  useEffect(() => {
    isMountedRef.current = true;

    // If params is undefined (imperative mode), don't auto-connect
    if (params === undefined) {
      return;
    }

    // Auto-connect with provided params/context
    connectImpl(params, ctx);

    return () => {
      isMountedRef.current = false;
      disconnect();
    };
    // Use serialized key for stable dependency
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paramsKey, ctxKey, connectImpl, disconnect]);

  // Update data when initialData changes (e.g., from loader revalidation)
  useEffect(() => {
    if (appliedInitialDataKeyRef.current === initialDataKey) {
      return;
    }
    appliedInitialDataKeyRef.current = initialDataKey;
    setData(initialData);
  }, [initialData, initialDataKey]);

  // Return with or without connect function based on mode
  if (params === undefined) {
    // Imperative mode - include connect function
    return {
      data,
      status,
      error,
      disconnect,
      mutate,
      connect: (nextParams, nextCtx) => connectImpl(nextParams, nextCtx ?? ctx),
    };
  }

  // Auto-connect mode - no connect function
  return {
    data,
    status,
    error,
    disconnect,
    mutate,
  };
}
