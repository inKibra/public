// `cloudflare:sockets` for a bundle that runs on Cell: the native
// `connect()`, and a Hyperdrive binding's host (hyperdrive.ts), which is
// the node's database socket.
import {
  type CellSocket,
  connect as cellConnect,
  type SocketAddress,
  type SocketOptions,
} from '../../cell/sockets';
import { databaseSocket } from '../hyperdrive';

export function connect(
  address: SocketAddress,
  options?: SocketOptions,
): CellSocket {
  return databaseSocket(address) ?? cellConnect(address, options);
}
