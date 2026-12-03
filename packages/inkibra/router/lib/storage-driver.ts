/**
 * Storage Driver - abstract storage interface for client context persistence
 *
 * The storage driver handles persisting context data on the client.
 * Different environments (web, mobile) can provide different implementations.
 *
 * Storage is organized by scope (from context definition):
 * - 'session': Cleared when browser session ends
 * - 'device': Persists across sessions
 * - 'response': Ephemeral outgoing-response data; never persisted
 */

import type { StorageScope } from './transport';

// ============================================================================
// Storage Driver Interface
// ============================================================================

/**
 * Storage driver interface for persisting context data
 *
 * Implementations handle where/how to store data based on scope and name.
 * All methods are async to support various storage backends.
 */
export type StorageDriver = {
  /**
   * Get a stored context value
   * @param scope - The storage scope (from context definition)
   * @param name - The context name (from context definition)
   * @returns The stored value as string, or null if not found
   */
  get(scope: StorageScope, name: string): Promise<string | null>;

  /**
   * Set a context value in storage
   * @param scope - The storage scope
   * @param name - The context name
   * @param value - The value to store (already serialized to string)
   */
  set(scope: StorageScope, name: string, value: string): Promise<void>;

  /**
   * Remove a context value from storage
   * @param scope - The storage scope
   * @param name - The context name
   */
  remove(scope: StorageScope, name: string): Promise<void>;

  /**
   * Clear all persisted context values for a given scope.
   * The response scope is ephemeral and has no stored values.
   * @param scope - The storage scope to clear
   */
  clearScope(scope: StorageScope): Promise<void>;
};

// ============================================================================
// Web Storage Driver
// ============================================================================

/**
 * Create the storage key for a context
 */
function createStorageKey(scope: StorageScope, name: string): string {
  return `ctx:${scope}:${name}`;
}

/**
 * Get all keys for a scope (for clearScope)
 */
function getKeysForScope(storage: Storage, scope: StorageScope): string[] {
  const prefix = `ctx:${scope}:`;
  const keys: string[] = [];
  for (let i = 0; i < storage.length; i++) {
    const key = storage.key(i);
    if (key?.startsWith(prefix)) {
      keys.push(key);
    }
  }
  return keys;
}

/**
 * Web storage driver using localStorage and sessionStorage.
 *
 * Scope mapping:
 * - 'session' → sessionStorage (cleared when browser closes)
 * - 'device' → localStorage (persists)
 * - 'response' → no persistence
 */
function getWebStorage(scope: StorageScope): Storage | undefined {
  if (scope === 'session') return sessionStorage;
  if (scope === 'device') return localStorage;
  return undefined;
}
export const webStorageDriver: StorageDriver = {
  get: async (scope, name) => {
    const storage = getWebStorage(scope);
    if (!storage) return null;
    return storage.getItem(createStorageKey(scope, name));
  },

  set: async (scope, name, value) => {
    const storage = getWebStorage(scope);
    if (!storage) return;
    storage.setItem(createStorageKey(scope, name), value);
  },

  remove: async (scope, name) => {
    const storage = getWebStorage(scope);
    if (!storage) return;
    storage.removeItem(createStorageKey(scope, name));
  },

  clearScope: async (scope) => {
    const storage = getWebStorage(scope);
    if (!storage) return;
    const keys = getKeysForScope(storage, scope);
    for (const key of keys) {
      storage.removeItem(key);
    }
  },
};

// ============================================================================
// In-Memory Storage Driver (for SSR/testing)
// ============================================================================

/**
 * Create an in-memory storage driver
 * Useful for SSR (no localStorage) or testing
 */
export function createInMemoryStorageDriver(): StorageDriver {
  const storage = new Map<string, string>();

  return {
    get: async (scope, name) => {
      if (scope === 'response') return null;
      return storage.get(createStorageKey(scope, name)) ?? null;
    },

    set: async (scope, name, value) => {
      if (scope === 'response') return;
      storage.set(createStorageKey(scope, name), value);
    },

    remove: async (scope, name) => {
      if (scope === 'response') return;
      storage.delete(createStorageKey(scope, name));
    },

    clearScope: async (scope) => {
      if (scope === 'response') return;
      const prefix = `ctx:${scope}:`;
      for (const key of storage.keys()) {
        if (key.startsWith(prefix)) {
          storage.delete(key);
        }
      }
    },
  };
}
