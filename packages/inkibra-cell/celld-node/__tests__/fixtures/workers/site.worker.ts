// A Worker with static assets, written as for Cloudflare: the platform
// answers a path that is a file; the Worker answers the rest, and reads an
// asset itself through `env.ASSETS`.

type Env = { ASSETS: { fetch(input: Request | string): Promise<Response> } };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/api/hello')
      return Response.json({ from: 'worker', method: request.method });
    // The Worker wraps an asset the platform would also have served.
    if (url.pathname === '/api/about') {
      const page = await env.ASSETS.fetch(new Request(new URL('/about', url)));
      return new Response(`${await page.text()}<!-- by the worker -->`, {
        status: page.status,
        headers: {
          'content-type': page.headers.get('content-type') ?? '',
          'x-asset-status': String(page.status),
        },
      });
    }
    // A large file read through ASSETS: in how many parts it arrives, and
    // a checksum of its bytes.
    if (url.pathname === '/api/huge') {
      const file = await env.ASSETS.fetch(
        new Request(new URL('/huge.bin', url)),
      );
      const reader = (file.body as ReadableStream<Uint8Array>).getReader();
      let parts = 0;
      let bytes = 0;
      let sum = 0;
      for (;;) {
        const read = await reader.read();
        if (read.done) break;
        parts += 1;
        bytes += read.value.length;
        for (const byte of read.value) sum = (sum + byte) % 4_294_967_296;
      }
      return Response.json({ status: file.status, parts, bytes, sum });
    }
    if (url.pathname === '/api/missing') {
      const page = await env.ASSETS.fetch(
        new Request(new URL('/nothing-here', url)),
      );
      return Response.json({ status: page.status });
    }
    return new Response(`worker: ${request.method} ${url.pathname}`, {
      status: url.pathname.startsWith('/api/') ? 404 : 200,
      headers: { 'x-from': 'worker' },
    });
  },
};
