export type {
  RoutePolicyManifest,
  RoutePolicyManifestEntry,
  RoutePolicyRule,
} from '@inkibra/site-driver-core/artifacts';

import type {
  OriginRoutePolicy,
  RoutePolicyNote,
  RoutePolicyTaint,
} from '@inkibra/site-driver-core/route-policy';
import {
  hasRuntimeAuthorizationQuery,
  privateOriginRoutePolicy,
  publicOriginRoutePolicy,
} from '@inkibra/site-driver-core/route-policy';

import type { AnyApiRoute } from './api-route';
import { isPublicApiRoute } from './api-route';
import type { ContextCodecMap } from './context-codec';
import {
  type AnyEventStreamRoute,
  isEventStreamRoute,
} from './event-stream-route';
import type { MatchResult, MatchRouteShape } from './route-matcher';

export type RoutePolicyInspectionMetadata = {
  publicIntent: boolean;
  clean: boolean;
  executedPatterns: readonly string[];
  deferredBoundaries: MatchRouteShape['deferredBoundaries'];
  responseCodecKeys: readonly string[];
};

export type SsrOriginRoutePolicy = OriginRoutePolicy & {
  kind: 'ssr';
  hydration: 'static' | 'client';
  routeShape: MatchRouteShape;
  publicIntent: boolean;
  clean: boolean;
  executedPatterns: readonly string[];
  deferredBoundaries: MatchRouteShape['deferredBoundaries'];
  responseCodecKeys: readonly string[];
  inspection: RoutePolicyInspectionMetadata;
};

export type SsrOriginRoutePolicyInput = {
  match: MatchResult;
  requestUrl: URL;
  hydration: 'static' | 'client';
};

export type ApiOriginRoutePolicyInput = {
  routeName: string;
  route: AnyApiRoute | AnyEventStreamRoute;
  path: string;
  runtimeAuthorizationQuery?: boolean;
};

export type ApiOriginRoutePolicy = OriginRoutePolicy & {
  kind: 'api' | 'event-stream';
  routeName: string;
  path: string;
  publicIntent: boolean;
  clean: boolean;
};

export function deriveSsrOriginRoutePolicy(
  input: SsrOriginRoutePolicyInput,
): SsrOriginRoutePolicy {
  const publicIntent = input.match.routeShape.publicPrefix;
  const notes = ssrNotes(input.match.routeShape);
  const inspectionBase = {
    publicIntent,
    executedPatterns: input.match.routeShape.executedPatterns,
    deferredBoundaries: input.match.routeShape.deferredBoundaries,
    responseCodecKeys:
      input.match.routeShape.policyInspection.responseCodecKeys,
  };

  if (hasRuntimeAuthorizationQuery(input.requestUrl)) {
    const taints = [
      {
        code: 'runtime-authorization-query',
        message:
          'Runtime authorization query forces SSR origin policy private.',
        path: input.requestUrl.pathname,
      },
    ] satisfies RoutePolicyTaint[];
    const policy = privateOriginRoutePolicy({ kind: 'ssr', taints, notes });
    return {
      ...policy,
      kind: 'ssr',
      hydration: input.hydration,
      routeShape: input.match.routeShape,
      publicIntent,
      clean: false,
      executedPatterns: inspectionBase.executedPatterns,
      deferredBoundaries: inspectionBase.deferredBoundaries,
      responseCodecKeys: inspectionBase.responseCodecKeys,
      inspection: { ...inspectionBase, clean: false },
    };
  }

  if (!publicIntent) {
    const taints = [privateSsrTaint(input.match.routeShape, input.requestUrl)];
    const policy = privateOriginRoutePolicy({ kind: 'ssr', taints, notes });
    return {
      ...policy,
      kind: 'ssr',
      hydration: input.hydration,
      routeShape: input.match.routeShape,
      publicIntent,
      clean: false,
      executedPatterns: inspectionBase.executedPatterns,
      deferredBoundaries: inspectionBase.deferredBoundaries,
      responseCodecKeys: inspectionBase.responseCodecKeys,
      inspection: { ...inspectionBase, clean: false },
    };
  }

  const policy = publicOriginRoutePolicy({
    kind: 'ssr',
    routeClass: input.hydration === 'static' ? 'public-static' : 'public-ssr',
    notes,
  });
  return {
    ...policy,
    kind: 'ssr',
    hydration: input.hydration,
    routeShape: input.match.routeShape,
    publicIntent,
    clean: true,
    executedPatterns: inspectionBase.executedPatterns,
    deferredBoundaries: inspectionBase.deferredBoundaries,
    responseCodecKeys: inspectionBase.responseCodecKeys,
    inspection: { ...inspectionBase, clean: true },
  };
}

export function deriveApiOriginRoutePolicy(
  input: ApiOriginRoutePolicyInput,
): ApiOriginRoutePolicy {
  if (isEventStreamRoute(input.route)) {
    const taints = [
      {
        code: 'event-stream',
        message: 'Event streams are never origin-cacheable.',
        routeName: input.routeName,
        path: input.path,
      },
    ] satisfies RoutePolicyTaint[];
    const policy = privateOriginRoutePolicy({
      kind: 'event-stream',
      routeClass: 'api-private',
      taints,
    });
    return {
      ...policy,
      kind: 'event-stream',
      routeName: input.routeName,
      path: input.path,
      publicIntent: false,
      clean: false,
    };
  }

  const runtimeAuthorization = input.runtimeAuthorizationQuery === true;
  const publicIntent = isPublicApiRoute(input.route);
  const contextCodecKeys = codecKeys(input.route.contextCodec);
  const createsContextCodecKeys = codecKeys(input.route.createsContextCodec);
  const taints: RoutePolicyTaint[] = [];

  if (runtimeAuthorization) {
    taints.push({
      code: 'runtime-authorization-query',
      message: 'Runtime authorization query forces API origin policy private.',
      routeName: input.routeName,
      path: input.path,
    });
  }
  if (!publicIntent) {
    taints.push({
      code: 'unbranded-api',
      message: 'API route lacks public-route provenance.',
      routeName: input.routeName,
      path: input.path,
    });
  }
  if (contextCodecKeys.length > 0) {
    taints.push({
      code: 'context-codec-read',
      message: 'API route reads context codecs.',
      routeName: input.routeName,
      path: input.path,
      codecKeys: contextCodecKeys,
    });
  }
  if (createsContextCodecKeys.length > 0) {
    taints.push({
      code: 'context-codec-create',
      message: 'API route creates context codecs.',
      routeName: input.routeName,
      path: input.path,
      codecKeys: createsContextCodecKeys,
    });
  }

  if (taints.length > 0) {
    const policy = privateOriginRoutePolicy({
      kind: 'api',
      routeClass: 'api-private',
      taints,
    });
    return {
      ...policy,
      kind: 'api',
      routeName: input.routeName,
      path: input.path,
      publicIntent,
      clean: false,
    };
  }

  const policy = publicOriginRoutePolicy({
    kind: 'api',
    routeClass: 'api-public-cache',
  });
  return {
    ...policy,
    kind: 'api',
    routeName: input.routeName,
    path: input.path,
    publicIntent: true,
    clean: true,
  };
}

function ssrNotes(routeShape: MatchRouteShape): RoutePolicyNote[] {
  const responseCodecNotes: RoutePolicyNote[] =
    routeShape.policyInspection.responseCodecKeys.map((codecKey) => ({
      code: 'response-codec-ignored',
      message: 'Response context codec does not affect origin route policy.',
      codecKeys: [codecKey],
    }));
  const deferredNotes: RoutePolicyNote[] = routeShape.deferredBoundaries.map(
    (boundary) => ({
      code: 'deferred-descendant-ignored',
      message: 'Deferred descendant stopped SSR route-policy traversal.',
      pattern: boundary.descendantPattern ?? boundary.boundaryPattern,
    }),
  );
  return [...responseCodecNotes, ...deferredNotes];
}

function privateSsrTaint(
  routeShape: MatchRouteShape,
  requestUrl: URL,
): RoutePolicyTaint {
  if (routeShape.executedPatterns.length === 0) {
    return {
      code: 'private-default',
      message:
        'No executed SSR route matched, so origin policy defaults private.',
      path: requestUrl.pathname,
    };
  }
  const pattern = routeShape.executedPatterns.at(-1);
  if (pattern === undefined) {
    return {
      code: 'private-default',
      message:
        'No executed SSR route matched, so origin policy defaults private.',
      path: requestUrl.pathname,
    };
  }
  return {
    code: 'missing-public-marker',
    message: 'Executed SSR route prefix is not proven public.',
    path: requestUrl.pathname,
    pattern,
  };
}

function codecKeys(codecs: ContextCodecMap | undefined): readonly string[] {
  return codecs ? Object.keys(codecs) : [];
}
