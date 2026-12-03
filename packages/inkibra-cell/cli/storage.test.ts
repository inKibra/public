// A release's storage: the checks a deploy runs on the storage module before
// it writes anything, and the graph of versions the environment keeps.

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UNVERSIONED } from '../cell/storage';
import { current } from './ledger';
import {
  deploy,
  type ReleaseRecord,
  rollback,
  StorageProblems,
} from './release';
import { inspectIsolated } from './storage';
import { directoryStore, keys, readJson } from './store';

const dir = mkdtempSync(join(tmpdir(), 'cell-storage-test-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const fixtures = join(import.meta.dir, '__tests__/fixtures/storage');

const built = new Map<string, string>();
async function build(name: string): Promise<string> {
  const known = built.get(name);
  if (known !== undefined) return known;
  const out = join(dir, `${name}.js`);
  const result = await Bun.build({
    entrypoints: [join(fixtures, `${name}.ts`)],
    target: 'bun',
    outdir: join(dir, `${name}.d`),
  });
  if (!result.success) throw new Error(result.logs.join('\n'));
  await Bun.write(out, await result.outputs[0]!.arrayBuffer());
  built.set(name, out);
  return out;
}

const D = 'notes';
const ENV = 'dev';
const release = async (
  store: ReturnType<typeof directoryStore>,
  app: string,
  storage?: string,
) =>
  deploy({
    store,
    bundle: await build(app),
    deployment: D,
    environment: ENV,
    vars: {},
    ...(storage === undefined ? {} : { storage: await build(storage) }),
  });

describe('the storage module, checked on empty databases', () => {
  test("each version creates, each migration produces its version's schema, each task runs", async () => {
    const inspected = await inspectIsolated(await build('notes-v2'), [
      await build('notes-v1'),
    ]);
    expect(inspected.problems).toEqual([]);
    expect(inspected.versions['notes-v2']).toMatchObject({
      from: ['notes-v1'],
      housekeeping: ['fill-kind'],
    });
    expect(inspected.versions['notes-v2']?.fingerprint).toMatch(
      /^[0-9a-f]{32}$/,
    );
    expect(inspected.checks.map((c) => c.check)).toEqual([
      'notes-v2: create',
      "notes-v2: housekeeping fill-kind runs against the version's schema",
      "notes-v1 -> notes-v2: the migration produces notes-v2's schema",
    ]);
  });

  test('a migration that leaves another schema, and housekeeping that reads a dropped column, are named', async () => {
    const inspected = await inspectIsolated(await build('notes-broken'), [
      await build('notes-v1'),
      await build('notes-v2'),
    ]);
    expect(inspected.problems.length).toBe(2);
    expect(inspected.problems[0]).toMatch(
      /notes-v1 -> notes-v2-wrong: .*is not the schema notes-v2-wrong's create builds/,
    );
    expect(inspected.problems[1]).toMatch(
      /housekeeping reads-meta .*no such column: meta/,
    );
  });

  test('a migration that opts out of its recovery point is recorded with the version it leads from', async () => {
    const inspected = await inspectIsolated(await build('notes-additive'), [
      await build('notes-v1'),
      await build('notes-v2'),
    ]);
    expect(inspected.problems).toEqual([]);
    expect(inspected.versions['notes-v2-tags']).toMatchObject({
      from: ['notes-v2', 'notes-v1'],
      noRecovery: ['notes-v2'],
    });
  });

  test('a migration from a version nobody has is named', async () => {
    const inspected = await inspectIsolated(await build('notes-v3'));
    expect(inspected.problems).toEqual([
      'notes-v2 -> notes-v3: version notes-v2 is not in this module or in an artifact the environment retains',
    ]);
  });
});

describe('deploys keep a graph of storage versions', () => {
  test('each release adds its version; a cell at any earlier one has a path to the head', async () => {
    const store = directoryStore(join(dir, 'graph'));
    const r1 = await release(store, 'app-v1', 'notes-v1');
    const r2 = await release(store, 'app-v2', 'notes-v2');
    const r3 = await release(store, 'app-v3', 'notes-v3');
    const state = (await current(store, D, ENV)).state;
    expect(state.storage?.notes?.head).toBe('notes-v3');
    expect(
      Object.fromEntries(
        Object.entries(state.storage?.notes?.versions ?? {}).map(
          ([v, entry]) => [v, entry.from],
        ),
      ),
    ).toEqual({
      'notes-v1': [],
      'notes-v2': ['notes-v1'],
      'notes-v3': ['notes-v2'],
    });
    // Each release record names its artifact, stored once under its hash.
    const record = await readJson<ReleaseRecord>(
      store,
      keys.release(D, r3.release),
    );
    expect(record?.storage?.cells).toEqual({ notes: 'notes-v3' });
    expect(
      await store.has(keys.storage(D, record?.storage?.artifact ?? '')),
    ).toBe(true);
    expect(state.storage?.notes?.versions['notes-v3']?.artifact).toBe(
      record?.storage?.artifact ?? '',
    );
    expect((await store.list(`deployments/${D}/storage`)).length).toBe(3);
    expect([r1.seq, r2.seq, r3.seq]).toEqual([1, 2, 3]);
    // A rollback moves each cell type's storage head back with the code.
    const back = await rollback(store, D, ENV);
    expect(back.state.storage?.notes?.head).toBe('notes-v2');
    expect(Object.keys(back.state.storage?.notes?.versions ?? {})).toEqual([
      'notes-v1',
      'notes-v2',
      'notes-v3',
    ]);
  });

  test('a release that would strand cells, reuse a version id, or forget its storage module writes nothing', async () => {
    const store = directoryStore(join(dir, 'refused'));
    await release(store, 'app-v1', 'notes-v1');
    await release(store, 'app-v2', 'notes-v2');
    const before = await current(store, D, ENV);
    const stranded = await release(store, 'app-island', 'notes-island').catch(
      (error: unknown) => error,
    );
    expect(stranded).toBeInstanceOf(StorageProblems);
    expect((stranded as StorageProblems).problems).toEqual([
      "cells of notes may be at notes-v1, and nothing leads from it to notes-v9: add migration({ from: 'notes-v1', ... }) to notes-v9",
      "cells of notes may be at notes-v2, and nothing leads from it to notes-v9: add migration({ from: 'notes-v2', ... }) to notes-v9",
    ]);
    const reused = await release(store, 'app-reused', 'notes-reused').catch(
      (error: unknown) => error,
    );
    expect((reused as StorageProblems).problems[0]).toMatch(
      /notes-v2 \(cell notes\) already means another schema/,
    );
    const forgotten = await release(store, 'app-v3').catch(
      (error: unknown) => error,
    );
    expect((forgotten as StorageProblems).problems[0]).toMatch(
      /declares storage notes-v3, which the storage module does not define/,
    );
    const dropped = await release(store, 'app-plain').catch(
      (error: unknown) => error,
    );
    expect((dropped as StorageProblems).problems[0]).toMatch(
      /had a storage version \(notes-v2\) and now declares none/,
    );
    const after = await current(store, D, ENV);
    expect(after.seq).toBe(before.seq);
    expect((await store.list(`deployments/${D}/storage`)).length).toBe(2);
  });

  test('a cell type that ran before it declared storage needs a way in from "unversioned"', async () => {
    const store = directoryStore(join(dir, 'adopting'));
    await release(store, 'app-plain');
    const refused = await release(store, 'app-v1', 'notes-v1').catch(
      (error: unknown) => error,
    );
    expect((refused as StorageProblems).problems).toEqual([
      'cell notes ran before it declared storage: notes-v1 needs migration({ from: UNVERSIONED, ... }) for the cells that exist',
    ]);
    await release(store, 'app-adopting', 'notes-adopting');
    const state = (await current(store, D, ENV)).state;
    expect(state.storage?.notes?.head).toBe('notes-v1');
    expect(state.storage?.notes?.versions['notes-v1']?.from).toEqual([
      UNVERSIONED,
    ]);
    expect(Object.keys(state.storage?.notes?.versions ?? {}).sort()).toEqual([
      'notes-v1',
      UNVERSIONED,
    ]);
  });
});
