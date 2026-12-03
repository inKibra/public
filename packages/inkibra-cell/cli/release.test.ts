// The deployment tooling: content-addressed deploys where a policy-only
// change reuses the bundle; a deploy makes its release the head and a
// rollback returns to the one before; changes without a release in three
// tiers, validated, versioned, audited and rolled back; flag and setting
// evaluation from live values.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installLiveValues, rolloutBucket } from '../cell/cell';
import { followUpDelayHours, newPlanner } from './__tests__/fixtures/app';
import {
  currentLive,
  LiveChangeError,
  rollbackLive,
  setFlag,
  setNamespaceLimits,
  setSetting,
} from './live';
import {
  createEnvironment,
  deleteEnvironment,
  initFleet,
} from './environments';
import { ManifestError } from './manifest';
import {
  deploy,
  type ReleaseRecord,
  ReleaseError,
  rollback,
  status as environmentStatus,
} from './release';
import {
  bundleScript,
  directoryStore,
  keys,
  readJson,
  type Store,
} from './store';

/** A store that counts what each call touches. */
function counted(store: Store) {
  const calls: string[] = [];
  const wrapped: Store = {
    ...store,
    get: (key) => (calls.push(`get ${key}`), store.get(key)),
    getVersioned: (key) => (calls.push(`get ${key}`), store.getVersioned(key)),
    put: (key, bytes, options) => (
      calls.push(`put ${key}`),
      store.put(key, bytes, options)
    ),
  };
  return { store: wrapped, calls };
}

const dir = mkdtempSync(join(tmpdir(), 'cell-cli-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

async function build(entry: string, name: string): Promise<string> {
  const out = join(dir, name);
  const built = await Bun.build({
    entrypoints: [entry],
    target: 'bun',
    outdir: join(dir, `${name}.d`),
  });
  if (!built.success) throw new Error(built.logs.join('\n'));
  await Bun.write(out, await built.outputs[0]!.arrayBuffer());
  return out;
}

const fixture = join(import.meta.dir, '__tests__/fixtures/app.ts');

describe('deploy', () => {
  test('changing only an environment value reuses the stored bundle and makes a new, validated release', async () => {
    const store = directoryStore(join(dir, 'bucket-1'));
    const bundle = await build(fixture, 'app.js');
    const vars = {
      CONSTRUCTS_MEMORY_MIB: '256',
      CONSTRUCTS_OUTBOUND: 'api.openai.com',
    };
    const first = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars,
    });
    expect(first.bundle.uploaded).toBe(true);
    expect(first.changed).toEqual(['everything']);
    // The same code and environment: nothing to do.
    const again = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars,
    });
    expect(again.unchanged).toBe(true);
    expect(again.release).toBe(first.release);
    // Only an environment value changes: the bundle is reused (not rebuilt,
    // not uploaded), the manifest and release are new.
    const second = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars: { ...vars, CONSTRUCTS_MEMORY_MIB: '384' },
    });
    expect(second.unchanged).toBe(false);
    expect(second.bundle.uploaded).toBe(false);
    expect(second.bundle.sha256).toBe(first.bundle.sha256);
    expect(second.release).not.toBe(first.release);
    expect(second.changed).toEqual(['namespaces', 'config']);
    // Each deploy makes its release the head at once, as one ledger entry.
    expect([first.seq, first.previous]).toEqual([1, null]);
    expect([second.seq, second.previous]).toEqual([2, first.release]);
    const record = await readJson<ReleaseRecord>(
      store,
      keys.release('constructs', second.release),
    );
    expect(record?.manifest.namespaces.constructs?.limits?.memoryMiB).toBe(384);
    expect(record?.bundle.sha256).toBe(first.bundle.sha256);
    expect((await store.list('deployments/constructs/bundles')).length).toBe(1);
    // The ledger shows both releases, the second without an upload.
    const status = await environmentStatus(store, 'constructs', 'production');
    expect([status.seq, status.head, status.previous]).toEqual([
      2,
      second.release,
      first.release,
    ]);
    expect(
      status.ledger.map((e) =>
        e.transition.kind === 'deploy'
          ? [e.transition.release, e.transition.bundleUploaded]
          : null,
      ),
    ).toEqual([
      [first.release, true],
      [second.release, false],
    ]);
  });

  test('a rollback returns to the release before, once', async () => {
    const store = directoryStore(join(dir, 'bucket-rollback'));
    const bundle = await build(fixture, 'app-rollback.js');
    const first = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars: { CONSTRUCTS_MEMORY_MIB: '256' },
    });
    await expect(
      rollback(store, 'constructs', 'production'),
    ).rejects.toBeInstanceOf(ReleaseError);
    const second = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars: { CONSTRUCTS_MEMORY_MIB: '384' },
    });
    await setFlag(store, 'constructs', 'production', 'new-planner', {
      rollout: 10,
    });
    const back = await rollback(store, 'constructs', 'production', {
      from: second.release,
      reason: 'errors after the deploy',
    });
    expect(back.transition).toEqual({
      kind: 'rollback',
      from: second.release,
      to: first.release,
      reverts: 2,
    });
    expect(back.why).toBe('errors after the deploy');
    expect([back.state.head, back.state.previous]).toEqual([
      first.release,
      null,
    ]);
    // The flag set in between stays: a rollback moves the code only.
    expect(back.state.config.flags['new-planner']).toEqual({ rollout: 10 });
    // Decided a second time against the same release (a controller and a
    // person, say): the head has moved, so nothing more is rolled back.
    await expect(
      rollback(store, 'constructs', 'production', { from: second.release }),
    ).rejects.toThrow(/nothing was rolled back/);
    expect(
      (await environmentStatus(store, 'constructs', 'production')).seq,
    ).toBe(4);
  });

  test('a deploy-time value that does not validate, or a policy naming nothing declared, stores nothing', async () => {
    const store = directoryStore(join(dir, 'bucket-2'));
    const bundle = await build(fixture, 'app2.js');
    const bad = deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'production',
      vars: { CONSTRUCTS_MEMORY_MIB: 'lots' },
    });
    await expect(bad).rejects.toThrow(
      /CONSTRUCTS_MEMORY_MIB|does not validate/,
    );
    expect(await store.list('deployments/constructs/bundles')).toEqual([]);
    const unknownService = await build(
      join(import.meta.dir, '__tests__/fixtures/bad-app.ts'),
      'bad.js',
    );
    await expect(
      deploy({
        store,
        bundle: unknownService,
        deployment: 'bad',
        environment: 'production',
        vars: {},
      }),
    ).rejects.toBeInstanceOf(ManifestError);
  });
});

describe('a fast deploy (cell dev push)', () => {
  test('builds on the state the last deploy left without reading the ledger, and on what another writer did when it moved', async () => {
    const { store, calls } = counted(directoryStore(join(dir, 'bucket-basis')));
    const bundle = await build(fixture, 'app-basis.js');
    const vars = (mib: string) => ({ CONSTRUCTS_MEMORY_MIB: mib });
    const target = {
      store,
      bundle,
      deployment: 'constructs',
      environment: 'dev',
    };
    const first = await deploy({ ...target, vars: vars('256') });
    expect([first.after.seq, first.after.state.head]).toEqual([
      1,
      first.release,
    ]);
    // The state cache caught up with the deploy.
    expect(
      (await readJson<{ seq: number }>(store, keys.state('constructs', 'dev')))
        ?.seq,
    ).toBe(1);
    calls.length = 0;
    const second = await deploy({
      ...target,
      vars: vars('384'),
      basis: first.after,
    });
    // The ledger and the state are not read before the entry; the release
    // before is read once, for what changed.
    expect(
      calls.filter(
        (c) => c.startsWith('get ') && /\/(ledger\/|state\.json)/.test(c),
      ),
    ).toEqual(['get deployments/constructs/envs/dev/state.json']);
    expect([second.seq, second.previous, second.changed]).toEqual([
      2,
      first.release,
      ['namespaces', 'config'],
    ]);
    // Another writer moves the head; a deploy on the old basis lands after it.
    const other = await deploy({ ...target, vars: vars('512') });
    const third = await deploy({
      ...target,
      vars: vars('640'),
      basis: second.after,
    });
    expect([other.seq, third.seq, third.previous]).toEqual([
      3,
      4,
      other.release,
    ]);
    expect(third.changed).toEqual(['namespaces', 'config']);
    const now = await environmentStatus(store, 'constructs', 'dev');
    expect([now.seq, now.head, now.previous]).toEqual([
      4,
      third.release,
      other.release,
    ]);
  });

  test("a Worker's bundle and app are one object, uploaded once", async () => {
    const { store, calls } = counted(
      directoryStore(join(dir, 'bucket-worker')),
    );
    const bundle = await build(fixture, 'app-worker.js');
    const deployed = await deploy({
      store,
      bundle,
      app: bundle,
      deployment: 'constructs',
      environment: 'dev',
      vars: {},
    });
    expect(deployed.bundle.uploaded).toBe(true);
    expect(
      calls.filter((c) => c.startsWith('put deployments/constructs/bundles/')),
    ).toHaveLength(1);
    const record = await readJson<ReleaseRecord>(
      store,
      keys.release('constructs', deployed.release),
    );
    expect(record?.app?.sha256).toBe(deployed.bundle.sha256);
    // Stored gzipped, under its own key: the script it decodes to is the
    // one the address names. The record says so for the nodes.
    expect([record?.bundle.encoding, record?.app?.encoding]).toEqual([
      'gzip',
      'gzip',
    ]);
    const script = new Uint8Array(await Bun.file(bundle).arrayBuffer());
    const stored = await store.get(
      keys.bundle('constructs', deployed.bundle.sha256, 'gzip'),
    );
    expect(stored?.length).toBeLessThan(script.length);
    expect(bundleScript(stored!, 'gzip')).toEqual(script);
    expect(
      await store.get(keys.bundle('constructs', deployed.bundle.sha256)),
    ).toBeNull();
    // A fleet whose nodes predate it gets the script itself.
    const plain = await deploy({
      store,
      bundle,
      app: bundle,
      deployment: 'constructs',
      environment: 'old-nodes',
      vars: { CONSTRUCTS_MEMORY_MIB: '384' },
      compress: false,
    });
    const plainRecord = await readJson<ReleaseRecord>(
      store,
      keys.release('constructs', plain.release),
    );
    expect(plainRecord?.bundle.encoding).toBeUndefined();
    expect(
      await store.get(keys.bundle('constructs', plain.bundle.sha256)),
    ).toEqual(script);
  });

  test('tells the fleet once the entry is written', async () => {
    const store = directoryStore(join(dir, 'bucket-nudge'));
    const bundle = await build(fixture, 'app-nudge.js');
    const heard: string[] = [];
    const server = Bun.serve({
      port: 0,
      fetch: async (request) => {
        const url = new URL(request.url);
        const head = (await environmentStatus(store, 'constructs', 'dev')).head;
        heard.push(`${url.pathname}?${url.searchParams} head=${head}`);
        return new Response('{}', { status: 202 });
      },
    });
    try {
      const deployed = await deploy({
        store,
        bundle,
        deployment: 'constructs',
        environment: 'dev',
        vars: {},
        nudge: `http://127.0.0.1:${server.port}`,
      });
      expect(deployed.nudged).toBe(true);
      // The release was already the head when the fleet heard of it.
      expect(heard).toEqual([
        `/_cell/release-nudge?deployment=constructs&environment=dev head=${deployed.release}`,
      ]);
    } finally {
      server.stop(true);
    }
  });

  test('a deploy to an environment the fleet has deleted, or never had, is refused and writes nothing', async () => {
    const store = directoryStore(join(dir, 'bucket-deleted'));
    await initFleet(store, 'dev', 'example.dev');
    const { route } = await createEnvironment(
      store,
      'dev',
      'constructs',
      'gone',
    );
    const bundle = await build(fixture, 'app-deleted.js');
    const target = {
      store,
      bundle,
      deployment: 'constructs',
      vars: {},
      fleet: 'dev',
    };
    const live = await deploy({
      ...target,
      environment: route.id,
      name: 'gone',
    });
    expect(live.unchanged).toBe(false);
    await deleteEnvironment(store, 'dev', 'constructs', 'gone', { yes: true });
    const seq = (await environmentStatus(store, 'constructs', route.id)).seq;
    const releases = await store.list('deployments/constructs/releases');
    await expect(
      deploy({
        ...target,
        environment: route.id,
        name: 'gone',
        vars: { CONSTRUCTS_MEMORY_MIB: '384' },
      }),
    ).rejects.toThrow(/was deleted; nothing was written/);
    await expect(
      deploy({ ...target, environment: 'never-20261201-abcd' }),
    ).rejects.toThrow(
      /has no environment constructs\/never-20261201-abcd; nothing was written/,
    );
    expect(await store.list('deployments/constructs/releases')).toEqual(
      releases,
    );
    expect((await environmentStatus(store, 'constructs', route.id)).seq).toBe(
      seq,
    );
  });
});

describe('changes without a release', () => {
  test('flags, settings and namespace limits: validated, versioned, audited, rolled back', async () => {
    const store = directoryStore(join(dir, 'bucket-3'));
    const bundle = await build(fixture, 'app3.js');
    const deployed = await deploy({
      store,
      bundle,
      deployment: 'constructs',
      environment: 'staging',
      vars: { CONSTRUCTS_MEMORY_MIB: '256' },
    });
    // Tier 1: a flag and a setting.
    const v1 = await setFlag(store, 'constructs', 'staging', 'new-planner', {
      rollout: 25,
    });
    expect(v1.version).toBe(1);
    // A setting validates against the JSON Schema in the manifest, never by
    // running release code: with the bundle gone from the store it still does.
    expect(deployed.release).toBeString();
    rmSync(join(dir, 'bucket-3/deployments/constructs/bundles'), {
      recursive: true,
    });
    await expect(
      setSetting(store, 'constructs', 'staging', 'follow-up-delay-hours', {
        value: 500,
      }),
    ).rejects.toThrow(/does not validate/);
    await expect(
      setSetting(store, 'constructs', 'staging', 'follow-up-delay-hours', {
        value: 2.5,
      }),
    ).rejects.toThrow(/does not validate/);
    const v2 = await setSetting(
      store,
      'constructs',
      'staging',
      'follow-up-delay-hours',
      { value: 6 },
    );
    expect(v2.settings['follow-up-delay-hours']).toEqual({ value: 6 });
    await expect(
      setFlag(store, 'constructs', 'staging', 'undeclared', { rollout: 1 }),
    ).rejects.toBeInstanceOf(LiveChangeError);
    // Tier 2: limits only.
    const v3 = await setNamespaceLimits(
      store,
      'constructs',
      'staging',
      'constructs',
      { 'limits.memoryMiB': '384', 'limits.inFlight': '8' },
    );
    expect(v3.namespaces.constructs?.limits).toEqual({
      memoryMiB: 384,
      inFlight: 8,
    });
    // Tier 3: permissions are release-only.
    await expect(
      setNamespaceLimits(store, 'constructs', 'staging', 'constructs', {
        'outbound.hosts': 'evil.example',
      }),
    ).rejects.toThrow(/permissions change with a deploy/);
    await expect(
      setNamespaceLimits(store, 'constructs', 'staging', 'constructs', {
        'limits.inFlight': '-1',
      }),
    ).rejects.toThrow(/positive/);
    // One-command rollback: version 3's limits undone, as version 4.
    const v4 = await rollbackLive(store, 'constructs', 'staging');
    expect(v4.version).toBe(4);
    expect(v4.namespaces).toEqual({});
    expect(v4.settings['follow-up-delay-hours']).toEqual({ value: 6 });
    expect((await currentLive(store, 'constructs', 'staging')).version).toBe(4);
    // Visible next to releases, in one order.
    const status = await environmentStatus(store, 'constructs', 'staging');
    expect(status.head).toBe(deployed.release);
    expect(status.configVersion).toBe(4);
    expect(status.ledger.map((e) => e.transition.kind)).toEqual([
      'deploy',
      'config',
      'config',
      'config',
      'config-rollback',
    ]);
  });

  test('flags and settings evaluate from the live values a node pushed, consistently per subject', () => {
    installLiveValues({
      version: 7,
      flags: { 'new-planner': { rollout: 25, targets: ['vip'] } },
      settings: {
        'follow-up-delay-hours': {
          value: 6,
          rollout: { percent: 50, value: 2 },
        },
      },
    });
    const subjects = Array.from({ length: 4000 }, (_, i) => `tenant-${i}`);
    const on =
      subjects.filter((s) => newPlanner.enabled(s)).length / subjects.length;
    expect(on).toBeGreaterThan(0.22);
    expect(on).toBeLessThan(0.28);
    expect(newPlanner.evaluate('vip')).toEqual({
      flag: 'new-planner',
      enabled: true,
      version: 7,
      reason: 'target',
    });
    // The same subject decides the same way everywhere.
    expect(subjects.map((s) => newPlanner.enabled(s))).toEqual(
      subjects.map((s) => rolloutBucket('new-planner', s) < 25),
    );
    const delays = new Set(subjects.map((s) => followUpDelayHours.get(s)));
    expect([...delays].sort()).toEqual([2, 6]);
    // The kill switch wins over everything; an invalid live value falls back to the default.
    installLiveValues({
      version: 8,
      flags: {
        'new-planner': { rollout: 100, targets: ['vip'], killed: true },
      },
      settings: { 'follow-up-delay-hours': { value: 999 } },
    });
    expect(newPlanner.evaluate('vip')).toMatchObject({
      enabled: false,
      reason: 'killed',
    });
    expect(followUpDelayHours.evaluate('x')).toEqual({
      setting: 'follow-up-delay-hours',
      value: 24,
      version: 8,
      source: 'invalid-live-value',
    });
  });
});
