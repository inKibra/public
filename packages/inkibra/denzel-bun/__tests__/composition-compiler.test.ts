import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  checkConfiguredProject,
  tsrsApi,
  type Diagnostic,
} from '@inkibra/build-pack/tsrs-syntax';

type ExpectedDiagnostic = {
  code: number;
  includes: readonly string[];
};

type CompilePair = {
  name: string;
  baseline: string;
  forbidden: string;
  expected: readonly ExpectedDiagnostic[];
  /** The missing-coverage fixture intentionally removes a baseline member. */
  requireBaselinePlusAdditions?: boolean;
};

type ObservedDiagnostic = {
  code: number;
  message: string;
  excerpt: string;
};

const testsDir = dirname(fileURLToPath(import.meta.url));
const hostGraphPackageDir = resolve(testsDir, '..');
const fixturesDir = join(testsDir, 'fixtures', 'host-graph');
const tsconfigPath = join(hostGraphPackageDir, 'tsconfig.json');
const suppressionPattern = /@(ts-expect-error|ts-ignore)/;

const pairs: readonly CompilePair[] = [
  {
    name: 'nested mounts are rejected',
    baseline: 'nested-mount.baseline.fixture.ts.txt',
    forbidden: 'nested-mount.forbidden.fixture.ts.txt',
    expected: [{ code: 2322, includes: ['__error', 'is nested inside'] }],
  },
  {
    name: 'reserved paths are rejected',
    baseline: 'reserved-path.baseline.fixture.ts.txt',
    forbidden: 'reserved-path.forbidden.fixture.ts.txt',
    expected: [{ code: 2322, includes: ['__error', 'is reserved'] }],
  },
  {
    name: 'mounted apps require API coverage',
    baseline: 'missing-api-coverage.baseline.fixture.ts.txt',
    forbidden: 'missing-api-coverage.forbidden.fixture.ts.txt',
    requireBaselinePlusAdditions: false,
    // TS renders string-literal types with escaped quotes in diagnostics,
    // so the named-API assertion matches the wire form: \"getTenant\".
    expected: [
      { code: 2322, includes: ['__error', 'requires API \\"getTenant\\"'] },
    ],
  },
  {
    name: 'static labels and ordered dynamic sources are expressible',
    baseline: 'dynamic-source-variant.baseline.fixture.ts.txt',
    forbidden: 'dynamic-source-variant.forbidden.fixture.ts.txt',
    expected: [
      {
        code: 2322,
        includes: [
          '__error',
          'wildcard hosts are expressed as ordered dynamic sources',
        ],
      },
    ],
  },
  {
    name: 'mount keys require a leading slash',
    baseline: 'bad-key-shape.baseline.fixture.ts.txt',
    forbidden: 'bad-key-shape.forbidden.fixture.ts.txt',
    expected: [{ code: 2322, includes: ['__error', 'must start with'] }],
  },
];

async function fixtureText(fileName: string) {
  const text = await readFile(join(fixturesDir, fileName), 'utf8');
  expect(text).not.toMatch(suppressionPattern);
  return text;
}
let materializedDir: string | undefined;

function materializedPathFor(fileName: string) {
  if (materializedDir === undefined) {
    throw new Error('Compiler fixture directory has not been initialized');
  }
  const sourceExtension = fileName.endsWith('.tsx.txt') ? '.tsx' : '.ts';
  const sourceBaseName = basename(fileName).replace(
    /\.fixture\.tsx?\.txt$/,
    '',
  );
  return join(
    materializedDir,
    `materialized-${sourceBaseName}${sourceExtension}`,
  );
}

function parseHostGraphTsconfig() {
  const parsed = tsrsApi().parseConfigFile(tsconfigPath);
  if (parsed.errors.length > 0) {
    throw new Error(
      parsed.errors
        .map((diagnostic) => formatDiagnostic(diagnostic).excerpt)
        .join('\n'),
    );
  }
  return parsed;
}

async function createMaterializedFixtures() {
  materializedDir = await mkdtemp(join(testsDir, 'materialized-'));
}

async function removeMaterializedFixtures() {
  if (materializedDir === undefined) return;
  await rm(materializedDir, { recursive: true, force: true });
  materializedDir = undefined;
}

let compileQueue: Promise<void> = Promise.resolve();

async function compileFixture(fileName: string): Promise<ObservedDiagnostic[]> {
  const result = compileQueue.then(
    () => compileFixtureNow(fileName),
    () => compileFixtureNow(fileName),
  );
  compileQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

async function compileFixtureNow(
  fileName: string,
): Promise<ObservedDiagnostic[]> {
  const materializedPath = materializedPathFor(fileName);
  await rm(materializedPath, { force: true });
  await mkdir(dirname(materializedPath), { recursive: true });
  const fixtureContent = await fixtureText(fileName);
  await writeFile(materializedPath, fixtureContent);

  const parsed = parseHostGraphTsconfig();
  const rootNames = [
    ...parsed.fileNames.filter(
      (path) => !basename(path).startsWith('materialized-'),
    ),
    materializedPath,
  ];

  // The tsrs API opens projects by tsconfig, not by root names, so the controlled file set (the real project's own files, minus any
  // OTHER pair's materialized fixture that also lives under this directory,
  // plus exactly this one) is expressed the same way row 7 does: an
  // `extends`-based tsconfig override with an explicit `files` list, which
  // replaces (never merges with) the parent's `include`.
  if (materializedDir === undefined) {
    throw new Error('Compiler fixture directory has not been initialized');
  }
  const overrideTsconfigPath = join(materializedDir, 'compile.tsconfig.json');
  await writeFile(
    overrideTsconfigPath,
    JSON.stringify(
      {
        extends: tsconfigPath,
        compilerOptions: { rootDir: hostGraphPackageDir },
        files: rootNames,
      },
      null,
      2,
    ),
  );

  // The fixture text is layered over the disk copy, so a snapshot never
  // reads a previous test's materialized file.
  const diagnostics = checkConfiguredProject({
    tsconfig: overrideTsconfigPath,
    files: new Map([[materializedPath, fixtureContent]]),
  });
  return diagnostics
    .filter(
      (diagnostic) => diagnostic.code !== 6196 && diagnostic.code !== 6133,
    )
    .map((diagnostic) =>
      formatFixtureDiagnostic(diagnostic, materializedPath, fixtureContent),
    );
}

/** Formats a tsconfig parsing diagnostic. */
function formatDiagnostic(diagnostic: Diagnostic): ObservedDiagnostic {
  const path =
    diagnostic.fileName?.replace(`${hostGraphPackageDir}/`, '') ?? '<global>';
  const location = diagnostic.startPosition;
  const excerpt = location
    ? `${path}:${location.line + 1}:${location.character + 1} TS${diagnostic.code}: ${diagnostic.text}`
    : `${path} TS${diagnostic.code}: ${diagnostic.text}`;
  return { code: diagnostic.code, message: diagnostic.text, excerpt };
}

/** Formats a fixture compile diagnostic, quoting the fixture line. */
function formatFixtureDiagnostic(
  diagnostic: Diagnostic,
  materializedPath: string,
  materializedText: string,
): ObservedDiagnostic {
  const path =
    diagnostic.fileName?.replace(`${hostGraphPackageDir}/`, '') ?? '<global>';
  const location = diagnostic.startPosition;
  const sourceLine =
    diagnostic.fileName === materializedPath && location
      ? materializedText.split('\n')[location.line]?.trim()
      : undefined;
  const excerpt =
    diagnostic.fileName && location
      ? `${path}:${location.line + 1}:${location.character + 1} TS${diagnostic.code}: ${diagnostic.text}${
          sourceLine ? `\n  > ${sourceLine}` : ''
        }`
      : `${path} TS${diagnostic.code}: ${diagnostic.text}`;
  return { code: diagnostic.code, message: diagnostic.text, excerpt };
}

function withoutForbiddenAdditions(text: string) {
  return `${text
    .split('\n')
    .filter((line) => !line.includes('forbidden-addition'))
    .join('\n')}`;
}

function expectForbiddenIsBaselinePlusAdditions(
  baseline: string,
  forbidden: string,
) {
  expect(forbidden).toContain('forbidden-addition');
  expect(withoutForbiddenAdditions(forbidden)).toBe(baseline);
}

function expectDiagnostic(
  observed: readonly ObservedDiagnostic[],
  expected: ExpectedDiagnostic,
) {
  expect(
    observed.some((diagnostic) => {
      const diagnosticText = `${diagnostic.message}\n${diagnostic.excerpt}`;
      return (
        diagnostic.code === expected.code &&
        expected.includes.every((text) => diagnosticText.includes(text))
      );
    }),
    `Expected TS${expected.code} containing ${expected.includes.join(', ')} in:\n${observed
      .map((diagnostic) => diagnostic.excerpt)
      .join('\n')}`,
  ).toBe(true);
}

const observedForbiddenDiagnostics = new Map<string, string[]>();

beforeAll(createMaterializedFixtures);

afterAll(async () => {
  await removeMaterializedFixtures();
  if (process.env.HOST_GRAPH_COMPILER_REPORT !== '1') return;
  console.log(
    JSON.stringify(
      [...observedForbiddenDiagnostics].map(([name, diagnostics]) => ({
        name,
        diagnostics,
      })),
      null,
      2,
    ),
  );
});

describe('host graph compiler boundaries', () => {
  for (const pair of pairs) {
    test.serial(
      pair.name,
      async () => {
        const [baselineText, forbiddenText] = await Promise.all([
          fixtureText(pair.baseline),
          fixtureText(pair.forbidden),
        ]);
        if (pair.requireBaselinePlusAdditions !== false) {
          expectForbiddenIsBaselinePlusAdditions(baselineText, forbiddenText);
        }

        const baselineDiagnostics = await compileFixture(pair.baseline);
        expect(
          baselineDiagnostics.map((diagnostic) => diagnostic.excerpt),
          `${pair.name} baseline must compile without diagnostics`,
        ).toEqual([]);

        const forbiddenDiagnostics = await compileFixture(pair.forbidden);
        const forbiddenExcerpts = forbiddenDiagnostics.map(
          (diagnostic) => diagnostic.excerpt,
        );
        expect(
          forbiddenDiagnostics.length,
          `${pair.name} forbidden variant must fail only with expected diagnostics`,
        ).toBe(pair.expected.length);
        observedForbiddenDiagnostics.set(pair.name, forbiddenExcerpts);
        for (const expected of pair.expected) {
          expectDiagnostic(forbiddenDiagnostics, expected);
        }
        // Each pair spawns two full tsc program builds (~5-15s cold or under
        // load), which exceeds bun's default per-test timeout.
      },
      120_000,
    );
  }
});
