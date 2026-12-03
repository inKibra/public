// Builds a page's layout seed from probe samples.
//
// Samples are sorted by each participant's measure and merged into intervals
// of equal decision; boundaries sit on observed samples. A heading whose
// decision is a clean function of its em measure ships every arrangement;
// prose, contract violations and ambiguous ties reserve their line count;
// grids record where they go compact; fitted metrics record their natural
// width. Anything unsafe is skipped with a reason.
import {
  layoutTextSeedKey,
  type LayoutGridSeed,
  type LayoutMetricSeed,
  type LayoutPageSeed,
  type LayoutSeeds,
  type LayoutTextSeed,
  type LayoutTextVariant,
} from '@inkibra/site-driver-core/layout-seed-format';
import type { Sample } from './probe';

/** More arrangements than this is prose: reserve, don't ship them all. */
const MAX_SEEDED_VARIANTS = 8;
/** Narrower interior intervals mean the measure does not determine the decision. */
const MIN_INTERVAL_EM = 0.05;

export type SeedReportEntry = Readonly<{
  page: string;
  key: string;
  outcome: string;
}>;

type Interval<T> = { from: number; to: number; value: T };

function intervals<T>(points: readonly { at: number; value: T }[]) {
  const sorted = points.toSorted((a, b) => a.at - b.at);
  const runs: { min: number; value: T }[] = [];
  for (const point of sorted)
    if (runs.at(-1)?.value !== point.value)
      runs.push({ min: point.at, value: point.value });
  return runs.map((run, index): Interval<T> => ({
    from: index === 0 ? 0 : run.min,
    to: runs[index + 1]?.min ?? Number.POSITIVE_INFINITY,
    value: run.value,
  }));
}

const ambiguous = (ranges: readonly Interval<unknown>[]) =>
  ranges.some(
    (range, index) =>
      index > 0 &&
      index < ranges.length - 1 &&
      range.to - range.from < MIN_INTERVAL_EM,
  );
const bound = (value: number) =>
  value === 0 || !Number.isFinite(value)
    ? null
    : Math.round(value * 10000) / 10000;
const idFor = (prefix: string, ...parts: string[]) =>
  `${prefix}${Bun.hash(parts.join('\u001f')).toString(36).slice(0, 9)}`;

function variantOf(
  decision: string,
  measureEm?: number,
): LayoutTextVariant | null {
  if (decision.startsWith('lines:'))
    return {
      kind: 'lines',
      lines: decision.slice('lines:'.length).split(' | '),
    };
  if (decision.startsWith('authored:'))
    return { kind: 'authored', candidate: decision.slice('authored:'.length) };
  if (decision.startsWith('automatic:')) {
    const boundaries = (
      decision.slice('automatic:'.length).split('|')[0] ?? ''
    ).trim();
    return {
      kind: 'automatic',
      boundaries: boundaries ? boundaries.split(' ').map(Number) : [],
      // The composer's own measure, rounded up so rounding never narrows it
      // past a line it just fits.
      inlineSize:
        measureEm === undefined
          ? undefined
          : Math.ceil(measureEm * 1000) / 1000,
    };
  }
  return null;
}

export function seedPage(
  path: string,
  fingerprint: string,
  samples: readonly Sample[],
): { seed: LayoutPageSeed; report: SeedReportEntry[] } {
  const report: SeedReportEntry[] = [];
  const text: Record<string, LayoutTextSeed> = {};
  const grid: LayoutGridSeed[] = [];
  const metric: Record<string, LayoutMetricSeed> = {};
  const conflicts = new Set<string>();
  const note = (key: string, outcome: string) =>
    report.push({ page: path, key, outcome });
  for (const [key, group] of Map.groupBy(samples, (sample) => sample.key)) {
    const first = group[0];
    if (!first?.match) continue;
    if (first.kind === 'metric') {
      if (group.some((sample) => sample.intrinsic)) {
        note(key, 'skipped: metric width depends on its content');
        continue;
      }
      const [naturalEm = 0, spacingEm = 0] = first.decision
        .split('|')
        .map(Number);
      const consistent = group.every(
        (sample) =>
          Math.abs((Number(sample.decision.split('|')[0]) || 0) - naturalEm) <
          0.01,
      );
      if (!consistent || naturalEm <= 0) {
        note(key, 'skipped: natural width is not a fixed em measure');
        continue;
      }
      metric[first.match] = {
        id: idFor('m', path, first.match),
        naturalEm: Math.round(naturalEm * 10000) / 10000,
        spacingEm: Math.round(spacingEm * 10000) / 10000,
      };
      note(key, `metric: ${naturalEm.toFixed(3)}em`);
      continue;
    }
    if (first.kind === 'grid') {
      // Only column maps read --grid-seed-columns; named tracks are not seedable.
      const [, tracks, columns, compact] =
        first.profile.match(/^grid:([^:]*):([^/]*)\/(\d)$/) ?? [];
      const compactColumns = Number(compact);
      if (
        !columns ||
        (tracks !== 'natural' && tracks !== 'equal') ||
        (compactColumns !== 1 && compactColumns !== 2 && compactColumns !== 3)
      ) {
        note(key, `skipped: ${first.profile} tracks are not seedable`);
        continue;
      }
      const compactRanges = intervals(
        group.map((sample) => ({
          at: sample.inlineSize,
          value: sample.decision,
        })),
      ).filter((range) => range.value === 'compact');
      if (compactRanges.length === 0) {
        note(key, 'default everywhere');
        continue;
      }
      grid.push({
        selector: first.match,
        unit: 'px',
        compactColumns,
        compact: compactRanges.map((range) => ({
          from: bound(range.from),
          to: bound(range.to),
        })),
      });
      note(key, `grid: compact over ${compactRanges.length} range(s)`);
      continue;
    }
    if (group.some((sample) => sample.intrinsic)) {
      note(
        key,
        'skipped: its width depends on its content, so it cannot query itself',
      );
      continue;
    }
    const measure = (sample: Sample) => sample.inlineSize / sample.fontSize;
    const seedKey = layoutTextSeedKey(first.profile, first.match);
    const id = idFor('t', path, seedKey);
    const decisions = intervals(
      group.map((sample) => ({ at: measure(sample), value: sample.decision })),
    );
    const variants = [...new Set(decisions.map((range) => range.value))];
    let seed: LayoutTextSeed;
    if (
      variants.every((decision) => variantOf(decision) !== null) &&
      variants.length <= MAX_SEEDED_VARIANTS &&
      !ambiguous(decisions)
    ) {
      seed = {
        kind: 'variants',
        id,
        unit: 'em',
        variants: variants.flatMap(
          (decision) =>
            variantOf(
              decision,
              Math.max(
                0,
                ...group
                  .filter((sample) => sample.decision === decision)
                  .map((sample) => sample.measureEm ?? 0),
              ) || undefined,
            ) ?? [],
        ),
        intervals: decisions.map((range) => ({
          from: bound(range.from),
          to: bound(range.to),
          variant: variants.indexOf(range.value),
        })),
      };
      note(key, `variants: ${variants.length}`);
    } else {
      const lines = intervals(
        group.map((sample) => ({
          at: measure(sample),
          value: sample.lineCount,
        })),
      );
      if (ambiguous(lines)) {
        note(key, 'skipped: line count is not a function of the measure');
        continue;
      }
      seed = {
        kind: 'reserve',
        id,
        unit: 'em',
        intervals: lines.map((range) => ({
          from: bound(range.from),
          to: bound(range.to),
          lines: range.value,
        })),
      };
      note(
        key,
        `reserve: ${
          variants.includes('flow')
            ? 'violates its contract at some widths'
            : variants.length > MAX_SEEDED_VARIANTS
              ? `${variants.length} arrangements (prose)`
              : 'ambiguous arrangement boundaries'
        }`,
      );
    }
    const existing = text[seedKey];
    if (existing && JSON.stringify(existing) !== JSON.stringify(seed))
      conflicts.add(seedKey);
    text[seedKey] = seed;
  }
  for (const key of conflicts) {
    delete text[key];
    note(key, 'skipped: appears twice on the page with different layouts');
  }
  return { seed: { fingerprint, text, grid, metric }, report };
}

/** The generated module: typed, so a format change fails the site's typecheck. */
export function seedModuleSource(seeds: LayoutSeeds) {
  return `// Generated by \`site-driver layout-seed update\`. Do not edit.
// Check freshness with \`site-driver layout-seed check\`.
import type { LayoutSeeds } from '@inkibra/site-driver-core/layout-seed-format';

export const layoutSeeds: LayoutSeeds = ${JSON.stringify(seeds)};
`;
}
