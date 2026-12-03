import * as ts from 'tsrs/ast';
import { withSourceFile } from './tsrs-syntax';

export type SplitEsmValidationResult =
  | { valid: true }
  | {
      valid: false;
      path: string;
      missingBinding: string;
      exportName: string;
      exportClauseExcerpt: string;
      message: string;
    };

export type SplitEsmValidationInput = {
  path: string;
  text: string;
};

export function validateSplitEsmOutput(
  output: SplitEsmValidationInput,
): SplitEsmValidationResult {
  return withSourceFile(
    output.path.endsWith('.js') ? output.path : `${output.path}.js`,
    output.text,
    (sourceFile) => validateSourceFile(output, sourceFile),
  );
}

function validateSourceFile(
  output: SplitEsmValidationInput,
  sourceFile: ts.SourceFile,
): SplitEsmValidationResult {
  const moduleBindings = collectModuleBindings(sourceFile);

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) {
      continue;
    }
    if (statement.moduleSpecifier || !statement.exportClause) {
      continue;
    }
    if (!ts.isNamedExports(statement.exportClause)) {
      continue;
    }

    for (const element of statement.exportClause.elements) {
      const localName = (element.propertyName ?? element.name).text;
      if (moduleBindings.has(localName)) {
        continue;
      }

      const exportName = element.name.text;
      const exportClauseExcerpt = output.text.slice(
        statement.getStart(sourceFile),
        statement.getEnd(),
      );
      return {
        valid: false,
        path: output.path,
        missingBinding: localName,
        exportName,
        exportClauseExcerpt,
        message: `Invalid split ESM output ${output.path}: exported binding ${localName} for ${exportName} is not a module-level local binding.`,
      };
    }
  }

  return { valid: true };
}

function collectModuleBindings(sourceFile: ts.SourceFile): Set<string> {
  const bindings = new Set<string>();

  for (const statement of sourceFile.statements) {
    collectImportBindings(statement, bindings);
    collectTopLevelDeclarationBinding(statement, bindings);
    collectModuleScopedVarBindings(statement, bindings);
  }

  return bindings;
}

function collectImportBindings(statement: ts.Statement, bindings: Set<string>) {
  if (!ts.isImportDeclaration(statement)) {
    return;
  }
  const importClause = statement.importClause;
  if (!importClause) {
    return;
  }
  if (importClause.name) {
    bindings.add(importClause.name.text);
  }
  const namedBindings = importClause.namedBindings;
  if (!namedBindings) {
    return;
  }
  if (ts.isNamespaceImport(namedBindings)) {
    bindings.add(namedBindings.name.text);
    return;
  }
  for (const element of namedBindings.elements) {
    bindings.add(element.name.text);
  }
}

function collectTopLevelDeclarationBinding(
  statement: ts.Statement,
  bindings: Set<string>,
) {
  if (ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement)) {
    if (statement.name) {
      bindings.add(statement.name.text);
    }
    return;
  }

  if (ts.isVariableStatement(statement)) {
    collectBindingNamesFromDeclarationList(statement.declarationList, bindings);
  }
}

function collectModuleScopedVarBindings(
  statement: ts.Statement,
  bindings: Set<string>,
) {
  function visit(node: ts.Node) {
    if (
      isFunctionLikeScopeBoundary(node) ||
      ts.isClassDeclaration(node) ||
      ts.isClassExpression(node)
    ) {
      return;
    }
    if (
      ts.isVariableDeclarationList(node) &&
      (node.flags & ts.NodeFlags.BlockScoped) === 0
    ) {
      collectBindingNamesFromDeclarationList(node, bindings);
    }
    node.forEachChild(visit);
  }

  visit(statement);
}

function collectBindingNamesFromDeclarationList(
  declarationList: ts.VariableDeclarationList,
  bindings: Set<string>,
) {
  for (const declaration of declarationList.declarations) {
    collectBindingNames(declaration.name, bindings);
  }
}

function collectBindingNames(name: ts.BindingName, bindings: Set<string>) {
  if (ts.isIdentifier(name)) {
    bindings.add(name.text);
    return;
  }
  for (const element of name.elements) {
    if (ts.isOmittedExpression(element) || element.name === undefined) {
      continue;
    }
    collectBindingNames(element.name, bindings);
  }
}

function isFunctionLikeScopeBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  );
}
