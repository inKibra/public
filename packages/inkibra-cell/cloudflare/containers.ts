// `state.container` for a Durable Object (docs/environments.md,
// "Containers"): the native cell's container (`executor/container.ts`) with
// what only the Workers adapter has. A request to one of its ports that
// asks for a WebSocket (`Upgrade: websocket`) answers 101 with the socket
// on `response.webSocket`, as Cloudflare's does: the adapter's WebSocket
// client (outbound-websocket.ts) speaks the protocol over a raw socket to
// the port (`getTcpPort(port).connect()`), so opening it and every frame
// sent are the cell's outputs, and what the container sends resumes the
// object through its input gate.

import type { CellContainer } from '../cell/cell';
import { asksForWebSocket, upgradeFetch } from './outbound-websocket';

type Port = ReturnType<CellContainer['getTcpPort']>;

/** The Fetcher for one port: `fetch` with WebSocket upgrades, and `connect`. */
function workersPort(port: Port): Port {
  return {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request =
        input instanceof Request && init === undefined
          ? input
          : new Request(input, init);
      if (!asksForWebSocket(request)) return port.fetch(request);
      if (new URL(request.url).protocol === 'https:')
        // As the port's own fetch says for any HTTPS request.
        return port.fetch(request);
      return upgradeFetch(
        (address, options) => port.connect(address, options),
        request,
      );
    },
    connect: (address, options) => port.connect(address, options),
  };
}

/** The object's container as a Durable Object's `state.container`. */
export function workersContainer(container: CellContainer): CellContainer {
  return new Proxy(container, {
    get(target, name, receiver) {
      if (name === 'getTcpPort')
        return (port: number) => workersPort(target.getTcpPort(port));
      const value = Reflect.get(target, name, receiver) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
