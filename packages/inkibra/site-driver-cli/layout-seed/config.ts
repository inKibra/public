// Layout seeds (design/architecture/layout-contracts.md, "Build seeds"). A site declares which pages carry a
// build-time layout seed and how to build and serve itself; this tool
// measures the built pages and writes the seed the page's components read.

export type LayoutSeedConfig = Readonly<{
  /** The site package directory. Relative paths below resolve against it. */
  root: string;
  /** Seeded routes and the screen module each one renders. */
  pages: Readonly<Record<string, string>>;
  /** Modules every page shares (client entry, route shell, style config). */
  sharedEntries: readonly string[];
  /** Hashed by content without following their imports. */
  shallowEntries?: readonly string[];
  /** Route tables whose lazy imports are other pages' inputs, not this one's. */
  lazyRouteTables?: readonly string[];
  /** Directories hashed whole, such as fonts. */
  hashDirectories?: readonly string[];
  /** Lockfile pinning external packages. */
  lockfile: string;
  /** The generated seed module. Never an input. */
  seedModule: string;
  /** Commands run before building, such as shared style codegen. */
  prepare?: readonly (readonly string[])[];
  /** Builds the site so the seed CSS and the probed pages are current. */
  build: readonly string[];
  /** How to serve the built site for measurement. */
  serve: Readonly<{
    /** Built worker module with a default `{ fetch }` export. */
    worker: string;
    /** Built static client assets, served for any path that names a file. */
    client: string;
    /** Worker bindings; `ASSETS` serves the client directory. */
    env: Readonly<Record<string, string>>;
  }>;
  /** Scratch output (probe samples, seeding report). */
  scratchDirectory?: string;
}>;

/** Typed helper for a site's `layout-seed.config.ts`. */
export function defineLayoutSeedConfig(config: LayoutSeedConfig) {
  return config;
}

export async function loadLayoutSeedConfig(file: string) {
  const module: { default?: LayoutSeedConfig } = await import(file);
  if (!module.default)
    throw new Error(`${file} must export a layout seed config as its default`);
  return module.default;
}
