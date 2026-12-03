// A Worker whose responses name their length (`content-length`), as a
// download or a release file does on Workers: a body of bytes, a body
// streamed whole or as it is written, and a Durable Object's body written
// as it is read, passed on by the Worker.

const BODY = new TextEncoder().encode('x'.repeat(4096));

/** Half now, half a moment later, its length named. */
function written(): Response {
  return new Response(
    new ReadableStream({
      async start(controller) {
        controller.enqueue(BODY.slice(0, 2048));
        await new Promise((done) => setTimeout(done, 50));
        controller.enqueue(BODY.slice(2048));
        controller.close();
      },
    }),
    {
      headers: {
        'content-length': String(BODY.length),
        'x-length': String(BODY.length),
      },
    },
  );
}

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};

export class Writer {
  fetch(): Response {
    return written();
  }
}

export default {
  fetch(
    request: Request,
    env: { WRITER: Namespace },
  ): Response | Promise<Response> {
    const path = new URL(request.url).pathname;
    const headers = {
      'content-length': String(BODY.length),
      'x-length': String(BODY.length),
    };
    if (path === '/bytes') return new Response(BODY, { headers });
    if (path === '/object')
      return env.WRITER.get(env.WRITER.idFromName('one')).fetch(request);
    if (path === '/stream')
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(BODY);
            controller.close();
          },
        }),
        { headers },
      );
    // Written as it is read.
    return written();
  },
};
