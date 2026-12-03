// A Worker that prints: its handler and its Durable Object each say what
// they were asked to, as any code logs.

type Namespace = {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
};
type Env = { TALKER: Namespace };

export class Talker {
  async fetch(request: Request): Promise<Response> {
    const say = new URL(request.url).searchParams.get('say') ?? '';
    console.log(`object said ${say}`);
    // A structured line, with its own time, as a logging library writes one.
    console.error(
      JSON.stringify({
        level: 40,
        time: Date.now(),
        msg: `object warned ${say}`,
      }),
    );
    return Response.json({ said: say });
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const say = url.searchParams.get('say') ?? '';
    console.log(`handler said ${say}`);
    if (url.pathname === '/object')
      return env.TALKER.get(
        env.TALKER.idFromName(url.searchParams.get('name') ?? 'one'),
      ).fetch(request);
    return Response.json({ said: say });
  },
};
