#!/usr/bin/env bun
import { lstatSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    write: { type: 'boolean' },
    check: { type: 'boolean' },
    base: { type: 'string', default: 'origin/develop' },
  },
  strict: true,
  allowPositionals: false,
});
if (Boolean(values.write) === Boolean(values.check)) {
  console.error(
    'Usage: bun scripts/format-changed.ts (--write | --check) [--base REF]',
  );
  process.exit(2);
}

function git(...args: string[]): string {
  const result = Bun.spawnSync(['git', ...args], {
    stdout: 'pipe',
    stderr: 'inherit',
  });
  if (result.exitCode !== 0) process.exit(result.exitCode);
  return result.stdout.toString();
}

const root = git('rev-parse', '--show-toplevel').trim();
const scope = relative(root, process.cwd()).replaceAll('\\', '/');
const base = git('merge-base', values.base, 'HEAD').trim();
const candidates = new Set([
  ...git(
    'diff',
    '--name-only',
    '-z',
    '--no-relative',
    '--no-renames',
    '--diff-filter=ACMRT',
    base,
    '--',
  ).split('\0'),
  ...git(
    'ls-files',
    '--others',
    '--exclude-standard',
    '--full-name',
    '-z',
  ).split('\0'),
]);
const files = [...candidates]
  .filter((file) => {
    if (
      !/^(packages\/inkibra\/|packages\/inkibra-cell\/|deployments\/).*\.(?:ts|tsx|mts|cts)$/s.test(
        file,
      )
    )
      return false;
    if (scope !== '' && !file.startsWith(`${scope}/`)) return false;
    return (
      lstatSync(join(root, file), { throwIfNoEntry: false })?.isFile() === true
    );
  })
  .sort();

if (files.length === 0) {
  console.log('bun fmt: no changed TypeScript files in scope.');
  process.exit(0);
}

console.log(
  `bun fmt: ${values.write ? 'formatting' : 'checking'} ${files.length} changed TypeScript files against ${values.base} (${base}).`,
);
for (let offset = 0; offset < files.length; offset += 100) {
  const formatter = Bun.spawn(
    [
      process.execPath,
      'fmt',
      '--no-script',
      ...(values.write ? [] : ['--check']),
      ...files.slice(offset, offset + 100).map((file) => resolve(root, file)),
    ],
    { cwd: root, stdout: 'inherit', stderr: 'inherit' },
  );
  const exitCode = await formatter.exited;
  if (exitCode !== 0) process.exit(exitCode);
}
