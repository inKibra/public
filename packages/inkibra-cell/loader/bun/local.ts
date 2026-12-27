// The Worker Loader where there is no node to sandbox it: a developer's
// machine (bubblewrap, Landlock and the system call filter are Linux's).
// Each load is a Bun process of its own, with an environment of its own and
// nothing else between it and this machine: for code you would run yourself.
// A node never uses this (executor/src/loader.rs).

import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LOAD_HEADER } from '../../cloudflare/bun-loader';

const ENTRY = join(import.meta.dir, 'entry.ts');
/** How long a process may take to start listening. */
const START_MS = 15_000;

type Running = { process: Bun.Subprocess; dir: string; socket: string };

async function start(): Promise<Running> {
  const dir = mkdtempSync(join(tmpdir(), 'cell-load-'));
  const socket = join(dir, 's');
  const process_ = Bun.spawn(
    [process.execPath, '--no-install', ENTRY, socket],
    {
      env: { PATH: '/usr/bin:/bin', HOME: dir, CELL_LOADER_SCRATCH: dir },
      // (It ends when this closes: with this process, however that ends.)
      stdin: 'pipe',
      stdout: 'inherit',
      stderr: 'inherit',
    },
  );
  const deadline = performance.now() + START_MS;
  while (!existsSync(socket)) {
    if (process_.exitCode !== null || performance.now() > deadline) {
      process_.kill(9);
      rmSync(dir, { recursive: true, force: true });
      throw new Error("the loaded Worker's process did not start");
    }
    await Bun.sleep(2);
  }
  return { process: process_, dir, socket };
}

/** What a node does for `bunLoaderBinding`, done here without its sandbox. */
export function localLoader() {
  const loads = new Map<string, Promise<Running>>();
  const end = async (name: string) => {
    const running = loads.get(name);
    loads.delete(name);
    const ended = await running?.catch(() => undefined);
    ended?.process.kill(9);
    if (ended !== undefined)
      rmSync(ended.dir, { recursive: true, force: true });
  };
  return {
    async reach(request: Request): Promise<Response> {
      const name = request.headers.get(LOAD_HEADER);
      if (name === null) return new Response('which load?', { status: 400 });
      const path = new URL(request.url).pathname;
      if (path === '/drop') {
        await end(name);
        return Response.json({});
      }
      if (path === '/load') loads.set(name, start());
      const running = await loads.get(name);
      if (running === undefined)
        return new Response('the loaded Worker is gone', { status: 410 });
      try {
        return await fetch(request.url, {
          method: request.method,
          headers: request.headers,
          body: await request.arrayBuffer(),
          unix: running.socket,
        } as RequestInit);
      } catch (error) {
        await end(name);
        return new Response(
          `the loaded Worker's process ended: ${error instanceof Error ? error.message : String(error)}`,
          { status: 502 },
        );
      }
    },
    /** Ends every load. */
    async stop(): Promise<void> {
      await Promise.all([...loads.keys()].map(end));
    },
  };
}
