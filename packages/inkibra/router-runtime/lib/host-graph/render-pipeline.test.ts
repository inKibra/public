import { describe, expect, test } from 'bun:test';
import { composeAppRender, type RenderResult } from './render-pipeline';

const ctx = { hostname: 'site.example', mountPath: '/' };

function pageRender(markdown: string | undefined, notFound = false) {
  const rendered: string[] = [];
  const render = composeAppRender({
    name: 'test',
    contextCodecs: undefined,
    jwtConfig: undefined,
    render: (request): Response | RenderResult<Record<never, never>> => {
      const { pathname } = new URL(request.url);
      rendered.push(pathname);
      if (pathname.endsWith('.md'))
        return new Response('Not Found', { status: 404 });
      return {
        html: '<!DOCTYPE html><title>Pricing</title>',
        finalCodecContext: {
          session: {},
          device: {},
          response: {
            'page-presentation': {
              data: {
                title: 'Pricing',
                canonicalUrl: 'https://site.example/pricing',
                ...(markdown === undefined ? {} : { markdown }),
                ...(notFound ? { notFound: true as const } : {}),
              },
            },
          },
        },
      };
    },
  });
  return { render, rendered };
}

describe('a page answers agents with its Markdown', () => {
  test('its .md address renders the page it names and answers Markdown', async () => {
    const { render, rendered } = pageRender('# Pricing');
    const response = await render(
      new Request('https://site.example/pricing.md'),
      ctx,
    );
    expect(rendered).toEqual(['/pricing']);
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );
    expect(response.headers.get('link')).toBe(
      '<https://site.example/pricing>; rel="canonical"',
    );
    expect(response.headers.get('x-robots-tag')).toBe('noindex');
    expect(response.headers.get('cache-control')).toBe('public, max-age=300');
    expect(await response.text()).toBe('# Pricing');
  });

  test('Accept: text/markdown answers Markdown on the page URL', async () => {
    const { render } = pageRender('# Pricing');
    const response = await render(
      new Request('https://site.example/pricing', {
        headers: { accept: 'text/markdown' },
      }),
      ctx,
    );
    expect(response.headers.get('content-type')).toBe(
      'text/markdown; charset=utf-8',
    );
    expect(response.headers.get('vary')).toBe('Accept');
    expect(response.headers.get('cache-control')).toBe('private, max-age=300');
  });

  test('a browser gets the HTML, which varies by Accept', async () => {
    const { render } = pageRender('# Pricing');
    const response = await render(
      new Request('https://site.example/pricing'),
      ctx,
    );
    expect(response.headers.get('content-type')).toBe(
      'text/html; charset=utf-8',
    );
    expect(response.headers.get('vary')).toBe('Accept');
  });

  test('a page without Markdown: its .md address renders as itself, Accept falls back to HTML', async () => {
    const { render, rendered } = pageRender(undefined);
    expect(
      (await render(new Request('https://site.example/pricing.md'), ctx))
        .status,
    ).toBe(404);
    expect(rendered).toEqual(['/pricing', '/pricing.md']);
    const html = await render(
      new Request('https://site.example/pricing', {
        headers: { accept: 'text/markdown' },
      }),
      ctx,
    );
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });

  test('a page that renders its not-found state answers 404 with its HTML, never Markdown', async () => {
    const { render } = pageRender('# Pricing', true);
    const html = await render(new Request('https://site.example/pricing'), ctx);
    expect(html.status).toBe(404);
    expect(html.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const asked = await render(
      new Request('https://site.example/pricing', {
        headers: { accept: 'text/markdown' },
      }),
      ctx,
    );
    expect(asked.status).toBe(404);
    expect(asked.headers.get('content-type')).toBe('text/html; charset=utf-8');
  });
});
