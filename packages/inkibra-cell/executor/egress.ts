// An app process's way out (docs/environments.md, "Outbound"). The process
// has no network: its requests go to the node's proxy, on a socket in its
// sandbox, which holds them to the hosts the release declares
// (`worker({ outbound })`), to what the environment allows, and away from
// the node's own network (executor/src/egress.rs).
//
// `fetch` is Bun's own, sent through that proxy: an `https://` request is a
// tunnel the node only connects (the TLS is this process's, end to end),
// and bodies stream both ways as they do without it. Every other socket
// the process opens is a tunnel of the same kind.

import { type AddressInfo, connect, createServer } from 'node:net';
import { basename, dirname, join } from 'node:path';
import {
  connectOverSockets,
  type Local,
  routeSockets,
} from '../cell/native-sockets';
import { serveWs } from '../cell/ws-carry';
import { CapabilityError } from './cell';

const SOCKETS = Symbol.for('inkibra-cell.sockets');

/** On the proxy's own answers: why a request was not sent. */
const REFUSED_HEADER = 'x-cell-outbound-refused';
/** A request to this host asks the proxy whether a destination may be reached. */
const ASK = 'http://outbound.cell.internal/';

type Fetch = typeof fetch;
type Init = RequestInit & { proxy?: unknown; unix?: unknown };

/** Sends this process's `fetch` through the node's proxy at `socket`. */
export async function installEgress(socket: string): Promise<void> {
  // Bun's client takes a proxy by address: a loopback port in this sandbox,
  // each connection to it carried to the node's socket.
  const server = createServer((client) => {
    const node = connect({ path: socket });
    const end = () => {
      client.destroy();
      node.destroy();
    };
    client.on('error', end);
    node.on('error', end);
    client.pipe(node);
    node.pipe(client);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  server.unref();
  const proxy = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const plain: Fetch = globalThis.fetch;

  /** Why the node would not send to `url`, when that is why a request failed. */
  const refusal = async (url: URL): Promise<string | undefined> => {
    const to = `${url.hostname}:${url.port === '' ? (url.protocol === 'https:' ? 443 : 80) : url.port}`;
    try {
      const asked = await plain(`${ASK}?to=${encodeURIComponent(to)}`, {
        proxy,
      } as Init);
      return asked.status === 403
        ? (asked.headers.get(REFUSED_HEADER) ?? 'refused')
        : undefined;
    } catch {
      return undefined;
    }
  };

  const through = async (
    input: Parameters<Fetch>[0],
    init?: Init,
  ): Promise<Response> => {
    const target = input instanceof Request ? input.url : String(input);
    // (A request to a socket, or one that names its own proxy, is as it was.)
    if (
      init?.unix !== undefined ||
      init?.proxy !== undefined ||
      !/^https?:/i.test(target)
    )
      return plain(input, init);
    let response: Response;
    try {
      response = await plain(input, { ...init, proxy } as Init);
    } catch (error) {
      // A tunnel the node refused reaches `fetch` as a connection that failed: the node says why.
      const why = await refusal(new URL(target));
      if (why !== undefined) throw new CapabilityError(`outbound: ${why}`);
      throw error;
    }
    const why =
      response.status === 403 ? response.headers.get(REFUSED_HEADER) : null;
    if (why !== null) throw new CapabilityError(`outbound: ${why}`);
    return response;
  };
  globalThis.fetch = Object.assign(through, {
    preconnect: plain.preconnect,
  }) as Fetch;
  // Every other client Bun has takes its proxy from the environment:
  // `Bun.fetch`, and its S3 client.
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'])
    process.env[name] = proxy;

  // Its sockets. The node gives it, for each destination it may reach, a
  // socket in its sandbox that leads there and nowhere else; `node:net`,
  // `node:tls` (and the `node:http` clients over them), `Bun.connect` and
  // `connect()` are Bun's own, connected to that (cell/native-sockets.ts).
  // A connection to a service of the node's (`connect()` with `node`: a
  // WebSocket run of the fleet's AI) is a socket of the same kind, that
  // leads to the service.
  const places = new Map<string, Local | Promise<Local>>();
  const endpoint = (
    target: string,
    use?: { node?: string },
  ): Local | Promise<Local> => {
    const key = use?.node === undefined ? target : `node:${use.node}`;
    const known = places.get(key);
    if (known !== undefined) return known;
    const query =
      use?.node === undefined
        ? `open=${encodeURIComponent(target)}`
        : `node=${encodeURIComponent(use.node)}`;
    const asking = plain(`${ASK}?${query}`, {
      proxy,
    } as Init).then(async (answer): Promise<Local> => {
      const said = await answer.text();
      if (answer.status !== 200) {
        places.delete(key);
        throw new CapabilityError(
          `outbound: ${answer.headers.get(REFUSED_HEADER) ?? said}`,
        );
      }
      const place = { path: join(dirname(socket), basename(said)) };
      places.set(key, place);
      return place;
    });
    places.set(key, asking);
    asking.catch(() => {});
    return asking;
  };
  routeSockets(endpoint);
  (globalThis as { [SOCKETS]?: { connect: unknown } })[SOCKETS] = {
    connect: connectOverSockets(),
  };
  // Bun's `ws` (what the name means in Bun) takes the node's proxy itself.
  serveWs({
    open: (address) => ({
      proxy,
      resume: (callback) => callback,
      why: async () => {
        const reason = await refusal(new URL(address.replace(/^ws/, 'http')));
        return reason === undefined
          ? undefined
          : new CapabilityError(`outbound: ${reason}`);
      },
    }),
  });
}
