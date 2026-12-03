import { describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { StoryRecord } from '../types';
import { DEFAULT_SHOT_PLAN } from '../types';
import { renderStorySource } from './source';

const storySource = `import type { StoryProps } from './types';
import { Button } from './button';

export type ExampleProps = {
  label: string;
  disabled?: boolean;
};

export interface ExampleState {
  open: boolean;
}

export const Example = {
  meta: {
    label: 'Highlighted Example',
    category: 'examples',
    components: ['Button'],
  },
  Story: (_props: StoryProps) => {
    return <Button label="Save" />;
  },
};
`;

const buttonSource = `export type ButtonProps = {
  label: string;
};

export function Button({ label }: ButtonProps) {
  return <button type="button">{label}</button>;
}
`;

function createFixture(): { packageRoot: string; story: StoryRecord } {
  const packageRoot = mkdtempSync(join(tmpdir(), 'storybook-source-'));
  mkdirSync(join(packageRoot, 'stories'), { recursive: true });
  writeFileSync(join(packageRoot, 'stories', 'example.story.tsx'), storySource);
  writeFileSync(join(packageRoot, 'button.tsx'), buttonSource);
  writeFileSync(
    join(packageRoot, 'types.ts'),
    'export type StoryProps = { onOutput?: (data: unknown) => void };\n',
  );

  const story: StoryRecord = {
    id: 'example--example',
    fileId: 'example',
    kind: 'component',
    exportName: 'Example',
    filePath: 'stories/example.story.tsx',
    meta: {
      label: 'Highlighted Example',
      category: 'examples',
      components: ['Button'],
    },
    review: { enabled: false, shots: DEFAULT_SHOT_PLAN },
    vrt: { enabled: false, shots: DEFAULT_SHOT_PLAN },
  };

  return { packageRoot, story };
}

describe('renderStorySource highlighting', () => {
  test('usage, api, and implementation views emit Shiki-highlighted source', async () => {
    const { packageRoot, story } = createFixture();

    const views = ['usage', 'api', 'implementation'] as const;
    for (const view of views) {
      const response = await renderStorySource(
        packageRoot,
        story,
        new URL(`http://localhost/__sb/source?story=${story.id}&view=${view}`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Security-Policy')).toContain(
        "style-src 'unsafe-inline'",
      );
      const html = await response.text();
      expect(html).toContain('class="shiki github-light"');
      expect(html).toContain('style="');
      expect(html).toMatch(/<span style="color:[^"]+">/);
    }
  });
});
