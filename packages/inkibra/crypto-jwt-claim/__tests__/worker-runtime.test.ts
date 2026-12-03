import { describe, expect, test } from 'bun:test';
import { buildWorkerTarget } from '@inkibra/build-pack';
import { Miniflare } from 'miniflare';
import * as fs from 'node:fs';
import * as path from 'node:path';

describe('@inkibra/crypto-jwt-claim Worker runtime', () => {
  test('runs asynchronous JWT signing and verification in workerd with nodejs_compat', async () => {
    const fixtureDir = fs.mkdtempSync(
      path.join(import.meta.dir, 'tmp-worker-build-target-'),
    );
    const entrypoint = path.join(fixtureDir, 'worker.ts');
    const outdir = path.join(fixtureDir, 'out');
    const jwtClaimSource = path.join(import.meta.dir, '..', 'index.ts');
    const workerScript = `
import { issueJWT, validateJWT } from ${JSON.stringify(jwtClaimSource)};

const secret = 'worker-build-target-secret';
const issuer = 'worker-build-target';

export default {
  async fetch() {
    const issued = await issueJWT(secret, issuer, 'subject', { role: 'reader' });
    const verified = await validateJWT(secret, issuer, issued.tokenString);
    let tamperedRejected = false;
    const lastCharacter = issued.tokenString.at(-1);
    const tamperedToken =
      issued.tokenString.slice(0, -1) + (lastCharacter === 'a' ? 'b' : 'a');
    try {
      await validateJWT(secret, issuer, tamperedToken);
    } catch {
      tamperedRejected = true;
    }
    return Response.json({
      accepted:
        verified.iss === issuer &&
        verified.sub === 'subject' &&
        verified.payload.role === 'reader',
      tamperedRejected,
    });
  },
};
`;
    fs.writeFileSync(entrypoint, workerScript);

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
        accepted: true,
        tamperedRejected: true,
      });
    } finally {
      try {
        await miniflare?.dispose();
      } finally {
        fs.rmSync(fixtureDir, { recursive: true, force: true });
      }
    }
  }, 30000);
});
