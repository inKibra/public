import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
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
};

type ObservedDiagnostic = {
  code: number;
  message: string;
  excerpt: string;
};

const routerTestsDir = dirname(fileURLToPath(import.meta.url));
const routerPackageDir = resolve(routerTestsDir, '..');
const fixturesDir = join(routerTestsDir, 'fixtures', 'public-routes');
const tsconfigPath = join(routerPackageDir, 'tsconfig.json');
const suppressionPattern = /@(ts-expect-error|ts-ignore)/;

const pairs: readonly CompilePair[] = [
  {
    name: 'public loader cannot read ctx.auth or ctxResult.auth',
    baseline: 'public-loader-context.baseline.fixture.ts.txt',
    forbidden: 'public-loader-context.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['auth'] },
      { code: 2339, includes: ['auth'] },
    ],
  },
  {
    name: 'public loader exposes only branded public API keys',
    baseline: 'public-loader-api.baseline.fixture.ts.txt',
    forbidden: 'public-loader-api.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['getSession'] },
      { code: 2339, includes: ['codecFree'] },
    ],
  },
  {
    name: 'loader schema rejects wrong success and error domains',
    baseline: 'loader-schema-result.baseline.fixture.ts.txt',
    forbidden: 'loader-schema-result.forbidden.fixture.ts.txt',
    expected: [{ code: 2769, includes: ['load: async'] }],
  },
  {
    name: 'public API config forbids contextCodec',
    baseline: 'public-api-context-codec.baseline.fixture.ts.txt',
    forbidden: 'public-api-context-codec.forbidden.fixture.ts.txt',
    expected: [{ code: 2322, includes: ['contextCodec'] }],
  },
  {
    name: 'public API config forbids createsContextCodec',
    baseline: 'public-api-creates-context-codec.baseline.fixture.ts.txt',
    forbidden: 'public-api-creates-context-codec.forbidden.fixture.ts.txt',
    expected: [{ code: 2322, includes: ['createsContextCodec'] }],
  },
  {
    name: 'public API brand token is not exported from package surface',
    baseline: 'public-api-brand-token.baseline.fixture.ts.txt',
    forbidden: 'public-api-brand-token.forbidden.fixture.ts.txt',
    expected: [{ code: 2724, includes: ['PUBLIC_API_ROUTE'] }],
  },
  {
    name: 'ordinary public outlet cannot read auth map',
    baseline: 'ordinary-outlet-context.baseline.fixture.ts.txt',
    forbidden: 'ordinary-outlet-context.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['auth'] },
      { code: 2339, includes: ['auth'] },
    ],
  },
  {
    name: 'path segment parser output replaces wire string while schema-less params stay strings',
    baseline: 'path-segment-schema.baseline.fixture.ts.txt',
    forbidden: 'path-segment-schema.forbidden.fixture.ts.txt',
    expected: [
      { code: 2322, includes: ['MemberId', 'string'] },
      { code: 2339, includes: ['toUpperCase'] },
      { code: 2322, includes: ['rawAsMemberId', 'MemberId'] },
    ],
  },
  {
    name: 'AppPath schema-less params and query stay wire strings',
    baseline: 'app-path-wire-strings.baseline.fixture.ts.txt',
    forbidden: 'app-path-wire-strings.forbidden.fixture.ts.txt',
    expected: [
      { code: 2322, includes: ['string', 'MemberId'] },
      { code: 2322, includes: ['string | undefined', '"open"'] },
      { code: 2322, includes: ['MemberId', 'string'] },
    ],
  },
  {
    name: 'router navigation accepts only branded route hrefs',
    baseline: 'router-href.baseline.fixture.ts.txt',
    forbidden: 'router-href.forbidden.fixture.ts.txt',
    expected: [
      { code: 2322, includes: ['RouterHref'] },
      { code: 2322, includes: ['RouterHref'] },
      { code: 2345, includes: ['RouterHref'] },
    ],
  },
  {
    name: 'deferred context selection rejects unknown key',
    baseline: 'deferred-unknown-selection.baseline.fixture.ts.txt',
    forbidden: 'deferred-unknown-selection.forbidden.fixture.ts.txt',
    expected: [{ code: 2769, includes: ["'nope'"] }],
  },
  {
    name: 'deferred child cannot read unselected context key',
    baseline: 'deferred-child-unselected-context.baseline.fixture.ts.txt',
    forbidden: 'deferred-child-unselected-context.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['device'] },
      { code: 2339, includes: ['device'] },
    ],
  },
  {
    name: 'deferred resolver API rejects unselected codec route',
    baseline: 'deferred-resolver-api-unselected-codec.baseline.fixture.ts.txt',
    forbidden:
      'deferred-resolver-api-unselected-codec.forbidden.fixture.ts.txt',
    expected: [{ code: 2769, includes: ['api: {'] }],
  },
  {
    name: 'deferred resolver sees only selected context and approved API routes',
    baseline: 'deferred-resolver-scope.baseline.fixture.ts.txt',
    forbidden: 'deferred-resolver-scope.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['device'] },
      { code: 2339, includes: ['device'] },
      { code: 2339, includes: ['getDevice'] },
    ],
  },
  {
    name: 'deferred outlet rejects strategy.static child',
    baseline: 'deferred-static-child.baseline.fixture.ts.txt',
    forbidden: 'deferred-static-child.forbidden.fixture.ts.txt',
    expected: [
      {
        code: 2322,
        includes: [
          'Error: strategy.static is not allowed below a deferred outlet',
        ],
      },
    ],
  },
  {
    name: 'RoutePageProps.getOutlet accepts mixed ordinary and deferred outlet names',
    baseline: 'mixed-outlet-names.baseline.fixture.ts.txt',
    forbidden: 'mixed-outlet-names.forbidden.fixture.ts.txt',
    expected: [
      {
        code: 2345,
        includes: ['sidebar'],
      },
    ],
  },
  {
    name: 'route identity and context results preserve owner exactness',
    baseline: 'route-identity-context-result.baseline.fixture.ts.txt',
    forbidden: 'route-identity-context-result.forbidden.fixture.ts.txt',
    expected: [
      { code: 2339, includes: ['activity'] },
      { code: 2339, includes: ['status'] },
      { code: 2741, includes: ['subject'] },
      { code: 2322, includes: ['AuthDenied'] },
      { code: 2322, includes: ['OtherError'] },
      { code: 2322, includes: ['decodeWarnings'] },
      {
        code: 2322,
        includes: ['impossibleOkParse', "type: 'Ok'", 'ContextParseError'],
      },
      {
        code: 2322,
        includes: [
          'impossibleOkValidation',
          "type: 'Ok'",
          'ContextValidationError',
        ],
      },
      { code: 2345, includes: ['routeLike'] },
      { code: 2322, includes: ['routeLike'] },
    ],
  },
  {
    name: 'EventStream client handler derives args events and completion from its route',
    baseline: 'event-stream-client-boundary.baseline.fixture.ts.txt',
    forbidden: 'event-stream-client-boundary.forbidden.fixture.ts.txt',
    expected: [
      { code: 2322, includes: ['number', 'string'] },
      { code: 2345, includes: ['missing'] },
      { code: 2345, includes: ['percent', 'string', 'number'] },
      { code: 2322, includes: ['string', 'number'] },
    ],
  },
  {
    name: 'matched deferred branch rejects incompatible execution runtime',
    baseline: 'deferred-execution-seam.baseline.fixture.ts.txt',
    forbidden: 'deferred-execution-seam.forbidden.fixture.ts.txt',
    expected: [
      { code: 2741, includes: ['incompatibleAuthority', 'getSession'] },
    ],
  },
  {
    name: 'API route maps reject duplicate (method,path) signatures',
    baseline: 'api-route-maps.baseline.fixture.ts.txt',
    forbidden: 'api-route-maps.forbidden.fixture.ts.txt',
    expected: [
      { code: 2345, includes: ['__error', 'Duplicate API route'] },
      { code: 2345, includes: ['__error', 'Duplicate API route'] },
    ],
  },
];

async function fixtureText(fileName: string) {
  const text = await readFile(join(fixturesDir, fileName), 'utf8');
  expect(text).not.toMatch(suppressionPattern);
  return text;
}

function materializedPathFor(fileName: string) {
  const sourceExtension = fileName.endsWith('.tsx.txt') ? '.tsx' : '.ts';
  const sourceBaseName = basename(fileName).replace(
    /\.fixture\.tsx?\.txt$/,
    '',
  );
  return join(fixturesDir, `materialized-${sourceBaseName}${sourceExtension}`);
}

function parseRouterTsconfig() {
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

async function removeMaterializedFixtures() {
  if (!existsSync(fixturesDir)) return;
  for (const entry of await readdir(fixturesDir)) {
    if (
      (entry.startsWith('materialized-') && /\.(ts|tsx)$/.test(entry)) ||
      entry === 'compile.tsconfig.json'
    ) {
      await rm(join(fixturesDir, entry), { force: true });
    }
  }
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

  const parsed = parseRouterTsconfig();
  const rootNames = [
    ...parsed.fileNames.filter(
      (path) => !basename(path).startsWith('materialized-'),
    ),
    materializedPath,
  ];

  // The tsrs API opens projects by tsconfig, not by root names, so the controlled file set is expressed the same way row 7 does: an
  // `extends`-based tsconfig override with an explicit `files` list, which
  // replaces (never merges with) the parent's `include`.
  const overrideTsconfigPath = join(fixturesDir, 'compile.tsconfig.json');
  await writeFile(
    overrideTsconfigPath,
    JSON.stringify(
      {
        extends: tsconfigPath,
        compilerOptions: { rootDir: routerPackageDir },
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
    diagnostic.fileName?.replace(`${routerPackageDir}/`, '') ?? '<global>';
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
    diagnostic.fileName?.replace(`${routerPackageDir}/`, '') ?? '<global>';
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

// Each test runs two real tsrs type checks of the router project.
setDefaultTimeout(15_000);

beforeAll(removeMaterializedFixtures);

afterAll(async () => {
  await removeMaterializedFixtures();
  if (process.env.PUBLIC_ROUTES_COMPILER_REPORT !== '1') return;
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

describe('public route compiler boundaries', () => {
  for (const pair of pairs) {
    test.serial(pair.name, async () => {
      const [baselineText, forbiddenText] = await Promise.all([
        fixtureText(pair.baseline),
        fixtureText(pair.forbidden),
      ]);
      expectForbiddenIsBaselinePlusAdditions(baselineText, forbiddenText);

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
    });
  }
});
