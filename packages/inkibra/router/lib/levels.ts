/**
 * The levels of a match: the pages a navigation stack shows, one over the
 * other. The root page is the host mount (the app's shell, drawn once); its
 * stack outlet (`main`) holds the first level, and each `[PARENT]`
 * replacement below it is pushed in its parent's slot, over the parent. A
 * named outlet's page is drawn inside its parent and is no level of its own.
 *
 * The web renders a replacement alone in its slot (`effectiveBranch`); a
 * stack reads the same tree as levels, and going up returns to the level
 * below. A page that only renders its outlet (a segment such as `/routines`
 * in `/routines/:id`, with no screen of its own) is no level: the host says
 * which presentations those are (`isPassThrough`).
 */
import { PARENT } from './app-routes';
import type { MatchedBranch, MatchResult } from './route-matcher';

/** Whether a page's presentation only renders its outlet (no screen). */
export type PassThroughResolver = (page: unknown) => boolean;

export type LevelOptions = {
  /** The root page's outlet that holds the stack (`main`). */
  readonly stackOutlet?: string;
  readonly isPassThrough?: PassThroughResolver;
};

export type MatchLevel = {
  /** Stable while the same page shows at the same location. */
  readonly key: string;
  /** Its location: the path up to and including this page. */
  readonly path: string;
  /**
   * The level's page, or a deferred outlet standing in its place (the page
   * is its child, once its resolver ran).
   */
  readonly branch: MatchedBranch;
};

/** A branch's own path, its params filled in (`/:id` → `/abc`). */
export function fillPattern(
  pattern: string,
  params: Readonly<Record<string, unknown>>,
): string {
  return pattern.replace(/:([A-Za-z0-9_]+)/g, (whole, name: string) => {
    const value = params[name];
    return typeof value === 'string' || typeof value === 'number'
      ? encodeURIComponent(String(value))
      : whole;
  });
}

/** The path a branch's chain of replacements reaches. */
export function chainPath(branch: MatchedBranch | null | undefined): string {
  if (!branch || branch.kind === 'deferred') return '';
  const replacement =
    branch.kind === 'segment' ? branch.outlets[PARENT] : undefined;
  return `${fillPattern(branch.pattern, branch.params)}${chainPath(replacement)}`;
}

function levelsOf(
  branch: MatchedBranch | null | undefined,
  prefix: string,
  isPassThrough: PassThroughResolver,
): MatchLevel[] {
  if (!branch) return [];
  // A deferred outlet is one level: until its resolver runs nothing under
  // it can show, and then its child's chain draws inside it, as on the web.
  if (branch.kind === 'deferred') {
    const path = `${prefix}${chainPath(branch.childMatch)}`;
    return [{ key: path || '/', path: path || '/', branch }];
  }
  const path = `${prefix}${fillPattern(branch.pattern, branch.params)}`;
  const own: MatchLevel[] = isPassThrough(branch.node.__page)
    ? []
    : [{ key: path || '/', path: path || '/', branch }];
  const replacement =
    branch.kind === 'segment' ? branch.outlets[PARENT] : undefined;
  return [...own, ...levelsOf(replacement, path, isPassThrough)];
}

/** The match's levels, from the first (under the host mount) to the top. */
export function matchLevels(
  match: MatchResult,
  options: LevelOptions = {},
): MatchLevel[] {
  const outlet = match.outlets[options.stackOutlet ?? 'main'];
  return levelsOf(outlet, '', options.isPassThrough ?? (() => false));
}

/** Where up goes from the match: the level below the top, if any. */
export function upPath(
  match: MatchResult,
  options: LevelOptions = {},
): string | undefined {
  const levels = matchLevels(match, options);
  return levels.length > 1 ? levels[levels.length - 2]?.path : undefined;
}
