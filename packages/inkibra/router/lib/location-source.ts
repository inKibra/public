/**
 * Location Sources
 *
 * Idempotent sources for Router location state.
 * Same API works on server and client - sources handle environment detection internally.
 */

// ============================================================================
// Types
// ============================================================================

export type LocationSource = {
  /** Get current path */
  getPath(): string;

  /** Get current query parameters */
  getQuery(): Record<string, string>;

  /** Navigate to a new path */
  navigate(path: string, options?: { replace?: boolean }): void;

  /** Subscribe to location changes (no-op on server) */
  subscribe(callback: () => void): () => void;

  /** Get state for checkpoint serialization */
  getCheckpointState(): { key?: string; path: string };

  /**
   * The location before this one in the source's history (path and query),
   * when the source knows it: what history back returns to.
   */
  previous?(): string | undefined;

  /** History back one entry; `false` when there is none to go back to. */
  back?(): boolean;
};

/** Where a source keeps the location before an entry (`history.state`). */
const PREVIOUS_STATE_KEY = 'inkibraPrevious';

function previousOfState(state: unknown): string | undefined {
  if (typeof state !== 'object' || state === null) return undefined;
  const previous = (state as Record<string, unknown>)[PREVIOUS_STATE_KEY];
  return typeof previous === 'string' ? previous : undefined;
}

// ============================================================================
// Environment Detection
// ============================================================================

const isServer = () => typeof window === 'undefined';

// ============================================================================
// URL Parsing Helpers
// ============================================================================

function parseUrl(url: string): {
  pathname: string;
  search: string;
  fragment: string;
  searchParams: URLSearchParams;
} {
  // Handle both full URLs and path-only strings
  try {
    const parsed = new URL(url, 'http://localhost');
    return {
      pathname: parsed.pathname,
      search: parsed.search,
      fragment: parsed.hash,
      searchParams: parsed.searchParams,
    };
  } catch {
    // Fallback for malformed URLs
    const [pathname, search = ''] = url.split('?');
    return {
      pathname: pathname || '/',
      search: search ? `?${search}` : '',
      fragment: '',
      searchParams: new URLSearchParams(search),
    };
  }
}

function searchParamsToRecord(params: URLSearchParams): Record<string, string> {
  const result: Record<string, string> = {};
  params.forEach((value, key) => {
    result[key] = value;
  });
  return result;
}

// ============================================================================
// Segment Source
// ============================================================================

/**
 * Creates a segment source - URL path is source of truth.
 *
 * @param initialUrl - The initial URL (from request on server, window.location on client)
 * @returns LocationSource that uses browser history on client
 */
export function createSegmentSource(initialUrl: string): LocationSource {
  const {
    pathname: initialPath,
    fragment: initialFragment,
    searchParams,
  } = parseUrl(initialUrl);
  let currentPath = initialPath;
  let currentQuery = searchParamsToRecord(searchParams);
  let currentFragment = initialFragment;

  // Server: static state
  if (isServer()) {
    return {
      getPath: () => currentPath,
      getQuery: () => currentQuery,
      navigate: () => {
        // No-op on server
      },
      subscribe: () => () => {
        // No-op cleanup
      },
      getCheckpointState: () => ({
        path: `${currentPath}${
          Object.keys(currentQuery).length
            ? `?${new URLSearchParams(currentQuery).toString()}`
            : ''
        }${currentFragment}`,
      }),
    };
  }

  const syncFromBrowser = () => {
    currentPath = window.location.pathname;
    currentQuery = searchParamsToRecord(
      new URLSearchParams(window.location.search),
    );
    currentFragment = window.location.hash;
  };

  // Client: retain the supplied initial URL until this source observes or
  // performs navigation. This keeps construction deterministic in DOM-based
  // SSR while normal browser sources still track history changes.
  const currentLocation = () =>
    `${window.location.pathname}${window.location.search}`;
  return {
    getPath: () => currentPath,
    getQuery: () => currentQuery,
    navigate: (path, options = {}) => {
      // Each entry remembers the one before it, so `previous` can say where
      // history back goes (the browser does not tell).
      if (options.replace) {
        window.history.replaceState(
          { [PREVIOUS_STATE_KEY]: previousOfState(window.history.state) },
          '',
          path,
        );
      } else {
        window.history.pushState(
          { [PREVIOUS_STATE_KEY]: currentLocation() },
          '',
          path,
        );
      }
      syncFromBrowser();
      window.dispatchEvent(new PopStateEvent('popstate'));
    },
    previous: () => previousOfState(window.history.state),
    back: () => {
      if (previousOfState(window.history.state) === undefined) return false;
      window.history.back();
      return true;
    },
    subscribe: (callback) => {
      const onPopState = () => {
        syncFromBrowser();
        callback();
      };
      window.addEventListener('popstate', onPopState);
      return () => window.removeEventListener('popstate', onPopState);
    },
    getCheckpointState: () => ({
      path: `${currentPath}${
        Object.keys(currentQuery).length
          ? `?${new URLSearchParams(currentQuery).toString()}`
          : ''
      }${currentFragment}`,
    }),
  };
}

// ============================================================================
// Hash Source
// ============================================================================

function parseHashLocation(hash: string): {
  pathname: string;
  search: string;
  fragment: string;
  searchParams: URLSearchParams;
} {
  const rawHash = hash.startsWith('#') ? hash.slice(1) : hash;
  const hashPath = rawHash.length > 0 ? rawHash : '/';
  const fragmentIndex = hashPath.indexOf('#');
  const pathAndSearch =
    fragmentIndex >= 0 ? hashPath.slice(0, fragmentIndex) : hashPath;
  const fragment = fragmentIndex >= 0 ? hashPath.slice(fragmentIndex) : '';
  const { pathname, search, searchParams } = parseUrl(pathAndSearch);
  return {
    pathname,
    search,
    fragment,
    searchParams,
  };
}

function getHashPathFromUrl(url: string): string {
  if (url.startsWith('#')) return url;
  const hashIndex = url.indexOf('#');
  if (hashIndex >= 0) return url.slice(hashIndex);
  return '';
}

/**
 * Creates a hash source - URL hash is source of truth.
 *
 * Native shells and static asset hosts can keep the document URL fixed while
 * routing inside `#/path?query`.
 *
 * @param initialUrl - The initial URL (from request on server, window.location on client)
 * @returns LocationSource that uses location.hash on client
 */
export function createHashSource(initialUrl: string): LocationSource {
  const {
    pathname: initialPath,
    search: initialSearch,
    searchParams,
    fragment: initialFragment,
  } = parseHashLocation(getHashPathFromUrl(initialUrl));
  const initialQuery = searchParamsToRecord(searchParams);

  if (isServer()) {
    return {
      getPath: () => initialPath,
      getQuery: () => initialQuery,
      navigate: () => {
        // No-op on server
      },
      subscribe: () => () => {
        // No-op cleanup
      },
      getCheckpointState: () => ({
        path: `${initialPath}${initialSearch}${initialFragment}`,
      }),
    };
  }

  return {
    getPath: () => parseHashLocation(window.location.hash).pathname,
    getQuery: () =>
      searchParamsToRecord(
        parseHashLocation(window.location.hash).searchParams,
      ),
    navigate: (path, options = {}) => {
      const nextHash = path.startsWith('#') ? path : `#${path}`;
      const hashChanged = window.location.hash !== nextHash;
      if (options.replace) {
        window.location.replace(nextHash);
      } else {
        window.location.hash = nextHash;
      }
      if (!hashChanged) {
        window.dispatchEvent(new Event('hashchange'));
      }
      // The browser emits `hashchange` for changed hashes.
    },
    subscribe: (callback) => {
      window.addEventListener('hashchange', callback);
      return () => window.removeEventListener('hashchange', callback);
    },
    getCheckpointState: () => {
      const { pathname, search, fragment } = parseHashLocation(
        window.location.hash,
      );
      return { path: `${pathname}${search}${fragment}` };
    },
  };
}

// ============================================================================
// Virtual Source
// ============================================================================

/**
 * Creates a virtual source - memory is source of truth.
 *
 * @param initialUrl - The initial URL to parse for initial state (from `?key=/path`)
 * @param key - The query parameter key for this virtual source
 * @returns LocationSource that stores state in memory
 */
export function createVirtualSource(
  initialUrl: string,
  key: string,
): LocationSource {
  const { searchParams } = parseUrl(initialUrl);

  // Parse initial path from query param: ?panel=/playlist/rock
  const initialPath = searchParams.get(key) || '/';

  // Its history: the locations navigated to, and where it is in them.
  type Entry = {
    readonly path: string;
    readonly query: Record<string, string>;
  };
  const parse = (location: string): Entry => {
    const { pathname, searchParams: params } = parseUrl(location);
    return { path: pathname, query: searchParamsToRecord(params) };
  };
  let entries: Entry[] = [parse(initialPath)];
  let index = 0;
  const current = () => entries[index] ?? { path: '/', query: {} };
  const locationOf = (entry: Entry) => {
    const search = new URLSearchParams(entry.query).toString();
    return search ? `${entry.path}?${search}` : entry.path;
  };
  const subscribers = new Set<() => void>();

  const notifySubscribers = () => {
    subscribers.forEach((cb) => {
      cb();
    });
  };

  return {
    getPath: () => current().path,
    getQuery: () => current().query,
    navigate: (path, options = {}) => {
      const entry = parse(path);
      if (options.replace) entries[index] = entry;
      else {
        entries = [...entries.slice(0, index + 1), entry];
        index = entries.length - 1;
      }
      notifySubscribers();
    },
    subscribe: (callback) => {
      subscribers.add(callback);
      return () => subscribers.delete(callback);
    },
    // The path with its query: a checkpoint (and a navigation) keeps both.
    getCheckpointState: () => ({
      key,
      path: locationOf(current()),
    }),
    previous: () => {
      const before = entries[index - 1];
      return before ? locationOf(before) : undefined;
    },
    back: () => {
      if (index === 0) return false;
      index--;
      notifySubscribers();
      return true;
    },
  };
}

// ============================================================================
// Checkpoint URL Builder
// ============================================================================

/**
 * Builds a checkpoint URL from a base path and virtual source states.
 *
 * @param basePath - The base URL path
 * @param virtualStates - Array of { key, path } from virtual sources
 * @returns Full URL with virtual states serialized as query params
 */
export function buildCheckpointUrl(
  basePath: string,
  virtualStates: Array<{ key: string; path: string }>,
): string {
  const { pathname, searchParams } = parseUrl(basePath);

  // Add virtual states as query params
  for (const { key, path } of virtualStates) {
    searchParams.set(key, path);
  }

  const search = searchParams.toString();
  return search ? `${pathname}?${search}` : pathname;
}
