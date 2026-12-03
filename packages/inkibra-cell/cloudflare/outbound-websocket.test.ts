// The WebSocket client a cell uses (outbound-websocket.ts), against a real
// server, over a plain TCP connection shaped as a cell's `connect()` gives
// one. drills/websockets.ts runs it in a cell, through the node.

import { afterAll, beforeAll, expect, test } from 'bun:test';
import {
  netConnect,
  outboundWebSocket,
  upgradeFetch,
} from './outbound-websocket';

// (The connection an app process makes; a cell's is the node's.)
const connect = netConnect;
const WebSocket = outboundWebSocket(connect);

type Data = { protocol: string; auth: string | null };
let server: ReturnType<typeof Bun.serve<Data>>;
beforeAll(() => {
  server = Bun.serve<Data>({
    port: 0,
    fetch(request, bun) {
      const url = new URL(request.url);
      if (url.pathname === '/refuse')
        return new Response('who are you', {
          status: 401,
          headers: { 'x-why': 'no token' },
        });
      const offered =
        request.headers
          .get('sec-websocket-protocol')
          ?.split(',')
          .map((p) => p.trim()) ?? [];
      const protocol = offered.includes('v2') ? 'v2' : '';
      if (
        bun.upgrade(request, {
          data: { protocol, auth: request.headers.get('authorization') },
          ...(protocol === ''
            ? {}
            : { headers: { 'sec-websocket-protocol': protocol } }),
        })
      )
        return undefined;
      return new Response('not a websocket', { status: 400 });
    },
    websocket: {
      open(ws) {
        ws.send(
          JSON.stringify({ hello: ws.data.protocol, auth: ws.data.auth }),
        );
      },
      message(ws, message) {
        if (message === 'ping me') return void ws.ping('are you there');
        if (message === 'close me') return void ws.close(4001, 'as you asked');
        ws.send(message);
      },
      pong(ws, data) {
        ws.send(`pong ${data.toString()}`);
      },
    },
  });
});
afterAll(() => server.stop(true));
const url = (path = '/') => `ws://127.0.0.1:${server.port}${path}`;

/** The socket's events, in order, and a wait for the next of a kind. */
function listen(socket: InstanceType<typeof WebSocket>) {
  const seen: {
    type: string;
    data?: unknown;
    code?: number;
    reason?: string;
    wasClean?: boolean;
  }[] = [];
  const waiting: (() => void)[] = [];
  for (const type of ['open', 'message', 'close', 'error'])
    socket.addEventListener(type, (event) => {
      const e = event as MessageEvent & CloseEvent;
      seen.push({
        type,
        ...(type === 'message' ? { data: e.data } : {}),
        ...(type === 'close'
          ? { code: e.code, reason: e.reason, wasClean: e.wasClean }
          : {}),
      });
      for (const wake of waiting.splice(0)) wake();
    });
  return {
    seen,
    async next(count: number) {
      while (seen.length < count)
        await new Promise<void>((resolve) => waiting.push(resolve));
      return seen[count - 1];
    },
  };
}

test('text and bytes go and come back as themselves, of every frame length; a ping is answered', async () => {
  const socket = new WebSocket(url(), ['v1', 'v2']);
  const events = listen(socket);
  expect(await events.next(1)).toEqual({ type: 'open' });
  expect(socket.protocol).toBe('v2');
  expect(await events.next(2)).toEqual({
    type: 'message',
    data: '{"hello":"v2","auth":null}',
  });
  socket.send('héllo');
  expect((await events.next(3))?.data).toBe('héllo');
  // 7-bit, 16-bit and 64-bit lengths.
  for (const [n, size] of [100, 60_000, 200_000].entries()) {
    const bytes = new Uint8Array(size).map((_, i) => (i * 31) % 251);
    socket.send(bytes);
    const back = (await events.next(4 + n))?.data;
    expect(back).toBeInstanceOf(ArrayBuffer);
    expect(
      Buffer.compare(Buffer.from(back as ArrayBuffer), Buffer.from(bytes)),
    ).toBe(0);
  }
  socket.send('ping me');
  expect((await events.next(7))?.data).toBe('pong are you there');
  socket.close(1000, 'done');
  expect(await events.next(8)).toEqual({
    type: 'close',
    code: 1000,
    reason: 'done',
    wasClean: true,
  });
  expect(socket.readyState).toBe(WebSocket.CLOSED);
});

test("the peer's close arrives with its code and reason; a peer that is not there is an error and an unclean close", async () => {
  const socket = new WebSocket(url());
  const events = listen(socket);
  await events.next(2);
  socket.send('close me');
  expect(await events.next(3)).toEqual({
    type: 'close',
    code: 4001,
    reason: 'as you asked',
    wasClean: true,
  });

  const nobody = listen(new WebSocket('ws://127.0.0.1:1/'));
  expect((await nobody.next(1))?.type).toBe('error');
  expect(await nobody.next(2)).toEqual({
    type: 'close',
    code: 1006,
    reason: '',
    wasClean: false,
  });
  const refused = listen(new WebSocket(url('/refuse')));
  expect((await refused.next(1))?.type).toBe('error');
  expect((await refused.next(2))?.code).toBe(1006);
});

test("fetch with Upgrade: the request's headers go with it, the socket waits for accept(); a peer that does not upgrade answers as it did", async () => {
  const response = await upgradeFetch(
    connect,
    new Request(url().replace('ws:', 'http:'), {
      headers: {
        Upgrade: 'websocket',
        Authorization: 'Bearer t0ken',
        'Sec-WebSocket-Protocol': 'v2',
      },
    }),
  );
  expect(response.status).toBe(101);
  const socket = (
    response as Response & { webSocket: InstanceType<typeof WebSocket> }
  ).webSocket;
  // The server's greeting arrived before anyone listened: it is kept.
  await Bun.sleep(50);
  const events = listen(socket);
  expect(events.seen).toEqual([]);
  socket.accept();
  // (Given once the accepting code's turn is over: a listener added after
  // `accept()` hears it too.)
  const late: string[] = [];
  socket.addEventListener('message', (event) =>
    late.push(String((event as MessageEvent).data)),
  );
  expect(events.seen).toEqual([]);
  await Promise.resolve();
  expect(late).toEqual(['{"hello":"v2","auth":"Bearer t0ken"}']);
  expect(events.seen).toEqual([
    { type: 'open' },
    { type: 'message', data: '{"hello":"v2","auth":"Bearer t0ken"}' },
  ]);
  socket.send('after accept');
  expect((await events.next(3))?.data).toBe('after accept');
  socket.close();
  expect((await events.next(4))?.type).toBe('close');

  const refused = await upgradeFetch(
    connect,
    new Request(url('/refuse').replace('ws:', 'http:'), {
      headers: { Upgrade: 'websocket' },
    }),
  );
  expect(refused.status).toBe(401);
  expect(refused.headers.get('x-why')).toBe('no token');
  expect(await refused.text()).toBe('who are you');
  // The failure says why (its error event is held for accept(), which the fetch never gives the caller).
  expect(
    upgradeFetch(
      connect,
      new Request('http://127.0.0.1:1/', { headers: { Upgrade: 'websocket' } }),
    ),
  ).rejects.toThrow(
    /^WebSocket upgrade to http:\/\/127\.0\.0\.1:1\/ failed: .*(ECONNREFUSED|refused)/i,
  );
});
