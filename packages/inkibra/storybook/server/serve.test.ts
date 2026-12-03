import { afterEach, describe, expect, test } from 'bun:test';
import {
  jitBundleResponse,
  parsePortValue,
  resolvePort,
  resolveStaticAssetPath,
  validatePort,
} from './serve';

const originalPort = process.env.PORT;

afterEach(() => {
  if (originalPort === undefined) {
    delete process.env.PORT;
  } else {
    process.env.PORT = originalPort;
  }
});

describe('storybook port parsing', () => {
  test('preserves configured port, PORT, and fallback precedence', () => {
    process.env.PORT = '7777';

    expect(resolvePort(6106)).toBe(6106);
    expect(resolvePort(undefined)).toBe(7777);

    delete process.env.PORT;
    expect(resolvePort(undefined)).toBe(6006);
  });

  test('rejects malformed string ports instead of accepting parseInt prefixes', () => {
    expect(() => parsePortValue('6006foo', 'PORT')).toThrow(
      /Invalid PORT port/,
    );
    expect(() => parsePortValue('not-a-port', 'PORT')).toThrow(
      /Invalid PORT port/,
    );
    expect(() => parsePortValue('', 'PORT')).toThrow(/Invalid PORT port/);
  });

  test('rejects a missing explicit --port value', () => {
    expect(() => parsePortValue(undefined, '--port')).toThrow(
      /Invalid --port port: expected an integer from 1 to 65535, received undefined/,
    );
  });

  test('rejects non-integer and out-of-range numeric ports', () => {
    expect(() => validatePort(0, 'configured')).toThrow(
      /Invalid configured port/,
    );
    expect(() => validatePort(65536, 'configured')).toThrow(
      /Invalid configured port/,
    );
    expect(() => validatePort(6006.5, 'configured')).toThrow(
      /Invalid configured port/,
    );
  });
});

describe('storybook static assets', () => {
  test('resolves public assets without allowing traversal', () => {
    expect(
      resolveStaticAssetPath('/package/public', '/fonts/inkibra.woff2'),
    ).toBe('/package/public/fonts/inkibra.woff2');
    expect(
      resolveStaticAssetPath('/package/public', '/../private-key'),
    ).toBeNull();
    expect(
      resolveStaticAssetPath('/package/public', '/%2e%2e/private-key'),
    ).toBeNull();
  });
});

describe('storybook JIT bundle responses', () => {
  const bundle = {
    code: new TextEncoder().encode('console.log(1);'),
    inputs: [],
    timestamp: 1700000000000,
  };

  test('serves the bundle with a validator the browser must revalidate', async () => {
    const response = jitBundleResponse(
      new Request('http://localhost/dist/chrome.js'),
      bundle,
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('ETag')).toBe('"1700000000000"');
    expect(response.headers.get('Cache-Control')).toBe('no-cache');
    expect(response.headers.get('Content-Type')).toBe('application/javascript');
    expect(await response.text()).toBe('console.log(1);');
  });

  test('answers a revalidation of the current build with 304 and no body', async () => {
    const current = jitBundleResponse(
      new Request('http://localhost/dist/chrome.js', {
        headers: { 'If-None-Match': '"1700000000000"' },
      }),
      bundle,
    );
    const rebuilt = jitBundleResponse(
      new Request('http://localhost/dist/chrome.js', {
        headers: { 'If-None-Match': '"1699999999999"' },
      }),
      bundle,
    );

    expect(current.status).toBe(304);
    expect(await current.text()).toBe('');
    expect(rebuilt.status).toBe(200);
  });
});
