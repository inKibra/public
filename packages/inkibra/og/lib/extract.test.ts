import { describe, expect, test } from 'bun:test';
import { extractOgDocument } from './extract';

describe('extractOgDocument', () => {
  test('extracts OG tags and template markup from html', () => {
    const result = extractOgDocument(`
      <html>
        <head>
          <title>Fallback Title</title>
          <meta property="og:title" content="OG Title" />
          <meta property="og:description" content="OG Description" />
          <meta property="og:image" content="https://cdn.example/image.png" />
        </head>
        <body>
          <template data-og-template data-og-duration="3000">
            <div class="card">Preview</div>
          </template>
        </body>
      </html>
    `);

    expect(result.tags).toEqual(
      expect.objectContaining({
        title: 'OG Title',
        description: 'OG Description',
        imageUrl: 'https://cdn.example/image.png',
      }),
    );
    expect(result.template).toEqual({
      templateHtml: '<div class="card">Preview</div>',
      durationMs: 3000,
    });
  });
});
