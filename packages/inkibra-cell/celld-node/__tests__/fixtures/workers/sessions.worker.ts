// A Worker that keeps sessions in Workers KV, written as for Cloudflare.

type KV = {
  get(key: string, options?: unknown): Promise<unknown>;
  getWithMetadata(
    key: string,
    options?: unknown,
  ): Promise<{ value: unknown; metadata: unknown }>;
  put(
    key: string,
    value: unknown,
    options?: { metadata?: unknown; expirationTtl?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: {
    prefix?: string;
    limit?: number;
    cursor?: string;
  }): Promise<{
    keys: { name: string; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
  }>;
};
type Env = { SESSIONS: KV };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const key = url.searchParams.get('key') ?? '';
    try {
      if (url.pathname === '/put') {
        const ttl = url.searchParams.get('ttl');
        await env.SESSIONS.put(key, await request.text(), {
          metadata: { by: url.searchParams.get('by') ?? 'anon' },
          ...(ttl === null ? {} : { expirationTtl: Number(ttl) }),
        });
        return Response.json({ stored: key });
      }
      if (url.pathname === '/get')
        return Response.json(await env.SESSIONS.getWithMetadata(key));
      if (url.pathname === '/json')
        return Response.json({ value: await env.SESSIONS.get(key, 'json') });
      if (url.pathname === '/delete') {
        await env.SESSIONS.delete(key);
        return Response.json({ deleted: key });
      }
      if (url.pathname === '/list') {
        const cursor = url.searchParams.get('cursor');
        return Response.json(
          await env.SESSIONS.list({
            prefix: url.searchParams.get('prefix') ?? '',
            limit: Number(url.searchParams.get('limit') ?? 1000),
            ...(cursor === null ? {} : { cursor }),
          }),
        );
      }
      // Bytes in, the same bytes out.
      if (url.pathname === '/bytes') {
        await env.SESSIONS.put(key, await request.arrayBuffer());
        return new Response(
          (await env.SESSIONS.get(key, 'arrayBuffer')) as ArrayBuffer,
        );
      }
      return new Response('Not found', { status: 404 });
    } catch (error) {
      return Response.json(
        { error: error instanceof Error ? error.message : String(error) },
        { status: 400 },
      );
    }
  },
};
