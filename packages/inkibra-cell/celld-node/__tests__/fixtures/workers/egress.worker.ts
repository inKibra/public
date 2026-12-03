// A Worker whose handler, and whose Durable Object, send requests to
// whatever they are asked to: what each may reach is not theirs to say.

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Env = { NAMED: Namespace; ANYWHERE: Namespace };
/** `firstOnly`: read the answer's first piece, then cancel the rest (a model's stream left once its answer is whole). */
type Ask = { url: string; ca?: string; upload?: number; firstOnly?: boolean };

/** The authority that signed the drill's TLS peer (`bun build --define`). */
declare const __CA__: string;

/** Which process answers: a crash and a restart give a new one. */
const PROCESS = crypto.randomUUID().slice(0, 8);

/** Sends what was asked for; answers what came back, or why nothing did. */
async function send(ask: Ask): Promise<Response> {
  const started = performance.now();
  try {
    const response = await fetch(ask.url, {
      ...(ask.upload === undefined
        ? {}
        : { method: 'POST', body: new Uint8Array(ask.upload).fill(7) }),
      ...(ask.url.startsWith('https:') ? { tls: { ca: __CA__ } } : {}),
    } as RequestInit);
    if (ask.firstOnly === true && response.body !== null) {
      const reader = response.body.getReader();
      const first = await reader.read();
      await reader.cancel('enough');
      return Response.json({
        status: response.status,
        text: new TextDecoder().decode(first.value),
        cancelled: true,
        process: PROCESS,
      });
    }
    // When each piece of the body arrived: a streamed answer arrives in pieces.
    const arrived: number[] = [];
    let bytes = 0;
    let text = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      arrived.push(Math.round(performance.now() - started));
      bytes += chunk.length;
      if (text.length < 200) text += decoder.decode(chunk, { stream: true });
    }
    return Response.json({
      status: response.status,
      bytes,
      text: text.slice(0, 200),
      arrived,
      process: PROCESS,
    });
  } catch (error) {
    return Response.json({
      refused:
        error instanceof Error
          ? `${error.name}: ${error.message}`
          : String(error),
    });
  }
}

/** The same, from a Durable Object: its requests are its namespace's to allow. */
export class Sender {
  async fetch(request: Request): Promise<Response> {
    return send((await request.json()) as Ask);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === '/send') return send((await request.json()) as Ask);
    if (url.pathname === '/object') {
      const namespace =
        url.searchParams.get('namespace') === 'anywhere'
          ? env.ANYWHERE
          : env.NAMED;
      return namespace.get(namespace.idFromName('one')).fetch(request);
    }
    if (url.pathname === '/own-network') {
      // What the process has of a network of its own, and a connection it tries to make itself.
      const { readFileSync } = await import('node:fs');
      const interfaces = readFileSync('/proc/net/dev', 'utf8')
        .split('\n')
        .slice(2)
        .map((line) => line.split(':')[0]?.trim())
        .filter((name) => name !== undefined && name !== '');
      const [host, port] = (url.searchParams.get('to') ?? '').split(':');
      // Without the node's proxy: `Bun.fetch` takes it from the
      // environment, so for this one request it is not there.
      const names = ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'];
      const given = names.map((name) => process.env[name]);
      for (const name of names) delete process.env[name];
      const direct = await Bun.fetch(`http://${host}:${port}/`, {
        signal: AbortSignal.timeout(3000),
      })
        .then(
          () => 'connected',
          (error: Error & { code?: string }) =>
            `refused: ${error.code ?? error.message}`,
        )
        .finally(() => {
          for (const [at, name] of names.entries())
            if (given[at] !== undefined) process.env[name] = given[at];
        });
      return Response.json({ interfaces, direct });
    }
    return new Response('Not found', { status: 404 });
  },
};
