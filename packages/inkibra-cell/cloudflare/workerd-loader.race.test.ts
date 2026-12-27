import { describe, expect, test } from 'bun:test';
import { workerdLoaderBinding } from './workerd-loader';

describe('BridgeClient concurrent /call vs /receive races', () => {
  test('buffers result event when /receive delivers it before POST /call returns {call}', async () => {
    let nextCall = 1;
    let releaseCall2Response: (() => void) | undefined;
    let deliverReceive: ((events: unknown[]) => void) | undefined;
    let call2ResultDelivered = false;

    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/load') return Response.json({});
      if (path === '/call') {
        const call = nextCall++;
        if (call === 2) {
          // Deliver call 2's result over call 1's active /receive BEFORE POST /call returns {call: 2}.
          atDelivery = receives;
          deliverReceive?.([
            { kind: 'result', call: 2, value: 'from-early-result' },
          ]);
          call2ResultDelivered = true;
          await new Promise<void>((r) => {
            releaseCall2Response = r;
          });
        }
        return Response.json({ call });
      }
      if (path === '/receive') {
        receives++;
        const events = await new Promise<unknown[]>((resolve) => {
          deliverReceive = resolve;
        });
        deliverReceive = undefined;
        return Response.json({ events });
      }
      return Response.json({});
    };
    let receives = 0;
    let atDelivery = 0;

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({
        mainModule: 'main.js',
        modules: { 'main.js': '' },
      }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;

    // Start call 1 so BridgeClient's /receive loop is actively pumping.
    const p1 = ep.ask!('one');
    while (deliverReceive === undefined) await Bun.sleep(1);

    // Start call 2 concurrently: its result arrives on /receive BEFORE POST /call answers.
    const p2 = ep.ask!('two');
    while (!call2ResultDelivered || releaseCall2Response === undefined)
      await Bun.sleep(1);
    // The client has taken that batch (holding call 2's result) once it polls
    // again, while call 1 is still pending: only then does /call answer.
    while (receives === atDelivery) await Bun.sleep(1);
    releaseCall2Response();

    expect(await p2).toBe('from-early-result');

    // Finish call 1 cleanly.
    while (deliverReceive === undefined) await Bun.sleep(1);
    deliverReceive([{ kind: 'result', call: 1, value: 'from-call-1' }]);
    expect(await p1).toBe('from-call-1');
  });

  test('starts /receive pump after registering returned stream even when #calls becomes empty', async () => {
    let receiveCount = 0;
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/load') return Response.json({});
      if (path === '/call') return Response.json({ call: 1 });
      if (path === '/receive') {
        receiveCount++;
        if (receiveCount === 1) {
          return Response.json({
            events: [
              {
                kind: 'result',
                call: 1,
                value: {
                  '\u0000': 'p',
                  status: 200,
                  statusText: 'OK',
                  headers: [],
                  body: { '\u0000': 'S', id: 's1' },
                },
              },
            ],
          });
        }
        if (receiveCount === 2) {
          return Response.json({
            events: [
              {
                kind: 'chunk',
                stream: 's1',
                data: Buffer.from('hello').toString('base64'),
              },
              { kind: 'end', stream: 's1' },
            ],
          });
        }
        return Response.json({ events: [] });
      }
      return Response.json({});
    };

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({
        mainModule: 'main.js',
        modules: { 'main.js': '' },
      }))
      .getEntrypoint();
    const resp = await ep.fetch('http://x/');
    expect(await resp.text()).toBe('hello');
  });

  test('fails active calls fast when POST /send fails instead of hanging forever', async () => {
    let deliverReceive: ((events: unknown[]) => void) | undefined;
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/load') return Response.json({});
      if (path === '/call') return Response.json({ call: 1 });
      if (path === '/send') return new Response('gone', { status: 503 });
      if (path === '/receive') {
        const events = await new Promise<unknown[]>((resolve) => {
          deliverReceive = resolve;
        });
        return Response.json({ events });
      }
      return Response.json({});
    };

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({
        mainModule: 'main.js',
        modules: { 'main.js': '' },
      }))
      .getEntrypoint();

    // POST with body triggers #send -> /send which returns 503; call MUST reject instead of hanging.
    const err = await ep
      .fetch('http://x/', { method: 'POST', body: 'payload' })
      .catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('503');
    deliverReceive?.([]);
  });

  test('rejects in-flight POST /call when #fail() fires before /call responds', async () => {
    let nextCall = 1;
    let releaseCall2: (() => void) | undefined;
    let failReceive: ((e: Error) => void) | undefined;

    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/load') return Response.json({});
      if (path === '/call') {
        const call = nextCall++;
        if (call === 2) {
          await new Promise<void>((r) => {
            releaseCall2 = r;
          });
        }
        return Response.json({ call });
      }
      if (path === '/receive') {
        await new Promise<void>((_, reject) => {
          failReceive = reject;
        });
      }
      return Response.json({});
    };

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({
        mainModule: 'main.js',
        modules: { 'main.js': '' },
      }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;

    const p1 = ep.ask!('one');
    while (failReceive === undefined) await Bun.sleep(1);

    const p2 = ep.ask!('two');
    while (releaseCall2 === undefined) await Bun.sleep(1);

    // /receive fails -> #fail() marks client dead BEFORE call 2's POST /call returns {call: 2}.
    failReceive(new Error('receive died'));
    const e1 = await p1.catch((e: Error) => e);
    expect((e1 as Error).message).toContain('receive died');

    releaseCall2();
    const e2 = await p2.catch((e: Error) => e);
    expect((e2 as Error).message).toContain('receive died');
  });

  test('reloads on a fresh BridgeClient when Hub returns 410 unknown client', async () => {
    const knownClients = new Set<string>();
    const loadedBy: string[] = [];
    let loads = 0;

    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { client: string; open?: boolean };
      if (path === '/load') {
        // As the Hub: a client it has lost is not made again by a later load.
        if (body.open !== true && !knownClients.has(body.client))
          return new Response('unknown client', { status: 410 });
        loads++;
        loadedBy.push(body.client);
        knownClients.add(body.client);
        return Response.json({});
      }
      if (!knownClients.has(body.client)) {
        return new Response('unknown client', { status: 410 });
      }
      if (path === '/call') return Response.json({ call: 1 });
      if (path === '/receive') {
        return Response.json({
          events: [{ kind: 'result', call: 1, value: 'recovered' }],
        });
      }
      return Response.json({});
    };

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({
        mainModule: 'main.js',
        modules: { 'main.js': '' },
      }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;

    expect(await ep.ask!('first')).toBe('recovered');
    // Simulate Hub eviction wiping all known clients.
    knownClients.clear();
    expect(await ep.ask!('after-evict')).toBe('recovered');
    expect(loads).toBe(2);
    // The recovery is a new client, never the evicted id made again.
    expect(loadedBy[0]).not.toBe(loadedBy[1]);
  });

  test('a call lost with the Hub runs again only when no capability had run', async () => {
    const knownClients = new Set<string>();
    let calls = 0;
    let receives = 0;
    let commits = 0;
    /** Whether the loaded code calls its capability before the Hub is lost. */
    let commitsFirst = true;
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { client: string; open?: boolean };
      if (path === '/load') {
        if (body.open !== true && !knownClients.has(body.client))
          return new Response('unknown client', { status: 410 });
        knownClients.add(body.client);
        return Response.json({});
      }
      if (!knownClients.has(body.client))
        return new Response('unknown client', { status: 410 });
      if (path === '/call') {
        calls++;
        receives = 0;
        return Response.json({ call: calls });
      }
      if (path === '/receive') {
        receives++;
        if (commitsFirst && receives === 1)
          return Response.json({
            events: [
              { kind: 'cap', id: 1, cap: 1, method: 'commit', args: [] },
            ],
          });
        if (!commitsFirst && calls > 1)
          return Response.json({
            events: [{ kind: 'result', call: calls, value: 'ran' }],
          });
        // The Hub restarts with the call running: its result is gone.
        knownClients.clear();
        return new Response('unknown client', { status: 410 });
      }
      return Response.json({});
    };
    const entrypoint = () =>
      workerdLoaderBinding(reach)
        .get('counter', () => ({
          mainModule: 'm.js',
          modules: { 'm.js': '' },
          globalOutbound: null,
          env: { STORE: { commit: async () => void commits++ } },
        }))
        .getEntrypoint() as Record<
        string,
        (...a: unknown[]) => Promise<unknown>
      >;
    const failed = await entrypoint().increment!().catch((e: Error) => e);
    expect((failed as Error).message).toContain('410');
    // It had called out: taken once, never replayed.
    expect(calls).toBe(1);
    expect(commits).toBe(1);

    // Nothing had left its isolate, which went with the Hub: it runs again.
    commitsFirst = false;
    calls = 0;
    expect(await entrypoint().increment!()).toBe('ran');
    expect(calls).toBe(2);
    expect(commits).toBe(1);
  });

  test('a call that sent a frame on an open socket is not run again', async () => {
    let calls = 0;
    const events: unknown[][] = [
      [
        { kind: 'cap', id: 1, cap: 1, method: '$fetch', args: [null] },
        { kind: 'result', call: 1, value: 'open' },
      ],
      [{ kind: 'ws', ws: 'w1', text: 'pay' }],
    ];
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/call') return Response.json({ call: ++calls });
      if (path === '/receive') {
        // (The frame is the second call's.)
        while (events.length < 2 && calls < 2) await Bun.sleep(1);
        const next = events.shift();
        if (next === undefined)
          return new Response('unknown client', { status: 410 });
        return Response.json({ events: next });
      }
      return Response.json({});
    };
    const frames: unknown[] = [];
    const webSocket = {
      send: (frame: unknown) => void frames.push(frame),
      close: () => {},
      addEventListener: () => {},
    };
    const ep = workerdLoaderBinding(reach)
      .get('w', () => ({
        mainModule: 'm.js',
        modules: { 'm.js': '' },
        globalOutbound: null,
        env: {
          OUT: {
            // (Bun's own Response does not take a `webSocket`.)
            fetch: async () => ({ webSocket }),
          },
        },
      }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;
    expect(await ep.connect!()).toBe('open');
    const failed = await ep.pay!().catch((e: Error) => e);
    expect(failed).toBeInstanceOf(Error);
    expect(frames).toEqual(['pay']);
    expect(calls).toBe(2);
  });

  test('a call refused before it ran goes again; one carrying a stream does not', async () => {
    const knownClients = new Set<string>();
    let calls = 0;
    let evict = false;
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { client: string; open?: boolean };
      if (path === '/load') {
        if (body.open !== true && !knownClients.has(body.client))
          return new Response('unknown client', { status: 410 });
        knownClients.add(body.client);
        return Response.json({});
      }
      if (evict) {
        evict = false;
        knownClients.clear();
      }
      if (!knownClients.has(body.client))
        return new Response('unknown client', { status: 410 });
      if (path === '/call') {
        calls++;
        return Response.json({ call: 1 });
      }
      if (path === '/receive')
        return Response.json({
          events: [{ kind: 'result', call: 1, value: 'ok' }],
        });
      return Response.json({});
    };
    const ep = workerdLoaderBinding(reach)
      .get('w', () => ({ mainModule: 'm.js', modules: { 'm.js': '' } }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;
    expect(await ep.ask!('first')).toBe('ok');
    // /call answers 410: never taken, so it goes again on a new client.
    evict = true;
    expect(await ep.ask!('plain')).toBe('ok');
    // The same refusal with a stream argument: its reader is taken, so no retry.
    evict = true;
    const before = calls;
    const failed = await ep.upload!(
      new ReadableStream({ start: (c) => c.close() }),
    ).catch((e: Error) => e);
    expect((failed as Error).name).toBe('LoaderNotDispatched');
    expect(calls).toBe(before);
  });

  test("a Worker's error quoting the bridge's words is the Worker's, not a reload", async () => {
    let calls = 0;
    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      if (path === '/load') return Response.json({});
      if (path === '/call') {
        calls++;
        return Response.json({ call: calls });
      }
      if (path === '/receive')
        return Response.json({
          events: [
            {
              kind: 'result',
              call: calls,
              error: {
                '\u0000': 'e',
                name: 'Error',
                message: 'nothing is loaded as get-w',
              },
            },
          ],
        });
      return Response.json({});
    };
    const ep = workerdLoaderBinding(reach)
      .get('w', () => ({ mainModule: 'm.js', modules: { 'm.js': '' } }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;
    await ep.ask!().catch(() => undefined);
    expect(calls).toBe(1);
  });
});
