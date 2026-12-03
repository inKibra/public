import { describe, expect, test } from 'bun:test';
import { Miniflare, type ModuleDefinition } from 'miniflare';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { buildWorkerTarget } from './worker-build-target';
import { prepareAndConsume } from './__tests__/prepare-and-consume';

describe('buildWorkerTarget', () => {
  test('builds a Worker whose imported schema validator executes at runtime', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const contractPath = path.join(fixtureDir, 'worker-contract.ts');
    const schemaPath = path.join(fixtureDir, 'worker.schemas.ts');
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');

    fs.writeFileSync(
      contractPath,
      `
export type Payload = { value: string };
`,
    );
    fs.writeFileSync(
      schemaPath,
      `
import typia from 'typia/lib/module';
import type { Payload } from './worker-contract';

export const validatePayload = typia.createValidate<Payload>();
`,
    );
    fs.writeFileSync(
      entrypoint,
      `
import { validatePayload } from './worker.schemas';

export default {
  async fetch() {
    const valid = validatePayload({ value: 'ok' });
    const invalid = validatePayload({ value: 42 });
    return Response.json({ valid: valid.success, invalid: invalid.success });
  },
};
`,
    );

    try {
      const buildResult = await prepareAndConsume(fixtureDir, () =>
        buildWorkerTarget({
          entrypoint,
          outdir,
        }),
      );

      expect(buildResult.success).toBe(true);
      const output = buildResult.outputs[0];
      if (output === undefined) {
        throw new Error('Worker build produced no output');
      }

      const worker = await import(
        `${pathToFileURL(output.path).href}?t=${Date.now()}`
      );
      const response = await worker.default.fetch(
        new Request('https://example.test/'),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ valid: true, invalid: false });
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);

  test('starts workerd with matching native ESM and top-level require node:util', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');

    fs.writeFileSync(
      entrypoint,
      `
import { format, inspect } from 'node:util';

const requiredUtil = require('node:util');

export default {
  async fetch() {
    return Response.json({
      inspect: requiredUtil.inspect({ answer: 42 }),
      format: format('value=%s', 42),
      sameInspect: requiredUtil.inspect === inspect,
      sameFormat: requiredUtil.format === format,
    });
  },
};
`,
    );

    let miniflare: Miniflare | undefined;
    try {
      const buildResult = await buildWorkerTarget({
        entrypoint,
        outdir,
      });

      expect(buildResult.success).toBe(true);
      const output = buildResult.outputs[0];
      if (output === undefined) {
        throw new Error('Worker build produced no output');
      }

      miniflare = new Miniflare({
        compatibilityDate: '2026-07-28',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: await output.text(),
      });
      const response = await miniflare.dispatchFetch('https://example.test/');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        inspect: '{ answer: 42 }',
        format: 'value=42',
        sameInspect: true,
        sameFormat: true,
      });
    } finally {
      await miniflare?.dispose();
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);

  test('resolves createRequire(import.meta.url) built-ins of prebundled ESM in workerd', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');

    // The shape Bun and esbuild emit for a package's own ESM bundle.
    fs.writeFileSync(
      entrypoint,
      `
import { createRequire } from 'node:module';

const __require = createRequire(import.meta.url);
const http = __require('http');
const { Buffer } = __require('node:buffer');

export default {
  async fetch() {
    let missing = '';
    try {
      __require('left-pad');
    } catch (error) {
      missing = error instanceof Error ? error.message : String(error);
    }
    return Response.json({
      http: typeof http.request,
      buffer: Buffer.from('ok').toString('base64'),
      missing,
    });
  },
};
`,
    );

    let miniflare: Miniflare | undefined;
    try {
      const buildResult = await buildWorkerTarget({ entrypoint, outdir });

      expect(buildResult.success).toBe(true);
      const output = buildResult.outputs[0];
      if (output === undefined) {
        throw new Error('Worker build produced no output');
      }

      miniflare = new Miniflare({
        compatibilityDate: '2026-07-28',
        compatibilityFlags: ['nodejs_compat'],
        modules: true,
        script: await output.text(),
      });
      const response = await miniflare.dispatchFetch('https://example.test/');

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        http: 'function',
        buffer: 'b2s=',
        missing: 'A Worker can require only Node built-ins, not left-pad',
      });
    } finally {
      await miniflare?.dispose();
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);

  test('loads split modules on demand with shared state and native Node utilities', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');
    fs.writeFileSync(
      path.join(fixtureDir, 'state.ts'),
      'export const state = { loaded: false, requests: 0 };\n',
    );
    fs.writeFileSync(
      path.join(fixtureDir, 'lazy.ts'),
      `
import { format } from 'node:util';
import { state } from './state';
const requiredUtil = require('node:util');
state.loaded = true;
export function next() {
  return {
    value: format('request=%s', ++state.requests),
    sameFormat: requiredUtil.format === format,
  };
}
`,
    );
    fs.writeFileSync(
      entrypoint,
      `
import { state } from './state';
export default {
  async fetch(request) {
    if (new URL(request.url).pathname === '/state') {
      return Response.json(state);
    }
    // Exercise deferred evaluation; a static import would load this at startup.
    const { next } = await import('./lazy');
    return Response.json(next());
  },
};
`,
    );

    let miniflare: Miniflare | undefined;
    try {
      const result = await buildWorkerTarget({
        entrypoint,
        outdir,
        splitting: true,
      });
      expect(result.success).toBe(true);
      const modules: ModuleDefinition[] = await Promise.all(
        result.outputs.map(async (output) => ({
          type: 'ESModule',
          path: output.path,
          contents: await output.text(),
        })),
      );
      miniflare = new Miniflare({
        compatibilityDate: '2026-07-28',
        compatibilityFlags: ['nodejs_compat'],
        modules,
        modulesRoot: outdir,
      });
      const before = await miniflare.dispatchFetch(
        'https://example.test/state',
      );
      expect(await before.json()).toEqual({ loaded: false, requests: 0 });
      const first = await miniflare.dispatchFetch('https://example.test/');
      expect(await first.json()).toEqual({
        value: 'request=1',
        sameFormat: true,
      });
      const second = await miniflare.dispatchFetch('https://example.test/');
      expect(await second.json()).toEqual({
        value: 'request=2',
        sameFormat: true,
      });
      const after = await miniflare.dispatchFetch('https://example.test/state');
      expect(await after.json()).toEqual({ loaded: true, requests: 2 });
    } finally {
      await miniflare?.dispose();
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);

  test('executes explicit-node hashing and CommonJS bare-crypto HMAC in a built Worker', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');

    fs.writeFileSync(
      entrypoint,
      `
import { createHash } from 'node:crypto';
const { createHmac } = require('crypto');

export default {
  async fetch() {
    const digest = createHash('sha256')
      .update('worker-build-target')
      .digest('hex');
    const hmac = createHmac('sha256', 'key')
      .update('The quick brown fox jumps over the lazy dog')
      .digest('hex');
    return Response.json({ digest, hmac });
  },
};
`,
    );

    try {
      const buildResult = await prepareAndConsume(fixtureDir, () =>
        buildWorkerTarget({
          entrypoint,
          outdir,
        }),
      );

      expect(buildResult.success).toBe(true);
      const output = buildResult.outputs[0];
      if (output === undefined) {
        throw new Error('Worker build produced no output');
      }

      const worker = await import(pathToFileURL(output.path).href);
      const response = await worker.default.fetch(
        new Request('https://example.test/'),
      );

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        digest:
          '180474bd974104ab72e0ed86301e388187ee44345495806575c655205b0493bf',
        hmac: 'f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8',
      });
    } finally {
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);
  test.each([false, true])(
    'instantiates lazy WASM with JavaScript glue in workerd (splitting=%s)',
    async (splitting) => {
      const fixtureDir = fs.mkdtempSync(
        path.join(import.meta.dir, 'tmp-worker-build-target-'),
      );
      const gluePath = path.join(fixtureDir, 'wasm-glue.js');
      const wasmPath = path.join(fixtureDir, 'callback.wasm');
      const entrypoint = path.join(fixtureDir, 'worker.ts');
      const outdir = path.join(fixtureDir, 'out');

      // This module imports ./wasm-glue.js.multiply, calls it with 6 and 7,
      // and exports the result as `run`.
      const wasmBytes = Uint8Array.from([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 11, 2, 96, 2, 127, 127, 1, 127, 96, 0,
        1, 127, 2, 27, 1, 14, 46, 47, 119, 97, 115, 109, 45, 103, 108, 117, 101,
        46, 106, 115, 8, 109, 117, 108, 116, 105, 112, 108, 121, 0, 0, 3, 2, 1,
        1, 7, 7, 1, 3, 114, 117, 110, 0, 1, 10, 10, 1, 8, 0, 65, 6, 65, 7, 16,
        0, 11,
      ]);
      fs.writeFileSync(
        gluePath,
        'export const multiply = (left, right) => left * right;\n',
      );
      fs.writeFileSync(wasmPath, wasmBytes);
      fs.writeFileSync(
        entrypoint,
        `
export default {
  async fetch() {
    // Exercise WASM resolution from a separately loaded module, not the entrypoint.
    const { run } = await import('./callback.wasm');
    return Response.json({ result: run() });
  },
};
`,
      );

      let miniflare: Miniflare | undefined;
      try {
        const buildResult = await buildWorkerTarget({
          entrypoint,
          outdir,
          splitting,
        });
        expect(buildResult.success).toBe(true);
        const wasmFilename = fs
          .readdirSync(outdir)
          .find((filename) => filename.endsWith('.wasm'));
        if (wasmFilename === undefined) {
          throw new Error('Worker build produced no compiled WASM module');
        }
        const modules: ModuleDefinition[] = [
          ...(await Promise.all(
            buildResult.outputs.map(
              async (output): Promise<ModuleDefinition> => ({
                type: 'ESModule',
                path: output.path,
                contents: await output.text(),
              }),
            ),
          )),
          {
            type: 'CompiledWasm',
            path: path.join(outdir, wasmFilename),
            contents: Uint8Array.from(
              fs.readFileSync(path.join(outdir, wasmFilename)),
            ),
          },
        ];
        miniflare = new Miniflare({
          compatibilityDate: '2026-07-28',
          modules,
          modulesRoot: outdir,
        });

        const response = await miniflare.dispatchFetch('https://example.test/');
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({ result: 42 });
      } finally {
        await miniflare?.dispose();
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    },
    30000,
  );
  test('imports a compiled WebAssembly.Module with ?module in workerd', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const outdir = path.join(fixtureDir, 'out');
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    // Imports ./wasm-glue.js.multiply and exports `run` = multiply(6, 7);
    // the Worker supplies that import itself, as wasm-bindgen glue does.
    fs.writeFileSync(
      path.join(fixtureDir, 'callback.wasm'),
      Uint8Array.from([
        0, 97, 115, 109, 1, 0, 0, 0, 1, 11, 2, 96, 2, 127, 127, 1, 127, 96, 0,
        1, 127, 2, 27, 1, 14, 46, 47, 119, 97, 115, 109, 45, 103, 108, 117, 101,
        46, 106, 115, 8, 109, 117, 108, 116, 105, 112, 108, 121, 0, 0, 3, 2, 1,
        1, 7, 7, 1, 3, 114, 117, 110, 0, 1, 10, 10, 1, 8, 0, 65, 6, 65, 7, 16,
        0, 11,
      ]),
    );
    fs.writeFileSync(
      entrypoint,
      `
import compiled from './callback.wasm?module';
export default {
  async fetch() {
    const instance = new WebAssembly.Instance(compiled, {
      './wasm-glue.js': { multiply: (left, right) => left * right },
    });
    return Response.json({
      isModule: compiled instanceof WebAssembly.Module,
      result: instance.exports.run(),
    });
  },
};
`,
    );
    let miniflare: Miniflare | undefined;
    try {
      const buildResult = await buildWorkerTarget({ entrypoint, outdir });
      expect(buildResult.success).toBe(true);
      const wasmFilename = fs
        .readdirSync(outdir)
        .find((filename) => filename.endsWith('.wasm'));
      if (wasmFilename === undefined)
        throw new Error('Worker build produced no compiled WASM module');
      miniflare = new Miniflare({
        compatibilityDate: '2026-07-28',
        modules: [
          ...(await Promise.all(
            buildResult.outputs.map(
              async (output): Promise<ModuleDefinition> => ({
                type: 'ESModule',
                path: output.path,
                contents: await output.text(),
              }),
            ),
          )),
          {
            type: 'CompiledWasm',
            path: path.join(outdir, wasmFilename),
            contents: Uint8Array.from(
              fs.readFileSync(path.join(outdir, wasmFilename)),
            ),
          },
        ],
        modulesRoot: outdir,
      });
      const response = await miniflare.dispatchFetch('https://example.test/');
      expect(await response.json()).toEqual({ isModule: true, result: 42 });
    } finally {
      await miniflare?.dispose();
      fs.rmSync(fixtureDir, { recursive: true, force: true });
    }
  }, 30000);
});
