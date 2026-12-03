// Sealed secrets: a value opens only with the fleet's private key, and only
// as the deployment's, environment's and name's it was sealed for.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { append, current, emptyConfig, entries } from './ledger';
import {
  binding,
  copySecrets,
  generateFleetKey,
  listSecrets,
  open,
  fleetPublicKey,
  putFleetKey,
  readFleetKey,
  removeSecrets,
  seal,
  type SecretSet,
  setSecrets,
} from './secrets';
import { directoryStore, keys, readJson } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-secrets-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

// The vector `crates/celld/secrets.rs` opens too.
const FLEET_PRIVATE = Buffer.from(
  Array.from({ length: 32 }, (_, i) => i + 1),
).toString('base64');
const EPHEMERAL = new Uint8Array(Array.from({ length: 32 }, (_, i) => 200 - i));
const VECTOR =
  'ja/P7q6QRe6aeNeKmfzzLneB5EHrBzCWw0K44tzDthK7/jqzbkj+xXkfsAiMABQnnZW9bohDceNOhrTjOicigMFJjI1nCLs1i8ARfQ==';

describe('sealed secrets', () => {
  test('a value opens with the fleet key under its own binding, and under no other', () => {
    const fleet = generateFleetKey();
    const bound = binding('web', 'pr-1-20261111-abcd', 'DATABASE_URL');
    const sealed = seal(fleet.publicKey, bound, 'postgres://user:pw@db/app');
    expect(open(fleet.privateKey, bound, sealed)).toBe(
      'postgres://user:pw@db/app',
    );
    // Another environment, another name, another deployment, another fleet: nothing.
    expect(
      open(
        fleet.privateKey,
        binding('web', 'main-20261111-wxyz', 'DATABASE_URL'),
        sealed,
      ),
    ).toBeNull();
    expect(
      open(
        fleet.privateKey,
        binding('web', 'pr-1-20261111-abcd', 'OTHER'),
        sealed,
      ),
    ).toBeNull();
    expect(
      open(
        fleet.privateKey,
        binding('billing', 'pr-1-20261111-abcd', 'DATABASE_URL'),
        sealed,
      ),
    ).toBeNull();
    expect(open(generateFleetKey().privateKey, bound, sealed)).toBeNull();
    // Tampered, truncated.
    const bytes = Buffer.from(sealed, 'base64');
    bytes[40] = (bytes[40] ?? 0) ^ 1;
    expect(open(fleet.privateKey, bound, bytes.toString('base64'))).toBeNull();
    expect(open(fleet.privateKey, bound, 'AAAA')).toBeNull();
    // Two seals of one value differ (each has its own key).
    expect(seal(fleet.publicKey, bound, 'x')).not.toBe(
      seal(fleet.publicKey, bound, 'x'),
    );
  });

  test('the seal is the one the node opens (a fixed vector)', async () => {
    const { createPrivateKey, createPublicKey } = await import('node:crypto');
    const pkcs8 = Buffer.concat([
      Buffer.from('302e020100300506032b656e04220420', 'hex'),
      Buffer.from(FLEET_PRIVATE, 'base64'),
    ]);
    const fleetPublic = createPublicKey(
      createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' }),
    )
      .export({ format: 'der', type: 'spki' })
      .subarray(-32)
      .toString('base64');
    const sealed = seal(
      fleetPublic,
      binding('web', 'main-20261111-zvt5', 'FILES_SECRET'),
      'correct horse battery staple',
      EPHEMERAL,
    );
    expect(sealed).toBe(VECTOR);
    expect(
      open(
        FLEET_PRIVATE,
        binding('web', 'main-20261111-zvt5', 'FILES_SECRET'),
        sealed,
      ),
    ).toBe('correct horse battery staple');
  });

  test("a private key gives its pair's public key, and the bucket's key reads back", async () => {
    const pair = generateFleetKey();
    expect(fleetPublicKey(`${pair.privateKey}\n`)).toBe(pair.publicKey);
    expect(() => fleetPublicKey('c2hvcnQ=')).toThrow(/not an X25519/);
    const store = directoryStore(join(dir, 'read-key'));
    expect(await readFleetKey(store, 'dev')).toBeNull();
    await putFleetKey(store, 'dev', pair.publicKey);
    expect(await readFleetKey(store, 'dev')).toBe(pair.publicKey);
  });

  test('set, list and remove write a new set and a ledger entry; values never appear', async () => {
    const store = directoryStore(join(dir, 'sets'));
    const fleet = generateFleetKey();
    await putFleetKey(store, 'dev', fleet.publicKey);
    await expect(putFleetKey(store, 'dev', fleet.publicKey)).rejects.toThrow(
      /already has a key/,
    );
    await append(store, 'web', 'e1', () => ({
      transition: { kind: 'create', name: 'main', fleet: 'dev' },
      state: { head: null, previous: null, config: emptyConfig() },
    }));
    await expect(
      setSecrets(store, 'dev', 'web', 'e1', { lower: 'x' }),
    ).rejects.toThrow(/secret name/);
    await expect(
      setSecrets(store, 'nope', 'web', 'e1', { A: 'x' }),
    ).rejects.toThrow(/has no key/);
    const first = await setSecrets(store, 'dev', 'web', 'e1', {
      DATABASE_URL: 'postgres://one',
      API_KEY: 'k-1',
    });
    expect([first.names, first.changed]).toEqual([
      ['API_KEY', 'DATABASE_URL'],
      ['API_KEY', 'DATABASE_URL'],
    ]);
    const second = await setSecrets(store, 'dev', 'web', 'e1', {
      API_KEY: 'k-2',
    });
    expect(second.set).not.toBe(first.set);
    expect(await listSecrets(store, 'web', 'e1')).toEqual({
      set: second.set,
      names: ['API_KEY', 'DATABASE_URL'],
      references: {},
    });
    const set = await readJson<SecretSet>(
      store,
      keys.secrets('web', second.set ?? ''),
    );
    expect(
      open(
        fleet.privateKey,
        binding('web', 'e1', 'API_KEY'),
        set?.values.API_KEY ?? '',
      ),
    ).toBe('k-2');
    expect(
      open(
        fleet.privateKey,
        binding('web', 'e1', 'DATABASE_URL'),
        set?.values.DATABASE_URL ?? '',
      ),
    ).toBe('postgres://one');
    // The earlier set is still there (a rollback target), unchanged.
    const earlier = await readJson<SecretSet>(
      store,
      keys.secrets('web', first.set ?? ''),
    );
    expect(
      open(
        fleet.privateKey,
        binding('web', 'e1', 'API_KEY'),
        earlier?.values.API_KEY ?? '',
      ),
    ).toBe('k-1');
    const removed = await removeSecrets(store, 'web', 'e1', [
      'API_KEY',
      'NOT_THERE',
    ]);
    expect([removed.names, removed.removed]).toEqual([
      ['DATABASE_URL'],
      ['API_KEY'],
    ]);
    expect(
      (await removeSecrets(store, 'web', 'e1', ['NOT_THERE'])).seq,
    ).toBeNull();
    // The ledger and the state name sets and names, never a value.
    const written = JSON.stringify([
      await entries(store, 'web', 'e1', 50),
      await current(store, 'web', 'e1'),
    ]);
    expect(written).not.toContain('postgres://');
    expect(written).not.toContain('k-1');
    expect(
      (await entries(store, 'web', 'e1', 50)).map((e) => e.transition.kind),
    ).toEqual(['create', 'secrets', 'secrets', 'secrets']);
  });

  test('a copy is a reference to the secret of its source; the last command wins', async () => {
    const store = directoryStore(join(dir, 'copies'));
    const fleet = generateFleetKey();
    await putFleetKey(store, 'dev', fleet.publicKey);
    for (const env of ['main', 'pr', 'pr2'])
      await append(store, 'web', env, () => ({
        transition: { kind: 'create', name: env, fleet: 'dev' },
        state: { head: null, previous: null, config: emptyConfig() },
      }));
    await setSecrets(store, 'dev', 'web', 'main', {
      MODEL_KEY: 'sk-main',
      DATABASE_URL: 'postgres://main',
    });
    await expect(
      copySecrets(store, 'web', 'pr', { environment: 'main' }, ['NOPE']),
    ).rejects.toThrow(/has no secret NOPE/);
    await expect(
      copySecrets(store, 'web', 'pr', { environment: 'pr' }, ['MODEL_KEY']),
    ).rejects.toThrow(/from itself/);
    const copied = await copySecrets(
      store,
      'web',
      'pr',
      { environment: 'main' },
      ['MODEL_KEY'],
    );
    expect([copied.names, copied.changed]).toEqual([
      ['MODEL_KEY'],
      ['MODEL_KEY'],
    ]);
    // The same copy again changes nothing.
    expect(
      (
        await copySecrets(store, 'web', 'pr', { environment: 'main' }, [
          'MODEL_KEY',
        ])
      ).seq,
    ).toBeNull();
    // Nothing of the value is in the target's set: only where it comes from.
    const set = await readJson<SecretSet>(
      store,
      keys.secrets('web', copied.set ?? ''),
    );
    expect(set).toEqual({
      deployment: 'web',
      environment: 'pr',
      values: {},
      references: {
        MODEL_KEY: {
          deployment: 'web',
          environment: 'main',
          name: 'MODEL_KEY',
        },
      },
    });
    // Under another name; and a copy of a copy points at the source.
    await copySecrets(
      store,
      'web',
      'pr',
      { environment: 'main' },
      ['DATABASE_URL'],
      { as: 'SOURCE_DATABASE_URL' },
    );
    await copySecrets(store, 'web', 'pr2', { environment: 'pr' }, [
      'MODEL_KEY',
    ]);
    expect((await listSecrets(store, 'web', 'pr2')).references).toEqual({
      MODEL_KEY: { deployment: 'web', environment: 'main', name: 'MODEL_KEY' },
    });
    // An own value replaces the reference; a copy replaces the own value.
    const own = await setSecrets(store, 'dev', 'web', 'pr', {
      MODEL_KEY: 'sk-preview',
    });
    const afterSet = await readJson<SecretSet>(
      store,
      keys.secrets('web', own.set ?? ''),
    );
    expect(Object.keys(afterSet?.references ?? {})).toEqual([
      'SOURCE_DATABASE_URL',
    ]);
    expect(
      open(
        fleet.privateKey,
        binding('web', 'pr', 'MODEL_KEY'),
        afterSet?.values.MODEL_KEY ?? '',
      ),
    ).toBe('sk-preview');
    const back = await copySecrets(
      store,
      'web',
      'pr',
      { environment: 'main' },
      ['MODEL_KEY'],
    );
    const afterCopy = await readJson<SecretSet>(
      store,
      keys.secrets('web', back.set ?? ''),
    );
    expect([
      Object.keys(afterCopy?.values ?? {}),
      Object.keys(afterCopy?.references ?? {}),
    ]).toEqual([[], ['MODEL_KEY', 'SOURCE_DATABASE_URL']]);
    expect(
      (await removeSecrets(store, 'web', 'pr', ['MODEL_KEY'])).removed,
    ).toEqual(['MODEL_KEY']);
    expect((await listSecrets(store, 'web', 'pr')).names).toEqual([
      'SOURCE_DATABASE_URL',
    ]);
  });
});
