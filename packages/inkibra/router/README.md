# @inkibra/router

Type-safe routing with query DSL, mutations, event streaming, loaders, React hooks, and HMR support built on api-base. Provides a complete transport layer for both core and React-based route handling with Result types for error management.

## Install

```bash
bun add @inkibra/router
```

## Entries

| Entry | Contents |
| --- | --- |
| `@inkibra/router` | Renderer-neutral: route DSL and matcher, context codecs, loaders, deferred runtime, `FetchTransport`, `QueryClient`, `createQueryRuntime`, queries, mutations, capability definitions. Loads without React or the DOM (Native Shell's QuickJS included); `check:boundaries` enforces it. |
| `@inkibra/router/react` | React bindings: `Router`, `Outlet`, `Link`, `Redirect`, `RouterContext`, router hooks, `AwaitResult`, `useQuery`, `CapabilityBoundary`, capability hooks, event-stream hooks. |
| `@inkibra/router/react/client`, `/react/server` | App shell: `start`/`hydrate`, `runServerSideRender`. |
| `@inkibra/router/client` | The transport alone. |
| `@inkibra/router/hmr-client` | Development HMR. |

## Route tree: outlets, `[PARENT]` and queries

A route tree places each page in one of three ways. Choose by where the page
should appear relative to its parent:

| Placement | Builder | Where it renders | Typical use |
| --- | --- | --- | --- |
| Named outlet | `.outlets((o) => ({ main: o.outlet('main', …).segments(…) }))` | **Inside** the parent page, where the parent draws `<Outlet name="main" />` (or `getOutlet('main')`). Parent and child show together. | An app shell around every page; a page with a panel or a list beside its detail. |
| `[PARENT]` replacement | `.outlets((o) => ({ [PARENT]: o.replacement((s) => ({ … })) }))` | **In the parent's own slot**: the outlet the parent itself sits in. The child takes the parent's place. | A detail, `new` or `edit` page that is the screen while it shows. |
| Query | `querySchema` on a page or outlet | Nowhere new: state of the page that is showing. | A sheet, a filter or range, a mode. |

- A replacement matches **before** the parent's named outlets, so a literal
  such as `/new` wins over a dynamic `:id` beside it.
- A segment with no screen of its own (`/routines` in `/routines/:id`) is a
  page that only renders its outlet, with the real page as its `[PARENT]`
  replacement: the URL nests, the screen does not.
- Outlets carry capabilities (`providesCapabilities`) and namespaced query
  (`querySchema`) down to every page matched in them, replacements included.
- A deferred outlet (`o.deferred(…)`) resolves before its child matches; the
  parent shows its placeholder meanwhile.

How renderers read a replacement:

- **The web** renders the replacing page alone in the slot; the replaced
  page does not render (`effectiveBranch` in `lib/render-phase.ts`).
- **A stack renderer** (`createStackApp`, drawn by `router/nsh`) reads the
  same tree as levels (`lib/levels.ts`): a replacement is pushed in its
  parent's slot, over the parent, and going up returns to the parent. A
  named outlet is drawn inside its parent on the same screen. Query is page
  state, never a level.

Going up and going back are different: **up** (`up()`, a native back
button) goes to the level below, computed from the match, so it works after
a deep link; **back** (`back()`) walks the location's history. A
**lock** (`lock()`) refuses navigations it does not allow (a workout in
progress) and reports them.

So the tree, not the renderer, says what stacks: nest a page as a
replacement to stack it on its parent, and mount the same page under another
parent (with its own route) when it must be reachable in that context too.

## Non-React clients

Import `FetchProvider` or `createFetchTransport` from `@inkibra/router/client`.
Both accept an optional request-based `fetch: (request: Request) => Promise<Response>`
for service bindings and other HTTP transports. API requests retain their route
schemas, context codecs, multipart encoding, cancellation, and transport errors.
Injected event streams use the same fetch capability and decode incremental SSE;
completion, invalid frames, and unsubscription close the underlying stream.
Browser clients without an injected fetch retain native `EventSource`.

Use `createWebhookHandler(route, codec)` for raw webhook protocols rather than
passing webhook routes to `createApiHandler`. The codec owns request body/headers
and response interpretation; the transport owns dispatch and cancellation.
Webhook deadlines remain active through response decoding. Codecs can preserve
HTTP refusal statuses and non-JSON bodies without inventing an API response envelope.

## License

MIT
