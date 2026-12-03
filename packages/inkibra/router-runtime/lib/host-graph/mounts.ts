/**
 * Host-graph mount kinds.
 *
 * A host is a namespace owner; everything it serves is a MOUNT with a kind.
 * The kind carries the member's serving semantics — route class, headers,
 * and cacheability are derived from the kind, never redeclared per call
 * site. Mounts are DECLARATIONS: nothing here touches infrastructure.
 *
 * Kinds:
 * - `app`       — an SSR frontend declaration mounted at a path prefix.
 * - `raw`       — a raw SSR responder with an explicit route class
 *                 (frontends without a route tree, e.g. an event-bus page).
 * - `file`      — bytes of a denzel-asset descriptor served at the mount path.
 * - `document`  — a public document produced by a hostname-only handler
 *                 (client manifests, AASA, .well-known documents).
 * - `script`    — an embeddable loader script: emits
 *                 `Access-Control-Allow-Origin: *` and
 *                 `Cross-Origin-Resource-Policy: cross-origin` BY
 *                 CONSTRUCTION, closing the gap where origin-served assets
 *                 lack the CORS headers the R2 site-assets path sets.
 * - `published` — a published-build subtree (content-hashed objects served
 *                 from the edge; the origin serves them only as fallback).
 * - `apis`      — a backend declaration's API + event-stream routes.
 * - `webhook`   — a backend declaration's webhook routes (never publicly
 *                 cacheable; contributes NO public route-policy entries).
 */

import type { RuntimeAssetDescriptor } from '../asset';
import type {
  AnyBackendDecl,
  AnyFrontendDecl,
  RawResponder,
} from './declarations';

export type MountKind =
  | 'app'
  | 'raw'
  | 'file'
  | 'document'
  | 'script'
  | 'published'
  | 'apis'
  | 'webhook';

/** Context handed to mount serve functions. Hostname-only by design: a
 *  mount handler can never condition on cookies, auth, or request state. */
export type MountContext = {
  readonly hostname: string;
  readonly mount: { readonly kind: MountKind; readonly path: string };
  /** Resolve a mount-relative path to a host-absolute URL path. */
  readonly resolve: (relative: string) => string;
};

export type AppMount<TFrontend extends AnyFrontendDecl = AnyFrontendDecl> = {
  readonly kind: 'app';
  readonly frontend: TFrontend;
};

export type RawMount = {
  readonly kind: 'raw';
  readonly routeClass: 'public-ssr' | 'private';
  readonly render: RawResponder;
};

export type FileMount = {
  readonly kind: 'file';
  readonly asset: RuntimeAssetDescriptor;
};

export type DocumentMount = {
  readonly kind: 'document';
  readonly contentType: string;
  readonly routeClass: 'public-ssr' | 'private';
  readonly body: (ctx: MountContext) => string | Promise<string>;
};

export type ScriptMount = {
  readonly kind: 'script';
  readonly asset: RuntimeAssetDescriptor;
};

export type PublishedMount = {
  readonly kind: 'published';
  /** Local directory served as origin fallback for the published subtree. */
  readonly localDir?: string;
  /** Stable-named descriptors published INTO the subtree (domain icons the
   *  pages reference by descriptor URL). The graph owns the publish
   *  inventory: every blind-copied file must be declared here or it is
   *  invisible to the inventory golden and, from Phase 7 on, unpublished. */
  readonly assets?: readonly RuntimeAssetDescriptor[];
};

export type ApisMount<TBackend extends AnyBackendDecl = AnyBackendDecl> = {
  readonly kind: 'apis';
  readonly backend: TBackend;
};

export type WebhookMount<TBackend extends AnyBackendDecl = AnyBackendDecl> = {
  readonly kind: 'webhook';
  readonly backend: TBackend;
};

/**
 * The mount kinds a host may declare, indexed by the infra its composition
 * root supplies. `AnyMount<never>` (the default) is the infra-blind top used
 * by structure-only readers; `AnyMount<TInfra>` admits exactly the backend
 * mounts whose declarations accept `TInfra`.
 *
 * `ApisMount`/`WebhookMount` stay parameterized by the WHOLE declaration, not
 * by infra: the host coverage check recovers `apiRoutes` through
 * `TMounts[K] extends ApisMount<infer TBackend>`, which only works while the
 * declaration IS the mount's type argument.
 */
export type AnyMount<TInfra = never> =
  | AppMount
  | RawMount
  | FileMount
  | DocumentMount
  | ScriptMount
  | PublishedMount
  | ApisMount<AnyBackendDecl<TInfra>>
  | WebhookMount<AnyBackendDecl<TInfra>>;

/**
 * Mount constructors. Pure value builders — the only place mount objects
 * are minted, so every mount carries exactly its kind's contract.
 */
export const mount = {
  app<const TFrontend extends AnyFrontendDecl>(
    frontend: TFrontend,
  ): AppMount<TFrontend> {
    return { kind: 'app', frontend };
  },

  raw(input: {
    routeClass: 'public-ssr' | 'private';
    render: RawResponder;
  }): RawMount {
    return { kind: 'raw', routeClass: input.routeClass, render: input.render };
  },

  file(asset: RuntimeAssetDescriptor): FileMount {
    return { kind: 'file', asset };
  },

  document(input: {
    contentType: string;
    routeClass?: 'public-ssr' | 'private';
    body: (ctx: MountContext) => string | Promise<string>;
  }): DocumentMount {
    return {
      kind: 'document',
      contentType: input.contentType,
      routeClass: input.routeClass ?? 'public-ssr',
      body: input.body,
    };
  },

  script(asset: RuntimeAssetDescriptor): ScriptMount {
    return { kind: 'script', asset };
  },

  published(input?: {
    localDir?: string;
    assets?: readonly RuntimeAssetDescriptor[];
  }): PublishedMount {
    return {
      kind: 'published',
      localDir: input?.localDir,
      assets: input?.assets,
    };
  },

  apis<const TBackend extends AnyBackendDecl>(
    backend: TBackend,
  ): ApisMount<TBackend> {
    return { kind: 'apis', backend };
  },

  webhook<const TBackend extends AnyBackendDecl>(
    backend: TBackend,
  ): WebhookMount<TBackend> {
    return { kind: 'webhook', backend };
  },
};

/**
 * Product primitive for third-party embedding: a mutable loader script at a
 * stable path plus its immutable content-hashed bundle. Built on `script` +
 * `published` semantics — the loader serves with embed CORS headers and the
 * mutable sentinel; the bundle rides the published subtree immutably.
 *
 * Returns mount entries to spread into a host's `mounts` map:
 * the loader under its stable path, the published subtree for the bundle.
 */
export function embeddableScript(input: {
  /** Stable loader path (e.g. '/session-event-bus/loader.js'). */
  loaderPath: string;
  /** The loader script asset (mutable at its stable path). */
  loader: RuntimeAssetDescriptor;
  /** Published subtree path serving the immutable bundle (e.g. '/dist'). */
  publishedPath?: string;
}): Record<string, ScriptMount | PublishedMount> {
  const publishedPath = input.publishedPath ?? '/dist';
  return {
    [input.loaderPath]: mount.script(input.loader),
    [publishedPath]: mount.published(),
  };
}
