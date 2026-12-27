// The git front door reads a push before the repository does: one over the
// per-push limit goes on as its commands alone, with the bytes it sent.

import { expect, test } from 'bun:test';
import { serveGit } from './git-http';
import {
  MAX_PUSH_BYTES,
  maxPushBytes,
  PUSH_BYTES_HEADER,
  pushCommands,
  pushHead,
  tooLargePush,
} from './receive';

const encoder = new TextEncoder();
const pkt = (line: string) =>
  `${(line.length + 4).toString(16).padStart(4, '0')}${line}`;
const ZERO = '0'.repeat(40);
const ONE = '1'.repeat(40);
/** A push's commands: two refs, capabilities on the first, then the flush. */
const COMMANDS = encoder.encode(
  `${pkt(`${ZERO} ${ONE} refs/heads/main\0report-status side-band-64k\n`)}${pkt(`${ZERO} ${ONE} refs/heads/next\n`)}0000`,
);
const route = { namespace: 'ns', name: 'Repo' };

/** A repository that keeps what reached it. */
function repository() {
  const seen: { request: Request; body: Uint8Array; name: string }[] = [];
  return {
    seen,
    repo: (_namespace: string, name: string) => ({
      async fetch(request: Request) {
        seen.push({
          request,
          body: new Uint8Array(await request.clone().arrayBuffer()),
          name,
        });
        return new Response('from the repository');
      },
    }),
  };
}

/** A push of `bytes` in all, its commands first, sent in parts as git sends a chunked one. */
function push(bytes: number, headers: Record<string, string> = {}) {
  const part = new Uint8Array(1024 * 1024).fill(7);
  let left = bytes - COMMANDS.length;
  return new Request('https://host/git/ns/Repo.git/git-receive-pack', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-git-receive-pack-request',
      authorization: 'Bearer token',
      ...headers,
    },
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(COMMANDS);
      },
      pull(controller) {
        if (left <= 0) return controller.close();
        const next = left >= part.length ? part : part.subarray(0, left);
        left -= next.length;
        controller.enqueue(next);
      },
    }),
    duplex: 'half',
  } as RequestInit);
}

test('a push over the limit reaches the repository as its commands and the bytes it sent', async () => {
  const { seen, repo } = repository();
  const bytes = MAX_PUSH_BYTES + 5 * 1024 * 1024;
  const answer = await serveGit(push(bytes), route, repo);
  expect(await answer.text()).toBe('from the repository');
  expect(seen).toHaveLength(1);
  const [got] = seen;
  // Its data did not cross: the commands, flush included, and nothing after.
  expect(got?.body).toEqual(COMMANDS);
  expect(got?.request.headers.get(PUSH_BYTES_HEADER)).toBe(String(bytes));
  // The repository authorises it as any push: its token and its type go on.
  expect(got?.request.headers.get('authorization')).toBe('Bearer token');
  expect(got?.request.headers.get('content-type')).toBe(
    'application/x-git-receive-pack-request',
  );
  expect(got?.name).toBe('repo');
  // And refuses it in git's protocol, naming every ref and the bytes sent.
  const refusal = new TextDecoder().decode(
    tooLargePush(got?.body as Uint8Array, bytes),
  );
  expect(refusal).toContain(
    `this push sent ${bytes.toLocaleString('en-US')} bytes (69.0 MiB)`,
  );
  expect(refusal).toContain('ng refs/heads/main ');
  expect(refusal).toContain('ng refs/heads/next ');
});

test('a push within the limit reaches the repository whole', async () => {
  const { seen, repo } = repository();
  const bytes = 3 * 1024 * 1024 + 17;
  // (A client cannot say its push was larger than it is, or smaller.)
  await serveGit(
    push(bytes, { [PUSH_BYTES_HEADER]: '999999999999' }),
    route,
    repo,
  );
  const [got] = seen;
  expect(got?.body.length).toBe(bytes);
  expect(got?.body.subarray(0, COMMANDS.length)).toEqual(COMMANDS);
  expect(got?.body.at(-1)).toBe(7);
  expect(got?.request.headers.get(PUSH_BYTES_HEADER)).toBeNull();
});

test('a push of exactly the limit is not over it', async () => {
  const { seen, repo } = repository();
  await serveGit(push(MAX_PUSH_BYTES), route, repo);
  expect(seen[0]?.body.length).toBe(MAX_PUSH_BYTES);
  expect(seen[0]?.request.headers.get(PUSH_BYTES_HEADER)).toBeNull();
});

test('a read goes to the repository as it came', async () => {
  const { seen, repo } = repository();
  const discovery = new Request(
    'https://host/git/ns/Repo.git/info/refs?service=git-receive-pack',
  );
  const fetched = new Request('https://host/git/ns/Repo.git/git-upload-pack', {
    method: 'POST',
    body: 'wants',
  });
  await serveGit(discovery, route, repo);
  await serveGit(fetched, route, repo);
  expect(seen[0]?.request).toBe(discovery);
  expect(seen[1]?.request).toBe(fetched);
});

test('the commands end at their flush, or at the last one held whole', () => {
  const body = new Uint8Array(COMMANDS.length + 12).fill(80);
  body.set(COMMANDS);
  expect(pushHead(body)).toEqual({ head: COMMANDS, whole: true });
  // Cut inside the second command: the first is all that is held whole.
  const cut = pushHead(COMMANDS.subarray(0, COMMANDS.length - 10));
  expect(cut.whole).toBe(false);
  expect(pushCommands(cut.head).refs).toEqual(['refs/heads/main']);
});

test('a push over the limit in many small parts is read in one pass', async () => {
  const { seen, repo } = repository();
  // 16 KiB parts, and no flush after the commands' first line: the whole
  // of what was kept is scanned once, not once per part.
  const first = encoder.encode(
    pkt(`${ZERO} ${ONE} refs/heads/main\0report-status\n`),
  );
  const part = new Uint8Array(16 * 1024).fill(0x66);
  // "ffff": each part reads as one long line, so no flush is ever found.
  let left = MAX_PUSH_BYTES + 1024 * 1024;
  const bytes = left + first.length;
  const started = performance.now();
  await serveGit(
    new Request('https://host/git/ns/Repo.git/git-receive-pack', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(first);
        },
        pull(controller) {
          if (left <= 0) return controller.close();
          left -= part.length;
          controller.enqueue(part);
        },
      }),
      duplex: 'half',
    } as RequestInit),
    route,
    repo,
  );
  expect(performance.now() - started).toBeLessThan(5_000);
  expect(seen[0]?.request.headers.get(PUSH_BYTES_HEADER)).toBe(String(bytes));
  expect(pushCommands(seen[0]?.body as Uint8Array).refs).toEqual([
    'refs/heads/main',
  ]);
});

test('a shallow push over the limit keeps its boundaries and its commands', async () => {
  const { seen, repo } = repository();
  // A shallow clone's push: its boundaries come first, then the commands.
  const shallow = encoder.encode(pkt(`shallow ${'2'.repeat(40)}\n`));
  const head = new Uint8Array(shallow.length + COMMANDS.length);
  head.set(shallow);
  head.set(COMMANDS, shallow.length);
  const part = new Uint8Array(1024 * 1024).fill(7);
  let left = MAX_PUSH_BYTES + 1024 * 1024;
  await serveGit(
    new Request('https://host/git/ns/Repo.git/git-receive-pack', {
      method: 'POST',
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(head);
        },
        pull(controller) {
          if (left <= 0) return controller.close();
          left -= part.length;
          controller.enqueue(part);
        },
      }),
      duplex: 'half',
    } as RequestInit),
    route,
    repo,
  );
  const body = seen[0]?.body as Uint8Array;
  expect(body).toEqual(head);
  expect(pushCommands(body).refs).toEqual([
    'refs/heads/main',
    'refs/heads/next',
  ]);
});

test('a namespace that raises the limit gets a larger push whole, and a refusal at its own limit', async () => {
  const raised = MAX_PUSH_BYTES * 2;
  const within = repository();
  await serveGit(push(MAX_PUSH_BYTES + 5 * 1024 * 1024), route, within.repo, {
    maxPushBytes: raised,
  });
  expect(within.seen[0]?.body.length).toBe(MAX_PUSH_BYTES + 5 * 1024 * 1024);
  expect(within.seen[0]?.request.headers.get(PUSH_BYTES_HEADER)).toBeNull();
  const over = repository();
  const bytes = raised + 1024 * 1024;
  await serveGit(push(bytes), route, over.repo, { maxPushBytes: raised });
  expect(over.seen[0]?.body).toEqual(COMMANDS);
  expect(over.seen[0]?.request.headers.get(PUSH_BYTES_HEADER)).toBe(
    String(bytes),
  );
  const refusal = new TextDecoder().decode(
    tooLargePush(COMMANDS, bytes, raised),
  );
  expect(refusal).toContain(
    'the per-push limit is 134,217,728 bytes (128.0 MiB)',
  );
});

test('INKIBRA_ARTIFACTS_MAX_PUSH_BYTES raises the default; nonsense keeps 64 MiB', () => {
  expect(maxPushBytes({})).toBe(MAX_PUSH_BYTES);
  expect(maxPushBytes({ INKIBRA_ARTIFACTS_MAX_PUSH_BYTES: '268435456' })).toBe(
    268435456,
  );
  for (const value of ['', ' ', '0', '-5', '1.5', 'lots'])
    expect(maxPushBytes({ INKIBRA_ARTIFACTS_MAX_PUSH_BYTES: value })).toBe(
      MAX_PUSH_BYTES,
    );
});
