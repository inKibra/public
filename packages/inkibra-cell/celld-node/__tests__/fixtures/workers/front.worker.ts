// The Workers drill's front door: a Worker that forwards to another Worker
// over a service binding, and reaches that Worker's Durable Objects through
// a namespace binding (`script_name` on Workers).

type Fetcher = {
  fetch(input: Request | string, init?: RequestInit): Promise<Response>;
};
type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): Fetcher;
};
type Env = {
  SHOP: Fetcher;
  SHOP_COUNTER: Namespace;
  SHOP_ROOM: Namespace;
  API_TOKEN?: string;
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/shop/')) {
      const forwarded = new URL(request.url);
      forwarded.pathname = url.pathname.slice('/shop'.length);
      return env.SHOP.fetch(new Request(forwarded, request));
    }
    // A request's body to the shop's object as it arrives (compatibility checks).
    if (url.pathname === '/object-arrivals')
      return env.SHOP_COUNTER.get(env.SHOP_COUNTER.idFromName('uploads')).fetch(
        'https://counter.internal/arrivals',
        { method: 'POST', body: request.body, duplex: 'half' } as RequestInit,
      );
    if (url.pathname === '/counter') {
      const key = url.searchParams.get('key') ?? 'main';
      return env.SHOP_COUNTER.get(env.SHOP_COUNTER.idFromName(key)).fetch(
        'https://counter.internal/read',
      );
    }
    // A client's WebSocket for a room the shop Worker hosts: this Worker holds the connection.
    if (url.pathname === '/room')
      return env.SHOP_ROOM.get(
        env.SHOP_ROOM.idFromName(url.searchParams.get('room') ?? 'lobby'),
      ).fetch(request);
    if (url.pathname === '/whoami')
      return Response.json({ hasToken: typeof env.API_TOKEN === 'string' });
    if (url.pathname === '/arm-call' || url.pathname === '/alarm-calls')
      return env.SHOP_COUNTER.get(env.SHOP_COUNTER.idFromName('alarmed')).fetch(
        `https://counter.internal${url.pathname}`,
      );
    if (
      url.pathname === '/wait' ||
      url.pathname === '/watch' ||
      url.pathname === '/notify'
    )
      return env.SHOP_COUNTER.get(env.SHOP_COUNTER.idFromName('poll')).fetch(
        `https://counter.internal${url.pathname}${url.search}`,
      );
    if (url.pathname === '/write-then-call')
      return env.SHOP_COUNTER.get(env.SHOP_COUNTER.idFromName('writer')).fetch(
        `https://counter.internal/write-then-call?id=${url.searchParams.get('id') ?? '1'}`,
      );
    // A call that gives up, from this Worker's handler and from the shop's object.
    if (url.pathname === '/patience') {
      const slow = url.searchParams.get('slow') ?? '8000';
      const within = url.searchParams.get('within') ?? '1000';
      if (url.searchParams.get('from') === 'object')
        return env.SHOP_COUNTER.get(
          env.SHOP_COUNTER.idFromName('patience'),
        ).fetch(
          `https://counter.internal/patience?slow=${slow}&within=${within}`,
        );
      const started = Date.now();
      try {
        const answer = await env.SHOP.fetch(
          `https://shop.internal/slow?ms=${slow}`,
          {
            signal: AbortSignal.timeout(Number(within)),
          },
        );
        return Response.json({
          answered: answer.status,
          ms: Date.now() - started,
        });
      } catch (error) {
        return Response.json({
          aborted: error instanceof Error ? error.name : String(error),
          ms: Date.now() - started,
        });
      }
    }
    return new Response('Not found', { status: 404 });
  },
};
