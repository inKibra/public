// `cell capabilities`: the fleet's AI and mail, their credentials sealed to
// the fleet's key so that only its nodes open them.

import { afterAll, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capabilitiesKey,
  type NodeCapabilities,
  setCapabilities,
  showCapabilities,
} from './capabilities';
import {
  binding,
  fleetPublicKey,
  generateFleetKey,
  open,
  putFleetKey,
} from './secrets';
import { directoryStore, readJson } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-capabilities-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const store = directoryStore(dir);
const key = generateFleetKey();
await putFleetKey(store, 'work', fleetPublicKey(key.privateKey));

const capabilities: NodeCapabilities = {
  ai: {
    providers: {
      cloudflare: {
        kind: 'cloudflare',
        accountId: 'acct',
        token: 'CF_AI_TOKEN',
      },
    },
  },
  mail: {
    providers: {
      'bridge-dev': {
        kind: 'bridge',
        url: 'https://bridge.example.com',
        secret: 'MAIL_BRIDGE_DEV',
      },
    },
  },
};

test('each credential is sealed for the fleet, which alone opens it; show names them, never a value', async () => {
  const shown = await setCapabilities(store, 'work', capabilities, {
    CF_AI_TOKEN: 'cf-token',
    MAIL_BRIDGE_DEV: 'bridge-secret',
  });
  expect(shown.credentials).toEqual(['CF_AI_TOKEN', 'MAIL_BRIDGE_DEV']);
  expect(JSON.stringify(shown)).not.toContain('cf-token');
  const document = await readJson<{ secrets: Record<string, string> }>(
    store,
    capabilitiesKey('work'),
  );
  const sealed = document!.secrets.CF_AI_TOKEN!;
  expect(sealed).not.toContain('cf-token');
  expect(
    open(
      key.privateKey,
      binding('$capabilities', 'work', 'CF_AI_TOKEN'),
      sealed,
    ),
  ).toBe('cf-token');
  // Bound to this fleet and this name: as anything else it does not open.
  expect(
    open(
      key.privateKey,
      binding('$capabilities', 'other', 'CF_AI_TOKEN'),
      sealed,
    ),
  ).toBeNull();
  expect((await showCapabilities(store, 'work')).capabilities).toEqual(
    capabilities,
  );
});

test('a value is kept until it changes; a name with no value, a credential given inline, or an unknown kind is refused', async () => {
  // The token is kept, sealed as it was; only the new name needs a value.
  await setCapabilities(
    store,
    'work',
    {
      ...capabilities,
      ai: {
        providers: {
          ...capabilities.ai!.providers,
          exa: { kind: 'exa', key: 'EXA_KEY' },
        },
        websearch: 'exa',
      },
    },
    { EXA_KEY: 'exa-key' },
  );
  await expect(
    setCapabilities(
      store,
      'work',
      {
        ai: {
          providers: { deepgram: { kind: 'deepgram', key: 'DEEPGRAM_KEY' } },
        },
      },
      {},
    ),
  ).rejects.toThrow('no value for DEEPGRAM_KEY');
  await expect(
    setCapabilities(
      store,
      'work',
      {
        ai: {
          providers: {
            cloudflare: {
              kind: 'cloudflare',
              accountId: 'acct',
              token: 'cfat_the-token-itself',
            },
          },
        },
      },
      {},
    ),
  ).rejects.toThrow("a credential's name");
  await expect(
    setCapabilities(
      store,
      'work',
      { mail: { providers: { x: { kind: 'carrier-pigeon' } as never } } },
      {},
    ),
  ).rejects.toThrow('kind "carrier-pigeon"');
});
