import { describe, expect, test } from 'bun:test';
import { parseLayoutSeedArgs } from './commands';
import type { Sample } from './probe';
import { seedModuleSource, seedPage } from './seed';

const text = (
  inlineSize: number,
  decision: string,
  extra: Partial<Sample> = {},
): Sample => ({
  key: '/#text:Notes from the work.#0',
  kind: 'text',
  profile: 'display-heading',
  match: 'Notes from the work.',
  inlineSize,
  fontSize: 40,
  decision,
  lineCount: decision.split(' | ').length,
  intrinsic: false,
  state: 'satisfied',
  ...extra,
});

describe('seedPage', () => {
  test('turns a heading into em ranges that start on observed samples', () => {
    const { seed } = seedPage('/', 'f', [
      text(200, 'lines:Notes from | the work.'),
      text(240, 'lines:Notes from | the work.'),
      text(360, 'lines:Notes from the work.'),
    ]);
    const entry = Object.values(seed.text)[0];
    expect(entry?.kind).toBe('variants');
    expect(entry?.kind === 'variants' && entry.intervals).toEqual([
      { from: null, to: 9, variant: 0 },
      { from: 9, to: null, variant: 1 },
    ]);
  });

  test("carries the composer's measure of styled automatic text, never narrower", () => {
    const { seed } = seedPage('/', 'f', [
      text(214, 'automatic:|Put AI | where | it belongs.', {
        measureEm: 3.4,
      }),
      text(220, 'automatic:|Put AI | where | it belongs.', {
        measureEm: 3.4101,
      }),
    ]);
    const entry = Object.values(seed.text)[0];
    expect(entry?.kind === 'variants' && entry.variants).toEqual([
      { kind: 'automatic', boundaries: [], inlineSize: 3.411 },
    ]);
  });

  test('never seeds a heading whose width depends on its content', () => {
    const { seed, report } = seedPage('/', 'f', [
      text(200, 'lines:Notes from | the work.', { intrinsic: true }),
    ]);
    expect(seed.text).toEqual({});
    expect(report[0]?.outcome).toContain('depends on its content');
  });

  test('reserves line count for a heading that violates its contract', () => {
    const { seed } = seedPage('/', 'f', [
      text(200, 'flow', { lineCount: 3, state: 'violated' }),
      text(400, 'lines:Notes from the work.'),
    ]);
    expect(Object.values(seed.text)[0]?.kind).toBe('reserve');
  });

  test('records where a grid goes compact', () => {
    const grid = (inlineSize: number, decision: string): Sample => ({
      key: '/#grid: > :nth-child(2)#0',
      kind: 'grid',
      profile: 'grid:equal:3/1',
      match: ' > :nth-child(2)',
      inlineSize,
      fontSize: 16,
      decision,
      lineCount: 0,
      intrinsic: false,
      state: 'satisfied',
    });
    const { seed } = seedPage('/', 'f', [
      grid(300, 'compact'),
      grid(500, 'default'),
    ]);
    expect(seed.grid).toEqual([
      {
        selector: ' > :nth-child(2)',
        unit: 'px',
        compactColumns: 1,
        compact: [{ from: null, to: 500 }],
      },
    ]);
  });

  test('records a fitted metric by its natural width in em', () => {
    const { seed } = seedPage('/', 'f', [
      {
        key: '/#metric:283#0',
        kind: 'metric',
        profile: 'metric-value',
        match: '283',
        inlineSize: 200,
        fontSize: 80,
        decision: '2.338|-0.07',
        lineCount: 1,
        intrinsic: false,
        state: 'satisfied',
      },
    ]);
    expect(seed.metric['283']).toMatchObject({
      naturalEm: 2.338,
      spacingEm: -0.07,
    });
  });

  test('writes a module typed by the shared seed format', () => {
    expect(seedModuleSource({ version: 2, pages: {} })).toContain(
      "import type { LayoutSeeds } from '@inkibra/site-driver-core/layout-seed-format';",
    );
  });
});

describe('parseLayoutSeedArgs', () => {
  test('reads action, config, scope and paths', () => {
    expect(
      parseLayoutSeedArgs([
        'update',
        '--config-file',
        '/tmp/site/layout-seed.config.ts',
        '/services',
      ]),
    ).toEqual({
      action: 'update',
      configFile: '/tmp/site/layout-seed.config.ts',
      all: false,
      paths: ['/services'],
    });
    expect(() => parseLayoutSeedArgs(['seed'])).toThrow(
      'Expected layout-seed action',
    );
  });
});
