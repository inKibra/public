import type { MatchedBranch, MatchResult } from './route-matcher';
import {
  getImportPath,
  isStrategyComponent,
  isSyncStrategyComponent,
  preloadComponent,
  type StrategyComponentRef,
} from './strategy';

function readStrategyComponent(
  node: unknown,
): StrategyComponentRef | undefined {
  if (!node || typeof node !== 'object' || !('__page' in node))
    return undefined;
  const page = node.__page;
  if (!page || typeof page !== 'object' || !('component' in page))
    return undefined;
  return isStrategyComponent(page.component) ? page.component : undefined;
}

/** Collect all strategy components from a matched route tree. */
function collectComponentsFromMatch(
  match: MatchResult,
): StrategyComponentRef[] {
  const components: StrategyComponentRef[] = [];

  if (match.root) {
    const rootComponent = readStrategyComponent(match.root.node);
    if (rootComponent) components.push(rootComponent);
  }

  function visitBranch(branch: MatchedBranch) {
    const component = readStrategyComponent(branch.node);
    if (component) components.push(component);
    if (branch.kind === 'segment') {
      const stringValues = Object.values(branch.outlets);
      const symbolValues = Object.getOwnPropertySymbols(branch.outlets).map(
        (symbol) => branch.outlets[symbol],
      );
      for (const child of [...stringValues, ...symbolValues]) {
        if (child) visitBranch(child);
      }
    }
  }

  const stringValues = Object.values(match.outlets);
  const symbolValues = Object.getOwnPropertySymbols(match.outlets).map(
    (symbol) => match.outlets[symbol],
  );
  for (const branch of [...stringValues, ...symbolValues]) {
    if (branch) visitBranch(branch);
  }

  return components;
}

export async function preloadMatchedComponents(
  match: MatchResult,
): Promise<void> {
  const components = collectComponentsFromMatch(match);
  if (components.length > 0) {
    await Promise.all(components.map(preloadComponent));
  }
}

function resolveChunkUrl(
  importPath: string,
  chunkMap: Record<string, string>,
): string | undefined {
  const exact = chunkMap[importPath];
  if (exact) return exact;

  const basename = importPath.slice(importPath.lastIndexOf('/') + 1);
  const candidates = Object.entries(chunkMap).filter(
    ([candidate]) =>
      candidate.slice(candidate.lastIndexOf('/') + 1) === basename,
  );
  return candidates.length === 1 ? candidates[0]?.[1] : undefined;
}

export function collectSyncChunkUrls(
  match: MatchResult,
  chunkMap: Record<string, string>,
): string[] {
  const components = collectComponentsFromMatch(match);
  const urls: string[] = [];

  for (const component of components) {
    if (!isSyncStrategyComponent(component)) continue;

    const importPath = getImportPath(component);
    if (!importPath) continue;
    const chunkUrl = resolveChunkUrl(importPath, chunkMap);
    if (chunkUrl) urls.push(chunkUrl);
  }

  return urls;
}
