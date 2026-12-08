import { expect, test } from 'bun:test';
import { installWorkersGlobals } from './websockets';

test('a Worker on Cell reads navigator.language as it does on Workers', () => {
  installWorkersGlobals();
  expect(navigator.language).toBe('en');
});
