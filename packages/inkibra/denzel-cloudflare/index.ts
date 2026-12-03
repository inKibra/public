import {
  createHostGraphRouter,
  type HostGraphFor,
  type HostRouter,
  type HostRouterOptions,
  type HostRouterRuntime,
  isHostGraph,
  type RuntimeAssetDescriptor,
} from '@inkibra/router-runtime';

export type CloudflareAssetsBinding = {
  fetch(request: Request): Response | Promise<Response>;
};

export type CloudflareExecutionContext = {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
};

export type CloudflareRouterOptions = {
  readonly assets?: CloudflareAssetsBinding;
  readonly router?: HostRouterOptions;
};

export function createCloudflareHostRouterRuntime(
  assets?: CloudflareAssetsBinding,
): HostRouterRuntime {
  return {
    async serveAsset(
      request: Request,
      descriptor: RuntimeAssetDescriptor,
    ): Promise<Response> {
      if (!assets) {
        return new Response('Asset binding unavailable', {
          status: 500,
          headers: { 'Content-Type': 'text/plain' },
        });
      }
      const assetUrl = new URL(descriptor.url, request.url);
      const assetRequest = new Request(assetUrl, {
        method: request.method,
        headers: request.headers,
      });
      return assets.fetch(assetRequest);
    },
    async servePublishedAsset(request: Request): Promise<Response | undefined> {
      if (!assets) return undefined;
      const response = await assets.fetch(request);
      return response.status === 404 ? undefined : response;
    },
  };
}

export function createCloudflareRouter<TInfra>(
  hosts: NoInfer<HostGraphFor<TInfra>>,
  infra: TInfra,
  options: CloudflareRouterOptions = {},
): HostRouter {
  if (!isHostGraph(hosts)) {
    throw new TypeError('createCloudflareRouter requires a host graph');
  }
  return createHostGraphRouter(
    hosts,
    infra,
    createCloudflareHostRouterRuntime(options.assets),
    options.router,
  );
}

type CloudflareWorkerHosts<TEnv extends object, TInfra> =
  | {
      readonly hosts: NoInfer<HostGraphFor<TInfra>>;
      readonly createHosts?: never;
    }
  | {
      readonly hosts?: never;
      readonly createHosts: (env: TEnv) => NoInfer<HostGraphFor<TInfra>>;
    };

export type CloudflareWorkerConfig<
  TEnv extends object,
  TInfra,
> = CloudflareWorkerHosts<TEnv, TInfra> & {
  readonly createInfra: (env: TEnv) => TInfra;
  readonly getAssets?: (env: TEnv) => CloudflareAssetsBinding | undefined;
  readonly router?: HostRouterOptions;
  readonly createRouterOptions?: (env: TEnv) => HostRouterOptions;
};

export type CloudflareWorker<TEnv extends object> = {
  fetch(
    request: Request,
    env: TEnv,
    context: CloudflareExecutionContext,
  ): Promise<Response>;
};

export function createCloudflareWorker<TEnv extends object, TInfra>(
  config: CloudflareWorkerConfig<TEnv, TInfra>,
): CloudflareWorker<TEnv> {
  const routers = new WeakMap<TEnv, HostRouter>();
  return {
    async fetch(request, env, context) {
      let router = routers.get(env);
      if (!router) {
        const hosts =
          config.createHosts === undefined
            ? config.hosts
            : config.createHosts(env);
        router = createCloudflareRouter(hosts, config.createInfra(env), {
          assets: config.getAssets?.(env),
          router: config.createRouterOptions?.(env) ?? config.router,
        });
        routers.set(env, router);
      }
      return router.fetch(request, {
        waitUntil: (operation) => context.waitUntil(operation),
      });
    },
  };
}
