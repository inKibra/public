/**
 * @inkibra/storybook - Configuration
 *
 * Per-package storybook configuration for story discovery and build.
 */

import type { BunPlugin } from 'bun';
import type { ReactNode } from 'react';
import type { StoryKind, StoryProps, StoryRecord } from './types';

// ============================================================================
// Glob Rule
// ============================================================================

/**
 * A glob rule for discovering story files.
 */
export type GlobRule = {
  /** Glob pattern relative to package root */
  pattern: string;
  /** Classification for stories matched by this pattern */
  kind: StoryKind;
};

// ============================================================================
// Build Config
// ============================================================================

/**
 * Result from build preload function.
 */
export type BuildPreloadResult = {
  /** Additional Bun plugins from preload */
  plugins?: BunPlugin[];
  /** CSS file paths to inject in HTML head */
  css?: string[];
  /** Raw HTML strings to inject in head */
  head?: string[];
};

/**
 * Build configuration for the storybook runtime.
 */
export type BuildConfig = {
  /** Package script that prepares generated assets before its preview starts. */
  prepare?: string;
  /** Bun plugins for the bundler */
  plugins?: BunPlugin[];
  /** CSS file paths to inject as <link> tags in HTML head */
  css?: string[];
  /** Raw HTML strings to inject in <head> (fonts, meta tags, etc.) */
  head?: string[];
  /** Asset roots served at the package origin, in precedence order. */
  staticDir?: string | readonly string[];
  /**
   * Async setup function that runs before build.
   * Use for pre-compilation steps.
   * Results are merged with the other options.
   */
  preload?: () => Promise<BuildPreloadResult>;
};

// ============================================================================
// Package-global Story Controls
// ============================================================================

/**
 * Serializable values selected by package-global Storybook controls.
 */
export type StorybookGlobals = Record<string, unknown>;

/**
 * A parent-chrome selector for one package-global value.
 */
export type GlobalControl<Value> = {
  /** Human-readable label displayed in parent chrome. */
  label: string;
  /** Legal values for the control. */
  options: readonly [Value, ...Value[]];
};

/**
 * Package-global controls, preserving the declared value type for every key.
 */
export type GlobalControls<Globals extends StorybookGlobals> = {
  [Key in keyof Globals]: GlobalControl<Globals[Key]>;
};

/**
 * Values supplied when a package's Storybook first opens.
 */
export type StorybookGlobalsDefaults<Globals extends StorybookGlobals> =
  Globals;

/**
 * Context passed to a package's iframe decorator.
 */
export type StoryDecoratorContext<Globals extends StorybookGlobals> = {
  story: ReactNode;
  globals: Globals;
  record: StoryRecord | undefined;
  storyProps: StoryProps;
};

/**
 * Wraps an otherwise unmodified story with package-owned environment behavior.
 */
export type StoryDecorator<Globals extends StorybookGlobals> = (
  context: StoryDecoratorContext<Globals>,
) => ReactNode;

// ============================================================================
// Storybook Config
// ============================================================================

/**
 * Configuration for story discovery and package-global rendering behavior.
 */
export type StorybookConfig<
  Globals extends StorybookGlobals = StorybookGlobals,
> = {
  /** Glob rules for discovering story files */
  rules: GlobRule[];
  /** Use authored category names unchanged in the repository catalog. */
  workspaceCategories?: boolean;

  /**
   * Infer category from file path.
   * Called when story's meta.category is not explicitly set.
   *
   * @example
   * ```ts
   * categoryFromPath: (filePath) => {
   *   if (filePath.startsWith('app/feed/')) return 'feed';
   *   if (filePath.startsWith('app/settings')) return 'settings';
   *   return undefined;
   * }
   * ```
   */
  categoryFromPath?: (filePath: string) => string | undefined;

  /**
   * Generate file ID from filename stem.
   * Default: returns the stem as-is.
   *
   * @param stem - Filename without extension (e.g., 'training-home' from 'training-home.story.tsx')
   */
  idFromFile?: (stem: string) => string;

  /**
   * Generate variant ID from file ID and export name.
   * Default: `${fileId}--${kebabCase(exportName)}` or just `${fileId}` if exportName is 'Default'.
   *
   * @param fileId - The file ID
   * @param exportName - The export name (e.g., 'Default', 'WithError')
   */
  idFromVariant?: (fileId: string, exportName: string) => string;

  /**
   * Build configuration for the storybook runtime.
   * Includes CSS paths, Bun plugins, head content, and preload hooks.
   */
  build?: BuildConfig;

  /** Package-global controls rendered by parent chrome. */
  globalControls?: GlobalControls<Globals>;

  /** Initial values for package-global controls. */
  defaultGlobals?: StorybookGlobalsDefaults<Globals>;

  /** Iframe wrapper that receives the current package-global values. */
  decorateStory?: StoryDecorator<Globals>;
};

// ============================================================================
// Default Configuration Helpers
// ============================================================================

/**
 * Convert a string to kebab-case.
 */
export function toKebabCase(str: string): string {
  return str
    .replace(/([a-z])([A-Z])/g, '$1-$2')
    .replace(/[\s_]+/g, '-')
    .toLowerCase();
}

/**
 * Default file ID generator: returns stem as-is.
 */
export function defaultIdFromFile(stem: string): string {
  return stem;
}

/**
 * Default variant ID generator.
 * - If exportName is 'Default', returns just the fileId
 * - Otherwise, returns `${fileId}--${kebabCase(exportName)}`
 */
export function defaultIdFromVariant(
  fileId: string,
  exportName: string,
): string {
  if (exportName === 'Default') {
    return fileId;
  }
  return `${fileId}--${toKebabCase(exportName)}`;
}

// ============================================================================
// Config Factory
// ============================================================================

/**
 * Define a storybook configuration with type safety.
 */
export function defineStorybookConfig<Globals extends StorybookGlobals>(
  config: StorybookConfig<Globals>,
): StorybookConfig<Globals> {
  return {
    idFromFile: defaultIdFromFile,
    idFromVariant: defaultIdFromVariant,
    ...config,
  };
}

/**
 * Resolve config with defaults applied.
 */
export function resolveConfig<Globals extends StorybookGlobals>(
  config: StorybookConfig<Globals>,
): StorybookConfig<Globals> &
  Required<Pick<StorybookConfig<Globals>, 'idFromFile' | 'idFromVariant'>> {
  return {
    ...config,
    idFromFile: config.idFromFile ?? defaultIdFromFile,
    idFromVariant: config.idFromVariant ?? defaultIdFromVariant,
  };
}
