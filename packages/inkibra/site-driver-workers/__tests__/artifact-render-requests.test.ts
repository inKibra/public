import { describe, expect, test } from 'bun:test';
import { createOgImageRenderRequest } from '../lib/handlers/og';
import {
  createPdfDownloadFilename,
  createPdfObjectKey,
  createPdfRenderRequest,
  renderPdf,
} from '../lib/handlers/pdf';

class FakeTemplateNode {
  constructor(readonly label: string) {}

  cloneNode(deep: boolean): string {
    expect(deep).toBe(true);
    return `clone:${this.label}`;
  }
}

function describeReplacement(node: unknown): string {
  return node instanceof FakeTemplateNode
    ? `moved:${node.label}`
    : String(node);
}

/** An image that stays incomplete until the test loads it, if ever. */
class FakeImage {
  complete = false;
  private readonly listeners: (() => void)[] = [];

  addEventListener(type: string, listener: () => void): void {
    if (type === 'load') this.listeners.push(listener);
  }

  load(): void {
    this.complete = true;
    for (const listener of this.listeners.splice(0)) listener();
  }
}

type FakeContainer = {
  replaceChildren(...nodes: unknown[]): void;
  querySelectorAll(selector: string): FakeImage[];
};

function createFakeContainer(
  name: string,
  replacements: string[],
  images: FakeImage[] = [],
): FakeContainer {
  return {
    replaceChildren(...nodes: unknown[]) {
      replacements.push(
        ...nodes.map((node) => `${name} <- ${describeReplacement(node)}`),
      );
    },
    querySelectorAll(selector: string) {
      expect(selector).toBe('img');
      return [...images];
    },
  };
}

/**
 * Server-parsed HTML puts a template's children in its `content` fragment; a
 * hydrated React tree renders them as the element's own child nodes instead.
 * The template sits inside the application root (`host`), not directly in body.
 */
class FakeOgTemplateElement {
  readonly content: { childNodes: FakeTemplateNode[] };
  readonly childNodes: FakeTemplateNode[];

  constructor(
    placement: 'content' | 'element',
    promotedNode: string,
    readonly parentElement: FakeContainer,
  ) {
    const nodes = [new FakeTemplateNode(promotedNode)];
    this.content = { childNodes: placement === 'content' ? nodes : [] };
    this.childNodes = placement === 'element' ? nodes : [];
  }
}

/** Lets a test report a layout change to the script's settle observer. */
class FakeMutationObserver {
  static active: FakeMutationObserver | undefined;

  constructor(private readonly callback: () => void) {}

  observe(): void {
    FakeMutationObserver.active = this;
  }

  disconnect(): void {
    if (FakeMutationObserver.active === this) {
      FakeMutationObserver.active = undefined;
    }
  }

  static mutate(): void {
    FakeMutationObserver.active?.callback();
  }
}

/** Wait, optionally report a layout change, then snapshot the ready markers. */
type SettleStep = {
  waitMs: number;
  mutate?: boolean;
  /** Layout inserts an image that is still loading. */
  insertImage?: boolean;
  /** Every inserted image finishes loading. */
  loadImages?: boolean;
};

async function runArtifactHoistScript(args: {
  script: string;
  loadedUrl: string;
  templatePlacement?: 'content' | 'element';
  steps?: readonly SettleStep[];
  stalledImages?: boolean;
}): Promise<{
  replacements: string[];
  markerAttributes: Record<string, string>;
  markersBeforeSettle: Record<string, string>;
  markersAfterSteps: Record<string, string>[];
  queriedSelectors: string[];
}> {
  const replacements: string[] = [];
  const hostImages: FakeImage[] = args.stalledImages ? [new FakeImage()] : [];
  const markerAttributes: Record<string, string> = {};
  const markersBeforeSettle: Record<string, string> = {};
  const markersAfterSteps: Record<string, string>[] = [];
  const queriedSelectors: string[] = [];
  const fakeTemplate = new FakeOgTemplateElement(
    args.templatePlacement ?? 'content',
    'promoted-template-body',
    createFakeContainer('host', replacements, hostImages),
  );
  const fakeDocument = {
    querySelector(selector: string) {
      queriedSelectors.push(selector);
      return fakeTemplate;
    },
    body: createFakeContainer('body', replacements),
    documentElement: {
      setAttribute(name: string, value: string) {
        markerAttributes[name] = value;
      },
    },
  };
  const globals: object = globalThis;
  const hadWindow = Object.hasOwn(globals, 'window');
  const hadDocument = Object.hasOwn(globals, 'document');
  const hadTemplateElement = Object.hasOwn(globals, 'HTMLTemplateElement');
  const hadMutationObserver = Object.hasOwn(globals, 'MutationObserver');
  const previousMutationObserver: unknown = Reflect.get(
    globals,
    'MutationObserver',
  );
  const previousWindow: unknown = Reflect.get(globals, 'window');
  const previousDocument: unknown = Reflect.get(globals, 'document');
  const previousTemplateElement: unknown = Reflect.get(
    globals,
    'HTMLTemplateElement',
  );

  const loaded = new URL(args.loadedUrl);
  Reflect.set(globals, 'window', {
    location: { href: loaded.href, origin: loaded.origin },
  });
  Reflect.set(globals, 'document', fakeDocument);
  Reflect.set(globals, 'HTMLTemplateElement', FakeOgTemplateElement);
  Reflect.set(globals, 'MutationObserver', FakeMutationObserver);

  try {
    new Function(args.script)();
    await Promise.resolve();
    await Promise.resolve();
    Object.assign(markersBeforeSettle, markerAttributes);
    for (const step of args.steps ?? []) {
      await Bun.sleep(step.waitMs);
      if (step.insertImage) hostImages.push(new FakeImage());
      if (step.loadImages) for (const image of hostImages) image.load();
      if (step.mutate) FakeMutationObserver.mutate();
      markersAfterSteps.push({ ...markerAttributes });
    }
  } finally {
    if (hadMutationObserver) {
      Reflect.set(globals, 'MutationObserver', previousMutationObserver);
    } else {
      Reflect.deleteProperty(globals, 'MutationObserver');
    }
    if (hadWindow) {
      Reflect.set(globals, 'window', previousWindow);
    } else {
      Reflect.deleteProperty(globals, 'window');
    }
    if (hadDocument) {
      Reflect.set(globals, 'document', previousDocument);
    } else {
      Reflect.deleteProperty(globals, 'document');
    }
    if (hadTemplateElement) {
      Reflect.set(globals, 'HTMLTemplateElement', previousTemplateElement);
    } else {
      Reflect.deleteProperty(globals, 'HTMLTemplateElement');
    }
  }

  return {
    replacements,
    markerAttributes,
    markersBeforeSettle,
    markersAfterSteps,
    queriedSelectors,
  };
}

describe('site-driver OG render request builder', () => {
  test('captures the canonical page URL and waits for real-page template promotion', async () => {
    const canonicalUrl = 'https://tenant.example.com/blog/phase-1';
    const renderRequest = createOgImageRenderRequest(canonicalUrl);

    expect(renderRequest.url).toBe(canonicalUrl);
    expect(renderRequest).not.toHaveProperty('html');
    expect(renderRequest).not.toHaveProperty('bestAttempt');
    expect(renderRequest).not.toHaveProperty('cookies');
    expect(renderRequest).not.toHaveProperty('authenticate');
    expect(renderRequest).not.toHaveProperty('setExtraHTTPHeaders');
    expect(renderRequest).not.toHaveProperty('headers');
    expect(renderRequest).not.toHaveProperty('extraHTTPHeaders');
    expect(renderRequest.gotoOptions).toEqual({ waitUntil: 'networkidle0' });
    expect(renderRequest.waitForSelector).toEqual({
      selector: 'html[data-og-render-ready="true"]',
    });
    expect(renderRequest.viewport).toEqual({
      width: 1200,
      height: 630,
      deviceScaleFactor: 1,
    });
    expect(renderRequest.screenshotOptions).toEqual({
      type: 'png',
      fullPage: false,
    });
    expect(renderRequest.addScriptTag).toHaveLength(1);
    const hoistScript = renderRequest.addScriptTag[0]?.content;
    expect(typeof hoistScript).toBe('string');
    if (typeof hoistScript !== 'string') {
      throw new Error('Expected OG hoist script content');
    }

    const mismatchedOrigin = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: 'https://foreign.example.com/blog/phase-1',
    });
    expect(mismatchedOrigin.queriedSelectors).toEqual([]);
    expect(mismatchedOrigin.replacements).toEqual([]);
    expect(mismatchedOrigin.markerAttributes).toEqual({});

    const matchedOrigin = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: canonicalUrl,
    });
    expect(matchedOrigin.queriedSelectors).toEqual([
      'template[data-og-template]',
    ]);
    expect(matchedOrigin.replacements).toEqual([
      'body <- clone:promoted-template-body',
    ]);
    expect(matchedOrigin.markerAttributes).toEqual({
      'data-og-render-ready': 'true',
    });

    const hydratedTemplate = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: canonicalUrl,
      templatePlacement: 'element',
    });
    expect(hydratedTemplate.replacements).toEqual([
      'body <- clone:promoted-template-body',
    ]);
    expect(hydratedTemplate.markerAttributes).toEqual({
      'data-og-render-ready': 'true',
    });
  });
});

describe('site-driver PDF artifact helpers', () => {
  test('builds a private-template render request and a safe title-derived filename', async () => {
    const canonicalUrl =
      'https://tenant.example.com/labs/print/field-card?variant=prompting-guide';
    const renderRequest = createPdfRenderRequest(canonicalUrl, 'render-secret');

    expect(renderRequest).toMatchObject({
      url: canonicalUrl,
      gotoOptions: { waitUntil: 'networkidle0' },
      cookies: [
        {
          name: '__Secure-Inkibra-Pdf-Render',
          value: 'render-secret',
          url: 'https://tenant.example.com/labs/print/',
          path: '/labs/print/',
          secure: true,
          httpOnly: true,
          sameSite: 'Strict',
        },
      ],
      waitForSelector: {
        selector: 'html[data-pdf-render-ready="true"]',
      },
      pdfOptions: {
        printBackground: true,
        preferCSSPageSize: true,
      },
    });
    expect(renderRequest).not.toHaveProperty('setExtraHTTPHeaders');
    expect(JSON.stringify(renderRequest)).not.toContain('X-Inkibra-Pdf-Render');
    expect(JSON.stringify(renderRequest)).toContain(
      'template[data-pdf-template]',
    );
    expect(renderRequest.addScriptTag).toHaveLength(1);
    const hoistScript = renderRequest.addScriptTag[0]?.content;
    if (hoistScript === undefined) {
      throw new Error('Expected PDF hoist script content');
    }
    // The document replaces the page inside the application root (never body),
    // so root-scoped styles and providers still apply. Hydrated nodes move, so
    // their client layout resolves; server-parsed content is cloned.
    const expectedReplacement = {
      content: 'host <- clone:promoted-template-body',
      element: 'host <- moved:promoted-template-body',
    } as const;
    for (const templatePlacement of ['content', 'element'] as const) {
      const promoted = await runArtifactHoistScript({
        script: hoistScript,
        loadedUrl: canonicalUrl,
        templatePlacement,
        steps: [{ waitMs: 400 }],
      });
      expect(promoted.queriedSelectors).toEqual([
        'template[data-pdf-template]',
      ]);
      expect(promoted.replacements).toEqual([
        expectedReplacement[templatePlacement],
      ]);
      // Readiness waits for the 250 ms layout settle window.
      expect(promoted.markersBeforeSettle).toEqual({});
      expect(promoted.markerAttributes).toEqual({
        'data-pdf-render-ready': 'true',
      });
    }

    // A layout change inside the window restarts it.
    const ready = { 'data-pdf-render-ready': 'true' };
    const restarted = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: canonicalUrl,
      templatePlacement: 'element',
      steps: [{ waitMs: 150, mutate: true }, { waitMs: 200 }, { waitMs: 150 }],
    });
    expect(restarted.markersAfterSteps).toEqual([{}, {}, ready]);

    expect(
      createPdfDownloadFilename(
        'Field Guide — Édition One',
        new URL(canonicalUrl),
      ),
    ).toBe('field-guide-edition-one.pdf');
  });

  test('waits for an image that layout inserts while it settles', async () => {
    const canonicalUrl =
      'https://tenant.example.com/labs/print/field-card?variant=prompting-guide';
    const hoistScript = createPdfRenderRequest(canonicalUrl, 'render-secret')
      .addScriptTag[0]?.content;
    if (hoistScript === undefined) {
      throw new Error('Expected PDF hoist script content');
    }
    const ready = { 'data-pdf-render-ready': 'true' };
    const late = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: canonicalUrl,
      templatePlacement: 'element',
      steps: [
        // Layout inserts an image that is still loading.
        { waitMs: 100, insertImage: true, mutate: true },
        // The layout is quiet, but the image has not loaded: not ready yet.
        { waitMs: 600 },
        // The image loads; layout settles once more.
        { waitMs: 100, loadImages: true },
        { waitMs: 400 },
      ],
    });
    expect(late.markersAfterSteps).toEqual([{}, {}, {}, ready]);
  });

  test('an image that never loads still yields readiness at the deadline', async () => {
    const canonicalUrl =
      'https://tenant.example.com/labs/print/field-card?variant=prompting-guide';
    const hoistScript = createPdfRenderRequest(canonicalUrl, 'render-secret')
      .addScriptTag[0]?.content;
    if (hoistScript === undefined) {
      throw new Error('Expected PDF hoist script content');
    }
    // One five-second deadline bounds the whole readiness wait, so a stalled
    // asset cannot hold the PDF request until Browser Rendering times out.
    const stalled = await runArtifactHoistScript({
      script: hoistScript,
      loadedUrl: canonicalUrl,
      templatePlacement: 'element',
      stalledImages: true,
      steps: [{ waitMs: 4500 }, { waitMs: 800 }],
    });
    expect(stalled.markersAfterSteps).toEqual([
      {},
      { 'data-pdf-render-ready': 'true' },
    ]);
  }, 10_000);

  test('turns Browser Rendering transport rejection into a structured error', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => {
      throw new Error('network unavailable');
    }) as unknown as typeof fetch;
    try {
      await expect(
        renderPdf({
          canonicalUrl: 'https://tenant.example.com/labs/print/field-card',
          env: {
            CLOUDFLARE_ACCOUNT_ID: 'account',
            CLOUDFLARE_API_TOKEN: 'api-token',
            SITE_DRIVER_PDF_RENDER_TOKEN: 'render-secret',
          },
        }),
      ).resolves.toEqual({
        status: 'error',
        reason: 'Browser Rendering PDF transport failed',
      });
      globalThis.fetch = (async () =>
        ({
          ok: true,
          arrayBuffer: async () => {
            throw new Error('body interrupted');
          },
        }) as unknown as Response) as unknown as typeof fetch;
      await expect(
        renderPdf({
          canonicalUrl: 'https://tenant.example.com/labs/print/field-card',
          env: {
            CLOUDFLARE_ACCOUNT_ID: 'account',
            CLOUDFLARE_API_TOKEN: 'api-token',
            SITE_DRIVER_PDF_RENDER_TOKEN: 'render-secret',
          },
        }),
      ).resolves.toEqual({
        status: 'error',
        reason: 'Browser Rendering PDF transport failed',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test('partitions PDF objects by host and deployment generation', () => {
    const canonicalUrl = 'https://tenant.example.com/guide';
    expect(
      createPdfObjectKey('tenant.example.com', canonicalUrl, 'gen-1'),
    ).not.toBe(createPdfObjectKey('tenant.example.com', canonicalUrl, 'gen-2'));
    expect(
      createPdfObjectKey('tenant.example.com', canonicalUrl, 'gen-1'),
    ).not.toBe(createPdfObjectKey('other.example.com', canonicalUrl, 'gen-1'));
  });
});
