/** @jsxImportSource react */
/**
 * Example Frontend Server
 *
 * SSR rendering with fluent route tree API. The declaration owns its context
 * codecs; the render pipeline behind `defineFrontend` decodes them and the
 * router resolves the hosts' backend mounts into the `apis` parameter.
 *
 * Now with bundle splitting support - uses getClientAssetTags() to get
 * all client assets including modulepreload links for chunks.
 */

import { getClientAssetTags, getClientManifest } from '@inkibra/build-pack';
import type { FrontendApisOf } from '@inkibra/denzel-bun';
import { defineFrontend } from '@inkibra/denzel-bun';
import {
  GoogleFonts,
  runHydratingServerSideRender,
} from '@inkibra/denzel-bun/react';
import { createSegmentSource, prepare } from '@inkibra/router/react';
import { AppShell } from '@inkibra/router/react/server';
import type { SiteDriverSiteFeed } from '@inkibra/site-driver-core';
import {
  PagePresentationFeedLinks,
  PagePresentationHeadTags,
} from '@inkibra/site-driver-react';
import { SessionCodec } from '../api/routes/auth';
import { buildConfig } from './example.client';
import { ExampleApp } from './index';

const EXAMPLE_FEED_DEFINITIONS = [
  {
    key: 'main',
    path: '/feed-main.xml',
    format: 'rss',
    title: 'Example Web App Feed',
  },
] satisfies SiteDriverSiteFeed[];

export const exampleFrontendDecl = defineFrontend({
  name: 'ExampleFrontend',
  surface: {
    app: { appId: ExampleApp.appId, routes: ExampleApp.routes },
  },
  // Context codecs - declares what context this frontend reads/writes
  contextCodecs: {
    session: SessionCodec,
  },
  render: (apis) => async (request, ctx) => {
    // Build client bundle on-demand and get asset tags
    const manifest = await getClientManifest(buildConfig, {
      envDefines: { NODE_ENV: process.env.NODE_ENV },
      hostname: 'no-site-worker',
    });
    const clientAssetTags = getClientAssetTags(manifest);

    return runHydratingServerSideRender(
      {
        preparedApp: prepare(ExampleApp),
        mountPath: ctx.mountPath,
        source: createSegmentSource(request.url),
        apiImplementations: apis,
        mountPointId: 'app-root',
        sessionContext: ctx.codecContext.session,
        deviceContext: ctx.codecContext.device,
      },
      ({ finalCodecContext }) => (
        <AppShell lang="en" clientScript={clientAssetTags}>
          <AppShell.Head>
            <PagePresentationHeadTags
              presentation={
                finalCodecContext.response['page-presentation']?.data
              }
              requestUrl={request.url}
              siteName="Example Web App"
            />
            <PagePresentationFeedLinks
              presentation={
                finalCodecContext.response['page-presentation']?.data
              }
              feeds={EXAMPLE_FEED_DEFINITIONS}
              requestUrl={request.url}
            />
            <meta
              name="viewport"
              content="width=device-width, initial-scale=1"
            />
            <GoogleFonts families={['Inter:wght@400;500;600;700']} />
            <style
              dangerouslySetInnerHTML={{
                __html: `
                  * { box-sizing: border-box; margin: 0; padding: 0; }
                  body {
                    font-family: 'Inter', system-ui, -apple-system, sans-serif;
                    background-color: #0f0f0f;
                    color: #ffffff;
                  }
                  a { color: inherit; text-decoration: none; }
                  button { font-family: inherit; cursor: pointer; }
                  input, textarea { font-family: inherit; }
                `,
              }}
            />
          </AppShell.Head>
          <AppShell.Body>
            <AppShell.MountPoint />
          </AppShell.Body>
        </AppShell>
      ),
    );
  },
});

export type ExampleFrontendApis = FrontendApisOf<typeof exampleFrontendDecl>;
