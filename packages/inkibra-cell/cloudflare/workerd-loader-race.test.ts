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
});
