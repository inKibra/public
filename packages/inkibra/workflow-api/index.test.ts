import { describe, expect, test } from 'bun:test';
import {
  complete,
  failure,
  sleep,
  transition,
  waitFor,
  withCapture,
} from './index';

describe('@inkibra/workflow-api protocol constructors', () => {
  test('transition and sleep preserve the stage snapshot and continuation', () => {
    const snapshot = { value: 'test' };
    expect(transition({ snapshot, next: 'nextStage' })).toEqual({
      type: 'transition',
      snapshot,
      next: 'nextStage',
      outputs: undefined,
    });
    expect(sleep(5000, { snapshot, next: 'nextStage' })).toEqual({
      type: 'sleep',
      duration: 5000,
      snapshot,
      next: 'nextStage',
      outputs: undefined,
    });
  });

  test('waitFor constructors retain token mode and timeout descriptors', () => {
    const snapshot = { id: '123' };
    const timeout = sleep('1 hour', { snapshot, next: 'timeout' });

    expect(waitFor({ token: 'test:123', snapshot, timeout })).toEqual({
      type: 'waitFor',
      tokens: ['test:123'],
      mode: 'any',
      snapshot,
      timeout,
      outputs: undefined,
    });
    expect(waitFor.all(['token1', 'token2'], { snapshot }).mode).toBe('all');
    expect(waitFor.any(['token1', 'token2'], { snapshot }).tokens).toEqual([
      'token1',
      'token2',
    ]);
  });

  test('complete and failure preserve their externally delivered payloads', () => {
    expect(complete({ result: { status: 'done', value: 42 } })).toEqual({
      type: 'complete',
      result: { status: 'done', value: 42 },
      outputs: undefined,
    });
    expect(
      failure({
        reason: 'Temporary failure',
        data: { code: 'unavailable' },
        retry: { maxAttempts: 3, backoffMs: 1000 },
      }),
    ).toEqual({
      type: 'failure',
      reason: 'Temporary failure',
      data: { code: 'unavailable' },
      retry: { maxAttempts: 3, backoffMs: 1000 },
      outputs: undefined,
    });
  });
  test('withCapture derives a stable event token from the typed snapshot', () => {
    const capture = withCapture<{ userId: string }>(
      (snapshot) => `user:${snapshot.userId}:event`,
    );
    expect(capture({ userId: '123' })).toBe('user:123:event');
  });
});
