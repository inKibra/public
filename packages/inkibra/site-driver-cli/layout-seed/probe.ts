// Sweeps served pages across viewport widths, waits for the real runtime
// composition to settle, and records each geometry-sensitive participant's
// decision against its own measure: the raw material for a seed.
import type { Browser } from '@playwright/test';

export type Sample = {
  key: string;
  kind: 'text' | 'grid' | 'metric';
  profile: string;
  /** Full copy for text, structural path for grids, value for metrics. */
  match: string;
  inlineSize: number;
  fontSize: number;
  /**
   * The component's own selection: `lines:a|b` for plain text,
   * `authored:<id>` or `automatic:<boundaries>` for styled text,
   * `default`/`compact` for grids, `natural|spacing` (em) for metrics, and
   * `flow` when nothing was selected.
   */
  decision: string;
  /** Rendered line count, for prose reservation. */
  lineCount: number;
  /**
   * The measure styled automatic text was composed at, in em of its font:
   * the inline size the composer gave its lines, which reproduces them.
   */
  measureEm?: number;
  /**
   * The element's width depends on its content (shrink-to-fit), so it cannot
   * be its own query container: containment would collapse it.
   */
  intrinsic: boolean;
  state: string;
};

/** Probe range and resolution: a coarse sweep, refined where decisions change. */
const MIN_WIDTH = 320;
const MAX_WIDTH = 1440;
const COARSE_STEP = 16;
const FINE_STEP = 4;
export const coarseWidths = Array.from(
  { length: (MAX_WIDTH - MIN_WIDTH) / COARSE_STEP + 1 },
  (_, index) => MIN_WIDTH + index * COARSE_STEP,
);

/** Runs in the page; keep it self-contained. */
function collect() {
  // Visual lines from layout, independent of how the component marks them up.
  const visualLines = (root: Element) => {
    const lines: { top: number; text: string }[] = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) =>
        node.parentElement?.closest('[aria-hidden="true"]')
          ? NodeFilter.FILTER_REJECT
          : NodeFilter.FILTER_ACCEPT,
    });
    const range = document.createRange();
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      const text = node.textContent ?? '';
      for (let index = 0; index < text.length; index += 1) {
        range.setStart(node, index);
        range.setEnd(node, index + 1);
        const rect = range.getClientRects()[0];
        const last = lines.at(-1);
        if (!rect || rect.width === 0) {
          if (last) last.text += text[index];
          continue;
        }
        const top = Math.round(rect.top);
        if (last && Math.abs(last.top - top) < rect.height / 2)
          last.text += text[index];
        else lines.push({ top, text: text[index] ?? '' });
      }
    }
    return lines.map((line) => line.text.replace(/\s+/g, ' ').trim());
  };
  const contentInlineSize = (element: Element) => {
    const style = getComputedStyle(element);
    return (
      element.getBoundingClientRect().width -
      parseFloat(style.paddingLeft) -
      parseFloat(style.paddingRight) -
      parseFloat(style.borderLeftWidth) -
      parseFloat(style.borderRightWidth)
    );
  };
  const visible = (element: Element) =>
    element.getBoundingClientRect().width > 0 &&
    !element.closest('[hidden],[aria-hidden="true"]');
  // Apply the containment a seed would, and see whether the width holds.
  const collapsesWhenContained = (element: Element) => {
    const html = element as HTMLElement;
    const width = element.getBoundingClientRect().width;
    const previous = html.style.containerType;
    html.style.containerType = 'inline-size';
    const contained = element.getBoundingClientRect().width;
    html.style.containerType = previous;
    return Math.abs(contained - width) > 0.5;
  };
  const round = (value: number) => Math.round(value * 100) / 100;
  // The composer sets its lines' measure on the text's first child; the
  // widest rendered line is a floor when it has not.
  const composedMeasure = (root: Element) => {
    const lines = root.firstElementChild;
    const measure =
      lines instanceof HTMLElement ? parseFloat(lines.style.inlineSize) : NaN;
    return Number.isFinite(measure) && measure > 0
      ? measure
      : widestLine(root) + 0.02 * parseFloat(getComputedStyle(root).fontSize);
  };
  const widestLine = (root: Element) => {
    const rows = new Map<number, { left: number; right: number }>();
    const range = document.createRange();
    range.selectNodeContents(root.firstElementChild ?? root);
    for (const rect of range.getClientRects()) {
      if (rect.width === 0) continue;
      const top = Math.round(rect.top);
      const row = rows.get(top);
      rows.set(
        top,
        row
          ? {
              left: Math.min(row.left, rect.left),
              right: Math.max(row.right, rect.right),
            }
          : { left: rect.left, right: rect.right },
      );
    }
    return Math.max(
      0,
      ...[...rows.values()].map((row) => row.right - row.left),
    );
  };
  const text = [...document.querySelectorAll('[data-composition-profile]')]
    .filter(visible)
    .map((element) => {
      const lines = visualLines(element);
      const rich = element.querySelector('[data-flow-probe]') !== null;
      const selected = element.getAttribute('data-composition-selected');
      const state = element.getAttribute('data-composition-state') ?? '';
      const fontSize = parseFloat(getComputedStyle(element).fontSize);
      const automatic =
        rich &&
        state === 'satisfied' &&
        (!selected || selected === 'automatic');
      return {
        kind: 'text' as const,
        profile: element.getAttribute('data-composition-profile') ?? '',
        label: (element.getAttribute('aria-label') ?? element.textContent ?? '')
          .trim()
          .slice(0, 60),
        match: (element.getAttribute('aria-label') ?? '').trim(),
        inlineSize: round(contentInlineSize(element)),
        fontSize,
        // Styled automatic text is identified by its boundaries and visible
        // lines: the balanced width that produced them is carried separately.
        decision:
          state !== 'satisfied'
            ? 'flow'
            : !rich
              ? `lines:${lines.join(' | ')}`
              : !automatic
                ? `authored:${selected}`
                : `automatic:${element.getAttribute('data-composition-boundaries') ?? ''}|${lines.join(' | ')}`,
        lineCount: lines.length,
        measureEm: automatic ? composedMeasure(element) / fontSize : undefined,
        intrinsic: collapsesWhenContained(element),
        state,
      };
    });
  // A grid cannot query its own size: it is keyed to the content width of its
  // nearest query container, and identified structurally below the page scope
  // (a path server and hydrated DOM share).
  const queryContainer = (element: Element) => {
    for (let node = element.parentElement; node; node = node.parentElement)
      if (getComputedStyle(node).containerType !== 'normal') return node;
    return document.documentElement;
  };
  const structuralPath = (element: Element) => {
    const steps: string[] = [];
    for (let node: Element | null = element; node; node = node.parentElement) {
      if (node.hasAttribute('data-layout-page'))
        return steps.reverse().join('');
      const parent: Element | null = node.parentElement;
      if (!parent) return null;
      steps.push(` > :nth-child(${[...parent.children].indexOf(node) + 1})`);
    }
    return null;
  };
  const grids = [...document.querySelectorAll('[data-grid-compact-columns]')]
    .filter(visible)
    .flatMap((element) => {
      const path = structuralPath(element);
      return path === null
        ? []
        : [
            {
              kind: 'grid' as const,
              profile: `grid:${element.getAttribute('data-grid-tracks') ?? ''}:${element.getAttribute('data-grid-columns') ?? ''}/${element.getAttribute('data-grid-compact-columns')}`,
              label: path,
              match: path,
              inlineSize: round(contentInlineSize(queryContainer(element))),
              fontSize: parseFloat(getComputedStyle(element).fontSize),
              decision: element.getAttribute('data-grid-composition') ?? '',
              lineCount: 0,
              intrinsic: false,
              state: element.getAttribute('data-composition-state') ?? '',
            },
          ];
    });
  // Fitted metrics: natural width and spacing in em of their own font.
  const metrics = [
    ...document.querySelectorAll('[data-semantic-component="metric-value"]'),
  ]
    .filter(visible)
    .map((element) => {
      const style = getComputedStyle(element);
      const fontSize = parseFloat(style.fontSize);
      const spacing =
        style.letterSpacing === 'normal' ? 0 : parseFloat(style.letterSpacing);
      const value = (element.textContent ?? '').trim();
      return {
        kind: 'metric' as const,
        profile: 'metric-value',
        label: value,
        match: value,
        inlineSize: round(contentInlineSize(element)),
        fontSize,
        decision: `${Number(element.getAttribute('data-text-natural-width') ?? 0) / fontSize}|${spacing / fontSize}`,
        lineCount: 1,
        intrinsic: collapsesWhenContained(element),
        state: element.getAttribute('data-composition-state') ?? '',
      };
    });
  return [...text, ...grids, ...metrics];
}

/**
 * Counts DOM mutations so the probe can wait until composition has settled:
 * a frame with no attribute, child or text change.
 */
function watchMutations() {
  const state = window as unknown as { __layoutSeedMutations?: number };
  state.__layoutSeedMutations = 0;
  new MutationObserver((records) => {
    state.__layoutSeedMutations =
      (state.__layoutSeedMutations ?? 0) + records.length;
  }).observe(document.documentElement, {
    attributes: true,
    childList: true,
    characterData: true,
    subtree: true,
  });
}

/** Waits frame by frame until a frame passes without mutations. */
function quietFrame() {
  const state = window as unknown as { __layoutSeedMutations?: number };
  return new Promise<number>((resolve) => {
    let frames = 0;
    let last = -1;
    const step = () => {
      frames += 1;
      const current = state.__layoutSeedMutations ?? 0;
      // Two frames minimum: resize observers fire, then scheduled measurement.
      if ((current === last && frames >= 3) || frames >= 60) resolve(frames);
      else {
        last = current;
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  });
}

type Row = Omit<Sample, 'key'> & { label: string };

/** What a width decided, for finding where decisions change between widths. */
function signature(rows: readonly Row[]) {
  return rows
    .map(
      (row) =>
        `${row.kind}:${row.label}=${row.decision}|${row.lineCount}|${row.intrinsic}`,
    )
    .join('\n');
}

async function probePage(browser: Browser, baseUrl: string, path: string) {
  const page = await browser.newPage({
    viewport: { width: MIN_WIDTH, height: 900 },
  });
  const response = await page.goto(new URL(path, baseUrl).href, {
    waitUntil: 'networkidle',
  });
  // A page that fails to render has nothing to seed; seeding it would
  // silently drop its arrangements.
  if (!response?.ok())
    throw new Error(`${path} responded ${response?.status() ?? 'nothing'}`);
  await page.evaluate(() => document.fonts.ready);
  await page.evaluate(watchMutations);
  const measured = new Map<number, Row[]>();
  const measure = async (width: number) => {
    const known = measured.get(width);
    if (known) return known;
    await page.setViewportSize({ width, height: 900 });
    await page.evaluate(quietFrame);
    const rows: Row[] = await page.evaluate(collect);
    measured.set(width, rows);
    return rows;
  };
  // Coarse sweep, then bisect each step where any decision changed down to
  // the fine step, so boundaries land within FINE_STEP of where a full sweep
  // would put them.
  for (const width of coarseWidths) await measure(width);
  const pending = coarseWidths
    .slice(1)
    .map((width) => [width - COARSE_STEP, width] as const);
  while (pending.length) {
    const next = pending.pop();
    if (!next) break;
    const [low, high] = next;
    if (high - low <= FINE_STEP) continue;
    const lowRows = await measure(low);
    const highRows = await measure(high);
    if (signature(lowRows) === signature(highRows)) continue;
    const middle = low + (high - low) / 2;
    await measure(middle);
    pending.push([low, middle], [middle, high]);
  }
  await page.close();
  const samples: Sample[] = [];
  for (const [, rows] of [...measured].toSorted(([a], [b]) => a - b)) {
    // Participants can appear or hide across widths; key by label and its
    // occurrence so a hidden sibling does not shift identities.
    const seen = new Map<string, number>();
    for (const { label, ...row } of rows) {
      const occurrence = seen.get(label) ?? 0;
      seen.set(label, occurrence + 1);
      samples.push({
        key: `${path}#${row.kind}:${label}#${occurrence}`,
        ...row,
      });
    }
  }
  return { samples, widths: measured.size };
}

export async function probePages(
  browser: Browser,
  baseUrl: string,
  paths: readonly string[],
) {
  const started = performance.now();
  // Pages are independent: probe them side by side.
  const results = await Promise.all(
    paths.map((path) => probePage(browser, baseUrl, path)),
  );
  const output: Record<string, Sample[]> = {};
  paths.forEach((path, index) => {
    output[path] = results[index]?.samples ?? [];
  });
  return {
    widths: Math.round(
      results.reduce((sum, result) => sum + result.widths, 0) /
        Math.max(1, results.length),
    ),
    ms: Math.round(performance.now() - started),
    output,
  };
}
