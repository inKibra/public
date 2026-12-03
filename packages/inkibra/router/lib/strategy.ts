/**
 * Component loading strategies for routes.
 *
 * - sync: Component in separate chunk, loaded eagerly in <head> during SSR
 * - lazy: Component in separate chunk, loaded on demand during client navigation
 * - static: Component server-only, SSR, no client JS (preserved as HTML)
 *
 * All strategies use dynamic imports for maximum code splitting.
 */

import type { ComponentType } from 'react';

// ============================================================================
// Symbols
// ============================================================================

export const SYNC_SYMBOL = Symbol.for('inkibra.strategy.sync');
export const LAZY_SYMBOL = Symbol.for('inkibra.strategy.lazy');
export const STATIC_SYMBOL = Symbol.for('inkibra.strategy.static');

// ============================================================================
// Types
// ============================================================================

/**
 * A page presentation module: its default export is what the host renders.
 * The web's React host renders a React component, the default; a Native
 * Shell host renders an NSH component (`strategy.for<Screen>().sync(...)`). The
 * router itself never renders a presentation: it carries the reference and
 * loads the module when the host asks.
 */
export type StrategyPresentationModule<TPresentation = ComponentType<never>> = {
  readonly default: TPresentation;
};

// The web's presentation module. Route props are erased at the strategy
// boundary (`ComponentType<never>`): RoutePageProps in the page module
// validates them, so route-tree imports do not infer page props circularly.
export type StrategyComponentModule = StrategyPresentationModule;

/**
 * A reference to a sync-loaded component.
 * Component is in a separate chunk, loaded eagerly in <head> during SSR.
 */
export type SyncComponentRef<TPresentation = ComponentType<never>> = {
  readonly $$typeof: typeof SYNC_SYMBOL;
  readonly importFn: () => Promise<StrategyPresentationModule<TPresentation>>;
  readonly importPath?: string;
};

/**
 * A reference to a lazily-loaded component.
 * The actual component is loaded via dynamic import when needed.
 */
export type LazyComponentRef<TPresentation = ComponentType<never>> = {
  readonly $$typeof: typeof LAZY_SYMBOL;
  readonly importFn: () => Promise<StrategyPresentationModule<TPresentation>>;
  readonly importPath?: string;
};

/**
 * A reference to a static (server-only) component.
 * The component is rendered on the server and preserved as HTML on the client.
 */
export type StaticComponentRef<TPresentation = ComponentType<never>> = {
  readonly $$typeof: typeof STATIC_SYMBOL;
  readonly importFn: () => Promise<StrategyPresentationModule<TPresentation>>;
  readonly importPath?: string;
};

/**
 * Any strategy component reference (sync, lazy, or static).
 */
export type StrategyComponentRef<TPresentation = ComponentType<never>> =
  | SyncComponentRef<TPresentation>
  | LazyComponentRef<TPresentation>
  | StaticComponentRef<TPresentation>;

/**
 * A component that can be used in a route - either a regular component
 * or a strategy reference (sync, lazy, or static).
 *
 * Note: Plain ComponentType is supported for backwards compatibility,
 * but strategy references (strategy.sync, strategy.lazy, strategy.static)
 * are preferred for maximum code splitting.
 */
export type RouteComponent<P = Record<string, unknown>> =
  ComponentType<P> | StrategyComponentRef;

// ============================================================================
// Type Guards
// ============================================================================

/**
 * Check if a value is a sync strategy component reference.
 */
export function isSyncStrategyComponent(
  value: unknown,
): value is SyncComponentRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    value.$$typeof === SYNC_SYMBOL
  );
}

/**
 * Check if a value is a lazy component reference.
 */
export function isLazyComponent(value: unknown): value is LazyComponentRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    value.$$typeof === LAZY_SYMBOL
  );
}

/**
 * Check if a value is a static component reference.
 */
export function isStaticComponent(value: unknown): value is StaticComponentRef {
  return (
    typeof value === 'object' &&
    value !== null &&
    '$$typeof' in value &&
    value.$$typeof === STATIC_SYMBOL
  );
}

/**
 * Check if a value is any strategy component reference (sync, lazy, or static).
 */
export function isStrategyComponent(
  value: unknown,
): value is StrategyComponentRef {
  return (
    isSyncStrategyComponent(value) ||
    isLazyComponent(value) ||
    isStaticComponent(value)
  );
}

/**
 * Check if a value is a plain component (not a strategy reference).
 * These are regular React components imported directly.
 */
export function isPlainComponent<P = Record<string, unknown>>(
  value: unknown,
): value is ComponentType<P> {
  return (
    typeof value === 'function' ||
    (typeof value === 'object' && value !== null && !isStrategyComponent(value))
  );
}

// ============================================================================
// Strategy Namespace
// ============================================================================

/**
 * Create a sync component reference.
 * The component will be in a separate chunk, loaded eagerly in <head> during SSR.
 * This enables maximum code splitting while ensuring the component is available
 * for hydration.
 *
 * Note: The component type is intentionally erased to prevent circular type
 * references when components import RoutePageProps from the route tree.
 * The route defines the contract (params, loader, etc.) - components implement it.
 *
 * @example
 * ```typescript
 * import { strategy } from '@inkibra/router';
 *
 * const loginRoute = createAppRoute({
 *   path: loginPath,
 *   component: strategy.sync(() => import('./routes/login')),
 * });
 * ```
 */
function sync(
  importFn: () => Promise<StrategyComponentModule>,
  importPath?: string,
): SyncComponentRef {
  return {
    $$typeof: SYNC_SYMBOL,
    importFn,
    importPath,
  };
}

/**
 * Create a lazy component reference.
 * The component will be loaded via dynamic import when rendered.
 *
 * Note: The component type is intentionally erased to prevent circular type
 * references when components import RoutePageProps from the route tree.
 * The route defines the contract (params, loader, etc.) - components implement it.
 *
 * @example
 * ```typescript
 * import { strategy } from '@inkibra/router';
 *
 * const boardDetailRoute = createAppRoute({
 *   path: boardDetailPath,
 *   component: strategy.lazy(() => import('./routes/boards/board')),
 * });
 * ```
 */
function lazy(
  importFn: () => Promise<StrategyComponentModule>,
  importPath?: string,
): LazyComponentRef {
  return {
    $$typeof: LAZY_SYMBOL,
    importFn,
    importPath,
  };
}

/**
 * Create a static component reference.
 * The component will only be rendered on the server. On the client,
 * the SSR HTML is preserved without hydration.
 *
 * Note: The component type is intentionally erased to prevent circular type
 * references when components import RoutePageProps from the route tree.
 * The route defines the contract (params, loader, etc.) - components implement it.
 *
 * @example
 * ```typescript
 * import { strategy } from '@inkibra/router';
 *
 * const blogPostRoute = createAppRoute({
 *   path: blogPostPath,
 *   component: strategy.static(() => import('./routes/blog/post')),
 * });
 * ```
 */
function staticComponent(
  importFn: () => Promise<StrategyComponentModule>,
  importPath?: string,
): StaticComponentRef {
  return {
    $$typeof: STATIC_SYMBOL,
    importFn,
    importPath,
  };
}

/**
 * Strategy namespace for defining component loading strategies.
 *
 * All strategies use dynamic imports for maximum code splitting.
 * The difference is when/how the chunk is loaded:
 *
 * @example
 * ```typescript
 * import { strategy } from '@inkibra/router';
 *
 * // Sync - separate chunk, loaded in <head> during SSR
 * component: strategy.sync(() => import('./my-component'))
 *
 * // Lazy - separate chunk, loaded on demand during navigation
 * component: strategy.lazy(() => import('./my-component'))
 *
 * // Static - separate chunk, SSR-only, no client JS
 * component: strategy.static(() => import('./my-component'))
 * ```
 */
/**
 * Strategies for another host's presentation type, named explicitly: a
 * Native Shell host's route tree carries NSH screens,
 * `strategy.for<Screen>().sync(() => import('./screens/Profile'))`. The
 * references are the same strategy references; only the module's default
 * export type differs. (`strategy.sync` itself stays non-generic so a web
 * route tree's inline `import('./page')` infers nothing from the page.)
 */
function forPresentation<TPresentation>() {
  return {
    sync: (
      importFn: () => Promise<StrategyPresentationModule<TPresentation>>,
      importPath?: string,
    ): SyncComponentRef<TPresentation> => ({
      $$typeof: SYNC_SYMBOL,
      importFn,
      importPath,
    }),
    lazy: (
      importFn: () => Promise<StrategyPresentationModule<TPresentation>>,
      importPath?: string,
    ): LazyComponentRef<TPresentation> => ({
      $$typeof: LAZY_SYMBOL,
      importFn,
      importPath,
    }),
    static: (
      importFn: () => Promise<StrategyPresentationModule<TPresentation>>,
      importPath?: string,
    ): StaticComponentRef<TPresentation> => ({
      $$typeof: STATIC_SYMBOL,
      importFn,
      importPath,
    }),
  } as const;
}

export const strategy = {
  sync,
  lazy,
  static: staticComponent,
  for: forPresentation,
} as const;

// ============================================================================
// Import Path Extraction
// ============================================================================

/**
 * Extract the import path from a strategy component reference.
 *
 * This is used by SSR to map matched sync strategy components to their chunk
 * URLs so only the current route's required modules are preloaded.
 *
 * @example
 * ```typescript
 * const Layout = strategy.sync(() => import('./routes/layout'));
 * getImportPath(Layout); // Returns './routes/layout'
 * ```
 *
 * @param ref - The strategy component reference
 * @returns The import path string, or null if it couldn't be extracted
 */
export function getImportPath(
  ref: StrategyComponentRef<unknown>,
): string | null {
  if (ref.importPath !== undefined) return ref.importPath;

  // Direct dynamic imports remain discoverable without an explicit path.
  const fnStr = ref.importFn.toString();
  const match = fnStr.match(/import\s*\(\s*['"`]([^'"`]+)['"`]\s*\)/);
  return match?.[1] ?? null;
}

// ============================================================================
// Preloading Utilities
// ============================================================================

/**
 * Cache for preloaded components.
 * Maps strategy component refs to their loaded component.
 */
const preloadCache = new Map<
  StrategyComponentRef<unknown>,
  ComponentType<unknown>
>();
const preloadPromiseCache = new Map<
  StrategyComponentRef<unknown>,
  Promise<ComponentType<unknown>>
>();

/**
 * Reverse lookup cache for HMR.
 * Maps import paths (e.g., './routes/layout') to their strategy refs.
 * This allows HMR to find and invalidate components by path.
 */
const pathToRefCache = new Map<string, StrategyComponentRef<unknown>>();

function isRenderableComponent(
  value: unknown,
): value is ComponentType<unknown> {
  return (
    typeof value === 'function' || (typeof value === 'object' && value !== null)
  );
}

/**
 * Preload a strategy component (lazy or static).
 * Awaits the import function and caches the result.
 *
 * @param ref - The lazy or static component reference
 * @returns The loaded component
 */
export async function preloadComponent<P = Record<string, unknown>>(
  ref: StrategyComponentRef<unknown>,
): Promise<ComponentType<P>> {
  // Build reverse lookup for HMR
  // Cast to base type since getImportPath doesn't care about P
  const path = getImportPath(ref);
  if (path) {
    // Store in path cache for HMR lookup
    pathToRefCache.set(path, ref);
  }

  const cached = preloadCache.get(ref);
  if (cached) {
    return cached as ComponentType<P>;
  }

  const pending = preloadPromiseCache.get(ref);
  if (pending) {
    return pending as Promise<ComponentType<P>>;
  }

  const load = ref
    .importFn()
    .then((module) => {
      const component = module.default;
      if (!isRenderableComponent(component)) {
        throw new Error(
          'Strategy import must resolve to a module with a default React component export.',
        );
      }
      preloadCache.set(ref, component as ComponentType<unknown>);
      return component as ComponentType<unknown>;
    })
    .finally(() => {
      preloadPromiseCache.delete(ref);
    });
  preloadPromiseCache.set(ref, load);
  return load as Promise<ComponentType<P>>;
}

/**
 * Get a preloaded component from cache.
 * Returns undefined if not preloaded.
 *
 * @param ref - The lazy or static component reference
 * @returns The loaded component or undefined
 */
export function getPreloadedComponent<P = Record<string, unknown>>(
  ref: StrategyComponentRef,
): ComponentType<P> | undefined {
  const cached = preloadCache.get(ref);
  return cached as ComponentType<P> | undefined;
}

/**
 * Resolve a route component to a renderable React component.
 * - If sync component, returns as-is
 * - If lazy/static, returns cached component (must be preloaded first)
 *
 * @param component - The route component (sync, lazy, or static)
 * @returns The resolved React component
 * @throws If lazy/static component hasn't been preloaded
 */
export function resolveComponent<P = Record<string, unknown>>(
  component: RouteComponent<P>,
): ComponentType<P> {
  if (isStrategyComponent(component)) {
    const cached = getPreloadedComponent(component);
    if (!cached) {
      throw new Error(
        'Strategy component has not been preloaded. ' +
          'Call preloadComponent() before resolving.',
      );
    }
    return cached as ComponentType<P>;
  }

  // Sync component - return as-is
  return component as ComponentType<P>;
}

// ============================================================================
// HMR (Hot Module Replacement) Utilities
// ============================================================================

/**
 * Invalidate a cached component by its import path.
 * Called by the HMR client when a module update is received.
 *
 * @param importPath - The import path (e.g., './routes/layout')
 * @returns true if the component was found and invalidated, false otherwise
 *
 * @example
 * ```typescript
 * // In HMR client when server sends update
 * invalidateByPath('./routes/layout');
 * // Then re-import and refresh
 * ```
 */
export function invalidateByPath(importPath: string): boolean {
  const ref = pathToRefCache.get(importPath);
  if (!ref) {
    return false;
  }

  // Remove from preload cache - forces re-import on next preload
  preloadCache.delete(ref);
  preloadPromiseCache.delete(ref);

  return true;
}

/**
 * Get all registered import paths.
 * Useful for dev tools and debugging.
 *
 * @returns Array of import paths that have been preloaded
 */
export function getRegisteredPaths(): string[] {
  return Array.from(pathToRefCache.keys());
}

/**
 * Clear all caches. Useful for testing or full refresh scenarios.
 * @internal
 */
export function clearAllCaches(): void {
  preloadCache.clear();
  preloadPromiseCache.clear();
  pathToRefCache.clear();
}
