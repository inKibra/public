import { describe, expect, test } from 'bun:test';
import type { SiteDriverConfig } from '@inkibra/site-driver-core';
import { encodeSiteDriverConfigBinding } from '@inkibra/site-driver-core/deploy-compile';
import { decodeSiteDriverConfigBinding } from './config';

function createConfig(
  overrides: Partial<SiteDriverConfig> = {},
): SiteDriverConfig {
  return {
    configVersion: 'worker-decode-tests',
    scriptName: 'site-driver',
    routes: [
      {
        zoneName: 'example.com',
        hostPattern: '*',
        pathPattern: '/*',
        handler: 'router',
      },
    ],
    origin: 'https://origin.example.test',
    bindings: { discoveryKv: 'DISCOVERY' },
    ...overrides,
  };
}
describe('decodeSiteDriverConfigBinding', () => {
  test('decodes gzip+base64 transport and preserves config exactly', async () => {
    const config = createConfig();

    await expect(
      decodeSiteDriverConfigBinding(
        encodeSiteDriverConfigBinding(JSON.stringify(config)),
      ),
    ).resolves.toEqual(config);
  });

  test('rejects unsupported config binding transport version', async () => {
    await expect(decodeSiteDriverConfigBinding('v2:e30=')).rejects.toThrow(
      /unsupported.*version/i,
    );
  });

  test('rejects missing config bindings before reading transport bytes', () => {
    for (const binding of [undefined, '']) {
      expect(() => decodeSiteDriverConfigBinding(binding)).toThrow(
        /^Missing Site Driver config binding$/,
      );
    }
  });

  test('rejects malformed base64 config binding payloads with a binding error', async () => {
    await expect(
      decodeSiteDriverConfigBinding('v1:%%%not-base64%%%'),
    ).rejects.toThrow(/base64/i);
  });

  test('rejects valid-base64 config binding payloads that are not gzip', async () => {
    await expect(
      decodeSiteDriverConfigBinding(
        `v1:${Buffer.from('not gzip').toString('base64')}`,
      ),
    ).rejects.toThrow();
  });

  test('rejects decoded JSON that is not a valid SiteDriverConfig', async () => {
    const invalidConfigBinding = encodeSiteDriverConfigBinding(
      JSON.stringify({
        ...createConfig(),
        origin: '',
      }),
    );

    await expect(
      decodeSiteDriverConfigBinding(invalidConfigBinding),
    ).rejects.toThrow(/origin/i);
  });
});
