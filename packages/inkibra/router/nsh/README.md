# The router for NSH apps

`index.tsx` is to Native Shell what the router's React binding is to the web:
an app built on an app route tree runs the same way on both.

- **Pages** receive the web's page props: `params`, `query`, `loaderData`,
  `ctx` (with the page's query runtime: only the routes the page declared),
  `apiImplementations`, `eventStreams`, `runQuery`, `mutation`,
  `emptyOutlets`, `capabilities` and `navigate`, plus `getOutlet(name)`,
  which returns the outlet as an NSH component (pass `capabilities` to hand
  them down).
- **A page module** exports its page as `default`, and may export a
  `skeleton` (shown while the page loads, as a web route's `skeleton`) and
  an `errorBoundary` (`{ error, reset }`).
- **`query(ctx, definition, args)`** reads through the page's query runtime
  as `useQuery` does: its value stays live, and a mutation that touches it
  reads it again.
- **`RouterStack`** draws the root page (the app's shell) once and, in its
  stack outlet, a `NavStack` of the location's levels (`lib/levels.ts`):
  each `[PARENT]` replacement a page over its parent, a named outlet drawn
  inside its page. A navigation pushes, pops or replaces levels (a new
  level shows at once with its skeleton, when it has one); the back button
  and swipe go up a level through the router (`up`), and a deep link opens
  with its parent levels below it. Pages also get `up`, `back` (history)
  and `closeOutlet`.

The router's runtime (`lib/stack-app.ts`, `lib/query-observer.ts`) carries
prepared schemas, which NSH's bundler cannot load, so an app builds it with
bun into a logic bundle and passes the resulting `StackApp` to
`RouterStack`; this module imports only `lib/stack-types.ts`.

`test-app/` exercises it under `nsh test` (`bun nsh/test-app/build.ts`, then
`nsh test App.test.tsx` in `test-app/`).
