// The application's HTTP entry, written as plain Bun code. The app process
// entry binds it to the host's private socket; the port here is ignored.

import { orders } from './resources';

const stats = {
  aborted: 0,
  cancelled: 0,
  completed: 0,
  lastAbortAt: 0,
  lastCancelAt: 0,
};
const encoder = new TextEncoder();

Bun.serve({
  port: 3000,
  async fetch(request, server) {
    const url = new URL(request.url);
    request.signal.addEventListener('abort', () => {
      stats.aborted++;
      stats.lastAbortAt = Date.now();
    });
    switch (url.pathname) {
      case '/stream': {
        // n chunks, `gap` ms apart: arrives incrementally only if nothing buffers it.
        const n = Number(url.searchParams.get('n') ?? '20');
        const gap = Number(url.searchParams.get('gap') ?? '20');
        let i = 0;
        let timer: ReturnType<typeof setTimeout> | undefined;
        return new Response(
          new ReadableStream({
            start(controller) {
              const next = () => {
                if (i === n) {
                  stats.completed++;
                  controller.close();
                  return;
                }
                controller.enqueue(
                  encoder.encode(
                    `${JSON.stringify({ i: i++, t: Date.now() })}\n`,
                  ),
                );
                timer = setTimeout(next, gap);
              };
              next();
            },
            cancel() {
              clearTimeout(timer);
              stats.cancelled++;
              stats.lastCancelAt = Date.now();
            },
          }),
          { headers: { 'content-type': 'application/x-ndjson' } },
        );
      }
      case '/sse': {
        const n = Number(url.searchParams.get('n') ?? '10');
        let i = 0;
        return new Response(
          new ReadableStream({
            async pull(controller) {
              if (i === n) return controller.close();
              await Bun.sleep(5);
              controller.enqueue(
                encoder.encode(
                  `id: ${i}\ndata: ${JSON.stringify({ i, t: Date.now() })}\n\n`,
                ),
              );
              i++;
            },
          }),
          {
            headers: {
              'content-type': 'text/event-stream',
              'cache-control': 'no-cache',
            },
          },
        );
      }
      case '/upload': {
        // A streamed request body: count it as it arrives.
        const hash = new Bun.CryptoHasher('sha256');
        let bytes = 0;
        let chunks = 0;
        const firstChunkAt: number[] = [];
        for await (const chunk of request.body ?? []) {
          if (chunks === 0) firstChunkAt.push(Date.now());
          bytes += chunk.byteLength;
          chunks++;
          hash.update(chunk);
        }
        return Response.json({
          bytes,
          chunks,
          sha256: hash.digest('hex'),
          firstChunkAt: firstChunkAt[0],
        });
      }
      case '/slow': {
        const ms = Number(url.searchParams.get('ms') ?? '500');
        await Bun.sleep(ms);
        return Response.json({ slept: ms });
      }
      case '/ws':
        if (server.upgrade(request)) return undefined;
        return new Response('upgrade expected', { status: 426 });
      case '/stats':
        return Response.json(stats);
      case '/orders': {
        // A cell call from a route: the response leaves through the cell's output gate.
        const id = Number(url.searchParams.get('id'));
        const key = url.searchParams.get('key') ?? 'web';
        return Response.json(await orders.get(key).put(id));
      }
      default:
        return new Response('not found', { status: 404 });
    }
  },
  websocket: {
    message(ws, message) {
      ws.send(message);
    },
  },
});
