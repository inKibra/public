// The process one loaded Worker runs in (docs/environments.md, "Worker
// Loader"). The node starts one sandboxed template for an environment and
// forks it for each load (executor/src/loader.rs, executor/template.ts);
// started with a socket's path instead, it is that one process itself,
// where there is no sandbox to fork in (a developer's machine).

import { timingSafeEqual } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import * as workersModule from '../../cloudflare/modules/workers';
import { Bridge, installGlobals } from './bridge';
import { confine } from './confine';
import { installModules } from './modules';

void Bun.plugin({
  name: 'cloudflare-workers',
  setup: (build) =>
    void build.module('cloudflare:workers', () => ({
      loader: 'object',
      exports: { ...workersModule },
    })),
});
installModules();
installGlobals();

let socket = process.argv[2];
let scratch = process.env.CELL_LOADER_SCRATCH ?? '/tmp';
/** What the node's requests carry: another load, which cannot connect here (confine.ts), could not say it either. */
let key: Buffer | undefined;
if (process.env.CELL_TEMPLATE === '1') {
  // (Loaded only here: it opens Linux's libc as it loads.)
  const { SANDBOX_LAYOUT, serveForks } =
    require('../../executor/template') as typeof import('../../executor/template');
  // (Returns only in a fork, which by then is its own process.) All a load
  // writes is in its slot, which the node takes away with it; it runs
  // nothing but itself.
  const forked = serveForks(
    { ...SANDBOX_LAYOUT, scratchRoot: '/slots', execute: false },
    { loader: true },
  );
  const keyFile = join(forked.slotDir, 'key');
  key = readFileSync(keyFile);
  rmSync(keyFile);
  socket = join(forked.slotDir, 'loader.sock');
  scratch = forked.slotDir;
}
if (socket === undefined) {
  console.error('usage: entry.ts SOCKET');
  process.exit(2);
}

const fromTheNode = (request: Request) => {
  if (key === undefined) return true;
  const said = Buffer.from(request.headers.get('x-cell-key') ?? '');
  return said.length === key.length && timingSafeEqual(said, key);
};

const bridge = new Bridge(scratch);
rmSync(socket, { force: true });
Bun.serve({
  unix: socket,
  idleTimeout: 0,
  async fetch(request) {
    if (!fromTheNode(request))
      return new Response('not for you', { status: 403 });
    try {
      return Response.json(
        await bridge.handle(
          new URL(request.url).pathname,
          (await request.json()) as Record<string, unknown>,
        ),
      );
    } catch (error) {
      return new Response(
        error instanceof Error ? error.message : String(error),
        { status: 400 },
      );
    }
  },
} as never);

// The socket listens; from here on it only accepts, and nothing of this
// process makes, connects or binds another. (No request has been served
// yet: that takes a turn of the event loop.)
if (key !== undefined) {
  try {
    confine();
  } catch (error) {
    // Never a load without its walls.
    console.error(error);
    process.exit(1);
  }
} else {
  // Without a sandbox to end with, it ends with whoever started it.
  void (async () => {
    for await (const _ of Bun.stdin.stream());
    process.exit(0);
  })();
}
