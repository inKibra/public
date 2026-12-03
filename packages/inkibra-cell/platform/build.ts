// An upload as Cloudflare takes it (modules and metadata) built into a Cell
// bundle: the modules written to a directory, an entry that hands the main
// module, the metadata and the fleet's profile to `workerFromUpload`
// (../cloudflare/upload.ts), and Bun's build of it with Cloudflare's
// built-in modules mapped to the adapter's and Workers' module types
// (`.wasm` a `WebAssembly.Module`, as Workers imports it).

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import { cloudflareOnCell } from '../cloudflare/plugin';
import type { UploadMetadata, UploadProfile } from '../cloudflare/upload';

/** One module of an upload: its name (a path), its bytes and its Content-Type. */
export type UploadModule = { name: string; type: string; bytes: Uint8Array };

const UPLOAD = resolve(import.meta.dir, '../cloudflare/upload.ts');

/** Workers' module types: a `.wasm` import is a compiled module; `.bin` and `.txt`/`.html` are bytes and text. */
const workersModules: BunPlugin = {
  name: 'workers-modules',
  setup(build) {
    build.onLoad({ filter: /\.wasm$/ }, async (args) => ({
      contents: `export default new WebAssembly.Module(Buffer.from(${JSON.stringify(Buffer.from(await Bun.file(args.path).arrayBuffer()).toString('base64'))}, 'base64'));`,
      loader: 'js',
    }));
    build.onLoad({ filter: /\.bin$/ }, async (args) => ({
      contents: `export default Buffer.from(${JSON.stringify(Buffer.from(await Bun.file(args.path).arrayBuffer()).toString('base64'))}, 'base64').buffer;`,
      loader: 'js',
    }));
  },
};

export class BuildError extends Error {
  override readonly name = 'BuildError';
}

/** Builds the upload in `dir`; answers the bundle's path. */
export async function buildUpload(
  dir: string,
  modules: readonly UploadModule[],
  metadata: UploadMetadata,
  profile: UploadProfile,
): Promise<string> {
  const main = metadata.main_module ?? modules[0]?.name;
  if (main === undefined || !modules.some((module) => module.name === main))
    throw new BuildError(
      `the main module ${String(main)} is not among the uploaded modules`,
    );
  const sources = join(dir, 'modules');
  for (const module of modules) {
    const path = resolve(sources, module.name);
    if (!path.startsWith(`${resolve(sources)}/`))
      throw new BuildError(
        `a module's name leaves its directory: ${module.name}`,
      );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, module.bytes);
  }
  const entry = join(dir, 'entry.ts');
  writeFileSync(
    entry,
    [
      `import * as module from ${JSON.stringify(`./modules/${main}`)};`,
      `import { workerFromUpload } from ${JSON.stringify(UPLOAD)};`,
      `workerFromUpload(module, ${JSON.stringify(metadata)}, ${JSON.stringify(profile)});`,
      '',
    ].join('\n'),
  );
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    format: 'esm',
    plugins: [cloudflareOnCell, workersModules],
  });
  if (!built.success) throw new BuildError(built.logs.map(String).join('\n'));
  const bundle = join(dir, 'bundle.js');
  writeFileSync(bundle, await built.outputs[0]!.text());
  return bundle;
}
