// A stand-in for the node's page service, for `__tests__/pager.test.ts`: it makes a
// page of the cell's file present by copying it (and the three after it)
// from a whole copy of the database, as the node does from the bucket, and
// answers as the node does (`guard/cellpager.c`).
//
// usage: bun pager-service.fixture.ts SOURCE DEST SOCKET LOG
//
// It runs as a process of its own: bun:sqlite is synchronous, so a service
// in the test's process could not answer a read the test is blocked in.
import {
  appendFileSync,
  closeSync,
  openSync,
  readFileSync,
  writeSync,
} from 'node:fs';

const [source, dest, socketPath, log] = process.argv.slice(2) as [
  string,
  string,
  string,
  string,
];
const PAGE = 4096;
const WINDOW = 4096;
const bytes = readFileSync(source);
const total = bytes.length / PAGE;
const present = new Set<number>();
const file = openSync(dest, 'r+');

/** FAIL_ONCE=N: the first request for a page from N on is refused, as when the bucket cannot be read. */
let failFrom = Number(process.env.FAIL_ONCE ?? 0);

function answer(pgno: number): Uint8Array {
  appendFileSync(log, `${pgno}\n`);
  if (failFrom > 0 && pgno >= failFrom) {
    failFrom = 0;
    return new Uint8Array([1, 0, 0, 0, 0, 0, 0, 0]);
  }
  if (!present.has(pgno))
    for (let page = pgno; page < pgno + 4 && page <= total; page++) {
      if (present.has(page)) continue;
      writeSync(file, bytes, (page - 1) * PAGE, PAGE, (page - 1) * PAGE);
      present.add(page);
    }
  const first = Math.floor((pgno - 1) / WINDOW) * WINDOW + 1;
  const bits = new Uint8Array(WINDOW / 8);
  for (let i = 0; i < WINDOW; i++)
    if (first + i > total || present.has(first + i))
      bits[i >> 3] = (bits[i >> 3] ?? 0) | (1 << (i & 7));
  const out = new Uint8Array(8 + bits.length);
  const view = new DataView(out.buffer);
  out[0] = pgno >= 1 && pgno <= total ? 0 : 1;
  out[1] = present.size === total ? 1 : 0;
  view.setUint16(2, bits.length, true);
  view.setUint32(4, first, true);
  out.set(bits, 8);
  return out;
}

Bun.listen<{ pending: Uint8Array }>({
  unix: socketPath,
  socket: {
    open(socket) {
      socket.data = { pending: new Uint8Array(0) };
    },
    data(socket, chunk) {
      const pending = new Uint8Array(socket.data.pending.length + chunk.length);
      pending.set(socket.data.pending);
      pending.set(chunk, socket.data.pending.length);
      let at = 0;
      for (; pending.length - at >= 5; at += 5) {
        const pgno = new DataView(
          pending.buffer,
          pending.byteOffset + at + 1,
          4,
        ).getUint32(0, true);
        socket.write(answer(pgno));
      }
      socket.data.pending = pending.slice(at);
    },
  },
});
process.on('SIGTERM', () => {
  closeSync(file);
  process.exit(0);
});
console.log('ready');
