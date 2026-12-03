import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { LayoutSeedConfig } from './config';
import { pageFingerprint } from './fingerprint';

const roots: string[] = [];
afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function fixture(fonts: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'layout-seed-fingerprint-'));
  roots.push(root);
  const files: Record<string, string> = {
    'page.ts': 'export const page = 1;\n',
    'bun.lock': 'lock\n',
    'layout-seed.config.ts': 'export default {};\n',
    ...Object.fromEntries(
      Object.entries(fonts).map(([name, bytes]) => [`fonts/${name}`, bytes]),
    ),
  };
  for (const [name, bytes] of Object.entries(files)) {
    mkdirSync(dirname(join(root, name)), { recursive: true });
    writeFileSync(join(root, name), bytes);
  }
  const config: LayoutSeedConfig = {
    root,
    pages: { '/': 'page.ts' },
    sharedEntries: [],
    hashDirectories: ['fonts'],
    lockfile: 'bun.lock',
    seedModule: 'layout-seed.ts',
    build: [],
    serve: { worker: 'worker.js', client: 'client', env: {} },
  };
  return pageFingerprint(config, '/', join(root, 'layout-seed.config.ts'))
    .fingerprint;
}

describe('pageFingerprint', () => {
  test('is stable for identical inputs', () => {
    expect(fixture({ a: 'bc' })).toBe(fixture({ a: 'bc' }));
  });

  test('keeps a path and its bytes apart', () => {
    expect(fixture({ a: 'bc' })).not.toBe(fixture({ ab: 'c' }));
  });
});
