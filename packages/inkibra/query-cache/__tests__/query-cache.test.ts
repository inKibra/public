/**
 * Runtime Tests for @inkibra/query-cache
 *
 * Query DSL (parsing/serialization/matching/URL params) tests moved to
 * @inkibra/filters with the implementation.
 *
 * Tests:
 * 1. QueryCache - Entity storage and retrieval
 * 2. QueryCache - Optimistic overlays
 * 3. QueryCache - DSL queries with filtering
 * 4. QueryCache - Subscriptions
 */

import { beforeEach, describe, expect, test } from 'bun:test';
import { Operators } from '@inkibra/filters';
// QueryCache
import { copyForEditing, QueryCache } from '../index';

// ============================================================================
// QueryCache - Entity Storage Tests
// ============================================================================

describe('QueryCache - Entity Storage', () => {
  let cache: QueryCache;

  beforeEach(() => {
    cache = new QueryCache();
  });

  describe('set and get', () => {
    test('stores and retrieves entity', () => {
      cache.set('user', '1', { name: 'Alice', age: 30 });

      const entry = cache.get<{ name: string; age: number }>('user', '1');
      expect(entry?.data).toEqual({ name: 'Alice', age: 30 });
      expect(entry?.status).toBe('ok');
      expect(entry?.type).toBe('user');
      expect(entry?.id).toBe('1');
    });

    test('returns undefined for non-existent entity', () => {
      const entry = cache.get('user', '999');
      expect(entry).toBeUndefined();
    });

    test('overwrites existing entity', () => {
      cache.set('user', '1', { name: 'Alice' });
      cache.set('user', '1', { name: 'Bob' });

      const entry = cache.get<{ name: string }>('user', '1');
      expect(entry?.data?.name).toBe('Bob');
    });

    test('editing a nested draft leaves the cached entity unchanged', () => {
      type User = { name: string; roles: { label: string }[] };
      cache.set('user', '1', { name: 'Alice', roles: [{ label: 'reader' }] });
      const current = cache.get<User>('user', '1')?.data;
      if (!current) throw new Error('Expected cached user');
      const draft = copyForEditing<User>(current);
      const role = draft.roles[0];
      if (!role) throw new Error('Expected copied role');
      role.label = 'writer';
      draft.roles.push({ label: 'admin' });
      expect(cache.get<User>('user', '1')?.data?.roles).toEqual([
        { label: 'reader' },
      ]);
      expect(draft.roles).toEqual([{ label: 'writer' }, { label: 'admin' }]);
    });
  });

  describe('setStatus', () => {
    test('sets not-found status', () => {
      cache.setStatus('user', '404', 'not-found');

      const entry = cache.get('user', '404');
      expect(entry?.status).toBe('not-found');
      expect(entry?.data).toBeNull();
    });

    test('sets deleted status', () => {
      cache.set('user', '1', { name: 'Alice' });
      cache.setStatus('user', '1', 'deleted');

      const entry = cache.get('user', '1');
      expect(entry?.status).toBe('deleted');
      expect(entry?.data).toBeNull();
    });

    test('preserves data with preserveData option', () => {
      cache.set('user', '1', { name: 'Alice' });
      cache.setStatus('user', '1', 'error', true);

      const entry = cache.get<{ name: string }>('user', '1');
      expect(entry?.status).toBe('error');
      expect(entry?.data?.name).toBe('Alice'); // Data preserved
    });
  });

  describe('delete', () => {
    test('removes entity', () => {
      cache.set('user', '1', { name: 'Alice' });
      const deleted = cache.delete('user', '1');

      expect(deleted).toBe(true);
      expect(cache.get('user', '1')).toBeUndefined();
    });

    test('returns false for non-existent entity', () => {
      const deleted = cache.delete('user', '999');
      expect(deleted).toBe(false);
    });
  });

  describe('isStale', () => {
    test('returns true for non-existent entity', () => {
      expect(cache.isStale('user', '999')).toBe(true);
    });

    test('respects stale time config', () => {
      const shortCache = new QueryCache({ defaultStaleTime: 1000 });
      shortCache.set('user', '1', { name: 'Alice' });

      // Immediately after setting, should not be stale
      expect(shortCache.isStale('user', '1')).toBe(false);
    });

    test('respects per-type stale time', () => {
      const mixedCache = new QueryCache({
        defaultStaleTime: 10000, // 10s default
        staleTimeByType: { user: 60000 }, // 60s for users
      });

      mixedCache.set('user', '1', { name: 'Alice' });
      mixedCache.set('post', '1', { title: 'Hello' });

      // Both should not be stale immediately (within their stale times)
      expect(mixedCache.isStale('user', '1')).toBe(false); // 60s stale time
      expect(mixedCache.isStale('post', '1')).toBe(false); // 10s stale time

      // Note: To test actual staleness, we'd need to mock Date.now()
      // or wait, which is impractical for unit tests
    });
  });
});

// ============================================================================
// QueryCache - Optimistic Overlay Tests
// ============================================================================

describe('QueryCache - Optimistic Overlays', () => {
  let cache: QueryCache;

  beforeEach(() => {
    cache = new QueryCache();
  });
  test('setOptimistic overlays committed data', () => {
    cache.set('user', '1', { name: 'Alice' });
    cache.setOptimistic('user', '1', { name: 'Alice Updated' }, 'global');
    expect(cache.get<{ name: string }>('user', '1')?.data?.name).toBe(
      'Alice Updated',
    );
  });

  test('removeOptimistic reveals committed data', () => {
    cache.set('user', '1', { name: 'Alice' });
    const token = cache.setOptimistic(
      'user',
      '1',
      { name: 'Optimistic' },
      'global',
    );
    cache.removeOptimistic(token);
    expect(cache.get<{ name: string }>('user', '1')?.data?.name).toBe('Alice');
  });

  test('commit applies data and clears overlay', () => {
    cache.set('user', '1', { name: 'Alice' });
    const token = cache.setOptimistic(
      'user',
      '1',
      { name: 'Pending' },
      'mutation-1',
    );
    cache.commit(token, [{ type: 'user', id: '1' }]);
    expect(cache.get<{ type: string; id: string }>('user', '1')?.data).toEqual({
      type: 'user',
      id: '1',
    });
  });

  test('concurrent tokens roll back only their own optimistic version', () => {
    const older = cache.setOptimistic('user', '1', { name: 'Older' });
    const newer = cache.setOptimistic('user', '1', { name: 'Newer' });
    cache.removeOptimistic(older);
    expect(cache.get<{ name: string }>('user', '1')?.data?.name).toBe('Newer');
    cache.removeOptimistic(newer);
    expect(cache.get('user', '1')).toBeUndefined();
  });

  test('a shared token rolls back overlays across entities together', () => {
    const token = cache.setOptimistic('user', '1', { name: 'One' });
    cache.setOptimistic('user', '2', { name: 'Two' }, 'global', token);
    cache.removeOptimistic(token);
    expect(cache.get('user', '1')).toBeUndefined();
    expect(cache.get('user', '2')).toBeUndefined();
  });

  test('scope ordering determines the merged optimistic value', () => {
    cache.set('user', '1', { name: 'Original' });
    cache.setOptimistic('user', '1', { name: 'A' }, 'scope-a');
    cache.setOptimistic('user', '1', { name: 'B' }, 'scope-b');
    expect(
      cache.get<{ name: string }>('user', '1', {
        scopes: ['scope-b', 'scope-a'],
      })?.data?.name,
    ).toBe('A');
    expect(
      cache.get<{ name: string }>('user', '1', {
        scopes: ['scope-a', 'scope-b'],
      })?.data?.name,
    ).toBe('B');
  });

  test('filtered entities enter and exit query results through overlays', () => {
    cache.set('user', '1', { name: 'Alice', active: false });
    const token = cache.setOptimistic('user', '1', {
      name: 'Alice',
      active: true,
    });
    const filter = {
      active: { operator: Operators.EQUAL, value: true },
    } as const;
    expect(cache.query('user', { filter })).toHaveLength(1);
    cache.removeOptimistic(token);
    expect(cache.query('user', { filter })).toHaveLength(0);
  });

  test('optimistic-only entity rollback notifies and removes the entity', () => {
    const changes: Array<ReadonlySet<string>> = [];
    const unsubscribe = cache.subscribeChanges((keys) => changes.push(keys));
    const token = cache.setOptimistic('user', '1', { name: 'Only Optimistic' });
    expect(cache.get('user', '1')).toBeDefined();
    cache.removeOptimistic(token);
    unsubscribe();
    expect(cache.get('user', '1')).toBeUndefined();
    expect(changes).toHaveLength(2);
    expect([...changes[1]!]).toEqual(['user:1']);
  });

  test('hasOptimistic reports an overlay that excludes a committed filter match', () => {
    cache.set('user', '1', { active: true });
    const token = cache.setOptimistic('user', '1', { active: false });
    const selection = {
      type: 'user',
      filter: { active: { operator: Operators.EQUAL, value: true } },
    } as const;
    expect(cache.hasOptimistic(selection)).toBe(true);
    cache.removeOptimistic(token);
  });

  test('commit is atomic for subscribers and change listeners', () => {
    cache.set('user', '1', { name: 'Original' });
    const token = cache.setOptimistic('user', '1', { name: 'Pending' });
    const subscriberReads: string[] = [];
    const changeSnapshots: string[] = [];
    cache.subscribe<{ name: string }>('user', '1', (entry) => {
      subscriberReads.push(entry.data?.name ?? 'missing');
    });
    cache.subscribeChanges(() => {
      const entry = cache.get<{ name: string }>('user', '1');
      changeSnapshots.push(entry?.data?.name ?? 'missing');
    });
    cache.commit(token, [{ type: 'user', id: '1', name: 'Canonical' }]);
    expect(subscriberReads).toEqual(['Canonical']);
    expect(changeSnapshots).toEqual(['Canonical']);
  });

  test('deep-freezes nested optimistic data', () => {
    const token = cache.setOptimistic('user', '1', {
      profile: { name: 'Alice' },
      tags: ['one'],
    });
    const entry = cache.get<{ profile: { name: string }; tags: string[] }>(
      'user',
      '1',
    );
    expect(Object.isFrozen(entry?.data)).toBe(true);
    expect(Object.isFrozen(entry?.data?.profile)).toBe(true);
    expect(Object.isFrozen(entry?.data?.tags)).toBe(true);
    cache.removeOptimistic(token);
  });

  test('scoped overlays are independent', () => {
    cache.set('user', '1', { name: 'Original' });
    cache.setOptimistic('user', '1', { name: 'Scope A' }, 'scope-a');
    cache.setOptimistic('user', '1', { name: 'Scope B' }, 'scope-b');
    expect(
      cache.get<{ name: string }>('user', '1', { scopes: ['scope-a'] })?.data
        ?.name,
    ).toBe('Scope A');
    expect(
      cache.get<{ name: string }>('user', '1', { scopes: ['scope-b'] })?.data
        ?.name,
    ).toBe('Scope B');
    expect(
      cache.get<{ name: string }>('user', '1', {
        scopes: ['scope-a', 'scope-b'],
      })?.data?.name,
    ).toBe('Scope B');
  });

  test('clearScope removes all overlays in scope', () => {
    cache.setOptimistic('user', '1', { name: 'User 1' }, 'batch');
    cache.setOptimistic('user', '2', { name: 'User 2' }, 'batch');
    cache.clearScope('batch');
    expect(cache.get('user', '1', { scopes: ['batch'] })).toBeUndefined();
    expect(cache.get('user', '2', { scopes: ['batch'] })).toBeUndefined();
  });
});

// ============================================================================
// QueryCache - DSL Query Tests
// ============================================================================

describe('QueryCache - Optimistic changes on top of the server’s value', () => {
  type Water = { type: 'water'; id: string; litres: number };
  const water = (litres: number): Water => ({
    type: 'water',
    id: 'day',
    litres,
  });
  const add =
    (litres: number) =>
    (current: Readonly<Water>): Water => ({
      ...current,
      litres: current.litres + litres,
    });
  const shown = (cache: QueryCache) =>
    cache.get<Water>('water', 'day')?.data?.litres;
  let cache: QueryCache;

  beforeEach(() => {
    cache = new QueryCache();
    cache.set('water', 'day', water(1));
  });

  test('a change shows on top of the committed entity', () => {
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    expect(shown(cache)).toBe(1.25);
  });

  test('a read that lands while the write is under way keeps the change on it', () => {
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    // Another device logged a litre; this read does not have our glass yet.
    cache.set('water', 'day', water(2));
    expect(shown(cache)).toBe(2.25);
  });

  test('quick changes add up, and a failed one goes back alone', () => {
    const first = cache.updateOptimistic<Water>('water', 'day', add(0.25));
    cache.updateOptimistic<Water>('water', 'day', add(0.5));
    expect(shown(cache)).toBe(1.75);
    // The first write is refused: only its glass goes back.
    cache.removeOptimistic(first);
    expect(shown(cache)).toBe(1.5);
  });

  test('an answered write’s change stays until its entity is read again', () => {
    const token = cache.updateOptimistic<Water>('water', 'day', add(0.25));
    // The answer carries another entity (the log entry), not the day.
    cache.settle(token, [{ type: 'log', id: 'entry' }]);
    expect(cache.get('log', 'entry')?.status).toBe('ok');
    expect(shown(cache)).toBe(1.25);
    // The read the write caused: the server's total, the change retired.
    cache.set('water', 'day', water(1.25));
    expect(shown(cache)).toBe(1.25);
    expect(cache.hasOptimisticType('water')).toBe(false);
  });

  test('an answer that carries the entity retires the change at once', () => {
    const token = cache.updateOptimistic<Water>('water', 'day', add(0.25));
    cache.settle(token, [water(1.25)]);
    expect(shown(cache)).toBe(1.25);
    expect(cache.hasOptimisticType('water')).toBe(false);
  });

  test('a read does not retire the change of a write still under way', () => {
    const answered = cache.updateOptimistic<Water>('water', 'day', add(0.25));
    cache.updateOptimistic<Water>('water', 'day', add(0.5));
    cache.settle(answered, []);
    // The read after the first write: it has the first glass, not the second.
    cache.set('water', 'day', water(1.25));
    expect(shown(cache)).toBe(1.75);
  });

  test('the same value is the same object until something changes', () => {
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    const first = cache.get<Water>('water', 'day');
    expect(cache.get<Water>('water', 'day')).toBe(first);
    cache.set('water', 'day', water(2));
    expect(cache.get<Water>('water', 'day')).not.toBe(first);
  });

  test('a change to an entity the cache does not hold changes nothing', () => {
    cache.updateOptimistic<Water>('water', 'other', add(0.25));
    expect(cache.get('water', 'other')).toBeUndefined();
    cache.setStatus('water', 'day', 'deleted');
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    expect(cache.get('water', 'day')?.status).toBe('deleted');
  });

  test('a change that returns nothing leaves the entity as it is', () => {
    cache.updateOptimistic<Water>('water', 'day', () => undefined);
    expect(shown(cache)).toBe(1);
  });

  test('a change over a whole version, and a whole version over a change', () => {
    cache.setOptimistic('water', 'day', water(5));
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    expect(shown(cache)).toBe(5.25);
    cache.setOptimistic('water', 'day', water(9));
    expect(shown(cache)).toBe(9);
  });

  test('queries and subscribers see the change; the revision counts overlay changes', () => {
    const seen: number[] = [];
    cache.subscribe<Water>('water', 'day', (entry) => {
      if (entry.data) seen.push(entry.data.litres);
    });
    const before = cache.optimisticRevision;
    const token = cache.updateOptimistic<Water>('water', 'day', add(0.25));
    expect(cache.optimisticRevision).toBeGreaterThan(before);
    expect(
      cache.query<Water>('water').map((entry) => entry.data?.litres),
    ).toEqual([1.25]);
    const pending = cache.optimisticRevision;
    cache.removeOptimistic(token);
    expect(cache.optimisticRevision).toBeGreaterThan(pending);
    expect(seen).toEqual([1.25, 1]);
  });

  test('the change does not edit the committed entity, and what it makes is frozen', () => {
    const committed = cache.get<Water>('water', 'day');
    cache.updateOptimistic<Water>('water', 'day', add(0.25));
    const merged = cache.get<Water>('water', 'day');
    expect(committed?.data?.litres).toBe(1);
    expect(Object.isFrozen(merged?.data)).toBe(true);
  });
});

describe('QueryCache - DSL Queries', () => {
  let cache: QueryCache;

  beforeEach(() => {
    cache = new QueryCache();
    // Seed with test data
    cache.set('task', '1', { title: 'Task 1', status: 'active', priority: 1 });
    cache.set('task', '2', { title: 'Task 2', status: 'active', priority: 2 });
    cache.set('task', '3', {
      title: 'Task 3',
      status: 'completed',
      priority: 3,
    });
    cache.set('task', '4', { title: 'Task 4', status: 'active', priority: 1 });
  });

  test('query returns all entities of type', () => {
    const results = cache.query('task');
    expect(results.length).toBe(4);
  });

  test('query filters by DSL expression', () => {
    const results = cache.query<{ status: string }>('task', {
      filter: {
        status: { operator: Operators.EQUAL, value: 'active' },
      },
    });

    expect(results.length).toBe(3);
    expect(results.every((e) => e.data?.status === 'active')).toBe(true);
  });

  test('query with multiple filters (AND)', () => {
    const results = cache.query<{ status: string; priority: number }>('task', {
      filter: {
        status: { operator: Operators.EQUAL, value: 'active' },
        priority: { operator: Operators.EQUAL, value: 1 },
      },
    });

    expect(results.length).toBe(2);
  });

  test('query excludes non-ok status entries', () => {
    cache.setStatus('task', '1', 'deleted');

    const results = cache.query('task');
    expect(results.length).toBe(3);
    expect(results.find((e) => e.id === '1')).toBeUndefined();
  });

  test('query includes optimistic overlays', () => {
    cache.setOptimistic(
      'task',
      '5',
      { title: 'New Task', status: 'active', priority: 1 },
      'global',
    );

    const results = cache.query('task');
    expect(results.length).toBe(5);
    expect(results.find((e) => e.id === '5')).toBeDefined();
  });

  test('query respects scopes', () => {
    cache.setOptimistic(
      'task',
      '6',
      { title: 'Scoped Task', status: 'active' },
      'my-scope',
    );

    // Without scope - should not include scoped entity
    const withoutScope = cache.query('task');
    expect(withoutScope.find((e) => e.id === '6')).toBeUndefined();

    // With scope - should include
    const withScope = cache.query('task', undefined, {
      scopes: ['global', 'my-scope'],
    });
    expect(withScope.find((e) => e.id === '6')).toBeDefined();
  });
});

// ============================================================================
// QueryCache - Subscription Tests
// ============================================================================

describe('QueryCache - Subscriptions', () => {
  let cache: QueryCache;

  beforeEach(() => {
    cache = new QueryCache();
  });

  test('subscribe notifies on set', () => {
    let notified = false;
    // eslint-disable-next-line typescript/no-explicit-any -- Test needs to capture callback data
    let receivedData: any = null;

    cache.subscribe<{ name: string }>('user', '1', (entry) => {
      notified = true;
      receivedData = entry.data;
    });

    cache.set('user', '1', { name: 'Alice' });

    expect(notified).toBe(true);
    expect(receivedData).toEqual({ name: 'Alice' });
  });

  test('subscribe notifies on status change', () => {
    let callCount = 0;

    cache.subscribe('user', '1', () => {
      callCount++;
    });

    cache.set('user', '1', { name: 'Alice' });
    cache.setStatus('user', '1', 'error');

    expect(callCount).toBe(2);
  });

  test('subscribe notifies on optimistic update', () => {
    let notified = false;

    cache.subscribe('user', '1', () => {
      notified = true;
    });

    cache.setOptimistic('user', '1', { name: 'Optimistic' });

    expect(notified).toBe(true);
  });

  test('unsubscribe stops notifications', () => {
    let callCount = 0;

    const unsubscribe = cache.subscribe('user', '1', () => {
      callCount++;
    });

    cache.set('user', '1', { name: 'First' });
    expect(callCount).toBe(1);

    unsubscribe();

    cache.set('user', '1', { name: 'Second' });
    expect(callCount).toBe(1); // Should not increase
  });

  test('subscribeToType notifies for all entities of type', () => {
    const notifications: string[] = [];

    cache.subscribeToType('user', (entry) => {
      notifications.push(entry.id);
    });

    cache.set('user', '1', { name: 'Alice' });
    cache.set('user', '2', { name: 'Bob' });
    cache.set('post', '1', { title: 'Hello' }); // Different type

    expect(notifications).toEqual(['1', '2']);
  });

  test('observer failures preserve writes, remaining delivery and the original write error', () => {
    const scheduled: VoidFunction[] = [];
    const originalQueueMicrotask = globalThis.queueMicrotask;
    globalThis.queueMicrotask = (callback) => {
      scheduled.push(callback);
    };
    try {
      const delivered: string[] = [];
      const observerError = new Error('observer failed');
      const writeError = new Error('write failed');
      cache.subscribe('user', '1', () => {
        throw observerError;
      });
      cache.subscribe('user', '1', () => {
        delivered.push('same key');
      });
      cache.subscribeToType('user', () => {
        throw observerError;
      });
      cache.subscribeToType('user', (entry) => {
        delivered.push(`type:${entry.id}`);
      });
      cache.subscribe('user', '2', () => {
        delivered.push('other key');
      });
      cache.subscribeChanges(() => {
        throw observerError;
      });
      cache.subscribeChanges((keys) => {
        delivered.push([...keys].join(','));
      });

      expect(() =>
        cache.transaction(() => {
          cache.set('user', '1', { name: 'Alice' });
          cache.set('user', '2', { name: 'Bob' });
          throw writeError;
        }),
      ).toThrow(writeError);
      expect(cache.get('user', '2')?.data).toEqual({ name: 'Bob' });
      expect(delivered).toEqual([
        'same key',
        'type:1',
        'other key',
        'type:2',
        'user:1,user:2',
      ]);
      expect(scheduled).toHaveLength(4);
      for (const report of scheduled) expect(report).toThrow(observerError);

      delivered.length = 0;
      scheduled.length = 0;
      cache.set('user', '1', { name: 'Updated' });
      expect(delivered).toEqual(['same key', 'type:1', 'user:1']);
      expect(scheduled).toHaveLength(3);
      for (const report of scheduled) expect(report).toThrow(observerError);
    } finally {
      globalThis.queueMicrotask = originalQueueMicrotask;
    }
  });
});
