# API module architecture

API packages are cohesive domain boundaries, not DTO-only directories. They own current domain types, branded IDs, pure rules and the public contract module; route/client/app surfaces exist when the domain uses them. API packages never import the DAL: collections, queries, transactions and provider execution belong to the capability runtime, and web composes concrete dependencies. API never imports runtime.

Sources in `@inkibra/router` for this skill:

- Route factories and schema markers: `packages/inkibra/router/lib/api-route.ts`, `packages/inkibra/router/lib/event-stream-route.ts`
- Results: `packages/inkibra/router/lib/result.ts`
- Context transport: `packages/inkibra/router/lib/context-codec.ts`, `packages/inkibra/router/lib/context-schema.ts`
- Backends: `packages/inkibra/router-runtime/lib/create-backend.ts`

The domain packages below (`blog-api`, `social-api`, `auth-api`, `training-api`, a `web` host) illustrate the patterns; they are not part of this repository. This repository's own examples, where it has them, are in `../local/`.

## 1. Package layout of an API package

A domain API package lives with the other packages of its scope; select its larger domain, not one product by default. Prefer `type-{sub-domain}.ts` for each related concept. The existing `@<scope>/blog-api` layout below illustrates an older compact package, not mandatory scaffolding:

```text
packages/<scope>/blog-api/
  api.ts        # route contracts, operation namespaces, error descriptor types, route map
  schemas.ts    # typia validator source consumed by route schemas
  types.ts      # domain entity/value types
  index.ts      # package root re-exports
  package.json  # Bun package metadata and exports
```

`packages/<scope>/blog-api/package.json` exports the root plus subpaths:

```json
{
  "main": "./index.ts",
  "types": "./index.ts",
  "exports": {
    ".": "./index.ts",
    "./api": "./api.ts",
    "./schemas": "./schemas.ts",
    "./types": "./types.ts"
  }
}
```

`packages/<scope>/blog-api/index.ts` is only:

```ts
export * from './api';
export * from './types';
```

### Package breadth follows ownership

The `-api` suffix does not require a contract-only package. Choose the package shape from the domain boundary:

- A narrow API may contain only route contracts, schemas, entity/value types, and exports.
- An app-capable API package should colocate the application and reusable client surfaces it canonically owns. Use package-local `app/`, `components/` and `hooks/` when those surfaces coordinate around the same contracts and domain types. Anything else follows the closed layout in [the architecture skill](../SKILL.md#api-package-layout).
- Examples include reusable authentication components in `auth-api`, an app and feed components in `social-api`, and member plus partner applications in `training-api`.
- Do not move domain-owned UI into an unrelated central package merely because its owner is named `*-api`. Conversely, do not turn an API package into a miscellaneous frontend bucket: colocated surfaces must consume and expose that package's domain capability.
- Keep entry points explicit through `package.json` exports and the package root. Apps and components should import canonical route/entity contracts from their owning package rather than redeclaring compatible shapes.
- Handler implementations live in the capability runtime, written with `createApiRouteHandler` against injected dependencies; hosts mount or pass them. Domain-owned helpers and pure rules stay with the owning type modules. Do not create forwarding services to separate a function from the existing DAL.

Preserve each package's established file organization:

- Some packages use a single `api.ts` (`blog-api`, `social-api`).
- Most keep public contracts in `api.routes.ts`, or focused modules under `api/routes/` when large (`auth-api`, `training-api`). The module holds shared error descriptors, operation namespaces and the route map. A module with no HTTP routes yet can still hold a domain's shared errors and its internal capability contracts.
- Route modules may pair contracts with adjacent `*.schemas.ts` files, such as `training-api/api/routes/main.schemas.ts` and `team-memberships.schemas.ts`.
- New related concepts use root `type-{sub-domain}.ts` owner modules. Existing `types.ts` or `type.ts` owners remain canonical until intentionally reorganized; do not duplicate them. Route modules define operation contracts, not a second set of domain entities.

## 2. Route contract pattern

### Operation namespaces

Use a namespace per operation. Examples in `blog-api/api.ts` define `PathParams`, `PathQuery`, `Body`, `Response`, and `Route`:

```ts
export namespace CreateBlogPost {
  export type PathParams = EmptyObject;
  export type PathQuery = EmptyObject;
  export type Body = InkibraBlogPost.Creation;
  export type Response =
    | SerializableResult.OkWithStatusCode<InkibraBlogPost, StatusCode.CREATED>
    | SerializableResult.ErrWithStatusCode<
        BLOG_POST_SLUG_EXISTS_FAILURE,
        StatusCode.CONFLICT
      >;
  export const Route = CreateBlogPostRoute;
}
```

Names vary by package generation, so preserve local convention:

- `blog-api/api.ts` route constants are named `CreateBlogPostRoute`, while route `name` values are camelCase such as `'createBlogPost'`.
- `social-api/api.ts` puts `Route` inside each namespace and uses PascalCase route `name` values such as `'StartRender'`.
- Backend handler maps must match route names where `createBackend` enforces that relationship. In `auth-api.router-backend.ts`, keys such as `ResumeInkibraSession` and `GetCurrentInkibraSession` satisfy `Record<keyof typeof InkibraSessionApiRoutes, AnyApiRouteHandler>`.

### `defineRouteSchema`

`@inkibra/router` exposes `defineRouteSchema` from `api-route.ts` with two current patterns.

Explicit validator form, for example in `blog-api/api.ts`:

```ts
export const CreateBlogPostRoute = createAPIRoute({
  name: 'createBlogPost',
  method: HttpMethod.POST,
  path: '/api/inkibra/blog/posts',
  schema: defineRouteSchema<
    CreateBlogPost.PathParams,
    CreateBlogPost.PathQuery,
    CreateBlogPost.Body,
    CreateBlogPost.Response
  >({
    pathParams: validateEmptyObject,
    pathQuery: validateEmptyObject,
    body: validateCreateBlogPostBody,
    response: validateCreateBlogPostResponse,
  }),
  fileInput: undefined,
});
```

Marker form, for example in `training-api/api/routes/team-memberships.schemas.ts`:

```ts
export const listTeamMembershipsSchema = defineRouteSchema<{
  pathParams: ListTeamMemberships.PathParams;
  pathQuery: ListTeamMemberships.PathQuery;
  body: ListTeamMemberships.Body;
  response: ListTeamMemberships.Response;
}>();
```

The marker overload is zero-argument and expects a contract object with exactly the route contract fields used by `api-route.ts`: `pathParams`, `pathQuery`, `body`, and `response`.

### `createAPIRoute`

`createAPIRoute` is the route factory for normal HTTP API routes. Its config includes `name`, `method`, `path`, `schema`, and optional transport concerns such as `contextCodec`, `createsContextCodec`, and `fileInput`.

Authenticated routes attach context codecs. For example, in `social-api/api.ts`:

```ts
const authContextCodec = { auth: AuthContextCodec };

export const Route = createAPIRoute({
  name: 'StartRender',
  method: HttpMethod.POST,
  path: '/api/inkibra/social/renders',
  schema: defineRouteSchema<StartRender.PathParams, StartRender.PathQuery, StartRender.Body, StartRender.Response>({
    pathParams: validateEmptyObject,
    pathQuery: validateEmptyObject,
    body: validateRenderStartBody,
    response: validateRenderStartResponse,
  }),
  contextCodec: authContextCodec,
});
```

File uploads use `fileInput`. For example, in `social-api/api.ts`:

```ts
export namespace UploadLibraryImage {
  export type Body = undefined;
  export type FileInputDescription = {
    image: SingleFile<
      MimeType.IMAGE_JPEG | MimeType.IMAGE_PNG | MimeType.IMAGE_WEBP
    >;
  };

  export const Route = createAPIRoute({
    name: 'UploadLibraryImage',
    method: HttpMethod.POST,
    path: '/api/inkibra/social/library/images',
    schema: defineRouteSchema<PathParams, PathQuery, Body, Response>({
      pathParams: validateEmptyObject,
      pathQuery: validateEmptyObject,
      body: validateUndefined,
      response: validateLibraryImageUploadResponse,
    }),
    fileInput: {
      image: {
        allowableMimeTypes: [
          MimeType.IMAGE_JPEG,
          MimeType.IMAGE_PNG,
          MimeType.IMAGE_WEBP,
        ],
      },
    },
    contextCodec: authContextCodec,
  });
}
```

`createsContextCodec` is part of `ApiRouteConfig` in `api-route.ts`; use it only when a route response creates transport context that `@inkibra/denzel-bun` should encode back to the client. Define codecs with `createContextCodec` and schemas with `defineContextSchema` from `@inkibra/router`.

`createPublicAPIRoute` is available from `api-route.ts` for routes that must be branded public and cannot carry `contextCodec` or `createsContextCodec`. Its config omits those context fields and still accepts the normal route fields plus optional `fileInput`.

### Context codecs and context schemas

`context-codec.ts` defines `createContextCodec(config)`. Its config carries context identity, schema, scope/security, and enforcement behavior. Codec maps are plain objects keyed by codec name, and the type layer validates that map keys match codec names.

`context-schema.ts` defines `defineContextSchema` in explicit validator and marker forms. The marker form accepts a contract with `data`, `warning`, and `error` fields:

```ts
const schema = defineContextSchema<{
  data: MyContextData;
  warning: MyContextWarning;
  error: MyContextError;
}>();
```

### EventStream routes

`event-stream-route.ts` exposes `createEventStreamRoute`, `defineEventStreamSchema`, and `EventStreamCompletion`.

For example, in `social-api/api.ts`:

```ts
export namespace RenderStatusStream {
  export interface Events extends EventStreamEventTypes {
    heartbeat: { timestamp: number };
    progress: {
      overall: number;
      framesRendered: number;
      timeRemainingMs?: number;
    };
    done: {
      output: RemoteBinaryLocatorRequest<InkibraSocialPost.VideoContentType>;
    };
    error: {
      message: string;
      name?: string;
    };
  }

  export type PathParams = { renderJobId: InkibraSocialRenderJob.Id };
  export type PathQuery = EmptyObject;
  export type EventTypes = Events;

  export const Route = createEventStreamRoute({
    name: 'RenderStatusStream',
    path: '/api/inkibra/social/renders/:renderJobId/stream',
    schema: defineEventStreamSchema<
      PathParams,
      PathQuery,
      EventTypes,
      undefined,
      undefined
    >({
      pathParams: validateRenderStatusStreamPathParams,
      pathQuery: validateEmptyObject,
      eventTypes: validateRenderStatusStreamEventTypes,
      completionData: validateUndefined,
      completionError: validateUndefined,
    }),
    contextCodec: authContextCodec,
  });
}
```

`defineEventStreamSchema` also has a zero-argument marker overload with `pathParams`, `pathQuery`, `eventTypes`, `completionData`, and `completionError`. `training-api/api/routes/main.schemas.ts` shows marker-style route schemas and an explicit EventStream schema in the same schema source file.

## 3. Response/Result conventions

Route `Response` types are serializable discriminated unions. `router/lib/result.ts` defines:

```ts
export type SerializableResult<OkType, ErrType> =
  | { type: 'Ok'; value: Exclude<OkType, undefined>; statusCode: StatusCode }
  | { type: 'Err'; error: Exclude<ErrType, undefined>; statusCode: StatusCode };
```

Prefer the namespace helpers for route responses:

- `SerializableResult.OkWithStatusCode<T, StatusCode.X>`
- `SerializableResult.OkWithStatusCodeAndMetadata<T, StatusCode.X, Metadata>`
- `SerializableResult.ErrWithStatusCode<E, StatusCode.X>`
- runtime constructors `SerializableResult.toOk`, `SerializableResult.toOkWithMetadata`, and `SerializableResult.toErr`

### Mutation response shape

A successful mutation normally returns the canonical domain object it created
or modified. If the client needs other objects afterward, it requests them
through their owning routes. Keep that interaction reasonable through good
domain boundaries rather than page-shaped backend responses.

Metadata is reserved for non-domain response adjuncts: protocol data such as
pagination cursors/counts, or access data such as a scoped token needed to read
a file referenced by the returned object. It is not a channel for additional
domain objects or page hydration. Backend handlers and route contracts are
shaped around domain objects, domain types, and domain operations; the client
composes those responses into pages. The backend never models the page that
invoked it.

Example response union from `blog-api/api.ts`:

```ts
export namespace GetBlogPost {
  export type PathParams = { postId: InkibraBlogPost.Id };
  export type PathQuery = EmptyObject;
  export type Body = undefined;
  export type Response =
    | SerializableResult.OkWithStatusCode<InkibraBlogPost, StatusCode.OK>
    | SerializableResult.ErrWithStatusCode<
        BLOG_POST_NOT_FOUND_FAILURE,
        StatusCode.NOT_FOUND
      >;
  export const Route = GetBlogPostRoute;
}
```

Example response union with auth failures from `social-api/api.ts`:

```ts
type AuthFailureResponse =
  | SerializableResult.ErrWithStatusCode<
      AuthUnauthenticatedRequestErrorDescriptor,
      StatusCode.NOT_AUTHENTICATED
    >
  | SerializableResult.ErrWithStatusCode<
      AuthForbiddenRequestErrorDescriptor,
      StatusCode.FORBIDDEN
    >;
```

Handlers return these values. For example, in `auth-runtime/handlers/inkibra-session-core.ts`:

```ts
return SerializableResult.toErr(
  {
    code: 'INKIBRA_SESSION_ALREADY_LOGGED_IN_FAILURE',
    message: 'Already logged in.',
    data: undefined,
  },
  StatusCode.FORBIDDEN,
);
```

## 4. Schemas

`schemas.ts` and `*.schemas.ts` are source files. Use the package's explicit schema preparation scripts; ordinary cache consumers do not start a compiler. Do not commit generated validator JavaScript. See the build-pack toolchain runbook.

Keep schema source transform-only: validator/schema value declarations plus
their imports. Route DTOs, projections, parsers, normalizers, and other runtime
helpers remain in the adjacent API contract module; schema files import those
types instead of becoming a second contract owner.

Example `blog-api/schemas.ts` imports base validators and typia, then exports validator constants:

```ts
import { validateEmptyObject } from '@inkibra/api-base/schemas';
// eslint-disable-next-line no-restricted-imports -- typia is allowed in schema files
import typia from 'typia';
import type { CreateBlogPost } from './api';

export { validateEmptyObject };
export const validateUndefined = typia.createValidate<undefined>();
export const validateCreateBlogPostBody =
  typia.createValidate<CreateBlogPost.Body>();
export const validateCreateBlogPostResponse =
  typia.createValidate<CreateBlogPost.Response>();
```

Use helpers such as `validateEmptyObject` from `@inkibra/api-base/schemas` instead of reauthoring empty validators.

For marker-style schemas, keep the marker calls in `*.schemas.ts` files so the preload/build transform can expand them:

```ts
export const createTeamMembershipSchema = defineRouteSchema<{
  pathParams: CreateTeamMembership.PathParams;
  pathQuery: CreateTeamMembership.PathQuery;
  body: CreateTeamMembership.Body;
  response: CreateTeamMembership.Response;
}>();
```

Packages activate the transform through their preload setup (`bunfig.toml`/`preload.ts`). Focused Bun test runs that need schema expansion may pass `--preload ./preload.ts` from the package under test.

## 5. Handlers, direct execution and composition

A route contract has one implementation, in the capability runtime: `createApiRouteHandler({ route, handler })` from `@inkibra/router`, taking the runtime's dependencies (driver, provider clients, configuration, other runtimes' handlers) as factory arguments. That same handler object serves both transports:

- **HTTP:** a host registers it in `createBackend`'s `apiHandlers`.
- **Server-to-server:** a host passes it to another runtime or handler as a dependency, and the caller runs `handler.execute(args, ctx)` directly, without HTTP. Type the dependency with the route, not a hand-written function type: `ApiRouteHandler<typeof Route, ApiRouteExecuteContext<typeof Route, RunContext>, ApiRouteHandlerContext<typeof Route, RunContext>>`. For example, a `CheckSubscriptionStatusHandler` that a scheduled job executes, generic over the host's run context.

An internal-only route is simply never registered in a public backend; its contract still lives in the API package's `api.routes.ts`. Route paths still follow the `/api/inkibra/` prefix rule.

Webhooks follow the same split. The provider payload is a wire contract in the API package's `api.routes.ts` with its generated validator. The route declaration (`defineWebhookRoute`) and handler (`createWebhookHandler`) live in runtime next to the host that mounts them, because nothing isomorphic needs them. A handler that admits events to a workflow shows, validates, resolves the target and calls the workflow client's `acceptEvent` itself (as a billing webhook handler does); there is no separate workflow-webhook framework.

Older backends still carry logic in `web/backends/`; that is debt, not a pattern. The examples below show transport binding mechanics only.

Example handler factory in `web/backends/create-web-api-handler.ts`:

```ts
export function createWebApiHandler<R extends AnyApiRoute>(
  config: ApiRouteHandlerConfig<
    R,
    ApiRouteHandlerContext<R, WebHandlerRunContext>
  >,
): ApiRouteHandler<
  R,
  ApiRouteExecuteContext<R, WebHandlerRunContext>,
  ApiRouteHandlerContext<R, WebHandlerRunContext>
> {
  return createApiRouteHandler<R, WebHandlerRunContext>(config);
}
```

Example handler shape in `auth-runtime/handlers/inkibra-session-core.ts`, written with the runtime's bound factory (`createAuthApiHandler`, `auth-runtime/handler-run.ts`):

```ts
export const resumeInkibraSessionHandler = ({ dal }: { dal: InkibraSessionDal }) => {
  return createAuthApiHandler<typeof ResumeInkibraSessionRoute>({
    route: ResumeInkibraSessionRoute,
    handler: async (args, ctx) => {
      const auth = ctx.auth.value;
      // ...domain work...
      return SerializableResult.toErr(
        {
          code: 'INKIBRA_SESSION_ALREADY_LOGGED_IN_FAILURE',
          message: 'Already logged in.',
          data: undefined,
        },
        StatusCode.FORBIDDEN,
      );
    },
  });
};
```

A backend registers a map of route-name keys to handlers, then calls `createBackend` from `@inkibra/router-runtime`. For example, in `web/backends/auth-api.router-backend.ts`:

```ts
function createAuthApiHandlers(deps: BoundAuthRouterBackendDeps) {
  return {
    ResumeInkibraSession: resumeInkibraSessionHandler({ dal: deps.dal }),
    GetCurrentInkibraSession: getCurrentInkibraSessionHandler({
      dal: deps.dal,
      sessionUtil: deps.sessionUtil,
    }),
    // ...more handlers...
  } satisfies Record<keyof typeof InkibraSessionApiRoutes, AnyApiRouteHandler>;
}

export function createAuthBackend(deps: AuthRouterBackendDeps) {
  return createBackend({
    name: 'auth-router-backend',
    logger: deps.logger,
    jwtConfig,
    apiHandlers: createAuthApiHandlers(boundDeps),
    buildHandlerRunContext: ({ request, logger }) =>
      buildWebHandlerRunContext({ request, logger }),
  });
}
```

`@inkibra/router-runtime/lib/create-backend.ts` documents `createBackend` as the unified handler collection for HTTP and internal calls. Its `BackendConfig` accepts `apiHandlers`, optional `streamHandlers`, optional `webhookHandlers`, `jwtConfig`, and `buildHandlerRunContext`.

Backends are composed in `web/server/backends/index.ts` and passed to the router in `web/server/server.ts`:

```ts
export const router = createRouter({
  backends,
  originResources: [SiteDriverManifestOriginResource],
  staticDirs: {
    '/dist': './dist',
  },
  frontends: [
    AdminFrontend,
    AuthFrontend,
    LegalFrontend,
    InkibraFrontend,
    SessionEventBusFrontend,
    ShowcaseFrontend,
    PartnerWorkspaceFrontend,
  ],
  rootRedirects,
  modules: [hsts(), compression(), cors({ /* ... */ }), requestLogging({ logger })],
});
```

Client-side consumption is route-binding based: app frontends receive `apiImplementations` from backend handler maps, and client code should use `@inkibra/router` queries and route bindings rather than ad-hoc fetch wrappers or `useEffect` + `useState` fetching.

## 6. Naming conventions

| Thing | Convention | Example |
|---|---|---|
| API package name | `@<scope>/<domain>-api` or another existing package-local API name | `@<scope>/blog-api`, `@<scope>/social-api` |
| Entity type | `Inkibra` prefix for Inkibra-owned record types | `InkibraBlogPost`, `InkibraSocialDraft` |
| Route namespace | PascalCase operation name | `CreateBlogPost`, `GetBlogPost`, `RenderStatusStream` |
| Route constant | Preserve package convention: either exported `<Operation>Route` constants or namespace-local `Route` | `CreateBlogPostRoute`; `RenderStatusStream.Route` |
| Route `name` | Preserve package convention; backend handler keys must match route maps where `createBackend` checks names | `'createBlogPost'` in blog; `'StartRender'` in social/auth-style route maps |
| Error descriptor type | SCREAMING_SNAKE_CASE ending in `_FAILURE` | `BLOG_POST_NOT_FOUND_FAILURE`, `SOCIAL_DRAFT_NOT_FOUND_FAILURE` |
| Error value via `defineError` | PascalCase descriptor constant ending in `Error` | `SocialProfileNotFoundError = defineError('SOCIAL_PROFILE_NOT_FOUND_FAILURE').message<'Social profile not found'>()` |
| URL prefix | Every API route path literal matched by the route lint rule must start with `/api/inkibra/` | `/api/inkibra/blog/posts`, `/api/inkibra/session`, `/api/inkibra/social/drafts` |
| Schema source files | `schemas.ts` or colocated `*.schemas.ts`; typia is allowed there with a lint suppression comment | `blog-api/schemas.ts`, `training-api/api/routes/main.schemas.ts` |

The enforced URL prefix is exactly what `.ast-grep/require-inkibra-api-prefix-ts.yml` checks: TypeScript object pairs whose text matches `path: '/...` or `path: "/...` must match `path: '/api/inkibra/...` or `path: "/api/inkibra/...`. Root `package.json` runs this through `bunx ast-grep scan` in `lint:routes:api-prefix` against the API route files listed there.

## Type connectedness

The API package owns its public route/entity contracts; clients and server handlers import those types instead of recreating compatible shapes. Apply `skill://type-system/references/connectedness.md` whenever new API/entity/schema types overlap an existing workspace or external SDK contract.
