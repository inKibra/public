// Workers RPC over a service binding (service-rpc.ts): a call's channel
// carries its follow-ups (a result's stub, a callback), and only another
// deployment's service call may open one.

import { expect, test } from 'bun:test';
import { CALLER_HEADER } from '../cell/cell';
import { RpcTarget } from './rpc';
import { serveRpcChannel, serviceRpcCall } from './service-rpc';

const released: string[] = [];
class Tally extends RpcTarget {
  #n = 0;
  add(by: number) {
    this.#n += by;
    return this.#n;
  }
  [Symbol.dispose]() {
    released.push('tally');
  }
}
class Entry {
  hello(name: string) {
    return `hello ${name}`;
  }
  tally() {
    return new Tally();
  }
  async apply(fn: (n: number) => unknown, n: number) {
    return await fn(n);
  }
}

/** The other deployment's app, as the node reaches it: the caller named as a deployment. */
const fetchOther = (request: Request) => {
  const headers = new Headers(request.headers);
  headers.set(CALLER_HEADER, 'deployment:web');
  return Promise.resolve(
    serveRpcChannel(
      new Request(request.url, {
        method: request.method,
        headers,
        body: request.body,
        duplex: 'half',
      } as RequestInit),
      () => new Entry(),
    ),
  );
};

test('a call, a result stub and a callback travel over one channel; disposing the stub ends it', async () => {
  expect(await serviceRpcCall(fetchOther, '', 'hello', ['rpc'])).toBe(
    'hello rpc',
  );
  const tally = (await serviceRpcCall(fetchOther, '', 'tally', [])) as {
    add(by: number): Promise<number>;
    [Symbol.dispose](): void;
  };
  expect(await tally.add(2)).toBe(2);
  expect(await tally.add(3)).toBe(5);
  tally[Symbol.dispose]();
  await Bun.sleep(50);
  expect(released).toContain('tally');
  expect(
    await serviceRpcCall(fetchOther, '', 'apply', [(n: number) => n * 10, 4]),
  ).toBe(40);
});

test('only another deployment may open a channel', async () => {
  const response = serveRpcChannel(
    new Request('https://x/', { method: 'POST', body: '' }),
    () => new Entry(),
  );
  expect(response.status).toBe(403);
});
