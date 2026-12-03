import { describe, expect, test } from 'bun:test';
import {
  defineStorybookConfig,
  resolveConfig,
  type StorybookConfig,
} from './config';

type Globals = {
  density: 'compact' | 'comfortable';
  showLabels: boolean;
};

describe('@inkibra/storybook global config contract', () => {
  test('preserves generic control options and default globals as declared values', () => {
    const config = defineStorybookConfig<Globals>({
      rules: [],
      globalControls: {
        density: {
          label: 'Density',
          options: ['compact', 'comfortable'],
        },
        showLabels: {
          label: 'Labels',
          options: [true, false],
        },
      },
      defaultGlobals: {
        density: 'comfortable',
        showLabels: true,
      },
    });
    const controls = config.globalControls;
    if (!controls) {
      throw new Error('generic global controls were not preserved');
    }
    const density: Globals['density'] = controls.density.options[0];
    const showLabels: Globals['showLabels'] = controls.showLabels.options[0];
    expect(density).toBe('compact');
    expect(showLabels).toBe(true);

    expect(config.globalControls?.density.options).toEqual([
      'compact',
      'comfortable',
    ]);
    expect(config.globalControls?.showLabels.options).toEqual([true, false]);
    expect(config.defaultGlobals).toEqual({
      density: 'comfortable',
      showLabels: true,
    });
  });

  test('resolves omitted id generators without changing package global configuration', () => {
    const globals: Globals = { density: 'compact', showLabels: false };
    const config: StorybookConfig<Globals> = {
      rules: [],
      defaultGlobals: globals,
    };
    const resolved = resolveConfig(config);

    expect(resolved.idFromFile('profile-card')).toBe('profile-card');
    expect(resolved.idFromVariant('profile-card', 'WithLabels')).toBe(
      'profile-card--with-labels',
    );
    expect(resolved.defaultGlobals).toBe(globals);
    expect(resolved.globalControls).toBeUndefined();
  });

  test('leaves packages without globals compatible with resolved config', () => {
    const config = resolveConfig({
      rules: [{ pattern: '**/*.story.tsx', kind: 'component' }],
    });

    expect(config.globalControls).toBeUndefined();
    expect(config.defaultGlobals).toBeUndefined();
    expect(config.decorateStory).toBeUndefined();
    expect(config.idFromVariant('button', 'Default')).toBe('button');
  });
});
