// A page's layout fingerprint: every workspace source file in the page's
// import graph (code, styles, tokens and imported content), the manifest of
// every external package it reaches, the lockfile, hashed directories (fonts)
// and the seed config itself. No browser is needed, so a commit hook or CI
// can tell cheaply whether a seed is stale.
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import type { LayoutSeedConfig } from './config';

const transpiler = new Bun.Transpiler({ loader: 'tsx' });
const sourcePattern = /\.(tsx?|mts|cts|jsx?|mjs|cjs|md|css)$/;
const scriptPattern = /\.(tsx?|mts|cts|jsx?|mjs|cjs)$/;

/** An external package is identified by its manifest bytes (name, version). */
function packageIdentity(file: string) {
  const match = file.match(/node_modules\/((?:@[^/]+\/)?[^/]+)\//g)?.at(-1);
  if (!match) return null;
  const root = file.slice(0, file.lastIndexOf(match) + match.length);
  try {
    return `${match}:${createHash('sha256')
      .update(readFileSync(join(root, 'package.json')))
      .digest('hex')
      .slice(0, 12)}`;
  } catch {
    return `${match}:unreadable`;
  }
}

function walk(config: LayoutSeedConfig, entries: readonly string[]) {
  const files = new Set<string>();
  const packages = new Set<string>();
  const seed = resolve(config.root, config.seedModule);
  const routeTables = new Set(
    (config.lazyRouteTables ?? []).map((table) => resolve(config.root, table)),
  );
  const pending = entries.map((entry) => resolve(config.root, entry));
  while (pending.length) {
    const file = pending.pop();
    // Generated Panda output derives from hashed config and sources and
    // contains the seed's own CSS; hashing it would make every seed stale.
    if (
      !file ||
      files.has(file) ||
      file === seed ||
      file.includes('/styled-system/')
    )
      continue;
    if (file.includes('/node_modules/')) {
      const identity = packageIdentity(file);
      if (identity) packages.add(identity);
      continue;
    }
    files.add(file);
    if (!scriptPattern.test(file)) continue;
    for (const { path, kind } of transpiler.scanImports(
      readFileSync(file, 'utf8'),
    )) {
      if (routeTables.has(file) && kind === 'dynamic-import') continue;
      try {
        const target = Bun.resolveSync(path, dirname(file));
        if (
          target.startsWith('/') &&
          (sourcePattern.test(target) || target.includes('/node_modules/'))
        )
          pending.push(target);
      } catch {
        // Virtual or build-time specifiers carry no source.
      }
    }
  }
  return { files, packages };
}

type Hash = ReturnType<typeof createHash>;

/**
 * One unambiguous record per input: a path and the digest of its bytes,
 * delimited, so no two different inputs share a hash stream.
 */
function hashFile(hash: Hash, path: string, file: string) {
  const digest = createHash('sha256').update(readFileSync(file)).digest('hex');
  hash.update(`file\0${path}\0${digest}\n`);
}

function hashDirectory(directory: string, base: string, hash: Hash) {
  for (const entry of readdirSync(directory, { withFileTypes: true }).toSorted(
    // Code-unit order: locale-independent, like the rest of the fingerprint.
    (a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
  )) {
    const path = join(directory, entry.name);
    if (entry.isDirectory()) hashDirectory(path, base, hash);
    else hashFile(hash, relative(base, path), path);
  }
}

export function pageFingerprint(
  config: LayoutSeedConfig,
  path: string,
  configFile: string,
) {
  const screen = config.pages[path];
  if (!screen) throw new Error(`${path} is not a seeded page`);
  const { files, packages } = walk(config, [...config.sharedEntries, screen]);
  for (const entry of [...(config.shallowEntries ?? []), configFile])
    files.add(resolve(config.root, entry));
  const hash = createHash('sha256');
  for (const file of [...files].toSorted())
    hashFile(hash, relative(config.root, file), file);
  for (const identity of [...packages].toSorted())
    hash.update(`package\0${identity}\n`);
  hashFile(hash, config.lockfile, resolve(config.root, config.lockfile));
  for (const directory of config.hashDirectories ?? [])
    hashDirectory(resolve(config.root, directory), config.root, hash);
  return {
    fingerprint: hash.digest('hex').slice(0, 16),
    files: files.size,
    packages: packages.size,
  };
}
