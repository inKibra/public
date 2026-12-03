// The git remote's front door: `/git/<namespace>/<repo>.git/...` goes to the
// repository's cell, which authorises the token and runs git in its container.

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

/** Answers a git request through `repo(namespace, lowercased name)`'s fetch. */
export async function serveGit(
  request: Request,
  route: { namespace: string; name: string },
  repo: (
    namespace: string,
    name: string,
  ) => { fetch(request: Request): Promise<Response> },
): Promise<Response> {
  try {
    validateRepoName(route.name);
  } catch {
    return new Response('Invalid or expired token', { status: 403 });
  }
  return repo(route.namespace, route.name.toLowerCase()).fetch(request);
}

/** The remote of a repository, under `origin` (`https://host`). */
export const remoteOf = (origin: string, namespace: string, name: string) =>
  `${origin.replace(/\/$/, '')}/git/${namespace}/${name}.git`;
