import { afterEach, describe, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import {
  describeReport,
  describeValue,
  installDevErrorOverlay,
  reportDevError,
} from './dev-error-overlay';

let uninstall: (() => void) | undefined;
afterEach(async () => {
  uninstall?.();
  uninstall = undefined;
  await GlobalRegistrator.unregister().catch(() => undefined);
});

describe('describeValue', () => {
  test('keeps an error nested in a plain object, which JSON prints as {}', () => {
    const error = new TypeError('Failed to fetch');
    const text = describeValue({ error });
    expect(JSON.stringify({ error })).toBe('{"error":{}}');
    expect(text).toContain('error:');
    expect(text).toContain('TypeError: Failed to fetch');
  });

  test('follows cause chains', () => {
    const error = new Error('Bundle failed to start', {
      cause: new Error('Stylesheet 404'),
    });
    expect(describeValue(error)).toContain('Caused by: Error: Stylesheet 404');
  });

  test('prints null, primitives and empty objects as themselves', () => {
    expect(describeValue({ error: null })).toBe('{ error: null }');
    expect(describeValue(42)).toBe('42');
    expect(describeValue({})).toBe('{}');
  });
});

describe('describeReport', () => {
  test('splits the first line into the summary and the rest into detail', () => {
    const entry = describeReport('console.error', [
      '[OTA] The delivered bundle failed to start.',
      { error: new Error('boom') },
    ]);
    expect(entry.summary).toContain(
      '[OTA] The delivered bundle failed to start.',
    );
    expect(entry.detail).toContain('Error: boom');
  });
});

describe('installDevErrorOverlay', () => {
  test('shows console errors and rejections in an alert panel', () => {
    GlobalRegistrator.register({ url: 'https://app.example.test/' });
    const logged: unknown[][] = [];
    const original = console.error;
    console.error = (...values: unknown[]) => {
      logged.push(values);
    };
    try {
      uninstall = installDevErrorOverlay();
      console.error('[OTA] failed', { error: new Error('boom') });
      reportDevError(new Error('second'));

      const host = document.querySelector('inkibra-dev-errors');
      const panel = host?.shadowRoot?.querySelector('[role=alert]');
      expect(panel?.hasAttribute('hidden')).toBe(false);
      expect(panel?.textContent).toContain('Development errors · 2');
      expect(panel?.textContent).toContain('Error: boom');
      expect(panel?.textContent).toContain('Error: second');
      // The original console still receives the call.
      expect(logged).toHaveLength(1);
    } finally {
      uninstall?.();
      uninstall = undefined;
      console.error = original;
    }
  });

  test('dismiss clears the panel and uninstall removes it', () => {
    GlobalRegistrator.register({ url: 'https://app.example.test/' });
    uninstall = installDevErrorOverlay({ captureConsoleErrors: false });
    reportDevError(new Error('once'));
    const root = document.querySelector('inkibra-dev-errors')?.shadowRoot;
    const dismiss = root?.querySelector<HTMLButtonElement>(
      'button[data-action=dismiss]',
    );
    dismiss?.click();
    expect(root?.querySelector('[role=alert]')?.hasAttribute('hidden')).toBe(
      true,
    );
    uninstall();
    uninstall = undefined;
    expect(document.querySelector('inkibra-dev-errors')).toBeNull();
  });
});
