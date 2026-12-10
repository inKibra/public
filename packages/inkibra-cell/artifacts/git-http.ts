// The git remote's front door: `/git/<namespace>/<repo>.git/...` goes to the
// repository's cell, which authorises the token and runs git in its container.

import { maxPushBytes, tooLargePush } from './receive';
import { validateRepoName } from './validate';

const ROUTE = /^\/git\/([^/]+)\/([^/]+)\.git(\/.*)?$/;

/** The namespace and repository a request names, when it is a git route of one of `namespaces`. */
export function gitRoute(
  url: URL,
  namespaces: ReadonlySet<string>,
): { namespace: string; name: string } | null {
  const match = ROUTE.exec(url.pathname);
  if (match === null) return null;
  const namespace = decodeURIComponent(match[1] ?? '');
  if (!namespaces.has(namespace)) return null;
  return { namespace, name: decodeURIComponent(match[2] ?? '') };
}

/** How much of a push over the limit is kept: its commands, which lead it and name the refs its refusal reports. */
const COMMANDS_BYTES = 1024 * 1024;

/**
 * A push's body, read as it arrives. Within the limit it is kept whole, for
 * the repository. Over it, only its first `COMMANDS_BYTES` are kept and the
 * rest is counted and dropped, so a push of any size holds no more than the
 * limit in memory. It is still read to its end: a client that is still
 * sending reads no answer.
 */
async function readPush(
  body: ReadableStream<Uint8Array> | null,
  limit: number,
): Promise<{ bytes: Uint8Array<ArrayBuffer>; size: number }> {
  let kept: Uint8Array[] = [];
  let size = 0;
  if (body !== null)
    for await (const chunk of body) {
      size += chunk.length;
      if (size <= limit) {
        kept.push(chunk);
      } else if (size - chunk.length <= limit) {
        const head: Uint8Array[] = [];
        let length = 0;
        for (const part of [...kept, chunk]) {
          if (length >= COMMANDS_BYTES) break;
          const piece = part.subarray(0, COMMANDS_BYTES - length);
          head.push(piece);
          length += piece.length;
        }
        kept = head;
      }
    }
  const bytes = new Uint8Array(kept.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of kept) {
    bytes.set(part, at);
    at += part.length;
  }
  return { bytes, size };
}

/**
 * Answers a git request through `repo(namespace, lowercased name)`'s fetch.
 *
 * A push over the per-push limit is refused here, in receive-pack's words, as
 * Cloudflare refuses it before the repository: the body is not kept or handed
 * on to the repository's cell, and a pusher reads the refusal to push in
 * smaller steps. (The repository refuses it as well, for a caller that
 * reaches it another way.)
 */
export async function serveGit(
  request: Request,
  route: { namespace: string; name: string },
  repo: (
    namespace: string,
    name: string,
  ) => { fetch(request: Request): Promise<Response> },
  options?: { maxPushBytes?: number },
): Promise<Response> {
  try {
    validateRepoName(route.name);
  } catch {
    return new Response('Invalid or expired token', { status: 403 });
  }
  let forwarded = request;
  if (
    request.method === 'POST' &&
    new URL(request.url).pathname.endsWith('/git-receive-pack')
  ) {
    const limit = options?.maxPushBytes ?? maxPushBytes();
    const { bytes, size } = await readPush(request.body, limit);
    if (size > limit)
      return new Response(tooLargePush(bytes, size, limit), {
        headers: {
          'content-type': 'application/x-git-receive-pack-result',
          'cache-control': 'no-cache',
        },
      });
    forwarded = new Request(request, { body: bytes });
  }
  return repo(route.namespace, route.name.toLowerCase()).fetch(forwarded);
}

/** The remote of a repository, under `origin` (`https://host`). */
export const remoteOf = (origin: string, namespace: string, name: string) =>
  `${origin.replace(/\/$/, '')}/git/${namespace}/${name}.git`;
