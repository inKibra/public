import { describe, expect, test } from 'bun:test';
import {
  buildRequestContext,
  getCookie,
  getHeader,
  getPathParam,
  getQueryParam,
  getQueryParams,
  getRequestHostname,
  getRequestPath,
} from '@inkibra/router-runtime';

describe('request-context', () => {
  test('buildRequestContext parses cookies, path params, and query params', () => {
    const request = new Request(
      'http://localhost/api/items/42?sort=asc&limit=10',
      {
        method: 'GET',
        headers: {
          Cookie: 'token=abc%20123; theme=dark',
          'X-Trace-ID': 'trace-1',
        },
      },
    );

    const ctx = buildRequestContext(request, { itemId: '42' });

    expect(getCookie(ctx, 'token')).toBe('abc 123');
    expect(getCookie(ctx, 'theme')).toBe('dark');
    expect(getPathParam(ctx, 'itemId')).toBe('42');
    expect(getQueryParam(ctx, 'sort')).toBe('asc');
    expect(getQueryParam(ctx, 'limit')).toBe('10');
    expect(getHeader(ctx, 'x-trace-id')).toBe('trace-1');
    expect(getQueryParams(ctx)).toEqual({ sort: 'asc', limit: '10' });
  });

  test('handles missing cookie header', () => {
    const request = new Request('http://localhost/health', { method: 'GET' });
    const ctx = buildRequestContext(request);

    expect(getCookie(ctx, 'session')).toBeUndefined();
    expect(getQueryParams(ctx)).toEqual({});
  });

  test('resolves request hostname with fail-closed forwarded-host trust', () => {
    const request = new Request('https://origin.internal/tt?source=test', {
      headers: {
        'x-forwarded-host': ' public.example.com:443, proxy.internal ',
        'x-site-driver-forwarded-token': 'trusted-token',
      },
    });

    expect(getRequestHostname(request)).toBe('origin.internal');
    expect(getRequestHostname(request, 'trusted-token')).toBe(
      'public.example.com',
    );
    expect(getRequestHostname(request, 'wrong-token')).toBe('origin.internal');
    expect(
      getRequestHostname(
        new Request('https://origin.internal/tt?source=test', {
          headers: { 'x-forwarded-host': 'forged.example.com' },
        }),
        'trusted-token',
      ),
    ).toBe('origin.internal');
    expect(getRequestPath(request)).toBe('/tt?source=test');
  });
});
