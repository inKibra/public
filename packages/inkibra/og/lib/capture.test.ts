import { describe, expect, test } from 'bun:test';
import {
  buildBrowserRenderingScreenshotRequest,
  captureOgImageWithRestApi,
  normalizeOgCaptureRequest,
  type OgFetch,
} from './capture';

describe('OG capture helpers', () => {
  test('builds URL-only Browser Rendering screenshot payloads from request data', () => {
    const request = normalizeOgCaptureRequest({
      tenantId: 'tonetempo',
      pageUrl: 'https://tonetempo.example/blog/october-playlist',
      viewport: { width: 1200, height: 630, deviceScaleFactor: 2 },
    });

    const payload = buildBrowserRenderingScreenshotRequest(request);

    expect(payload).toEqual({
      url: 'https://tonetempo.example/blog/october-playlist',
      viewport: {
        width: 1200,
        height: 630,
        deviceScaleFactor: 2,
      },
      screenshotOptions: {
        type: 'png',
        fullPage: false,
      },
    });
    expect(payload).not.toHaveProperty('html');
  });

  test('captures OG image bytes via Browser Rendering REST API', async () => {
    const fetcher: OgFetch = async (
      _input: Parameters<typeof fetch>[0],
      init?: Parameters<typeof fetch>[1],
    ) => {
      expect(init?.method).toBe('POST');
      expect(init?.headers).toMatchObject({
        Authorization: 'Bearer token-123',
        'Content-Type': 'application/json',
      });

      expect(typeof init?.body).toBe('string');
      if (typeof init?.body !== 'string') {
        throw new Error('expected serialized Browser Rendering request body');
      }
      const requestBody: unknown = JSON.parse(init.body);
      expect(requestBody).toEqual({
        url: 'https://tonetempo.example/blog/october-playlist',
        viewport: {
          width: 1200,
          height: 630,
          deviceScaleFactor: 1,
        },
        screenshotOptions: {
          type: 'png',
          fullPage: false,
        },
      });
      expect(requestBody).not.toHaveProperty('html');

      return new Response(new Uint8Array([1, 2, 3]), {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    };

    const result = await captureOgImageWithRestApi({
      config: {
        accountId: 'acc-123',
        apiToken: 'token-123',
      },
      request: normalizeOgCaptureRequest({
        tenantId: 'tonetempo',
        pageUrl: 'https://tonetempo.example/blog/october-playlist',
      }),
      fetcher,
    });

    expect(result.status).toBe('miss');
    if (result.status !== 'miss') {
      throw new Error('expected miss result');
    }
    expect([...result.imageBytes]).toEqual([1, 2, 3]);
    expect(result.metadata.contentType).toBe('image/png');
  });

  test('surfaces REST capture failures as explicit errors', async () => {
    const fetcher: OgFetch = async () => new Response('nope', { status: 403 });

    const result = await captureOgImageWithRestApi({
      config: {
        accountId: 'acc-123',
        apiToken: 'token-123',
      },
      request: normalizeOgCaptureRequest({
        tenantId: 'tonetempo',
        pageUrl: 'https://tonetempo.example/blog/october-playlist',
      }),
      fetcher,
    });

    expect(result).toEqual({
      status: 'error',
      reason: 'Browser Rendering screenshot failed with 403',
    });
  });
});
