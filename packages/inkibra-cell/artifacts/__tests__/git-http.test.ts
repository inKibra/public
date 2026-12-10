// The git front door's push limit: a push over it is refused before the
// repository's cell, in receive-pack's words; one under it reaches the cell whole.

import { describe, expect, test } from 'bun:test';
import { serveGit } from '../git-http';

const route = { namespace: 'ns', name: 'Repo' };
const push = (body: Uint8Array<ArrayBuffer>) =>
  new Request('https://example.dev/git/ns/Repo.git/git-receive-pack', {
    method: 'POST',
    headers: { 'content-type': 'application/x-git-receive-pack-request' },
    body,
  });

function recordingRepo() {
  const seen: { name: string; request: Request }[] = [];
  return {
    seen,
    repo: (_namespace: string, name: string) => ({
      fetch: async (request: Request) => {
        seen.push({ name, request });
        return new Response('from the repository');
      },
    }),
  };
}

describe('serveGit', () => {
  test('reads a push over the limit to its end and refuses it with its whole size, without reaching the repository', async () => {
    const { seen, repo } = recordingRepo();
    const line = `${'0'.repeat(40)} ${'1'.repeat(40)} refs/heads/main\0report-status side-band-64k\n`;
    const command = new TextEncoder().encode(
      `${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`,
    );
    // 200 MiB in 4 MiB chunks, the commands leading the first: more than Bun's
    // default body limit, streamed as git sends it.
    const chunk = 4 * 1024 * 1024;
    const first = new Uint8Array(chunk);
    first.set(command);
    const rest = new Uint8Array(chunk);
    let sent = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent === 50) return controller.close();
        controller.enqueue(sent === 0 ? first : rest);
        sent++;
      },
    });
    const response = await serveGit(
      new Request('https://example.dev/git/ns/Repo.git/git-receive-pack', {
        method: 'POST',
        body,
      }),
      route,
      repo,
    );
    expect(sent).toBe(50);
    expect(seen).toHaveLength(0);
    expect(response.headers.get('content-type')).toBe(
      'application/x-git-receive-pack-result',
    );
    const text = new TextDecoder().decode(await response.arrayBuffer());
    expect(text).toContain(
      'artifacts_git_receive_pack_request_too_large: push is 200.0 MiB, limit is 64.0 MiB',
    );
    expect(text).toContain('this push sent 209,715,200 bytes');
    expect(text).toContain('ng refs/heads/main');
  });

  test('hands a push under the limit to the repository whole', async () => {
    const { seen, repo } = recordingRepo();
    const body = new Uint8Array([1, 2, 3, 4, 5]);
    const response = await serveGit(push(body), route, repo);
    expect(await response.text()).toBe('from the repository');
    expect(seen).toHaveLength(1);
    expect(seen[0]?.name).toBe('repo');
    expect(seen[0]?.request.method).toBe('POST');
    expect(seen[0]?.request.headers.get('content-type')).toBe(
      'application/x-git-receive-pack-request',
    );
    expect(new Uint8Array(await seen[0]!.request.arrayBuffer())).toEqual(body);
  });

  test('passes a read through untouched', async () => {
    const { seen, repo } = recordingRepo();
    const request = new Request(
      'https://example.dev/git/ns/Repo.git/info/refs?service=git-upload-pack',
    );
    await serveGit(request, route, repo);
    expect(seen[0]?.request).toBe(request);
  });

  test('respects INKIBRA_ARTIFACTS_MAX_PUSH_BYTES when configured', async () => {
    const prev = process.env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES;
    try {
      process.env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES = '1024';
      const { seen, repo } = recordingRepo();
      const line = `${'0'.repeat(40)} ${'1'.repeat(40)} refs/heads/main\0report-status side-band-64k\n`;
      const command = new TextEncoder().encode(
        `${(line.length + 4).toString(16).padStart(4, '0')}${line}0000`,
      );
      const over = new Uint8Array(2048);
      over.set(command);
      const refused = await serveGit(push(over), route, repo);
      expect(seen).toHaveLength(0);
      const text = new TextDecoder().decode(await refused.arrayBuffer());
      expect(text).toContain('the per-push limit is 1,024 bytes');
      expect(text).toContain('ng refs/heads/main');

      process.env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES = '4096';
      const allowed = await serveGit(push(over), route, repo);
      expect(await allowed.text()).toBe('from the repository');
      expect(seen).toHaveLength(1);
    } finally {
      if (prev === undefined) delete process.env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES;
      else process.env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES = prev;
    }
  });
});
