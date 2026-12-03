import { afterEach, expect, test, vi } from 'bun:test';
import './dom';

afterEach(() => vi.useRealTimers());

test('timer callbacks survive fake-clock restoration after cancelling a nested callback', async () => {
  vi.useFakeTimers();
  let nested: Parameters<typeof clearTimeout>[0];
  setTimeout(() => {
    nested = setTimeout(() => {
      throw new Error('cancelled callback ran');
    }, 0);
  }, 0);
  vi.advanceTimersByTime(0);
  clearTimeout(nested);
  vi.useRealTimers();

  vi.useFakeTimers();
  const calls: string[] = [];
  setTimeout(() => calls.push('next fake clock'), 0);
  vi.advanceTimersByTime(0);
  expect(calls).toEqual(['next fake clock']);
  vi.useRealTimers();

  // Real scheduling is the contract here: advancing fake time cannot prove restoration.
  const completed = Promise.withResolvers<void>();
  setTimeout(() => {
    calls.push('real clock');
    completed.resolve();
  }, 0);
  await completed.promise;
  expect(calls).toEqual(['next fake clock', 'real clock']);
});
