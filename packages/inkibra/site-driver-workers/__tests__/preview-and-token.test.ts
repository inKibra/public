import { describe, expect, test } from 'bun:test';
import {
  createPagePresentationRecord,
  putPagePresentationRecord,
} from '../lib/discovery-registry';
import { applyForwardedHostToken } from '../lib/service-token';

describe('applyForwardedHostToken (worker → origin trust token)', () => {
  test('sets the token header when the secret is bound (worker-fronted)', () => {
    const request = new Request('https://origin.internal/x', {
      headers: { 'X-Forwarded-Host': 'tenant.example.com' },
    });
    applyForwardedHostToken(request, {
      SITE_DRIVER_FORWARDED_HOST_TOKEN: 'sekret',
    });
    expect(request.headers.get('x-site-driver-forwarded-token')).toBe('sekret');
  });

  test('is a no-op when the secret is absent (workerless / local dev)', () => {
    const request = new Request('https://origin.internal/x');
    applyForwardedHostToken(request, {});
    expect(request.headers.get('x-site-driver-forwarded-token')).toBeNull();
  });

  test('is a no-op for an empty secret', () => {
    const request = new Request('https://origin.internal/x');
    applyForwardedHostToken(request, { SITE_DRIVER_FORWARDED_HOST_TOKEN: '' });
    expect(request.headers.get('x-site-driver-forwarded-token')).toBeNull();
  });
});

describe('putPagePresentationRecord preview TTL (B3 ephemeral-host lifecycle)', () => {
  function makeKv() {
    const puts: Array<{ key: string; options?: { expirationTtl?: number } }> =
      [];
    const kv = {
      put: async (
        key: string,
        _value: string,
        options?: { expirationTtl?: number },
      ): Promise<void> => {
        puts.push({ key, options });
      },
    };
    return { kv, puts };
  }

  const record = createPagePresentationRecord({
    host: 'preview-abc.inkibra.dev',
    path: '/p',
    canonicalUrl: 'https://preview-abc.inkibra.dev/p',
    deploymentId: 'preview-deploy',
    presentation: { title: 'Preview', sitemap: { include: true } },
  });

  test('preview worker: record written with a KV expirationTtl so dead-host records expire', async () => {
    const { kv, puts } = makeKv();
    await putPagePresentationRecord(
      kv as unknown as Parameters<typeof putPagePresentationRecord>[0],
      record,
      3600,
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]?.options?.expirationTtl).toBe(3600);
  });

  test('prod (no TTL): record written durable (no expirationTtl)', async () => {
    const { kv, puts } = makeKv();
    await putPagePresentationRecord(
      kv as unknown as Parameters<typeof putPagePresentationRecord>[0],
      record,
    );
    expect(puts).toHaveLength(1);
    expect(puts[0]?.options?.expirationTtl).toBeUndefined();
  });

  test('a zero/negative TTL is treated as durable (no expiration)', async () => {
    const { kv, puts } = makeKv();
    await putPagePresentationRecord(
      kv as unknown as Parameters<typeof putPagePresentationRecord>[0],
      record,
      0,
    );
    expect(puts[0]?.options?.expirationTtl).toBeUndefined();
  });
});
