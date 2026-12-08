// A fleet's environments: names and ids, the routing table, and the
// lifecycle (create, stop, start, delete, restore).

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createEnvironment,
  deleteEnvironment,
  EnvironmentError,
  ensureFleet,
  initFleet,
  readRoutes,
  resolveEnvironment,
  RESTORE_WITHIN_MS,
  restoreEnvironment,
  startEnvironment,
  stopEnvironment,
  waitForGeneration,
} from './environments';
import { current } from './ledger';
import { directoryStore, toJson } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-environments-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const FLEET = 'dev';
const D = 'constructs';

async function fleet(name: string) {
  const store = directoryStore(join(dir, name));
  await initFleet(store, FLEET, 'example.dev');
  return store;
}

describe("a fleet's environments", () => {
  test("a preview's slug is a name (up to 48 characters, and its hostname label up to 63)", async () => {
    const store = await fleet('long-names');
    const slug = 'spike-inkibra-cell-gcp-soak-0e7123';
    const { route } = await createEnvironment(store, FLEET, 'api', slug);
    expect(route.name).toBe(slug);
    await expect(
      createEnvironment(store, FLEET, 'api', 'a'.repeat(49)),
    ).rejects.toThrow(/at most 48 characters/);
    await expect(
      createEnvironment(store, FLEET, 'document-conversion', 'b'.repeat(44)),
    ).rejects.toThrow(/hostname label/);
  });

  test('a fleet its operator declares is made once; again, nothing changes; a different domain or key is refused', async () => {
    const store = directoryStore(join(dir, 'ensure'));
    expect(await ensureFleet(store, FLEET, 'example.dev', 'K', null)).toEqual({
      routes: 'made',
      key: 'put',
    });
    expect(await ensureFleet(store, FLEET, 'example.dev', 'K', 'K')).toEqual({
      routes: 'kept',
      key: 'kept',
    });
    expect((await readRoutes(store, FLEET))?.routes.generation).toBe(1);
    await expect(
      ensureFleet(store, FLEET, 'other.dev', 'K', 'K'),
    ).rejects.toThrow(/routes example.dev, not other.dev/);
    await expect(
      ensureFleet(store, FLEET, 'example.dev', 'K', 'L'),
    ).rejects.toThrow(/another key/);
  });

  test('an environment has a name, an id of its own, a hostname and a ledger, with effects off', async () => {
    const store = await fleet('create');
    const { route, generation } = await createEnvironment(
      store,
      FLEET,
      D,
      'pr-123',
      { now: new Date('2026-11-11T09:15:00Z') },
    );
    expect(route).toMatchObject({
      deployment: D,
      name: 'pr-123',
      hostnames: ['pr-123--constructs.example.dev'],
      state: 'active',
    });
    expect(route.id).toMatch(/^pr-123-20261111-[0-9a-z]{4}$/);
    expect(generation).toBe(2);
    expect((await resolveEnvironment(store, FLEET, D, 'pr-123')).id).toBe(
      route.id,
    );
    // Its records are under its id: a ledger whose first entry is the creation.
    const state = await current(store, D, route.id);
    expect([
      state.seq,
      state.state.head,
      state.state.config.environment,
    ]).toEqual([1, null, { effects: 'off', effectsAllow: [] }]);
    // The same name again is refused while it exists; names are checked.
    await expect(createEnvironment(store, FLEET, D, 'pr-123')).rejects.toThrow(
      /already exists/,
    );
    await expect(
      createEnvironment(store, FLEET, D, 'PR_1'),
    ).rejects.toBeInstanceOf(EnvironmentError);
    await expect(
      createEnvironment(store, FLEET, D, 'a--b'),
    ).rejects.toBeInstanceOf(EnvironmentError);
    await expect(
      createEnvironment(store, FLEET, D, 'ends-'),
    ).rejects.toBeInstanceOf(EnvironmentError);
    await expect(
      createEnvironment(directoryStore(join(dir, 'no-fleet')), FLEET, D, 'dev'),
    ).rejects.toThrow(/fleet init/);
  });

  test('delete then create gives the same name and hostname with a new id; an id is never reused', async () => {
    const store = await fleet('recreate');
    const first = await createEnvironment(store, FLEET, D, 'pr-7', {
      id: 'pr-7-first',
    });
    await expect(deleteEnvironment(store, FLEET, D, 'pr-7')).rejects.toThrow(
      /--yes/,
    );
    await deleteEnvironment(store, FLEET, D, 'pr-7', { yes: true });
    await expect(resolveEnvironment(store, FLEET, D, 'pr-7')).rejects.toThrow(
      /no environment/,
    );
    const second = await createEnvironment(store, FLEET, D, 'pr-7');
    expect(second.route.id).not.toBe(first.route.id);
    expect(second.route.hostnames).toEqual(first.route.hostnames);
    await expect(
      createEnvironment(store, FLEET, D, 'other', { id: 'pr-7-first' }),
    ).rejects.toThrow(/never reused/);
    // The deleted one stays in the table, deleted.
    const routes = (await readRoutes(store, FLEET))?.routes;
    expect(
      routes?.environments.map((e) => [
        e.id === first.route.id ? 'first' : 'second',
        e.state,
      ]),
    ).toEqual([
      ['first', 'deleted'],
      ['second', 'active'],
    ]);
    // Each has its own ledger.
    expect((await current(store, D, first.route.id)).seq).toBe(1);
    expect((await current(store, D, second.route.id)).seq).toBe(1);
  });

  test('stop and start keep the environment; a protected one needs --force to delete', async () => {
    const store = await fleet('lifecycle');
    const { route } = await createEnvironment(store, FLEET, D, 'dev', {
      protected: true,
      switches: { effects: 'on' },
    });
    expect((await stopEnvironment(store, FLEET, D, 'dev')).route.state).toBe(
      'stopped',
    );
    expect((await resolveEnvironment(store, FLEET, D, 'dev')).id).toBe(
      route.id,
    );
    expect((await startEnvironment(store, FLEET, D, 'dev')).route.state).toBe(
      'active',
    );
    await expect(
      deleteEnvironment(store, FLEET, D, 'dev', { yes: true }),
    ).rejects.toThrow(/protected/);
    expect(
      (
        await deleteEnvironment(store, FLEET, D, 'dev', {
          yes: true,
          force: true,
        })
      ).route.state,
    ).toBe('deleted');
  });

  test('a deleted environment is restored within the grace period, unless its name is taken again', async () => {
    const store = await fleet('restore');
    const deletedAt = new Date('2026-11-01T00:00:00Z');
    const { route } = await createEnvironment(store, FLEET, D, 'pr-9');
    await deleteEnvironment(store, FLEET, D, 'pr-9', {
      yes: true,
      now: deletedAt,
    });
    await expect(
      restoreEnvironment(store, FLEET, D, route.id, {
        now: new Date(deletedAt.getTime() + RESTORE_WITHIN_MS + 1000),
      }),
    ).rejects.toThrow(/days ago/);
    const restored = await restoreEnvironment(store, FLEET, D, route.id, {
      now: new Date(deletedAt.getTime() + 3_600_000),
    });
    expect([restored.route.state, restored.route.deletedAt]).toEqual([
      'active',
      undefined,
    ]);
    await deleteEnvironment(store, FLEET, D, 'pr-9', { yes: true });
    await createEnvironment(store, FLEET, D, 'pr-9');
    await expect(restoreEnvironment(store, FLEET, D, route.id)).rejects.toThrow(
      /exists again/,
    );
  });

  test('commands at once each land; a fork names an environment of the fleet', async () => {
    const store = await fleet('at-once');
    const made = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        createEnvironment(store, FLEET, D, `pr-${i}`),
      ),
    );
    expect(new Set(made.map((m) => m.route.id)).size).toBe(8);
    const routes = (await readRoutes(store, FLEET))?.routes;
    expect([routes?.generation, routes?.environments.length]).toEqual([9, 8]);
    await expect(
      createEnvironment(store, FLEET, D, 'copy', {
        fork: { environment: 'nowhere', checkpoint: 'c1' },
      }),
    ).rejects.toThrow(/cannot fork/);
    const source = made[0]?.route.id ?? '';
    await store.put(
      `deployments/${D}/checkpoints/c1/manifest.json`,
      toJson({ id: 'c1', environment: source, release: 'r1', cells: {} }),
    );
    const forked = await createEnvironment(store, FLEET, D, 'copy', {
      fork: { environment: source, checkpoint: 'c1' },
    });
    expect(forked.route.fork).toEqual({
      environment: source,
      checkpoint: 'c1',
    });
  });

  test('a change has landed once every serving node reports its generation', async () => {
    const store = await fleet('nodes');
    const report = (node: string, generation: number, at_ms = Date.now()) =>
      store.put(
        `routing/${FLEET}/nodes/${node}.json`,
        toJson({ node, at_ms, generation }),
      );
    // No node yet: nothing to wait for.
    expect((await waitForGeneration(store, FLEET, 5)).applied).toBe(true);
    await report('a', 5);
    await report('b', 4);
    // A node that stopped reporting long ago is not waited for.
    await report('gone', 1, Date.now() - 600_000);
    const waiting = waitForGeneration(store, FLEET, 5, {
      timeoutMs: 5000,
      intervalMs: 50,
    });
    await Bun.sleep(200);
    await report('b', 5);
    expect(await waiting).toMatchObject({
      applied: true,
      nodes: [
        { node: 'a', generation: 5 },
        { node: 'b', generation: 5 },
      ],
    });
    expect(
      (
        await waitForGeneration(store, FLEET, 6, {
          timeoutMs: 300,
          intervalMs: 50,
        })
      ).applied,
    ).toBe(false);
  });
});

describe('a fork', () => {
  test("begins on its checkpoint's release, with the source's storage graph, effects off and alarms held", async () => {
    const store = await fleet('fork');
    const source = await createEnvironment(store, FLEET, D, 'main');
    // The source has a head and a storage graph; a checkpoint names the release it was taken on.
    const { append } = await import('./ledger');
    const storage = {
      account: {
        head: 'account-v2',
        versions: {
          'account-v1': { artifact: 'a1', from: [], fingerprint: 'f1' },
          'account-v2': {
            artifact: 'a2',
            from: ['account-v1'],
            fingerprint: 'f2',
          },
        },
      },
    };
    await append(store, D, source.route.id, (now) => ({
      transition: {
        kind: 'deploy',
        release: 'r2',
        previous: null,
        bundleUploaded: true,
        changed: [],
      },
      state: { ...now.state, head: 'r2', storage },
    }));
    const checkpoint = {
      id: 'c1',
      deployment: D,
      environment: source.route.id,
      started: '',
      finished: '',
      release: 'r1',
      bundle: 'b',
      cells: {},
      missing: [],
      by: 'test',
    };
    await store.put(
      `deployments/${D}/checkpoints/c1/manifest.json`,
      toJson(checkpoint),
    );
    await expect(
      createEnvironment(store, FLEET, D, 'pr-1', {
        fork: { environment: source.route.id, checkpoint: 'nope' },
      }),
    ).rejects.toThrow(/does not exist/);
    const other = await createEnvironment(store, FLEET, D, 'other');
    await expect(
      createEnvironment(store, FLEET, D, 'pr-1', {
        fork: { environment: other.route.id, checkpoint: 'c1' },
      }),
    ).rejects.toThrow(/is of environment/);
    const fork = await createEnvironment(store, FLEET, D, 'pr-1', {
      fork: { environment: source.route.id, checkpoint: 'c1' },
    });
    const state = await current(store, D, fork.route.id);
    expect(state.state.head).toBe('r1');
    expect(state.state.storage).toEqual(storage);
    expect(state.state.config.environment).toEqual({
      effects: 'off',
      effectsAllow: [],
      paused: true,
    });
    expect(fork.route.fork).toEqual({
      environment: source.route.id,
      checkpoint: 'c1',
    });
  });
});

describe('custom domains', () => {
  test('an environment answers at the hostnames added to it; a hostname has one owner', async () => {
    const store = await fleet('domains');
    const { addDomain, removeDomain } = await import('./environments');
    await createEnvironment(store, FLEET, D, 'main');
    const preview = await createEnvironment(store, FLEET, D, 'pr-1');
    const added = await addDomain(store, FLEET, D, 'main', 'App.Example.com');
    expect(added.route.hostnames).toEqual([
      'main--constructs.example.dev',
      'app.example.com',
    ]);
    // Adding it again changes nothing; another environment cannot take it.
    expect(
      (await addDomain(store, FLEET, D, 'main', 'app.example.com')).route
        .hostnames,
    ).toHaveLength(2);
    await expect(
      addDomain(store, FLEET, D, 'pr-1', 'app.example.com'),
    ).rejects.toThrow(/belongs to constructs\/main/);
    await expect(
      addDomain(store, FLEET, D, 'pr-1', 'main--constructs.example.dev'),
    ).rejects.toThrow(/routing domain/);
    await expect(
      addDomain(store, FLEET, D, 'pr-1', 'not a host'),
    ).rejects.toThrow(/not a hostname/);
    // A deleted environment's hostname is free; restoring it then is refused.
    await addDomain(store, FLEET, D, 'pr-1', 'preview.example.com');
    await deleteEnvironment(store, FLEET, D, 'pr-1', { yes: true });
    await addDomain(store, FLEET, D, 'main', 'preview.example.com');
    await expect(
      restoreEnvironment(store, FLEET, D, preview.route.id),
    ).rejects.toThrow(/belongs to another environment/);
    expect(
      (await removeDomain(store, FLEET, D, 'main', 'preview.example.com')).route
        .hostnames,
    ).toEqual(['main--constructs.example.dev', 'app.example.com']);
    await expect(
      removeDomain(store, FLEET, D, 'main', 'main--constructs.example.dev'),
    ).rejects.toThrow(/own name/);
  });

  test('an environment without its own name answers only at its domains, and can have it back', async () => {
    const store = await fleet('domains-own-name');
    const { addDomain, setOwnName } = await import('./environments');
    // A Worker with no routes (wrangler's workers_dev: false): nothing outside the fleet reaches it.
    const sandbox = await createEnvironment(store, FLEET, 'sandbox', 'work', {
      ownName: false,
    });
    expect(sandbox.route.hostnames).toEqual([]);
    expect(sandbox.route.ownName).toBe(false);
    // One with routes answers at them alone.
    await createEnvironment(store, FLEET, 'account', 'work', {
      ownName: false,
    });
    expect(
      (await addDomain(store, FLEET, 'account', 'work', 'work.example.com'))
        .route.hostnames,
    ).toEqual(['work.example.com']);
    // An existing environment gives up its own name, keeping its domains, and takes it back.
    await createEnvironment(store, FLEET, D, 'main');
    await addDomain(store, FLEET, D, 'main', 'app.example.com');
    const off = await setOwnName(store, FLEET, D, 'main', false);
    expect(off.route.hostnames).toEqual(['app.example.com']);
    expect(off.route.ownName).toBe(false);
    const on = await setOwnName(store, FLEET, D, 'main', true);
    expect(on.route.hostnames).toEqual([
      'main--constructs.example.dev',
      'app.example.com',
    ]);
    expect(on.route.ownName).toBeUndefined();
    // The routing table says so for the nodes.
    const routes = await readRoutes(store, FLEET);
    expect(
      routes?.routes.environments.find((e) => e.deployment === 'sandbox')
        ?.hostnames,
    ).toEqual([]);
  });

  test("a wildcard answers for the names under it that a tenant makes up, and never takes an environment's own name", async () => {
    const store = await fleet('domains-wildcard');
    const { addDomain } = await import('./environments');
    await createEnvironment(store, FLEET, D, 'main');
    await createEnvironment(store, FLEET, 'gitspace', 'work');
    // GitSpace's hosted services: `<service>--work-srv.<domain>`.
    expect(
      (
        await addDomain(
          store,
          FLEET,
          'gitspace',
          'work',
          '*--Work-Srv.example.dev',
        )
      ).route.hostnames,
    ).toContain('*--work-srv.example.dev');
    await expect(
      addDomain(store, FLEET, D, 'main', '*--work-srv.example.dev'),
    ).rejects.toThrow(/belongs to gitspace\/work/);
    // One that would take an environment's own name (`main--constructs.example.dev`).
    await expect(
      addDomain(store, FLEET, 'gitspace', 'work', '*--constructs.example.dev'),
    ).rejects.toThrow(/would take constructs\/main's own name/);
    for (const host of ['*work-srv.example.dev', '*--', '*.'])
      await expect(
        addDomain(store, FLEET, 'gitspace', 'work', host),
      ).rejects.toThrow(/not a hostname/);
  });

  test('a name under the routing domain that no environment can be named is a domain like any other', async () => {
    const store = await fleet('domains-under');
    const { addDomain, removeDomain } = await import('./environments');
    await createEnvironment(store, FLEET, D, 'main');
    // A service's relay (one label, no `--`) and a deeper name: never an environment's own.
    for (const host of ['relay.example.dev', 'a.b.example.dev'])
      expect(
        (await addDomain(store, FLEET, D, 'main', host)).route.hostnames,
      ).toContain(host);
    expect(
      (await removeDomain(store, FLEET, D, 'main', 'a.b.example.dev')).route
        .hostnames,
    ).not.toContain('a.b.example.dev');
    // The shape of an environment's own name, and the domain itself, stay refused.
    for (const host of [
      'x--constructs.example.dev',
      'svc--acme-srv.example.dev',
      'example.dev',
    ])
      await expect(addDomain(store, FLEET, D, 'main', host)).rejects.toThrow(
        /own name/,
      );
    // A service host (`<svc>--<tenant>-srv`) names no environment: it is in
    // no route until one is created with that name, which is that one's.
    const routes = await readRoutes(store, FLEET);
    expect(
      routes?.routes.environments.some((env) =>
        env.hostnames.includes('svc--acme-srv.example.dev'),
      ),
    ).toBe(false);
  });
});
