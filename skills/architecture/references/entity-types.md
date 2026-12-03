# Subdomain types and route contracts

## One owner for each concept

Put `type-{sub-domain}.ts` in the owning `{domain}-api` package. Choose the larger domain first: a training domain's `type-profile.ts`, `type-routine.ts` and `type-exercise.ts` are related concepts in one package, not a reason to put unrelated concepts there. Reuse may justify a cohesive package of its own.

A `type-*` file holds a domain type: something the DAL stores or query-cache holds on the client, both of which key entities by `type` and `id`. The main exported type sits above its matching namespace and declares `id` (`Brand<typeof X.typename> & BrandRegex<typeof X.typename>`) and `type: typeof X.typename`; the namespace exports `typename` and `Id`. Keep associated value types, constants, constructors, transformations and pure business rules in that namespace, including in-memory helpers that need no dependencies. Include only the surfaces the concept needs; do not require a classifier, creation function or separate service for every type.

Requests, responses, provider payloads, computed views and workflow operation contracts are not entities: they belong in `api.routes.ts` with their operation. See the [entity test](../SKILL.md#api-package-layout).

- Keep the owner's established type name; don't rename existing entities just to enforce one prefix.
- Use the owner's branded ID, directly or via `Entity['id']` / `Entity.Id`. Construct IDs with the canonical Brand helper and typename constant, not a cast or repeated string literal.
- Derive Creation/Modification and related field types from the canonical contract. A genuinely different operation/view shape is allowed, but its mapping and ownership must be explicit.
- Keep content-type constants and corresponding type aliases with their owner. Use existing helpers such as entity fromCreation/fromModification and RemoteBinaryLocatorUtil.createRequest rather than reconstructing their invariants.
- A helper must add meaningful domain behavior or reuse. Don't wrap plain property access or forward DAL calls solely to create another layer.
- Discriminators classify declared variants. An unknown value needs full boundary validation before a helper can claim it is a complete entity; copying an existing typename-only guard is not proof.

Existing `type.ts`/`types.ts` modules remain the canonical source until deliberately reorganized; never create a parallel owner alongside them. Current types live here; old stored representations/conversion wiring live at composition per `skill://data-access`.

## Route contracts belong to their operations

Use the owning package's established `api.ts`, `api.routes.ts`, or `api/routes/` structure. Operation namespaces own PathParams, PathQuery, Body, Response and Route; route-only composite types belong with the operation, not in an unrelated common DTO file or a `type-*` file. Internal server-to-server routes and webhook payloads live here too.

- Bodies reuse entity Creation/Modification where those are the actual contract. Don't invent a duplicate `CreateEntityBody` shape.
- Path parameters retain branded IDs. Use the router's existing empty/no-body types and validators for the actual route pattern.
- Responses use canonical entity types and the router's SerializableResult/status contracts, including owner-defined errors. Do not reconstruct a compatible response union or put additional domain objects in metadata merely to avoid owning a response shape.
- Route schemas bind the actual pathParams/pathQuery/body/response validators. Adjacent .schemas.ts files contain generated declarations only; they import types from the owner.
- Explicit operation projections are legitimate; copying entity fields by hand is not a projection mechanism. Use indexed/utility derivation and an explicit mapper when meanings differ.

See [API modules](api-modules.md) for route factories, schema forms, direct execution and webhook placement, and skill://type-system/references/connectedness.md for source-connected types. Runtime handlers coordinate dependencies and effects; hosts wire them. None of this requires a repository/service layer between the DAL and a domain operation.
