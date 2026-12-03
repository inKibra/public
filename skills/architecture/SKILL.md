---
name: architecture
description: Place domain modules, API routes, runtime operations and applications; reason about package/dependency direction, canonical capability ownership, execution placement and maintained design documentation.
---

# Architecture

## Layers

Every package belongs to one of three layers. Place code by what it needs to run, not by which concept it touches.

| Layer | Packages | Owns | Never contains |
| --- | --- | --- | --- |
| API | `{domain}-api` | Isomorphic code that runs on servers, in Cells and in the browser: domain types, every wire contract, generated schemas, pure rules, domain-owned UI. | `@inkibra/dal-connection`, any `*-runtime` package (including `@inkibra/router-runtime`), server SDK clients, route or webhook handlers, hand-written function types for operations. |
| Runtime | `{domain}-runtime` | What a host does, written against injected dependencies: route handlers (`createApiRouteHandler` from `@inkibra/router`), collections and schemas, queries, transactions, provider calls, webhook route declarations and handlers. Composable and testable with test drivers. | Concrete drivers, credentials, configuration loading, `createBackend`, mounts. |
| Host | the deployable applications: a web server, a Cell deployment | Composition: concrete drivers, credentials, configuration, authorization context, backends and mounts. Passes one runtime's handlers into another as dependencies. | Domain logic and storage queries. |

Runtime imports API; API never imports runtime, including type-only imports. Hosts import both. Dependency injection alone does not prove portability: inspect transitive imports.

Two defaults decide most placement questions:

- **Every contract is an `@inkibra/router` contract.** Browser routes, internal server-to-server routes, event streams and webhooks all use the router. An internal route is a route whose handler a host passes as a dependency and the caller runs with `handler.execute(args, ctx)`, without HTTP; "internal only" is never a reason for a hand-written interface or function type. If you are writing a contract without `@inkibra/router`, you are probably doing it wrong. One exception: a runtime function that must join its caller's transaction (for example billing's `prepareUsageOrder(tx, …)`) is a runtime export another runtime imports directly; a route cannot join a caller's transaction.
- **Storage and filtering use their owners.** `@inkibra/dal-connection` on servers; the router query client and `@inkibra/query-cache` on clients; `@inkibra/filters` for predicates in both. Loading rows to `.filter`/`.some` them, `Map`-based buffers of domain data and `useEffect` + `useState` fetching are warning signs.

## API package layout

An API package contains only:

- `type-<name>.ts`: one domain type, especially anything stored or cached on the client. Query-cache and the DAL key entities by `type` and `id`, so the main type declares `id` (`Brand<typeof X.typename> & BrandRegex<typeof X.typename>`) and `type: typeof X.typename`, and its namespace exports `typename`, `Id`, related value types, constructors and pure rules.
- `api.routes.ts`, or `api/routes/*.ts` when large: every wire contract. Route operation namespaces (`PathParams`, `PathQuery`, `Body`, `Response`, `Route`), internal routes, event streams, webhook payloads, workflow operation contracts, shared error descriptors and response projections.
- `*.schemas.ts`: generated validators only.
- `index.ts` and `package.json` exports.
- `app/`, `components/`, `hooks/`: domain-owned UI that consumes those contracts.

Nothing else. A module that fits none of these slots is a wire contract (`api.routes.ts`), part of an entity's namespace, or runtime code.

**Entity test:** does the DAL or query-cache hold it by `type` and `id`? Then it is a `type-*` entity. Otherwise it is a request, response or payload in `api.routes.ts`. Provider payloads (Stripe, Telnyx) are wire contracts, not entities.

Ask which larger domain owns the concept and group related concepts there; one product's package is not a default destination for unrelated work. Cohesive reuse can justify a separate package; neither a new package nor a new contract kind is required merely to complete a pattern.

`bun run lint:api-boundary` rejects DAL and `*-runtime` imports in API packages against a shrinking baseline (`scripts/lint-api-boundary.baseline.txt`). It cannot see hand-written interfaces or misplaced modules; this section and the counterexamples below cover those.

Foundations such as auth and billing are what products build on: a foundation never imports a product package (a lint can enforce it). A product's billing configuration lives in billing (its catalogs) or reaches it through a billing contract.

## Counterexamples

Each of these shipped, was reviewed and was rewritten:

| Wrong | Right |
| --- | --- |
| `BillingAccount.ensure(handles, …)`: a DAL operation in an API namespace | A runtime handler behind a billing route; API keeps the pure rule it applies. |
| `UsagePaymentActions`, `UsageReporter`: function types describing another package's operations | Internal billing routes. Callers receive the handler and `execute` it. |
| `type-billing-webhook.ts`, `type-telnyx.ts`: provider payloads in type files | Payloads in `api.routes.ts`; webhook route declarations and handlers in runtime. |
| `usage-completion.ts`: an in-memory recorder that buffers measurements and reports them later | Each measurement goes through the billing route as it happens; billing deduplicates by natural key. |
| `type-usage-view.ts`: a computed, uncached view in a type file | The usage route's response type. |
| Paging through rows 100 at a time and checking each page with `.some` | One DAL query with `@inkibra/filters` and `limit: 1`. |
| `defineWebhookRoute`/`createWebhookHandler` in an API package | Runtime, next to the host that mounts it. |
| A product's own billing record, payment-provider customer, referral codes and partner offers in its product package | One `BillingAccount` per owner holds the provider customer; referral codes, partner offers and rewards are billing entities for every product; catalogs live in billing. |

## Direction and execution

- Use typed DAL handles, queries and transactions directly in runtime. No repository classes, CRUD forwarding services or hand-restated DAL interfaces. Extract meaningful domain operations when they have a real responsibility, not a wrapper for every method.
- Hosting a capability does not transfer its semantic ownership to the host. Pure rules stay in API; orchestration that needs dependencies is runtime; only composition is host.
- Foundations/tooling never import their higher-level consumers. For example, a build tool must not depend on a framework it builds for: consumer-specific integration belongs with the consumer/composition (it passes its plugin in). Acyclic can still be architecturally wrong; prevent both bad direction and cycles.
- Cross-domain references use their actual owner. Coordination can belong at composition; a genuinely reusable unit can have its own package. Do not fork types or extract a miscellaneous shared bucket just to break a cycle.
- Use `workspace:*` for internal dependencies and the root catalog for shared versions. Preserve meaningful capability names across API/runtime pairs.

## Scope and cutovers

Use the canonical capability rather than a second implementation. Fix an actual owner defect if the requested behavior requires it; don't convert every defect into a separate permission ritual or consumer fallback. An unrelated concern is not a task requirement. Escalate real authorization gaps or materially different product choices.

Use the minimum sufficient behavior supported by the nearest canonical owner and the requested product contract. Do not add stronger durability, retries, reconciliation, abstraction or compatibility merely because a review imagines a possible failure. Name a real unsupported requirement before expanding scope; preserve an explicitly accepted operator-dependent policy.

Move callers directly to the intended end state. Don't keep aliases, duplicated contracts or compatibility wrappers just to keep intermediate edits green. Data needs a real safe transition: skill://data-access owns current/old storage rules; client and server update together.

Keep query work at the correct owner: use DAL selection rather than fetching an unbounded set to filter in a handler. This does not mandate a fat server—clients still compose domain responses into their views. Do not pre-design hypothetical infrastructure or scale tiers.

Within client UI, pages own fetching, effects and refresh cadence; presentation receives data and intent callbacks. `skill://frontend` owns that boundary. Reusable semantic UI stays domain-independent; product pages map canonical domain contracts into it.

## Documentation

Keep task notes and evolving designs in local://; consider promotion at review/PR preparation only when the user wants a maintained design doc for that system. Existing design docs describe current state and must change with the system. Use graph queries for claims that depend on references/dependencies and checked @evidence for meaningful durable obligations, not mandatory Grounding sections or repeated reviews.

| Task | Reference |
| --- | --- |
| API routes, schemas, handlers and domain-owned app surfaces | [API modules](references/api-modules.md) |
| Subdomain types, namespace helpers and route/entity types | [Entity types](references/entity-types.md) |
| Locate existing domain/package owners | [Module map](references/module-map.md) |
| Decide client, per-principal or shared execution | [Execution placement](references/execution-placement.md) |
| Reference queries and maintained @evidence-linked design docs | [Graph and documentation](references/graph-grounding.md) |

This repository's own examples and package map, where a skill has them, are in `local/` beside it (not published).

Type contracts: `skill://type-system`. DAL mechanisms: `skill://data-access`. React/Storybook: `skill://frontend`. No mandatory architecture agent or review gate.
