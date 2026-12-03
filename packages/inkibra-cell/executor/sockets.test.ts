// Spike 13: a socket's clean end resolves `closed`; only a real error rejects
// it. The host sends `error: null` for a clean end, which used to reject, so
// code chained on `closed` (postgres.js) rejected unhandled and the Bun
// process (every cell in it) died.
import { expect, test } from 'bun:test';
import { SocketHub } from './sockets';

function hub() {
  let sid = 0;
  return new SocketHub({
    request: async () => ({ ok: true, sid: ++sid }),
    send: () => {},
  });
}

test('a clean end (error: null) closes the socket and resolves closed', async () => {
  const sockets = hub();
  const socket = sockets.connect('db.internal:5432');
  await socket.opened.catch(() => {});
  await Bun.sleep(5);
  const chained = socket.closed.then(() => 'closed');
  sockets.receive({ t: 'socket-end', sid: 1, error: null });
  expect(await chained).toBe('closed');
  const reader = socket.readable.getReader();
  expect((await reader.read()).done).toBe(true);
});

test('an end with an error rejects closed and errors the readable side', async () => {
  const sockets = hub();
  const socket = sockets.connect('db.internal:5432');
  await Bun.sleep(5);
  const chained = socket.closed.then(() => 'closed');
  sockets.receive({ t: 'socket-end', sid: 1, error: 'connection reset' });
  await expect(chained).rejects.toThrow('connection reset');
  await expect(socket.readable.getReader().read()).rejects.toThrow(
    'connection reset',
  );
});

// Spike 13: the host sends no `socket-end` after a `socket-close` (it aborts
// the socket's reader), so `close()` must resolve `closed` itself, as Workers'
// does. postgres.js frees a connection only when `closed` resolves: waiting
// for the host left every idle-closed connection counted as busy, and a pool
// of 2 hung its next transaction forever.
test('close() resolves closed and ends the readable without the host answering', async () => {
  const sent: Record<string, unknown>[] = [];
  let sid = 0;
  const sockets = new SocketHub({
    request: async () => ({ ok: true, sid: ++sid }),
    send: (message) => {
      sent.push(message);
    },
  });
  const socket = sockets.connect('db.internal:5432');
  await socket.opened;
  const outcome = await Promise.race([
    socket.close().then(() => 'closed'),
    Bun.sleep(1_000).then(() => 'hung'),
  ]);
  expect(outcome).toBe('closed');
  expect(sent).toEqual([{ t: 'socket-close', sid: 1 }]);
  expect((await socket.readable.getReader().read()).done).toBe(true);
  // A late end for it is ignored.
  sockets.receive({ t: 'socket-end', sid: 1, error: null });
});

test("a dropped cell's socket is closed on the host and its closed resolves", async () => {
  const sent: Record<string, unknown>[] = [];
  const sockets = new SocketHub({
    request: async () => ({ ok: true, sid: 7 }),
    send: (message) => void sent.push(message),
  });
  const socket = sockets.connect('db.internal:5432');
  await socket.opened;
  sockets.abandon(7);
  expect(
    await Promise.race([
      socket.closed.then(() => 'closed'),
      Bun.sleep(1_000).then(() => 'hung'),
    ]),
  ).toBe('closed');
  expect(sent).toEqual([{ t: 'socket-close', sid: 7 }]);
});
