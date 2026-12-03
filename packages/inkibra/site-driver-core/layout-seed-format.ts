// The build-time layout seed format, shared by the components that
// render seeds and the tooling that measures and writes them. React-free.
export type LayoutSeedRange = Readonly<{
  /** Inclusive lower bound; null means unbounded. */
  from: number | null;
  /** Exclusive upper bound; null means unbounded. */
  to: number | null;
}>;

/** One arrangement, described the way the text component itself selects it. */
export type LayoutTextVariant =
  | Readonly<{ kind: 'lines'; lines: readonly string[] }>
  | Readonly<{ kind: 'authored'; candidate: string }>
  | Readonly<{
      kind: 'automatic';
      boundaries: readonly number[];
      /**
       * The balanced measure in em of the text's own size: breaks inside a
       * segment depend on it, and any width from the widest line up to the
       * next break reproduces the same lines.
       */
      inlineSize?: number;
    }>;

export type LayoutTextSeed =
  | Readonly<{
      kind: 'variants';
      id: string;
      /** Text decisions are measured relative to the element's own font size. */
      unit: 'em';
      variants: readonly LayoutTextVariant[];
      intervals: readonly (LayoutSeedRange & { variant: number })[];
    }>
  | Readonly<{
      /** Prose: reserve the line count rather than ship every arrangement. */
      kind: 'reserve';
      id: string;
      unit: 'em';
      intervals: readonly (LayoutSeedRange & { lines: number })[];
    }>;

export type LayoutGridSeed = Readonly<{
  /**
   * The grid's structural path below the page scope (`> :nth-child(n)` steps).
   * Server and hydrated DOM share it; the page fingerprint re-seeds when the
   * source that shapes it changes.
   */
  selector: string;
  unit: 'px';
  compactColumns: 1 | 2 | 3;
  /** Widths of the nearest query container where compact wins. */
  compact: readonly LayoutSeedRange[];
}>;

/**
 * A fitted metric's runtime scale is min(1, (width - 1px) / natural width), and
 * its natural width is a fixed number of em of its own font; CSS can compute
 * the same size before scripts run from that one number.
 */
export type LayoutMetricSeed = Readonly<{
  id: string;
  /** Natural single-line width of the value, in em of its font size. */
  naturalEm: number;
  /** Letter spacing in em, re-applied at the fitted size. */
  spacingEm: number;
}>;

export type LayoutPageSeed = Readonly<{
  /** Hash of every input that can change this page's layout. */
  fingerprint: string;
  text: Readonly<Record<string, LayoutTextSeed>>;
  grid: readonly LayoutGridSeed[];
  /** Keyed by the metric's displayed value. */
  metric: Readonly<Record<string, LayoutMetricSeed>>;
}>;

export type LayoutSeeds = Readonly<{
  version: 2;
  pages: Readonly<Record<string, LayoutPageSeed>>;
}>;

export function layoutTextSeedKey(profile: string, text: string) {
  return `${profile}\u001f${text}`;
}
