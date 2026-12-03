#!/usr/bin/env bun

import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
} from 'node:fs';
import path from 'node:path';
import {
  createSourceFileScope,
  ts,
} from '../../../packages/inkibra/build-pack/tsrs-syntax';

// Parsed files live for the whole run; the tsrs process ends with it.
const parsedFiles = createSourceFileScope();

type Severity = 'high' | 'medium' | 'advisory';
type PairCandidateKind = 'exact-shape' | 'fuzzy-shape' | 'projection-candidate';
type CandidateKind = PairCandidateKind | 'external-shadow-candidate';

type Options = {
  paths: string[];
  threshold: number;
  minMembers: number;
  includeTests: boolean;
  json: boolean;
};

type MemberShape = {
  name: string;
  key: string;
};

type PackageOwner = {
  name: string;
  root: string;
};

type DeclarationShape = {
  name: string;
  kind: 'interface' | 'type';
  file: string;
  line: number;
  exported: boolean;
  owner: PackageOwner;
  memberNames: string[];
  memberKeys: string[];
  derivations: string[];
  externalImports: string[];
  intentionallyDisconnected: boolean;
};

type DeclarationRef = {
  name: DeclarationShape['name'];
  kind: DeclarationShape['kind'];
  file: DeclarationShape['file'];
  line: DeclarationShape['line'];
  packageName: PackageOwner['name'];
  exported: DeclarationShape['exported'];
};

type PairCandidate = {
  kind: PairCandidateKind;
  severity: Severity;
  score: number;
  preferredDeclaration: DeclarationRef;
  otherDeclaration: DeclarationRef;
  ownershipBasis: 'heuristic-ranking';
  sharedMembers: string[];
  differingMembers: {
    preferredOnly: string[];
    otherOnly: string[];
  };
  differingSignatures: {
    preferredOnly: string[];
    otherOnly: string[];
  };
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

type Candidate = PairCandidate | ExternalShadowCandidate;

type UnionSiblingIndex = Map<DeclarationShape['file'], Set<string>[]>;

type CollectedDeclarations = {
  declarations: DeclarationShape[];
  unionSiblings: UnionSiblingIndex;
};

type AuditResult = {
  version: 1;
  mode: 'advisory';
  summary: {
    filesScanned: number;
    declarationsScanned: number;
    candidates: number;
    exactShapes: number;
    fuzzyShapes: number;
    projectionCandidates: number;
    externalShadowCandidates: number;
    unionSiblingsSuppressed: number;
  };
  options: Pick<Options, 'threshold' | 'minMembers' | 'includeTests'>;
  candidates: Candidate[];
  limitations: string[];
};

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const ALWAYS_EXCLUDED_DIRECTORY_NAMES = new Set([
  '.git',
  '.nx',
  '.turbo',
  '.next',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'generated',
  '__generated__',
  'vendor',
]);
const TEST_DIRECTORY_NAMES = new Set([
  '__fixtures__',
  '__tests__',
  'fixture',
  'fixtures',
  'test',
  'testdata',
  'tests',
]);
const EXTERNAL_SHADOW_NAME =
  /(Client|Config|Event|Module|Options|Payload|Request|Response|Result|Sdk|Session)$/;
const MAX_MEMBER_BUCKET = 200;

function usage(): string {
  return `Usage:
  bun skills/type-system/scripts/audit.ts [paths...] [options]

Options:
  --threshold <0..1>   Fuzzy match threshold (default: 0.82)
  --min-members <n>    Minimum members per declaration (default: 3)
  --include-tests      Include tests and fixtures
  --json               Emit JSON
  --help               Show this help

This is a report-only hint. Findings do not change the exit code.`;
}

function parseNumberFlag(
  args: string[],
  index: number,
  flag: string,
): { value: number; nextIndex: number } {
  const inlinePrefix = `${flag}=`;
  const arg = args[index];
  const raw = arg?.startsWith(inlinePrefix)
    ? arg.slice(inlinePrefix.length)
    : args[index + 1];
  const nextIndex = arg?.startsWith(inlinePrefix) ? index : index + 1;
  const value = Number(raw);
  if (!Number.isFinite(value)) {
    throw new Error(`${flag} requires a finite number`);
  }
  return { value, nextIndex };
}

function parseOptions(args: string[]): Options {
  const options: Options = {
    paths: [],
    threshold: 0.82,
    minMembers: 3,
    includeTests: false,
    json: false,
  };

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (!arg) continue;
    if (arg === '--help') {
      console.log(usage());
      process.exit(0);
    }
    if (arg === '--json') {
      options.json = true;
      continue;
    }
    if (arg === '--include-tests') {
      options.includeTests = true;
      continue;
    }
    if (arg === '--threshold' || arg.startsWith('--threshold=')) {
      const parsed = parseNumberFlag(args, index, '--threshold');
      options.threshold = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (arg === '--min-members' || arg.startsWith('--min-members=')) {
      const parsed = parseNumberFlag(args, index, '--min-members');
      options.minMembers = parsed.value;
      index = parsed.nextIndex;
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    }
    options.paths.push(arg);
  }

  if (options.paths.length === 0) options.paths.push('.');
  if (options.threshold < 0 || options.threshold > 1) {
    throw new Error('--threshold must be between 0 and 1');
  }
  if (!Number.isInteger(options.minMembers) || options.minMembers < 1) {
    throw new Error('--min-members must be a positive integer');
  }
  return options;
}

function isTestOrFixture(file: string): boolean {
  const normalized = file.split(path.sep).join('/');
  return (
    /\.(test|spec)\.[cm]?tsx?$/.test(normalized) ||
    /\/(?:__fixtures__|__tests__|fixture|fixtures|test|testdata|tests)\//.test(
      `/${normalized}`,
    )
  );
}

function isGeneratedFile(file: string): boolean {
  const base = path.basename(file);
  return (
    base.endsWith('.d.ts') ||
    /(?:^|\.)generated\.[cm]?tsx?$/.test(base) ||
    /(?:^|\.)gen\.[cm]?tsx?$/.test(base)
  );
}

function collectSourceFiles(inputs: string[], includeTests: boolean): string[] {
  const files = new Set<string>();
  const visitedDirectories = new Set<string>();

  const visit = (input: string): void => {
    const absolute = path.resolve(input);
    if (!existsSync(absolute)) throw new Error(`Path does not exist: ${input}`);
    const stat = lstatSync(absolute);
    if (stat.isSymbolicLink()) return;
    if (stat.isDirectory()) {
      const real = realpathSync(absolute);
      if (visitedDirectories.has(real)) return;
      visitedDirectories.add(real);
      const directoryName = path.basename(absolute);
      if (ALWAYS_EXCLUDED_DIRECTORY_NAMES.has(directoryName)) return;
      if (!includeTests && TEST_DIRECTORY_NAMES.has(directoryName)) return;
      for (const entry of readdirSync(absolute, { withFileTypes: true })) {
        if (entry.isSymbolicLink()) continue;
        if (
          entry.isDirectory() &&
          ALWAYS_EXCLUDED_DIRECTORY_NAMES.has(entry.name)
        )
          continue;
        if (
          !includeTests &&
          entry.isDirectory() &&
          TEST_DIRECTORY_NAMES.has(entry.name)
        )
          continue;
        visit(path.join(absolute, entry.name));
      }
      return;
    }
    if (!stat.isFile()) return;
    if (!SOURCE_EXTENSIONS.has(path.extname(absolute))) return;
    if (isGeneratedFile(absolute)) return;
    if (!includeTests && isTestOrFixture(absolute)) return;
    files.add(absolute);
  };

  for (const input of inputs) visit(input);
  return [...files].sort();
}

const packageCache = new Map<string, PackageOwner>();

function findPackageOwner(file: string): PackageOwner {
  let directory = path.dirname(file);
  const visited: string[] = [];
  while (true) {
    const cached = packageCache.get(directory);
    if (cached) {
      for (const item of visited) packageCache.set(item, cached);
      return cached;
    }
    visited.push(directory);
    const packageFile = path.join(directory, 'package.json');
    if (existsSync(packageFile)) {
      let name = path.basename(directory);
      try {
        const parsed = JSON.parse(readFileSync(packageFile, 'utf8')) as {
          name?: unknown;
        };
        if (typeof parsed.name === 'string') name = parsed.name;
      } catch {
        // The scanner still reports source candidates when package metadata is malformed.
      }
      const owner = { name, root: directory };
      for (const item of visited) packageCache.set(item, owner);
      return owner;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      const owner = { name: '(unowned)', root: directory };
      for (const item of visited) packageCache.set(item, owner);
      return owner;
    }
    directory = parent;
  }
}

function normalizeText(text: string): string {
  return text
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function hasModifier(
  node: ts.Node & { modifiers?: ts.NodeArray<ts.ModifierLike> },
  kind: ts.SyntaxKind,
): boolean {
  return node.modifiers?.some((modifier) => modifier.kind === kind) ?? false;
}

function parameterKey(
  parameter: ts.ParameterDeclaration,
  sourceFile: ts.SourceFile,
): string {
  const rest = parameter.dotDotDotToken ? 'rest' : 'value';
  const optional =
    parameter.questionToken || parameter.initializer ? 'optional' : 'required';
  const type = normalizeText(parameter.type?.getText(sourceFile) ?? 'unknown');
  return `${rest}:${optional}:${type}`;
}

function memberShape(
  member: ts.TypeElement,
  sourceFile: ts.SourceFile,
): MemberShape {
  if (ts.isPropertySignatureDeclaration(member)) {
    const name = normalizeText(member.name.getText(sourceFile));
    // TypeScript 7 marks `name?:` with the member's postfix token.
    const optional =
      member.postfixToken?.kind === ts.SyntaxKind.QuestionToken
        ? 'optional'
        : 'required';
    const readonly = hasModifier(member, ts.SyntaxKind.ReadonlyKeyword)
      ? 'readonly'
      : 'mutable';
    const type = normalizeText(member.type?.getText(sourceFile) ?? 'unknown');
    return { name, key: `property:${name}:${optional}:${readonly}:${type}` };
  }
  if (ts.isMethodSignatureDeclaration(member)) {
    const name = normalizeText(member.name.getText(sourceFile));
    // TypeScript 7 marks `name?:` with the member's postfix token.
    const optional =
      member.postfixToken?.kind === ts.SyntaxKind.QuestionToken
        ? 'optional'
        : 'required';
    const parameters = member.parameters
      .map((parameter) => parameterKey(parameter, sourceFile))
      .join(',');
    const result = normalizeText(member.type?.getText(sourceFile) ?? 'void');
    return {
      name,
      key: `method:${name}:${optional}:generics=${member.typeParameters?.length ?? 0}:(${parameters}):${result}`,
    };
  }
  if (ts.isCallSignatureDeclaration(member)) {
    const parameters = member.parameters
      .map((parameter) => parameterKey(parameter, sourceFile))
      .join(',');
    const result = normalizeText(member.type?.getText(sourceFile) ?? 'void');
    return {
      name: '[[call]]',
      key: `call:generics=${member.typeParameters?.length ?? 0}:(${parameters}):${result}`,
    };
  }
  if (ts.isConstructSignatureDeclaration(member)) {
    const parameters = member.parameters
      .map((parameter) => parameterKey(parameter, sourceFile))
      .join(',');
    const result = normalizeText(member.type?.getText(sourceFile) ?? 'unknown');
    return {
      name: '[[construct]]',
      key: `construct:generics=${member.typeParameters?.length ?? 0}:(${parameters}):${result}`,
    };
  }
  if (ts.isIndexSignatureDeclaration(member)) {
    const parameters = member.parameters
      .map((parameter) => parameterKey(parameter, sourceFile))
      .join(',');
    const result = normalizeText(member.type?.getText(sourceFile) ?? 'unknown');
    return {
      name: `[[index:${parameters}]]`,
      key: `index:${hasModifier(member, ts.SyntaxKind.ReadonlyKeyword) ? 'readonly' : 'mutable'}:${parameters}:${result}`,
    };
  }
  const text = normalizeText(member.getText(sourceFile));
  return { name: `[[${ts.SyntaxKind[member.kind]}]]`, key: `other:${text}` };
}

function collectDerivations(
  node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration,
  sourceFile: ts.SourceFile,
): string[] {
  if (!ts.isInterfaceDeclaration(node)) return [];
  const derivations = new Set<string>();
  const visit = (current: ts.Node): void => {
    if (ts.isTypeReferenceNode(current)) {
      derivations.add(current.typeName.getText(sourceFile));
    } else if (ts.isExpressionWithTypeArguments(current)) {
      derivations.add(current.expression.getText(sourceFile));
    }
    current.forEachChild(visit);
  };
  for (const clause of node.heritageClauses ?? []) {
    for (const heritageType of clause.types) visit(heritageType);
  }
  return [...derivations].sort();
}

function normalizeExternalPackage(specifier: string): string {
  const segments = specifier.split('/');
  return specifier.startsWith('@')
    ? segments.slice(0, 2).join('/')
    : (segments[0] ?? specifier);
}

const GENERIC_EXTERNAL_TYPE_TOKENS = new Set([
  'client',
  'config',
  'create',
  'event',
  'get',
  'input',
  'module',
  'options',
  'output',
  'payload',
  'plugin',
  'request',
  'response',
  'result',
  'sdk',
  'session',
  'set',
  'transform',
]);

function words(value: string): string[] {
  return value
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+/)
    .map((word) => word.toLowerCase())
    .filter(
      (word) => word.length >= 3 && !GENERIC_EXTERNAL_TYPE_TOKENS.has(word),
    );
}

function relatedExternalPackages(declaration: DeclarationShape): string[] {
  const nameTokens = new Set(words(declaration.name));
  const compactName = declaration.name.toLowerCase();
  return declaration.externalImports.filter((packageName) => {
    const packageTokens = words(packageName);
    return packageTokens.some(
      (token) =>
        nameTokens.has(token) ||
        (token.length >= 4 && compactName.includes(token)),
    );
  });
}

function collectExternalImports(sourceFile: ts.SourceFile): string[] {
  const imports = new Set<string>();
  const record = (value: string): void => {
    if (
      !value.startsWith('.') &&
      !value.startsWith('/') &&
      !value.startsWith('node:')
    ) {
      imports.add(normalizeExternalPackage(value));
    }
  };
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      record(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1
    ) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteral(argument)) record(argument.text);
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      record(node.argument.literal.text);
    }
    node.forEachChild(visit);
  };
  visit(sourceFile);
  return [...imports].sort();
}

function collectDeclarations(
  files: string[],
  minMembers: number,
): CollectedDeclarations {
  const declarations: DeclarationShape[] = [];
  const unionSiblings: UnionSiblingIndex = new Map();
  for (const absoluteFile of files) {
    const fileAliasGroups = new Map<string, Set<string>>();
    const sourceText = readFileSync(absoluteFile, 'utf8');
    const sourceFile = parsedFiles.parse(absoluteFile, sourceText);
    const externalImports = collectExternalImports(sourceFile);
    const owner = findPackageOwner(absoluteFile);
    const relativeFile = path
      .relative(process.cwd(), absoluteFile)
      .split(path.sep)
      .join('/');

    const visit = (node: ts.Node): void => {
      let declarationNode:
        ts.InterfaceDeclaration | ts.TypeAliasDeclaration | undefined;
      let name: string | undefined;
      let kind: DeclarationShape['kind'] | undefined;
      let members: ts.NodeArray<ts.TypeElement> | undefined;
      let exported = false;

      if (ts.isInterfaceDeclaration(node)) {
        declarationNode = node;
        name = node.name.text;
        kind = 'interface';
        members = node.members;
        exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      } else if (
        ts.isTypeAliasDeclaration(node) &&
        ts.isTypeLiteralNode(node.type)
      ) {
        declarationNode = node;
        name = node.name.text;
        kind = 'type';
        members = node.type.members;
        exported = hasModifier(node, ts.SyntaxKind.ExportKeyword);
      }

      if (
        declarationNode &&
        name &&
        kind &&
        members &&
        members.length >= minMembers
      ) {
        const shapes = members.map((member) => memberShape(member, sourceFile));
        const location = sourceFile.getLineAndCharacterOfPosition(
          node.getStart(sourceFile),
        );
        const fullText = node.getFullText(sourceFile);
        declarations.push({
          name,
          kind,
          file: relativeFile,
          line: location.line + 1,
          exported,
          owner,
          memberNames: [...new Set(shapes.map((shape) => shape.name))].sort(),
          memberKeys: [...new Set(shapes.map((shape) => shape.key))].sort(),
          derivations: collectDerivations(declarationNode, sourceFile),
          externalImports,
          intentionallyDisconnected:
            /@type-connectedness\s+intentional-boundary\b/.test(fullText),
        });
      }
      if (ts.isTypeAliasDeclaration(node)) {
        const aliasType = ts.isParenthesizedTypeNode(node.type)
          ? node.type.type
          : node.type;
        if (ts.isUnionTypeNode(aliasType)) {
          const constituentNames = new Set(
            aliasType.types.flatMap(unionArmMemberNames),
          );
          if (constituentNames.size >= 2) {
            fileAliasGroups.set(node.name.text, constituentNames);
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    const closedGroups = closeUnionGroups(fileAliasGroups);
    if (closedGroups.length > 0) {
      unionSiblings.set(relativeFile, closedGroups);
    }
  }
  return { declarations, unionSiblings };
}

function setIntersection(left: string[], right: string[]): string[] {
  const rightSet = new Set(right);
  return left.filter((value) => rightSet.has(value));
}

function setDifference(left: string[], right: string[]): string[] {
  const rightSet = new Set(right);
  return left.filter((value) => !rightSet.has(value));
}

function jaccard(left: string[], right: string[]): number {
  const intersection = setIntersection(left, right).length;
  const union = new Set([...left, ...right]).size;
  return union === 0 ? 1 : intersection / union;
}

function derivesFromName(declaration: DeclarationShape, name: string): boolean {
  return declaration.derivations.some(
    (derivation) =>
      derivation === name ||
      derivation.endsWith(`.${name}`) ||
      new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(
        derivation,
      ),
  );
}

function areExplicitlyConnected(
  left: DeclarationShape,
  right: DeclarationShape,
): boolean {
  if (left.name === right.name) return false;
  return derivesFromName(left, right.name) || derivesFromName(right, left.name);
}

function unionArmReferenceNames(arm: ts.TypeNode): string[] {
  if (ts.isParenthesizedTypeNode(arm)) return unionArmReferenceNames(arm.type);
  if (ts.isUnionTypeNode(arm)) return arm.types.flatMap(unionArmReferenceNames);
  if (ts.isTypeReferenceNode(arm) && ts.isIdentifier(arm.typeName))
    return [arm.typeName.text];
  return [];
}

function unionArmMemberNames(arm: ts.TypeNode): string[] {
  if (ts.isParenthesizedTypeNode(arm)) return unionArmMemberNames(arm.type);
  if (ts.isUnionTypeNode(arm)) return arm.types.flatMap(unionArmMemberNames);
  if (ts.isTypeLiteralNode(arm)) {
    return arm.members.flatMap((member) =>
      ts.isPropertySignatureDeclaration(member) && member.type
        ? unionArmReferenceNames(member.type)
        : [],
    );
  }
  return unionArmReferenceNames(arm);
}

function closeUnionGroups(
  aliasGroups: Map<string, Set<string>>,
): Set<string>[] {
  const closedGroups: Set<string>[] = [];
  for (const [aliasName, members] of aliasGroups) {
    const expanded = new Set<string>();
    const expandedAliases = new Set([aliasName]);
    const pending = [...members];
    while (pending.length > 0) {
      const memberName = pending.pop();
      if (memberName === undefined || expanded.has(memberName)) continue;
      expanded.add(memberName);
      const nested = aliasGroups.get(memberName);
      if (nested && !expandedAliases.has(memberName)) {
        expandedAliases.add(memberName);
        pending.push(...nested);
      }
    }
    if (expanded.size >= 2) closedGroups.push(expanded);
  }
  return closedGroups;
}

function areUnionSiblings(
  unionSiblings: UnionSiblingIndex,
  left: DeclarationShape,
  right: DeclarationShape,
): boolean {
  if (left.file !== right.file) return false;
  const fileGroups = unionSiblings.get(left.file);
  if (!fileGroups) return false;
  return fileGroups.some(
    (group) => group.has(left.name) && group.has(right.name),
  );
}

function declarationRef(declaration: DeclarationShape): DeclarationRef {
  return {
    name: declaration.name,
    kind: declaration.kind,
    file: declaration.file,
    line: declaration.line,
    packageName: declaration.owner.name,
    exported: declaration.exported,
  };
}

function ownerRank(declaration: DeclarationShape): number {
  let score = declaration.exported ? 20 : 0;
  if (/(^|\/)(types|api|contracts|models)\.[cm]?tsx?$/.test(declaration.file))
    score += 6;
  score -= declaration.file.split('/').length * 0.01;
  return score;
}

function orderOwnerPair(
  left: DeclarationShape,
  right: DeclarationShape,
): [DeclarationShape, DeclarationShape] {
  return ownerRank(left) >= ownerRank(right) ? [left, right] : [right, left];
}

function similarity(left: DeclarationShape, right: DeclarationShape): number {
  return (
    0.75 * jaccard(left.memberNames, right.memberNames) +
    0.25 * jaccard(left.memberKeys, right.memberKeys)
  );
}

function makePairCandidate(
  kind: PairCandidateKind,
  left: DeclarationShape,
  right: DeclarationShape,
  score: number,
): PairCandidate {
  const [preferred, other] = orderOwnerPair(left, right);
  const sharedMembers = setIntersection(
    preferred.memberNames,
    other.memberNames,
  ).sort();
  const samePackage = preferred.owner.root === other.owner.root;
  const severity: Severity =
    kind === 'exact-shape' && samePackage && preferred.name === other.name
      ? 'high'
      : kind === 'exact-shape' || score >= 0.92
        ? 'medium'
        : 'advisory';
  const larger =
    left.memberNames.length >= right.memberNames.length ? left : right;
  const smaller = larger === left ? right : left;
  const connection =
    preferred.name === other.name
      ? `Keep one canonical ${preferred.name} declaration and import it at the other location.`
      : kind === 'projection-candidate'
        ? `If ${larger.name} owns the concept, derive ${smaller.name} from it with Pick/Omit/indexed access.`
        : 'Inspect which declaration owns the concept, then import/alias it or derive the other declaration with indexed access or a utility type.';
  return {
    kind,
    severity,
    score: Number(score.toFixed(4)),
    preferredDeclaration: declarationRef(preferred),
    otherDeclaration: declarationRef(other),
    ownershipBasis: 'heuristic-ranking',
    sharedMembers,
    differingMembers: {
      preferredOnly: setDifference(
        preferred.memberNames,
        other.memberNames,
      ).sort(),
      otherOnly: setDifference(other.memberNames, preferred.memberNames).sort(),
    },
    differingSignatures: {
      preferredOnly: setDifference(
        preferred.memberKeys,
        other.memberKeys,
      ).sort(),
      otherOnly: setDifference(other.memberKeys, preferred.memberKeys).sort(),
    },
    recommendation: `${connection} Confirm canonical ownership and package dependency direction before changing imports.`,
    caveat:
      'The preferred declaration is selected heuristically, and structural similarity does not prove shared domain semantics. Confirm ownership, callers, brands, mapping, and boundary intent.',
  };
}

function exactCandidates(
  declarations: DeclarationShape[],
  unionSiblings: UnionSiblingIndex,
): { candidates: Candidate[]; unionSiblingsSuppressed: number } {
  const groups = new Map<string, DeclarationShape[]>();
  for (const declaration of declarations) {
    if (declaration.intentionallyDisconnected) continue;
    const key = declaration.memberKeys.join('\u0000');
    const group = groups.get(key) ?? [];
    group.push(declaration);
    groups.set(key, group);
  }

  const candidates: Candidate[] = [];
  let unionSiblingsSuppressed = 0;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const ordered = [...group].sort(
      (left, right) => ownerRank(right) - ownerRank(left),
    );
    const source = ordered[0];
    if (!source) continue;
    for (const shadow of ordered.slice(1)) {
      if (areExplicitlyConnected(source, shadow)) continue;
      if (areUnionSiblings(unionSiblings, source, shadow)) {
        unionSiblingsSuppressed += 1;
        continue;
      }
      candidates.push(makePairCandidate('exact-shape', source, shadow, 1));
    }
  }
  return { candidates, unionSiblingsSuppressed };
}

function fuzzyCandidates(
  declarations: DeclarationShape[],
  threshold: number,
  unionSiblings: UnionSiblingIndex,
): { candidates: PairCandidate[]; unionSiblingsSuppressed: number } {
  const memberIndex = new Map<string, number[]>();
  for (const [declarationIndex, declaration] of declarations.entries()) {
    if (declaration.intentionallyDisconnected) continue;
    for (const member of declaration.memberNames) {
      const bucket = memberIndex.get(member) ?? [];
      bucket.push(declarationIndex);
      memberIndex.set(member, bucket);
    }
  }

  const sharedCounts = new Map<string, number>();
  for (const indices of memberIndex.values()) {
    if (indices.length > MAX_MEMBER_BUCKET) continue;
    for (let leftIndex = 0; leftIndex < indices.length; leftIndex += 1) {
      for (
        let rightIndex = leftIndex + 1;
        rightIndex < indices.length;
        rightIndex += 1
      ) {
        const leftDeclarationIndex = indices[leftIndex];
        const rightDeclarationIndex = indices[rightIndex];
        if (
          leftDeclarationIndex === undefined ||
          rightDeclarationIndex === undefined
        )
          continue;
        const key = `${Math.min(leftDeclarationIndex, rightDeclarationIndex)}:${Math.max(leftDeclarationIndex, rightDeclarationIndex)}`;
        sharedCounts.set(key, (sharedCounts.get(key) ?? 0) + 1);
      }
    }
  }

  const candidates: PairCandidate[] = [];
  let unionSiblingsSuppressed = 0;
  for (const [key, sharedCount] of sharedCounts) {
    if (sharedCount < 2) continue;
    const [leftRaw, rightRaw] = key.split(':');
    const left = declarations[Number(leftRaw)];
    const right = declarations[Number(rightRaw)];
    if (!left || !right || areExplicitlyConnected(left, right)) continue;
    if (left.memberKeys.join('\u0000') === right.memberKeys.join('\u0000'))
      continue;
    const smaller =
      left.memberKeys.length <= right.memberKeys.length ? left : right;
    const larger = smaller === left ? right : left;
    const isProperSubset =
      smaller.memberKeys.length < larger.memberKeys.length &&
      smaller.memberKeys.every((member) => larger.memberKeys.includes(member));
    const score = similarity(left, right);
    if (!isProperSubset && score < threshold) continue;
    if (areUnionSiblings(unionSiblings, left, right)) {
      unionSiblingsSuppressed += 1;
      continue;
    }
    candidates.push(
      makePairCandidate(
        isProperSubset ? 'projection-candidate' : 'fuzzy-shape',
        left,
        right,
        score,
      ),
    );
  }
  return { candidates, unionSiblingsSuppressed };
}

function externalShadowCandidates(
  declarations: DeclarationShape[],
): ExternalShadowCandidate[] {
  return declarations.flatMap((declaration): ExternalShadowCandidate[] => {
    if (
      declaration.intentionallyDisconnected ||
      declaration.derivations.length > 0 ||
      !EXTERNAL_SHADOW_NAME.test(declaration.name)
    ) {
      return [];
    }
    const [firstPackage, ...remainingPackages] =
      relatedExternalPackages(declaration);
    if (!firstPackage) return [];
    const externalPackages: [string, ...string[]] = [
      firstPackage,
      ...remainingPackages,
    ];
    return [
      {
        kind: 'external-shadow-candidate',
        severity: 'advisory',
        score: 0,
        declaration: declarationRef(declaration),
        localMembers: declaration.memberNames,
        externalPackages,
        recommendation: `Check whether ${declaration.name} copies a type exported by ${externalPackages.join(', ')}. Prefer a top-level type-only SDK import plus Parameters or ReturnType; otherwise keep an explicit validated adapter DTO.`,
        caveat:
          'This name/import heuristic does not inspect the external package shape. Local members are reported only for inspection; verify installed declarations and mapping before filing a finding.',
      },
    ];
  });
}

function candidateKey(candidate: Candidate): string {
  switch (candidate.kind) {
    case 'external-shadow-candidate':
      return `${candidate.kind}:${candidate.declaration.file}:${candidate.declaration.line}:${candidate.declaration.name}:${candidate.externalPackages.join(',')}`;
    case 'exact-shape':
    case 'fuzzy-shape':
    case 'projection-candidate':
      return `${candidate.kind}:${candidate.preferredDeclaration.file}:${candidate.preferredDeclaration.line}:${candidate.otherDeclaration.file}:${candidate.otherDeclaration.line}`;
  }
}

function primaryDeclaration(candidate: Candidate): DeclarationRef {
  return candidate.kind === 'external-shadow-candidate'
    ? candidate.declaration
    : candidate.preferredDeclaration;
}

function runAudit(options: Options): AuditResult {
  const files = collectSourceFiles(options.paths, options.includeTests);
  const { declarations, unionSiblings } = collectDeclarations(
    files,
    options.minMembers,
  );
  const exact = exactCandidates(declarations, unionSiblings);
  const fuzzy = fuzzyCandidates(declarations, options.threshold, unionSiblings);
  const unionSiblingsSuppressed =
    exact.unionSiblingsSuppressed + fuzzy.unionSiblingsSuppressed;
  const combined = [
    ...exact.candidates,
    ...fuzzy.candidates,
    ...externalShadowCandidates(declarations),
  ];
  const deduplicated = [
    ...new Map(
      combined.map((candidate) => [candidateKey(candidate), candidate]),
    ).values(),
  ];
  const severityOrder: Record<Severity, number> = {
    high: 0,
    medium: 1,
    advisory: 2,
  };
  deduplicated.sort((left, right) => {
    const leftDeclaration = primaryDeclaration(left);
    const rightDeclaration = primaryDeclaration(right);
    return (
      severityOrder[left.severity] - severityOrder[right.severity] ||
      right.score - left.score ||
      leftDeclaration.file.localeCompare(rightDeclaration.file) ||
      leftDeclaration.line - rightDeclaration.line
    );
  });
  const counts: Record<CandidateKind, number> = {
    'exact-shape': 0,
    'fuzzy-shape': 0,
    'projection-candidate': 0,
    'external-shadow-candidate': 0,
  };
  for (const candidate of deduplicated) counts[candidate.kind] += 1;
  return {
    version: 1,
    mode: 'advisory',
    summary: {
      filesScanned: files.length,
      declarationsScanned: declarations.length,
      candidates: deduplicated.length,
      exactShapes: counts['exact-shape'],
      fuzzyShapes: counts['fuzzy-shape'],
      projectionCandidates: counts['projection-candidate'],
      externalShadowCandidates: counts['external-shadow-candidate'],
      unionSiblingsSuppressed,
    },
    options: {
      threshold: options.threshold,
      minMembers: options.minMembers,
      includeTests: options.includeTests,
    },
    candidates: deduplicated,
    limitations: [
      'Syntactic TypeScript AST analysis only; no Program/TypeChecker, alias resolution, assignability, declaration merging, or external SDK shape comparison.',
      'Similarity does not prove shared domain semantics. Confirm ownership, imports, callers, brands, mappings, and intentional boundaries.',
      `Member-name buckets shared by more than ${MAX_MEMBER_BUCKET} declarations are skipped to bound pair expansion; shapes made only of ubiquitous member names can be missed.`,
      'Pairs named together as constituents of one union type alias in their own file are suppressed as designed discriminated-union variants; unions assembled in a different file or through aliases/re-exports are not resolved, so their arms can still be reported.',
      'Generated files and tests/fixtures are excluded by default; use --include-tests when those surfaces matter.',
      'The scanner is report-only and never fails because candidates require human/agent review.',
    ],
  };
}

function printText(result: AuditResult): void {
  const { summary } = result;
  console.log('Type connectedness audit (advisory)');
  console.log(
    `Files: ${summary.filesScanned}; declarations: ${summary.declarationsScanned}; candidates: ${summary.candidates}`,
  );
  console.log(
    `Exact: ${summary.exactShapes}; fuzzy: ${summary.fuzzyShapes}; projections: ${summary.projectionCandidates}; external shadows: ${summary.externalShadowCandidates}; union siblings suppressed: ${summary.unionSiblingsSuppressed}`,
  );
  if (result.candidates.length === 0) {
    console.log('No candidates at the configured threshold.');
  }
  for (const [index, candidate] of result.candidates.entries()) {
    const score =
      candidate.score > 0 ? ` score=${candidate.score.toFixed(2)}` : '';
    console.log(
      `\n${index + 1}. [${candidate.severity}] ${candidate.kind}${score}`,
    );
    if (candidate.kind === 'external-shadow-candidate') {
      console.log(
        `   ${candidate.declaration.file}:${candidate.declaration.line} ${candidate.declaration.name} (${candidate.declaration.packageName})`,
      );
      console.log(
        `   External packages: ${candidate.externalPackages.join(', ')}`,
      );
      console.log(`   Local members: ${candidate.localMembers.join(', ')}`);
    } else {
      console.log(
        `   Preferred (heuristic): ${candidate.preferredDeclaration.file}:${candidate.preferredDeclaration.line} ${candidate.preferredDeclaration.name} (${candidate.preferredDeclaration.packageName})`,
      );
      console.log(
        `   Other: ${candidate.otherDeclaration.file}:${candidate.otherDeclaration.line} ${candidate.otherDeclaration.name} (${candidate.otherDeclaration.packageName})`,
      );
      console.log(`   Shared members: ${candidate.sharedMembers.join(', ')}`);
      if (candidate.differingMembers.preferredOnly.length > 0) {
        console.log(
          `   Preferred-only: ${candidate.differingMembers.preferredOnly.join(', ')}`,
        );
      }
      if (candidate.differingMembers.otherOnly.length > 0) {
        console.log(
          `   Other-only: ${candidate.differingMembers.otherOnly.join(', ')}`,
        );
      }
      if (candidate.differingSignatures.preferredOnly.length > 0) {
        console.log(
          `   Preferred-only signatures: ${candidate.differingSignatures.preferredOnly.join(', ')}`,
        );
      }
      if (candidate.differingSignatures.otherOnly.length > 0) {
        console.log(
          `   Other-only signatures: ${candidate.differingSignatures.otherOnly.join(', ')}`,
        );
      }
    }
    console.log(`   Recommendation: ${candidate.recommendation}`);
    console.log(`   Caveat: ${candidate.caveat}`);
  }
  console.log(
    '\nReport-only hint: confirm every candidate semantically before changing code.',
  );
}

try {
  const options = parseOptions(process.argv.slice(2));
  const result = runAudit(options);
  if (options.json) console.log(JSON.stringify(result, null, 2));
  else printText(result);
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`type-system audit: ${message}`);
  console.error(usage());
  process.exitCode = 2;
}
