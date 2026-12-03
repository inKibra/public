// The drill's container: an HTTP server on 8080.
//   GET  /            who it is (an id made when it started), its GREETING, the Host it was asked for
//   POST /echo        the body back
//   GET  /drip        three parts, 700 ms apart (a response written as it goes)
//   GET  /hang        never answers; /hang?head=1 answers its head and one part, then nothing
//   POST /exit?code=  ends the process with that code
//   GET  /ws          a WebSocket: says `hello <GREETING>`, then echoes each message as `echo:<message>`
//   POST /out?url=    the container's own request to `url` (the body, if any, goes with it):
//                     its status and text, or why it failed; HTTPS trusts the CA at Cloudflare's path
//   GET  /lookup?name= the container's own DNS lookup (IPv4), or why it failed
//   POST /file?path=   writes the body to `path`; GET reads it; DELETE removes it
//                      (each answers `{ ok, text?, error? }`)
// and on 9090 a raw TCP echo: each line back as `tcp:<line>`.
const instance = crypto.randomUUID();
Bun.listen({
  hostname: '0.0.0.0',
  port: 9090,
  socket: {
    data(socket, data) {
      for (const line of data.toString().split('\n'))
        if (line !== '') socket.write(`tcp:${line}\n`);
    },
  },
});
Bun.serve({
  port: 8080,
  hostname: '0.0.0.0',
  websocket: {
    open(ws) {
      ws.send(`hello ${process.env.GREETING ?? ''}`);
    },
    message(ws, message) {
      ws.send(
        `echo:${typeof message === 'string' ? message : new TextDecoder().decode(message)}`,
      );
    },
  },
  async fetch(request, server) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (server.upgrade(request)) return undefined;
      return new Response('expected a WebSocket', { status: 426 });
    }
    if (url.pathname === '/echo')
      return new Response(await request.text(), {
        headers: { 'x-instance': instance },
      });
    if (url.pathname === '/hang') {
      if (url.searchParams.get('head') !== '1')
        return new Promise<Response>(() => {});
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('started '));
          },
        }),
      );
    }
    if (url.pathname === '/drip') {
      const encoder = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(controller) {
            for (const word of ['one', 'two', 'three']) {
              controller.enqueue(encoder.encode(`${word} `));
              if (word !== 'three') await Bun.sleep(700);
            }
            controller.close();
          },
        }),
      );
    }
    if (url.pathname === '/out') {
      const target = url.searchParams.get('url') ?? '';
      const ca = Bun.file('/etc/cloudflare/certs/cloudflare-containers-ca.crt');
      const body = request.method === 'POST' ? await request.text() : '';
      try {
        const response = await fetch(target, {
          method: body === '' ? 'GET' : 'POST',
          ...(body === '' ? {} : { body }),
          signal: AbortSignal.timeout(8000),
          ...((await ca.exists()) ? { tls: { ca: await ca.text() } } : {}),
        });
        return Response.json({
          status: response.status,
          text: await response.text(),
        });
      } catch (error) {
        return Response.json({ error: String(error) });
      }
    }
    if (url.pathname === '/ws-out') {
      // The container's own WebSocket to `url`: it sends `one` and `two`,
      // then closes once it heard two messages back.
      const heard: string[] = [];
      try {
        const closed = await new Promise<{ code: number }>(
          (resolve, reject) => {
            const socket = new WebSocket(url.searchParams.get('url') ?? '');
            const timer = setTimeout(
              () => reject(new Error('timed out')),
              8000,
            );
            socket.addEventListener('open', () => {
              socket.send('one');
              socket.send('two');
            });
            socket.addEventListener('message', (event) => {
              heard.push(String(event.data));
              if (heard.length === 2) socket.close(1000, 'done');
            });
            socket.addEventListener('close', (event) => {
              clearTimeout(timer);
              resolve({ code: event.code });
            });
            socket.addEventListener('error', () => {
              clearTimeout(timer);
              reject(new Error('the WebSocket failed'));
            });
          },
        );
        return Response.json({ heard, code: closed.code });
      } catch (error) {
        return Response.json({ heard, error: String(error) });
      }
    }
    if (url.pathname === '/lookup') {
      try {
        const answers = await Promise.race([
          Bun.dns.lookup(url.searchParams.get('name') ?? '', { family: 4 }),
          Bun.sleep(4000).then(() => {
            throw new Error('timed out');
          }),
        ]);
        return Response.json({ address: answers[0]?.address ?? null });
      } catch (error) {
        return Response.json({ error: String(error) });
      }
    }
    if (url.pathname === '/file') {
      const path = url.searchParams.get('path') ?? '';
      const { mkdir, readFile, rm, writeFile } =
        await import('node:fs/promises');
      try {
        if (request.method === 'POST') {
          await mkdir(path.slice(0, path.lastIndexOf('/')), {
            recursive: true,
          });
          await writeFile(path, await request.text());
          return Response.json({ ok: true });
        }
        if (request.method === 'DELETE') {
          await rm(path);
          return Response.json({ ok: true });
        }
        return Response.json({ ok: true, text: await readFile(path, 'utf8') });
      } catch (error) {
        return Response.json({ ok: false, error: String(error) });
      }
    }
    if (url.pathname === '/exit') {
      setTimeout(
        () => process.exit(Number(url.searchParams.get('code') ?? 0)),
        50,
      );
      return Response.json({ exiting: true });
    }
    return Response.json({
      instance,
      greeting: process.env.GREETING ?? null,
      host: request.headers.get('host'),
      object: process.env.CLOUDFLARE_DURABLE_OBJECT_ID ?? null,
    });
  },
});
