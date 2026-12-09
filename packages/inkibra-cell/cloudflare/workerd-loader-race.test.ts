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
          deliverReceive?.([{ kind: 'result', call: 2, value: 'from-early-result' }]);
          call2ResultDelivered = true;
          await new Promise<void>((r) => {
            releaseCall2Response = r;
          });
        }
        return Response.json({ call });
      }
      if (path === '/receive') {
        const events = await new Promise<unknown[]>((resolve) => {
          deliverReceive = resolve;
        });
        deliverReceive = undefined;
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
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;

    // Start call 1 so BridgeClient's /receive loop is actively pumping.
    const p1 = ep.ask!('one');
    while (deliverReceive === undefined) await Bun.sleep(1);

    // Start call 2 concurrently: its result arrives on /receive BEFORE POST /call answers.
    const p2 = ep.ask!('two');
    while (!call2ResultDelivered || releaseCall2Response === undefined) await Bun.sleep(1);
    await Bun.sleep(5);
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
              { kind: 'chunk', stream: 's1', data: Buffer.from('hello').toString('base64') },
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
      .get('inference', () => ({ mainModule: 'main.js', modules: { 'main.js': '' } }))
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
      .get('inference', () => ({ mainModule: 'main.js', modules: { 'main.js': '' } }))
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
    let loads = 0;

    const reach = async (request: Request): Promise<Response> => {
      const path = new URL(request.url).pathname;
      const body = (await request.json()) as { client: string };
      if (path === '/load') {
        loads++;
        knownClients.add(body.client);
        return Response.json({});
      }
      if (!knownClients.has(body.client)) {
        return new Response('unknown client', { status: 410 });
      }
      if (path === '/call') return Response.json({ call: 1 });
      if (path === '/receive') {
        return Response.json({ events: [{ kind: 'result', call: 1, value: 'recovered' }] });
      }
      return Response.json({});
    };

    const loader = workerdLoaderBinding(reach);
    const ep = loader
      .get('inference', () => ({ mainModule: 'main.js', modules: { 'main.js': '' } }))
      .getEntrypoint() as Record<string, (...a: unknown[]) => Promise<unknown>>;

    expect(await ep.ask!('first')).toBe('recovered');
    // Simulate Hub eviction wiping all known clients.
    knownClients.clear();
    expect(await ep.ask!('after-evict')).toBe('recovered');
    expect(loads).toBe(2);
  });
});
