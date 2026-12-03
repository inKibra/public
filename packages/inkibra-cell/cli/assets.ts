// A release's static assets (Wrangler's `assets`): the directory's files,
// each stored by content, and the index the nodes serve from.
//
// The index is celld's (`crates/celld/protocol.rs`, `AssetIndex`), which
// celld's own resolver reads on the node (`crates/celld/assets.rs`): this
// file writes what `celld deploy` writes (`build_assets`), with the same
// rules, so the node refuses nothing this accepts.

import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { extname, join } from 'node:path';

export type AssetOptions = {
  /** The directory of files to serve (Wrangler's `assets.directory`). */
  directory: string;
  /** `auto-trailing-slash` when absent. */
  htmlHandling?:
    | 'auto-trailing-slash'
    | 'force-trailing-slash'
    | 'drop-trailing-slash'
    | 'none';
  /** `none` when absent: a path with no asset goes to the Worker. */
  notFoundHandling?: 'none' | 'single-page-application' | '404-page';
  /** The Worker answers first: always, or for these routes (`/api/*`, `!/api/public/*`). */
  runWorkerFirst?: boolean | readonly string[];
  /**
   * The Worker's compatibility date, which decides one thing here, as on
   * Cloudflare: from 2025-04-01 a browser's navigation to a path with no
   * asset gets the not-found handling (the 404 page, or the application's
   * index) instead of the Worker. `2025-04-01` when absent.
   */
  compatibilityDate?: string;
};

/** The release record's reference to its index. */
export type AssetReference = {
  sha256: string;
  fileCount: number;
  totalBytes: number;
};

const MAX_FILES = 20_000;
const MAX_BYTES = 1024 * 1024 * 1024;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_DIRECTIVE_BYTES = 100 * 1024;

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  cjs: 'text/javascript; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  svg: 'image/svg+xml',
  webmanifest: 'application/manifest+json; charset=utf-8',
  wasm: 'application/wasm',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  otf: 'font/otf',
  mp3: 'audio/mpeg',
  wav: 'audio/wav',
  ogg: 'audio/ogg',
  mp4: 'video/mp4',
  webm: 'video/webm',
  zip: 'application/zip',
  gz: 'application/gzip',
  br: 'application/octet-stream',
};

/** A stored path is the one a request for it decodes to. */
function canonical(path: string): boolean {
  if (!path.startsWith('/') || path.includes('\\') || path.includes('\0'))
    return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(path);
  } catch {
    return false;
  }
  return (
    decoded === path &&
    !path
      .split('/')
      .slice(1)
      .some((segment) => segment === '' || segment === '.' || segment === '..')
  );
}

function collect(
  directory: string,
  relative: string,
  files: [string, string][],
): void {
  for (const name of readdirSync(directory).sort()) {
    const path = join(directory, name);
    if (relative === '' && name === '.assetsignore')
      throw new Error(`${path} is not supported; remove it`);
    if (relative === '' && name === '_worker.js')
      throw new Error(
        `refusing to publish reserved Worker source as an asset: ${path}`,
      );
    if (relative === '' && (name === '_headers' || name === '_redirects'))
      continue;
    const child = relative === '' ? name : `${relative}/${name}`;
    if (child.length + 1 > 1024)
      throw new Error(`asset path exceeds 1024 bytes: /${child}`);
    if (!canonical(`/${child}`))
      throw new Error(
        `asset path is not canonical: ${JSON.stringify(`/${child}`)}`,
      );
    const stat = lstatSync(path);
    if (stat.isSymbolicLink())
      throw new Error(`asset tree contains a symbolic link: ${path}`);
    if (stat.isDirectory()) collect(path, child, files);
    else if (stat.isFile()) files.push([child, path]);
    else throw new Error(`asset tree contains a special file: ${path}`);
  }
}

function directive(directory: string, name: string): string | undefined {
  const path = join(directory, name);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(path);
  } catch {
    return undefined;
  }
  if (!stat.isFile())
    throw new Error(`asset directive ${path} is not a regular file`);
  if (stat.size > MAX_DIRECTIVE_BYTES)
    throw new Error(`asset directive ${path} exceeds 100 KiB`);
  return readFileSync(path, 'utf8');
}

export type BuiltAssets = {
  /** The index's bytes, as stored. */
  index: Uint8Array;
  reference: AssetReference;
  /** Each distinct body, by its SHA-256. */
  blobs: Map<string, Uint8Array>;
};

/** The directory as an index and its bodies; nothing is written. */
export function buildAssets(options: AssetOptions): BuiltAssets {
  const files: [string, string][] = [];
  collect(options.directory, '', files);
  if (files.length > MAX_FILES)
    throw new Error(`asset directory exceeds the ${MAX_FILES}-file limit`);
  // (Sorted as the node's map sorts: by the path's bytes.)
  const entries: Record<
    string,
    { sha256: string; bytes: number; content_type?: string }
  > = {};
  const blobs = new Map<string, Uint8Array>();
  let totalBytes = 0;
  for (const [relative, path] of files.sort(([left], [right]) =>
    Buffer.compare(Buffer.from(left), Buffer.from(right)),
  )) {
    const body = new Uint8Array(readFileSync(path));
    if (body.length > MAX_FILE_BYTES)
      throw new Error(
        `asset ${JSON.stringify(`/${relative}`)} size (${body.length} bytes) exceeds ${MAX_FILE_BYTES} bytes`,
      );
    totalBytes += body.length;
    if (totalBytes > MAX_BYTES)
      throw new Error('asset directory exceeds the 1 GiB deployment limit');
    const sha256 = createHash('sha256').update(body).digest('hex');
    if (!blobs.has(sha256)) blobs.set(sha256, body);
    const contentType = CONTENT_TYPES[extname(path).slice(1).toLowerCase()];
    entries[`/${relative}`] = {
      sha256,
      bytes: body.length,
      ...(contentType === undefined ? {} : { content_type: contentType }),
    };
  }
  const routes = options.runWorkerFirst;
  if (Array.isArray(routes)) {
    if (
      routes.length === 0 ||
      routes.length > 100 ||
      !routes.some((route: string) => route.startsWith('/')) ||
      routes.some(
        (route: string) =>
          !(route.startsWith('/') || route.startsWith('!/')) ||
          route.length > 100,
      ) ||
      new Set(routes).size !== routes.length
    )
      throw new Error(
        'runWorkerFirst routes: up to 100 distinct routes, each "/…" or "!/…", at least one of them "/…"',
      );
  }
  const headers = directive(options.directory, '_headers');
  const redirects = directive(options.directory, '_redirects');
  const index = new TextEncoder().encode(
    JSON.stringify({
      schema_version: 1,
      entries,
      config: {
        ...(options.htmlHandling === undefined
          ? {}
          : { html_handling: options.htmlHandling }),
        ...(options.notFoundHandling === undefined
          ? {}
          : { not_found_handling: options.notFoundHandling }),
        run_worker_first: routes ?? false,
        compatibility_date: options.compatibilityDate ?? '2025-04-01',
        ...(headers === undefined ? {} : { headers }),
        ...(redirects === undefined ? {} : { redirects }),
      },
    }),
  );
  return {
    index,
    reference: {
      sha256: createHash('sha256').update(index).digest('hex'),
      fileCount: files.length,
      totalBytes,
    },
    blobs,
  };
}
