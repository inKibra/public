/**
 * First-party page-presentation context codec.
 *
 * Auto-registered on every `createAppRouteTree` so apps never declare it.
 * It is response-scoped: it is written by the SSR PagePresentation collector
 * (see app-shell) and read back out of `finalCodecContext.response`; it is
 * never read from a request and never contributes to session/device ctx
 * (`ContextCodecMapNonResponseDataTypes` excludes response-scoped codecs).
 *
 * The validator is compiled by typia in router's own `schemas.ts` (load-time
 * macro via the build-pack transform), keeping validator authoring in schema
 * files.
 */

import { PAGE_PRESENTATION_CONTEXT_CHANGE_KEY } from '@inkibra/site-driver-core';
import { validatePagePresentationSnapshot } from '../schemas';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';

export const pagePresentationCodec = createContextCodec({
  name: PAGE_PRESENTATION_CONTEXT_CHANGE_KEY,
  scope: 'response',
  schema: defineContextSchema({
    dataValidator: validatePagePresentationSnapshot,
  }),
  defaultValue: undefined,
});

export { PAGE_PRESENTATION_CONTEXT_CHANGE_KEY };
