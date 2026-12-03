import {
  isContextualApiRoute,
  isPublicApiRoute,
  type PublicApiRouteMap,
} from './api-route';
import {
  type ApiRouteImplementations,
  type ApiRouteMap,
  type ApplicationApiRouteHandler,
  selectPublicApiRouteImplementations,
} from './app-route';

export class PublicSsrExecutionError extends Error {
  constructor(routeName: string, reason: 'contextual' | 'unbranded') {
    super(
      `Public SSR cannot execute ${reason} API route "${routeName}" before hydration`,
    );
    this.name = 'PublicSsrExecutionError';
  }
}

export const EMPTY_PUBLIC_CTX: Record<string, never> = Object.freeze({});
export const EMPTY_PUBLIC_CTX_RESULT: Record<string, never> = Object.freeze({});

export function filterPublicLoaderApi<
  TSelected extends ApiRouteMap,
  TAll extends TSelected,
>(
  pageApiRoutes: TSelected,
  implementations: ApiRouteImplementations<TAll>,
): ApiRouteImplementations<PublicApiRouteMap<TSelected>> {
  return selectPublicApiRouteImplementations(pageApiRoutes, implementations);
}

export function createGuardedPublicSsrImplementations<
  TSelected extends ApiRouteMap,
  TAll extends TSelected,
>(
  pageApiRoutes: TSelected,
  implementationsForPage: ApiRouteImplementations<TAll>,
): ApiRouteImplementations<TSelected> {
  const guarded: Partial<ApiRouteImplementations<TSelected>> = {};

  const guardRoute = <TRouteName extends keyof TSelected>(
    routeName: TRouteName,
  ): ApplicationApiRouteHandler<TSelected[TRouteName]> => {
    const route = pageApiRoutes[routeName]!;
    const implementation = implementationsForPage[routeName]!;
    if (isPublicApiRoute(route)) return implementation;

    const reason = isContextualApiRoute(route) ? 'contextual' : 'unbranded';
    return {
      route: implementation.route,
      execute: () =>
        Promise.reject(new PublicSsrExecutionError(route.name, reason)),
    };
  };

  for (const routeName of Object.keys(pageApiRoutes) as Array<
    keyof TSelected
  >) {
    guarded[routeName] = guardRoute(routeName);
  }

  return guarded as ApiRouteImplementations<TSelected>;
}
