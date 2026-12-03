/** @jsxImportSource react */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { AwaitResult } from './await-result';

let root: Root;
beforeEach(() => {
  GlobalRegistrator.register({ url: 'https://example.com/' });
  Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', {
    configurable: true,
    value: true,
  });
  const container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  Reflect.deleteProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT');
  await GlobalRegistrator.unregister();
});

test('a settled request cannot replace a live overlay, and rollback restores committed data', async () => {
  const request = Promise.withResolvers<string>();
  await act(async () => {
    root.render(
      <AwaitResult
        resolve={request.promise}
        currentValue="optimistic"
        optimistic
      >
        {(value, state) => `${state.phase}:${value}`}
      </AwaitResult>,
    );
  });
  expect(document.body.textContent).toBe('optimistic:optimistic');
  await act(async () => {
    request.resolve('committed');
  });
  expect(document.body.textContent).toBe('optimistic:optimistic');
  await act(async () => {
    root.render(
      <AwaitResult resolve={request.promise} currentValue="committed">
        {(value, state) => `${state.phase}:${value}`}
      </AwaitResult>,
    );
  });
  expect(document.body.textContent).toBe('success:committed');
});

test('a first request failure with cached data renders the ongoing error state', async () => {
  const request = Promise.withResolvers<string>();
  await act(async () => {
    root.render(
      <AwaitResult
        resolve={request.promise}
        currentValue="cached"
        ongoingError={(error, value) => `${error.message}:${value}`}
      >
        {(value, state) => `${state.phase}:${value}`}
      </AwaitResult>,
    );
  });
  expect(document.body.textContent).toBe('revalidating:cached');
  await act(async () => {
    request.reject(new Error('offline'));
  });
  expect(document.body.textContent).toBe('offline:cached');
});
