// The repository cell under faults (docs/artifacts.md, "Faults"), on the
// local harness: real git, real agents (local processes), packs in a
// directory behind signed URLs. The rules: no push is half visible, no
// acknowledged push is lost, the sweep never deletes a pack anything names,
// and a restore to any version is fetchable. The fleet drill
// (drills/artifacts.ts) kills nodes and containers on real nodes.

import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localArtifacts } from './testing';

// Real git and real containers' stand-ins: a test takes a second or two, and
// several times that on a loaded machine (bun's default 5 s cut them off at
// load 23).
setDefaultTimeout(30_000);

let artifacts: ReturnType<typeof localArtifacts>;
const work = mkdtempSync(join(tmpdir(), 'artifacts-faults-'));
beforeAll(() => {
  artifacts = localArtifacts();
});
afterAll(async () => {
  await artifacts.close();
  rmSync(work, { recursive: true, force: true });
});

async function git(args: string[], cwd = work) {
  const child = Bun.spawn(['git', ...args], {
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', HOME: work },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

/** A repository, a local clone of nothing, and a way to commit and push. */
async function repository(name: string) {
  const created = await artifacts.binding.create(name);
  const auth = [
    '-c',
    `http.extraHeader=Authorization: Bearer ${created.token}`,
  ];
  const src = join(work, `${name}-src`);
  await git(['init', '-q', '-b', 'main', src]);
  let n = 0;
  const commit = async (bytes = 64) => {
    n++;
    writeFileSync(
      join(src, `f${n}.bin`),
      crypto.getRandomValues(new Uint8Array(Math.min(bytes, 65536))),
    );
    await git(['add', '.'], src);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', `c${n}`],
      src,
    );
    return (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
  };
  const push = (ref = 'main') =>
    git([...auth, 'push', created.remote, ref], src);
  const head = async () =>
    (
      await git([...auth, 'ls-remote', created.remote, 'refs/heads/main'])
    ).stdout.split('\t')[0] ?? '';
  const clone = async (dir: string) => {
    const cloned = await git([
      ...auth,
      'clone',
      '-q',
      created.remote,
      join(work, dir),
    ]);
    return {
      ...cloned,
      head: (await git(['rev-parse', 'HEAD'], join(work, dir))).stdout.trim(),
    };
  };
  const held = () => artifacts.repoCell(artifacts.namespace, name);
  const named = async () => {
    const answer = await held().cell.namedPacks();
    if (!('ok' in answer)) throw new Error('namedPacks');
    return answer.value;
  };
  const uploads = () => {
    const out: string[] = [];
    const walk = (dir: string, prefix: string) => {
      for (const entry of readdirSync(dir, { withFileTypes: true }))
        if (entry.isDirectory())
          walk(join(dir, entry.name), `${prefix}${entry.name}/`);
        else out.push(`${prefix}${entry.name}`);
    };
    walk(artifacts.packs.dir, '');
    return out.filter(
      (key) =>
        key.includes(`/${artifacts.namespace}/`) ||
        key.startsWith('artifacts/'),
    );
  };
  return {
    created,
    auth,
    src,
    commit,
    push,
    head,
    clone,
    held,
    named,
    uploads,
  };
}

/** The names `list()` answers (its rows are the binding's RepoInfo). */
const listedNames = async () =>
  ((await artifacts.binding.list()).repos as { name: string }[]).map(
    (repo) => repo.name,
  );

const sweep = async (graceMs = 0, retentionMs: number | null = null) => {
  const answer = await artifacts
    .indexCell(artifacts.namespace)
    .sweep(artifacts.namespace, graceMs, retentionMs);
  if (!('ok' in answer)) throw new Error(JSON.stringify(answer));
  return answer.value;
};

describe('faults', () => {
  test('the container is killed before the commit: nothing is visible, and nothing named is swept', async () => {
    const repo = await repository('kill-before');
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    const before = await repo.head();
    const namedBefore = await repo.named();
    await repo.commit();
    repo.held().intercept = (path, init) => {
      // The cell is about to have the pack uploaded, before it commits: the container dies.
      if (
        path.startsWith('/decide/') &&
        String(init?.body).includes('"upload"')
      ) {
        repo.held().intercept = undefined;
        repo.held().agent.kill();
      }
    };
    const pushed = await repo.push();
    expect(pushed.code).not.toBe(0);
    // Not committed: the ref is where it was, and the repository is whole.
    expect(await repo.head()).toBe(before);
    const cloned = await repo.clone('kill-before-clone');
    expect(cloned.code).toBe(0);
    expect(cloned.head).toBe(before);
    // Nothing named is ever swept; an upload nothing names goes.
    const swept = await sweep();
    for (const key of await repo.named())
      expect(swept.deleted.some((object) => object.startsWith(key))).toBe(
        false,
      );
    for (const key of namedBefore)
      expect(
        repo
          .uploads()
          .some((object) => object.endsWith(`${key.split('/').at(-1)}.pack`)),
      ).toBe(true);
    // The push again lands.
    expect((await repo.push()).code).toBe(0);
    expect(await repo.head()).toBe(
      (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim(),
    );
  });

  test('the upload fails (object storage unreachable): the push fails, nothing is visible', async () => {
    const repo = await repository('store-down');
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    const before = await repo.head();
    await repo.commit();
    artifacts.packs.setFailing(true);
    try {
      const pushed = await repo.push();
      expect(pushed.code).not.toBe(0);
    } finally {
      artifacts.packs.setFailing(false);
    }
    expect(await repo.head()).toBe(before);
    expect((await repo.push()).code).toBe(0);
    expect(await repo.head()).not.toBe(before);
  });

  test('the container is killed after the commit: the push is there, and a new container serves it', async () => {
    const repo = await repository('kill-after');
    await repo.commit();
    repo.held().after = (path, init) => {
      if (
        path.startsWith('/decide/') &&
        String(init?.body).includes('"results"')
      ) {
        repo.held().after = undefined;
        repo.held().agent.kill();
      }
    };
    await repo.push();
    const local = (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim();
    // Committed before the container died: visible, whatever git told the client.
    expect(await repo.head()).toBe(local);
    const cloned = await repo.clone('kill-after-clone');
    expect(cloned.code).toBe(0);
    expect(cloned.head).toBe(local);
  });

  test('acknowledged pushes survive the container losing its disk', async () => {
    const repo = await repository('lose-disk');
    const acknowledged: string[] = [];
    for (let i = 0; i < 4; i++) {
      const oid = await repo.commit();
      if ((await repo.push()).code === 0) acknowledged.push(oid);
    }
    expect(acknowledged.length).toBe(4);
    await repo.held().agent.destroy();
    const cloned = await repo.clone('lose-disk-clone');
    expect(cloned.head).toBe(acknowledged.at(-1) as string);
    const log = (
      await git(['log', '--format=%H'], join(work, 'lose-disk-clone'))
    ).stdout;
    for (const oid of acknowledged) expect(log).toContain(oid);
  });
});

describe('compaction', () => {
  test('many packs become one; superseded packs stay named; a fresh container fetches only the new pack', async () => {
    const repo = await repository('compact');
    for (let i = 0; i < 6; i++) {
      await repo.commit(4096);
      expect((await repo.push()).code).toBe(0);
    }
    const head = await repo.head();
    const before = await repo.named();
    expect(before.length).toBe(6);
    const compacted = await repo.held().cell.compact();
    expect(compacted).toEqual({
      ok: true,
      value: { compacted: true, superseded: 6 },
    });
    const after = await repo.named();
    expect(after.length).toBe(7);
    for (const key of before) expect(after).toContain(key);
    // A stale container (it still has the old packs) syncs and serves.
    expect((await repo.clone('compact-stale')).head).toBe(head);
    // A new container has only the compacted pack.
    await repo.held().agent.destroy();
    expect((await repo.clone('compact-fresh')).head).toBe(head);
    const agents = join(artifacts.packs.dir, '..', 'agents');
    const own = readdirSync(agents).find(
      (entry) =>
        entry.startsWith(
          encodeURIComponent(`${artifacts.namespace}:compact-`),
        ) ||
        entry.startsWith(encodeURIComponent(`${artifacts.namespace}:compact`)),
    );
    const onDisk = readdirSync(
      join(agents, own as string, 'repo', 'objects', 'pack'),
    ).filter((file) => file.endsWith('.pack'));
    expect(onDisk.length).toBe(1);
    // Nothing any version named is swept: superseded packs were committed.
    const swept = await sweep();
    for (const key of after)
      expect(swept.deleted.some((object) => object.startsWith(key))).toBe(
        false,
      );
    // Two compactions at once: one holds the lease.
    for (let i = 0; i < 2; i++) {
      await repo.commit(4096);
      await repo.push();
    }
    const [one, two] = await Promise.all([
      repo.held().cell.compact('a'),
      repo.held().cell.compact('b'),
    ]);
    const reasons = [one, two].map((answer) =>
      'ok' in answer ? answer.value : answer,
    );
    expect(
      reasons.filter((value) => (value as { compacted: boolean }).compacted)
        .length,
    ).toBe(1);
    expect(reasons).toContainEqual({ compacted: false, reason: 'leased' });
  });

  test('a compaction during a fetch: the fetch completes', async () => {
    const repo = await repository('compact-fetch');
    for (let i = 0; i < 8; i++) {
      await repo.commit(65536);
      await repo.push();
    }
    const head = await repo.head();
    const [cloned, compacted] = await Promise.all([
      repo.clone('compact-fetch-clone'),
      repo.held().cell.compact(),
    ]);
    expect(cloned.code).toBe(0);
    expect(cloned.head).toBe(head);
    expect('ok' in compacted && compacted.value.compacted).toBe(true);
    expect((await repo.clone('compact-fetch-after')).head).toBe(head);
  });

  test('a push during a compaction keeps its own pack live', async () => {
    const repo = await repository('compact-push');
    for (let i = 0; i < 4; i++) {
      await repo.commit(65536);
      await repo.push();
    }
    let pushedDuring: Promise<unknown> | undefined;
    repo.held().intercept = async (path) => {
      if (path.startsWith('/repack')) {
        repo.held().intercept = undefined;
        await repo.commit();
        pushedDuring = repo.push();
        await pushedDuring;
      }
    };
    const compacted = await repo.held().cell.compact();
    expect('ok' in compacted && compacted.value.compacted).toBe(true);
    await pushedDuring;
    const local = (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim();
    expect(await repo.head()).toBe(local);
    await repo.held().agent.destroy();
    expect((await repo.clone('compact-push-clone')).head).toBe(local);
  });
});

describe('sweep and restore', () => {
  test('the sweep: an unnamed upload goes after the grace, a named or committed pack never', async () => {
    const repo = await repository('sweep');
    await repo.commit();
    await repo.push();
    const named = await repo.named();
    // An upload nothing committed: as a crash between upload and commit leaves.
    const orphan = `artifacts/${artifacts.namespace}/packs/${'a'.repeat(64)}/sweep~orphan`;
    await Bun.write(join(artifacts.packs.dir, `${orphan}.pack`), 'x');
    await Bun.write(join(artifacts.packs.dir, `${orphan}.idx`), 'x');
    const young = await sweep(60_000);
    expect(young.deleted).toEqual([]);
    const swept = await sweep(0);
    expect(swept.deleted.sort()).toEqual([`${orphan}.idx`, `${orphan}.pack`]);
    for (const key of named) expect(repo.uploads()).toContain(`${key}.pack`);
    // A deleted repository's packs were committed: kept (its versions may be restored).
    expect(await artifacts.binding.delete('sweep')).toBe(true);
    expect((await sweep(0)).deleted).toEqual([]);
    for (const key of named) expect(repo.uploads()).toContain(`${key}.pack`);
  });

  test('a repository its index lost keeps every pack it names, committed or not yet marked, and registers again', async () => {
    const repo = await repository('lost');
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    const named = await repo.named();
    expect(named.length).toBe(2);
    // Acknowledged, its marker not landed (R2 timing out): only the cell names it.
    rmSync(join(artifacts.packs.dir, `${named[1]}.committed`), { force: true });
    // An upload the repository wrote and never committed: known dead.
    const dead = `artifacts/${artifacts.namespace}/packs/${'b'.repeat(64)}/lost~never-committed`;
    await Bun.write(join(artifacts.packs.dir, `${dead}.pack`), 'x');
    // An upload of no known writer (a key from before writers were recorded): kept.
    const unknown = `artifacts/${artifacts.namespace}/packs/${'c'.repeat(64)}/no-writer`;
    await Bun.write(join(artifacts.packs.dir, `${unknown}.pack`), 'x');
    artifacts.dropFromIndex(artifacts.namespace, 'lost');
    expect(await listedNames()).not.toContain('lost');
    const swept = await sweep(0);
    expect(swept.deleted).toContain(`${dead}.pack`);
    expect(
      swept.deleted.some(
        (key) => key.includes('/lost~') && key !== `${dead}.pack`,
      ),
    ).toBe(false);
    for (const key of named) {
      expect(repo.uploads()).toContain(`${key}.pack`);
      expect(repo.uploads()).toContain(`${key}.idx`);
    }
    expect(repo.uploads()).toContain(`${unknown}.pack`);
    // The sweep found it naming packs: it registered itself again.
    expect(await listedNames()).toContain('lost');
    const cloned = await repo.clone('lost-clone');
    expect(cloned.code).toBe(0);
    expect(cloned.head).toBe(await repo.head());
  });

  test('a restore to an earlier version is fetchable, after compaction and a sweep', async () => {
    const repo = await repository('restore');
    const versions: { image: Uint8Array; head: string }[] = [];
    for (let i = 0; i < 3; i++) {
      await repo.commit(4096);
      expect((await repo.push()).code).toBe(0);
      versions.push({
        image: repo.held().storage.db.serialize(),
        head: await repo.head(),
      });
    }
    await repo.held().cell.compact();
    await repo.commit();
    await repo.push();
    await sweep(0);
    for (const [i, version] of versions.entries()) {
      artifacts.restoreRepo(artifacts.namespace, 'restore', version.image);
      expect(await repo.head()).toBe(version.head);
      const cloned = await repo.clone(`restore-${i}`);
      expect(cloned.code).toBe(0);
      expect(cloned.head).toBe(version.head);
    }
  });
});

describe('registration', () => {
  test('create and fork fail with INTERNAL_ERROR when the index cannot register them, and leave nothing behind', async () => {
    artifacts.failRegistrations(1);
    await expect(
      artifacts.binding.create('unregistered'),
    ).rejects.toMatchObject({ code: 'INTERNAL_ERROR' });
    await expect(artifacts.binding.get('unregistered')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await listedNames()).not.toContain('unregistered');
    // Nothing left in the way: the name is free.
    const created = await artifacts.binding.create('unregistered');
    expect(created.name).toBe('unregistered');
    expect(await listedNames()).toContain('unregistered');
    const parent = await artifacts.binding.get('unregistered');
    artifacts.failRegistrations(1);
    await expect(parent.fork('unregistered-fork')).rejects.toMatchObject({
      code: 'INTERNAL_ERROR',
    });
    await expect(
      artifacts.binding.get('unregistered-fork'),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    expect((await parent.fork('unregistered-fork')).name).toBe(
      'unregistered-fork',
    );
  });

  test('concurrent forks from the same parent succeed in parallel', async () => {
    const parent = await repository('concurrent-parent');
    await parent.commit();
    expect((await parent.push()).code).toBe(0);
    const source = await artifacts.binding.get('concurrent-parent');
    const [a, b, c] = await Promise.all([
      source.fork('concurrent-fork-a'),
      source.fork('concurrent-fork-b'),
      source.fork('concurrent-fork-c'),
    ]);
    expect([a.name, b.name, c.name]).toEqual([
      'concurrent-fork-a',
      'concurrent-fork-b',
      'concurrent-fork-c',
    ]);
    for (const forkName of [
      'concurrent-fork-a',
      'concurrent-fork-b',
      'concurrent-fork-c',
    ]) {
      const info = await (await artifacts.binding.get(forkName)).info();
      expect(info.defaultBranch).toBe('main');
    }
  });

  test('a registration lost and failing is retried on the alarm until it holds', async () => {
    const repo = await repository('retried');
    artifacts.dropFromIndex(artifacts.namespace, 'retried');
    artifacts.failRegistrations(2);
    // The sweep asks it (it names packs once pushed), and it registers again.
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    await sweep(0);
    for (let i = 0; i < 250; i++) {
      if ((await listedNames()).includes('retried')) break;
      await Bun.sleep(100);
    }
    expect(await listedNames()).toContain('retried');
  });
});

describe('attach-packs', () => {
  test('a pack the node could not adopt fails its push, and frees the repository for the next', async () => {
    const attached = localArtifacts({ attached: true });
    try {
      const created = await attached.binding.create('adopt-refused');
      const auth = [
        '-c',
        `http.extraHeader=Authorization: Bearer ${created.token}`,
      ];
      const src = join(work, 'adopt-refused-src');
      await git(['init', '-q', '-b', 'main', src]);
      const commit = async (i: number) => {
        writeFileSync(
          join(src, `f${i}`),
          crypto.getRandomValues(new Uint8Array(4096)),
        );
        await git(['add', '.'], src);
        await git(
          [
            '-c',
            'user.name=T',
            '-c',
            'user.email=t@e',
            'commit',
            '-qm',
            `c${i}`,
          ],
          src,
        );
      };
      const push = () => git([...auth, 'push', created.remote, 'main'], src);
      const head = async () =>
        (
          await git([...auth, 'ls-remote', created.remote, 'refs/heads/main'])
        ).stdout.split('\t')[0];
      await commit(0);
      expect((await push()).code).toBe(0);
      const before = await head();
      await commit(1);
      const held = attached.repoCell(attached.namespace, 'adopt-refused');
      const starts = held.agent.started();
      attached.failAdopts(1);
      expect((await push()).code).not.toBe(0);
      expect(await head()).toBe(before);

      // Not left waiting on a verdict: the next push lands, and promptly.
      await commit(2);
      const started = Date.now();
      expect((await push()).code).toBe(0);
      expect(Date.now() - started).toBeLessThan(15_000);
      // In a new container: the one the adoption failed from is not met again.
      expect(held.agent.started()).toBe(starts + 1);
      expect(await head()).toBe(
        (await git(['rev-parse', 'HEAD'], src)).stdout.trim(),
      );
    } finally {
      await attached.close();
    }
  });

  test('packs reach a container from the node cache; a cold node fetches them from the store', async () => {
    const attached = localArtifacts({ attached: true });
    try {
      const created = await attached.binding.create('attach');
      const auth = [
        '-c',
        `http.extraHeader=Authorization: Bearer ${created.token}`,
      ];
      const src = join(work, 'attach-src');
      await git(['init', '-q', '-b', 'main', src]);
      for (let i = 0; i < 3; i++) {
        writeFileSync(
          join(src, `f${i}`),
          crypto.getRandomValues(new Uint8Array(4096)),
        );
        await git(['add', '.'], src);
        await git(
          [
            '-c',
            'user.name=T',
            '-c',
            'user.email=t@e',
            'commit',
            '-qm',
            `c${i}`,
          ],
          src,
        );
        expect(
          (await git([...auth, 'push', created.remote, 'main'], src)).code,
        ).toBe(0);
      }
      const head = (await git(['rev-parse', 'HEAD'], src)).stdout.trim();
      const held = attached.repoCell(attached.namespace, 'attach');
      // A new container: every pack and index linked from the cache the pushes filled.
      await held.agent.destroy();
      const warm = join(work, 'attach-warm');
      expect(
        (await git([...auth, 'clone', '-q', created.remote, warm])).code,
      ).toBe(0);
      expect((await git(['rev-parse', 'HEAD'], warm)).stdout.trim()).toBe(head);
      expect(held.cell.lastAttach()).toEqual({ cached: 6, downloaded: 0 });
      // A cold node: nothing cached, so everything comes from the object store, checked.
      rmSync(join(attached.packs.dir, '..', 'cache'), {
        recursive: true,
        force: true,
      });
      mkdirSync(join(attached.packs.dir, '..', 'cache'), { recursive: true });
      await held.agent.destroy();
      const cold = join(work, 'attach-cold');
      expect(
        (await git([...auth, 'clone', '-q', created.remote, cold])).code,
      ).toBe(0);
      expect(held.cell.lastAttach()).toEqual({ cached: 0, downloaded: 6 });
      // A compaction's pack is adopted too; a fork attaches its parent's packs.
      const compacted = await held.cell.compact();
      expect('ok' in compacted && compacted.value.compacted).toBe(true);
      await held.agent.destroy();
      expect(
        (
          await git([
            ...auth,
            'clone',
            '-q',
            created.remote,
            join(work, 'attach-compacted'),
          ])
        ).code,
      ).toBe(0);
      expect(held.cell.lastAttach()).toEqual({ cached: 2, downloaded: 0 });
      const repo = await attached.binding.get('attach');
      const fork = await repo.fork('attach-fork', { defaultBranchOnly: false });
      const forkClone = await git([
        '-c',
        `http.extraHeader=Authorization: Bearer ${fork.token}`,
        'clone',
        '-q',
        fork.remote,
        join(work, 'attach-fork'),
      ]);
      expect(forkClone.code).toBe(0);
      expect(
        (
          await git(['rev-parse', 'HEAD'], join(work, 'attach-fork'))
        ).stdout.trim(),
      ).toBe(head);
    } finally {
      await attached.close();
    }
  });
});

describe('limits', () => {
  test("entries a folder, and bytes a repository where the operator bounds it, refused as unpack failures in the form of Cloudflare's", async () => {
    const limited = localArtifacts({
      limits: { folderEntries: 1_000, repositoryBytes: 300_000 },
    });
    try {
      const created = await limited.binding.create('limited');
      const auth = [
        '-c',
        `http.extraHeader=Authorization: Bearer ${created.token}`,
      ];
      const src = join(work, 'limited-src');
      await git(['init', '-q', '-b', 'main', src]);
      // One folder past the limit (the objects a push are not limited).
      for (let i = 0; i < 1_001; i++) writeFileSync(join(src, `f${i}`), `${i}`);
      await git(['add', '.'], src);
      await git(
        ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'many'],
        src,
      );
      const many = await git([...auth, 'push', created.remote, 'main'], src);
      expect(many.code).not.toBe(0);
      expect(many.stderr).toContain(
        'remote: error: artifacts_git_receive_pack_too_many_entries: a pushed folder has 1,001 entries; the per-folder limit is 1,000 entries.',
      );
      expect(many.stderr).toContain(
        'error: remote unpack failed: artifacts_git_receive_pack_too_many_entries: a folder has 1,001 entries, limit is 1,000',
      );
      expect((await git([...auth, 'ls-remote', created.remote])).stdout).toBe(
        '',
      );
      // Within the folder limit, but past the repository's size.
      await git(['rm', '-q', '-r', '--cached', '.'], src);
      await Bun.$`rm -f ${src}/f*`.quiet();
      await git(
        ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'empty'],
        src,
      );
      const small = join(work, 'limited-small');
      await git(['init', '-q', '-b', 'main', small]);
      writeFileSync(
        join(small, 'a.bin'),
        crypto.getRandomValues(new Uint8Array(65536)),
      );
      await git(['add', '.'], small);
      await git(
        ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'a'],
        small,
      );
      expect(
        (await git([...auth, 'push', created.remote, 'main'], small)).code,
      ).toBe(0);
      for (let i = 0; i < 5; i++) {
        const bytes = new Uint8Array(200_000);
        for (let at = 0; at < bytes.length; at += 65536)
          bytes.set(
            crypto.getRandomValues(
              new Uint8Array(Math.min(65536, bytes.length - at)),
            ),
            at,
          );
        writeFileSync(join(small, 'b.bin'), bytes);
        await git(['add', '.'], small);
        await git(
          [
            '-c',
            'user.name=T',
            '-c',
            'user.email=t@e',
            'commit',
            '-qm',
            `b${i}`,
          ],
          small,
        );
        const pushed = await git(
          [...auth, 'push', created.remote, 'main'],
          small,
        );
        if (pushed.code !== 0) {
          expect(pushed.stderr).toMatch(
            /error: remote unpack failed: artifacts_repository_too_large: repository would be 0\.00 GiB, limit is 0\.00 GiB/,
          );
          expect(pushed.stderr).toMatch(
            /this push would bring the repository to [\d,]+ bytes .*; the per-repository limit is 300,000 bytes/,
          );
          return;
        }
      }
      throw new Error('the repository limit never refused a push');
    } finally {
      await limited.close();
    }
  });

  test("a repository's size is unbounded unless the operator sets a bound", async () => {
    // No maxRepositoryBytes (the default): a repository already past
    // Cloudflare's documented 1 GB (its pack rows say 2 GiB) takes a push.
    const repo = await repository('unbounded');
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    repo.held().storage.sql.exec('UPDATE packs SET size = ?', 2 * 1024 ** 3);
    await repo.commit(65_536);
    const pushed = await repo.push();
    expect(pushed.stderr).not.toContain('artifacts_repository_too_large');
    expect(pushed.code).toBe(0);
    expect(await repo.head()).toBe(
      (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim(),
    );
  });
});

describe('the push answer', () => {
  test('a marker that hangs or fails holds back no push', async () => {
    const repo = await repository('slow-marker');
    artifacts.packs.setMarkFault('hang');
    try {
      await repo.commit();
      const started = Date.now();
      expect((await repo.push()).code).toBe(0);
      expect(Date.now() - started).toBeLessThan(10_000);
      artifacts.packs.setMarkFault('fail');
      await repo.commit();
      expect((await repo.push()).code).toBe(0);
    } finally {
      artifacts.packs.setMarkFault(null);
    }
    expect(await repo.head()).toBe(
      (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim(),
    );
  });

  test('a client gone as the answer begins: the push still ends in the cell, and the next one lands', async () => {
    const repo = await repository('client-gone');
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    await repo.commit();
    const local = (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim();
    artifacts.cutPushAnswers(1);
    expect((await repo.push()).code).not.toBe(0);
    // The cell either committed it (its verdict was out before the client went) or not; never half.
    const head = await repo.head();
    const cloned = await repo.clone('client-gone-clone');
    expect(cloned.code).toBe(0);
    expect(cloned.head).toBe(head);
    await repo.commit();
    expect((await repo.push()).code).toBe(0);
    expect(await repo.head()).toBe(
      (await git(['rev-parse', 'HEAD'], repo.src)).stdout.trim(),
    );
    void local;
  });
});
