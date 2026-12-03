import { serializeError } from '@inkibra/error-base';
import { StatusCode } from '../constants/status-code';
import type { ApiRouteImplementations, ApiRouteMap } from './app-route';
import {
  EMPTY_PUBLIC_CTX,
  EMPTY_PUBLIC_CTX_RESULT,
  filterPublicLoaderApi,
} from './public-route-runtime';
import { PARENT } from './app-routes';
import { SerializableResult } from './result';
import type { MatchedBranch, MatchResult } from './route-matcher';

type LoadOptions = {
  apiImplementations?: ApiRouteImplementations<ApiRouteMap>;
  readContext?: (...args: readonly unknown[]) => Promise<unknown> | unknown;
  readContextResult?: (
    ...args: readonly unknown[]
  ) => Promise<unknown> | unknown;
  publicExecution?: boolean;
};

type LoaderArgs = {
  params: Record<string, unknown>;
  query: Record<string, Record<string, unknown>>;
  ctx: unknown;
  ctxResult: unknown;
};

type RuntimeLoader = {
  load: (
    api: ApiRouteImplementations<ApiRouteMap>,
    args: LoaderArgs,
  ) => Promise<SerializableResult<unknown, unknown>>;
};

type RuntimePage = {
  __ctx?: unknown;
  apiRoutes?: ApiRouteMap;
  loader?: RuntimeLoader;
};

type PublicMatch = {
  public?: boolean;
};

type DeferredBranch = {
  kind: 'deferred';
};

type WalkableBranch =
  (MatchedBranch & PublicMatch) | (DeferredBranch & PublicMatch);

/**
 * Convert a runtime error to a SerializableResult error
 */
function runtimeErrorToResult(
  err: unknown,
): SerializableResult<unknown, unknown> {
  const { message } = serializeError(err);
  return SerializableResult.toErr(
    { type: 'RuntimeError', message },
    StatusCode.INTERNAL_SERVER_ERROR,
  );
}

export async function loadMatchedBranches(
  match: MatchResult,
  options: LoadOptions = {},
): Promise<LoaderResult[]> {
  const publicExecution =
    options.publicExecution ?? match.routeShape.publicPrefix;
  const results: LoaderResult[] = [];
  const tasks: Promise<void>[] = [];

  // Handle root page loader
  if (match.root) {
    const rootMatch = match.root;
    const rootPage = getNodePage(rootMatch.node);
    if (rootPage?.loader?.load) {
      const rootLoader = rootPage.loader;
      const loaderPage = rootPage;
      tasks.push(
        (async () => {
          try {
            const isPublic = publicExecution;
            const { ctx, ctxResult, apiImpl } = await buildLoaderInputs(
              loaderPage,
              isPublic,
              options,
            );
            const res = await rootLoader.load(apiImpl, {
              params: {},
              query: {},
              ctx,
              ctxResult,
            });
            results.push({
              key: buildKey(rootMatch.pattern, rootMatch.outletPath),
              pattern: rootMatch.pattern,
              outletPath: rootMatch.outletPath,
              result: res,
            });
          } catch (err) {
            results.push({
              key: buildKey(rootMatch.pattern, rootMatch.outletPath),
              pattern: rootMatch.pattern,
              outletPath: rootMatch.outletPath,
              result: runtimeErrorToResult(err),
            });
          }
        })(),
      );
    }
  }

  function walk(branch: WalkableBranch | null) {
    if (!branch) return;
    if (branch.kind === 'deferred') return;
    if (branch.kind === 'leaf') {
      const page = getNodePage(branch.node);
      if (page?.loader?.load) {
        const loader = page.loader;
        const loaderPage = page;
        tasks.push(
          (async () => {
            try {
              const isPublic = publicExecution;
              const { ctx, ctxResult, apiImpl } = await buildLoaderInputs(
                loaderPage,
                isPublic,
                options,
              );
              const res = await loader.load(apiImpl, {
                params: branch.params,
                query: branch.query,
                ctx,
                ctxResult,
              });
              results.push({
                key: buildKey(branch.pattern, branch.outletPath),
                pattern: branch.pattern,
                outletPath: branch.outletPath,
                result: res,
              });
            } catch (err) {
              results.push({
                key: buildKey(branch.pattern, branch.outletPath),
                pattern: branch.pattern,
                outletPath: branch.outletPath,
                result: runtimeErrorToResult(err),
              });
            }
          })(),
        );
      }
    } else {
      const page = getNodePage(branch.node);
      if (page?.loader?.load) {
        const loader = page.loader;
        const loaderPage = page;
        tasks.push(
          (async () => {
            try {
              const isPublic = publicExecution;
              const { ctx, ctxResult, apiImpl } = await buildLoaderInputs(
                loaderPage,
                isPublic,
                options,
              );
              const res = await loader.load(apiImpl, {
                params: branch.params,
                query: branch.query,
                ctx,
                ctxResult,
              });
              results.push({
                key: buildKey(branch.pattern, branch.outletPath),
                pattern: branch.pattern,
                outletPath: branch.outletPath,
                result: res,
              });
            } catch (err) {
              results.push({
                key: buildKey(branch.pattern, branch.outletPath),
                pattern: branch.pattern,
                outletPath: branch.outletPath,
                result: runtimeErrorToResult(err),
              });
            }
          })(),
        );
      }
      for (const child of outletBranches(branch.outlets)) {
        walk(child);
      }
    }
  }

  for (const outlet of outletBranches(match.outlets)) {
    walk(outlet);
  }

  await Promise.all(tasks);
  return results;
}

/** A branch's outlets, its `[PARENT]` replacement (a symbol key) included. */
function outletBranches(
  outlets: Readonly<Record<string | symbol, WalkableBranch | null | undefined>>,
): Array<WalkableBranch | null> {
  return [...Object.values(outlets), outlets[PARENT]].map(
    (branch) => branch ?? null,
  );
}

async function buildLoaderInputs(
  page: RuntimePage,
  isPublic: boolean,
  options: LoadOptions,
): Promise<{
  ctx: unknown;
  ctxResult: unknown;
  apiImpl: ApiRouteImplementations<ApiRouteMap>;
}> {
  const ctx = isPublic
    ? EMPTY_PUBLIC_CTX
    : ((await options.readContext?.()) ?? page.__ctx ?? {});
  const ctxResult = isPublic
    ? EMPTY_PUBLIC_CTX_RESULT
    : ((await options.readContextResult?.()) ?? {});
  const implementations = options.apiImplementations ?? {};
  const apiImpl = isPublic
    ? filterPublicLoaderApi(page.apiRoutes ?? {}, implementations)
    : implementations;
  return { ctx, ctxResult, apiImpl };
}

function getNodePage(node: unknown): RuntimePage | undefined {
  if (typeof node !== 'object' || node === null || !('__page' in node)) {
    return undefined;
  }
  const page = node.__page;
  return isRuntimePage(page) ? page : undefined;
}

function isRuntimePage(page: unknown): page is RuntimePage {
  return typeof page === 'object' && page !== null;
}

export type LoaderResult = {
  key: string;
  pattern: string;
  outletPath: string[];
  /** The SerializableResult from the loader (or a RuntimeError result if loader threw) */
  result: SerializableResult<unknown, unknown>;
};

function buildKey(pattern: string, outletPath: string[]): string {
  const outletPart = outletPath.length ? `::${outletPath.join('.')}` : '';
  return `${pattern}${outletPart}`;
}
