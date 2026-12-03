#!/usr/bin/env bun
/**
 * The public set: what of this monorepo is published to inkibra/public, as a
 * base anyone can start a monorepo from. One list, used three ways:
 *
 *   bun scripts/public-set.ts check   fails if a public package depends on,
 *                                     or imports, anything outside the set
 *   bun scripts/public-set.ts josh    writes .josh/workspace.josh (the Josh
 *                                     filter publish-to-public.yml pushes)
 *   bun scripts/public-set.ts list    prints the set
 *   bun scripts/public-set.ts tree DIR
 *                                     writes the public repository's files
 *                                     (`.public/` as its root, then the set)
 *                                     to DIR, to build and test it alone
 *
 * scripts/generate-public-package.ts builds the public root (package.json,
 * Cargo.toml, README, agent instructions) from the same set.
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, normalize, relative } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** Agent skills published with the code: how this monorepo is built. */
export const PUBLIC_SKILLS = [
  'architecture',
  'data-access',
  'frontend',
  'product-ux-audit',
  'tauri-ios',
  'testing',
  'type-system',
];

/**
 * Where a patch for a dependency only private packages install lives. A patch
 * belongs to the dependency it patches: it is public exactly when the public
 * tree installs that dependency (`.public/bun.lock`).
 */
export const PRIVATE_PATCHES = 'patches/private';

/** Directories inside public packages that stay private (they reach private code). */
export const PRIVATE_PATHS = [
  // Benchmarks against recordless schemas (billing, tempo, construct).
  'packages/inkibra/schema-runtime/bench',
  // A skill's evals (the Agent Skills layout: evals/evals.json and its
  // files) are how it is tested here, not part of it.
  ...PUBLIC_SKILLS.map((name) => `skills/${name}/evals`),
  // This repository's own examples beside a public skill (its products,
  // CI and tooling), which the skill points to when present.
  ...PUBLIC_SKILLS.map((name) => `skills/${name}/local`),
  // Patches for dependencies only private packages install (see
  // patchPlacement).
  PRIVATE_PATCHES,
];

/**
 * Files at the root of every public package that stay private: a package's
 * CHANGELOG is its history here (pull requests, internal names), not part of it.
 */
const PRIVATE_PACKAGE_FILES = ['CHANGELOG.md'];

/** Other trees published as they are. */
const PUBLIC_TREES = ['patches', 'packages/inkibra-cell'];

export function isPublicInkibraPackage(name: string): boolean {
  return (
    !name.startsWith('recordless.') &&
    existsSync(join(ROOT, 'packages/inkibra', name, 'package.json'))
  );
}

/** Public packages/inkibra package folders. */
export function publicInkibraPackages(): string[] {
  return readdirSync(join(ROOT, 'packages/inkibra'), { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && isPublicInkibraPackage(entry.name),
    )
    .map((entry) => entry.name)
    .sort();
}

/** Every public tree, as a repository path. */
export function publicTrees(): string[] {
  return [
    ...publicInkibraPackages().map((name) => `packages/inkibra/${name}`),
    ...PUBLIC_TREES,
    ...PUBLIC_SKILLS.map((name) => `skills/${name}`),
  ];
}

const isPublicPath = (path: string) =>
  publicTrees().some(
    (tree) =>
      (path === tree || path.startsWith(`${tree}/`)) &&
      !PRIVATE_PACKAGE_FILES.some((file) => path === `${tree}/${file}`),
  ) && !PRIVATE_PATHS.some((p) => path === p || path.startsWith(`${p}/`));

/** Tracked files under the public trees. */
function publicFiles(): string[] {
  const listed = Bun.spawnSync(
    ['git', 'ls-files', '-z', '--', ...publicTrees()],
    {
      cwd: ROOT,
    },
  );
  if (listed.exitCode !== 0) throw new Error(listed.stderr.toString());
  return listed.stdout
    .toString()
    .split('\0')
    .filter((path) => path !== '' && isPublicPath(path));
}

/** package.json `name` → its folder, for every workspace package. */
function workspacePackages(): Map<string, string> {
  const found = new Map<string, string>();
  for (const parent of ['packages/inkibra', 'packages/inkibra-cell']) {
    for (const entry of readdirSync(join(ROOT, parent), {
      withFileTypes: true,
    })) {
      const manifest = join(ROOT, parent, entry.name, 'package.json');
      if (!entry.isDirectory() || !existsSync(manifest)) continue;
      const { name } = JSON.parse(readFileSync(manifest, 'utf8')) as {
        name?: string;
      };
      if (name !== undefined) found.set(name, `${parent}/${entry.name}`);
    }
  }
  return found;
}

const SOURCE = /\.(ts|tsx|mts|cts|js|mjs|jsx)$/;
const SPECIFIER =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*|import\s+)(['"])([^'"\n]+)\1/g;

/** What in the public set reaches outside it: dependencies and imports. */
export function violations(): string[] {
  const packages = workspacePackages();
  const problems: string[] = [];
  const files = publicFiles();
  for (const file of files) {
    if (file.endsWith('/package.json') || file === 'package.json') {
      const manifest = JSON.parse(
        readFileSync(join(ROOT, file), 'utf8'),
      ) as Record<string, Record<string, string> | undefined>;
      for (const field of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
      ]) {
        for (const name of Object.keys(manifest[field] ?? {})) {
          const folder = packages.get(name);
          if (folder !== undefined && !isPublicPath(folder))
            problems.push(
              `${file}: ${field} ${name} (${folder}) is not public`,
            );
        }
      }
      continue;
    }
    if (!SOURCE.test(file)) continue;
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const [, , specifier] of text.matchAll(SPECIFIER)) {
      if (specifier === undefined) continue;
      if (specifier.startsWith('.')) {
        const target = normalize(join(dirname(file), specifier));
        if (target.startsWith('..')) continue;
        if (
          !isPublicPath(target) &&
          (target.startsWith('packages/') || target.startsWith('deployments'))
        )
          problems.push(
            `${file}: imports ${specifier} (${target}) outside the public set`,
          );
        continue;
      }
      const name = specifier.startsWith('@')
        ? specifier.split('/').slice(0, 2).join('/')
        : specifier.split('/')[0];
      const folder = name === undefined ? undefined : packages.get(name);
      if (folder !== undefined && !isPublicPath(folder))
        problems.push(
          `${file}: imports ${specifier} (${folder}) which is not public`,
        );
    }
  }
  return [...problems, ...patchPlacement()];
}

/**
 * Each patched dependency's patch is under patches/private exactly when the
 * public tree does not install it: a public patch would otherwise be missing
 * from the public repository, and a private one published with it.
 */
export function patchPlacement(): string[] {
  const { patchedDependencies = {} } = JSON.parse(
    readFileSync(join(ROOT, 'package.json'), 'utf8'),
  ) as { patchedDependencies?: Record<string, string> };
  const publicLock = readFileSync(join(ROOT, '.public/bun.lock'), 'utf8');
  return Object.entries(patchedDependencies).flatMap(([dependency, patch]) => {
    const installed = publicLock.includes(`"${dependency}"`);
    const isPrivate = patch.startsWith(`${PRIVATE_PATCHES}/`);
    if (installed && isPrivate)
      return [
        `${patch}: the public tree installs ${dependency}; move the patch out of ${PRIVATE_PATCHES}/`,
      ];
    if (!installed && !isPrivate)
      return [
        `${patch}: only private packages install ${dependency}; move the patch to ${PRIVATE_PATCHES}/`,
      ];
    return [];
  });
}

/** The Josh filter for the public repository. */
export function joshWorkspace(): string {
  const tree = (path: string) => {
    const excluded = [
      ...PRIVATE_PACKAGE_FILES.map((file) => `::${file}`),
      ...PRIVATE_PATHS.filter((p) => p.startsWith(`${path}/`)).map(
        (p) => `::${relative(path, p)}/`,
      ),
    ];
    return `${path} = :/${path}${excluded.length === 0 ? '' : `:exclude[${excluded.join(',')}]`}`;
  };
  return [
    '# Josh workspace: the public repository (inkibra/public).',
    '# Generated by scripts/public-set.ts josh; edit the set there.',
    '# .public/ is the public root (README, LICENSE, AGENTS.md, package.json, configs).',
    '',
    ':/.public',
    '',
    ...publicTrees().map(tree),
    '',
  ].join('\n');
}

/** The public repository's files, as Josh publishes them (tracked files, as they are in the working tree). */
export function writeTree(out: string): number {
  mkdirSync(out, { recursive: true });
  const root = Bun.spawnSync(['git', 'ls-files', '-z', '--', '.public'], {
    cwd: ROOT,
  });
  const files = [
    ...root.stdout
      .toString()
      .split('\0')
      .filter((path) => path !== '')
      .map((path) => [path, path.slice('.public/'.length)] as const),
    ...publicFiles().map((path) => [path, path] as const),
  ];
  for (const [from, to] of files) {
    mkdirSync(dirname(join(out, to)), { recursive: true });
    cpSync(join(ROOT, from), join(out, to));
  }
  return files.length;
}

if (import.meta.main) {
  const command = process.argv[2] ?? 'check';
  if (command === 'list') {
    for (const tree of publicTrees()) console.log(tree);
  } else if (command === 'tree') {
    const out = process.argv[3];
    if (out === undefined)
      throw new Error('usage: bun scripts/public-set.ts tree DIR');
    console.log(`${out}: ${writeTree(out)} files`);
  } else if (command === 'josh') {
    writeFileSync(join(ROOT, '.josh/workspace.josh'), joshWorkspace());
    console.log(`.josh/workspace.josh: ${publicTrees().length} trees`);
  } else if (command === 'check') {
    const found = violations();
    for (const problem of found) console.error(problem);
    const josh = readFileSync(join(ROOT, '.josh/workspace.josh'), 'utf8');
    const stale = josh !== joshWorkspace();
    if (stale)
      console.error(
        '.josh/workspace.josh is stale: run `bun scripts/public-set.ts josh`',
      );
    if (found.length > 0 || stale) process.exit(1);
    console.log(`public set: ${publicTrees().length} trees stand alone`);
  } else {
    console.error('usage: bun scripts/public-set.ts check|josh|list|tree DIR');
    process.exit(2);
  }
}
