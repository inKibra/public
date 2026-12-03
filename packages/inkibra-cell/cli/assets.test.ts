// A release's static assets as the deploy builds them: the index celld's
// resolver reads (drills/assets.ts serves one on a fleet).

import { afterAll, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildAssets } from './assets';

const root = mkdtempSync(join(tmpdir(), 'cell-assets-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
function tree(name: string, files: Record<string, string>): string {
  const directory = join(root, name);
  for (const [path, body] of Object.entries(files)) {
    mkdirSync(join(directory, path, '..'), { recursive: true });
    writeFileSync(join(directory, path), body);
  }
  return directory;
}
const sha = (body: string) => createHash('sha256').update(body).digest('hex');
type Index = {
  schema_version: number;
  entries: Record<
    string,
    { sha256: string; bytes: number; content_type?: string }
  >;
  config: Record<string, unknown>;
};
const read = (index: Uint8Array) =>
  JSON.parse(new TextDecoder().decode(index)) as Index;

test('each file is an entry by its path, with its hash, size and type; a body is stored once', () => {
  const built = buildAssets({
    directory: tree('site', {
      'index.html': '<h1>home</h1>',
      'copy.html': '<h1>home</h1>',
      'app/main.css': 'body{}',
      'data.bin': 'raw',
      'Photo.JPG': 'jpeg',
    }),
  });
  const index = read(built.index);
  expect(index.schema_version).toBe(1);
  expect(Object.keys(index.entries)).toEqual([
    '/Photo.JPG',
    '/app/main.css',
    '/copy.html',
    '/data.bin',
    '/index.html',
  ]);
  expect(index.entries['/index.html']).toEqual({
    sha256: sha('<h1>home</h1>'),
    bytes: 13,
    content_type: 'text/html; charset=utf-8',
  });
  expect(index.entries['/app/main.css']?.content_type).toBe(
    'text/css; charset=utf-8',
  );
  expect(index.entries['/Photo.JPG']?.content_type).toBe('image/jpeg');
  // A type the table does not know is left for the browser.
  expect(index.entries['/data.bin']).toEqual({ sha256: sha('raw'), bytes: 3 });
  expect([...built.blobs.keys()].sort()).toEqual(
    [sha('<h1>home</h1>'), sha('body{}'), sha('raw'), sha('jpeg')].sort(),
  );
  expect(built.reference).toEqual({
    sha256: createHash('sha256').update(built.index).digest('hex'),
    fileCount: 5,
    totalBytes: 13 + 13 + 6 + 3 + 4,
  });
});

test("`_headers` and `_redirects` are rules, not files; the options are the index's configuration", () => {
  const built = buildAssets({
    directory: tree('rules', {
      'index.html': 'x',
      _headers: '/*\n  X-A: 1\n',
      _redirects: '/a /b 301\n',
    }),
    htmlHandling: 'drop-trailing-slash',
    notFoundHandling: 'single-page-application',
    runWorkerFirst: ['/api/*', '!/api/docs/*'],
  });
  const index = read(built.index);
  expect(Object.keys(index.entries)).toEqual(['/index.html']);
  expect(index.config).toEqual({
    html_handling: 'drop-trailing-slash',
    not_found_handling: 'single-page-application',
    run_worker_first: ['/api/*', '!/api/docs/*'],
    compatibility_date: '2025-04-01',
    headers: '/*\n  X-A: 1\n',
    redirects: '/a /b 301\n',
  });
  expect(
    read(buildAssets({ directory: tree('plain', { 'a.txt': 'a' }) }).index)
      .config,
  ).toEqual({ run_worker_first: false, compatibility_date: '2025-04-01' });
});

test('the same directory gives the same index, whatever order its files were written in', () => {
  const one = buildAssets({
    directory: tree('one', { 'b.txt': 'b', 'a.txt': 'a', 'z/y.txt': 'y' }),
  });
  const two = buildAssets({
    directory: tree('two', { 'z/y.txt': 'y', 'a.txt': 'a', 'b.txt': 'b' }),
  });
  expect(two.reference).toEqual(one.reference);
});

test('what a node would refuse is refused here: links, reserved names, paths a request cannot name, bad routes', () => {
  const linked = tree('linked', { 'a.txt': 'a' });
  symlinkSync(join(linked, 'a.txt'), join(linked, 'b.txt'));
  expect(() => buildAssets({ directory: linked })).toThrow('symbolic link');
  expect(() =>
    buildAssets({ directory: tree('ignore', { '.assetsignore': 'x' }) }),
  ).toThrow('.assetsignore');
  expect(() =>
    buildAssets({ directory: tree('worker', { '_worker.js': 'x' }) }),
  ).toThrow('reserved Worker source');
  expect(() =>
    buildAssets({ directory: tree('percent', { 'a%20b.txt': 'x' }) }),
  ).toThrow('not canonical');
  expect(() =>
    buildAssets({
      directory: tree('routes', { 'a.txt': 'a' }),
      runWorkerFirst: ['!/only-negative'],
    }),
  ).toThrow('runWorkerFirst');
  expect(() =>
    buildAssets({
      directory: tree('routes2', { 'a.txt': 'a' }),
      runWorkerFirst: ['api/*'],
    }),
  ).toThrow('runWorkerFirst');
});
