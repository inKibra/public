import type { InitialLoaderData } from './app-shell-shared';
import type { AppConfigSchema } from './create-app-shared';
import {
  getMetaProperties,
  parseMetaTag,
  readLoaderDataFromMeta,
} from './create-app-shared';
import type { InitialStorageData } from './fetch-provider';
import type { MatchableAppRouteNode } from './route-matcher';

type AnyAppRouteNode = MatchableAppRouteNode;

export type AppDefinition<
  TConfig,
  TTree extends AnyAppRouteNode,
  TDefaults extends Partial<TConfig> = Partial<TConfig>,
> = {
  appId: string;
  schema: AppConfigSchema<TConfig>;
  routes: TTree;
  /** AUTHORED defaults only (a real version string, a feature flag) —
   *  never placeholders for server-injected values. Fields absent here
   *  are compile-REQUIRED at `prepare`, so absence is unrepresentable
   *  instead of faked with `''`. */
  defaultConfig: TDefaults;
};

export type PreparedAppConfig<TConfig, TTree extends AnyAppRouteNode> = {
  app: AppDefinition<TConfig, TTree>;
  config: TConfig;
  loaderData?: InitialLoaderData;
  initialSessionStorage?: InitialStorageData;
  initialDeviceStorage?: InitialStorageData;
  mountPointId?: string;
};
export function createApp<
  TConfig,
  TTree extends AnyAppRouteNode,
  const TDefaults extends Partial<TConfig>,
>(config: {
  appId: string;
  schema: AppConfigSchema<TConfig>;
  routes: TTree;
  defaultConfig: TDefaults;
}): AppDefinition<TConfig, TTree, TDefaults> {
  return {
    appId: config.appId,
    routes: config.routes,
    schema: config.schema,
    defaultConfig: config.defaultConfig,
  };
}

/** The server-injected remainder: everything the app's authored defaults do
 *  not cover MUST be supplied; covered fields may be overridden. */
export type PrepareConfigInput<
  TConfig,
  TDefaults extends Partial<TConfig>,
> = Omit<TConfig, keyof TDefaults> & Partial<TConfig>;

type RequiredConfigKeys<T> = {
  [K in keyof T]-?: undefined extends T[K] ? never : K;
}[keyof T];

/** Options arity: config is REQUIRED only when the app has named required
 *  fields its authored defaults do not cover. Index-signature configs
 *  (`Record<string, never>` empties) and all-optional configs keep the
 *  lenient arm — they have no named field to demand. */
type PrepareArgs<
  TConfig,
  TDefaults extends Partial<TConfig>,
> = string extends keyof TConfig
  ? [options?: { config?: Partial<TConfig> }]
  : [Exclude<RequiredConfigKeys<TConfig>, keyof TDefaults>] extends [never]
    ? [options?: { config?: Partial<TConfig> }]
    : [options: { config: PrepareConfigInput<TConfig, TDefaults> }];

/** Client entry: RESTORE the app config and loader data the server
 *  serialized into the page's meta tags (the client then mounts it with
 *  app-shell `hydrate`). The old `prepare` silently switched on
 *  `typeof window` — two functions in a trench coat; the split lets
 *  `prepare` demand the server-injected config fields at COMPILE time
 *  without breaking client entries that rightly pass nothing. */
export function restore<TConfig, TTree extends AnyAppRouteNode>(
  app: AppDefinition<TConfig, TTree>,
): PreparedAppConfig<TConfig, TTree> {
  const props = getMetaProperties(app.appId);

  const rawConfig = parseMetaTag<unknown>(props.config);
  if (!rawConfig) {
    throw new Error(`Missing meta tag: ${props.config}`);
  }

  const validation = app.schema.config(rawConfig);
  if (!validation.success) {
    throw new Error(
      `Invalid app config from meta tag: ${JSON.stringify(validation.errors)}`,
    );
  }

  // Loader data is now stored directly as SerializableResult (no conversion needed)
  const loaderData = readLoaderDataFromMeta(app.appId) as InitialLoaderData;

  // Read storage-form context values from meta tags.
  const initialSessionStorage =
    parseMetaTag<InitialStorageData>(`${app.appId}:session`) ?? {};
  const initialDeviceStorage =
    parseMetaTag<InitialStorageData>(`${app.appId}:device`) ?? {};

  const mountPointId = parseMetaTag<string>(props.mountPointId);

  return {
    app,
    config: validation.data,
    initialSessionStorage,
    initialDeviceStorage,
    loaderData,
    mountPointId,
  };
}

/** Server entry: merge authored defaults with the injected config. Fields
 *  the app's `defaultConfig` does not cover are REQUIRED here — forgetting
 *  a server-injected value is a compile error at this callsite, not a
 *  placeholder silently served. */
export function prepare<
  TConfig,
  TTree extends AnyAppRouteNode,
  TDefaults extends Partial<TConfig>,
>(
  app: AppDefinition<TConfig, TTree, TDefaults>,
  ...args: PrepareArgs<TConfig, TDefaults>
): PreparedAppConfig<TConfig, TTree> {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    throw new Error(
      'prepare() is the server entry; client bundles restore the serialized config via restore()',
    );
  }
  const options = args[0];
  const mergedConfig = options?.config
    ? { ...app.defaultConfig, ...options.config }
    : app.defaultConfig;

  const validation = app.schema.config(mergedConfig);
  if (!validation.success) {
    throw new Error(`Invalid app config: ${JSON.stringify(validation.errors)}`);
  }

  return {
    app,
    config: validation.data,
    // loaderData, storage, mountPointId set by runServerSideRender
  };
}
