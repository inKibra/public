// The binding's argument checks, with Cloudflare's codes and messages (as
// observed against real Artifacts; docs/artifacts.md, "Conformance").

import { ArtifactsError } from './errors';

const REPO_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
export const MAX_REPO_NAME = 256;

export function validateRepoName(name: unknown): asserts name is string {
  if (typeof name !== 'string')
    throw new ArtifactsError('INVALID_INPUT', 'Invalid input.');
  if (!REPO_NAME.test(name))
    throw new ArtifactsError('INVALID_REPO_NAME', 'Invalid repo name.');
  if (name.length > MAX_REPO_NAME)
    throw new ArtifactsError(
      'INVALID_REPO_NAME',
      `Invalid repo name "${name}": new repo names must be at most ${MAX_REPO_NAME} characters (got ${name.length}).`,
    );
}

/** The form git and Cloudflare accept for a branch name (`git check-ref-format --branch`). */
export function validBranch(branch: unknown): branch is string {
  return (
    typeof branch === 'string' &&
    branch.length >= 1 &&
    branch.length <= 256 &&
    !branch.startsWith('-') &&
    !branch.startsWith('/') &&
    !branch.endsWith('/') &&
    !branch.endsWith('.') &&
    !branch.endsWith('.lock') &&
    branch !== '@' &&
    !branch.includes('..') &&
    !branch.includes('//') &&
    !branch.includes('@{') &&
    !branch
      .split('/')
      .some((part) => part.startsWith('.') || part.endsWith('.lock')) &&
    ![...branch].some(
      (c) => c.charCodeAt(0) <= 32 || c.charCodeAt(0) === 127,
    ) &&
    !/[~^:?*[\\]/.test(branch)
  );
}

export type RepoOptions = {
  description?: string;
  readOnly?: boolean;
  setDefaultBranch?: string;
  defaultBranchOnly?: boolean;
};

const invalidInput = () =>
  new ArtifactsError('INVALID_INPUT', 'Invalid input.');

/** `create`'s, `import`'s target's and `fork`'s options, normalised. */
export function repoOptions(options: unknown): {
  description: string | null;
  readOnly: boolean;
  defaultBranch: string;
  defaultBranchOnly: boolean;
} {
  if (options === undefined || options === null)
    return {
      description: null,
      readOnly: false,
      defaultBranch: 'main',
      defaultBranchOnly: true,
    };
  if (typeof options !== 'object' || Array.isArray(options))
    throw invalidInput();
  const { description, readOnly, setDefaultBranch, defaultBranchOnly } =
    options as Record<string, unknown>;
  if (
    description !== undefined &&
    description !== null &&
    typeof description !== 'string'
  )
    throw invalidInput();
  if (
    readOnly !== undefined &&
    readOnly !== null &&
    typeof readOnly !== 'boolean'
  )
    throw invalidInput();
  if (setDefaultBranch !== undefined && !validBranch(setDefaultBranch))
    throw invalidInput();
  if (
    defaultBranchOnly !== undefined &&
    defaultBranchOnly !== null &&
    typeof defaultBranchOnly !== 'boolean'
  )
    throw invalidInput();
  return {
    description: typeof description === 'string' ? description : null,
    readOnly: readOnly === true,
    defaultBranch:
      typeof setDefaultBranch === 'string' ? setDefaultBranch : 'main',
    defaultBranchOnly: defaultBranchOnly !== false,
  };
}

export const MIN_TTL = 60;
export const MAX_TTL = 31_536_000;
export const DEFAULT_TTL = 86_400;

export function validateTtl(ttl: unknown): number {
  if (ttl === undefined || ttl === null) return DEFAULT_TTL;
  if (
    typeof ttl !== 'number' ||
    !Number.isFinite(ttl) ||
    ttl < MIN_TTL ||
    ttl > MAX_TTL
  )
    throw new ArtifactsError(
      'INVALID_TTL',
      `Invalid TTL ${String(ttl)}: must be between ${MIN_TTL} and ${MAX_TTL} seconds.`,
    );
  return Math.floor(ttl);
}

const HASH = /^[0-9a-f]{40}$/;
export function validateHash(hash: unknown): asserts hash is string {
  if (typeof hash !== 'string' || !HASH.test(hash))
    throw new ArtifactsError(
      'INVALID_INPUT',
      'Invalid hash: expected a 40-character SHA-1 hex hash.',
    );
}
export const isHash = (value: string) => HASH.test(value);

/** `log()`'s options as Cloudflare treats them: a non-positive limit is an empty page, a fraction rounds, a large one is capped. */
export function logOptions(options: unknown): {
  ref: string | null;
  limit: number;
  offset: number;
} {
  if (options === undefined || options === null)
    return { ref: null, limit: 50, offset: 0 };
  if (typeof options !== 'object' || Array.isArray(options))
    throw invalidInput();
  const { ref, limit, offset } = options as Record<string, unknown>;
  if (ref !== undefined && ref !== null && typeof ref !== 'string')
    // Cloudflare's own answer to a ref that is not a string.
    throw new ArtifactsError('INTERNAL_ERROR', 'An internal error occurred.');
  const count =
    typeof limit === 'number' && Number.isFinite(limit)
      ? Math.round(limit)
      : 50;
  const skip =
    typeof offset === 'number' && Number.isFinite(offset)
      ? Math.max(0, Math.round(offset))
      : 0;
  return {
    ref: typeof ref === 'string' && ref !== '' ? ref : null,
    limit: Math.min(Math.max(count, 0), 1000),
    offset: skip,
  };
}

/** A repository-relative path, normalised as Cloudflare does; null for one that cannot name a file. */
export function normalizePath(path: string): string | null {
  const segments = path
    .split('/')
    .filter((part) => part !== '' && part !== '.');
  if (segments.length === 0 || segments.includes('..')) return null;
  return segments.join('/');
}

export function validateImport(params: unknown): {
  url: URL;
  branch: string | null;
  depth: number | null;
  name: string;
  options: ReturnType<typeof repoOptions>;
} {
  if (typeof params !== 'object' || params === null) throw invalidInput();
  const { source, target } = params as { source?: unknown; target?: unknown };
  const named = (target ?? {}) as { name?: unknown; opts?: unknown };
  validateRepoName(named.name);
  const from = (source ?? {}) as {
    url?: unknown;
    branch?: unknown;
    depth?: unknown;
  };
  let url: URL;
  try {
    url = new URL(String(from.url));
  } catch {
    throw new ArtifactsError(
      'INVALID_INPUT',
      'Invalid source.url: must be a valid URL.',
    );
  }
  if (url.protocol !== 'https:')
    throw new ArtifactsError(
      'INVALID_INPUT',
      'Invalid source.url: must be an HTTPS URL.',
    );
  if (
    from.branch !== undefined &&
    from.branch !== null &&
    !validBranch(from.branch)
  )
    throw invalidInput();
  if (
    from.depth !== undefined &&
    from.depth !== null &&
    (typeof from.depth !== 'number' ||
      !Number.isSafeInteger(from.depth) ||
      from.depth < 1)
  )
    throw new ArtifactsError(
      'INVALID_INPUT',
      'Invalid source.depth: must be a positive integer.',
    );
  const options = repoOptions(named.opts);
  return {
    url,
    branch: typeof from.branch === 'string' ? from.branch : null,
    depth: typeof from.depth === 'number' ? from.depth : null,
    name: named.name,
    options,
  };
}

/** `list()`'s page size. */
export function listLimit(limit: unknown): number {
  if (limit === undefined || limit === null) return 50;
  if (
    typeof limit !== 'number' ||
    !Number.isInteger(limit) ||
    limit < 1 ||
    limit > 200
  )
    throw new ArtifactsError(
      'INVALID_INPUT',
      'Invalid limit: must be between 1 and 200.',
    );
  return limit;
}
