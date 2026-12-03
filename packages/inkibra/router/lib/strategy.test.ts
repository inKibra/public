import { afterEach, describe, expect, test } from 'bun:test';
import { clearAllCaches, preloadComponent, strategy } from './strategy';

afterEach(() => clearAllCaches());

describe('strategy preloading', () => {
  test('deduplicates concurrent imports', async () => {
    const deferred = Promise.withResolvers<{ default: () => null }>();
    let importCount = 0;
    const component = () => null;
    const ref = strategy.lazy(() => {
      importCount += 1;
      return deferred.promise;
    });

    const first = preloadComponent(ref);
    const second = preloadComponent(ref);
    expect(importCount).toBe(1);

    deferred.resolve({ default: component });
    expect(await first).toBe(component);
    expect(await second).toBe(component);
  });

  test('allows a failed import to be retried', async () => {
    let importCount = 0;
    const component = () => null;
    const ref = strategy.lazy(() => {
      importCount += 1;
      return importCount === 1
        ? Promise.reject(new Error('temporary failure'))
        : Promise.resolve({ default: component });
    });

    await expect(preloadComponent(ref)).rejects.toThrow('temporary failure');
    expect(await preloadComponent(ref)).toBe(component);
    expect(importCount).toBe(2);
  });
});
