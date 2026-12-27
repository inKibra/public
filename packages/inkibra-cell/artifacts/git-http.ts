// The git remote's front door: `/git/<namespace>/<repo>.git/...` goes to the
// repository's cell, which authorises the token and runs git in its container.

import { maxPushBytes, PUSH_BYTES_HEADER, pushHead } from './receive';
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

/**
 * A push's body, read as it arrives: whole when it is within the per-push
 * limit. Past the limit nothing more is kept: the rest is read and counted
 * (git must finish sending before it reads its answer, and the refusal names
 * the bytes sent), and what is left is the push's commands.
 */
async function readPush(
  stream: ReadableStream<Uint8Array>,
  limit: number,
): Promise<{ body: Uint8Array<ArrayBuffer>; bytes: number }> {
  const reader = stream.getReader();
  /** One buffer of what was kept, each part copied once. */
  const whole = (parts: Uint8Array[], length: number) => {
    const out = new Uint8Array(length);
    let at = 0;
    for (const part of parts) {
      out.set(part, at);
      at += part.length;
    }
    return out;
  };
  let kept: Uint8Array[] | null = [];
  let head = new Uint8Array(0);
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.length;
    if (kept === null) continue;
    kept.push(value);
    if (bytes <= limit) continue;
    // The commands come first: found in one pass over what was kept.
    head = pushHead(whole(kept, bytes)).head.slice();
    kept = null;
  }
  return { body: kept === null ? head : whole(kept, bytes), bytes };
}

/**
 * Answers a git request through `repo(namespace, lowercased name)`'s fetch.
 *
 * A push is read here first. One over the per-push limit goes on as its
 * commands alone, with the bytes it sent (`PUSH_BYTES_HEADER`): the
 * repository checks the token as for any push and refuses it in git's
 * protocol, and its data never crosses to the repository's cell. Callers
 * that split a refused push into smaller ones rely on that refusal.
 */
export async function serveGit(
  request: Request,
  route: { namespace: string; name: string },
  repo: (
    namespace: string,
    name: string,
  ) => { fetch(request: Request): Promise<Response> },
  /** The namespace's per-push limit (`ArtifactsSettings.maxPushBytes`); unset, `maxPushBytes()`. */
  options: { maxPushBytes?: number } = {},
): Promise<Response> {
  try {
    validateRepoName(route.name);
  } catch {
    return new Response('Invalid or expired token', { status: 403 });
  }
  const cell = repo(route.namespace, route.name.toLowerCase());
  if (
    request.method !== 'POST' ||
    request.body === null ||
    !new URL(request.url).pathname.endsWith('/git-receive-pack')
  )
    return cell.fetch(request);
  const limit = options.maxPushBytes ?? maxPushBytes();
  const push = await readPush(request.body, limit);
  const headers = new Headers(request.headers);
  // (The body's length is the new request's to say.)
  headers.delete('content-length');
  headers.delete(PUSH_BYTES_HEADER);
  if (push.bytes > limit) headers.set(PUSH_BYTES_HEADER, String(push.bytes));
  return cell.fetch(
    new Request(request.url, {
      method: 'POST',
      headers,
      body: push.body,
      signal: request.signal,
    }),
  );
}

/** The remote of a repository, under `origin` (`https://host`). */
export const remoteOf = (origin: string, namespace: string, name: string) =>
  `${origin.replace(/\/$/, '')}/git/${namespace}/${name}.git`;
