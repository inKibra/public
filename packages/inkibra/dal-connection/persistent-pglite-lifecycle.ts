export type PersistentPgliteShutdownCallback = () => Promise<void>;

type ShutdownEvent = 'SIGINT' | 'SIGTERM' | 'beforeExit';

type TerminatingShutdownEvent = Exclude<ShutdownEvent, 'beforeExit'>;

type ProcessLike = {
  on(event: ShutdownEvent, listener: () => void): unknown;
  off(event: ShutdownEvent, listener: () => void): unknown;
};

const SHUTDOWN_EVENTS: readonly ShutdownEvent[] = [
  'SIGINT',
  'SIGTERM',
  'beforeExit',
] as const;

export type PersistentPgliteShutdownRegistry = {
  register(callback: PersistentPgliteShutdownCallback): () => void;
  readonly callbackCount: number;
  readonly installed: boolean;
};

export function createOnceAsync(
  callback: () => Promise<void>,
): () => Promise<void> {
  let promise: Promise<void> | undefined;
  return () => {
    promise ??= callback();
    return promise;
  };
}

export function createPersistentPgliteShutdownRegistry(
  target: ProcessLike = process,
  terminate: (event: TerminatingShutdownEvent) => void = (event) => {
    process.exit(event === 'SIGINT' ? 130 : 143);
  },
): PersistentPgliteShutdownRegistry {
  const callbacks = new Set<PersistentPgliteShutdownCallback>();
  const listeners = new Map<ShutdownEvent, () => void>();
  let shutdownPromise: Promise<void> | undefined;

  const runCallbacks = () => {
    shutdownPromise ??= Promise.allSettled(
      [...callbacks].map((callback) => callback()),
    ).then(() => undefined);
    return shutdownPromise;
  };

  const install = () => {
    if (listeners.size > 0) {
      return;
    }

    for (const event of SHUTDOWN_EVENTS) {
      const listener = () => {
        if (event === 'beforeExit') {
          void runCallbacks();
          return;
        }

        void runCallbacks().finally(() => terminate(event));
      };
      listeners.set(event, listener);
      target.on(event, listener);
    }
  };

  const uninstall = () => {
    for (const [event, listener] of listeners) {
      target.off(event, listener);
    }
    listeners.clear();
  };

  return {
    register(callback) {
      callbacks.add(callback);
      install();

      let unregistered = false;
      return () => {
        if (unregistered) {
          return;
        }
        unregistered = true;
        callbacks.delete(callback);
        if (callbacks.size === 0) {
          uninstall();
        }
      };
    },
    get callbackCount() {
      return callbacks.size;
    },
    get installed() {
      return listeners.size > 0;
    },
  };
}

const persistentPgliteShutdownRegistry =
  createPersistentPgliteShutdownRegistry();

export function registerPersistentPgliteShutdown(
  callback: PersistentPgliteShutdownCallback,
): () => void {
  return persistentPgliteShutdownRegistry.register(callback);
}
