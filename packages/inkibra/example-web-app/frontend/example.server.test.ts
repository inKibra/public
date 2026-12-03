import { describe, expect, test } from 'bun:test';
import {
  EDGE_POLICY_HEADER,
  PAGE_PRESENTATION_HEADER,
  parseEdgePolicyHeader,
  parsePagePresentationHeader,
} from '@inkibra/site-driver-core';
import { router } from '../server/server';

/** Count non-overlapping occurrences of `needle` in `haystack`. */
function count(haystack: string, needle: string): number {
  return haystack.split(needle).length - 1;
}

/** Extract the <head>…</head> content for evidence/dumping. */
function headOf(html: string): string {
  return html.match(/<head[^>]*>([\s\S]*?)<\/head>/i)?.[1] ?? '';
}

describe('ExampleFrontend page presentation proof', () => {
  test('blog post SSR emits each meta tag EXACTLY once, OG template, and response headers', async () => {
    const response = await router.fetch(
      new Request('http://localhost/app/blog/post-1'),
    );

    const html = await response.text();
    const head = headOf(html);

    expect(response.status).toBe(200);

    // Every required tag appears EXACTLY once. `=== 1` (not `<= 1`) means a
    // MISSING tag fails, and a DUPLICATE (the pre-fix double-emit from the old
    // static meta-tag component plus PagePresentationHeadTags) also fails.
    // PagePresentationHeadTags is now the sole emitter.
    expect(count(head, '<title>')).toBe(1);
    expect(count(head, 'name="description"')).toBe(1);
    expect(count(head, 'rel="canonical"')).toBe(1);
    expect(count(head, 'property="og:title"')).toBe(1);
    expect(count(head, 'property="og:image"')).toBe(1);
    expect(count(head, 'name="twitter:card"')).toBe(1);

    // Exact content of the once-emitted tags.
    expect(html).toContain('<title>Welcome to the Blog</title>');
    expect(html).toContain('property="og:title" content="Welcome to the Blog"');
    expect(html).toContain(
      'property="og:image" content="http://localhost/.og/aHR0cHM6Ly9leGFtcGxlLmNvbS9hcHAvYmxvZy9wb3N0LTE.png"',
    );
    expect(html).toContain(
      'rel="alternate" type="application/rss+xml" title="Example Web App Feed" href="http://localhost/feed-main.xml"',
    );
    expect(html).toContain('data-og-template');

    const pagePresentation = parsePagePresentationHeader(
      response.headers.get(PAGE_PRESENTATION_HEADER),
    );
    expect(pagePresentation?.title).toBe('Welcome to the Blog');
    expect(pagePresentation?.canonicalUrl).toBe(
      'https://example.com/app/blog/post-1',
    );
    expect(pagePresentation?.og).toEqual({
      type: 'article',
      imageAlt: 'Welcome to the Blog article preview',
      hasTemplate: true,
    });
    expect(pagePresentation?.sitemap).toEqual({ include: true });
    expect(pagePresentation?.feeds).toEqual([
      {
        key: 'main',
        entryId: 'post:post-1',
        publishedTime: '2025-01-15T10:00:00Z',
      },
    ]);
    expect(pagePresentation?.description).toContain(
      'This is the first post on our new blog.',
    );

    // Route-class contract today: `publicPrefix` requires a public ROOT
    // (route-matcher cascades public from the root; a public segment under a
    // private root never yields a public prefix). This example app is a mixed
    // private-rooted tree, so its blog page classifies `private` even though
    // its presentation is fully discoverable. Public-ssr classification for
    // the blog belongs to the planned public-SSR/workers-cache work, which
    // needs either a public-rooted split frontend or a subtree-prefix model.
    expect(
      parseEdgePolicyHeader(response.headers.get(EDGE_POLICY_HEADER)),
    ).toEqual({
      routeClass: 'private',
      canonicalKey: 'page:/app/blog/post-1',
      discoverability: { sitemap: true, feed: true, og: true },
    });
  });
});
