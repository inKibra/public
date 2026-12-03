import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * The package directory of the server process, set by application bootstrap.
 * Used to determine where to output client builds and what version to use.
 */
let serverPackageDir: string | undefined;

/**
 * Set the server package directory.
 * Call before manifest access; createPreload does this for source entrypoints.
 *
 * @internal
 */
export function setServerPackageDir(dir: string): void {
  serverPackageDir = dir;
  console.error(`[Manifest] Server package dir set to: ${dir}`);
}

/**
 * Get the server package directory.
 * Throws if bootstrap has not called setServerPackageDir.
 */
export function getServerPackageDir(): string {
  if (!serverPackageDir) {
    throw new Error(
      '[Manifest] Server package dir not set. ' +
        'Call setServerPackageDir() during bootstrap before using getClientManifest().',
    );
  }
  return serverPackageDir;
}

/** Package.json structure (relevant fields). */
export type PackageJson = {
  name?: string;
  version?: string;
  assetsPublicPath?: string;
};

const packageJsonCache = new Map<string, PackageJson>();

/** Read and cache package.json. */
export function readPackageJson(packageDir: string): PackageJson {
  const cached = packageJsonCache.get(packageDir);
  if (cached) return cached;

  const pkgPath = path.join(packageDir, 'package.json');
  const content = fs.readFileSync(pkgPath, 'utf-8');
  const pkg = JSON.parse(content) as PackageJson;
  packageJsonCache.set(packageDir, pkg);
  return pkg;
}
