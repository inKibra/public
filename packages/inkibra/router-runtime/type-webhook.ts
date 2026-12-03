import type { BackendHandlerRunContext } from './type-handler-run-context';

export type WebhookRoute = {
  name: string;
  method: string;
  path: string;
};

/** Preserve the route's literal identity without importing its HTTP host. */
export function defineWebhookRoute<const T extends WebhookRoute>(route: T): T {
  return route;
}

export type WebhookHandlerArgs = {
  body: string;
  headers: Headers;
  pathParams: Record<string, string>;
  pathQuery: Record<string, unknown>;
};
export type WebhookHandlerContext<
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
> = {
  run?: TRun;
};

export type WebhookHandler<
  TRoute extends WebhookRoute = WebhookRoute,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
> = {
  route: TRoute;
  /**
   * The largest body this handler reads. A longer body is refused with 413
   * before the handler runs; without it the whole body is read.
   */
  maxBodyBytes?: number;
  handler: (
    args: WebhookHandlerArgs,
    ctx: WebhookHandlerContext<TRun>,
  ) => Response | Promise<Response>;
};

export type WebhookHandlerConfig<
  TName extends string,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
> = {
  name: TName;
  method: string;
  path: string;
  /** See {@link WebhookHandler.maxBodyBytes}. */
  maxBodyBytes?: number;
  handler: WebhookHandler<
    { name: TName; method: string; path: string },
    TRun
  >['handler'];
};

export function createWebhookHandler<
  const TName extends string,
  TRun extends BackendHandlerRunContext = BackendHandlerRunContext,
>(
  config: WebhookHandlerConfig<TName, TRun>,
): WebhookHandler<{ name: TName; method: string; path: string }, TRun> {
  return {
    route: {
      name: config.name,
      method: config.method,
      path: config.path,
    },
    ...(config.maxBodyBytes === undefined
      ? {}
      : { maxBodyBytes: config.maxBodyBytes }),
    handler: config.handler,
  };
}
