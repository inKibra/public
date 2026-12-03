// `cell dev push`: a release to an unprotected environment on a fleet,
// nudged at once; `--watch` pushes again once the files the bundle was
// built from are quiet, and builds on the state the last push left.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type DevPush, devPush } from './dev';
import { createEnvironment, initFleet } from './environments';
import { status } from './release';
import { directoryStore } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-dev-'));
const fixture = join(import.meta.dir, '__tests__/fixtures/app.ts');
const heard: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch: (request) => {
    heard.push(new URL(request.url).searchParams.toString());
    return new Response('{}', { status: 202 });
  },
});
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

async function fleetWith(name: string) {
  const store = directoryStore(join(dir, name));
  await initFleet(store, 'dev', 'example.dev');
  const { route } = await createEnvironment(store, 'dev', 'constructs', 'ws1');
  await createEnvironment(store, 'dev', 'constructs', 'prod', {
    protected: true,
  });
  return { store, id: route.id };
}

/** An entry whose bundle changes with `version.ts`. */
function project(name: string, version: string) {
  const root = join(dir, `src-${name}`);
  mkdirSync(root, { recursive: true });
  writeFileSync(
    join(root, 'version.ts'),
    `export const version = '${version}';\n`,
  );
  writeFileSync(
    join(root, 'entry.ts'),
    `import { version } from './version';\n(globalThis as { version?: string }).version = version;\nexport * from '${fixture}';\n`,
  );
  return root;
}

describe('cell dev push', () => {
  test('releases to the environment and nudges its fleet; a protected or unknown environment is refused', async () => {
    const { store, id } = await fleetWith('once');
    const root = project('once', 'a');
    const options = {
      store,
      fleet: 'dev',
      deployment: 'constructs',
      source: {
        kind: 'entry' as const,
        entry: join(root, 'entry.ts'),
        worker: false,
      },
      vars: {},
      nudgeUrl: `http://127.0.0.1:${server.port}`,
    };
    heard.length = 0;
    const pushed = await devPush({ ...options, environment: 'ws1' });
    expect([pushed.unchanged, pushed.nudged, pushed.uploaded]).toEqual([
      false,
      true,
      true,
    ]);
    expect(heard).toEqual([`deployment=constructs&environment=${id}`]);
    expect((await status(store, 'constructs', id)).head).toBe(pushed.release);
    await expect(devPush({ ...options, environment: 'prod' })).rejects.toThrow(
      /protected: release to it with cell deploy/,
    );
    await expect(devPush({ ...options, environment: 'nope' })).rejects.toThrow(
      /has no environment constructs\/nope/,
    );
  });

  test('--watch pushes again once the files it was built from are quiet, once for a burst of saves', async () => {
    const { store, id } = await fleetWith('watch');
    const root = project('watch', 'a');
    const pushes: DevPush[] = [];
    const stop = new AbortController();
    let next: () => void = () => {};
    const watching = devPush({
      store,
      fleet: 'dev',
      deployment: 'constructs',
      environment: 'ws1',
      source: { kind: 'entry', entry: join(root, 'entry.ts'), worker: true },
      vars: {},
      nudgeUrl: `http://127.0.0.1:${server.port}`,
      watch: true,
      quietMs: 150,
      signal: stop.signal,
      report: (push) => {
        if ('error' in push) throw new Error(push.error);
        pushes.push(push);
        next();
      },
    });
    const pushed = (n: number) =>
      new Promise<void>((done, fail) => {
        const timeout = setTimeout(
          () => fail(new Error(`no push ${n} in 10 s`)),
          10_000,
        );
        next = () => {
          if (pushes.length >= n) {
            clearTimeout(timeout);
            done();
          }
        };
        next();
      });
    await pushed(1);
    // A burst of saves of an imported file: one push, of the last.
    for (const version of ['b', 'c', 'd']) {
      writeFileSync(
        join(root, 'version.ts'),
        `export const version = '${version}';\n`,
      );
      await Bun.sleep(20);
    }
    await pushed(2);
    await Bun.sleep(400);
    expect(pushes).toHaveLength(2);
    // A file the bundle does not include changes nothing.
    writeFileSync(join(root, 'notes.md'), 'unrelated\n');
    await Bun.sleep(400);
    expect(pushes).toHaveLength(2);
    stop.abort();
    await watching;
    const [first, second] = pushes.map((push) => push.release);
    expect(second).not.toBe(first);
    expect(pushes.map((push) => push.seq !== null)).toEqual([true, true]);
    const now = await status(store, 'constructs', id);
    expect([now.head ?? undefined, now.previous ?? undefined]).toEqual([
      second,
      first,
    ]);
  });
});
