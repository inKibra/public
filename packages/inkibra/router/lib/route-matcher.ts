import type { AnyApiRoute } from './api-route';
import type {
  AnyAccCtx,
  AnyLeafNode,
  AnySegmentNode,
  DeferredOutletNode,
  OutletNode,
  OutletsMap,
  RoutePagePresentationBase,
  SegmentNode,
  SegmentsMap,
} from './app-routes';
import { PARENT, parseNamespacedQuery, type QuerySchema } from './app-routes';
import type { CapabilityDefinitionMap } from './capability';
import type { AnyContextCodec, ContextCodecMap } from './context-codec';

type Validator<T> = (input: unknown) => { success: boolean; data?: T };

type NamespacedQuery = Record<string, Record<string, unknown>>;
type MatchedParams = Record<string, unknown>;

function sameRecord(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(
      ([key, value]) =>
        Object.hasOwn(right, key) && Object.is(value, right[key]),
    )
  );
}

function sameNamespacedQuery(
  left: NamespacedQuery,
  right: NamespacedQuery,
): boolean {
  const leftEntries = Object.entries(left);
  const rightEntries = Object.entries(right);
  return (
    leftEntries.length === rightEntries.length &&
    leftEntries.every(([namespace, values]) => {
      const rightValues = right[namespace];
      return (
        Object.hasOwn(right, namespace) &&
        rightValues !== undefined &&
        sameRecord(values, rightValues)
      );
    })
  );
}

export type MatchableAppRouteNode = {
  readonly __kind: 'appRoute';
  readonly __ctx: unknown;
  readonly __page: RoutePagePresentationBase;
  readonly __outlets: OutletsMap;
  readonly $paths: unknown;
  readonly $pages: unknown;
  readonly __contextCodecs: Record<string, AnyContextCodec>;
  readonly __contextCodecNames: string[];
  readonly __public?: boolean;
};

type MatchContext = {
  pathSegments: string[];
  searchParams: URLSearchParams;
  basePath?: string;
};

type ApiRouteMapForMatcher = Record<string, AnyApiRoute>;
type AnyDeferredOutletNode = DeferredOutletNode<
  ContextCodecMap,
  AnyAccCtx,
  CapabilityDefinitionMap,
  QuerySchema,
  SegmentsMap,
  readonly string[],
  ApiRouteMapForMatcher
>;

type MatchableDeferredOutletNode = {
  readonly __kind: 'deferredOutlet';
  readonly __config: {
    readonly deferred: { readonly selectedKeys: readonly string[] };
  };
  readonly __segments: SegmentsMap;
};

type DeferredSegmentsFromNode<TNode extends MatchableDeferredOutletNode> =
  TNode['__segments'];
export type MatchedDeferred<
  TNode extends MatchableDeferredOutletNode = AnyDeferredOutletNode,
> = {
  kind: 'deferred';
  node: TNode;
  config: TNode['__config']['deferred'];
  outletName: string;
  outletPath: string[];
  pattern: string;
  public: boolean;
  childMatch: MatchedBranchFromSegments<DeferredSegmentsFromNode<TNode>> | null;
};

export type MatchedBranchFromNode<TNode> = TNode extends AnyLeafNode
  ? {
      kind: 'leaf';
      node: TNode;
      params: MatchedParams;
      query: NamespacedQuery;
      capabilityDefinitions: CapabilityDefinitionMap;
      pattern: string;
      outletPath: string[];
      public: boolean;
    }
  : TNode extends SegmentNode<
        string,
        AnyAccCtx,
        infer TOutlets extends OutletsMap,
        RoutePagePresentationBase,
        unknown
      >
    ? {
        kind: 'segment';
        node: TNode;
        params: MatchedParams;
        query: NamespacedQuery;
        pattern: string;
        capabilityDefinitions: CapabilityDefinitionMap;
        outletPath: string[];
        outlets: MatchedOutlets<TOutlets>;
        public: boolean;
      }
    : TNode extends MatchableDeferredOutletNode
      ? MatchedDeferred<TNode>
      : never;

type MatchedOutletFromNode<TNode> =
  TNode extends OutletNode<
    AnyAccCtx,
    CapabilityDefinitionMap,
    QuerySchema,
    infer TSegments
  >
    ? MatchedBranchFromSegments<TSegments> | null
    : TNode extends MatchableDeferredOutletNode
      ? MatchedDeferred<TNode> | null
      : null;

export type MatchedBranchFromSegments<TSegments> =
  TSegments extends Record<string, infer TNode>
    ? MatchedBranchFromNode<TNode>
    : never;

export type MatchedOutlets<TOutlets> = Record<
  string | symbol,
  MatchedBranch | null
> & {
  readonly [K in keyof TOutlets]: MatchedOutletFromNode<TOutlets[K]>;
};

export type MatchedBranch = MatchedBranchFromNode<
  AnyLeafNode | AnySegmentNode | AnyDeferredOutletNode
>;

export type MatchedPageBranch = Exclude<MatchedBranch, MatchedDeferred>;

export function isPageBranch(
  branch: MatchedBranch,
): branch is MatchedPageBranch {
  return branch.kind !== 'deferred';
}

export function isSamePage(
  incoming: MatchedPageBranch,
  committed: MatchedPageBranch,
): boolean {
  return (
    incoming.node === committed.node &&
    sameRecord(incoming.params, committed.params) &&
    sameNamespacedQuery(incoming.query, committed.query)
  );
}

export function outletBranches(
  outlets: Record<string | symbol, MatchedBranch | null>,
): MatchedBranch[] {
  return [
    ...Object.values(outlets).flatMap((branch) => (branch ? [branch] : [])),
    ...Object.getOwnPropertySymbols(outlets).flatMap((key) => {
      const branch = outlets[key];
      return branch ? [branch] : [];
    }),
  ];
}

export type MatchedRoot = {
  node: MatchableAppRouteNode;
  pattern: string;
  outletPath: string[];
  public: boolean;
};

export type MatchRouteShape = {
  publicPrefix: boolean;
  executedPatterns: string[];
  deferredBoundaries: Array<{
    outletName: string;
    outletPath: string[];
    boundaryPattern: string;
    selectedKeys: readonly string[];
    descendantPattern: string | null;
    source: 'executed-public-prefix';
  }>;
  policyInspection: {
    responseCodecKeys: readonly string[];
  };
};

export type MatchResult<
  TTree extends MatchableAppRouteNode | undefined = undefined,
> = {
  root: [TTree] extends [MatchableAppRouteNode]
    ? (MatchedRoot & { node: TTree }) | null
    : MatchedRoot | null;
  outlets: [TTree] extends [MatchableAppRouteNode]
    ? MatchedOutlets<TTree['__outlets']>
    : Record<string | symbol, MatchedBranch | null>;
  routeShape: MatchRouteShape;
};

/**
 * Match a URL against the app route tree (v2).
 * - Ignores outlet names in the path
 * - Supports param segments (":id")
 * - Supports [PARENT] replacement (flattened)
 * - Parallel outlets are matched independently
 */
export function matchAppRoute<TTree extends MatchableAppRouteNode>(
  appRoute: TTree,
  url: URL,
  basePath?: string,
): MatchResult<TTree> {
  const normalized = stripBase(url.pathname, basePath);
  const pathSegments = splitPath(normalized);
  const searchParams = url.searchParams;

  // Check if root has a page (always matches)
  const hasRootPage = appRoute.__page.component;
  const rootPublic = appRoute.__public === true;
  const root: (MatchedRoot & { node: TTree }) | null = hasRootPage
    ? { node: appRoute, pattern: '', outletPath: [], public: rootPublic }
    : null;

  const outlets = matchOutlets<TTree['__outlets']>(
    appRoute.__outlets,
    {
      pathSegments,
      searchParams,
      basePath,
    },
    {},
    {},
    [],
    {},
    rootPublic,
    '',
  );
  return {
    root,
    outlets,
    routeShape: buildRouteShape(appRoute, root, outlets),
  } as MatchResult<TTree>;
}

/**
 * Whether a match reaches a page that spends the whole path. A leaf matches
 * its segment and ignores the rest, so parallel outlets can match a prefix
 * (`/boards` beside `/boards/abc`); a server deciding whether a URL names a
 * page asks this instead: `/pricing/x` matches `/pricing`, but no page spends
 * `x`, so it is not found.
 */
export function matchesWholePath(
  result: Pick<MatchResult, 'outlets'>,
  url: URL,
  basePath?: string,
): boolean {
  const depth = splitPath(stripBase(url.pathname, basePath)).length;
  // A branch's pattern is relative to its outlet: count as it nests.
  const reaches = (branch: MatchedBranch, spent: number): boolean => {
    if (branch.kind === 'deferred') {
      return branch.childMatch !== null && reaches(branch.childMatch, spent);
    }
    const reached = spent + splitPath(branch.pattern).length;
    if (branch.kind === 'segment') {
      return outletBranches(branch.outlets).some((child) =>
        reaches(child, reached),
      );
    }
    return reached === depth;
  };
  return outletBranches(result.outlets).some((branch) => reaches(branch, 0));
}

function stripBase(pathname: string, basePath?: string): string {
  if (!basePath) return pathname;
  if (!pathname.startsWith(basePath)) return pathname;
  const stripped = pathname.slice(basePath.length);
  return stripped.startsWith('/') ? stripped : `/${stripped}`;
}

function splitPath(pathname: string): string[] {
  const normalized = pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!normalized) return [];
  return normalized.split('/');
}

function matchOutlets<TOutlets extends OutletsMap>(
  outlets: TOutlets,
  ctx: MatchContext,
  parentParams: MatchedParams,
  parentQuery: NamespacedQuery,
  outletPath: string[],
  parentCapabilityDefinitions: CapabilityDefinitionMap = {},
  inheritedPublic = false,
  parentPattern = '',
): MatchedOutlets<TOutlets> {
  const result: Record<string | symbol, MatchedBranch | null> = {};

  // 1. Try [PARENT] replacement FIRST - these are "escape hatches" like /new, /edit
  // They should take priority over dynamic segments in named outlets
  let parentMatched = false;
  if (outlets[PARENT]) {
    const parentOutlet = outlets[PARENT];
    if (parentOutlet && parentOutlet.__kind === 'outlet') {
      const outletQuery = buildOutletQuery(
        'parent',
        parentOutlet.__config.querySchema,
        ctx.searchParams,
      );
      const mergedQuery = { ...parentQuery, ...outletQuery };
      const capabilityDefinitions = {
        ...parentCapabilityDefinitions,
        ...(parentOutlet.__config.providesCapabilities ?? {}),
      };
      const branch = matchSegments(
        parentOutlet.__segments,
        ctx.pathSegments,
        parentParams,
        mergedQuery,
        '',
        ctx.searchParams,
        [...outletPath, '[PARENT]'],
        false,
        capabilityDefinitions,
        inheritedPublic,
      );
      result[PARENT] = branch;
      if (branch) {
        parentMatched = true;
      }
    }
  }

  // 2. Match named outlets
  // If [PARENT] matched, named outlets with dynamic segments won't compete
  for (const [outletName, outletNode] of Object.entries(outlets)) {
    if (typeof outletName === 'symbol') continue;
    if (!outletNode) {
      result[outletName] = null;
      continue;
    }
    if (outletNode.__kind === 'deferredOutlet') {
      const outletQuery = buildOutletQuery(
        outletName,
        outletNode.__config.querySchema,
        ctx.searchParams,
      );
      const mergedQuery = { ...parentQuery, ...outletQuery };
      const capabilityDefinitions = {
        ...parentCapabilityDefinitions,
        ...(outletNode.__config.providesCapabilities ?? {}),
      };
      const childMatch = matchSegments(
        outletNode.__segments,
        ctx.pathSegments,
        parentParams,
        mergedQuery,
        '',
        ctx.searchParams,
        [...outletPath, outletName],
        false,
        capabilityDefinitions,
        false,
      );
      result[outletName] = createMatchedDeferred({
        node: outletNode,
        outletName,
        outletPath: [...outletPath, outletName],
        pattern: parentPattern,
        public: inheritedPublic,
        childMatch: childMatch as MatchedBranchFromSegments<
          DeferredSegmentsFromNode<typeof outletNode>
        > | null,
      });
      continue;
    }
    if (outletNode.__kind !== 'outlet') {
      result[outletName] = null;
      continue;
    }
    const outletQuery = buildOutletQuery(
      outletName,
      outletNode.__config.querySchema,
      ctx.searchParams,
    );
    const mergedQuery = { ...parentQuery, ...outletQuery };

    // If [PARENT] already matched a literal, skip dynamic-only outlets
    // to avoid `:postId` matching 'new'
    const capabilityDefinitions = {
      ...parentCapabilityDefinitions,
      ...(outletNode.__config.providesCapabilities ?? {}),
    };
    const branch = matchSegments(
      outletNode.__segments,
      ctx.pathSegments,
      parentParams,
      mergedQuery,
      '',
      ctx.searchParams,
      [...outletPath, outletName],
      parentMatched, // Pass flag to skip dynamic-only matches
      capabilityDefinitions,
      inheritedPublic,
    );
    result[outletName] = branch;
  }

  return result as MatchedOutlets<TOutlets>;
}

function createMatchedDeferred<
  TNode extends MatchableDeferredOutletNode,
>(args: {
  node: TNode;
  outletName: string;
  outletPath: string[];
  pattern: string;
  public: boolean;
  childMatch: MatchedBranchFromSegments<DeferredSegmentsFromNode<TNode>> | null;
}): MatchedDeferred<TNode> {
  return {
    kind: 'deferred',
    node: args.node,
    config: args.node.__config.deferred,
    outletName: args.outletName,
    outletPath: args.outletPath,
    pattern: args.pattern,
    public: args.public,
    childMatch: args.childMatch,
  };
}

function matchSegments<TSegments extends SegmentsMap>(
  segments: TSegments,
  pathSegments: string[],
  parentParams: MatchedParams,
  parentQuery: NamespacedQuery,
  basePattern: string,
  searchParams: URLSearchParams,
  outletPath: string[],
  skipDynamicOnly = false, // If true, only match literals (used when [PARENT] already matched)
  capabilityDefinitions: CapabilityDefinitionMap = {},
  inheritedPublic = false,
): MatchedBranchFromSegments<TSegments> | null {
  // Sort segments: literals first, then dynamics
  // This ensures '/new' matches before '/:id' within the same outlet
  const sortedSegments = Object.entries(segments).sort(([, a], [, b]) => {
    const aIsDynamic = a.path.startsWith(':');
    const bIsDynamic = b.path.startsWith(':');
    if (aIsDynamic && !bIsDynamic) return 1; // b (literal) comes first
    if (!aIsDynamic && bIsDynamic) return -1; // a (literal) comes first
    return 0;
  });

  for (const [, node] of sortedSegments) {
    if (node.__kind === 'leaf' && node.path === '') {
      if (pathSegments.length !== 0) continue;

      return {
        kind: 'leaf',
        node,
        params: parentParams,
        query: parentQuery,
        pattern: basePattern,
        outletPath,
        capabilityDefinitions,
        public: inheritedPublic || node.__public === true,
      } as MatchedBranchFromSegments<TSegments>;
    }

    const pathPiece = pathSegments[0];
    if (pathPiece === undefined) continue;

    const isDynamic = node.path.startsWith(':');

    // If [PARENT] already matched a literal, skip dynamic segments in named outlets
    // This prevents `:postId` from matching 'new' when [PARENT] has a literal 'new'
    if (skipDynamicOnly && isDynamic) continue;

    if (!segmentMatches(node.path, pathPiece)) continue;

    const parsed = addParam(node, parentParams, pathPiece);
    if (!parsed.matched) continue;
    const nextParams = parsed.params;
    const pattern = `${basePattern}/${node.path}`;
    const remaining = pathSegments.slice(1);

    if (node.__kind === 'leaf') {
      // Leaf matches this segment and ignores any remaining path segments.
      // This allows parallel outlets to match prefix paths (e.g., taskPanel matching /boards
      // even when the URL is /boards/abc).
      return {
        kind: 'leaf',
        node,
        params: nextParams,
        query: parentQuery,
        pattern,
        outletPath,
        capabilityDefinitions,
        public: inheritedPublic || node.__public === true,
      } as MatchedBranchFromSegments<TSegments>;
    }

    // segment - always match if the segment itself matches
    // Child outlets may or may not have matches for remaining segments, and that's fine.
    const currentPublic = inheritedPublic || node.__public === true;
    const childOutlets = matchOutlets(
      node.__outlets,
      {
        pathSegments: remaining,
        searchParams,
        basePath: undefined,
      },
      nextParams,
      parentQuery,
      outletPath,
      capabilityDefinitions,
      currentPublic,
      pattern,
    );

    return {
      kind: 'segment',
      node,
      params: nextParams,
      query: parentQuery,
      pattern,
      outletPath,
      capabilityDefinitions,
      outlets: childOutlets,
      public: currentPublic,
    } as MatchedBranchFromSegments<TSegments>;
  }

  return null;
}

function segmentMatches(pattern: string, value: string): boolean {
  if (pattern.startsWith(':')) return value.length > 0;
  return pattern === value;
}

type ParsedParams =
  | { readonly matched: true; readonly params: MatchedParams }
  | { readonly matched: false };

function addParam(
  node: AnyLeafNode | AnySegmentNode,
  params: MatchedParams,
  wireValue: string,
): ParsedParams {
  if (!node.path.startsWith(':')) {
    return { matched: true, params };
  }

  const name = node.path.slice(1);
  const validation = node.__segment?.schema?.param(wireValue);
  if (validation && validation.success === false) {
    return { matched: false };
  }

  return {
    matched: true,
    params: {
      ...params,
      [name]: validation ? validation.data : wireValue,
    },
  };
}

function buildOutletQuery(
  namespace: string,
  schema: QuerySchema | undefined,
  searchParams: URLSearchParams,
): NamespacedQuery {
  if (!schema) return {};
  const namespaced = parseNamespacedQuery(searchParams);
  const raw = namespaced[namespace] ?? {};
  const validated: Record<string, unknown> = {};
  for (const [key, validator] of Object.entries(schema)) {
    const val = raw[key];
    if (val === undefined) continue;
    const res = (validator as Validator<unknown>)(val);
    if (res && (res as any).success !== false) {
      validated[key] = (res as any).data ?? val;
    }
  }
  return { [namespace]: validated };
}

function buildRouteShape(
  appRoute: MatchableAppRouteNode,
  root: MatchedRoot | null,
  outlets: Record<string | symbol, MatchedBranch | null>,
): MatchRouteShape {
  const executedPatterns: string[] = [];
  const deferredBoundaries: MatchRouteShape['deferredBoundaries'] = [];
  let matchedLoci = 0;
  let allExecutedPublic = true;

  if (root) {
    matchedLoci += 1;
    executedPatterns.push(root.pattern);
    allExecutedPublic = root.public;
  }

  const visitBranch = (branch: MatchedBranch): void => {
    matchedLoci += 1;
    allExecutedPublic = allExecutedPublic && branch.public;
    executedPatterns.push(branch.pattern);

    if (branch.kind === 'deferred') {
      deferredBoundaries.push({
        outletName: branch.outletName,
        outletPath: branch.outletPath,
        boundaryPattern: branch.pattern,
        selectedKeys: branch.config.selectedKeys,
        descendantPattern: branch.childMatch?.pattern ?? null,
        source: 'executed-public-prefix',
      });
      return;
    }

    if (branch.kind === 'segment') {
      visitOutlets(branch.outlets);
    }
  };

  const visitOutlets = (
    activeOutlets: Record<string | symbol, MatchedBranch | null>,
  ): void => {
    for (const branch of Object.values(activeOutlets)) {
      if (branch) visitBranch(branch);
    }
    for (const symbolKey of Object.getOwnPropertySymbols(activeOutlets)) {
      const branch = activeOutlets[symbolKey];
      if (branch) visitBranch(branch);
    }
  };

  visitOutlets(outlets);

  return {
    publicPrefix: matchedLoci > 0 && allExecutedPublic,
    executedPatterns,
    deferredBoundaries,
    policyInspection: {
      responseCodecKeys: responseCodecKeys(appRoute),
    },
  };
}

function responseCodecKeys(
  node: { __contextCodecs?: Record<string, { scope?: string }> } | undefined,
): readonly string[] {
  if (!node?.__contextCodecs) return [];
  return Object.entries(node.__contextCodecs)
    .filter(([, codec]) => codec.scope === 'response')
    .map(([codecKey]) => codecKey);
}

// ---------------------------------------------------------------------------
// Schema extraction for query param persistence
// ---------------------------------------------------------------------------

type OutletSchemaMap = Record<string, QuerySchema | undefined>;

/**
 * Extract all active outlet schemas from a match result.
 * Returns a map of outlet path (e.g., "taskPanel", "main.detail") to querySchema.
 *
 * This is used by navigate() to determine which query params should persist:
 * - Params whose outlet path is in the map AND whose key validates against the schema are kept
 * - Params whose outlet path is not in the map (outlet not active) are dropped
 */
export function extractActiveOutletSchemas(
  match: MatchResult,
): OutletSchemaMap {
  const result: OutletSchemaMap = {};

  // Walk all outlets in the match
  for (const [key, branch] of Object.entries(match.outlets)) {
    if (!branch) continue;
    extractSchemasFromBranch(branch, key, result);
  }

  // Also check symbol keys (for [PARENT])
  for (const sym of Object.getOwnPropertySymbols(match.outlets)) {
    const branch = match.outlets[sym];
    if (!branch) continue;
    // [PARENT] outlets don't have their own query namespace - they use parent's
    // So we skip them for schema extraction
  }

  return result;
}

function extractSchemasFromBranch(
  branch: MatchedBranch,
  outletPath: string,
  result: OutletSchemaMap,
): void {
  // Get the schema from the node's outlet config if available
  // Note: The schema is stored at the outlet level, not at segment/leaf level
  // So we extract it from the outletPath we've already collected

  // For now, we need to look up the schema from the matched node
  // The outlet schema is stored in OutletNode.__config.querySchema
  // But MatchedBranch stores LeafNode or SegmentNode, not OutletNode

  // The outletPath in MatchedBranch tells us the outlet chain
  // For a branch with outletPath ['main', 'detail'], the namespaced query is "main.detail.paramName"

  // Since the branch itself doesn't carry the schema, we mark the outlet path as active
  // The actual schema validation happens in filterQueryParams using the route tree
  result[outletPath] = undefined; // Mark as active (schema lookup happens separately)

  if (branch.kind === 'deferred') {
    if (branch.childMatch) {
      extractSchemasFromBranch(branch.childMatch, outletPath, result);
    }
    return;
  }

  // Recurse into child outlets for segments
  if (branch.kind === 'segment') {
    for (const [childKey, childBranch] of Object.entries(branch.outlets)) {
      if (!childBranch) continue;
      const childPath = outletPath ? `${outletPath}.${childKey}` : childKey;
      extractSchemasFromBranch(childBranch, childPath, result);
    }
    // Also check symbol keys
    for (const sym of Object.getOwnPropertySymbols(branch.outlets)) {
      const childBranch = branch.outlets[sym];
      if (!childBranch) continue;
      // [PARENT] doesn't add to outlet path
    }
  }
}

/**
 * Filter current query params based on which outlets are active in the new route.
 *
 * Rules:
 * - Keep param if its outlet path exists in activeOutlets
 * - Drop param if its outlet path is not active
 * - Non-namespaced params (no dot) are always dropped
 *
 * @param currentParams Current URLSearchParams
 * @param activeOutletPaths Set of active outlet paths (e.g., "taskPanel", "main.detail")
 * @param routeTree The route tree for schema validation (optional, for value validation)
 * @returns Filtered params as URLSearchParams
 */
export function filterQueryParamsForNavigation(
  currentParams: URLSearchParams,
  activeOutletPaths: Set<string>,
): URLSearchParams {
  const result = new URLSearchParams();

  for (const [fullKey, value] of currentParams.entries()) {
    // Parse the namespaced key: "taskPanel.taskId" -> ["taskPanel", "taskId"]
    // or "main.detail.showCompleted" -> outlet path "main.detail", param "showCompleted"

    const parts = fullKey.split('.');
    if (parts.length < 2) {
      // Non-namespaced param (no dot) - drop it
      continue;
    }

    // Find the longest matching outlet path
    // Try "main.detail" first, then "main"
    let outletPath = '';
    for (let i = parts.length - 1; i >= 1; i--) {
      const candidatePath = parts.slice(0, i).join('.');
      if (activeOutletPaths.has(candidatePath)) {
        outletPath = candidatePath;
        break;
      }
    }

    if (!outletPath) {
      // No matching outlet path - drop this param
      continue;
    }

    // Outlet is active - keep the param
    // Note: We could add schema validation here if we have access to the schema
    result.set(fullKey, value);
  }

  return result;
}

/**
 * Get active outlet paths from a match result.
 * Returns a Set of outlet paths like "taskPanel", "main", "main.detail"
 */
export function getActiveOutletPaths(match: MatchResult): Set<string> {
  const paths = new Set<string>();

  for (const [key, branch] of Object.entries(match.outlets)) {
    if (!branch) continue;
    collectOutletPaths(branch, key, paths);
  }

  return paths;
}

function collectOutletPaths(
  branch: MatchedBranch,
  currentPath: string,
  paths: Set<string>,
): void {
  paths.add(currentPath);

  if (branch.kind === 'deferred') {
    if (branch.childMatch) {
      collectOutletPaths(branch.childMatch, currentPath, paths);
    }
    return;
  }

  if (branch.kind === 'segment') {
    for (const [childKey, childBranch] of Object.entries(branch.outlets)) {
      if (!childBranch) continue;
      const childPath = `${currentPath}.${childKey}`;
      collectOutletPaths(childBranch, childPath, paths);
    }
  }
}
