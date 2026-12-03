/**
 * A render phase, independent of any presentation: what is committed (its
 * match and loader data) and, during a navigation, what is coming. The
 * skeleton decision lives here too: a pending match shows only when every
 * page it would replace has a placeholder (`skeleton`); otherwise the
 * committed match stays until the navigation commits. The React renderer
 * (`render.tsx`) and the NSH binding both read it.
 */
import type { InitialLoaderData } from './app-shell-shared';
import { pageHasPlaceholder } from './app-routes';
import {
  isPageBranch,
  isSamePage,
  type MatchableAppRouteNode,
  type MatchedBranch,
  type MatchResult,
  outletBranches,
} from './route-matcher';
import { PARENT } from './app-routes';

export type RenderTree = MatchableAppRouteNode;

export type CommittedRender<TTree extends RenderTree> = {
  readonly kind: 'committed';
  readonly match: MatchResult<TTree>;
  readonly loaderData: InitialLoaderData;
};

export type RenderPhase<TTree extends RenderTree> =
  | CommittedRender<TTree>
  | {
      readonly kind: 'pending';
      readonly incoming: MatchResult<TTree>;
      readonly committed: CommittedRender<TTree>;
    };

export function effectiveBranch(branch: MatchedBranch): MatchedBranch {
  return branch.kind === 'segment' && branch.outlets[PARENT]
    ? effectiveBranch(branch.outlets[PARENT])
    : branch;
}

export function findBranch(
  outlets: Record<string | symbol, MatchedBranch | null>,
  outletPath: string[],
): MatchedBranch | null {
  for (const branch of outletBranches(outlets)) {
    const effective = effectiveBranch(branch);
    if (
      effective.outletPath.length === outletPath.length &&
      effective.outletPath.every((part, index) => part === outletPath[index])
    ) {
      return effective;
    }
  }
  return null;
}

export const EMPTY_MATCHED_OUTLETS: Record<
  string | symbol,
  MatchedBranch | null
> = {};

/**
 * Whether a page has a placeholder to show while it loads. The React host
 * reads the route's `skeleton`; a host may supply its own (the NSH binding
 * reads the skeleton a page's own module exports).
 */
export type PlaceholderResolver = (
  page: Parameters<typeof pageHasPlaceholder>[0],
) => boolean;

function canRenderPendingBranch(
  incomingBranch: MatchedBranch | null,
  committedOutlets: Record<string | symbol, MatchedBranch | null>,
  hasPlaceholder: PlaceholderResolver,
): boolean {
  if (!incomingBranch) return false;
  const incoming = effectiveBranch(incomingBranch);
  if (!isPageBranch(incoming)) return false;
  const committed = findBranch(committedOutlets, incoming.outletPath);
  if (!committed || !isPageBranch(committed)) {
    return hasPlaceholder(incoming.node.__page);
  }
  if (!isSamePage(incoming, committed)) {
    return hasPlaceholder(incoming.node.__page);
  }
  if (incoming.kind !== 'segment' || committed.kind !== 'segment') return true;
  const incomingChildren = outletBranches(incoming.outlets);
  const committedChildren = outletBranches(committed.outlets);
  return (
    incomingChildren.every((child) =>
      canRenderPendingBranch(child, committed.outlets, hasPlaceholder),
    ) &&
    committedChildren.every(
      (child) =>
        findBranch(incoming.outlets, effectiveBranch(child).outletPath) !==
        null,
    )
  );
}

export function canRenderPending<TTree extends RenderTree>(
  incoming: MatchResult<TTree>,
  committed: MatchResult<TTree>,
  hasPlaceholder: PlaceholderResolver = pageHasPlaceholder,
): boolean {
  if (
    incoming.root &&
    committed.root &&
    incoming.root.node !== committed.root.node
  ) {
    return hasPlaceholder(incoming.root.node.__page);
  }
  if (Boolean(incoming.root) !== Boolean(committed.root)) return false;
  const incomingOutlets = outletBranches(incoming.outlets);
  const committedOutlets = outletBranches(committed.outlets);
  return (
    incomingOutlets.every((branch) =>
      canRenderPendingBranch(branch, committed.outlets, hasPlaceholder),
    ) &&
    committedOutlets.every(
      (branch) =>
        findBranch(incoming.outlets, effectiveBranch(branch).outletPath) !==
        null,
    )
  );
}
