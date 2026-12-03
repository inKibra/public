import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const repoRoot = path.resolve(import.meta.dir, '../../..');
const auditScript = path.join(repoRoot, 'skills/type-system/scripts/audit.ts');

type AuditSummary = {
  filesScanned: number;
  declarationsScanned: number;
  candidates: number;
  exactShapes: number;
  fuzzyShapes: number;
  projectionCandidates: number;
  externalShadowCandidates: number;
  unionSiblingsSuppressed: number;
};

type Severity = 'high' | 'medium' | 'advisory';
type PairCandidateKind = 'exact-shape' | 'fuzzy-shape' | 'projection-candidate';
type CandidateKind = PairCandidateKind | 'external-shadow-candidate';

type DeclarationRef = {
  name: string;
  kind: string;
  file: string;
  line: number;
  packageName: string;
  exported: boolean;
};

type PairCandidate = {
  kind: PairCandidateKind;
  severity: Severity;
  score: number;
  preferredDeclaration: DeclarationRef;
  otherDeclaration: DeclarationRef;
  ownershipBasis: 'heuristic-ranking';
  sharedMembers: string[];
  differingMembers: { preferredOnly: string[]; otherOnly: string[] };
  differingSignatures: { preferredOnly: string[]; otherOnly: string[] };
  recommendation: string;
  caveat: string;
};

type ExternalShadowCandidate = {
  kind: 'external-shadow-candidate';
  severity: 'advisory';
  score: 0;
  declaration: DeclarationRef;
  localMembers: string[];
  externalPackages: [string, ...string[]];
  recommendation: string;
  caveat: string;
};

type AuditCandidate = PairCandidate | ExternalShadowCandidate;

type AuditResult = {
  version: number;
  mode: string;
  summary: AuditSummary;
  options: { threshold: number; minMembers: number; includeTests: boolean };
  candidates: AuditCandidate[];
  limitations: string[];
};

type ScannerResult = {
  exitCode: number;
  stdout: string;
  stderr: string;
};

async function runScanner(args: string[]): Promise<ScannerResult> {
  const proc = Bun.spawn(['bun', auditScript, ...args], {
    cwd: repoRoot,
    stdout: 'pipe',
    stderr: 'pipe',
  });

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);

  return { exitCode, stdout, stderr };
}

async function runAuditJson(args: string[]): Promise<AuditResult> {
  const result = await runScanner(['--json', ...args]);
  expect(result.stderr).toBe('');
  expect(result.exitCode).toBe(0);
  return parseAuditJson(result.stdout);
}

async function withPackageFixture<T>(
  files: Record<string, string>,
  run: (fixtureRoot: string) => Promise<T>,
): Promise<T> {
  const fixtureRoot = mkdtempSync(path.join(tmpdir(), 'type-system-audit-'));
  try {
    writeFile(
      fixtureRoot,
      'package.json',
      JSON.stringify({ name: '@audit-fixture/root' }, null, 2),
    );
    for (const [relativePath, contents] of Object.entries(files)) {
      writeFile(fixtureRoot, relativePath, contents);
    }
    return await run(fixtureRoot);
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true });
  }
}

function writeFile(root: string, relativePath: string, contents: string): void {
  const absolutePath = path.join(root, relativePath);
  mkdirSync(path.dirname(absolutePath), { recursive: true });
  writeFileSync(absolutePath, contents);
}

function parseAuditJson(stdout: string): AuditResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Scanner did not emit valid JSON: ${error instanceof Error ? error.message : String(error)}\n${stdout}`,
    );
  }

  const root = expectRecord(parsed, 'audit result');
  const summary = expectRecord(root.summary, 'summary');
  const options = expectRecord(root.options, 'options');
  const candidates = expectArray(root.candidates, 'candidates').map(
    parseCandidate,
  );

  return {
    version: expectNumber(root.version, 'version'),
    mode: expectString(root.mode, 'mode'),
    summary: {
      filesScanned: expectNumber(summary.filesScanned, 'summary.filesScanned'),
      declarationsScanned: expectNumber(
        summary.declarationsScanned,
        'summary.declarationsScanned',
      ),
      candidates: expectNumber(summary.candidates, 'summary.candidates'),
      exactShapes: expectNumber(summary.exactShapes, 'summary.exactShapes'),
      fuzzyShapes: expectNumber(summary.fuzzyShapes, 'summary.fuzzyShapes'),
      projectionCandidates: expectNumber(
        summary.projectionCandidates,
        'summary.projectionCandidates',
      ),
      externalShadowCandidates: expectNumber(
        summary.externalShadowCandidates,
        'summary.externalShadowCandidates',
      ),
      unionSiblingsSuppressed: expectNumber(
        summary.unionSiblingsSuppressed,
        'summary.unionSiblingsSuppressed',
      ),
    },
    options: {
      threshold: expectNumber(options.threshold, 'options.threshold'),
      minMembers: expectNumber(options.minMembers, 'options.minMembers'),
      includeTests: expectBoolean(options.includeTests, 'options.includeTests'),
    },
    candidates,
    limitations: expectStringArray(root.limitations, 'limitations'),
  };
}

function parseCandidate(value: unknown): AuditCandidate {
  const candidate = expectRecord(value, 'candidate');
  const kind = parseCandidateKind(candidate.kind, 'candidate.kind');

  if (kind === 'external-shadow-candidate')
    return parseExternalCandidate(candidate);
  return parsePairCandidate(candidate, kind);
}

function parsePairCandidate(
  candidate: Record<string, unknown>,
  kind: PairCandidateKind,
): PairCandidate {
  expectAbsent(candidate, 'source', 'candidate');
  expectAbsent(candidate, 'shadow', 'candidate');
  expectAbsent(candidate, 'declaration', 'candidate');
  expectAbsent(candidate, 'localMembers', 'candidate');
  expectAbsent(candidate, 'externalPackages', 'candidate');

  return {
    kind,
    severity: parseSeverity(candidate.severity, 'candidate.severity'),
    score: expectNumber(candidate.score, 'candidate.score'),
    preferredDeclaration: parseShape(
      candidate.preferredDeclaration,
      'candidate.preferredDeclaration',
    ),
    otherDeclaration: parseShape(
      candidate.otherDeclaration,
      'candidate.otherDeclaration',
    ),
    ownershipBasis: expectLiteral(
      candidate.ownershipBasis,
      'candidate.ownershipBasis',
      'heuristic-ranking',
    ),
    sharedMembers: expectStringArray(
      candidate.sharedMembers,
      'candidate.sharedMembers',
    ),
    differingMembers: parseDiffering(
      candidate.differingMembers,
      'candidate.differingMembers',
    ),
    differingSignatures: parseDiffering(
      candidate.differingSignatures,
      'candidate.differingSignatures',
    ),
    recommendation: expectString(
      candidate.recommendation,
      'candidate.recommendation',
    ),
    caveat: expectString(candidate.caveat, 'candidate.caveat'),
  };
}

function parseExternalCandidate(
  candidate: Record<string, unknown>,
): ExternalShadowCandidate {
  expectAbsent(candidate, 'source', 'candidate');
  expectAbsent(candidate, 'shadow', 'candidate');
  expectAbsent(candidate, 'preferredDeclaration', 'candidate');
  expectAbsent(candidate, 'otherDeclaration', 'candidate');
  expectAbsent(candidate, 'ownershipBasis', 'candidate');
  expectAbsent(candidate, 'sharedMembers', 'candidate');
  expectAbsent(candidate, 'differingMembers', 'candidate');
  expectAbsent(candidate, 'differingSignatures', 'candidate');

  const score = expectNumber(candidate.score, 'candidate.score');
  if (score !== 0)
    throw new Error(
      'Expected candidate.score to be 0 for external-shadow-candidate',
    );

  return {
    kind: 'external-shadow-candidate',
    severity: expectLiteral(
      candidate.severity,
      'candidate.severity',
      'advisory',
    ),
    score,
    declaration: parseShape(candidate.declaration, 'candidate.declaration'),
    localMembers: expectStringArray(
      candidate.localMembers,
      'candidate.localMembers',
    ),
    externalPackages: expectNonEmptyStringArray(
      candidate.externalPackages,
      'candidate.externalPackages',
    ),
    recommendation: expectString(
      candidate.recommendation,
      'candidate.recommendation',
    ),
    caveat: expectString(candidate.caveat, 'candidate.caveat'),
  };
}

function parseDiffering(
  value: unknown,
  label: string,
): PairCandidate['differingMembers'] {
  const differing = expectRecord(value, label);
  return {
    preferredOnly: expectStringArray(
      differing.preferredOnly,
      `${label}.preferredOnly`,
    ),
    otherOnly: expectStringArray(differing.otherOnly, `${label}.otherOnly`),
  };
}

function parseShape(value: unknown, label: string): DeclarationRef {
  const shape = expectRecord(value, label);
  return {
    name: expectString(shape.name, `${label}.name`),
    kind: expectString(shape.kind, `${label}.kind`),
    file: expectString(shape.file, `${label}.file`),
    line: expectNumber(shape.line, `${label}.line`),
    packageName: expectString(shape.packageName, `${label}.packageName`),
    exported: expectBoolean(shape.exported, `${label}.exported`),
  };
}

function parseCandidateKind(value: unknown, label: string): CandidateKind {
  const kind = expectString(value, label);
  switch (kind) {
    case 'exact-shape':
    case 'fuzzy-shape':
    case 'projection-candidate':
    case 'external-shadow-candidate':
      return kind;
    default:
      throw new Error(`Expected ${label} to be a known candidate kind`);
  }
}

function parseSeverity(value: unknown, label: string): Severity {
  const severity = expectString(value, label);
  switch (severity) {
    case 'high':
    case 'medium':
    case 'advisory':
      return severity;
    default:
      throw new Error(`Expected ${label} to be a known severity`);
  }
}

function expectLiteral<T extends string>(
  value: unknown,
  label: string,
  expected: T,
): T {
  const actual = expectString(value, label);
  if (actual !== expected)
    throw new Error(`Expected ${label} to be ${expected}`);
  return expected;
}

function expectAbsent(
  record: Record<string, unknown>,
  key: string,
  label: string,
): void {
  if (record[key] !== undefined)
    throw new Error(`Expected ${label}.${key} to be absent`);
}

function expectRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an object`);
  }
  return value as Record<string, unknown>;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value))
    throw new Error(`Expected ${label} to be an array`);
  return value;
}

function expectStringArray(value: unknown, label: string): string[] {
  const strings: string[] = [];
  for (const [index, item] of expectArray(value, label).entries()) {
    if (typeof item !== 'string')
      throw new Error(`Expected ${label}[${index}] to be a string`);
    strings.push(item);
  }
  return strings;
}

function expectNonEmptyStringArray(
  value: unknown,
  label: string,
): [string, ...string[]] {
  const values = expectStringArray(value, label);
  const first = values[0];
  if (first === undefined) throw new Error(`Expected ${label} to be non-empty`);
  return [first, ...values.slice(1)];
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string')
    throw new Error(`Expected ${label} to be a string`);
  return value;
}

function expectNumber(value: unknown, label: string): number {
  if (typeof value !== 'number')
    throw new Error(`Expected ${label} to be a number`);
  return value;
}

function expectBoolean(value: unknown, label: string): boolean {
  if (typeof value !== 'boolean')
    throw new Error(`Expected ${label} to be a boolean`);
  return value;
}

function expectOnlyCandidate(report: AuditResult): AuditCandidate {
  expect(report.candidates).toHaveLength(1);
  const candidate = report.candidates[0];
  if (!candidate) throw new Error('Expected one audit candidate');
  return candidate;
}

function expectOnlyPairCandidate(
  report: AuditResult,
  kind: PairCandidateKind,
): PairCandidate {
  const candidate = expectOnlyCandidate(report);
  if (candidate.kind === 'external-shadow-candidate') {
    throw new Error(`Expected ${kind}, received external-shadow-candidate`);
  }
  expect(candidate.kind).toBe(kind);
  return candidate;
}

function expectOnlyExternalCandidate(
  report: AuditResult,
): ExternalShadowCandidate {
  const candidate = expectOnlyCandidate(report);
  if (candidate.kind !== 'external-shadow-candidate') {
    throw new Error(
      `Expected external-shadow-candidate, received ${candidate.kind}`,
    );
  }
  return candidate;
}

describe('type-system audit CLI', () => {
  test('reports exact same-package duplicates even when members are reordered', async () => {
    await withPackageFixture(
      {
        'src/types.ts': `
          export interface CanonicalOrder {
            id: string;
            totalCents: number;
            currency: string;
          }
        `,
        'src/feature.ts': `
          export type CheckoutOrder = {
            currency: string;
            id: string;
            totalCents: number;
          };
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          filesScanned: 2,
          declarationsScanned: 2,
          candidates: 1,
          exactShapes: 1,
          fuzzyShapes: 0,
          projectionCandidates: 0,
          externalShadowCandidates: 0,
        });
        const candidate = expectOnlyPairCandidate(report, 'exact-shape');
        expect(candidate).toMatchObject({
          kind: 'exact-shape',
          severity: 'medium',
          score: 1,
          preferredDeclaration: {
            name: 'CanonicalOrder',
            packageName: '@audit-fixture/root',
          },
          otherDeclaration: {
            name: 'CheckoutOrder',
            packageName: '@audit-fixture/root',
          },
          ownershipBasis: 'heuristic-ranking',
          sharedMembers: ['currency', 'id', 'totalCents'],
          differingMembers: { preferredOnly: [], otherOnly: [] },
          differingSignatures: { preferredOnly: [], otherOnly: [] },
        });
      },
    );
  });

  test('reports fuzzy duplicates when member names match but optionality and type shapes diverge', async () => {
    await withPackageFixture(
      {
        'src/profile.ts': `
          export interface CanonicalProfile {
            id: string;
            email: string;
            displayName?: string;
            tags: string[];
          }

          export interface LocalProfileDraft {
            id: string;
            email: string;
            displayName: string;
            tags: readonly string[];
          }
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          exactShapes: 0,
          fuzzyShapes: 1,
          projectionCandidates: 0,
        });
        const candidate = expectOnlyPairCandidate(report, 'fuzzy-shape');
        expect(candidate).toMatchObject({
          kind: 'fuzzy-shape',
          severity: 'advisory',
          preferredDeclaration: { name: 'CanonicalProfile' },
          otherDeclaration: { name: 'LocalProfileDraft' },
          sharedMembers: ['displayName', 'email', 'id', 'tags'],
          differingMembers: { preferredOnly: [], otherOnly: [] },
          differingSignatures: {
            preferredOnly: [
              'property:displayName:optional:mutable:string',
              'property:tags:required:mutable:string[]',
            ],
            otherOnly: [
              'property:displayName:required:mutable:string',
              'property:tags:required:mutable:readonly string[]',
            ],
          },
        });
      },
    );
  });

  test('classifies a proper 3-of-8 signature subset as a projection candidate below the fuzzy threshold', async () => {
    await withPackageFixture(
      {
        'src/project.ts': `
          export interface ProjectRecord {
            id: string;
            title: string;
            ownerId: string;
            createdAt: string;
            updatedAt: string;
            archived: boolean;
            version: number;
            visibility: 'private' | 'team' | 'public';
          }

          export interface ProjectCard {
            id: string;
            title: string;
            ownerId: string;
          }
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          exactShapes: 0,
          fuzzyShapes: 0,
          projectionCandidates: 1,
        });
        const candidate = expectOnlyPairCandidate(
          report,
          'projection-candidate',
        );
        expect(candidate.score).toBe(0.375);
        expect(candidate.score).toBeLessThan(0.82);
        expect(candidate).toMatchObject({
          kind: 'projection-candidate',
          preferredDeclaration: { name: 'ProjectRecord' },
          otherDeclaration: { name: 'ProjectCard' },
          sharedMembers: ['id', 'ownerId', 'title'],
          differingMembers: {
            preferredOnly: [
              'archived',
              'createdAt',
              'updatedAt',
              'version',
              'visibility',
            ],
            otherOnly: [],
          },
          differingSignatures: {
            preferredOnly: [
              'property:archived:required:mutable:boolean',
              'property:createdAt:required:mutable:string',
              'property:updatedAt:required:mutable:string',
              'property:version:required:mutable:number',
              "property:visibility:required:mutable:'private' | 'team' | 'public'",
            ],
            otherOnly: [],
          },
        });
      },
    );
  });

  test('suppresses duplicates that are explicitly connected or annotated as intentional boundaries', async () => {
    await withPackageFixture(
      {
        'src/connected.ts': `
          export interface CanonicalUser {
            id: string;
            email: string;
            displayName: string;
          }

          export interface UserView extends Pick<CanonicalUser, 'id' | 'email' | 'displayName'> {
            id: string;
            email: string;
            displayName: string;
          }
        `,
        'src/boundary.ts': `
          export interface VendorWebhookPayload {
            id: string;
            event: string;
            receivedAt: string;
          }

          /** @type-connectedness intentional-boundary validated copy of a third-party payload */
          export interface InternalWebhookPayload {
            id: string;
            event: string;
            receivedAt: string;
          }
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          filesScanned: 2,
          declarationsScanned: 4,
          candidates: 0,
          exactShapes: 0,
          fuzzyShapes: 0,
          projectionCandidates: 0,
          externalShadowCandidates: 0,
        });
        expect(report.candidates).toEqual([]);
      },
    );
  });

  test('reports external shadows only when declaration and package names share non-generic tokens', async () => {
    await withPackageFixture(
      {
        'src/external.ts': `
          import type { RequestOptions } from '@acme/client';
          import type { ReactNode } from 'react';
          import type { Stripe } from 'stripe';

          export interface StripePaymentRequest {
            id: string;
            amount: number;
            currency: string;
          }

          export interface ApiRequest {
            id: string;
            method: string;
            url: string;
          }
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          externalShadowCandidates: 1,
          exactShapes: 0,
          fuzzyShapes: 0,
          projectionCandidates: 0,
        });
        const candidate = expectOnlyExternalCandidate(report);
        expect(candidate).toMatchObject({
          kind: 'external-shadow-candidate',
          severity: 'advisory',
          score: 0,
          declaration: { name: 'StripePaymentRequest' },
          localMembers: ['amount', 'currency', 'id'],
          externalPackages: ['stripe'],
        });
        expect(candidate.declaration.name).not.toBe('ApiRequest');
      },
    );
  });

  test('excludes test fixture and vendor directories by default while vendor stays excluded with include-tests', async () => {
    await withPackageFixture(
      {
        'src/production.ts': `
          export interface ProductionOnly {
            productionId: string;
            stage: 'draft' | 'published';
            revision: number;
          }
        `,
        'tests/example.ts': `
          export interface TestPayload {
            id: string;
            status: string;
            updatedAt: string;
          }
        `,
        '__fixtures__/example.ts': `
          export interface FixturePayload {
            updatedAt: string;
            id: string;
            status: string;
          }
        `,
        'vendor/example.ts': `
          export interface VendorPayload {
            id: string;
            status: string;
            updatedAt: string;
          }
        `,
      },
      async (fixtureRoot) => {
        const defaultReport = await runAuditJson([fixtureRoot]);
        expect(defaultReport.summary).toMatchObject({
          filesScanned: 1,
          declarationsScanned: 1,
          candidates: 0,
        });
        expect(defaultReport.candidates).toEqual([]);

        const includeTestsReport = await runAuditJson([
          '--include-tests',
          fixtureRoot,
        ]);
        expect(includeTestsReport.options.includeTests).toBe(true);
        expect(includeTestsReport.summary).toMatchObject({
          filesScanned: 3,
          declarationsScanned: 3,
          candidates: 1,
          exactShapes: 1,
        });
        const candidate = expectOnlyPairCandidate(
          includeTestsReport,
          'exact-shape',
        );
        const candidateFiles = [
          candidate.preferredDeclaration.file,
          candidate.otherDeclaration.file,
        ];
        expect(candidateFiles.some((file) => file.includes('/tests/'))).toBe(
          true,
        );
        expect(
          candidateFiles.some((file) => file.includes('/__fixtures__/')),
        ).toBe(true);
        expect(candidateFiles.some((file) => file.includes('/vendor/'))).toBe(
          false,
        );
        expect(candidate.sharedMembers).toEqual(['id', 'status', 'updatedAt']);
      },
    );
  });

  test('suppresses direct union arms while reporting the same shapes without a union', async () => {
    await withPackageFixture(
      {
        'src/union.ts': `
          export type A = {
            id: string;
            status: 'active';
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: 'inactive';
            updatedAt: string;
          };

          export type U = A | B;
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 0,
          unionSiblingsSuppressed: 1,
        });
        expect(report.candidates).toEqual([]);
      },
    );

    await withPackageFixture(
      {
        'src/no-union.ts': `
          export type A = {
            id: string;
            status: 'active';
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: 'inactive';
            updatedAt: string;
          };
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          fuzzyShapes: 1,
          unionSiblingsSuppressed: 0,
        });
        expectOnlyPairCandidate(report, 'fuzzy-shape');
      },
    );
  });

  test('suppresses near-identical declarations through nested union alias closure', async () => {
    await withPackageFixture(
      {
        'src/nested-union.ts': `
          export type A = {
            id: string;
            status: 'a';
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: 'b';
            updatedAt: string;
          };

          export type C = {
            id: string;
            status: 'c';
            updatedAt: string;
          };

          export type Inner = A | B;
          export type Outer = C | Inner;
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 0,
          unionSiblingsSuppressed: 3,
        });
        expect(report.candidates).toEqual([]);
      },
    );
  });

  test('suppresses references carried by inline union literal arm payloads', async () => {
    await withPackageFixture(
      {
        'src/inline-union.ts': `
          export type A = {
            id: string;
            status: 'active';
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: 'inactive';
            updatedAt: string;
          };

          export type Lifecycle =
            | { status: 'x'; payload: A }
            | { status: 'y'; payload: B };
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 0,
          unionSiblingsSuppressed: 1,
        });
        expect(report.candidates).toEqual([]);
      },
    );
  });

  test('does not suppress declarations connected only by an intersection', async () => {
    await withPackageFixture(
      {
        'src/intersection.ts': `
          export type A = {
            id: string;
            status: 'active';
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: 'inactive';
            updatedAt: string;
          };

          export type X = A & B;
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          fuzzyShapes: 1,
          unionSiblingsSuppressed: 0,
        });
        expectOnlyPairCandidate(report, 'fuzzy-shape');
      },
    );
  });

  test('does not suppress a pair whose declarations are in different files', async () => {
    await withPackageFixture(
      {
        'src/first.ts': `
          export type A = {
            id: string;
            status: 'active';
            updatedAt: string;
          };

          export type U = A | B;
        `,
        'src/second.ts': `
          export type B = {
            id: string;
            status: 'inactive';
            updatedAt: string;
          };
        `,
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report.summary).toMatchObject({
          candidates: 1,
          fuzzyShapes: 1,
          unionSiblingsSuppressed: 0,
        });
        expectOnlyPairCandidate(report, 'fuzzy-shape');
      },
    );
  });

  test('reports the exact suppression count in JSON and text output', async () => {
    await withPackageFixture(
      {
        'src/variants.ts': `
          export type A = {
            id: string;
            status: string;
            updatedAt: string;
          };

          export type B = {
            id: string;
            status: string;
            updatedAt: string;
          };

          export type C = {
            code: string;
            kind: string;
            revision: number;
          };

          export type D = {
            code: string;
            kind: string;
            revision: number;
          };

          export type First = A | B;
          export type Second = C | D;
        `,
      },
      async (fixtureRoot) => {
        const jsonReport = await runAuditJson([fixtureRoot]);
        expect(jsonReport.summary).toMatchObject({
          candidates: 0,
          unionSiblingsSuppressed: 2,
        });

        const textResult = await runScanner([fixtureRoot]);
        expect(textResult.exitCode).toBe(0);
        expect(textResult.stderr).toBe('');
        expect(textResult.stdout).toContain('union siblings suppressed: 2');
      },
    );
  });

  test('exits non-zero and writes usage to stderr for invalid options', async () => {
    await withPackageFixture(
      {
        'src/empty.ts': 'export const value = 1;\n',
      },
      async (fixtureRoot) => {
        const result = await runScanner([
          '--json',
          '--threshold=2',
          fixtureRoot,
        ]);

        expect(result.exitCode).toBe(2);
        expect(result.stdout).toBe('');
        expect(result.stderr).toContain(
          'type-system audit: --threshold must be between 0 and 1',
        );
        expect(result.stderr).toContain(
          'bun skills/type-system/scripts/audit.ts [paths...] [options]',
        );
      },
    );
  });

  test('emits stable JSON report metadata and summary fields', async () => {
    await withPackageFixture(
      {
        'src/empty.ts': 'export const value = 1;\n',
      },
      async (fixtureRoot) => {
        const report = await runAuditJson([fixtureRoot]);

        expect(report).toMatchObject({
          version: 1,
          mode: 'advisory',
          summary: {
            filesScanned: 1,
            declarationsScanned: 0,
            candidates: 0,
            exactShapes: 0,
            fuzzyShapes: 0,
            projectionCandidates: 0,
            externalShadowCandidates: 0,
          },
          candidates: [],
        });
        expect(report.limitations.length).toBeGreaterThan(0);
      },
    );
  });
});
