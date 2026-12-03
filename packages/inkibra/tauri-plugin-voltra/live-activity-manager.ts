import type {
  EncodedLiveActivityState,
  EndLiveActivityRequest,
  LiveActivityAvailability,
  LiveActivityAvailabilityOwner,
  LiveActivityCommandResult,
  LiveActivityDismissalPolicy,
  PlainLiveActivityJsonState,
  SetWidgetStateRequest,
  SetWidgetStateResult,
  StartLiveActivityRequest,
  UpdateLiveActivityRequest,
  VoltraLiveActivityError,
  VoltraWidgetError,
  WidgetFamilyJsonState,
} from './runtime';
import {
  encodeLiveActivityState,
  endLiveActivity,
  getLiveActivityAvailability,
  parseVoltraLiveActivityNativeError,
  parseVoltraWidgetNativeError,
  setWidgetState,
  startLiveActivity,
  updateLiveActivity,
  VoltraLiveActivityUnexpectedError,
} from './runtime';

export type VoltraActivityOwner<N extends string = string> = {
  readonly namespace: N;
  readonly id: string;
};

declare const renderedLiveActivityStateSha256Brand: unique symbol;
declare const encodedLiveActivityStateSha256Brand: unique symbol;

export type VoltraRenderedLiveActivityStateSha256 = string & {
  readonly [renderedLiveActivityStateSha256Brand]: 'rendered-live-activity-state-sha256';
};

export type VoltraEncodedLiveActivityStateSha256 = string & {
  readonly [encodedLiveActivityStateSha256Brand]: 'encoded-live-activity-state-sha256';
};

export type VoltraManagedWidgetState<I extends string = string> = {
  readonly widgetId: I;
  readonly state: WidgetFamilyJsonState;
  readonly deepLinkUrl?: string;
};

export type VoltraLiveActivityIntent<
  O extends VoltraActivityOwner = VoltraActivityOwner,
  I extends string = string,
> =
  | {
      readonly owner: O;
      readonly lifecycle: 'active';
      readonly activityName: string;
      readonly state: PlainLiveActivityJsonState;
      readonly deepLinkUrl?: string;
      readonly staleDateMillis?: number;
      readonly relevanceScore?: number;
      readonly replacementKey?: string;
      readonly widgets?: readonly VoltraManagedWidgetState<I>[];
      readonly pendingPolicy?: 'preserve' | 'replace-pending-active';
    }
  | {
      readonly owner: O;
      readonly lifecycle: 'ended';
      readonly state: PlainLiveActivityJsonState;
      readonly dismissalPolicy?: LiveActivityDismissalPolicy;
      readonly staleDateMillis?: number;
      readonly relevanceScore?: number;
      readonly widgets?: readonly VoltraManagedWidgetState<I>[];
    };

export type VoltraLiveActivityCommandError =
  VoltraLiveActivityError | VoltraLiveActivityUnexpectedError;
export type VoltraWidgetCommandError =
  VoltraWidgetError | VoltraLiveActivityUnexpectedError;
export type VoltraAvailabilityCommandError = VoltraLiveActivityCommandError;

export type VoltraSurfaceOutcome<T, E> =
  | { readonly status: 'ok'; readonly value: T }
  | { readonly status: 'error'; readonly error: E };

export type VoltraLiveActivityOperationOutcome =
  | {
      readonly operation: 'start' | 'update' | 'end';
      readonly activityId: string;
      readonly renderedStateSha256: VoltraRenderedLiveActivityStateSha256;
      readonly encodedStateSha256: VoltraEncodedLiveActivityStateSha256;
    }
  | {
      readonly operation:
        'ignored-terminal' | 'ignored-after-terminal' | 'superseded';
    };

export type VoltraLiveActivitySyncResult<
  O extends VoltraActivityOwner = VoltraActivityOwner,
  I extends string = string,
> = {
  readonly owner: O;
  readonly activity: VoltraSurfaceOutcome<
    VoltraLiveActivityOperationOutcome,
    VoltraLiveActivityCommandError
  >;
  readonly widgets: readonly {
    readonly widgetId: I;
    readonly outcome: VoltraSurfaceOutcome<
      SetWidgetStateResult<I>,
      VoltraWidgetCommandError
    >;
  }[];
};

export type VoltraLifecycleOperations = {
  readonly getLiveActivityAvailability: <
    O extends LiveActivityAvailabilityOwner,
  >(
    owner: O,
  ) => Promise<LiveActivityAvailability<O>>;
  readonly encodeLiveActivityState: (
    payload: PlainLiveActivityJsonState,
  ) => Promise<EncodedLiveActivityState>;
  readonly startLiveActivity: (
    payload: StartLiveActivityRequest,
  ) => Promise<LiveActivityCommandResult>;
  readonly updateLiveActivity: <I extends string>(
    payload: UpdateLiveActivityRequest<I>,
  ) => Promise<LiveActivityCommandResult<I>>;
  readonly endLiveActivity: <I extends string>(
    payload: EndLiveActivityRequest<I>,
  ) => Promise<LiveActivityCommandResult<I>>;
  readonly setWidgetState: <I extends string>(
    payload: SetWidgetStateRequest<I>,
  ) => Promise<SetWidgetStateResult<I>>;
};

export type VoltraLiveActivityManager<
  O extends VoltraActivityOwner = VoltraActivityOwner,
  I extends string = string,
> = {
  readonly sync: (
    intent: VoltraLiveActivityIntent<O, I>,
  ) => Promise<VoltraLiveActivitySyncResult<O, I>>;
  readonly flush: () => Promise<void>;
  readonly getActivityId: (owner: O) => string | undefined;
};

export type CreateVoltraLiveActivityManagerResult<
  O extends VoltraActivityOwner = VoltraActivityOwner,
  I extends string = string,
  A extends LiveActivityAvailabilityOwner = LiveActivityAvailabilityOwner,
> =
  | {
      readonly status: 'ready';
      readonly manager: VoltraLiveActivityManager<O, I>;
    }
  | {
      readonly status: 'unavailable';
      readonly availability: Extract<
        LiveActivityAvailability<A>,
        { readonly available: false }
      >;
    }
  | {
      readonly status: 'availability-error';
      readonly error: VoltraAvailabilityCommandError;
    };

type QueuedIntent<O extends VoltraActivityOwner, I extends string> = {
  readonly intent: VoltraLiveActivityIntent<O, I>;
  readonly resolve: (result: VoltraLiveActivitySyncResult<O, I>) => void;
};

type OwnerQueue<O extends VoltraActivityOwner, I extends string> = {
  running: boolean;
  readonly pending: QueuedIntent<O, I>[];
  readonly settlements: Set<Promise<VoltraLiveActivitySyncResult<O, I>>>;
  idleWaiters: (() => void)[];
};

const defaultOperations: VoltraLifecycleOperations = {
  encodeLiveActivityState,
  getLiveActivityAvailability,
  startLiveActivity,
  updateLiveActivity,
  endLiveActivity,
  setWidgetState,
};

function ownerKey(owner: VoltraActivityOwner): string {
  return `${owner.namespace.length}:${owner.namespace}${owner.id.length}:${owner.id}`;
}

function activityOk<O extends VoltraActivityOwner, I extends string>(
  owner: O,
  value: VoltraLiveActivityOperationOutcome,
): VoltraLiveActivitySyncResult<O, I> {
  return {
    owner,
    activity: { status: 'ok', value },
    widgets: [],
  };
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(value),
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
}

async function hashRenderedLiveActivityState(
  state: PlainLiveActivityJsonState,
): Promise<VoltraRenderedLiveActivityStateSha256> {
  return (await sha256Hex(
    state.uiJsonData,
  )) as VoltraRenderedLiveActivityStateSha256;
}

async function hashEncodedLiveActivityState(
  state: EncodedLiveActivityState,
): Promise<VoltraEncodedLiveActivityStateSha256> {
  return (await sha256Hex(
    state.uiJsonData,
  )) as VoltraEncodedLiveActivityStateSha256;
}

function liveActivityCommandError(
  error: unknown,
): VoltraLiveActivityCommandError {
  if (error instanceof VoltraLiveActivityUnexpectedError)
    return new VoltraLiveActivityUnexpectedError(error.code);
  try {
    return parseVoltraLiveActivityNativeError(error);
  } catch {
    return new VoltraLiveActivityUnexpectedError('unrecognizedNativeError');
  }
}

function widgetCommandError(error: unknown): VoltraWidgetCommandError {
  if (error instanceof VoltraLiveActivityUnexpectedError)
    return new VoltraLiveActivityUnexpectedError(error.code);
  try {
    return parseVoltraWidgetNativeError(error);
  } catch {
    return new VoltraLiveActivityUnexpectedError('unrecognizedNativeError');
  }
}

export async function createVoltraLiveActivityManager<
  O extends VoltraActivityOwner,
  I extends string = string,
  A extends LiveActivityAvailabilityOwner = LiveActivityAvailabilityOwner,
>(input: {
  readonly availabilityOwner: A;
  readonly operations?: VoltraLifecycleOperations;
}): Promise<CreateVoltraLiveActivityManagerResult<O, I, A>> {
  const operations = input.operations ?? defaultOperations;
  let availability: LiveActivityAvailability<A>;
  try {
    availability = await operations.getLiveActivityAvailability(
      input.availabilityOwner,
    );
  } catch (error) {
    return {
      status: 'availability-error',
      error: liveActivityCommandError(error),
    };
  }
  if (availability.available === false) {
    return { status: 'unavailable', availability };
  }

  const activityIds = new Map<string, string>();
  const endedOwners = new Set<string>();
  const queues = new Map<string, OwnerQueue<O, I>>();
  const widgetTails = new Map<string, Promise<void>>();

  async function settleWidget(
    widget: VoltraManagedWidgetState<I>,
  ): Promise<VoltraLiveActivitySyncResult<O, I>['widgets'][number]> {
    const previous = widgetTails.get(widget.widgetId) ?? Promise.resolve();
    const operation = previous.then(async () => {
      try {
        const value = await operations.setWidgetState({
          widgetId: widget.widgetId,
          state: widget.state,
          deepLinkUrl: widget.deepLinkUrl,
        });
        if (value.widgetId !== widget.widgetId)
          throw new VoltraLiveActivityUnexpectedError('mismatchedWidgetId');
        return {
          widgetId: widget.widgetId,
          outcome: { status: 'ok', value },
        } as const;
      } catch (error) {
        return {
          widgetId: widget.widgetId,
          outcome: { status: 'error', error: widgetCommandError(error) },
        } as const;
      }
    });
    const tail = operation.then(() => undefined);
    widgetTails.set(widget.widgetId, tail);
    const outcome = await operation;
    if (widgetTails.get(widget.widgetId) === tail)
      widgetTails.delete(widget.widgetId);
    return outcome;
  }

  async function collectWidgetOutcomes(
    widgets: readonly VoltraManagedWidgetState<I>[] | undefined,
  ): Promise<VoltraLiveActivitySyncResult<O, I>['widgets']> {
    if (widgets === undefined || widgets.length === 0) return [];
    const outcomes: VoltraLiveActivitySyncResult<O, I>['widgets'][number][] =
      [];
    for (const widget of widgets) outcomes.push(await settleWidget(widget));
    return outcomes;
  }

  async function runActivityIntent(
    intent: VoltraLiveActivityIntent<O, I>,
    key: string,
  ): Promise<VoltraLiveActivitySyncResult<O, I>['activity']> {
    let attemptedIdentityCommand: 'update' | 'end' | undefined;
    try {
      if (intent.lifecycle === 'ended') {
        const existingActivityId = activityIds.get(key);
        if (endedOwners.has(key) || existingActivityId === undefined) {
          endedOwners.add(key);
          return activityOk<O, I>(intent.owner, {
            operation: 'ignored-terminal',
          }).activity;
        }
        const [encodedState, renderedStateSha256] = await Promise.all([
          operations.encodeLiveActivityState(intent.state),
          hashRenderedLiveActivityState(intent.state),
        ]);
        const encodedStateSha256 =
          await hashEncodedLiveActivityState(encodedState);
        attemptedIdentityCommand = 'end';
        const result = await operations.endLiveActivity({
          activityId: existingActivityId,
          state: encodedState,
          dismissalPolicy: intent.dismissalPolicy,
          staleDateMillis: intent.staleDateMillis,
          relevanceScore: intent.relevanceScore,
        });
        if (result.activityId !== existingActivityId)
          throw new VoltraLiveActivityUnexpectedError('mismatchedActivityId');
        activityIds.delete(key);
        endedOwners.add(key);
        return activityOk<O, I>(intent.owner, {
          operation: 'end',
          activityId: result.activityId,
          encodedStateSha256,
          renderedStateSha256,
        }).activity;
      }

      if (endedOwners.has(key))
        return activityOk<O, I>(intent.owner, {
          operation: 'ignored-after-terminal',
        }).activity;

      const [encodedState, renderedStateSha256] = await Promise.all([
        operations.encodeLiveActivityState(intent.state),
        hashRenderedLiveActivityState(intent.state),
      ]);
      const encodedStateSha256 =
        await hashEncodedLiveActivityState(encodedState);
      const existingActivityId = activityIds.get(key);
      if (existingActivityId === undefined) {
        const result = await operations.startLiveActivity({
          activityName: intent.activityName,
          state: encodedState,
          deepLinkUrl: intent.deepLinkUrl,
          staleDateMillis: intent.staleDateMillis,
          relevanceScore: intent.relevanceScore,
        });
        activityIds.set(key, result.activityId);
        return activityOk<O, I>(intent.owner, {
          operation: 'start',
          activityId: result.activityId,
          encodedStateSha256,
          renderedStateSha256,
        }).activity;
      }

      attemptedIdentityCommand = 'update';
      const result = await operations.updateLiveActivity({
        activityId: existingActivityId,
        state: encodedState,
        staleDateMillis: intent.staleDateMillis,
        relevanceScore: intent.relevanceScore,
      });
      if (result.activityId !== existingActivityId)
        throw new VoltraLiveActivityUnexpectedError('mismatchedActivityId');
      return activityOk<O, I>(intent.owner, {
        operation: 'update',
        activityId: result.activityId,
        encodedStateSha256,
        renderedStateSha256,
      }).activity;
    } catch (error) {
      const commandError = liveActivityCommandError(error);
      if (
        attemptedIdentityCommand !== undefined &&
        commandError.code === 'unknownId'
      ) {
        activityIds.delete(key);
      }
      return { status: 'error', error: commandError };
    }
  }

  async function settleIntent(
    intent: VoltraLiveActivityIntent<O, I>,
    activity: VoltraLiveActivitySyncResult<O, I>['activity'],
  ): Promise<VoltraLiveActivitySyncResult<O, I>> {
    return {
      owner: intent.owner,
      activity,
      widgets:
        activity.status === 'ok' &&
        activity.value.operation === 'ignored-after-terminal'
          ? []
          : await collectWidgetOutcomes(intent.widgets),
    };
  }

  function notifyIdle(queue: OwnerQueue<O, I>): void {
    if (
      queue.running ||
      queue.pending.length > 0 ||
      queue.settlements.size > 0
    ) {
      return;
    }
    const waiters = queue.idleWaiters;
    queue.idleWaiters = [];
    for (const waiter of waiters) waiter();
  }

  function settleQueuedIntent(
    next: QueuedIntent<O, I>,
    queue: OwnerQueue<O, I>,
    activity: VoltraLiveActivitySyncResult<O, I>['activity'],
  ): void {
    const settlement = settleIntent(next.intent, activity);
    queue.settlements.add(settlement);
    void settlement.then(
      (result) => {
        next.resolve(result);
        queue.settlements.delete(settlement);
        notifyIdle(queue);
      },
      (error) => {
        next.resolve({
          owner: next.intent.owner,
          activity: {
            status: 'error',
            error: liveActivityCommandError(error),
          },
          widgets: [],
        });
        queue.settlements.delete(settlement);
        notifyIdle(queue);
      },
    );
  }

  function drainQueue(key: string, queue: OwnerQueue<O, I>): void {
    if (queue.running) return;
    const next = queue.pending.shift();
    if (next === undefined) {
      notifyIdle(queue);
      return;
    }
    queue.running = true;
    void runActivityIntent(next.intent, key).then(
      (activity) => {
        settleQueuedIntent(next, queue, activity);
        queue.running = false;
        drainQueue(key, queue);
      },
      (error) => {
        settleQueuedIntent(next, queue, {
          status: 'error',
          error: liveActivityCommandError(error),
        });
        queue.running = false;
        drainQueue(key, queue);
      },
    );
  }

  function queueFor(key: string): OwnerQueue<O, I> {
    const existingQueue = queues.get(key);
    if (existingQueue !== undefined) return existingQueue;
    const queue: OwnerQueue<O, I> = {
      running: false,
      pending: [],
      settlements: new Set(),
      idleWaiters: [],
    };
    queues.set(key, queue);
    return queue;
  }

  const manager: VoltraLiveActivityManager<O, I> = {
    sync(intent) {
      const key = ownerKey(intent.owner);
      const queue = queueFor(key);
      if (
        intent.lifecycle === 'active' &&
        intent.pendingPolicy === 'replace-pending-active'
      ) {
        const preserved: QueuedIntent<O, I>[] = [];
        for (const queued of queue.pending) {
          if (
            queued.intent.lifecycle === 'active' &&
            queued.intent.replacementKey === intent.replacementKey
          ) {
            queued.resolve(
              activityOk<O, I>(queued.intent.owner, {
                operation: 'superseded',
              }),
            );
          } else {
            preserved.push(queued);
          }
        }
        queue.pending.length = 0;
        queue.pending.push(...preserved);
      }
      const result = new Promise<VoltraLiveActivitySyncResult<O, I>>(
        (resolve) => {
          queue.pending.push({ intent, resolve });
        },
      );
      drainQueue(key, queue);
      return result;
    },
    flush() {
      const waits: Promise<void>[] = [];
      for (const queue of queues.values()) {
        if (
          !queue.running &&
          queue.pending.length === 0 &&
          queue.settlements.size === 0
        ) {
          continue;
        }
        waits.push(
          new Promise<void>((resolve) => queue.idleWaiters.push(resolve)),
        );
      }
      return Promise.all(waits).then(() => undefined);
    },
    getActivityId(owner) {
      return activityIds.get(ownerKey(owner));
    },
  };

  return { status: 'ready', manager };
}
