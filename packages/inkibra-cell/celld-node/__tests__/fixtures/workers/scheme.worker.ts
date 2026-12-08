// A Worker that says what its request looks like: the URL it names and the
// headers it carries. Over a WebSocket (`/socket`) it says the same as its
// first frame, and at `/size` it counts its body. drills/request-scheme.ts
// reads all three.

type Socket = WebSocket & { accept?(): void };
/** Workers' pair of connected sockets. */
declare const WebSocketPair: new () => { 0: Socket; 1: Socket };

function seen(request: Request) {
  return {
    url: request.url,
    schemeHeader: request.headers.get('x-cell-scheme'),
    forwardedProto: request.headers.get('x-forwarded-proto'),
    body: null as string | null,
  };
}

export default {
  async fetch(request: Request): Promise<Response> {
    const report = seen(request);
    if (new URL(request.url).pathname === '/socket') {
      const pair = new WebSocketPair();
      const server = pair[1] as Socket;
      server.accept?.();
      server.send(JSON.stringify(report));
      return new Response(null, {
        status: 101,
        webSocket: pair[0],
      } as ResponseInit);
    }
    if (new URL(request.url).pathname === '/size') {
      let bytes = 0;
      const reader = request.body?.getReader();
      for (;;) {
        const part = await reader?.read();
        if (part === undefined || part.done) break;
        bytes += part.value.length;
      }
      return Response.json({ bytes });
    }
    if (request.method === 'POST') report.body = await request.text();
    return Response.json(report);
  },
};
