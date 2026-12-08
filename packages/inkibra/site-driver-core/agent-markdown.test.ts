import { describe, expect, test } from 'bun:test';
import {
  agentMarkdownHeaders,
  agentMarkdownPath,
  agentMarkdownRequest,
  pagePathOfAgentMarkdown,
  prefersAgentMarkdown,
} from './agent-markdown';

describe('agent Markdown conventions', () => {
  test('a page path and its .md address map both ways', () => {
    for (const [page, address] of [
      ['/', '/index.md'],
      ['/pricing', '/pricing.md'],
      ['/guides/where-to-start', '/guides/where-to-start.md'],
    ] as const) {
      expect(agentMarkdownPath(page)).toBe(address);
      expect(pagePathOfAgentMarkdown(address)).toBe(page);
    }
    expect(pagePathOfAgentMarkdown('/pricing')).toBeUndefined();
  });

  test('Markdown wins only when ranked at least as high as HTML', () => {
    expect(prefersAgentMarkdown('text/markdown')).toBe(true);
    expect(prefersAgentMarkdown('text/markdown, text/html;q=0.5')).toBe(true);
    expect(prefersAgentMarkdown('text/html, text/markdown;q=0.9')).toBe(false);
    expect(prefersAgentMarkdown('*/*')).toBe(false);
    expect(prefersAgentMarkdown(null)).toBe(false);
  });

  test('a request asks by address, by Accept, or not at all', () => {
    expect(
      agentMarkdownRequest(new Request('https://a.example/index.md')),
    ).toEqual({ kind: 'address', pagePath: '/' });
    expect(
      agentMarkdownRequest(
        new Request('https://a.example/x', {
          headers: { accept: 'text/markdown' },
        }),
      ),
    ).toEqual({ kind: 'accept' });
    expect(agentMarkdownRequest(new Request('https://a.example/x'))).toEqual({
      kind: 'none',
    });
    expect(
      agentMarkdownRequest(
        new Request('https://a.example/x.md', { method: 'POST' }),
      ),
    ).toEqual({ kind: 'none' });
  });

  test('the answer is noindex Markdown, canonical to the page', () => {
    const headers = agentMarkdownHeaders('https://a.example/pricing');
    expect(headers.get('content-type')).toBe('text/markdown; charset=utf-8');
    expect(headers.get('vary')).toBe('Accept');
    expect(headers.get('x-robots-tag')).toBe('noindex');
    expect(headers.get('link')).toBe(
      '<https://a.example/pricing>; rel="canonical"',
    );
  });
});
