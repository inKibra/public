import * as fs from 'node:fs';
import * as path from 'node:path';
import * as ts from 'tsrs/ast';
import { printImportDeclaration, withSourceFile } from '../tsrs-syntax';

type TypeMacroDefinition = {
  packageName: string;
  exportName: string;
  typeParameters: string[];
  parameterTexts: string[];
  bodyText: string;
  isAsync: boolean;
  usesTypia: boolean;
  sourcePath: string;
};

type ImportBinding = {
  localName: string;
  importedName: string;
  moduleSpecifier: string;
};

export type TypeMacroExpandOptions = {
  cache?: boolean;
};

export type TypeMacroExpandResult = {
  code: string;
  expanded: boolean;
};

const macroPackageCache = new Map<
  string,
  { definitions: Map<string, TypeMacroDefinition>; mtimeMs: number }
>();
const resolvedPackageJsonCache = new Map<string, string | null>();

/** A single [start, end) byte range in the original source replaced by `text`. */
type TextSplice = { start: number; end: number; text: string };

function applyTextSplices(
  source: string,
  splices: readonly TextSplice[],
): string {
  const sorted = [...splices].sort((a, b) => a.start - b.start);
  let result = '';
  let cursor = 0;
  for (const splice of sorted) {
    result += source.slice(cursor, splice.start);
    result += splice.text;
    cursor = splice.end;
  }
  result += source.slice(cursor);
  return result;
}

function printTypiaImportStatement(): string {
  return printImportDeclaration({
    defaultName: 'typia',
    from: 'typia/lib/module',
  });
}

export function expandTypeMacrosInSource(
  filePath: string,
  source: string,
  options: TypeMacroExpandOptions = {},
): TypeMacroExpandResult {
  // Only a source that names a macro package import can expand; most files skip the parse.
  if (!source.includes('import')) return { code: source, expanded: false };
  return withSourceFile(filePath, source, (sourceFile) =>
    expandInSourceFile(filePath, source, sourceFile, options),
  );
}

function expandInSourceFile(
  filePath: string,
  source: string,
  sourceFile: ts.SourceFile,
  options: TypeMacroExpandOptions,
): TypeMacroExpandResult {
  const importBindings = collectImportBindings(sourceFile);
  if (importBindings.length === 0) {
    return { code: source, expanded: false };
  }

  const importerDir = path.dirname(filePath);
  const cacheEnabled = options.cache !== false;

  const macroByLocalName = new Map<string, TypeMacroDefinition>();
  for (const binding of importBindings) {
    const macro = resolveTypeMacroForBinding(
      binding,
      importerDir,
      cacheEnabled,
    );
    if (!macro) {
      continue;
    }
    macroByLocalName.set(binding.localName, macro);
  }

  if (macroByLocalName.size === 0) {
    return { code: source, expanded: false };
  }

  // Local names this pass itself expanded (every remaining call site of the
  // marker got replaced). Tracked separately from `macroByLocalName` so
  // stripping below only ever touches a specifier THIS expansion orphaned --
  // never a pre-existing, unrelated unused import the source already had.
  const expandedLocalNames = new Set<string>();
  let requiresTypiaImport = false;
  const callReplacements: TextSplice[] = [];
  const expandedCallNodes = new Set<ts.Node>();

  // Read-only deep walk (`forEachChild` -- no factory involved) locating every marker call site anywhere in the tree, mirroring
  // the old `ts.transform`/`ts.visitEachChild` walk's reach. Markers are
  // argument-less by contract and never call each other (verified against all
  // three `.type-macros.ts` packages), so a matched call's own subtree is
  // never re-entered -- it is wholly replaced by generated text instead of a
  // rebuilt node.
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const macro = macroByLocalName.get(node.expression.text);
      if (
        macro &&
        node.typeArguments &&
        node.typeArguments.length > 0 &&
        node.arguments.length === 0
      ) {
        expandedLocalNames.add(node.expression.text);
        expandedCallNodes.add(node);
        requiresTypiaImport ||= macro.usesTypia;
        callReplacements.push({
          start: node.getStart(sourceFile),
          end: node.getEnd(),
          text: buildExpandedMacroText(node, sourceFile, macro),
        });
        return;
      }
    }
    node.forEachChild(visit);
  };
  sourceFile.forEachChild(visit);

  if (callReplacements.length === 0) {
    return { code: source, expanded: false };
  }

  const importReplacements =
    expandedLocalNames.size > 0
      ? computeDeadMarkerImportSplices(
          sourceFile,
          expandedLocalNames,
          expandedCallNodes,
        )
      : [];

  let code = applyTextSplices(source, [
    ...callReplacements,
    ...importReplacements,
  ]);

  if (requiresTypiaImport && !hasRuntimeTypiaImport(sourceFile)) {
    code = `${printTypiaImportStatement()}\n${code}`;
  }

  return { code, expanded: true };
}

/**
 * Marker imports (`defineAiToolParams`, `defineRouteSchema`, etc.) are
 * compile-time-only by contract: every marker function throws if ever
 * reached at runtime (see e.g. `defineAiToolParams`'s body), so they carry
 * no runtime side effect a consumer could depend on -- and `collectImportBindings`
 * only ever tracks named VALUE bindings (type-only imports and clauses are
 * skipped upstream), so a side-effect-only `import 'x'` never reaches here.
 * When expansion above replaces the last remaining reference to an imported
 * marker, removing that now-dead specifier is behavior-preserving: nothing
 * else could have observed it either way.
 *
 * Only specifiers THIS PASS just orphaned are touched (`expandedLocalNames`,
 * populated exclusively by the transformer above) -- a marker name already
 * unused before expansion is a pre-existing, unrelated concern this function
 * leaves alone, and a marker still referenced elsewhere keeps its specifier.
 * Multi-specifier imports keep every live specifier and drop only the dead
 * one(s); the whole statement is removed only when every specifier in it is
 * dead and there is no default import left to keep.
 */
function consumeTrailingNewline(text: string, end: number): number {
  if (text[end] === '\n') return end + 1;
  if (text[end] === '\r' && text[end + 1] === '\n') return end + 2;
  return end;
}

function printPrunedImportDeclaration(
  statement: ts.ImportDeclaration,
  clause: ts.ImportClause,
  liveElements: readonly ts.ImportSpecifier[],
): string {
  const moduleSpecifierText = ts.isStringLiteral(statement.moduleSpecifier)
    ? statement.moduleSpecifier.text
    : statement.moduleSpecifier.getText();
  return printImportDeclaration({
    typeOnly: clause.phaseModifier === ts.SyntaxKind.TypeKeyword,
    defaultName: clause.name?.text,
    named: liveElements.map((element) => ({
      typeOnly: element.isTypeOnly,
      propertyName: element.propertyName?.text,
      name: element.name.text,
    })),
    from: moduleSpecifierText,
  });
}

/**
 * Marker imports (`defineAiToolParams`, `defineRouteSchema`, etc.) are
 * compile-time-only by contract: every marker function throws if ever
 * reached at runtime (see e.g. `defineAiToolParams`'s body), so they carry
 * no runtime side effect a consumer could depend on -- and `collectImportBindings`
 * only ever tracks named VALUE bindings (type-only imports and clauses are
 * skipped upstream), so a side-effect-only `import 'x'` never reaches here.
 * When expansion above replaces the last remaining reference to an imported
 * marker, removing that now-dead specifier is behavior-preserving: nothing
 * else could have observed it either way.
 *
 * Only specifiers THIS PASS just orphaned are touched (`expandedLocalNames`,
 * populated exclusively by the transformer above) -- a marker name already
 * unused before expansion is a pre-existing, unrelated concern this function
 * leaves alone, and a marker still referenced elsewhere keeps its specifier.
 * Multi-specifier imports keep every live specifier and drop only the dead
 * one(s); the whole statement is removed only when every specifier in it is
 * dead and there is no default import left to keep. Returns text splices
 * (never mutates a tree) so the caller can apply them alongside the call-site
 * replacements in one pass over the original source.
 */
function computeDeadMarkerImportSplices(
  sourceFile: ts.SourceFile,
  expandedLocalNames: ReadonlySet<string>,
  expandedCallNodes: ReadonlySet<ts.Node>,
): TextSplice[] {
  const stillUsed = new Set<string>();
  collectUsedValueIdentifiers(sourceFile, stillUsed, expandedCallNodes);

  const deadNames = new Set(
    [...expandedLocalNames].filter((name) => !stillUsed.has(name)),
  );
  if (deadNames.size === 0) {
    return [];
  }

  const splices: TextSplice[] = [];
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !statement.importClause) {
      continue;
    }
    const clause = statement.importClause;
    const namedBindings = clause.namedBindings;
    if (!namedBindings || !ts.isNamedImports(namedBindings)) {
      continue;
    }

    const liveElements = namedBindings.elements.filter(
      (element) => !deadNames.has(element.name.text),
    );
    if (liveElements.length === namedBindings.elements.length) {
      continue;
    }

    if (liveElements.length === 0 && !clause.name) {
      // Every specifier in this import was a dead marker and there is no
      // default import to keep -- drop the whole statement, including its
      // own trailing newline, so no blank line is left in its place.
      splices.push({
        start: statement.getStart(sourceFile),
        end: consumeTrailingNewline(sourceFile.text, statement.getEnd()),
        text: '',
      });
      continue;
    }

    splices.push({
      start: statement.getStart(sourceFile),
      end: statement.getEnd(),
      text: printPrunedImportDeclaration(statement, clause, liveElements),
    });
  }

  return splices;
}

function collectImportBindings(sourceFile: ts.SourceFile): ImportBinding[] {
  const bindings: ImportBinding[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    if (!ts.isStringLiteral(statement.moduleSpecifier)) {
      continue;
    }

    const moduleSpecifier = statement.moduleSpecifier.text;
    const clause = statement.importClause;
    if (!clause || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      continue;
    }

    if (clause.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        if (element.isTypeOnly) {
          continue;
        }

        const importedName = element.propertyName
          ? element.propertyName.text
          : element.name.text;
        bindings.push({
          localName: element.name.text,
          importedName,
          moduleSpecifier,
        });
      }
    }
  }

  return bindings;
}

function resolveTypeMacroForBinding(
  binding: ImportBinding,
  importerDir: string,
  cacheEnabled: boolean,
): TypeMacroDefinition | null {
  const packageJsonPath = resolveImportedPackageJson(
    binding.moduleSpecifier,
    importerDir,
    cacheEnabled,
  );
  if (!packageJsonPath) {
    return null;
  }

  const macros = loadTypeMacrosForPackage(packageJsonPath, cacheEnabled);
  return macros.get(binding.importedName) ?? null;
}

function resolveImportedPackageJson(
  moduleSpecifier: string,
  importerDir: string,
  cacheEnabled: boolean,
): string | null {
  const cacheKey = `${importerDir}::${moduleSpecifier}`;
  if (cacheEnabled && resolvedPackageJsonCache.has(cacheKey)) {
    return resolvedPackageJsonCache.get(cacheKey) ?? null;
  }

  const packageName = extractPackageName(moduleSpecifier);

  let resolved: string | null = null;

  // Bun resolves the specifier as the build does: workspace packages,
  // `exports`, and tsconfig `paths`.
  try {
    resolved = findNearestPackageJson(
      path.dirname(Bun.resolveSync(moduleSpecifier, importerDir)),
    );
  } catch {
    resolved = null;
  }

  if (!resolved && packageName) {
    resolved = findNearestPackageJsonByName(packageName, importerDir);
  }

  if (cacheEnabled) {
    resolvedPackageJsonCache.set(cacheKey, resolved);
  }

  return resolved;
}

function extractPackageName(moduleSpecifier: string): string | null {
  if (moduleSpecifier.startsWith('.') || moduleSpecifier.startsWith('/')) {
    return null;
  }

  const parts = moduleSpecifier.split('/').filter(Boolean);
  if (parts.length === 0) {
    return null;
  }

  if (moduleSpecifier.startsWith('@')) {
    if (parts.length < 2) {
      return null;
    }
    const scope = parts[0];
    const name = parts[1];
    return scope && name ? `${scope}/${name}` : null;
  }

  const packageName = parts[0];
  return packageName ?? null;
}

function findNearestPackageJsonByName(
  packageName: string,
  importerDir: string,
): string | null {
  const parts = packageName.split('/').filter(Boolean);
  if (parts.length === 0) {
    return null;
  }

  let currentDir = importerDir;
  while (true) {
    const packageJsonPath = path.join(
      currentDir,
      'node_modules',
      ...parts,
      'package.json',
    );
    if (fs.existsSync(packageJsonPath)) {
      return packageJsonPath;
    }

    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  return null;
}

function findNearestPackageJson(startDir: string): string | null {
  let currentDir = startDir;

  while (true) {
    const packageJsonPath = path.join(currentDir, 'package.json');
    if (fs.existsSync(packageJsonPath)) {
      return packageJsonPath;
    }

    const parent = path.dirname(currentDir);
    if (parent === currentDir) {
      break;
    }
    currentDir = parent;
  }

  return null;
}

function loadTypeMacrosForPackage(
  packageJsonPath: string,
  cacheEnabled: boolean,
): Map<string, TypeMacroDefinition> {
  const currentMtimeMs = fs.statSync(packageJsonPath).mtimeMs;
  if (cacheEnabled) {
    const cached = macroPackageCache.get(packageJsonPath);
    if (cached && cached.mtimeMs >= currentMtimeMs) {
      return cached.definitions;
    }
  }

  const packageDir = path.dirname(packageJsonPath);
  const packageJsonRaw = fs.readFileSync(packageJsonPath, 'utf-8');
  const packageJson = JSON.parse(packageJsonRaw) as {
    name?: string;
    inkibra?: {
      'build-pack'?: {
        'type-macros'?: string[];
      };
    };
  };

  const typeMacroFiles =
    packageJson.inkibra?.['build-pack']?.['type-macros'] ?? [];

  const definitions = new Map<string, TypeMacroDefinition>();

  if (!Array.isArray(typeMacroFiles) || typeMacroFiles.length === 0) {
    if (cacheEnabled) {
      macroPackageCache.set(packageJsonPath, {
        definitions,
        mtimeMs: currentMtimeMs,
      });
    }
    return definitions;
  }

  const packageName = packageJson.name ?? packageDir;

  for (const typeMacroFile of typeMacroFiles) {
    if (typeof typeMacroFile !== 'string') {
      continue;
    }

    const macroPath = path.resolve(packageDir, typeMacroFile);
    if (!macroPath.endsWith('.type-macros.ts')) {
      throw new Error(
        `[type-macros] Macro file must use .type-macros.ts extension: ${macroPath}`,
      );
    }

    const fileDefinitions = parseTypeMacroFile(macroPath, packageName);
    for (const definition of fileDefinitions) {
      if (definitions.has(definition.exportName)) {
        throw new Error(
          `[type-macros] Duplicate macro export "${definition.exportName}" in package ${packageName}`,
        );
      }
      definitions.set(definition.exportName, definition);
    }
  }

  if (cacheEnabled) {
    macroPackageCache.set(packageJsonPath, {
      definitions,
      mtimeMs: currentMtimeMs,
    });
  }

  return definitions;
}

function parseTypeMacroFile(
  macroPath: string,
  packageName: string,
): TypeMacroDefinition[] {
  const source = fs.readFileSync(macroPath, 'utf-8');
  return withSourceFile(macroPath, source, (sourceFile) =>
    readTypeMacroDefinitions(sourceFile, macroPath, packageName),
  );
}

function readTypeMacroDefinitions(
  sourceFile: ts.SourceFile,
  macroPath: string,
  packageName: string,
): TypeMacroDefinition[] {
  const definitions: TypeMacroDefinition[] = [];

  for (const statement of sourceFile.statements) {
    if (!ts.isFunctionDeclaration(statement)) {
      continue;
    }
    if (!hasExportModifier(statement) || !statement.name || !statement.body) {
      continue;
    }
    if (!statement.typeParameters || statement.typeParameters.length === 0) {
      continue;
    }

    validateMacroFunction(statement, sourceFile, macroPath);

    const isAsync =
      statement.modifiers?.some(
        (mod) => mod.kind === ts.SyntaxKind.AsyncKeyword,
      ) ?? false;

    definitions.push({
      packageName,
      exportName: statement.name.text,
      typeParameters: statement.typeParameters.map((param) => param.name.text),
      parameterTexts: statement.parameters.map((param) =>
        param.getText(sourceFile),
      ),
      bodyText: normalizeMacroBodyQuotes(statement.body.getText(sourceFile)),
      isAsync,
      usesTypia: /\btypia\./.test(statement.body.getText(sourceFile)),
      sourcePath: macroPath,
    });
  }

  return definitions;
}

const MACRO_BODY_WRAPPER_PREFIX = 'function __macro_body_wrapper() ';

/**
 * `.type-macros.ts` definition files follow this repo's single-quote
 * convention. The legacy `ts.createPrinter()` engine re-emitted the macro
 * body as a freshly synthesized node on every expansion, which canonicalizes
 * string literals to double quotes as a side effect. Text-splicing the body
 * verbatim (this file's replacement for that engine) would otherwise leak
 * the source's single-quote style into expanded output and change the
 * public contract. Normalizing once here, at macro-definition load time,
 * keeps expansion output stable without going through a printer.
 */
function normalizeMacroBodyQuotes(bodyText: string): string {
  const wrapped = `${MACRO_BODY_WRAPPER_PREFIX}${bodyText}`;
  return withSourceFile('macro-body.ts', wrapped, (sourceFile) =>
    normalizeWrappedBodyQuotes(bodyText, wrapped, sourceFile),
  );
}

function normalizeWrappedBodyQuotes(
  bodyText: string,
  wrapped: string,
  sourceFile: ts.SourceFile,
): string {
  const fn = sourceFile.statements[0];
  if (!fn || !ts.isFunctionDeclaration(fn) || !fn.body) {
    return bodyText;
  }

  const splices: TextSplice[] = [];
  const visit = (node: ts.Node): void => {
    if (
      ts.isStringLiteral(node) &&
      wrapped[node.getStart(sourceFile)] === "'"
    ) {
      splices.push({
        start: node.getStart(sourceFile),
        end: node.getEnd(),
        text: JSON.stringify(node.text),
      });
    }
    node.forEachChild(visit);
  };
  fn.body.forEachChild(visit);

  if (splices.length === 0) {
    return bodyText;
  }

  return applyTextSplices(wrapped, splices).slice(
    MACRO_BODY_WRAPPER_PREFIX.length,
  );
}

function hasExportModifier(node: {
  modifiers?: ts.NodeArray<ts.ModifierLike>;
}): boolean {
  return (
    node.modifiers?.some(
      (modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword,
    ) ?? false
  );
}

// Identifiers a macro function may reference without tripping
// `validateMacroFunction`'s free-identifier guard even though they are
// never locally declared: the language's own non-capturing globals. A
// macro's expanded call site is spliced into the caller's own module scope,
// so referencing one of these can never introduce the closure-capture
// hazard the guard exists to catch — none of these names could have been
// shadowed away from their global meaning by anything the macro controls.
const ALLOWED_MACRO_GLOBALS: Record<string, true> = {
  typia: true,
  undefined: true,
  NaN: true,
  Infinity: true,
  globalThis: true,
};

function validateMacroFunction(
  fn: ts.FunctionDeclaration,
  sourceFile: ts.SourceFile,
  macroPath: string,
): void {
  if (!fn.body || !fn.name) {
    return;
  }

  const declaredNames = new Set<string>();
  declaredNames.add(fn.name.text);

  // Collect module-level import bindings so macros can use imported helpers.
  for (const stmt of sourceFile.statements) {
    if (ts.isImportDeclaration(stmt) && stmt.importClause) {
      const clause = stmt.importClause;
      if (clause.name) {
        declaredNames.add(clause.name.text);
      }
      if (clause.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const specifier of clause.namedBindings.elements) {
            declaredNames.add(specifier.name.text);
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          declaredNames.add(clause.namedBindings.name.text);
        }
      }
    }
  }

  for (const param of fn.parameters) {
    addBindingNames(param.name, declaredNames);
  }

  collectDeclaredNames(fn.body, declaredNames);

  const usedNames = new Set<string>();
  collectUsedValueIdentifiers(fn.body, usedNames);

  // These identifiers resolve to the language's own non-capturing globals,
  // never to a lexically-enclosing variable, so referencing them can never
  // introduce the closure-capture hazard this guard exists to catch (a
  // macro's expanded call site is spliced into a caller's own module scope,
  // where none of these names could have been shadowed away from their
  // global meaning by anything the macro itself controls).
  const freeNames = [...usedNames].filter(
    (name) => !ALLOWED_MACRO_GLOBALS[name] && !declaredNames.has(name),
  );

  if (freeNames.length > 0) {
    throw new Error(
      `[type-macros] Macro ${fn.name.text} in ${macroPath} references free identifiers: ${freeNames.join(', ')}. Macro functions must be self-contained (no globals/free vars).`,
    );
  }

  const hasReturn = fn.body.statements.some((statement) =>
    ts.isReturnStatement(statement),
  );
  if (!hasReturn) {
    throw new Error(
      `[type-macros] Macro ${fn.name.text} in ${macroPath} must return a value.`,
    );
  }

  void sourceFile;
}

function addBindingNames(
  name: ts.BindingName | undefined,
  into: Set<string>,
): void {
  if (name === undefined) return;
  if (ts.isIdentifier(name)) {
    into.add(name.text);
    return;
  }

  if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        addBindingNames(element.name, into);
      }
    }
  }
}

function collectDeclaredNames(node: ts.Node, into: Set<string>): void {
  const visit = (current: ts.Node): void => {
    if (
      ts.isVariableDeclaration(current) ||
      ts.isParameterDeclaration(current) ||
      ts.isBindingElement(current)
    ) {
      addBindingNames(current.name, into);
    } else if (
      (ts.isFunctionDeclaration(current) ||
        ts.isFunctionExpression(current) ||
        ts.isClassDeclaration(current)) &&
      current.name
    ) {
      into.add(current.name.text);
    } else if (ts.isCatchClause(current) && current.variableDeclaration) {
      addBindingNames(current.variableDeclaration.name, into);
    }

    current.forEachChild(visit);
  };

  visit(node);
}

function collectUsedValueIdentifiers(
  node: ts.Node,
  into: Set<string>,
  excludeNodes?: ReadonlySet<ts.Node>,
): void {
  const visit = (current: ts.Node): void => {
    if (excludeNodes?.has(current)) {
      return;
    }

    if (isTypeOnlyNode(current)) {
      return;
    }

    if (ts.isIdentifier(current)) {
      const parent = current.parent;
      if (!parent) {
        return;
      }

      if (isDeclarationIdentifier(current, parent)) {
        return;
      }

      if (isPropertyNameIdentifier(current, parent)) {
        return;
      }

      into.add(current.text);
      return;
    }

    current.forEachChild(visit);
  };

  visit(node);
}

function isTypeOnlyNode(node: ts.Node): boolean {
  return (
    ts.isTypeNode(node) ||
    ts.isTypeAliasDeclaration(node) ||
    ts.isInterfaceDeclaration(node) ||
    ts.isTypeParameterDeclaration(node)
  );
}

function isDeclarationIdentifier(
  identifier: ts.Identifier,
  parent: ts.Node,
): boolean {
  return (
    (ts.isVariableDeclaration(parent) && parent.name === identifier) ||
    (ts.isParameterDeclaration(parent) && parent.name === identifier) ||
    (ts.isBindingElement(parent) && parent.name === identifier) ||
    ((ts.isFunctionDeclaration(parent) ||
      ts.isFunctionExpression(parent) ||
      ts.isClassDeclaration(parent) ||
      ts.isTypeAliasDeclaration(parent) ||
      ts.isInterfaceDeclaration(parent)) &&
      parent.name === identifier) ||
    (ts.isImportClause(parent) && parent.name === identifier) ||
    (ts.isImportSpecifier(parent) &&
      (parent.name === identifier || parent.propertyName === identifier)) ||
    (ts.isExportSpecifier(parent) &&
      (parent.name === identifier || parent.propertyName === identifier)) ||
    (ts.isTypeParameterDeclaration(parent) && parent.name === identifier)
  );
}

function isPropertyNameIdentifier(
  identifier: ts.Identifier,
  parent: ts.Node,
): boolean {
  if (ts.isPropertyAccessExpression(parent)) {
    return parent.name === identifier;
  }
  if (ts.isPropertyAssignment(parent)) {
    return parent.name === identifier && parent.initializer !== identifier;
  }
  if (
    ts.isPropertyDeclaration(parent) ||
    ts.isPropertySignatureDeclaration(parent) ||
    ts.isMethodDeclaration(parent) ||
    ts.isMethodSignatureDeclaration(parent) ||
    ts.isEnumMember(parent)
  ) {
    return parent.name === identifier;
  }
  if (ts.isQualifiedName(parent)) {
    return true;
  }
  return false;
}

function buildExpandedMacroText(
  call: ts.CallExpression,
  sourceFile: ts.SourceFile,
  macro: TypeMacroDefinition,
): string {
  if (!call.typeArguments || call.typeArguments.length === 0) {
    throw new Error(
      `[type-macros] Macro ${macro.exportName} requires explicit type arguments in ${sourceFile.fileName}.`,
    );
  }

  if (call.typeArguments.length !== macro.typeParameters.length) {
    throw new Error(
      `[type-macros] Macro ${macro.exportName} expected ${macro.typeParameters.length} type argument(s), received ${call.typeArguments.length} in ${sourceFile.fileName}.`,
    );
  }

  const typeAliases = macro.typeParameters
    .map((name, index) => {
      const typeArgument = call.typeArguments?.[index];
      if (!typeArgument) {
        throw new Error(
          `[type-macros] Missing type argument ${index} for macro ${macro.exportName} in ${sourceFile.fileName}.`,
        );
      }
      return `type ${name} = ${typeArgument.getText(sourceFile)};`;
    })
    .join('\n');

  const bodyInner = stripBraces(macro.bodyText);
  const paramsText = macro.parameterTexts.join(', ');
  const argsText = call.arguments
    .map((arg) => arg.getText(sourceFile))
    .join(', ');
  const asyncPrefix = macro.isAsync ? 'async ' : '';

  const expandedExpressionText = `(${asyncPrefix}function(${paramsText}) {\n${typeAliases}${typeAliases.length > 0 ? '\n' : ''}${bodyInner}\n})(${argsText})`;
  // Validation only: confirms the generated text is a syntactically valid
  // expression before it is spliced into the source, exactly as before. The
  // parsed node itself is discarded -- text-splicing composes the final
  // output, so no printer ever re-emits this fragment.
  if (!parseExpression(expandedExpressionText)) {
    throw new Error(
      `[type-macros] Failed to parse expanded macro ${macro.exportName} from ${macro.sourcePath}.`,
    );
  }

  return expandedExpressionText;
}

function stripBraces(blockText: string): string {
  const trimmed = blockText.trim();
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
    return trimmed;
  }
  return trimmed.slice(1, -1).trim();
}

/** Whether `expressionText` parses as one expression. */
function parseExpression(expressionText: string): boolean {
  return withSourceFile(
    'macro-expansion.ts',
    `const __macro_expanded = ${expressionText};`,
    (sourceFile) => {
      const firstStatement = sourceFile.statements[0];
      if (!firstStatement || !ts.isVariableStatement(firstStatement)) {
        return false;
      }
      const declaration = firstStatement.declarationList.declarations[0];
      return declaration?.initializer !== undefined;
    },
  );
}

function hasRuntimeTypiaImport(sourceFile: ts.SourceFile): boolean {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement)) {
      continue;
    }
    if (
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      (statement.moduleSpecifier.text !== 'typia' &&
        statement.moduleSpecifier.text !== 'typia/lib/module')
    ) {
      continue;
    }

    const clause = statement.importClause;
    if (!clause || clause.phaseModifier === ts.SyntaxKind.TypeKeyword) {
      continue;
    }

    return true;
  }

  return false;
}

export function clearTypeMacroCaches(): void {
  macroPackageCache.clear();
  resolvedPackageJsonCache.clear();
}
