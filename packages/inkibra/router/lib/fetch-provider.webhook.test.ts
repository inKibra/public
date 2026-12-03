import { expect, test } from 'bun:test';
import initLogger from '@inkibra/logger';
import { FetchProvider } from './fetch-provider';
import { Ok, Err } from './result';
import type { WebhookClientCodec } from './webhook-client';

const tokenCodec: WebhookClientCodec<string, string, number> = {
  encode: (token) =>
    Ok({ body: token, headers: { 'content-type': 'application/jwt' } }),
  decode: async (response) =>
    response.ok ? Ok(await response.text()) : Err(response.status),
};

test('raw webhook codecs preserve JWT bytes and HTTP refusal without API envelopes', async () => {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (request.headers.get('content-type') !== 'application/jwt')
        return new Response(null, { status: 415 });
      if ((await request.text()) !== 'signed.payload+é\r\n')
        return new Response(null, { status: 401 });
      return new Response('accepted', { status: 202 });
    },
  });
  try {
    const provider = new FetchProvider({
      baseUrl: server.url.origin,
      appName: 'webhook-test',
      logger: initLogger('webhook-test'),
      fetch: (request) => fetch(request),
    });
    const handler = provider.createWebhookHandler(
      { method: 'POST', path: '/operation' },
      tokenCodec,
    );
    expect(await handler.execute('signed.payload+é\r\n')).toEqual(
      Ok('accepted'),
    );
    expect(await handler.execute('wrong')).toEqual(Err(401));
  } finally {
    await server.stop(true);
  }
});

test('webhook deadline covers response decoding after headers arrive', async () => {
  const server = Bun.serve({
    port: 0,
    fetch() {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('unfinished'));
          },
        }),
      );
    },
  });
  try {
    const provider = new FetchProvider({
      baseUrl: server.url.origin,
      appName: 'webhook-deadline-test',
      logger: initLogger('webhook-deadline-test'),
      timeoutMs: 50,
      fetch: (request) => fetch(request),
    });
    const handler = provider.createWebhookHandler(
      { method: 'POST', path: '/operation' },
      tokenCodec,
    );
    expect(await handler.execute('signed')).toMatchObject({
      type: 'Err',
      error: { type: 'TimeoutError', timeoutMs: 50 },
    });
  } finally {
    await server.stop(true);
  }
});
