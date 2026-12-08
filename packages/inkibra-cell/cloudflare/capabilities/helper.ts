// The node's capabilities helper: the process behind the AI and
// `send_email` bindings of every environment on the node (handler.ts). The
// node starts it with the first request one makes, gives it the fleet's
// capabilities with their credentials opened (on its stdin: they are in no
// file and no environment), and starts it again when they change; it
// leaves when it has been idle. No app process holds a provider or a
// credential: an app's binding reaches this helper through the node.
//
// It listens on a socket in the node's run directory, which only the node
// reaches: requests arrive from the node, on behalf of the code it runs.
//
// env: CELL_CAPABILITIES_SOCKET; stdin: `OpenedCapabilities` (spec.ts)

import { rmSync } from 'node:fs';
import { installWorkersGlobals } from '../websockets';
import { capabilitiesServer } from './handler';
import type { OpenedCapabilities } from './spec';

const socket = process.env.CELL_CAPABILITIES_SOCKET;
if (socket === undefined)
  throw new Error('CELL_CAPABILITIES_SOCKET is required');
/** What one request may hold (an audio file to transcribe, documents to convert). */
const MAX_BYTES = 64 * 1024 * 1024;
/** How long the helper stays with nothing to do. */
const IDLE_MS = 5 * 60_000;

// What the providers expect of a Worker's platform (a `Response` that keeps
// its `webSocket`, among others).
installWorkersGlobals();
const capabilities = JSON.parse(await Bun.stdin.text()) as OpenedCapabilities;
const served = capabilitiesServer(capabilities);

let busy = 0;
let sockets = 0;
let last = Date.now();
rmSync(socket, { force: true });
const server = Bun.serve({
  unix: socket,
  maxRequestBodySize: MAX_BYTES,
  async fetch(request, bun) {
    // A model may think for longer than a connection is otherwise left idle.
    bun.timeout(request, 0);
    busy += 1;
    try {
      return await served.fetch(request, bun);
    } finally {
      busy -= 1;
      last = Date.now();
    }
  },
  websocket: {
    ...served.websocket,
    open(ws) {
      sockets += 1;
      served.websocket.open?.(ws);
    },
    close(ws, code, reason) {
      sockets -= 1;
      last = Date.now();
      served.websocket.close?.(ws, code, reason);
    },
  },
});
const leave = () => {
  void server.stop(true);
  rmSync(socket, { force: true });
  process.exit(0);
};
// It leaves when idle, and with the node (whose child it is).
const parent = process.ppid;
setInterval(() => {
  if (
    process.ppid !== parent ||
    (busy === 0 && sockets === 0 && Date.now() - last > IDLE_MS)
  )
    leave();
}, 5000);
process.on('SIGTERM', leave);
