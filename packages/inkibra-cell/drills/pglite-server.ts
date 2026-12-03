// A Postgres for the local drills: PGlite (Postgres compiled to WebAssembly)
// behind the wire protocol on a TCP port, so the node's database proxy and
// Bun's `SQL` talk to it as to any server. One PGlite is one session, so
// connections take turns a message batch at a time: enough for drills whose
// transactions do not interleave, and nothing more. Batches a client sent
// together (pipelined) are answered apart, a moment between them, as a
// server across a network answers them: not all in one read.
//
// usage: bun drills/pglite-server.ts --port PORT

import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: { port: { type: 'string', default: '55432' } },
});
// pg_trgm: the DAL's search indexes ask for it.
const db = await PGlite.create({ extensions: { pg_trgm } });
let turn: Promise<unknown> = Promise.resolve();
const inTurn = <T>(work: () => Promise<T>): Promise<T> => {
  const next = turn.then(work, work);
  turn = next.catch(() => {});
  return next;
};

const message = (kind: string, body: Uint8Array) => {
  const out = new Uint8Array(5 + body.length);
  out[0] = kind.charCodeAt(0);
  new DataView(out.buffer).setInt32(1, body.length + 4);
  out.set(body, 5);
  return out;
};
const cstr = (...parts: string[]) =>
  new TextEncoder().encode(parts.map((part) => `${part}\0`).join(''));
const concat = (parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};
const hello = concat([
  message('R', new Uint8Array(4)),
  ...Object.entries({
    server_version: '17.4',
    server_encoding: 'UTF8',
    client_encoding: 'UTF8',
    DateStyle: 'ISO, MDY',
    integer_datetimes: 'on',
    standard_conforming_strings: 'on',
    TimeZone: 'UTC',
  }).map(([k, v]) => message('S', cstr(k, v))),
  message('K', new Uint8Array(8)),
  message('Z', new TextEncoder().encode('I')),
]);

type State = {
  started: boolean;
  buffer: Uint8Array;
  /** This connection's answers, written in the order its batches came. */
  answering: Promise<void>;
};
Bun.listen<State>({
  hostname: '127.0.0.1',
  port: Number(values.port),
  socket: {
    open(socket) {
      socket.data = {
        started: false,
        buffer: new Uint8Array(0),
        answering: Promise.resolve(),
      };
    },
    async data(socket, chunk) {
      const state = socket.data;
      state.buffer = concat([state.buffer, chunk]);
      const view = () =>
        new DataView(
          state.buffer.buffer,
          state.buffer.byteOffset,
          state.buffer.byteLength,
        );
      // The startup: an SSL request is declined, the startup answered here.
      while (!state.started && state.buffer.length >= 8) {
        const length = view().getInt32(0);
        if (state.buffer.length < length) return;
        const code = view().getInt32(4);
        state.buffer = state.buffer.slice(length);
        if (code === 80877103 || code === 80877104) socket.write('N');
        else {
          state.started = true;
          socket.write(hello);
        }
      }
      // Whole messages only, each batch up to the message that ends it.
      let end = 0;
      let batch = 0;
      const batches: number[] = [];
      while (state.buffer.length >= end + 5) {
        const length = view().getInt32(end + 1);
        if (state.buffer.length < end + 1 + length) break;
        const kind = String.fromCharCode(state.buffer[end] as number);
        end += 1 + length;
        if (kind === 'X') {
          socket.end();
          return;
        }
        // A simple query, a sync or a flush gets an answer.
        if (kind === 'Q' || kind === 'S' || kind === 'H') {
          batch = end;
          batches.push(end);
        }
      }
      if (batch === 0) return;
      const sent = state.buffer.slice(0, batch);
      state.buffer = state.buffer.slice(batch);
      const answered = state.answering.then(async () => {
        let from = 0;
        for (const to of batches) {
          if (from > 0) await Bun.sleep(5);
          const one = sent.slice(from, to);
          from = to;
          socket.write(await inTurn(() => db.execProtocolRaw(one)));
        }
      });
      state.answering = answered.catch(() => {});
      await answered;
    },
  },
});
console.log(`pglite listening on 127.0.0.1:${values.port}`);
