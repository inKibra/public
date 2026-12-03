import { realpathSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve, sep } from 'node:path';
import {
  createHighlighter,
  type BundledLanguage,
  type Highlighter,
} from 'shiki';
import * as ts from 'tsrs/ast';
import { createSourceFileScope } from '@inkibra/build-pack/tsrs-syntax';
import { escapeHtml } from '../runtime/html';
import type { StoryRecord } from '../types';

const SOURCE_THEME = 'github-light';
const SOURCE_LANGS = [
  'tsx',
  'typescript',
  'jsx',
  'javascript',
  'css',
  'json',
] as const satisfies readonly BundledLanguage[];

let highlighterPromise: Promise<Highlighter> | undefined;

function getHighlighter(): Promise<Highlighter> {
  highlighterPromise ??= createHighlighter({
    themes: [SOURCE_THEME],
    langs: [...SOURCE_LANGS],
  });
  return highlighterPromise;
}

function languageForFile(fileName: string): BundledLanguage {
  if (fileName.endsWith('.tsx')) return 'tsx';
  if (fileName.endsWith('.jsx')) return 'jsx';
  if (fileName.endsWith('.css')) return 'css';
  if (fileName.endsWith('.json')) return 'json';
  if (
    fileName.endsWith('.js') ||
    fileName.endsWith('.mjs') ||
    fileName.endsWith('.cjs')
  ) {
    return 'javascript';
  }
  return 'typescript';
}

type SourceFiles = ReturnType<typeof createSourceFileScope>;

function readSource(files: SourceFiles, path: string) {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  return files.parse(path, text);
}

function realpath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

/** The file a relative import names, resolved as the bundler resolves it. */
function resolveImport(
  specifier: string,
  fromFile: string,
): string | undefined {
  try {
    return Bun.resolveSync(specifier, dirname(fromFile));
  } catch {
    return undefined;
  }
}

function localImports(source: ts.SourceFile, root: string) {
  const imports: { label: string; path: string; names: string[] }[] = [];
  for (const statement of source.statements) {
    if (
      (!ts.isImportDeclaration(statement) &&
        !ts.isExportDeclaration(statement)) ||
      !statement.moduleSpecifier ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    ) {
      continue;
    }
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const resolved = resolveImport(specifier, source.fileName);
    if (!resolved) continue;
    const path = realpath(resolved);
    if (
      !path.startsWith(root + sep) ||
      path.includes(sep + 'node_modules' + sep)
    ) {
      continue;
    }
    const label =
      ts.isImportDeclaration(statement) && statement.importClause
        ? statement.importClause.getText(source)
        : specifier;
    const clause = ts.isImportDeclaration(statement)
      ? statement.importClause
      : undefined;
    const names = clause?.name ? [clause.name.text] : [];
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      names.push(
        ...clause.namedBindings.elements.flatMap((binding) =>
          binding.propertyName
            ? [binding.name.text, binding.propertyName.text]
            : [binding.name.text],
        ),
      );
    }
    imports.push({ label, path, names });
  }
  return imports;
}

function sourceUrl(story: StoryRecord, view: string, trail = '') {
  return (
    '/__sb/source?' + new URLSearchParams({ story: story.id, view, trail })
  );
}

async function sourceBlock(text: string, fileName: string): Promise<string> {
  const highlighter = await getHighlighter();
  const lang = languageForFile(fileName);
  try {
    return highlighter.codeToHtml(text, {
      lang,
      theme: SOURCE_THEME,
    });
  } catch {
    return highlighter.codeToHtml(text, {
      lang: 'typescript',
      theme: SOURCE_THEME,
    });
  }
}

const SOURCE_PAGE_STYLES = `
  *, *::before, *::after { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    color: #111827;
    background: #ffffff;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    line-height: 1.5;
  }
  h1 { margin: 0 0 4px; font-size: 1.25rem; }
  h2 { margin: 24px 0 8px; font-size: 1rem; }
  p { margin: 0 0 12px; color: #4b5563; font-size: 0.875rem; }
  nav { margin: 12px 0 20px; font-size: 0.875rem; }
  nav a { color: #1d4ed8; text-decoration: none; }
  nav a:hover { text-decoration: underline; }
  code:not(.shiki code) {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 0.8125rem;
    background: #f3f4f6;
    padding: 0.1em 0.35em;
    border-radius: 4px;
  }
  details {
    margin: 16px 0 20px;
    padding: 12px 14px;
    border: 1px solid #e5e7eb;
    border-radius: 8px;
    background: #f9fafb;
  }
  details summary {
    cursor: pointer;
    font-size: 0.8125rem;
    font-weight: 600;
    color: #374151;
  }
  details ul {
    margin: 10px 0 0;
    padding-left: 18px;
  }
  details li {
    margin: 4px 0;
    font-size: 0.8125rem;
  }
  details small {
    color: #6b7280;
    margin-left: 6px;
  }
  pre.shiki {
    margin: 0 0 16px;
    padding: 16px;
    overflow: auto;
    border: 1px solid #e5e7eb;
    border-radius: 8px;
    font-size: 12.5px;
    line-height: 1.55;
  }
  pre.shiki code {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
  }
`.trim();

export async function renderStorySource(
  packageRoot: string,
  story: StoryRecord,
  url: URL,
  workspaceOrigin?: string,
): Promise<Response> {
  const root = realpath(packageRoot);
  const storyPath = resolve(root, story.filePath);
  const realStoryPath = realpath(storyPath);
  if (!realStoryPath.startsWith(root + sep)) {
    return new Response('Story source is outside this package.', {
      status: 403,
    });
  }
  const requestedView = url.searchParams.get('view');
  const view =
    requestedView === 'api' || requestedView === 'implementation'
      ? requestedView
      : 'usage';
  let trail = view === 'usage' ? '' : (url.searchParams.get('trail') ?? '');
  if (trail.length > 256 || (trail !== '' && !/^\d+(\.\d+)*$/.test(trail))) {
    return new Response('Invalid source selection.', { status: 400 });
  }
  const files = createSourceFileScope();
  try {
    let source = readSource(files, realStoryPath);
    if (!source)
      return new Response('Story source is unavailable.', {
        status: 404,
      });
    if (view !== 'usage' && trail === '') {
      const primary = story.meta.components?.[0];
      const index =
        primary === undefined
          ? -1
          : localImports(source, root).findIndex((entry) =>
              entry.names.includes(primary),
            );
      if (index !== -1) trail = String(index);
    }
    for (const index of trail === '' ? [] : trail.split('.')) {
      const entry = localImports(source, root)[Number(index)];
      if (!entry) {
        return new Response(
          'Source selection is no longer available. Reopen from the story.',
          { status: 404 },
        );
      }
      source = readSource(files, entry.path);
      if (!source) {
        return new Response('Component source is unavailable.', {
          status: 404,
        });
      }
    }
    const imports = localImports(source, root);
    const links = imports
      .map((entry, index) => {
        const nextTrail = trail === '' ? String(index) : trail + '.' + index;
        return (
          '<li><a href="' +
          escapeHtml(
            sourceUrl(
              story,
              view === 'api' ? 'api' : 'implementation',
              nextTrail,
            ),
          ) +
          '">' +
          escapeHtml(entry.label) +
          '</a> <small>' +
          escapeHtml(relative(root, entry.path)) +
          '</small></li>'
        );
      })
      .join('');
    const declarations = source.statements.filter(
      (statement) =>
        ts.isTypeAliasDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement),
    );
    const content =
      view === 'api'
        ? declarations.length > 0
          ? (
              await Promise.all(
                declarations.map((statement) =>
                  sourceBlock(statement.getText(source), source.fileName),
                ),
              )
            ).join('')
          : '<p>No standalone type declarations in this module. Inspect its implementation for inferred or inline props, or follow the imported owner below.</p>'
        : await sourceBlock(source.text, source.fileName);
    const title =
      view === 'usage'
        ? 'Usage'
        : view === 'api'
          ? 'Props / API'
          : 'Implementation';
    const body =
      '<h1>' +
      escapeHtml(story.meta.label) +
      '</h1>' +
      '<p>' +
      escapeHtml(
        story.kind + ' · ' + (story.meta.category ?? 'Uncategorized'),
      ) +
      '</p>' +
      '<nav aria-label="Source views">' +
      '<a href="' +
      escapeHtml(sourceUrl(story, 'usage')) +
      '">Usage</a> · ' +
      '<a href="' +
      escapeHtml(sourceUrl(story, 'api', trail)) +
      '">Props / API</a> · ' +
      '<a href="' +
      escapeHtml(sourceUrl(story, 'implementation', trail)) +
      '">Implementation</a></nav>' +
      '<h2>' +
      title +
      '</h2><p><code>' +
      escapeHtml(relative(root, source.fileName)) +
      '</code></p>' +
      (view === 'usage'
        ? '<p>Actual story module, including its JSX, fixture state and export <code>' +
          escapeHtml(story.exportName) +
          '</code>. This is source, not serialized live props.</p>'
        : view === 'api'
          ? '<p>Type declarations copied directly from the selected source. Props, inherited contracts and helper types remain distinct; imported types belong to their linked owner. Story controls are not component props.</p>'
          : '<p>Actual implementation source. Follow local imports to inspect participating components and styles.</p>') +
      '<details open><summary>Participating source modules</summary>' +
      (links
        ? '<ul>' + links + '</ul>'
        : '<p>No package-local source imports.</p>') +
      '</details>' +
      content;
    return new Response(
      '<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
        escapeHtml(title + ' — ' + story.meta.label) +
        '</title><style>' +
        SOURCE_PAGE_STYLES +
        '</style></head><body>' +
        body +
        '</body></html>',
      {
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'self'${workspaceOrigin ? ` ${new URL(workspaceOrigin).origin}` : ''}; base-uri 'none'`,
          'X-Content-Type-Options': 'nosniff',
        },
      },
    );
  } finally {
    files.dispose();
  }
}
