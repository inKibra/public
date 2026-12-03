import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const directory = mkdtempSync(join(import.meta.dir, 'tmp-tsrs-syntax-'));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

/** tsrs servers rooted at this test's fixture directory, and no others. */
function fixtureServers(): Set<number> {
  const listing = Bun.spawnSync([
    'pgrep',
    '-f',
    '--',
    `tsrs --api --cwd ${directory} `,
  ]);
  return new Set(
    listing.stdout.toString().split('\n').filter(Boolean).map(Number),
  );
}

describe('tsrs API server', () => {
  test.skipIf(process.platform !== 'linux' || Bun.which('setpriv') === null)(
    'ends with a build that parses in a macro, so the build output closes',
    async () => {
      // A Bun macro parses through tsrs, as the sites type-check libraries do in
      // the domain Worker build. The server's exit handler never runs in a
      // macro, so before the fix the server outlived the build and held its
      // stderr open: a caller waiting for that output (Pulumi's
      // command:local:Command) waited forever.
      const syntax = join(import.meta.dir, 'tsrs-syntax.ts');
      writeFileSync(
        join(directory, 'statements.macro.ts'),
        `import { withSourceFile } from ${JSON.stringify(syntax)};\n` +
          `export function statements() {\n` +
          `  return withSourceFile('a.ts', 'const a = 1; const b = 2;', (file) => file.statements.length);\n` +
          `}\n`,
      );
      writeFileSync(
        join(directory, 'entry.ts'),
        `import { statements } from './statements.macro' with { type: 'macro' };\nexport const count = statements();\n`,
      );
      writeFileSync(
        join(directory, 'build.ts'),
        `const result = await Bun.build({ entrypoints: [${JSON.stringify(join(directory, 'entry.ts'))}] });\n` +
          `const text = await result.outputs[0]!.text();\n` +
          `console.log(text.includes('count = 2') ? 'built' : text);\n`,
      );

      const build = Bun.spawn([process.execPath, join(directory, 'build.ts')], {
        cwd: directory,
        stdout: 'pipe',
        stderr: 'pipe',
      });
      // Read the build's output to its end, as a waiting caller does.
      const closed = Promise.all([
        new Response(build.stdout).text(),
        new Response(build.stderr).text(),
      ]);
      const timedOut = new Promise<'timed out'>((resolve) =>
        setTimeout(() => resolve('timed out'), 20_000),
      );
      const outcome = await Promise.race([closed, timedOut]);
      // Only servers this build started: their --cwd is the fixture directory.
      const leftover = [...fixtureServers()];
      for (const pid of leftover) process.kill(pid, 'SIGKILL');

      expect(outcome).not.toBe('timed out');
      expect(leftover).toEqual([]);
      const [stdout, stderr] = outcome as [string, string];
      expect(`${stdout}${stderr}`).toContain('built');
      expect(await build.exited).toBe(0);
    },
    30_000,
  );
});
