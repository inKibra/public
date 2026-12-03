import type { OgTagExtraction } from './types';

export type ExtractedOgTemplate = {
  templateHtml: string;
  durationMs?: number;
};

export type ExtractedOgDocument = {
  tags: OgTagExtraction;
  template?: ExtractedOgTemplate;
};

function decodeHtmlAttribute(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function matchMetaContent(html: string, selector: string): string | undefined {
  const match = html.match(
    new RegExp(
      `<meta[^>]+(?:property|name)=["']${selector}["'][^>]+content=["']([^"']+)["'][^>]*>`,
      'i',
    ),
  );
  return match?.[1] ? decodeHtmlAttribute(match[1]) : undefined;
}

export function extractOgTags(html: string): OgTagExtraction {
  const title =
    matchMetaContent(html, 'og:title') ??
    html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1]?.trim();

  return {
    title,
    description:
      matchMetaContent(html, 'og:description') ??
      matchMetaContent(html, 'description'),
    imageUrl: matchMetaContent(html, 'og:image'),
    url: matchMetaContent(html, 'og:url'),
    siteName: matchMetaContent(html, 'og:site_name'),
    type: matchMetaContent(html, 'og:type'),
  };
}

export function extractOgTemplate(
  html: string,
): ExtractedOgTemplate | undefined {
  const match = html.match(
    /<template[^>]*data-og-template(?:=["'][^"']*["'])?[^>]*>([\s\S]*?)<\/template>/i,
  );
  if (!match?.[1]) {
    return undefined;
  }

  const durationMatch = match[0].match(/data-og-duration=["'](\d+)["']/i);
  const durationMs = durationMatch?.[1] ? Number(durationMatch[1]) : undefined;

  return {
    templateHtml: match[1].trim(),
    durationMs: Number.isFinite(durationMs) ? durationMs : undefined,
  };
}

export function extractOgDocument(html: string): ExtractedOgDocument {
  return {
    tags: extractOgTags(html),
    template: extractOgTemplate(html),
  };
}
