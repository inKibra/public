import { readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

export const REPO_ROOT = resolve(import.meta.dir, '../../../..');
export const MANIFEST_VERSION = 1;

export type ModuleRecord = {
  sourceHash: string;
  /** Identity of the consumer generator that produced the module's source; absent for schema files. */
  generator?: string;
  /** Prepared module file under `<cache>/modules`, or null when the source was refused. */
  module: string | null;
  /** Repository-relative files whose declarations the source's schemas depend on. */
  deps: string[];
  refusals: string[];
};

export type SchemaManifest = {
  version: number;
  toolchain: string;
  modules: Record<string, ModuleRecord>;
  depHashes: Record<string, string>;
};

/**
 * Prepared modules name the schema runtime and their cache directory by these
 * placeholders, and `readPreparedModule` fills in where they are now. A cache
 * prepared in one checkout or directory (a CI container) is then readable from
 * another (the runner that restores it).
 */
export const RUNTIME_PLACEHOLDER = '<inkibra-schema-runtime>';
export const CACHE_PLACEHOLDER = '<inkibra-schema-cache>';
const RUNTIME_INDEX = join(
  REPO_ROOT,
  'packages/inkibra/schema-runtime/index.ts',
);

export function getSchemaCacheDir(): string {
  return resolve(
    process.env.INKIBRA_SCHEMA_CACHE_DIR ??
      join(REPO_ROOT, 'node_modules/.cache/inkibra-schemas'),
  );
}

export function hashText(text: string): string {
  return Bun.hash(text).toString(36);
}

let toolchain: string | undefined;

/** Generator, runtime and tsrs identity: a change to any of them invalidates every entry. */
export function schemaToolchainIdentity(): string {
  if (toolchain !== undefined) return toolchain;
  const files = [
    join(import.meta.dir, 'convert.ts'),
    join(import.meta.dir, 'prepare.ts'),
    join(import.meta.dir, 'manifest.ts'),
    join(import.meta.dir, '../plugins/type-macros.ts'),
    join(import.meta.dir, '../tsrs-syntax.ts'),
    require.resolve('tsrs/package.json'),
  ];
  toolchain = hashText(
    files.map((file) => readFileSync(file, 'utf8')).join('\0'),
  );
  return toolchain;
}

const PREPARE_COMMAND = 'bun run prepare:schemas';

// Both caches follow the files on disk: a long-lived process (dev server,
// test run) sees a re-prepared cache and edited sources without restarting.
let manifest:
  { cacheDir: string; mtimeMs: number; value: SchemaManifest } | undefined;
const fileHashes = new Map<
  string,
  { mtimeMs: number; size: number; hash: string }
>();

// A same-size rewrite within one timestamp tick keeps mtime and size, so a
// hash is only reused when the file was already older than this when hashed
// (git's "racily clean" rule). Filesystem timestamps can be as coarse as 1 s.
const TIMESTAMP_GRANULARITY_MS = 2_000;

function currentHash(rel: string): string {
  const file = join(REPO_ROOT, rel);
  let stat: { mtimeMs: number; size: number };
  try {
    stat = statSync(file);
  } catch {
    return 'missing';
  }
  const cached = fileHashes.get(rel);
  if (
    cached !== undefined &&
    cached.mtimeMs === stat.mtimeMs &&
    cached.size === stat.size
  )
    return cached.hash;
  const hash = hashText(readFileSync(file, 'utf8'));
  if (Date.now() - stat.mtimeMs > TIMESTAMP_GRANULARITY_MS)
    fileHashes.set(rel, { mtimeMs: stat.mtimeMs, size: stat.size, hash });
  else fileHashes.delete(rel);
  return hash;
}

function readManifest(cacheDir: string): SchemaManifest {
  const path = join(cacheDir, 'manifest.json');
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch (cause) {
    throw new Error(
      `No prepared schemas in ${cacheDir}. Run from the repository root: ${PREPARE_COMMAND}`,
      { cause },
    );
  }
  if (
    manifest !== undefined &&
    manifest.cacheDir === cacheDir &&
    manifest.mtimeMs === mtimeMs
  )
    return manifest.value;
  const parsed: SchemaManifest = JSON.parse(readFileSync(path, 'utf8'));
  if (
    parsed.version !== MANIFEST_VERSION ||
    parsed.toolchain !== schemaToolchainIdentity()
  ) {
    throw new Error(
      `Prepared schemas in ${cacheDir} come from another toolchain. Run: ${PREPARE_COMMAND}`,
    );
  }
  manifest = { cacheDir, mtimeMs, value: parsed };
  return parsed;
}

/**
 * The prepared module for a schema source, cache-only: a missing, refused or
 * stale entry fails with the source path and the preparation command. Freshness
 * is the source's own hash plus the hashes of the files its types come from.
 */
export function readPreparedModule(path: string, source: string): string {
  const cacheDir = getSchemaCacheDir();
  const current = readManifest(cacheDir);
  const rel = relative(REPO_ROOT, path);
  const record = current.modules[rel];
  if (record === undefined)
    throw new Error(
      `Schema source ${rel} is not prepared. Run: ${PREPARE_COMMAND}`,
    );
  if (record.module === null) {
    throw new Error(
      `Schema source ${rel} cannot be prepared:\n  ${record.refusals.join('\n  ')}`,
    );
  }
  if (record.sourceHash !== hashText(source)) {
    throw new Error(
      `Prepared schemas for ${rel} are stale (source changed). Run: ${PREPARE_COMMAND}`,
    );
  }
  for (const dep of record.deps) {
    if (current.depHashes[dep] !== currentHash(dep)) {
      throw new Error(
        `Prepared schemas for ${rel} are stale (${dep} changed). Run: ${PREPARE_COMMAND}`,
      );
    }
  }
  return resolvePreparedImports(
    readFileSync(join(cacheDir, 'modules', record.module), 'utf8'),
    cacheDir,
  );
}

const RUNTIME_IMPORT = `import * as __schemaRuntime from ${JSON.stringify(RUNTIME_PLACEHOLDER)};`;
const DEFINITION_IMPORT = new RegExp(
  `^(import [A-Za-z_$][\\w$]* from )"${CACHE_PLACEHOLDER}/((?:defs|shared)/[^"]+)";$`,
);

/**
 * Fills in the placeholders of the import lines preparation wrote at the top
 * of a module, and nothing below them: the rest is the author's source, where
 * the same text could be a literal.
 */
function resolvePreparedImports(text: string, cacheDir: string): string {
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!;
    if (index === 0 && line === RUNTIME_IMPORT) {
      lines[index] =
        `import * as __schemaRuntime from ${JSON.stringify(RUNTIME_INDEX)};`;
      continue;
    }
    const definition = DEFINITION_IMPORT.exec(line);
    if (definition === null) break;
    lines[index] =
      `${definition[1]}${JSON.stringify(join(cacheDir, definition[2]!))};`;
  }
  return lines.join('\n');
}
