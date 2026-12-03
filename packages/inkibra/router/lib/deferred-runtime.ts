import {
  type ApiRouteImplementations,
  type ApiRouteMap,
  selectApiRouteImplementations,
} from './app-route';
import type { DeferredConfig } from './app-routes';
import type { InitialLoaderData } from './app-shell-shared';
import type { ContextCodecMap } from './context-codec';
import {
  buildSelectedContextPair,
  type ContextPair,
  type ContextRuntimeDeps,
} from './context-runtime';
import type {
  MatchedBranch,
  MatchedDeferred,
  MatchResult,
} from './route-matcher';
import { loadMatchedBranches } from './runtime';
import {
  isStrategyComponent,
  preloadComponent,
  type StrategyComponentRef,
} from './strategy';

export type DeferredRuntime<
  TCodecs extends ContextCodecMap,
  TAllApi extends ApiRouteMap,
> = ContextRuntimeDeps<TCodecs> & {
  readonly apiImplementations: ApiRouteImplementations<TAllApi>;
};

export type DeferredFlowResult<
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
> = {
  materialized: ContextPair<TCodecs, TSelected[number]>;
  childLoaderData: InitialLoaderData;
};

const assertDeferredSelectedContextsReady = <
  TCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TCodecs, string>[],
>(
  selectedKeys: TSelected,
  materialized: ContextPair<TCodecs, TSelected[number]>,
) => {
  for (const selectedKey of selectedKeys) {
    const result = materialized.ctxResult[selectedKey];
    if (!result) {
      throw new Error(
        `Deferred context "${selectedKey}" was not materialized after resolver`,
      );
    }
    if (result.type !== 'Ok') {
      throw new Error(
        `Deferred context "${selectedKey}" failed to decode after resolver`,
      );
    }
    if (
      result.decodeWarnings.some(
        (warning) => warning.type === 'ContextNotFound',
      )
    ) {
      throw new Error(
        `Deferred context "${selectedKey}" was missing after resolver`,
      );
    }
  }
};

const collectStrategyComponentsFromBranch = (
  branch: MatchedBranch,
  components: StrategyComponentRef[],
) => {
  if (branch.kind === 'deferred') {
    if (branch.childMatch) {
      collectStrategyComponentsFromBranch(branch.childMatch, components);
    }
    return;
  }

  if (isStrategyComponent(branch.node.__page.component)) {
    components.push(branch.node.__page.component);
  }

  if (branch.kind === 'segment') {
    const stringValues = Object.values(branch.outlets);
    const symbolValues = Object.getOwnPropertySymbols(branch.outlets).map(
      (symbolKey) => branch.outlets[symbolKey],
    );
    for (const child of [...stringValues, ...symbolValues]) {
      if (child) collectStrategyComponentsFromBranch(child, components);
    }
  }
};

export const preloadDeferredChildMatch = async (childMatch: MatchedBranch) => {
  const components: StrategyComponentRef[] = [];
  collectStrategyComponentsFromBranch(childMatch, components);
  if (components.length > 0) {
    await Promise.all(components.map(preloadComponent));
  }
};

export async function loadDeferredChildMatch<
  TCodecs extends ContextCodecMap,
  TAllApi extends ApiRouteMap,
>(args: {
  outletName: string;
  childMatch: MatchedBranch;
  runtime: DeferredRuntime<TCodecs, TAllApi>;
  materialized: ContextPair<TCodecs>;
}): Promise<InitialLoaderData> {
  await preloadDeferredChildMatch(args.childMatch);
  const deferredMatch: MatchResult = {
    root: null,
    outlets: { [args.outletName]: args.childMatch },
    routeShape: {
      publicPrefix: false,
      executedPatterns: [],
      deferredBoundaries: [],
      policyInspection: { responseCodecKeys: [] },
    },
  };
  const loaderResults = await loadMatchedBranches(deferredMatch, {
    apiImplementations: args.runtime.apiImplementations,
    readContext: () => args.materialized.ctx,
    readContextResult: () => args.materialized.ctxResult,
  });
  const loaderData: InitialLoaderData = {};
  for (const result of loaderResults) {
    loaderData[result.key] = result.result;
  }
  return loaderData;
}

type DeferredFlowArgs<
  TConfigCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TConfigCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TAllCodecs extends TConfigCodecs,
  TAllApi extends TResolverApi,
> = {
  config: DeferredConfig<TConfigCodecs, TSelected, TResolverApi>;
  outletName: string;
  childMatch: MatchedBranch | null;
  runtime: DeferredRuntime<TAllCodecs, TAllApi>;
};

async function runDeferredFlowCore<
  TConfigCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TConfigCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TAllCodecs extends TConfigCodecs,
  TAllApi extends TResolverApi,
>(
  args: DeferredFlowArgs<
    TConfigCodecs,
    TSelected,
    TResolverApi,
    TAllCodecs,
    TAllApi
  >,
): Promise<DeferredFlowResult<TConfigCodecs, TSelected>> {
  const runtime = args.runtime;
  const bootstrap = buildSelectedContextPair<TConfigCodecs, TSelected>(
    args.config.selectedKeys,
    runtime,
  );
  const resolverApi = selectApiRouteImplementations<TResolverApi, TAllApi>(
    args.config.apiRoutes,
    runtime.apiImplementations,
  );
  await args.config.resolve({
    ctx: bootstrap.ctx,
    ctxResult: bootstrap.ctxResult,
    api: resolverApi,
  });
  const materialized = buildSelectedContextPair<TConfigCodecs, TSelected>(
    args.config.selectedKeys,
    runtime,
  );
  assertDeferredSelectedContextsReady(args.config.selectedKeys, materialized);
  if (!args.childMatch) {
    return { materialized, childLoaderData: {} };
  }
  const childLoaderData = await loadDeferredChildMatch({
    outletName: args.outletName,
    childMatch: args.childMatch,
    runtime,
    materialized,
  });
  return { materialized, childLoaderData };
}

export function runDeferredFlow<
  TAllCodecs extends ContextCodecMap,
  const TSelected extends readonly Extract<keyof TAllCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TAllApi extends TResolverApi,
>(args: {
  config: Pick<
    DeferredConfig<NoInfer<TAllCodecs>, TSelected, TResolverApi>,
    'selectedKeys' | 'apiRoutes'
  > &
    DeferredConfig<
      NoInfer<TAllCodecs>,
      NoInfer<TSelected>,
      NoInfer<TResolverApi>
    >;
  outletName: string;
  childMatch: MatchedBranch | null;
  runtime: DeferredRuntime<TAllCodecs, TAllApi>;
}): Promise<DeferredFlowResult<TAllCodecs, TSelected>> {
  return runDeferredFlowCore<
    TAllCodecs,
    TSelected,
    TResolverApi,
    TAllCodecs,
    TAllApi
  >(args);
}

export function runMatchedDeferredFlow<
  TConfigCodecs extends ContextCodecMap,
  TSelected extends readonly Extract<keyof TConfigCodecs, string>[],
  TResolverApi extends ApiRouteMap,
  TConfig extends DeferredConfig<TConfigCodecs, TSelected, TResolverApi>,
  TAllCodecs extends TConfigCodecs,
  TAllApi extends TResolverApi,
>(args: {
  branch: MatchedDeferred & { readonly config: TConfig };
  outletName: string;
  childMatch: MatchedBranch | null;
  runtime: DeferredRuntime<TAllCodecs, TAllApi>;
}): Promise<DeferredFlowResult<TConfigCodecs, TSelected>> {
  return runDeferredFlowCore<
    TConfigCodecs,
    TSelected,
    TResolverApi,
    TAllCodecs,
    TAllApi
  >({
    config: args.branch.config,
    outletName: args.outletName,
    childMatch: args.childMatch,
    runtime: args.runtime,
  });
}
