import { describe, expect, test } from 'bun:test';
import type { PagePresentationData } from '@inkibra/site-driver-core';
import { PagePresentation } from '@inkibra/site-driver-react';
import { createAppRouteTree } from './app-routes';
import { AppShell, runServerSideRender } from './app-shell-server';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import { createApp, prepare } from './create-app';
import { defineAppSchema } from './create-app-shared';
import { createSegmentSource } from './location-source';

/**
 * Phase 1 - First-party page-presentation codec.
 *
 * These tests render a real route containing <PagePresentation> through
 * `runServerSideRender` and assert the collected snapshot round-trips into
 * `finalCodecContext.response` WITHOUT the app declaring any presentation
 * codec. They exercise the framework auto-registration in
 * `createAppRouteTree`, not codec-map membership: the assertion is on the
 * rendered snapshot value, not on the presence of a codec entry.
 */

// Declared presentation data. Note `og` intentionally omits `hasTemplate`:
// the component derives it from the presence of a `template` prop, so an
// output carrying `hasTemplate: true` proves the binding rather than an
// incidentally-equal declaration.
const DECLARED_DATA: PagePresentationData = {
  title: 'Home Title',
  description: 'Home description',
  og: { type: 'website' },
};

const EXPECTED_DATA: PagePresentationData = {
  title: 'Home Title',
  description: 'Home description',
  og: { type: 'website', hasTemplate: true },
};

function RootPage() {
  return (
    <PagePresentation
      data={DECLARED_DATA}
      ogTemplate={<meta name="og-template-probe" content="x" />}
    />
  );
}

// Minimal hand-written app config schema (no typia; router has no test-time
// type-macro transform).
const testSchema = defineAppSchema<Record<string, never>>({
  config: (input) => ({
    success: true,
    data: input as Record<string, never>,
  }),
});

const shell = (
  <AppShell lang="en" clientScript={null}>
    <AppShell.Head>
      <title>Test</title>
    </AppShell.Head>
    <AppShell.Body>
      <AppShell.MountPoint />
    </AppShell.Body>
  </AppShell>
);

describe('page-presentation first-party codec (auto-registered)', () => {
  test('renders <PagePresentation> and round-trips the snapshot through response with NO app-supplied codecs', async () => {
    // Tree declares ZERO context codecs. Router auto-registers the
    // response-scoped presentation codec.
    const routes = createAppRouteTree({})
      .page({ component: RootPage })
      .outlets(() => ({}));
    const app = createApp({
      appId: 'presentation-test',
      schema: testSchema,
      routes,
      defaultConfig: {},
    });
    const result = await runServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource('http://localhost/'),
        apiImplementations: {},
        mountPath: '/',
        mountPointId: 'app-root',
        hydration: 'static',
      },
      shell,
    );
    const data = result.finalCodecContext.response['page-presentation']?.data;

    // Snapshot round-tripped through the no-app-codec path (not undefined).
    expect(data).toBeDefined();
    // Structurally equal to the declared data, plus the component-derived flag.
    expect(data).toEqual(EXPECTED_DATA);
    // hasTemplate is derived by the component from the `template` prop; the
    // declaration omitted it, proving the binding round-tripped.
    expect(DECLARED_DATA.og?.hasTemplate).toBeUndefined();
    expect(data?.og?.hasTemplate).toBe(true);
  });

  test('a stale, wrong-scope app-supplied `page-presentation` entry is superseded and behaves identically', async () => {
    // A stale app declaration with the WRONG scope (session). Without
    // supersede, the render response builder would gate this out
    // (scope !== 'response') and drop the snapshot. Router's auto-registered
    // response-scoped codec must win.
    const stalePresentationCodec = createContextCodec({
      name: 'page-presentation',
      scope: 'session',
      schema: defineContextSchema<PagePresentationData | undefined>({
        dataValidator: (input) => ({
          success: true,
          data: input as PagePresentationData | undefined,
        }),
      }),
      defaultValue: undefined,
    });

    const routes = createAppRouteTree({
      'page-presentation': stalePresentationCodec,
    })
      .page({ component: RootPage })
      .outlets(() => ({}));
    const app = createApp({
      appId: 'presentation-test-stale',
      schema: testSchema,
      routes,
      defaultConfig: {},
    });
    const result = await runServerSideRender(
      {
        preparedApp: prepare(app),
        source: createSegmentSource('http://localhost/'),
        apiImplementations: {},
        mountPath: '/',
        mountPointId: 'app-root',
        hydration: 'static',
      },
      shell,
    );
    const data = result.finalCodecContext.response['page-presentation']?.data;

    // Identical outcome to the no-codec tree: router's response-scoped codec
    // superseded the stale session-scoped entry.
    expect(data).toBeDefined();
    expect(data).toEqual(EXPECTED_DATA);
    expect(data?.og?.hasTemplate).toBe(true);
  });
});
