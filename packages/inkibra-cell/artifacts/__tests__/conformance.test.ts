// The Artifacts conformance suite: the same calls and the same git clients
// against real Cloudflare Artifacts and against Cell's. Every expectation
// is what real Artifacts does (observed; docs/artifacts.md); where Cell
// follows Cloudflare's documentation instead of a behaviour of the service,
// the test says so with `decision(...)` and both answers are asserted.
// Each decision is the person's (docs/artifacts.md, "Differences", Decision
// column): where the live service is buggy, Cell follows the docs; where
// Cell is better behaved, it keeps its behaviour; limits as recommended.
//
//   ARTIFACTS_TARGET=local       (default) Cell's cells in this process, agents as local processes
//   ARTIFACTS_TARGET=cloudflare  the conformance Worker on Cloudflare (conformance/cloudflare.ts deploys it)
//   ARTIFACTS_TARGET=<url>       the conformance Worker on a Cell fleet (drills/artifacts.ts)
//   ARTIFACTS_SECRET_FILE        the Worker's secret (cloudflare: $CELL_SECRETS_DIR/cell-conf-artifacts.secret)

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
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localArtifacts } from '../testing';

// Real git: several times bun's default 5 s on a loaded machine.
setDefaultTimeout(30_000);

const TARGET = process.env.ARTIFACTS_TARGET ?? 'local';
// A fleet routes by hostname: every request (and git's) names the environment's.
const HOST = process.env.ARTIFACTS_HOST;
const fetch = (input: string, init: RequestInit = {}) => {
  const headers = new Headers(init.headers);
  if (HOST !== undefined) headers.set('host', HOST);
  return globalThis.fetch(input, { ...init, headers });
};
const hostConfig =
  HOST === undefined ? [] : ['-c', `http.extraHeader=Host: ${HOST}`];
const isCloudflare = TARGET === 'cloudflare';
const RUN = `cell-conf-${Date.now().toString(36)}`;
let base = '';
let secret = '';
let local: ReturnType<typeof localArtifacts> | undefined;
const created: string[] = [];
const work = mkdtempSync(join(tmpdir(), 'artifacts-conf-'));

beforeAll(() => {
  if (TARGET === 'local') {
    // Packs through the node-like cache (attach-packs), as a fleet's by
    // default; ARTIFACTS_PRESIGNED=1: by URLs the cell signs instead.
    local = localArtifacts({
      attached: process.env.ARTIFACTS_PRESIGNED !== '1',
    });
    base = local.url;
  } else {
    base = isCloudflare
      ? 'https://cell-conf-artifacts.inkibra.workers.dev'
      : TARGET;
    secret = readFileSync(
      process.env.ARTIFACTS_SECRET_FILE ??
        `${process.env.CELL_SECRETS_DIR ?? '/dev/shm/cell-secrets'}/cell-conf-artifacts.secret`,
      'utf8',
    ).trim();
  }
});

afterAll(async () => {
  for (const name of created)
    await call('delete', [name]).catch(() => undefined);
  await local?.close();
  rmSync(work, { recursive: true, force: true });
});

type Answer = {
  value?: unknown;
  error?: {
    name: string;
    code: string;
    numericCode: number;
    message: string;
    isError: boolean;
  };
};

async function call(op: string, args: unknown[] = []): Promise<Answer> {
  const response = await fetch(`${base}/call`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-conformance-secret': secret,
    },
    body: JSON.stringify({ op, args }),
  });
  if (!response.ok)
    throw new Error(`${op}: ${response.status} ${await response.text()}`);
  return (await response.json()) as Answer;
}
async function value<T = unknown>(
  op: string,
  args: unknown[] = [],
): Promise<NoInfer<T>> {
  const answer = await call(op, args);
  if (answer.error !== undefined)
    throw new Error(`${op}: ${JSON.stringify(answer.error)}`);
  return answer.value as T;
}
const expectError = (
  answer: Answer,
  code: string,
  message?: string | RegExp,
) => {
  expect(answer.error?.name).toBe('ArtifactsError');
  expect(answer.error?.code).toBe(code);
  expect(answer.error?.isError).toBe(true);
  if (message !== undefined)
    expect(answer.error?.message ?? '').toMatch(message);
};
/** Where Cell follows Cloudflare's documentation rather than what the service does (docs/artifacts.md, "Differences from the live service"). */
const decision = <T>(_why: string, cloudflare: T, cell: T): T =>
  isCloudflare ? cloudflare : cell;

let counter = 0;
const name = (label: string) => {
  const repo = `${RUN}-${label}-${counter++}`;
  created.push(repo);
  return repo;
};

type Created = {
  id: string;
  name: string;
  description: string | null;
  defaultBranch: string;
  remote: string;
  token: string;
};

async function git(
  args: string[],
  cwd = work,
  env: Record<string, string> = {},
) {
  const child = Bun.spawn(['git', ...hostConfig, ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_CONFIG_NOSYSTEM: '1',
      HOME: work,
      ...env,
    },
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
const bearer = (token: string) => [
  '-c',
  `http.extraHeader=Authorization: Bearer ${token}`,
];

/** A local repository with commits: a.txt, d/b.sh (executable), link -> a.txt. */
async function source(): Promise<{ dir: string; commits: string[] }> {
  const dir = mkdtempSync(join(work, 'src-'));
  await git(['init', '-q', '-b', 'main', dir]);
  const id = ['-c', 'user.name=T', '-c', 'user.email=t@e'];
  writeFileSync(join(dir, 'a.txt'), 'hello\n');
  await Bun.write(join(dir, 'd', 'b.sh'), 'x\n');
  await git(['update-index', '--chmod=+x', 'd/b.sh'], dir).catch(
    () => undefined,
  );
  await Bun.$`ln -s a.txt ${join(dir, 'link')}`.quiet();
  await Bun.$`chmod +x ${join(dir, 'd', 'b.sh')}`.quiet();
  await git(['add', '.'], dir);
  await git([...id, 'commit', '-qm', 'first'], dir);
  writeFileSync(join(dir, 'a.txt'), 'hello\nmore\n');
  await git([...id, 'commit', '-qam', 'second'], dir);
  writeFileSync(join(dir, 'c.txt'), 'c3\n');
  await git(['add', 'c.txt'], dir);
  await git([...id, 'commit', '-qm', 'third'], dir);
  const commits = (await git(['rev-list', 'HEAD'], dir)).stdout
    .trim()
    .split('\n');
  return { dir, commits };
}

const token = async (repo: string, scope = 'write', ttl = 3600) =>
  (await value<{ plaintext: string }>('repo.createToken', [repo, scope, ttl]))
    .plaintext;

describe('namespace', () => {
  test('create answers the repository, its remote and a token', async () => {
    const repo = name('create');
    const result = await value<Created>('create', [
      repo,
      { description: 'd1' },
    ]);
    expect(result.id).toMatch(/^[0-9a-z]{16}$/);
    expect(result.name).toBe(repo);
    expect(result.description).toBe('d1');
    expect(result.defaultBranch).toBe('main');
    expect(result.remote).toEndWith(`/git/cell-conf/${repo}.git`);
    expect(result.token).toMatch(/^art_v2_x_[0-9a-f]{40}\?expires=\d+$/);
    const expires = Number(result.token.split('=')[1]);
    expect(Math.abs(expires - (Date.now() / 1000 + 86400))).toBeLessThan(120);
  });

  test('names: unique without regard to case, validated, up to 256 characters', async () => {
    const repo = name('dup');
    await value('create', [repo]);
    expectError(
      await call('create', [repo]),
      'ALREADY_EXISTS',
      `repo already exists: ${repo}`,
    );
    expectError(
      await call('create', [repo.toUpperCase()]),
      'ALREADY_EXISTS',
      `repo already exists: ${repo.toUpperCase()}`,
    );
    expectError(
      await call('create', ['-bad']),
      'INVALID_REPO_NAME',
      'Invalid repo name.',
    );
    expectError(await call('create', ['bad name']), 'INVALID_REPO_NAME');
    expectError(await call('create', [5]), 'INVALID_INPUT');
    const long = `${RUN}-${'x'.repeat(257 - RUN.length - 1)}`;
    expectError(
      await call('create', [long]),
      'INVALID_REPO_NAME',
      /must be at most 256 characters \(got 257\)/,
    );
    expectError(
      await call('create', [name('opts'), { setDefaultBranch: '' }]),
      'INVALID_INPUT',
      'Invalid input.',
    );
    expectError(
      await call('create', [name('opts'), { setDefaultBranch: 'bad..branch' }]),
      'INVALID_INPUT',
    );
  });

  test('a default branch of its own', async () => {
    const repo = name('trunk');
    expect(
      (await value<Created>('create', [repo, { setDefaultBranch: 'trunk' }]))
        .defaultBranch,
    ).toBe('trunk');
    expect(
      (await value<{ defaultBranch: string }>('repo.info', [repo]))
        .defaultBranch,
    ).toBe('trunk');
  });

  test('get: a handle with no members; NOT_FOUND for none', async () => {
    const repo = name('get');
    await value('create', [repo]);
    expect(await value('get', [repo])).toEqual({ handle: true, members: [] });
    expect(await value('get', [repo.toUpperCase()])).toEqual({
      handle: true,
      members: [],
    });
    expectError(
      await call('get', [`${RUN}-never`]),
      'NOT_FOUND',
      `Repository not found: ${RUN}-never.`,
    );
    expectError(await call('get', ['-x']), 'INVALID_REPO_NAME');
  });

  test('delete: true, then NOT_FOUND; false for a name never used', async () => {
    const repo = name('delete');
    await value('create', [repo]);
    expect(await value('delete', [repo])).toBe(true);
    expectError(await call('get', [repo]), 'NOT_FOUND');
    expect(await value('delete', [`${RUN}-never-existed`])).toBe(false);
    expectError(await call('delete', ['bad name']), 'INVALID_REPO_NAME');
    // A name deleted is free again, for a new repository (on Cloudflare, a few seconds later).
    let again = await call('create', [repo]);
    for (let i = 0; i < 20 && again.error?.code === 'ALREADY_EXISTS'; i++) {
      await Bun.sleep(2000);
      again = await call('create', [repo]);
    }
    expect((again.value as Created).name).toBe(repo);
  });

  test('list: newest first, with every field, in pages', async () => {
    const names = [name('list'), name('list'), name('list')];
    for (const repo of names)
      await value('create', [repo, { description: repo }]);
    type Page = {
      repos: Record<string, unknown>[];
      total: number;
      cursor?: string;
    };
    const seen: string[] = [];
    let cursor: string | undefined;
    let total = 0;
    do {
      const page = await value<Page>('list', [
        { limit: 2, ...(cursor === undefined ? {} : { cursor }) },
      ]);
      expect(page.repos.length).toBeLessThanOrEqual(2);
      total = page.total;
      for (const repo of page.repos) seen.push(repo.name as string);
      cursor = page.cursor;
    } while (cursor !== undefined);
    expect(seen.length).toBe(total);
    const ours = seen.filter((repo) => names.includes(repo));
    expect(ours).toEqual([...names].reverse());
    const first = (await value<Page>('list', [{ limit: 200 }])).repos.find(
      (repo) => repo.name === names[2],
    );
    expect(Object.keys(first ?? {}).sort()).toEqual(
      [
        'createdAt',
        'defaultBranch',
        'description',
        'id',
        'jurisdiction',
        'lastPushAt',
        'name',
        'readOnly',
        'remote',
        'source',
        'status',
        'updatedAt',
      ].sort(),
    );
    expect(first?.status).toBe('ready');
    expect(first?.jurisdiction).toBe('unrestricted');
    expectError(
      await call('list', [{ limit: 0 }]),
      'INVALID_INPUT',
      'Invalid limit: must be between 1 and 200.',
    );
    expectError(
      await call('list', [{ limit: 201 }]),
      'INVALID_INPUT',
      'Invalid limit: must be between 1 and 200.',
    );
    expect(
      (await value<Page>('list', [{ cursor: 'garbage', limit: 1 }])).repos
        .length,
    ).toBe(1);
  });
});

describe('tokens', () => {
  test('createToken, listTokens, revokeToken', async () => {
    const repo = name('tokens');
    await value('create', [repo]);
    const read = await value<{
      id: string;
      plaintext: string;
      scope: string;
      expiresAt: string;
    }>('repo.createToken', [repo, 'read', 60]);
    expect(read.id).toMatch(/^[0-9a-z]{16}$/);
    expect(read.scope).toBe('read');
    expect(
      Math.abs(Date.parse(read.expiresAt) - Date.now() - 60_000),
    ).toBeLessThan(30_000);
    expect(read.plaintext).toBe(
      `${read.plaintext.split('?')[0]}?expires=${Math.floor(Date.parse(read.expiresAt) / 1000)}`,
    );
    const write = await value<{ scope: string }>('repo.createToken', [repo]);
    expect(write.scope).toBe('write');
    expectError(
      await call('repo.createToken', [repo, 'read', 59]),
      'INVALID_TTL',
      'Invalid TTL 59: must be between 60 and 31536000 seconds.',
    );
    expectError(
      await call('repo.createToken', [repo, 'read', 31536001]),
      'INVALID_TTL',
    );
    // Cloudflare echoes an unknown scope and keeps it as write.
    const odd = await value<{ id: string; scope: string }>('repo.createToken', [
      repo,
      'admin',
    ]);
    expect(odd.scope).toBe('admin');
    const listed = await value<{
      tokens: { id: string; scope: string; state: string }[];
      total: number;
    }>('repo.listTokens', [repo]);
    expect(listed.total).toBe(4);
    expect(listed.tokens[0]?.id).toBe(odd.id);
    expect(listed.tokens.find((t) => t.id === odd.id)?.scope).toBe('write');
    expect(listed.tokens.every((t) => t.state === 'active')).toBe(true);
    expect(await value('repo.revokeToken', [repo, read.plaintext])).toBe(true);
    expect(await value('repo.revokeToken', [repo, read.id])).toBe(true);
    expect(await value('repo.revokeToken', [repo, 'zzzzzzzzzzzzzzzz'])).toBe(
      false,
    );
    expectError(
      await call('repo.revokeToken', [repo, '']),
      'INVALID_INPUT',
      'Invalid tokenOrId: must be a token id or artifact token.',
    );
    expectError(
      await call('repo.revokeToken', [repo, 'garbage']),
      'INVALID_INPUT',
    );
    // Revoked tokens are not listed.
    const after = await value<{ tokens: { id: string }[]; total: number }>(
      'repo.listTokens',
      [repo],
    );
    expect(after.total).toBe(3);
    expect(after.tokens.some((t) => t.id === read.id)).toBe(false);
  });
});

describe('git', () => {
  let repo = '';
  let remote = '';
  let write = '';
  let commits: string[] = [];
  let src = '';
  beforeAll(async () => {
    repo = name('git');
    const result = await value<Created>('create', [repo]);
    remote = result.remote;
    write = result.token;
    ({ dir: src, commits } = await source());
  });

  test('auth: none, bad, read on push, Basic', async () => {
    const none = await fetch(`${remote}/info/refs?service=git-upload-pack`);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toBe(
      'Basic realm="artifacts"',
    );
    expect(await none.text()).toBe('Authentication required');
    const bad = await fetch(`${remote}/info/refs?service=git-upload-pack`, {
      headers: { authorization: `Bearer art_v2_x_${'0'.repeat(40)}` },
    });
    expect(bad.status).toBe(403);
    expect(await bad.text()).toBe('Invalid or expired token');
    const read = await token(repo, 'read');
    const push = await fetch(`${remote}/info/refs?service=git-receive-pack`, {
      headers: { authorization: `Bearer ${read}` },
    });
    expect(push.status).toBe(403);
    expect(await push.text()).toBe('Insufficient permissions');
    const secretOnly = read.split('?')[0] as string;
    for (const header of [
      `Bearer ${secretOnly}`,
      `Basic ${btoa(`x:${read}`)}`,
      `Basic ${btoa(`x:${secretOnly}`)}`,
    ]) {
      const ok = await fetch(`${remote}/info/refs?service=git-upload-pack`, {
        headers: { authorization: header },
      });
      expect(ok.status).toBe(200);
      await ok.arrayBuffer();
    }
    const other = await fetch(
      `${remote.replace(`${repo}.git`, `${RUN}-nope.git`)}/info/refs?service=git-upload-pack`,
      {
        headers: { authorization: `Bearer ${read}` },
      },
    );
    expect(other.status).toBe(403);
    expect(
      (
        await fetch(`${remote}/info/refs`, {
          headers: { authorization: `Bearer ${read}` },
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await fetch(`${remote}/HEAD`, {
          headers: { authorization: `Bearer ${read}` },
        })
      ).status,
    ).toBe(404);
  });

  test('push, ls-remote, clone (v2 and v0)', async () => {
    const pushed = await git(
      [...bearer(write), 'push', remote, 'main', 'main:refs/heads/side'],
      src,
    );
    expect(pushed.code).toBe(0);
    await git(['tag', 'v1', commits[1] as string], src);
    await git(
      [
        '-c',
        'user.name=T',
        '-c',
        'user.email=t@e',
        'tag',
        '-a',
        'v2',
        '-m',
        'ann',
        commits[0] as string,
      ],
      src,
    );
    expect(
      (await git([...bearer(write), 'push', remote, 'v1', 'v2'], src)).code,
    ).toBe(0);
    const listed = (await git([...bearer(write), 'ls-remote', remote])).stdout;
    expect(listed).toContain(`${commits[0]}\tHEAD`);
    expect(listed).toContain(`${commits[0]}\trefs/heads/main`);
    expect(listed).toContain(`${commits[0]}\trefs/heads/side`);
    expect(listed).toContain(`${commits[1]}\trefs/tags/v1`);
    expect(listed).toContain(`${commits[0]}\trefs/tags/v2^{}`);
    for (const version of ['2', '0']) {
      const dir = join(work, `clone-v${version}`);
      expect(
        (
          await git([
            '-c',
            `protocol.version=${version}`,
            ...bearer(write),
            'clone',
            '-q',
            remote,
            dir,
          ])
        ).code,
      ).toBe(0);
      expect((await git(['rev-parse', 'HEAD'], dir)).stdout.trim()).toBe(
        commits[0] as string,
      );
      expect(readFileSync(join(dir, 'a.txt'), 'utf8')).toBe('hello\nmore\n');
    }
  });

  test('a depth-1 fetch of a commit by its id', async () => {
    const dir = join(work, 'by-id');
    await git(['init', '-q', dir]);
    const fetched = await git(
      [
        ...bearer(write),
        'fetch',
        '--depth',
        '1',
        '--update-shallow',
        remote,
        commits[2] as string,
      ],
      dir,
    );
    expect(fetched.code).toBe(0);
    expect(
      (await git(['cat-file', '-t', commits[2] as string], dir)).stdout.trim(),
    ).toBe('commit');
    expect(
      (await git(['rev-parse', '--is-shallow-repository'], dir)).stdout.trim(),
    ).toBe('true');
  });

  // A boundary must come with its whole tree. git would refuse the ref in its
  // connectivity check after the repository had recorded it; Cell refuses first.
  test.skipIf(isCloudflare)(
    'a shallow push whose boundary comes without its tree is refused, and nothing moves',
    async () => {
      const repo = name('shallow-hole');
      const created = await value<Created>('create', [repo]);
      const { dir: from } = await source();
      const tip = (await git(['rev-parse', 'HEAD'], from)).stdout.trim();
      // The pack holds the commit alone: no tree, no blobs.
      const pack = Bun.spawnSync(['git', 'pack-objects', '--stdout'], {
        cwd: from,
        stdin: new TextEncoder().encode(`${tip}\n`),
      }).stdout;
      const enc = new TextEncoder();
      const line = (text: string) =>
        `${(text.length + 4).toString(16).padStart(4, '0')}${text}`;
      const head = enc.encode(
        `${line(`shallow ${tip}\n`)}${line(`${'0'.repeat(40)} ${tip} refs/heads/main\0report-status\n`)}0000`,
      );
      const body = new Uint8Array(head.length + pack.length);
      body.set(head);
      body.set(pack, head.length);
      const answer = await fetch(`${created.remote}/git-receive-pack`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${created.token}`,
          'content-type': 'application/x-git-receive-pack-request',
        },
        body,
      });
      const text = new TextDecoder().decode(await answer.arrayBuffer());
      expect(text).toContain(`missing objects below shallow commit ${tip}`);
      expect(
        (await git([...bearer(created.token), 'ls-remote', created.remote]))
          .stdout,
      ).toBe('');
    },
  );

  test('a push from a shallow clone: its boundary is kept, and reads and clones stop there', async () => {
    const repo = name('shallow-push');
    const created = await value<Created>('create', [repo]);
    const { dir: from, commits: history } = await source();
    const shallow = join(work, 'shallow-push');
    expect(
      (await git(['clone', '-q', '--depth', '1', `file://${from}`, shallow]))
        .code,
    ).toBe(0);
    const pushed = await git(
      [
        ...bearer(created.token),
        'push',
        created.remote,
        'HEAD:refs/heads/main',
      ],
      shallow,
    );
    expect(pushed.stderr).not.toContain('shallow update not allowed');
    expect(pushed.code).toBe(0);
    const log = await value<{ hash: string }[]>('repo.log', [
      repo,
      { ref: 'main', limit: 10 },
    ]);
    expect(log.map((commit) => commit.hash)).toEqual([history[0] as string]);
    const cloned = join(work, 'shallow-push-clone');
    expect(
      (
        await git([
          ...bearer(created.token),
          'clone',
          '-q',
          created.remote,
          cloned,
        ])
      ).code,
    ).toBe(0);
    expect((await git(['rev-parse', 'HEAD'], cloned)).stdout.trim()).toBe(
      history[0] as string,
    );
    expect(
      (
        await git(['rev-parse', '--is-shallow-repository'], cloned)
      ).stdout.trim(),
    ).toBe('true');
  });

  test('partial clone: blob:none over protocol v2', async () => {
    const dir = join(work, 'blobless');
    expect(
      (
        await git([
          ...bearer(write),
          'clone',
          '-q',
          '--filter=blob:none',
          remote,
          dir,
        ])
      ).code,
    ).toBe(0);
    const missing = (
      await git(['rev-list', '--objects', '--missing=print', '--all'], dir)
    ).stdout
      .split('\n')
      .filter((line) => line.startsWith('?'));
    expect(missing.length).toBeGreaterThan(0);
  });

  test('racing pushes: one wins, the other is a stale ref', async () => {
    const a = join(work, 'race-a');
    const b = join(work, 'race-b');
    await git([...bearer(write), 'clone', '-q', remote, a]);
    await git([...bearer(write), 'clone', '-q', remote, b]);
    for (const dir of [a, b]) {
      writeFileSync(join(dir, 'race.txt'), dir);
      await git(['add', 'race.txt'], dir);
      await git(
        [
          '-c',
          'user.name=T',
          '-c',
          'user.email=t@e',
          'commit',
          '-qm',
          `race ${dir}`,
        ],
        dir,
      );
    }
    const [one, two] = await Promise.all([
      git([...bearer(write), 'push', 'origin', 'main'], a),
      git([...bearer(write), 'push', 'origin', 'main'], b),
    ]);
    const outcomes = [one, two].sort((x, y) => x.code - y.code);
    expect(outcomes[0]?.code).toBe(0);
    expect(outcomes[1]?.code).not.toBe(0);
    expect(outcomes[1]?.stderr).toMatch(
      /! \[(remote )?rejected\]\s+main -> main \((stale ref|fetch first)\)/,
    );
    // Restore main for the reads below.
    expect(
      (
        await git(
          [
            ...bearer(write),
            'push',
            '-f',
            remote,
            `${commits[0]}:refs/heads/main`,
          ],
          src,
        )
      ).code,
    ).toBe(0);
  });

  test('a read-only repository', async () => {
    const readOnly = name('ro');
    const result = await value<Created>('create', [
      readOnly,
      { readOnly: true },
    ]);
    const pushed = await git(
      [...bearer(result.token), 'push', result.remote, 'main'],
      src,
    );
    // Cloudflare accepts a push to a read-only repository; its documentation says it is read-only.
    expect(pushed.code === 0).toBe(
      decision(
        'row 2, docs: a read-only repository refuses pushes (live accepts them: a bug)',
        true,
        false,
      ),
    );
  });

  test('reads: log, readCommit, readTree, readBlob, readFile', async () => {
    type Commit = {
      hash: string;
      treeHash: string;
      message: string;
      parents: string[];
      author: { name: string; email: string };
    };
    const log = await value<Commit[]>('repo.log', [repo, { limit: 2 }]);
    expect(log.map((c) => c.message)).toEqual(['third', 'second']);
    expect(log[0]?.author).toEqual({ name: 'T', email: 't@e' });
    expect(log[0]?.parents).toEqual([commits[1] as string]);
    const messages = async (options: unknown) =>
      (await value<Commit[]>('repo.log', [repo, options])).map(
        (c) => c.message,
      );
    expect(await messages({ limit: 2, offset: 1 })).toEqual([
      'second',
      'first',
    ]);
    expect(await messages({ ref: 'side', limit: 1 })).toEqual(['third']);
    expect(await messages({ ref: 'v1' })).toEqual(['second', 'first']);
    expect(await messages({ ref: 'v2', limit: 1 })).toEqual(['third']);
    expect(await messages({ ref: commits[1], limit: 1 })).toEqual(['second']);
    for (const unresolved of [
      'refs/heads/main',
      'HEAD',
      'heads/main',
      'tags/v1',
      (commits[0] as string).slice(0, 7),
      'nope',
    ])
      expect(await messages({ ref: unresolved })).toEqual([]);
    expect(await messages({ limit: 0 })).toEqual([]);
    expect(await messages({ limit: -1 })).toEqual([]);
    expect(await messages({ limit: 1.5 })).toEqual(['third', 'second']);
    expect(await messages({ offset: -1, limit: 1 })).toEqual(['third']);
    expect(await messages({ ref: '', limit: 1 })).toEqual(['third']);
    expectError(
      await call('repo.log', [repo, { ref: 5 }]),
      'INTERNAL_ERROR',
      'An internal error occurred.',
    );

    const first = await value<Commit>('repo.readCommit', [repo, commits[2]]);
    expect(first.message).toBe('first');
    expect(first.parents).toEqual([]);
    expect(await value('repo.readCommit', [repo, first.treeHash])).toBeNull();
    expectError(
      await call('repo.readCommit', [
        repo,
        (commits[0] as string).toUpperCase(),
      ]),
      'INVALID_INPUT',
      'Invalid hash: expected a 40-character SHA-1 hex hash.',
    );
    expectError(await call('repo.readBlob', [repo, 'abc']), 'INVALID_INPUT');

    type Entry = { name: string; mode: string; hash: string; type: string };
    const tree = await value<Entry[]>('repo.readTree', [repo, first.treeHash]);
    expect(tree.map((e) => [e.name, e.mode, e.type])).toEqual([
      ['a.txt', '100644', 'blob'],
      ['d', '40000', 'tree'],
      ['link', '120000', 'symlink'],
    ]);
    // A commit's id reads as its tree.
    expect(await value<Entry[]>('repo.readTree', [repo, commits[2]])).toEqual(
      tree,
    );
    const sub = await value<Entry[]>('repo.readTree', [repo, tree[1]?.hash]);
    expect(sub).toEqual([
      {
        name: 'b.sh',
        mode: '100755',
        hash: sub[0]?.hash as string,
        type: 'exec',
      },
    ]);
    expect(
      await value('repo.readTree', [
        repo,
        '4b825dc642cb6eb9a060e54bf8d69288fbee4904',
      ]),
    ).toEqual([]);
    expect(await value('repo.readTree', [repo, 'f'.repeat(40)])).toBeNull();

    const blob = await value<{ $blob: string; type: string; size: number }>(
      'repo.readBlob',
      [repo, tree[0]?.hash],
    );
    expect(atob(blob.$blob)).toBe('hello\n');
    expect(blob.type).toBe('');
    expect(await value('repo.readBlob', [repo, first.treeHash])).toBeNull();

    const file = await value<{ $blob: string; type: string }>('repo.readFile', [
      repo,
      { ref: 'main', path: 'a.txt' },
    ]);
    expect(atob(file.$blob)).toBe('hello\nmore\n');
    expect(file.type).toBe('text/plain;charset=utf-8');
    expect(
      atob(
        (
          await value<{ $blob: string }>('repo.readFile', [
            repo,
            { ref: 'main', path: 'link' },
          ])
        ).$blob,
      ),
    ).toBe('a.txt');
    expect(
      atob(
        (
          await value<{ $blob: string }>('repo.readFile', [
            repo,
            { ref: commits[2], path: '/d/./b.sh' },
          ])
        ).$blob,
      ),
    ).toBe('x\n');
    expect(
      atob(
        (
          await value<{ $blob: string }>('repo.readFile', [
            repo,
            { ref: 'v1', path: 'a.txt' },
          ])
        ).$blob,
      ),
    ).toBe('hello\nmore\n');
    for (const missing of [
      { ref: 'main', path: 'd' },
      { ref: 'main', path: '../a.txt' },
      { ref: 'main', path: '/' },
      { ref: 'refs/heads/main', path: 'a.txt' },
      { ref: 'HEAD', path: 'a.txt' },
      { ref: 'main', path: 'nope.txt' },
    ])
      expect(await value('repo.readFile', [repo, missing])).toBeNull();
    expectError(
      await call('repo.readFile', [repo, { ref: '', path: 'a' }]),
      'INVALID_INPUT',
      'Invalid ref: ref required.',
    );
    expectError(
      await call('repo.readFile', [repo, { ref: 'main', path: '' }]),
      'INVALID_INPUT',
      'Invalid path: path required.',
    );
  });

  test('info after a push', async () => {
    const info = await value<{
      lastPushAt: string | null;
      updatedAt: string;
      createdAt: string;
    }>('repo.info', [repo]);
    // Cloudflare's service leaves lastPushAt null after pushes; its documentation says it is the last push's time.
    expect(info.lastPushAt === null).toBe(
      decision(
        'row 1, docs: lastPushAt is the last push (live leaves it null: a bug)',
        true,
        false,
      ),
    );
  });

  test('fork: refs and objects, no copy; a fork of a fork outlives its parents', async () => {
    const first = name('fork');
    const forked = await value<Created>('repo.fork', [
      repo,
      first,
      { defaultBranchOnly: false },
    ]);
    expect(forked.name).toBe(first);
    expect(forked.description).toBeNull();
    const info = await value<{ source: string; readOnly: boolean }>(
      'repo.info',
      [first],
    );
    expect(info.source).toBe(`artifacts:cell-conf/${repo}`);
    const refs = (
      await git([...bearer(forked.token), 'ls-remote', forked.remote])
    ).stdout;
    expect(refs).toContain('refs/heads/side');
    expect(refs).toContain('refs/tags/v1');
    const second = name('forkfork');
    const again = await value<Created>('repo.fork', [
      first,
      second,
      { description: 'ro', readOnly: true },
    ]);
    expect(again.description).toBe('ro');
    expect(await value('delete', [first])).toBe(true);
    const dir = join(work, 'forkfork');
    expect(
      (await git([...bearer(again.token), 'clone', '-q', again.remote, dir]))
        .code,
    ).toBe(0);
    expect((await git(['rev-parse', 'HEAD'], dir)).stdout.trim()).toBe(
      commits[0] as string,
    );
    expect(
      (await value<{ source: string }>('repo.info', [second])).source,
    ).toBe(`artifacts:cell-conf/${first}`);
    const onlyDefault = name('fork-default');
    const narrow = await value<Created>('repo.fork', [repo, onlyDefault]);
    const narrowRefs = (
      await git([...bearer(narrow.token), 'ls-remote', narrow.remote])
    ).stdout;
    // Cloudflare copies every ref whatever defaultBranchOnly says; its documentation says the default branch only.
    expect(narrowRefs.includes('refs/heads/side')).toBe(
      decision(
        'row 3, docs: defaultBranchOnly forks the default branch only (live copies every ref: a bug)',
        true,
        false,
      ),
    );
    expectError(
      await call('repo.fork', [repo, second]),
      'ALREADY_EXISTS',
      `repo already exists: ${second}`,
    );
    expectError(await call('repo.fork', [repo, '-bad']), 'INVALID_REPO_NAME');
  });
});

// Cloudflare's ArtifactFS (github.com/cloudflare/artifact-fs): a blobless
// clone mounted through FUSE, its blobs fetched by id as files are read. In
// a container built from it: ARTIFACTS_FS_IMAGE names the image (Go 1.26,
// `go install github.com/cloudflare/artifact-fs/cmd/artifact-fs@latest`,
// alpine with git and fuse3).
describe.skipIf(process.env.ARTIFACTS_FS_IMAGE === undefined)(
  'ArtifactFS',
  () => {
    test('mounts a repository and reads its files, hydrated on demand', async () => {
      const repo = name('afs');
      const created = await value<Created>('create', [repo]);
      const { dir } = await source();
      expect(
        (
          await git(
            [...bearer(created.token), 'push', created.remote, 'main'],
            dir,
          )
        ).code,
      ).toBe(0);
      const read = await token(repo, 'read');
      // The container reaches this machine as host.docker.internal.
      const remote = created.remote.replace(
        '://127.0.0.1',
        '://host.docker.internal',
      );
      const headers = [
        `Authorization: Bearer ${read}`,
        ...(HOST === undefined ? [] : [`Host: ${HOST}`]),
      ];
      const script = [
        ...headers.map(
          (header) => `git config --global --add http.extraHeader '${header}'`,
        ),
        'mkdir -p /mnt/r',
        `artifact-fs add-repo --name r --remote '${remote}' --branch main --mount-root /mnt/r >/dev/null 2>&1`,
        '(artifact-fs daemon --root /mnt/r > /tmp/d.log 2>&1 &)',
        'for i in $(seq 1 40); do [ -e /mnt/r/r/a.txt ] && break; sleep 0.5; done',
        'ls /mnt/r/r | tr "\\n" " "; echo',
        'cat /mnt/r/r/a.txt /mnt/r/r/d/b.sh',
        'readlink /mnt/r/r/link',
        'git -C /mnt/r/r log --format=%s -1',
      ].join('; ');
      const ran = Bun.spawn(
        [
          'docker',
          'run',
          '--rm',
          '--device',
          '/dev/fuse',
          '--cap-add',
          'SYS_ADMIN',
          '--security-opt',
          'apparmor:unconfined',
          process.env.ARTIFACTS_FS_IMAGE as string,
          'sh',
          '-c',
          script,
        ],
        { stdout: 'pipe', stderr: 'pipe' },
      );
      const [out, err] = await Promise.all([
        new Response(ran.stdout).text(),
        new Response(ran.stderr).text(),
      ]);
      expect(await ran.exited).toBe(0);
      expect(out.split('\n')).toEqual([
        'a.txt c.txt d link ',
        'hello',
        'more',
        'x',
        'a.txt',
        'third',
        '',
      ]);
      void err;
    }, 120_000);
  },
);

describe('limits', () => {
  test('a push of more than 50,000 objects', async () => {
    const repo = name('objects-limit');
    const created = await value<Created>('create', [repo]);
    const dir = mkdtempSync(join(work, 'objects-'));
    await git(['init', '-q', '-b', 'main', dir]);
    // 51,002 objects: 50,500 files in 500 folders (Cloudflare refuses one folder of ~16,400 entries otherwise).
    for (let d = 0; d < 500; d++) {
      mkdirSync(join(dir, `d${d}`));
      for (let i = 0; i < 101; i++)
        writeFileSync(join(dir, `d${d}`, `f${i}`), `${RUN}-${d}-${i}`);
    }
    await git(['add', '.'], dir);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'many'],
      dir,
    );
    const pushed = await git(
      [...bearer(created.token), 'push', created.remote, 'main'],
      dir,
    );
    // Row 9, live until Cloudflare enforces it: its documentation says 50,000
    // objects a push, its service accepts more, and so does Cell.
    expect(pushed.code).toBe(0);
  }, 300_000);

  test('a folder of 20,000 entries', async () => {
    const repo = name('folder-entries');
    const created = await value<Created>('create', [repo]);
    const dir = mkdtempSync(join(work, 'entries-'));
    await git(['init', '-q', '-b', 'main', dir]);
    mkdirSync(join(dir, 'wide'));
    for (let i = 0; i < 20_000; i++)
      writeFileSync(join(dir, 'wide', `f${i}`), `${RUN}-${i}`);
    await git(['add', '.'], dir);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'wide'],
      dir,
    );
    const pushed = await git(
      [...bearer(created.token), 'push', created.remote, 'main'],
      dir,
    );
    // Cloudflare refuses a folder from about 16,400 entries; its documentation says 100,000.
    expect(pushed.code === 0).toBe(
      decision(
        'row 11, docs: 100,000 entries a folder (live refuses from about 16,400: a bug)',
        false,
        true,
      ),
    );
  }, 300_000);
  test('an object over 32 MiB is refused, in its words, as an unpack failure', async () => {
    const repo = name('object-limit');
    const created = await value<Created>('create', [repo]);
    const dir = mkdtempSync(join(work, 'object-'));
    await git(['init', '-q', '-b', 'main', dir]);
    await Bun.$`head -c 34000000 /dev/urandom > ${join(dir, 'big.bin')}`.quiet();
    await git(['add', '.'], dir);
    await git(
      ['-c', 'user.name=T', '-c', 'user.email=t@e', 'commit', '-qm', 'big'],
      dir,
    );
    const pushed = await git(
      [
        '-c',
        'http.postBuffer=200000000',
        ...bearer(created.token),
        'push',
        created.remote,
        'main',
      ],
      dir,
    );
    expect(pushed.code).not.toBe(0);
    expect(pushed.stderr).toContain(
      'remote: error: artifacts_git_receive_pack_object_too_large: a pushed object is 34,000,000 bytes (32.4 MiB) uncompressed; the per-object limit is 33,554,432 bytes (32.0 MiB).',
    );
    expect(pushed.stderr).toContain(
      'remote: error: remove the file from the pushed commits; a later commit that deletes it is not enough.',
    );
    expect(pushed.stderr).toContain(
      'error: remote unpack failed: artifacts_git_receive_pack_object_too_large: object is 32.4 MiB, limit is 32.0 MiB',
    );
    // No line for the ref: git says the remote did not report it.
    expect(pushed.stderr).toMatch(
      /! \[remote failure\]\s+main -> main \(remote failed to report status\)/,
    );
    expect(
      (await git([...bearer(created.token), 'ls-remote', created.remote]))
        .stdout,
    ).toBe('');
  }, 300_000);

  test('a push over 64 MiB is refused, in its words; the same in smaller pushes passes', async () => {
    const repo = name('limit');
    const created = await value<Created>('create', [repo]);
    const dir = mkdtempSync(join(work, 'big-'));
    await git(['init', '-q', '-b', 'main', dir]);
    const id = ['-c', 'user.name=T', '-c', 'user.email=t@e'];
    for (let i = 0; i < 3; i++) {
      await Bun.$`head -c 25000000 /dev/urandom > ${join(dir, `b${i}.bin`)}`.quiet();
      await git(['add', '.'], dir);
      await git([...id, 'commit', '-qm', `b${i}`], dir);
    }
    const big = await git(
      [
        '-c',
        'http.postBuffer=200000000',
        ...bearer(created.token),
        'push',
        created.remote,
        'main',
      ],
      dir,
    );
    expect(big.code).not.toBe(0);
    expect(big.stderr).toMatch(
      /remote: error: artifacts_git_receive_pack_request_too_large: this push sent [\d,]+ bytes \(7\d\.\d MiB\); the per-push limit is 67,108,864 bytes \(64\.0 MiB\)\./,
    );
    expect(big.stderr).toMatch(
      /! \[remote rejected\] main -> main \(artifacts_git_receive_pack_request_too_large: push is 7\d\.\d MiB, limit is 64\.0 MiB\)/,
    );
    // Older commits first, then the rest: each under the limit.
    expect(
      (
        await git(
          [
            '-c',
            'http.postBuffer=200000000',
            ...bearer(created.token),
            'push',
            created.remote,
            'HEAD~1:refs/heads/main',
          ],
          dir,
        )
      ).code,
    ).toBe(0);
    expect(
      (
        await git(
          [
            '-c',
            'http.postBuffer=200000000',
            ...bearer(created.token),
            'push',
            created.remote,
            'main',
          ],
          dir,
        )
      ).code,
    ).toBe(0);
  }, 300_000);

  // Past the app process's own former request limit (Bun's 128 MiB default),
  // where a push was once cut off with a 502 and no refusal to split by.
  // Not asserted of Cloudflare: its edge has a request limit of its own
  // (100 MB on most plans), which a push this size may meet before Artifacts.
  test.skipIf(isCloudflare)(
    'a push over 128 MiB is refused in the same words',
    async () => {
      const repo = name('limit-large');
      const created = await value<Created>('create', [repo]);
      const dir = mkdtempSync(join(work, 'bigger-'));
      await git(['init', '-q', '-b', 'main', dir]);
      const id = ['-c', 'user.name=T', '-c', 'user.email=t@e'];
      for (let i = 0; i < 6; i++) {
        await Bun.$`head -c 25000000 /dev/urandom > ${join(dir, `b${i}.bin`)}`.quiet();
        await git(['add', '.'], dir);
        await git([...id, 'commit', '-qm', `b${i}`], dir);
      }
      // git's default postBuffer: a push this size goes chunked, as an import's does.
      const big = await git(
        [...bearer(created.token), 'push', created.remote, 'main'],
        dir,
      );
      expect(big.code).not.toBe(0);
      expect(big.stderr).toMatch(
        /remote: error: artifacts_git_receive_pack_request_too_large: this push sent [\d,]+ bytes \(14\d\.\d MiB\); the per-push limit is 67,108,864 bytes \(64\.0 MiB\)\./,
      );
      expect(big.stderr).toMatch(
        /! \[remote rejected\] main -> main \(artifacts_git_receive_pack_request_too_large: push is 14\d\.\d MiB, limit is 64\.0 MiB\)/,
      );
      // Nothing of it landed.
      expect(
        (await git([...bearer(created.token), 'ls-remote', created.remote]))
          .stdout,
      ).toBe('');
    },
    300_000,
  );
});

describe('import', () => {
  test('a public repository, shallow', async () => {
    const repo = name('import');
    const result = await value<Created>('import', [
      {
        source: { url: 'https://github.com/octocat/Hello-World', depth: 1 },
        target: { name: repo, opts: { description: 'imp' } },
      },
    ]);
    expect(result.description).toBe('imp');
    const info = await value<{ source: string; defaultBranch: string }>(
      'repo.info',
      [repo],
    );
    expect(info.source).toBe('git:https://github.com/octocat/Hello-World');
    // Cloudflare answers 'main' though the import's HEAD is the remote's default branch.
    expect(info.defaultBranch).toBe(
      decision(
        "row 5, docs: an import's defaultBranch is the branch imported (live answers main: a bug)",
        'main',
        'master',
      ),
    );
    const refs = (
      await git([...bearer(result.token), 'ls-remote', result.remote])
    ).stdout;
    expect(refs).toContain('7fd1a60b01f91b314f59955a4e4d4e80d8edf11d\tHEAD');
    expect(refs).toContain(
      '7fd1a60b01f91b314f59955a4e4d4e80d8edf11d\trefs/heads/master',
    );
    const dir = join(work, 'imported');
    expect(
      (await git([...bearer(result.token), 'clone', '-q', result.remote, dir]))
        .code,
    ).toBe(0);
    expect(
      (await git(['rev-parse', '--is-shallow-repository'], dir)).stdout.trim(),
    ).toBe('true');
    const log = await value<{ hash: string }[]>('repo.log', [repo]);
    expect(log[0]?.hash).toBe('7fd1a60b01f91b314f59955a4e4d4e80d8edf11d');
  });

  test('errors', async () => {
    let target = { name: name('import-bad') };
    expectError(
      await call('import', [
        { source: { url: 'http://github.com/octocat/Hello-World' }, target },
      ]),
      'INVALID_INPUT',
      'Invalid source.url: must be an HTTPS URL.',
    );
    expectError(
      await call('import', [
        {
          source: { url: 'https://github.com/octocat/does-not-exist-zz' },
          target,
        },
      ]),
      'REMOTE_AUTH_REQUIRED',
      'Repository "https://github.com/octocat/does-not-exist-zz" requires authentication (HTTP 401). Only public repositories can be imported.',
    );
    // The failed import's name: gone, yet on Cloudflare still taken until delete() frees it.
    expectError(await call('get', [target.name]), 'NOT_FOUND');
    const retaken = await call('create', [target.name]);
    expect(retaken.error?.code ?? 'created').toBe(
      decision(
        "row 4, Cell's: a failed import leaves nothing, its name free (better than live)",
        'ALREADY_EXISTS',
        'created',
      ),
    );
    target = { name: name('import-bad') };
    expectError(
      await call('import', [
        { source: { url: 'https://nonexistent.invalid/x.git' }, target },
      ]),
      'UPSTREAM_UNAVAILABLE',
      'The upstream service is unavailable. Please retry.',
    );
    target = { name: name('import-bad') };
    expectError(
      await call('import', [
        {
          source: {
            url: 'https://github.com/octocat/Hello-World',
            branch: 'nope',
          },
          target,
        },
      ]),
      'NOT_FOUND',
      'Branch not found: "nope".',
    );
    target = { name: name('import-bad') };
    expectError(
      await call('import', [
        { source: { url: 'https://example.com/' }, target },
      ]),
      'NOT_FOUND',
      'Repository "https://example.com/" was not found. Verify the URL is correct and the repository is public.',
    );
    target = { name: name('import-bad') };
    expectError(
      await call('import', [
        {
          source: { url: 'https://github.com/octocat/Hello-World' },
          target: { name: '-x' },
        },
      ]),
      'INVALID_REPO_NAME',
    );
    const depthZero = await call('import', [
      {
        source: { url: 'https://github.com/octocat/Hello-World', depth: 0 },
        target,
      },
    ]);
    // Cloudflare answers INTERNAL_ERROR; its simulator, and Cell, INVALID_INPUT.
    expect(depthZero.error?.code).toBe(
      decision(
        'row 6, docs: depth 0 is invalid input (live fails internally: a bug)',
        'INTERNAL_ERROR',
        'INVALID_INPUT',
      ),
    );
    expectError(await call('get', [target.name]), 'NOT_FOUND');
  }, 60_000);
});
