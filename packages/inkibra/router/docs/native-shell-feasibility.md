# Native Shell: router feasibility (Stages 0 to 5)

**Status:** spike results on `spike/nsh-boundary-audit-quickjs`, not merged.
Stages 0 and 0.5: October 22, 2026. Stage 1 and the Stage 2 measurements:
November 2, 2026, on `origin/develop` at `8065e44`. The Stage 2 route host
and Stage 3: November 3, 2026. Stage 4 (iOS 26.1 simulator): November 4, 2026.
Stage 4.5 (NSH 0.4.0) and Stage 5 (the Apple project, simulator): November 4,
2026. Input to the Native Shell design (`inkibra-native-shell-design.md`,
revision 3). Inkibra Router remains the only logical routing model; NSH would
only be a presentation adapter.

**Stage 4.5 and Stage 5 are done** ([NSH 0.4.0](#stage-45-nsh-040),
[the Apple project](#stage-5-the-apple-project)).
- **NSH 0.5.0 pinned since November 11** ([6am](#6am-nsh-050-bases-everywhere-and-members-own-gyms));
  0.4.0 before. No NSH release is frozen yet, so the newest is pinned,
  without a compatibility promise. The migration was small, and
  every headless number is unchanged within noise.
- **The gap-closers are in.** `lifecycle()`, the host channel (launch
  parameters, URL events), `Link`, `fetch` on `asset:/` for the catalogue,
  and the brand typeface from `recordless.ui`'s WOFF2 files. The memory
  footprint is now read on the simulator.
- **`native/tonetempo-apple`** builds and runs on the simulator. It is the
  NSH host plus the Tauri app's Watch app, Voltra widget and Live Activity
  targets, with the production identifiers, App Group, background modes and
  entitlements. The Live Activity shows in the Dynamic Island, and the Watch
  app runs on a paired Watch simulator.

**Verdict: GO for Stage 6** ([below](#go--no-go-for-stage-6)): a mechanical
port of the training session screen, with a list of
[asks for NSH](#asks-for-nsh-upstream).

**Stage 4 is done, on the iOS 26.1 simulator** ([below](#stage-4-native-boundaries)).
ToneTempo's NSH app runs in a Swift host app of ours, with:
- a music-engine function called from TSX (9 ms to decode and reduce a 7 s
  clip, 0.02 ms to cross);
- a Rust waveform component;
- a Swift location service the host grants, or does not;
- lifecycle and deep links delivered by the host, including backgrounding
  with a deferred outlet in flight;
- the first mutating screen, bound to the query cache.

**Verdict: GO for Stage 5** ([below](#go--no-go-for-stage-5)), simulator
first, while device signing waits on the Apple agreement.

**Stage 3 is done** ([below](#stage-3-the-hard-router-features-in-nsh)).
- **Router features in NSH.** The route host renders ToneTempo's matched
  tree in NSH 0.2.0: named nested outlets, the `[PARENT]` replacement and a
  deferred outlet (placeholder, failure, cancellation).
- **Navigation.** A `NavStack` is derived from the single Inkibra history,
  with native back and deep links.
- **Two real routes.** The profile page and the feed's workouts page, the
  second through nested outlets. Navigations reach NSH's commit in 0.5–5 ms.
- **Both Stage 2 decisions are in product code:** one read definition per
  page (`useQuery`, with the same requests), and presentation identity in the
  router (`strategy.for<Screen>()`, no cast in the NSH app).

Stage 3 verdict: GO for Stage 4 ([below](#go--no-go-for-stage-4)).

**Stage 2 is done** ([route host](#stage-2-the-route-host)).
- **Descriptors and presentations.** ToneTempo's route tree is now logical
  descriptors, which load with no React, plus React presentations. The web
  tree is unchanged.
- **One real route in NSH.** The profile page runs end to end in NSH 0.2.0
  from the descriptors: navigation, its loader, four validated reads, and an
  NSH screen, covered by `nsh test`. A navigation costs 1.7 ms of JS (5.0 ms
  with scaled fixtures), or 0.4–0.5 ms when its reads are fresh.
- **Data path** ([results](#stage-2-results)). Route validators are built on
  first call, which cut cold logic evaluation by about 45%. A release-signed
  package is 11.3 MB, 1.4 MB compressed. On a pessimistic slow-device proxy,
  a navigation costs about 5–7 ms when its page reads have stale times. The
  exercise catalogue should be validated in chunks and persisted.

Stage 2 verdict: GO for Stage 3 ([below](#go--no-go-for-stage-3)).

**Stage 1 is done** ([below](#stage-1-a-react-free-root-entry)): `@inkibra/router`'s root
entry loads without React, and ToneTempo's route tree, matcher, context
runtime, `FetchTransport` and `QueryClient` load and run under NSH 0.2.0 from
it, with no `MessageChannel` stand-in.

The Stage 0 inventory and Stage 0.5 numbers that follow describe the router
*before* Stage 1, as the record of why it was needed.

**Stage 0.5 verdict: GO for Stage 1** (a React-free root entry for `@inkibra/router`), with
two conditions attached to later stages. QuickJS runs the real router stack
correctly. A ToneTempo navigation costs **0.9–2.3 ms** of JS with the default
fixtures and **1.2–6.1 ms** with the scaled ones (medians across the in-JS and
NSH native-fetch runs).
On the same machine Bun/JSC takes 0.7–1.7 ms. Two things do not fit:

1. **Typia response validation is the hot path.** It is 16–19× slower than
   JSC's JIT on typical responses (7× on the 1.7 MB catalogue) and accounts for most of the navigation cost that grows with payload
   size.
2. **Bulk payloads and bundle size.** The 1.7 MB exercise catalogue takes
   70–113 ms through the client path, and precompiled validators put 10 MB of
   JavaScript into the bundle.

Both have a named response below: "reduce per-navigation work" first, and "move
hot paths to Rust" only for bulk validation. Neither blocks Stage 1, and Stage 1
is a precondition for addressing either one.

Evidence harness: [`recordless.tempo-api/spikes/nsh-quickjs`](../../recordless.tempo-api/spikes/nsh-quickjs/README.md).
Repository state: rebased on `origin/develop` at `20ecd9f`.

## Pinned toolchain

| Item | Value |
| --- | --- |
| NSH | **0.5.0** since November 11 (GitHub release `v0.5.0`, published 2026-11-11; CLI reports `nsh 0.5.0 (f4d68f7)`). Archive sha256: Linux x86_64 `a422bbe5dc2a7ae3ff308ee56e05d73d5becc81f57adf11447fc570dcee65e0f`, macOS arm64 `e6722427b391b00cf7ec13137db9366e78d1e7a045f2933cf00b340365309d9d`, `nsh-embed-ios.zip` `2bd3b84ffa72e6fd302b6e1722995cc1800270243f513111b13a2f291d63cd7d`. Rust crates: crates.io's `=0.5.0` (they compile; Rust 1.97). Before: **0.4.0** from Stage 4.5 (`nsh 0.4.0 (e626a8d)`; Linux x86_64 `8806121aebf40bb51f8fb6aa703722fbb01253f9a435759c18d53beece1ec976`, macOS arm64 `f63c3d57c31b28c9b34227aac81f099d1e0e61f1db552a6ec5127d114eaf59cb`; the iOS embedding built its crates from that commit, [Stage 4.5](#the-pin)). |
| Why 0.4.0 | No NSH release is frozen. `longbridge/nsh-compat` records none: its README says "No release is recorded yet", and its `v0.2.0` record was withdrawn on 2026-10-23 (commit `ddbc7bb5e`, "Withdraw the v0.2.0 record until 0.3.0"). NSH's own `docs/dev/compatibility.md` says the first recorded release starts the contract, and neither 0.3.0 nor 0.4.0 is recorded. So no version has the promise; 0.4.0 was the newest and closed most of our Stage 4 gaps, and 0.5.0 (November 11) is again the newest, still unrecorded (`nsh-compat` still says "No release is recorded yet"). Re-pin to the first recorded release when there is one. |
| Before | **0.2.0** for Stages 0.5 to 4 (`nsh 0.2.0 (68531fb)`, tag `669b62b`; Linux x86_64 sha256 `8901628a9e9785ce1d92056acbe0dad9405a05e6f262c5b66b996e23c1dfff83`). It was chosen as the only recorded release, a record withdrawn the next day. |
| Bun baseline | Bun 1.4.0 (JavaScriptCore). `BUN_JSC_useJIT=0` gives JSC's interpreter (LLInt) only. |
| Machine | AMD Ryzen 9 5900X, Linux x86_64, glibc 2.39, headless `nsh test`. No device numbers yet (see "Not measured"). |

## Apple deployment target

- **ToneTempo's minimum is iOS 26.0**, since the develop merges this branch
  carries: the app target, `VoltraWidget` and `ToneTempoLiveActivity`
  (`project.base.yml`, `tauri.conf.json`). The Watch companion keeps its
  watchOS 11.1 floor.
- **This supersedes the design's iOS 15 note.** NSH supports iOS 15.0 and
  later, so iOS 26 is no constraint for it. The Stage 4 host targets iOS 26.0.
- When this inventory was written (October 22) the app target was iOS 14.0,
  and the README correction the design asked for was already on develop.

## Stage 0: boundary inventory

Method: Bun.build metafiles (browser target, production define) for each entry,
then import-chain tracing, a source scan for runtime globals over the route
tree's static closure, a probe of NSH's QuickJS globals, and an attempt to make
NSH's own bundler build the route tree.

### React reachable from `@inkibra/router`'s root entry

`index.ts` says "no React dependency". At runtime it bundles **208 modules
(1.45 MB), including 13 React, React DOM and scheduler modules and 7 `.tsx`
files**. `lib/index.ts` re-exports React runtime code from:

| Module | React it pulls in at runtime |
| --- | --- |
| `app-shell-server.tsx` | `react` (`createContext`, `useContext`) and **`react-dom/server.browser`**, plus `@inkibra/site-driver-react` |
| `router.tsx` | `react`, and `react-dom` (`createPortal`, `flushSync`) |
| `render.tsx` | `react`, and `react-dom` (`createPortal`) |
| `await-result.tsx` | `react` |
| `query-runtime.ts` | `react` (`useCallback`, `useMemo`, `useSyncExternalStore`). `createQueryRuntime` itself is React-free. |
| `use-event-stream-hooks.ts` | `react` hooks |
| `capability.ts` | `react` (hooks, `CapabilityBoundary`). It sits in the canonical capability model, which is why even `route-matcher.ts` alone bundles `react` (`route-matcher → app-routes → capability → react`). |
| `app-shell-client.tsx`, `create-app.tsx` | `react-dom/client` (dynamic), `react-refresh/runtime` (dynamic, through `hmr-client.ts`) |

Type-only React references in the canonical model: `app-route.ts` and
`app-routes.ts` (`import type React`: `React.FC` outlets, placeholder
components), and `strategy.ts` (`ComponentType`).

`@inkibra/router/client` (`client.ts`) is genuinely React-free: 33 modules,
79 KB, and the existing `check:boundaries` script enforces that. It carries only
the transport. The matcher, query client and capability model are not in it.

**Blocking finding.** The as-is root **cannot be evaluated in NSH's QuickJS at
all**. `react-dom/server.browser`'s scheduler runs `new MessageChannel()` at
module load, and NSH has no `MessageChannel`. The spike installs a 10-line
stand-in, `nsh-app/message-channel-shim.ts`, so that it can measure the as-is
code. Stage 1 removes the need for it.

### React reachable from ToneTempo's route tree

`recordless.tempo-api/app/route-tree.ts` bundles **2,770 modules (9.5 MB)**.
Cut the 14 presentation `import()`s (`strategy.sync(() => import('./training-home'))`
and the others) and its static closure drops to **289 modules**. React reaches
that closure two ways:

- through `@inkibra/router`'s root (above);
- through `recordless.library-api/components/playback-session-guard-context.tsx`
  (a `.tsx` file with a React JSX pragma; it provides the `controller` / `stopPlayback` capability
  definitions the route tree spreads into `toneTempoRouteCapabilities`).

The presentation imports bring in `recordless.ui`, `@base-ui/react`, recharts,
framer-motion, `react-markdown` and others. The descriptor/presentation split
planned for Stage 2 is what removes them.

**NSH's bundler cannot build the route tree.** NSH compiles every `.tsx` as NSH
TSX, whatever its `@jsxImportSource`. `nsh build` on an entry that imports
`route-tree.ts` fails at `app/index.tsx`: "lowercase tag `<div>`: tags are
PascalCase components". It also prints 60 "takes its props apart" warnings for
React components. Any React `.tsx` file left in the logical graph is therefore a
build error, not just dead weight. The spike pre-bundles with Bun and replaces
the presentation imports with presentation identities at build time (`build.ts`).
That is Stage 2's split, done mechanically.

### Bun, Node and DOM requirements in the shared packages

NSH QuickJS globals, probed under `nsh test`. **Present:** `fetch`,
`Request`/`Response`, `URL`, `TextEncoder`, `atob`, `crypto.randomUUID`,
`queueMicrotask`, `WeakRef`, a `process` object, `Intl` (implemented in Rust).
**Absent:** `MessageChannel`, `structuredClone`, `URLPattern`, `window`,
`document`, `localStorage`, `sessionStorage`, `setImmediate`.

Uses found in the route tree's static closure (171 workspace modules), and what
they mean for NSH:

| Requirement | Where | Consequence for NSH |
| --- | --- | --- |
| `MessageChannel` at module load | `react-dom/server.browser` through `app-shell-server.tsx` | **Blocks evaluation** (above). Stage 1. |
| `structuredClone` | `query-cache/index.ts:60` (`copyForEditing`) | Throws when called under NSH. Edit flows that copy cached entities need a different deep copy. Not on the measured path; the spike's optimistic update builds from the served routine instead. |
| `URLPattern` | `router/lib/app-route.ts` | Already satisfied by the bundled `urlpattern-polyfill`. |
| `window.localStorage` / `sessionStorage` | `fetch-provider.ts` (`createLocalStorageAdapter`, `createSessionStorageAdapter`), `storage-driver.ts`, `create-app-shared.ts` | Unusable under NSH. `StorageAdapter` is **synchronous**, but `nsh/storage` is async. An NSH adapter must preload into `createMemoryStorageAdapter(initial)` and write through (the shape app.client's native auth bootstrap already uses). The spike uses the memory adapter. |
| `window.location` / history | `location-source.ts` (segment and hash sources), `router.tsx`, `app-shell-client.tsx` | NSH needs its own `LocationSource`. `createVirtualSource` is the precedent (design §8). |
| `document` | `router.tsx`, `render.tsx`, `fragment-navigation.ts`, `create-app-shared.ts`, `app-shell-client.tsx` | React presentation only. Leaves the root in Stage 1. |
| `localStorage` debug flags | `fetch-provider.ts:68`, `use-event-stream-hooks.ts` | Guarded with `globalThis.localStorage?` and `try`. Harmless. |
| `process.env` | `environment/index.ts`, `query-cache` (`NODE_ENV`), `render.tsx`, `router.tsx` | NSH has a `process` object. A bundle must define `process.env.NODE_ENV="production"`: `immutable()` deep-freezes every response outside production. |
| `import.meta.env` | `app-shell-client.tsx:207` | Optional-chained. Harmless. |
| `Buffer` | `site-driver-core/headers.ts`, `artifact-route.ts` | Statically reachable but server-only. It would throw if called. |
| `window` (djmc host and playback) | `recordless.djmc-api/lib/host/*`, `lib/playback/*` | Reached through `djmcPrivateHostSessionFactoryCapability` in the route tree. Not executed by routing. Same treatment as the presentation split. |

Nothing Bun-specific (`Bun.*`) and no `node:` imports are reachable once the
presentation imports are cut. The 36 `node:` hits in the full 2,770-module
bundle all come from presentation-side packages.

### Typia and build-pack transform requirements: what must be precompiled

- **All `*.schemas.ts` modules** must be expanded by build-pack's Typia
  preparation. That covers `typia.createValidate<T>()` and the router's type
  macros: `defineRouteSchema`, `defineLoaderSchema`, `definePathParamsSchema`,
  `defineContextSchema` and `defineAppSchema`, declared in
  `router/type-macros/index.type-macros.ts`. NSH's bundler strips types and runs
  no TypeScript transforms. Unexpanded calls throw at runtime. The spike uses the
  existing path: `bun run warm-typia-cache`, then `Bun.build` with
  `loadSchemasPlugin`, then one ES2023 bundle that NSH imports as plain JS.
- **Validator code size dominates the bundle.** Of the 11.2 MB spike bundle,
  about **10 MB is precompiled product validators** (plus the spike's own
  0.37 MB of fixture schemas). Schemas modules evaluate whole,
  with no per-route tree shaking: `api/routes/main.schemas.ts` alone is 2.9 MB,
  and library, djmc, social and auth add 0.85–1.1 MB each. React and React DOM
  are 0.48 MB, and the router itself 0.11 MB. `nsh build` of the spike app gives
  14.1 MB of JS (including 3.4 MB of fixtures) and **32.5 MB of QuickJS
  bytecode**. Evaluating that from source costs **≈50 ms** for the first frame
  (90 ms cold). Stage 2 must make validators route-granular (or lazily
  materialized) before an NSH package is credible as an OTA artifact.
- Runtime-only imports that must stay out of an NSH bundle or stay lazy:
  `react-dom/client` and `react-refresh/runtime`, both already dynamic.

## Stage 0.5: QuickJS measurements

### What ran

The same bundle ran in three runtimes: NSH 0.2.0 QuickJS in the app VM under
`nsh test`, Bun/JSC with its JIT, and Bun/JSC's interpreter only. All of it is
real code: `toneTempoAppRouteTree`, `matchAppRoute` (run twice per navigation,
plus `getActiveOutletPaths` and `filterQueryParamsForNavigation`, as
`app-shell-client` does), `buildFullContextPair` (decodes the signed auth JWT
and validates it), `loadMatchedBranches` (the root date loader),
`createFetchTransport` with `implementApiRoutes` (request building,
context headers, `response.json()`, the route's precompiled `validateResponse`),
and `QueryClient` with `createQueryRuntime` (`runQuery`, `mutation(...).run`
with an optimistic entity, commit and invalidation, selection observers that
re-read the cache as `useQuery` does).

Every checked navigation matched its outlets, decoded an `AUTHENTICATED` auth
context and returned `Ok` for every read.

| Page (URL) | Reads at mount (plus the shell's subscription status) |
| --- | --- |
| training home (`/training`) | `getActive`, `getToneTempoProfile`, `getToneTempoSessionRecapHistory`, `getEligibleCatalogRoutines` |
| routine detail (`/routines/:id`, `[PARENT]` replacement) | `getToneTempoRoutine`, `getToneTempoProfile` |
| distance session (`/distance/OUTDOOR_RUN`, nested outlet) | `getActive`, `getToneTempoProfile` |
| profile (`/u/:handle`, `[PARENT]` replacement) | `GetSocialProfileByHandle`, `getToneTempoProfileStats`, `getToneTempoProfileRoutines`, `getToneTempoProfileSessionRecaps` |

**Fixtures.** Each one is a Typia random value of the route's real Ok response
type, accepted by that route's own validator. The default set uses Typia's
default array lengths and gives 1–10 KB payloads. The scaled set uses 12/5/2
items by array depth and gives 6–56 KB payloads. The exercise response is the
repository's real 858-entry catalogue (1.7 MB).

**Network.** For the comparison, the transport's injectable `fetch(Request)`
answers from memory, so both runtimes do the same JS work. The NSH
native-fetch column replaces it with NSH's Rust `fetch` and the test's stub
network.

**Statistics.** 5 warm-up rounds and 30 recorded navigations per page. Each
figure is the median across 3 runs of each run's median (p90 after the slash).

### Per navigation (ms)

Default fixtures:

| Page | Bun/JSC JIT | JSC interpreter | **QuickJS** | QuickJS + native fetch |
|---|---:|---:|---:|---:|
| training home | 0.95 / 1.35 | 1.21 / 3.04 | **1.58** / 2.34 | 1.95 / 2.13 |
| routine detail | 0.81 / 1.27 | 0.85 / 1.96 | **0.99** / 1.46 | 1.26 / 1.41 |
| distance session | 0.74 / 1.09 | 0.79 / 1.81 | **0.85** / 1.28 | 1.12 / 1.26 |
| profile | 1.02 / 1.39 | 1.41 / 8.22 | **2.16** / 3.26 | 2.33 / 2.55 |

Scaled fixtures:

| Page | Bun/JSC JIT | JSC interpreter | **QuickJS** | QuickJS + native fetch |
|---|---:|---:|---:|---:|
| training home | 1.69 / 2.44 | 2.91 / 3.41 | **5.27** / 8.65 | 6.08 / 6.68 |
| routine detail | 0.92 / 1.29 | 1.10 / 1.26 | **1.42** / 2.27 | 1.78 / 2.17 |
| distance session | 0.85 / 1.16 | 0.98 / 1.28 | **1.19** / 1.84 | 1.64 / 1.89 |
| profile | 1.44 / 1.81 | 2.61 / 12.4 | **4.64** / 7.74 | 5.41 / 5.89 |

Phases, scaled fixtures, Bun JIT → QuickJS (median ms):

| Page | match (2×) | context | loaders | data (transport + validate + cache) |
|---|---:|---:|---:|---:|
| training home | 0.05 → 0.11 | 0.05 → 0.10 | 0.49 → 0.07 | 1.14 → **5.00** |
| routine detail | 0.05 → 0.12 | 0.04 → 0.10 | 0.48 → 0.07 | 0.35 → 1.15 |
| distance session | 0.06 → 0.11 | 0.04 → 0.10 | 0.46 → 0.07 | 0.31 → 0.91 |
| profile | 0.05 → 0.11 | 0.04 → 0.10 | 0.45 → 0.06 | 0.87 → **4.38** |

Routing itself is cheap everywhere. The two matches cost about 0.11 ms, and
the router's per-navigation fixed cost (match, context, loaders) is about
0.3 ms. The root loader is faster in NSH than in Bun because its date
formatting goes through NSH's Rust `Intl`, while Bun uses ICU.

### Cache updates and invalidation (routine page, ms)

| Operation | Bun JIT | QuickJS (default / scaled) | QuickJS + native fetch (scaled) |
|---|---:|---:|---:|
| optimistic apply (synchronous part of `run`) | 0.05–0.06 | 0.10 / 0.12 | 0.13 |
| mutation run (optimistic + request + commit + invalidate) | 0.18–0.23 | 0.35 / 0.52 | 0.80 |
| invalidate + refetch routine page | 0.17–0.26 | 0.51 / 1.02 | 1.35 |

Each mutation cycle notified 21 selection observers, and each observer
re-read the cache.

### Hottest paths (scaled fixtures, median ms)

| Piece | Bun JIT | JSC interpreter | QuickJS | QuickJS ÷ JIT |
|---|---:|---:|---:|---:|
| `matchAppRoute` (one call) | 0.007–0.009 | 0.015–0.018 | 0.035–0.038 | 4–5× |
| `buildFullContextPair` (JWT decode + auth validation) | 0.017 | 0.070 | 0.081 | 5× |
| `JSON.parse` 27–56 KB | 0.04–0.13 | 0.04–0.12 | 0.13–0.37 | 3× |
| **`validateResponse`** recap history (27 KB) | 0.09 | 0.67 | **1.45** | **16×** |
| **`validateResponse`** eligible catalog routines (56 KB) | 0.08 | 0.57 | **1.24** | **16×** |
| **`validateResponse`** profile session recaps (29 KB) | 0.13 | 0.88 | **1.96** | **16×** |
| `validateResponse` routine (8 KB) | 0.009 | 0.067 | 0.17 | 19× |
| `JSON.parse` exercises (1.7 MB) | 4.5–5.5 | 6.8 | 7.5–7.9 | 1.5× |
| **`validateResponse` exercises (1.7 MB)** | 7.7–8.2 | 28.5 | **58** | 7× |
| **`runQuery` exercises (transport + validate + cache, 858 entities)** | 13–14 | 41 | **72–113** | 5–9× |

Reading the numbers:

- **Typia validators are the hot path.** They take 60–80% of the data phase on
  the two list-heavy pages. They are 16–19× slower than JSC with its JIT on
  typical responses (7× on the bulk catalogue), and
  about 2× slower than JSC's own interpreter. The generated code is long
  straight-line property checks, which is exactly what a JIT erases and an
  interpreter pays for in full.
- Native work stays cheap. `JSON.parse`, `Response`, `URL` and `Intl` are
  implemented natively in NSH and are only 1.5–3× slower.
- The NSH native-fetch path adds about 0.3–0.8 ms per navigation over the
  in-JS fetch (2–5 request round trips through Rust and the event loop).
- Startup: creating the transport and all 114 route handlers takes 0.5 ms, and the
  first context read 0.15–0.2 ms. Bundle evaluation from source is ≈50 ms for
  14 MB (90 ms cold). Bytecode loading is not measured.

### Where a read's time goes (scaled fixtures, median ms)

| Read | Bun JIT: fetch + json / validate / whole transport call | QuickJS: fetch + json / validate / whole transport call |
|---|---:|---:|
| recap history (27 KB) | 0.09 / 0.09 / 0.24 | 0.31 / 1.46 / 2–3 |
| eligible catalog routines (56 KB) | 0.20 / 0.08 / 0.35 | 0.45 / 1.28 / 1.82 |
| routine (8 KB) | 0.05 / 0.01 / 0.11 | 0.07 / 0.17 / 0.33 |

With Bun's JIT, fetching plus JSON parsing and validation are about the same
size, and each transport call adds about 0.05 ms for request building, context
headers and result wrapping. Under QuickJS, validation is most of each read.
Bun's ≈1 ms navigation is about 40–50% root loader: `createTrainingDatePresentation`
calls `toLocaleDateString` twice per run, and Bun builds a new ICU date
formatter on each call, which costs ≈0.4 ms.

**NSH interrupts any single JS turn after 2,000 ms.** The scenario now yields
between samples. Any long synchronous job, such as validating a large catalogue
in one go, has to stay well under that limit on the slowest device or be split
up.

### Budget assessment

Take a 16.7 ms frame and leave at least half of it for NSH's commit, layout and
the platform. JS per navigation should then stay **≤ 8 ms on the slowest
supported device**.

- On this desktop CPU every navigation's median fits; the worst is 6.1 ms p50
  (training home, native fetch, scaled payloads). The tail already touches the
  line: the same page's in-JS p90 is 8.7 ms, just over budget. iOS 15-era phones
  (A12–A13) run an interpreter perhaps 1.5–2× slower. The list-heavy pages
  (training home, profile) would then sit at roughly **8–12 ms**, at or over
  budget. Routing alone (≈0.3 ms) is nowhere near it.
- Bulk payloads are **over budget everywhere**: 70–113 ms for the exercise
  catalogue on desktop QuickJS.

## Go / no-go for Stage 1

**GO.** Stage 1 makes the root entry React-free and moves React to
`@inkibra/router/react`. It is justified by the findings, and it is a
precondition for every response below:

- The as-is root cannot even be evaluated in NSH (MessageChannel).
- NSH's bundler rejects any React `.tsx` file in the graph.
- Matching, deferred and context resolution, loaders and the query cache run
  correctly and quickly under QuickJS. QuickJS does not threaten the router
  core.

The verdict carries conditions on the data path. Responses, in order:

1. **Reduce per-navigation work (adopt first).** Validation cost is paid per
   response, and the spike's pages use `staleTime: 0`, so every navigation
   refetches and revalidates.
   - Give page reads a non-zero `staleTime`. The query cache already serves
     fresh entries without a request.
   - The query cache already stores the validated value, so a fresh entry
     costs no validation at all. Only refetches pay it.
   - Keep bulk catalogues (exercises) off the navigation path: load them at
     startup, after first paint, or from persisted, already-validated storage.
2. **Move bulk validation to Rust (only if 1 is not enough on device).**
   Validation is a pure function of a JSON string and a schema. An NSH native
   module (`#[native_module]`) could parse and validate in one native call,
   where QuickJS validation is 7–19× slower than a JIT and further behind
   native code.
   That needs a schema the Rust side can read (JSON Schema can be emitted from
   the same Typia types). It is a Stage 4-class change; do not start it before
   on-device numbers exist.
3. **Stop?** Not indicated. Nothing measured makes the router or the cache
   unworkable under QuickJS.

Conditions to carry into Stage 2:

- Validators must become route-granular or lazily materialized. 10 MB of
  validator JS (32 MB of bytecode) is not a viable signed package.
- NSH needs a `LocationSource` and an async-preloaded `StorageAdapter`.
- `copyForEditing` must not depend on `structuredClone` on the NSH path.

## Stage 1: a React-free root entry

Done on this branch, merged with `origin/develop` at `8065e44`.

**Package surface.**
- `@inkibra/router` (root) is renderer-neutral: the route DSL and matcher,
  context codecs and runtime, loaders, the deferred runtime, `FetchTransport`,
  `QueryClient`, `createQueryRuntime` / `QUERY_RUNTIME`, queries and
  mutations, renderer-neutral capability definitions, location and storage
  contracts.
- `@inkibra/router/react` has the React bindings: `Router`, `Outlet`, `Link`,
  `Redirect`, `RouterContext`, the router hooks, `AwaitResult`, `useQuery`,
  `CapabilityBoundary`, `useCapabilityCallback` / `useCapabilityValue` /
  `useLayoutCapabilityValue`, `createCapabilityImplementation`, `useLive`, and
  (as before) the event-stream hooks. The app shell stays on
  `@inkibra/router/react/client` and `/react/server`, HMR on
  `@inkibra/router/hmr-client`.

**What moved.**

| Change | Why |
| --- | --- |
| `capability.ts` split: hooks, `CapabilityBoundary` and `createCapabilityImplementation` moved to `capability-react.ts` | The canonical capability model imported React, so even `route-matcher.ts` bundled it |
| `useQuery` moved from `query-runtime.ts` to `query-runtime-react.ts` | `createQueryRuntime` is renderer-neutral; only the hook needs React |
| Root `lib/index.ts` no longer re-exports `router.tsx`, `await-result`, the app shell, `useLive` or the HMR client | They loaded React and `react-dom/server` (the `MessageChannel` at module load) |
| `create-app.tsx` renamed `create-app.ts` | No JSX; NSH's bundler treats every `.tsx` file as NSH TSX |
| 27 callers (mostly ToneTempo partner pages) and 4 tests import those names from `@inkibra/router/react` | Moved by codemod; no aliases are left behind |
| `useTrainingDatePresentation` moved to `recordless.tempo-api/app/use-training-date-presentation.ts` | The root loader's `createTrainingDatePresentation` shared a file with a React hook |
| `CacheContext` deleted from `@inkibra/api-base` | A React context with one story provider and no readers, reached through the `api-base` barrel |
| `playback-session-guard-context.tsx` renamed `.ts` (explicit package export) | No JSX; it only defines capability definitions and the playback runtime |

**Enforcement.** The router's `check:boundaries` (part of `check:tsc`) now
bundles the root entry and fails on any React, React DOM, scheduler,
react-refresh or `.tsx` input, or a `MessageChannel` reference. The NSH
harness build applies the same gate to the whole scenario bundle.

**Results.**
- Root entry: 177 modules, 0.33 MB, no React, no `.tsx`. Before: 208
  modules, 1.45 MB, 13 React modules.
- Scenario bundle (route tree with presentation identities, router root,
  transport, query cache, validators): 0 React modules, 0 `.tsx` modules.
- `nsh test` (NSH 0.2.0) passes all 6 cases with the `MessageChannel`
  stand-in deleted: the four navigation scenarios (default and scaled
  fixtures, in-JS and native fetch) and the two Stage 2 measurement runs.
  Every read, loader, mutation and refetch returned `Ok`.
- `bun run check:tsc` over every package (nx): 0 errors.
- Tests: CI on PR #1216 (`feb3b6f`) passes everything: package suites, the
  web suite (three shards), containers, lint, typecheck and changeset.
  Locally, the package-suite failures on a loaded machine reproduced
  identically on a pre-Stage-1 worktree of the same merge. They were
  machine-load timeouts that pass when idle, plus two environment failures.

**Still React at the type level.** `app-route.ts` and `app-routes.ts` keep
`import type React` (placeholder components, `React.FC` outlet accessors) and
`strategy.ts` keeps `ComponentType`. These are erased at runtime, so they do
not affect NSH loading. Replacing them with presentation identities is part of
the Stage 2 descriptor/presentation split, because the route tree's
`.page({ component })` calls are where React types enter.

**Navigation cost after Stage 1** (one run on the merged tree, median ms;
the machine was under unrelated load, and Bun moved by the same factor):

| Page | Bun JIT (default / scaled) | QuickJS in-JS fetch | QuickJS native fetch |
|---|---:|---:|---:|
| training home | 1.47 / 2.26 | 2.70 / 6.18 | 3.50 / 6.35 |
| routine detail | 1.11 / 1.19 | 1.12 / 1.81 | 1.60 / 1.92 |
| distance session | 0.98 / 1.17 | 1.02 / 1.35 | 1.43 / 1.63 |
| profile | 1.22 / 1.87 | 1.53 / 5.44 | 2.01 / 5.51 |

No QuickJS/Bun ratio changed: Stage 1 moved code between entries, not work
per navigation.

## Stage 2: open problems, measured

Measured with the same harness (`stage2.ts`, `page-routes.ts`, and the
`build.ts` variants), under QuickJS (`nsh test`), Bun JIT and JSC's
interpreter (`BUN_JSC_useJIT=0`). Each option is measured; none is adopted.

### 1. Validation cost: `validate` vs `is`

Typia's `is` returns only a boolean. A caller could check with `is` and run
`validateResponse` only on failure, to report errors.

| Response (scaled) | Bytes | QuickJS `JSON.parse` | QuickJS `validate` | QuickJS `is` | Bun JIT `validate` |
|---|---:|---:|---:|---:|---:|
| profile session recaps | 29 KB | 0.18 | 2.08 | 2.17 | 0.16 |
| recap history | 28 KB | 0.13 | 1.73 | 1.85 | 0.14 |
| eligible catalog routines | 53 KB | 0.37 | 1.38 | 1.30 | 0.17 |
| routine | 10 KB | 0.07 | 0.20 | 0.20 | 0.05 |
| active trainer | 5 KB | 0.03 | 0.08 | 0.08 | 0.03 |

**`is` saves nothing.** On a valid response, Typia's `validate` takes the same
fast path that `is` does. Error collection only costs when there are errors.
Validation itself is the work: 5–13× `JSON.parse` under QuickJS, about 1–2×
under a JIT. That leaves three levers: validate less often (stale times,
cached validated values), validate less data (smaller responses), or validate
natively (Rust).

### 2. The 1.7 MB exercise catalogue (858 entities)

| Strategy | Bun JIT | JSC interpreter | QuickJS |
|---|---:|---:|---:|
| `JSON.parse` only: a stored, already-validated copy | 5.5 | 6.4 | **8.3** |
| `validateResponse`, whole, one turn | 7.9 | 38.0 | **83.6** |
| `is`, whole, one turn | 9.5 | 32.6 | 59.6 |
| validate per item, 25 per turn: longest turn | 1.1 | 1.8 | **3.2** |
| validate per item, 25 per turn: total wall time | 51 | 69 | 97 |
| validate per item, 100 per turn: longest turn | 1.7 | 6.1 | 10.4 |
| validate per item, 100 per turn: total wall time | 20 | 42 | 69 |

- Validating in chunks of 25 between turns keeps every turn at about 3 ms (a
  frame's budget) at the cost of 97 ms of wall time. That is a background
  load, not a navigation.
- A persisted, already-validated copy costs only `JSON.parse` (8 ms),
  because NSH's `JSON.parse` is native.
- Whole-catalogue validation in one turn (84 ms) never threatens NSH's 2 s
  turn limit, even at 2–3× device slowdown, but it drops 5 frames.

### 3. ~10 MB of precompiled validators

| Bundle | Validator bytes | JS | QuickJS bytecode (`nsh build`) | First-frame eval (min of 3) |
|---|---:|---:|---:|---:|
| As built | 10.8 MB | 14.2 MB | 33.4 MB | 97 ms |
| Validator and route IIFEs marked `/* @__PURE__ */` | 10.6 MB | 14.2 MB | 33.4 MB | 91 ms |
| Minified | 7.6 MB | 12.4 MB | 29.8 MB | 83 ms |
| Pure + minified | 7.6 MB | 12.4 MB | 29.8 MB | 96 ms |
| Size probe: only the 11 routes the four pages call, pure + minified | 3.4 MB | 3.5 MB (no fixtures) | n/a | n/a |

(JS and bytecode include the spike's 3.4 MB of fixtures. Eval differences are
within run-to-run noise.)

- **Bundler-level dead-code elimination does not help**, even with Typia's
  validator IIFEs, its type-macro expansions and every route construction
  annotated pure. The route tree's `.api({...})` references all 114 routes,
  and Bun keeps each `*.schemas.ts` module whole: `api/routes/main.schemas.ts`
  alone is 2.9 MB.
- **The unit of shipping has to change.** A bundle with only the routes the
  four pages call still carries 3.4–5.1 MB, because `main.schemas.ts` and the
  social schemas come in whole.
- **Minifying is a flat 29%** and is free; it doesn't change the picture.

The structural options, not built here:
- **(a) Per-route schema modules.** A route's validators live in its own
  module, so a page-granular build ships only its routes.
- **(b) Lazily materialized validators.** Typia code is kept as
  per-validator functions created on first use, which cuts evaluation
  cost but not package size.
- **(c) Server-side trust for bulk payloads.** Validate in Rust or not at all
  for specific large responses.

(a) is the one that addresses package size, and it fits the Stage 2
descriptor/presentation split, which already reorganizes how routes are
referenced.

### 4. The 2 s per-turn limit

The largest single synchronous turn measured anywhere is whole-catalogue
validation: 84 ms on desktop QuickJS. A navigation is at most 10 ms (p90,
scaled). Chunked catalogue validation keeps turns at about 3 ms. The limit
matters only for future bulk work done in one turn. The harness itself already
yields between samples, which it had to do once its measurement chain passed
2 s.

## Go / no-go for Stage 2

(Written before the Stage 2 results; superseded by [them](#stage-2-results),
notably on package size.)

**GO.** Stage 1 removed the blocker: the logical graph loads and runs in NSH
with no React, no shim and no behavior change. None of the Stage 2 problems
is a reason to stop.

- **Validator payload (decision needed): per-route schema modules (a),
  combined with minification.** This is the only measured problem that blocks
  a credible signed package (29.8 MB bytecode today). Bundler flags cannot
  fix it. It belongs in Stage 2 because the descriptor/presentation split
  already reorganizes how the route tree references routes.
- **Validation cost:** no change to Typia mode (`is` doesn't help). Keep
  validation, give page reads stale times, and decide on device numbers
  whether specific large responses need Rust validation.
- **Exercise catalogue:** load it off the navigation path. Persist the
  validated copy (8 ms to restore), or validate in 25-item chunks (≈3 ms
  turns). Choosing between them is a product decision about freshness.
- **2 s limit:** no action now; keep bulk work chunked.
- **Carried from Stage 0.5, still open:** an NSH `LocationSource`, an
  async-preloaded `StorageAdapter`, `copyForEditing` without
  `structuredClone`, and React types in `app-route(s).ts` / `strategy.ts`.

## Stage 2: results

November 2, 2026, same branch and machine (Ryzen 9 5900X, Linux), NSH 0.2.0.
This answers the three Stage 2 problems above. The design's other Stage 2
work, the descriptor/presentation split and the route host, follows
([below](#stage-2-the-route-host)).

### What changed in product code

**Route validators are built on first call.** `defineRouteSchema` and
`defineEventStreamSchema` (the router's type macros) wrap each Typia validator
in a function that builds it the first time it is called, instead of when the
schema module loads. Validation code and results are unchanged; web and server
consumers are untouched. Checks:
- `bun run check:tsc` over every package: 0 errors.
- Router tests: 325 pass. ToneTempo API: 798 pass. Zerbly API (calls
  `validateBody` on the client): 61 pass. `api-base`: 5 pass.
- `nsh test`: 8 of 8 scenario and Stage 2 cases pass, and the cold-load
  probe passes.

Stale times and the catalogue strategy are not applied to product code. Both
change behavior on the web too, and both depend on product decisions
([below](#decisions-needed)).

### 1. Validator payload

**Signed package sizes.** The probe is the ToneTempo logic only (`logic.ts`):
117 routes, transport, query runtime, every validator, no fixtures. Each
package is signed with `nsh publish`.

| Build | JS | Dev bytecode (`nsh build`) | Signed, embedded source map (default) | **Signed release** (`--source-map file --strip-debug`) | gzip -9 | xz -9 |
|---|---:|---:|---:|---:|---:|---:|
| As built | 10.77 MB | 30.7 MB | 29.3 MB | **11.31 MB** | **1.39 MB** | 0.55 MB |
| Lazy validators (adopted) | 10.80 MB | 36.2 MB | 29.4 MB | **11.35 MB** | **1.40 MB** | 0.55 MB |
| Minified | 7.57 MB | 27.2 MB | 26.0 MB | 11.74 MB | 1.38 MB | 0.53 MB |
| Request validators dropped (measured only) | 9.06 MB | 25.1 MB | 24.8 MB | 9.66 MB | 1.15 MB | 0.50 MB |

- **The 29.8 MB figure was a debug artifact.** Most of it was the embedded
  source map and bytecode debug information. A release-signed package is
  11.3 MB, and 1.4 MB compressed, which is how an app store delivers it.
- **Credible target: a signed release package of at most 12 MB, and at most
  2 MB compressed, for ToneTempo's logic.** It is met today.
- **Minification is not worth adopting.** It shrinks the JS by 30% but makes
  the stripped package *larger* (11.74 MB vs 11.31 MB). The bytecode does
  not carry whitespace or long names, and minified code compiles to slightly
  more bytecode.
- **Dropping request validators on clients is unsafe as a rule.** The
  hypothesis that clients only need response validators is false: Zerbly's
  `custom-front-desk.tsx` calls `validateBody` in the browser. It would save
  15% (1.39 → 1.15 MB compressed), only as a per-app build option.

**Per-route schema modules were not built, and the measurements say they
would not pay.** NSH ships one bundle per app on devices. `import()` of a
bundled module resolves from that same bundle (NSH docs, "Loading code on
demand"); only web apps published with `--split` download chunks. A per-route
module layout therefore cannot shrink a device package. All it can do is
defer evaluation, and the lazy validators already do that at a finer grain
(per validator, not per route).

**Cold load.** Logic evaluation, median ms. Before and after were interleaved
in the same session. Native `nsh test` lists one session per value; the
slow-device proxy is explained [below](#slow-device-proxy).

| | As built | Lazy validators | No route validators at all (floor) |
|---|---:|---:|---:|
| Native QuickJS (`nsh test`, desktop) | 16–26 | **10–13** | 10 |
| Proxy 1× | 40–47 | **27** | 28 |
| Proxy 6× | 260–356 | **187–192** | 160 |
| Proxy 6×, page start to logic ready (wasm download and compile included) | 1.40–1.74 s | 1.60–1.62 s | 1.13 s |

The lazy build evaluates as fast as one with no route validators at all: the
route validators' whole load-time cost is gone. A route's validators are now
built on its first call. From the numbers above, building all ~470 of them
costs about 14 ms native, roughly 0.03 ms each, so a first navigation that
touches a handful of routes pays well under 1 ms. This is derived, not
measured per navigation.

**Per navigation** under native `nsh test` (median ms, in-JS fetch / native
fetch) is unchanged from Stage 1, within noise:

| Page | Default fixtures | Scaled fixtures | Page reads fresh for 30 s (native fetch, default / scaled) |
|---|---:|---:|---:|
| training home | 2.61 / 3.23 | 9.46 / 7.24 | 0.37 / 0.56 |
| routine detail | 1.10 / 1.50 | 2.51 / 2.28 | 0.33 / 0.45 |
| distance session | 0.99 / 1.36 | 2.02 / 1.95 | 0.33 / 0.44 |
| profile | 1.45 / 1.89 | 8.31 / 6.14 | 0.38 / 0.53 |

### 2. Validation cost, on the slowest device class available

#### Slow-device proxy

No iOS device or simulator is attached; this machine is Linux. **These
numbers come from a slow-device proxy, not a device or simulator.** The proxy
is NSH's own web target (`nsh package --target web`: the same QuickJS compiled
to wasm, running the package's bytecode) in headless Chrome, with DevTools CPU
throttling (`slow-device.ts`).

- 6× is Lighthouse's low-end mobile setting.
- QuickJS in wasm at 1× already runs about 2× slower than native QuickJS here.
  So 6× is roughly 12× this desktop's native speed.
- The oldest iOS 15 phone (iPhone 6s, A9) is about 3× slower single-threaded.
  The proxy is deliberately pessimistic.

Navigation, median / p90 ms, Typia `validate` unchanged:

| Page | 6×, default fixtures | 6×, page reads fresh for 30 s | 6×, scaled | 6×, scaled, fresh 30 s | 1×, default / scaled |
|---|---:|---:|---:|---:|---:|
| training home | 33 / 42 | **7 / 10** | 62 / 84 | **7 / 9** | 5 / 8 |
| routine detail | 16 / 20 | **6 / 8** | 19 / 21 | **5 / 6** | 2 / 2 |
| distance session | 17 / 26 | **6 / 7** | 18 / 21 | **6 / 10** | 2 / 2 |
| profile | 21 / 36 | **7 / 8** | 56 / 66 | **6 / 8** | 3 / 8 |

At 6×, cache work takes 3 ms for an optimistic apply, 6–10 ms for a mutation
run, and 13–16 ms for an invalidate plus refetch.

- **Stale times are the lever.** A page whose reads are still fresh skips the
  fetch and the validation. On the proxy, that cuts the heavy pages from
  33–62 ms to about 7 ms, inside a 60 Hz frame even at 6×.
- **Without stale times,** the heavy pages (training home, profile) miss a
  frame on the proxy, but stay well under an interaction budget of about
  100 ms.
- **No Typia mode change and no Rust validation for navigations.** Nothing on
  the navigation path is close to needing either.

### 3. The exercise catalogue (1.7 MB, 858 items) and the 2 s turn limit

All three options were measured. ms:

| Strategy | Native QuickJS (desktop) | Proxy 1× | Proxy 6× |
|---|---:|---:|---:|
| Persisted, already-validated copy (`JSON.parse` only) | 8–13 | 11–12 | 81–130 |
| Typia `validateResponse`, whole, one turn | 65–114 | 73–76 | **594–780** |
| Typia, 25 items per turn: longest turn | 3.2 | 4 | **26–33** |
| Typia, 25 items per turn: total wall time | 97 | 227–230 | 731–952 |
| Typia, 100 items per turn: longest turn | 10.4 | 10–11 | 83–111 |
| **Rust** (`jsonschema`, NSH native module, optimized): validate the JSON text | **9–16** | n/a | n/a |
| Rust: compile the schema (once per launch) | 8–11 | n/a | n/a |

**About the Rust path:**
- It works. The Typia type is exported as JSON Schema (`catalogue.schemas.ts`),
  and the crate accepts the valid catalogue and rejects a broken one, agreeing
  with Typia (`"name" is a required property at /0`).
- It is 5–10× faster than Typia under QuickJS. But JS still has to
  `JSON.parse` the text to use it, so the end-to-end cost is about 20–30 ms
  against 65–114 ms.
- `nsh test` builds the crate unoptimized by default (65 ms, no faster than
  Typia); `CARGO_PROFILE_DEV_OPT_LEVEL=3` gives the numbers above.

**2 s limit:** even the slowest case measured (whole-catalogue validation at
6×, 780 ms) fits in one turn, but it drops about 47 frames. Chunked
validation keeps every turn at or under 33 ms on the proxy.

**Recommendation: chunking.** Validate the catalogue in 25-item chunks
between turns when it is downloaded or updated, then persist the validated
copy. Launch restores the copy with `JSON.parse` (8 ms native, 130 ms at 6×),
off the navigation path.
- **Rust is not worth it here.** It saves about 60 ms once per catalogue
  update, on a background path. The cost is a native crate on every platform
  and a second, generated schema to keep in step with the Typia type.
- **Not shipping it whole** (paginating the API) is unnecessary. Chunked
  validation already bounds the work per turn, and validation is linear per
  item.
- Revisit Rust only if on-device numbers show the parse of the persisted copy
  itself is a problem. Rust cannot remove that parse.

## Stage 2: the route host

November 3, 2026, same machine, NSH 0.2.0. This is the design's Stage 2:
ToneTempo's route tree is split into logical descriptors and React
presentations, and one real route runs end to end in NSH from the
descriptors.

### The descriptor/presentation split (product code)

| Module | What it holds |
|---|---|
| `recordless.tempo-api/app/route-descriptors.ts` | The logical tree, React-free: paths, path and query schemas, context codecs, capabilities, the root page loader, and every page's API routes (with their validators). `createToneTempoRouteTree(presentations)` builds it with one presentation per page key (`ToneTempoPageKey`: `shell`, `profile`, `trainingHome`, …), and `createToneTempoPagePresentations(fn)` builds that set |
| `recordless.tempo-api/app/route-presentations.ts` | The web app's React presentations: the same `strategy.sync(() => import('./…'))` references as before, moved verbatim |
| `recordless.tempo-api/app/route-tree.ts` | `toneTempoAppRouteTree = createToneTempoRouteTree(toneTempoReactPresentations)`: the web tree, same export, same type |
| `recordless.tempo-api/app/route-paths.ts` | `toneTempoRoutePaths`: the path builders (`$paths`) from the descriptors. The 16 page and shell modules that navigated with `toneTempoAppRouteTree.$paths` use these (and keep a type-only import of the tree) |
| `recordless.tempo-api/app/profile/profile-reads.ts` | The profile page's reads as renderer-neutral query definitions (profile by handle, then stats, routines and session recaps by the owner's ToneTempo profile id), with no stale time of their own |

- **No page imports its own presentation any more.** Pages used to import
  the web tree for `$paths` while the tree imported the pages. That gave 21
  import cycles in the repository's cycle baseline, which now all go: the
  baseline drops from 32 to 11. `app/index.tsx` also loses an unused
  re-export of `ToneTempoApp` (every consumer imports it from
  `app/app-definition`). Building the paths tree costs 0.05–1.5 ms once,
  measured under Bun.
- **Web unchanged.** `toneTempoAppRouteTree` keeps its export and its type (presentations are `SyncComponentRef`,
  as `strategy.sync` returned). The presentation import paths and the
  directory they resolve from are unchanged, so SSR chunk preloading
  (`getImportPath` against the build's chunk map) resolves them as before.
  The web profile page still read imperatively then; it reads through
  `profile-reads.ts` since [Stage 3](#stage-3-the-hard-router-features-in-nsh).
- **Gate.** `app/route-descriptors.test.ts` bundles the descriptors and fails
  on any React, React DOM, scheduler or `.tsx` input. 271 modules, none of
  them React, with a positive control that the walk reached the router and
  the social API. It also checks that another host's presentations produce
  the same matches as the web tree, and that `toneTempoRoutePaths` equals
  the web tree's `$paths`.
- **No bundle-time rewriting.** The harness's `presentationIdentityPlugin` is
  deleted. The scenario, the cold-load probe and the route host import the
  descriptors (`headless-tree.ts`: presentations that render nothing), and
  each bundle fails if React or a `.tsx` module becomes reachable.

### One route, end to end (`spikes/nsh-quickjs/route-host`)

The route is the profile page `/u/:handle`: read-heavy, four validated reads,
two of them dependent.

1. `host-logic.ts` builds the descriptors with the NSH app's presentations:
   `strategy.sync(() => import('./screens/Profile'))` for `profile`, and a
   "not ported" screen for every other page key. It holds the location in
   the router's memory `LocationSource` (`createVirtualSource`). This file is
   type-checked with the package.
2. Each navigation:
   - moves the location, then matches the descriptors (`matchAppRoute`);
   - reads the context and runs the matched pages' loaders (the root page's
     training-date loader);
   - resolves the deepest page's presentation from the match;
   - runs that page's reads through `createQueryRuntime` and the real
     `FetchTransport` over NSH's native `fetch`.
3. `App.tsx` renders the presentation the matched page carries. Its
   `screens/Profile.tsx` is an NSH TSX screen showing the validated values.

`nsh test` (`route-host/App.test.tsx`), 6 of 6 cases passing in each of 3 runs:
- **Profile page.** The descriptors match `/u` → `/:handle` and carry the NSH
  presentation; the root loader returns `Ok`. The screen shows the profile's
  name, handle, follower counts, workout stats, recap count and every routine
  name, each checked against the fixture responses. Exactly 4 requests go out
  over native fetch.
- **Navigation from the UI.** Pressing "Open @runner-two" navigates and
  re-reads for the second handle. "Open training" renders the training page's
  presentation ("trainingHome is not ported to NSH").
- **Validation.** When the profile response fails its Typia validator, the
  screen shows "Profile response failed validation" and no profile data. The
  dependent reads never run (1 request).
- **Timings.** 40 navigations between two profiles per case, with default
  and scaled fixtures, page reads fresh for 0 and for 30 s.

| Per navigation, native QuickJS (median / p90 ms, n = 120) | Match | Context | Loaders | Page reads | **Total** |
|---|---:|---:|---:|---:|---:|
| Default fixtures | 0.07 / 0.09 | 0.11 / 0.15 | 0.07 / 0.10 | 1.49 / 1.86 | **1.73 / 2.16** |
| Default, reads fresh for 30 s | 0.06 / 0.10 | 0.12 / 0.19 | 0.06 / 0.11 | 0.18 / 0.29 | **0.43 / 0.71** |
| Scaled fixtures | 0.07 / 0.10 | 0.17 / 0.21 | 0.08 / 0.09 | 4.61 / 5.42 | **4.95 / 5.77** |
| Scaled, reads fresh for 30 s | 0.06 / 0.07 | 0.15 / 0.17 | 0.06 / 0.07 | 0.18 / 0.21 | **0.46 / 0.51** |

- **App start to first profile on screen: 5.6–6.5 ms.** Of that, host
  creation (transport, context, handlers for 117 routes) is 3.6–4.4 ms and
  the first navigation 1.9–2.3 ms. This is measured from `App.tsx`'s module
  start; the logic bundle's evaluation is the cold load below.
- **Page reads are the whole cost.** Matching, context and loaders together
  are under 0.3 ms. The reads (validation included) take 1.5 ms default and
  4.6 ms scaled, and under 0.2 ms when fresh.
- **Host bundle:** 10.81 MB from 191 modules, 0 React and 0 `.tsx`. NSH
  bundles the app at 10.42 MB.

### The Stage 2 numbers on the new structure

Re-run with the descriptor bundles (the scenario, cold load, packages, and
the slow-device proxy). Earlier numbers are from the previous session on the
lazy-validator build ([results](#stage-2-results)).

| | Before the split | On the descriptors |
|---|---:|---:|
| Scenario, native QuickJS, native fetch, default (home / routine / distance / profile, median ms) | 3.23 / 1.50 / 1.36 / 1.89 | 2.70 / 1.41 / 1.29 / 1.59 |
| Same, scaled | 7.24 / 2.28 / 1.95 / 6.14 | 6.29 / 2.04 / 1.80 / 5.05 |
| Same, page reads fresh for 30 s (default / scaled) | 0.33–0.38 / 0.44–0.56 | 0.34–0.39 / 0.72–0.87 |
| Cold logic evaluation, native (3 runs) | 10–13 ms | 9–17 ms (first run 17) |
| Signed release package (`--source-map file --strip-debug`) | 11.35 MB, 1.40 MB gzip | 11.33 MB, 1.39 MB gzip |
| Proxy cold logic evaluation, 1× / 6× (median of 5) | 27 / 187–192 ms | 25 / 126 ms |
| Proxy navigation at 6×, default (home / routine / distance / profile, median ms) | 33 / 16 / 17 / 21 | 44 / 19 / 18 / 28 |
| Same, page reads fresh for 30 s | 7 / 6 / 6 / 7 | 5 / 5 / 5 / 5 |
| Same, scaled | 62 / 19 / 18 / 56 | 61 / 21 / 18 / 48 |

The split changes no work per navigation and no payload: the descriptors are
the same module graph minus the presentation imports. The differences in
both directions are session-to-session variance, which earlier sessions
showed to be as large on identical builds (6× cold evaluation 260–356 ms).
The scenario's 8 of 8 `nsh test` cases pass on the descriptors.

## Go / no-go for Stage 3

**GO.** Stage 2 is done on this branch:
- **The split.** ToneTempo's route tree is logical descriptors plus React
  presentations, the descriptors load with no React, and the web tree is
  unchanged.
- **One real route runs end to end in NSH 0.2.0** from the descriptors:
  navigation, the root loader, four validated reads, and an NSH screen,
  covered by `nsh test`. The profile page costs 1.7 ms per navigation (5.0 ms
  scaled), or 0.4–0.5 ms when its reads are fresh.
- **The data-path answers still hold** on the new structure: a release
  package of 11.3 MB (1.4 MB compressed), lazy validators, stale times as the
  navigation lever, and a chunked catalogue.

What Stage 3 starts from, and what this host does not do yet:
- **One presentation per navigation.** The host renders the deepest matched
  page. Stage 3's outlet rendering (nested named outlets, the `[PARENT]`
  replacement, deferred outlets) and a `NavStack` driven by the matched tree
  replace this.
- **Memory location only.** No deep links and no native back yet; both are
  Stage 3.
- **Presentation types are still React's** (resolved in [Stage 3](#stage-3-the-hard-router-features-in-nsh)). `strategy.ts` types a
  presentation module's default as React's `ComponentType`. The NSH app hands
  NSH components through that type: one cast in `route-host/App.tsx`, which
  is NSH TSX outside the package's type check. Replacing it with a
  presentation identity is a router API change ([decisions](#decisions-needed)).
- **Rendering is not timed.** The timings end when the presentation and its
  data are resolved, not at NSH's commit.

### Decisions needed

1. **One read definition per page.** The web profile page still reads
   imperatively in effects, and the NSH host reads through
   `app/profile/profile-reads.ts`. Proposed: move the web page onto
   `profile-reads.ts` (`useQuery`) in Stage 3. That is a web change, with the
   same requests and the same validators.
2. **Presentation identity in the router.** Proposed for Stage 3: make
   `strategy.ts`'s presentation type renderer-neutral (generic over the
   presentation), so an NSH host's presentations type-check without a cast.
   That is an `@inkibra/router` API change.
3. **Package-size target** (unchanged proposal): a signed release package of
   at most 12 MB, and at most 2 MB compressed, for ToneTempo's logic (met).
4. **Per-route schema modules** (unchanged proposal): drop them as a size
   measure, because NSH devices ship one bundle.
5. **Stale times for page reads.** Which ToneTempo reads may be served stale,
   and for how long. A product freshness choice that also changes the web.
6. **Catalogue.** Accept chunked validation plus a persisted copy.
7. **Device numbers.** Everything here comes from a desktop or the
   slow-device proxy. The oldest supported iPhone needs a Mac with Xcode:
   `nsh test --target ios` for `route-host/`, `nsh-app/` and
   `package-app/`.

## Stage 3: the hard router features in NSH

November 3, 2026, same machine, NSH 0.2.0. Both Stage 2 decisions are
implemented as proposed, and the route host now renders ToneTempo's matched
tree: named outlets, the `[PARENT]` replacement and a deferred outlet. It
drives a `NavStack` from the Inkibra location's history, takes deep links and
native back, and times navigations to NSH's commit. The second real route is
the feed's workouts page, `/feed/workouts`, which nests the feed's `main`
outlet inside the shell's.

### The two Stage 2 decisions (product code)

**One read definition per page.** The web profile page now reads through
`useQuery` with `app/profile/profile-reads.ts`, and the web workouts page
with `app/feed/feed-reads.ts`. The NSH host runs the same definitions.
- **Profile page:** read by handle, or by profile id (`/u/id/:profileId` and
  `/u/me`), from two thin wrappers (`ProfilePageForHandle`,
  `ProfilePageForId`), because only the `:handle` route declares the
  by-handle API.
- **Stats:** read once the profile's owner is known.
- **Recaps and routines:** read when their tab first opens. Recaps load one
  page per cursor ("Load more sessions").
- The page edits its own copy of what it read (follow counts, profile edits)
  through `copyForEditing`, the router's boundary from cached readonly values
  to page-owned drafts.
- Same requests, with one exception: a profile edit used to refetch the
  stats as a side effect of a dependency array. Stats depend only on the
  owner, so that redundant read is gone.
- `app/profile/index.test.tsx` (new) pins the requests:
  - by handle (lowercased) and stats on mount, once each;
  - nothing for the tabs until they open;
  - recaps by cursor;
  - routines once, however often the tab opens;
  - no read through the page's `api`.

To defer dependent and on-demand reads, `useQuery` gained `skipQuery`
(`@inkibra/router`): as its args, the query executes nothing and stays
pending, exactly as it does during SSR. It has a test in
`router/lib/query-runtime.test.tsx`.

**Presentation identity in the router.** A strategy reference is now typed by
the presentation it carries (`SyncComponentRef<TPresentation>`, default
React's `ComponentType<never>`, so every web type is unchanged).
`strategy.for<Screen>().sync(...)` makes references for another host's
presentation, and route trees accept them.
- The NSH app's screens type-check with `nsh check` against the host's public
  types (`route-host/host-api.ts`), with no cast.
- `strategy.sync` itself stays non-generic, deliberately. A generic
  `strategy.sync` (or an overload) made TypeScript check each inline
  `import('./page')` to resolve the call. The pages import the tree's types,
  so this brought back the circular page-type inference the router's erased
  module type exists to prevent: 30+ errors across ToneTempo's pages.
- `router/lib/strategy.typecheck.ts` pins the web default and the explicit
  host form.

### What the route host does now

| Feature | How |
|---|---|
| **History** | The host keeps the Inkibra location's history. A navigation pushes or replaces the top entry, `back()` pops it, and a deep link resets it. |
| **`NavStack`** | Shows the history's entries, one page per entry. A native back (system back, swipe, `app.back()`) removes the page in NSH's stack; the app turns that into `host.back()`. The stack keeps no history of its own. |
| **Outlet rendering** | Each entry carries the matched tree as render nodes: every matched page with its presentation, params, data, and what matched in each named outlet. A screen renders an outlet with `outlet('main')`. |
| **`[PARENT]`** | The replacing branch renders in the replaced page's place, as the web renderer's `effectiveBranch` does: `/u/:handle` is `shell → profile`, not `shell → mainOutletShell → profile`. |
| **Deferred outlets** | A matched deferred outlet starts pending, and the app shows its placeholder. Its flow runs through the router's deferred runtime (`runMatchedDeferredFlow`: resolver, context materialization, the child's loaders). The entry then updates with the child and its reads, or with the failure. |
| **Cancellation** | A flow whose entry left the history (back, replace, deep link) is dropped before it reads anything. A navigation superseded by a newer one is dropped. |
| **Deep links** | `host.openUrl(url)` resets the history to the link's location. NSH 0.2.0 has no API that delivers an incoming URL to a TSX app, so the platform side has to call it (see [decisions](#decisions-needed-for-stage-4)). |
| **Empty outlets** | The feed screen replaces itself with training when its `main` outlet is empty, as the web feed page does. |
| **Render timing** | An entry's page reports `onLayout` once its first frame is committed and laid out. `committedMs` runs from the navigation's start to then. |

ToneTempo's tree declares no deferred outlet. To prove the deferred path,
`route-host/deferred-profile-tree.ts` puts ToneTempo's real profile page
behind one, as Zerbly's `chat/main` outlet does: the resolver confirms the
session (`GetCurrentInkibraSession`) before the outlet's pages load.

### `nsh test` (route host): 11 of 11, in each of 3 runs; `nsh check` passes

- **Nested outlets and native back.**
  1. The profile renders as `shell → profile` (`[PARENT]` applied), with
     every fixture value and its 4 reads.
  2. "Workout history" pushes `/feed/workouts`, rendered as
     `shell → feed → feedWorkouts`; the stack has 2 pages, and one more read
     (5 total).
  3. `app.back()` pops the stack, and the history follows it back to
     `/u/runner`, with no refetch because the page stayed mounted.
- **Deep link:** opened from `/feed/workouts`, `tonetempo://app/u/runner-two`
  leaves a history and a stack of one entry, and back has nothing to go to.
- **Empty outlet:** a deep link to `/feed` ends at `/training`, replaced in
  place.
- **Validation:** a profile response that fails its Typia validator shows the
  error. It renders no data and makes no dependent reads.
- **Deferred:**
  - The placeholder shows while the session check is pending (held 400 ms),
    then the profile renders as `shell → deferred:ready → profile`, after
    the session request and the profile's 4 reads.
  - A failed session check shows "Could not confirm your session" and nothing
    else.
  - A deep link opened while the outlet resolves drops the first flow: one
    dropped flow, one profile read, and the first profile never renders.
- **Timings:** 40 push-and-back navigations per case, alternating
  `/feed/workouts` and `/u/runner-two`.

### Navigation to NSH's commit (median / p90 ms, n = 60 per row, native QuickJS)

"Resolved" is the time to resolve the navigation: match, context, loaders
and reads. "Committed" runs to the new page's first committed, laid-out
frame.

| Navigation | Reads fresh | Resolved | **Committed** | Render after resolve |
|---|---|---:|---:|---:|
| `/feed/workouts` (nested outlets), default | 0 s | 0.79 / 0.96 | **1.08 / 1.28** | 0.30 |
| `/u/:handle` (`[PARENT]`), default | 0 s | 1.72 / 1.98 | **2.05 / 2.39** | 0.33 |
| `/feed/workouts`, default | 30 s | 0.30 / 0.34 | **0.45 / 0.52** | 0.14 |
| `/u/:handle`, default | 30 s | 0.49 / 0.54 | **0.67 / 0.72** | 0.17 |
| `/feed/workouts`, scaled | 0 s | 2.65 / 2.86 | **2.98 / 3.29** | 0.33 |
| `/u/:handle`, scaled | 0 s | 4.31 / 4.64 | **4.69 / 5.03** | 0.37 |
| `/feed/workouts`, scaled | 30 s | 0.33 / 0.39 | **0.52 / 0.62** | 0.18 |
| `/u/:handle`, scaled | 30 s | 0.53 / 0.58 | **0.73 / 0.82** | 0.20 |

- **Matching, context and loaders stay under 0.3 ms**, including the nested
  outlets.
- **Rendering costs 0.14–0.37 ms after the data resolves.** That is the
  screens' JS plus NSH's commit, layout and mount. `--trace` shows the core's
  share:
  - pushing the workouts page: 47 ops, 158 µs, 48 mount items;
  - the first profile frame: 74 ops, 163 µs;
  - native back: 2 ops, 8 µs (the page below is still mounted);
  - a deferred outlet's child appearing: 65 ops, 210 µs.
- **App start to first page committed: 2.1–5.0 ms.** Host start (transport,
  context, handlers for 117 routes) is 4.0–5.7 ms before that. The bundle's
  evaluation is the cold load ([Stage 2](#stage-2-results)).
- **A deferred outlet adds about 3 ms** of flow (resolver, materialization,
  child loaders) on top of its resolver's request (held at 400 ms and 600 ms
  in the tests). Its child renders 0.45 ms after the flow resolves.

## Go / no-go for Stage 4

**GO.** The hard router features run in NSH on the real router:
- named nested outlets;
- `[PARENT]` replacement;
- deferred outlets with a placeholder, failure and cancellation;
- route-loader data in screens;
- a `NavStack` derived from the single Inkibra history, with native back and
  deep links.

Two real ToneTempo routes render, the second through nested outlets. Every
navigation reaches NSH's commit in 0.5–5 ms on desktop QuickJS. The two
Stage 2 decisions are in product code, with the web's requests and tests
unchanged.

Carried into Stage 4, not blocking it:
- **Signal-backed query UI.** The design's Stage 3 wording mentions
  "route-loader hydration into signal-backed query UI". The host resolves each
  page's reads before it renders the page, and screens read plain values.
  Live cache updates (a mutation changing a mounted page) need a query
  subscription per mounted page, bridged to NSH signals. That is the next
  host step, and it belongs with the first screen that mutates.
- **`static` pages through `untracked`.** Not tried: no ToneTempo page is
  `static`.
- **A deferred outlet's placeholder is still React-typed** in the router's
  `DeferredConfig.placeholder`. The NSH app supplies its own placeholder,
  so this does not block it.

### Decisions needed for Stage 4

1. **Deep-link delivery.** NSH 0.2.0 gives a TSX app no incoming-URL API.
   Proposed: the iOS host (Stage 5's owned host) passes universal-link and
   URL-scheme opens to the app's `host.openUrl`, through a small native
   module. The alternative is to ask NSH upstream for an API.
2. **Live query updates in NSH screens.** Proposed: bridge the query cache's
   selection subscriptions to NSH signals in the route host (one per mounted
   page read), rather than port `useQuery`.
3. **Carried, unchanged:**
   - the package-size target;
   - stale times for page reads;
   - the catalogue strategy;
   - device numbers on a Mac with Xcode (`nsh test --target ios` for
     `route-host/`).

## Stage 4: native boundaries

November 4, 2026. **Simulator evidence, labelled as such:** the iOS 26.1
simulator (iPhone 17) on an Apple Silicon MacBook Pro, Xcode 26.1.1, NSH
0.2.0. Nothing here ran on a device: device signing waits on the Apple
agreement. Code: `recordless.tempo-api/spikes/nsh-quickjs/native-host/`.

### The host

ToneTempo's NSH app now runs inside an iOS app of ours: a Swift host
(`native-host/ios`, XcodeGen and `build.sh`) showing an `NshAppView`.

| Piece | What it is |
|---|---|
| `native-host/embed` | The static library the host links: `nsh-platform-ios` 0.2.0 with its embedding C ABI (feature `embed`, what `NativeShell.xcframework` is built from) plus ToneTempo's Rust set. It exports `tonetempo_nsh_init()`, which registers `nsh/base` and `tonetempo/engine` before the first view. |
| `NativeShell.swift` | NSH's own Swift module source, from the same crate, compiled into the app over that C ABI. |
| `native-host/engine` | The Rust set: the `Engine` module over `recordless.music-engine`, and the `Waveform` component. |
| `native-host/app` | The TSX app: the route host and its view (`route-host/route-stack.tsx`, shared with the headless host), plus the distance page. `nsh build --release`, checked by `nsh check`. |
| `native-host/fixture-server.ts` | The API it reads, on the Mac (the simulator shares its network): the spike fixtures, a stateful follow, and a session check that can be held. |

The prebuilt `NativeShell.xcframework` cannot carry an app's own Rust
exports, so a ToneTempo host links its own build of the C ABI. That build
is about 30 lines of Rust; `NativeShell.swift` is reused unchanged.

### 1. A music-engine function from TSX (Rust)

`Engine.waveform(path, perSecond)` calls the engine's
`get_scaled_audio_waveform`, which decodes the file with the engine's
`web-audio-api` stack and averages amplitude blocks. `Engine.beatSeconds(bpm)`
is its tempo maths. On the distance page the input is the 7.0 s session clip
(`trainer-notes-audio.wav`, 320 KB), at 20 peaks per second:

| Run | Engine (Rust, measured in Rust) | The whole TSX call |
|---|---:|---:|
| First launch (cold file) | 9.15 ms | 9.17 ms |
| Next launch | 2.15 ms | 2.17 ms |

- **The TSX-to-Rust crossing costs about 0.02 ms**, including 140 peaks
  returned as a typed object (`#[derive(JsObject)]`).
- `beatSeconds(150)` = 0.4 s.
- The call is synchronous in one JS turn. A whole song (about 3 minutes)
  would be about 25× the work, so long files should use the module's `async`
  form, which NSH runs as a task.

### 2. A specialized Rust component

`Waveform` is a Rust `#[component]` that draws the peaks on NSH's native
canvas, with the played part in the theme's primary color.
- Its `peaks` and `progress` props come from TSX, with `progress` driven
  every 100 ms; its `onSeek` event goes back.
- It renders in the simulator (screenshot below), in the same UIKit hierarchy
  as the NSH views around it.

![Distance page on the iOS 26.1 simulator: Rust waveform, engine timing, location](native-shell-stage4/distance.png)

### 3. A Swift service, capability-mediated

`GeoLocationService.swift` implements ToneTempo's geolocation capability
(`toneTempo.geoLocation`, the router capability `UserGeoLocationController`
describes) with CoreLocation: permission, the current location, watching.

**How it is granted.** NSH's capabilities are a fixed set (`network`,
`webview`, `statusBar`, `clipboard`, storage); the runtime drops a capability
it does not know, and host-registered native components are outside
capabilities entirely. So the host enforces its own services, from one grant
document per app id (`host-grants.json`, keyed by the bundle's `app.json`):
- `capabilities` goes to `NshAppView.grantCapabilities`, and NSH's runtime
  enforces it together with the app's own `nsh.json` declaration.
- `services` decides which Swift services the host registers at all. An
  ungranted service is never registered, and the app has no other way to
  reach CoreLocation.
- A granted service still asks iOS for its permission, and the grant can
  narrow it further: `"accuracy": "reduced"` sets iOS's reduced accuracy.

Evidence (simulator):
- **Granted:** the distance page got `when-in-use` permission and a fix at
  **±3,671 m**, iOS's reduced accuracy, as the grant asked.
- **Service not granted:** the host registered nothing. NSH logged "no native
  component is registered as `toneTempo.geoLocation`: it renders an empty
  view", and the page received no permission and no location.
- **Network grant narrowed** to another port: every profile read was refused
  by NSH's runtime ("Network request failed", in 0.28 ms), and the page shows
  its error state ([screenshot](native-shell-stage4/network-denied.png)).

### 4. Lifecycle, deep links and background behaviour

NSH 0.2.0 gives a TSX app no lifecycle events and no incoming URLs. The host
delivers both through one bridge component (`tonetempo.host`, Swift).
- **Lifecycle:** the scene's `active`, `inactive`, `background` and
  `foreground`.
- **Deep links:** URL scheme opens. `tonetempo-nsh://app/<path>` calls
  `host.openUrl`, the Stage 3 decision's proposal in practice.
- **Launch:** the launch arguments.

Results on the simulator:

- **Deep link.** `simctl openurl tonetempo-nsh://app/u/runner` (iOS asks
  "Open in ToneTempo NSH?" for a custom scheme; a universal link would not)
  reset the history to `/u/runner`. It committed in **79 ms**, 74 ms of which
  was the profile's four reads over real HTTP.
- **Backgrounded with a route mounted and a deferred outlet in flight.** The
  deferred-profile tree was opened with the session check held 8 s:

  | Time | What happened |
  |---|---|
  | +0.6 ms | The placeholder committed (the session request was already out) |
  | +1.5 s / +3.2 s | `inactive`, then `background` |
  | Background | iOS suspended the process. JS timers stopped (the 1 s ticker's longest gap: 10.9 s). The server answered the session check at +8.0 s, while the app was suspended. |
  | +13.9 s, foreground | The pending response was delivered and the flow finished. The deferred child committed **12 ms after `foreground`**. |

  - The history entry, the `NavStack` page and the mounted shell stayed the
    same throughout: no remount, no repeated request.
  - The session check went out once, and the profile's four reads followed
    3 ms after resume.

| Placeholder, before backgrounding | After resuming |
|---|---|
| ![Deferred outlet pending](native-shell-stage4/deferred-pending.png) | ![Deferred outlet resolved after resume](native-shell-stage4/deferred-resumed.png) |

### Signal-backed query UI: the first screen that mutates

The profile page's follow state is a signal bound to the query cache:
- `host.observeFollow` subscribes to the profile's cached read.
- "Follow" runs `FollowUser` through the query runtime's mutation, then
  invalidates and reads the profile again.
- The screen updates from the cache, with no navigation and no re-render of
  the page.

Evidence:
- **Simulator:** a real tap through XCUITest (`agent-device`) changed the
  follower count from 47.76 to 48.76, and the button to "Following"
  (disabled). The server saw the `POST` follow, then one `GET` of the profile,
  3 ms apart.
- **Headless:** pinned by `route-host/App.test.tsx` ("the profile follows the
  query cache").

The fixture counts are random floats.

![Profile after Follow on the simulator](native-shell-stage4/profile-followed.png)

### `static` via `untracked`: a finding

The route stack renders a `static` page under `untracked`, and two headless
tests compare it with a dynamic page (`settings`). **They behave the same.**
- NSH renders a component once, and its render is already untracked: a
  signal the page reads while rendering does not render it again in either
  mode.
- Its bound expressions follow their signals in both modes.

So `untracked` is not the mechanism. What makes a page `static` on NSH is
that its data is resolved before it renders, which the host already does for
every page; freezing its bound expressions would need an NSH primitive that
0.2.0 does not have. ToneTempo has no `static` page, so nothing depends on
this today.

### Size of the simulator app (Release)

| Part | Size |
|---|---:|
| Executable (NSH runtime, QuickJS, music engine, Swift host) | 31.4 MB |
| `nsh/bundle.nshc` (release bytecode, whole route host + validators) | 5.2 MB |
| `nsh/bundle.js` + `bundle.js.map` (shippable without them) | 6.2 + 17.1 MB |
| The `.app`, zipped | 15.5 MB |

The release bytecode is 5.2 MB, against 11.3 MB for the debug-stripped signed
package of Stage 2: `nsh build --release` minifies.

### Toolchain notes

- **Rust 1.95 or later** for NSH 0.2.0's crates (`oxc_sourcemap` 9, and
  language features `nsh-core` uses). The Mac's default 1.91.1 cannot build
  them, so the build pins a toolchain (`RUST_TOOLCHAIN=1.97.1`) for every
  cargo, `nsh build`'s included.
- The NSH crates are on crates.io at 0.2.0 (0.3.0 has since been published;
  this spike stays pinned).
- The simulator slice is arm64 only.

### Tests

- **Route host, headless (`nsh test`, NSH 0.2.0):** 14 of 14 on the Mac. The
  follow case and the two `static`/dynamic cases are new.
- **`nsh check`:** passes for the route host and for the iOS app.
- **tempo-api:** `check:tsc` 0 errors; tests 809 pass.

## Go / no-go for Stage 5

**GO for Stage 5 (Apple host), on the simulator first.** Every native boundary
the design names runs on iOS 26.1, in an iOS app of ours:
- an existing music-engine function, called from TSX and measured;
- a Rust component;
- a Swift service under a host grant;
- lifecycle, backgrounding with a deferred outlet in flight, and deep links;
- a mutating screen bound to the query cache.

What Stage 5 needs that this does not have:
- **Device signing**, waiting on the Apple agreement. App Groups, Watch,
  WidgetKit and ActivityKit need provisioning, and universal links need
  Associated Domains.
- **Merging this host with the existing Xcode project** (the Tauri app's
  Watch, widget and Live Activity targets), or building the owned host the
  design's §13 proposes (`native/tonetempo-apple`).
- **One NSH lifecycle gap:** the app sees `background` only through the
  host, and NSH suspends with the process (iOS stops JS timers while
  suspended). Background work such as a workout or a playback session must
  stay in native code, which is the design's split already.

### Decisions needed for Stage 5

1. **Host structure.** Proposed: an owned Swift host that links its own build
   of NSH's C ABI with ToneTempo's Rust set, as here, rather than the prebuilt
   framework, which cannot carry app Rust code. Then either fold in the
   existing Watch, widget and Live Activity targets, or keep the Tauri project
   and add the NSH view to it.
2. **Host services and NSH capabilities.** NSH has no capability for a host's
   own services. Proposed: keep the host-side grant (`host-grants.json`, by
   app id) for Stage 5, and ask NSH upstream for host-defined capabilities in
   a signed package's declaration.
3. **NSH lifecycle and incoming URLs.** Proposed: keep the host bridge, and
   ask upstream for both as NSH APIs.
4. **The Rust toolchain.** NSH's crates need Rust 1.95 or later. Proposed:
   pin it for the NSH host's crates only, not the repository's Tauri crates.
5. **What ships in the bundle.** Proposed: ship `bundle.nshc` only, and keep
   `bundle.js.map` for symbolication outside the app (23 MB less).
6. **Still open:** the package-size target, stale times for page reads, the
   catalogue strategy, and device numbers on the oldest supported iPhone.
   (ToneTempo's minimum is now iOS 26: the design's iOS 15 note is
   superseded.)

## Stage 4.5: NSH 0.4.0

### The pin

NSH 0.4.0, as recorded in [Pinned toolchain](#pinned-toolchain). No NSH
release is frozen, so no version has the compatibility promise; 0.4.0 is
pinned as the newest.

**Crates.io's `nsh-platform-ios` 0.4.0 does not compile.** Its `lib.rs` has
`#[path = "../../nsh-platform-macos/src/speech.rs"] mod speech;`, and that
file is outside the published package. The iOS embedding crate
(`native-host/embed`) therefore patches every NSH crate to the v0.4.0 commit
(`[patch.crates-io]`, `rev = "e626a8d…"`): the same versions, from one
source. The headless crates (`nsh-core`, `nsh-base`) work from crates.io.

### The migration

Small, and mostly mechanical:
- **One home per API (0.3).** `Storage`, `nativeComponent`,
  `createAnimatedValue` and `reduceMotion` come from `nsh`, not from
  `nsh/storage`, `nsh/native`, `nsh/animated` and `nsh/accessibility`.
- **CSS environment values replace `SafeAreaView` (0.3).** Beat Lab pads
  by `env(safe-area-inset-*)`.
- **One object per event (0.4).** The Rust waveform's `onSeek` delivers
  `{ fraction }`, and `Input`'s `onChange` delivers `{ value }`.
- **Rust.** `nsh_core::prelude` replaces `nsh_core::ui::prelude`, and the
  crates pin `=0.4.0`. Rust 1.95 or later is still required.
- **Tests.** `app.clock` is now nullable, so the tests check it once.

### The measurements, again

Same machine (a Ryzen 9 5900X development machine), same bundles and fixtures. NSH 0.2.0
(the TSX as of `a382a04`) and 0.4.0 were run interleaved, 3 runs each.

**Route host: navigation to NSH's commit** (median / p90 ms, 120 samples per
row):

| Fixtures, page reads fresh for | 0.2.0 JS total | 0.4.0 JS total | 0.2.0 commit | 0.4.0 commit |
| --- | ---: | ---: | ---: | ---: |
| default, 0 ms | 1.59 / 2.11 | 1.62 / 1.99 | 1.96 / 2.58 | 2.03 / 2.40 |
| default, 30 s | 0.46 / 0.55 | 0.47 / 0.54 | 0.67 / 0.79 | 0.69 / 0.79 |
| scaled, 0 ms | 4.11 / 5.21 | 4.10 / 4.59 | 4.42 / 5.69 | 4.44 / 5.15 |
| scaled, 30 s | 0.49 / 0.62 | 0.50 / 0.56 | 0.71 / 0.89 | 0.76 / 0.87 |

**Stage 0.5 scenario** (median ms per navigation, NSH native fetch):

| Route | default 0.2.0 → 0.4.0 | scaled 0.2.0 → 0.4.0 |
| --- | ---: | ---: |
| Training home | 2.15 → 2.10 | 5.10 → 4.91 |
| Routine detail | 1.10 → 1.10 | 1.54 → 1.49 |
| Distance session | 0.86 → 0.86 | 1.35 → 1.29 |
| Profile | 1.61 → 1.57 | 4.28 → 4.16 |

**Other numbers:**
- **Fresh page reads (30 s):** 0.31–0.41 ms on both.
- **Cache:** an optimistic apply takes 0.10 ms on both. A mutation run takes
  0.45 → 0.42 ms, and invalidate plus refetch 0.67 → 0.65 ms (default
  fixtures, native fetch).
- **Catalogue (1.7 MB):** whole validation takes 49.9 → 48.5 ms. In chunks of
  25 per turn, the longest turn is 1.90 → 1.66 ms. `JSON.parse` takes
  7.1 → 7.0 ms.
- **Cold logic evaluation:** 8.6–9.3 ms on 0.2.0, 8.6–9.7 ms on 0.4.0.

**Verdict on the data path: unchanged.** Everything is within run-to-run
noise, and nothing regressed.

**iOS 26.1 simulator (0.4.0):**
- **Engine waveform:** 6.3 ms on the first launch after install (0.2.0:
  9.2 ms cold, 2.2 ms warm).
- **Location:** the reduced-accuracy fix under the host grant is ±3,671 m,
  as before.
- **Deep link over the host channel:** the URL reached JS in the same
  millisecond the scene received it. The profile committed 65 ms later
  (0.2.0: 79 ms), most of it the four reads over HTTP.
- **Follow:** one POST, then one refetch, as before.
- **Background:** JS timers stop while backgrounded (a 10.7 s tick gap), and
  `lifecycle()` matched the scene's events to the millisecond.
- **Executable (the NSH runtime, QuickJS, the music engine and the host):**
  **57.7 MB, against 31.4 MB on 0.2.0**, of which `__TEXT` is 40.3 MB. The
  release bytecode is 4.9 MB (5.2 MB on 0.2.0). The executable growth is
  NSH's runtime: the same static library on 0.2.0 linked to 31.4 MB.

**Memory footprint** (`task_info`'s `phys_footprint`, the figure NSH 0.4
reads, #695):

| Moment | Stage 4.5 host | Stage 5 app |
| --- | ---: | ---: |
| Launch, before NSH | 12.7 MB | 18.5 MB |
| Before the bundle loads | 15.8 MB | 23.5 MB |
| Bundle loaded (5 MB of bytecode) | 37.2 MB | 45.0 MB |
| First page shown | 40.4 MB | 67.9 MB |
| Distance page, steady (engine, waveform, location) | 61 MB | – |
| Profile after feed, profile and follow | 81 MB | 80 MB |

The Stage 5 app links WatchConnectivity and ActivityKit and starts a Live
Activity before its first page, hence its higher start. NSH's own monitor,
which prints these readings, is reachable from Rust (`SurfaceOptions::fps`)
but not from the Swift SDK, so the host reads `task_info` itself, every 2 s.

### The gap-closers

| Gap (Stage 4) | 0.4.0 | What the spike does now |
| --- | --- | --- |
| No lifecycle in TSX | `lifecycle()` (#747): `active`, `inactive`, `background` | The app follows it in an `effect`. Headless, `app.setLifecycle` drives it. |
| No incoming URLs, no launch arguments | The host channel (0.3, #378/#388): `host.params`, `host.on`, `host.call`/`post`, and Swift's `params`, `send`, `handle` | The Swift host sets `params` (arguments, launch URL) and `send`s each URL the scene receives. Typia validates both payloads where they enter the app (`native-host/host-channel.schemas.ts`), and a headless test plays the host (`native-host/app/App.test.tsx`). The `tonetempo.host` bridge component is gone. |
| In-app links | `Link` (#624) with `openWith="app"` | `route-host/route-link.tsx`: the profile's and feed's navigations are `Link`s that the Inkibra location opens, with the link role for screen readers. |
| The catalogue in the script | `fetch` on `asset:/` (#746) | The Rust crate ships `exercise-catalogue.json`; the app reads it in **9.6 ms** for 1.7 MB (off the JS thread, `200`, `application/json`), byte-identical to the bundled copy. The first `JSON.parse` takes 21 ms. A TSX app cannot ship a data file itself (a `.json` import is bundled), so it goes through a crate's `assets/`. |
| Brand fonts | WOFF/WOFF2 imports (#745) | `route-host/fonts.ts` imports `recordless.ui`'s Timeless Sans WOFF2 files, and the theme's `font-sans` makes it every text's font ([screenshot](native-shell-stage5/profile-brand-font.png)). See the font finding below. |
| Memory on iOS | `task_info` footprint (#695) | Read by the host, above. |

What `host.openUrl` was in Stage 4 (the route host resetting the Inkibra
history to a URL) stays. It is the router's deep-link handling, now fed by
NSH's channel instead of a bridge component.

**Font finding.** NSH registers a face under its typographic family (name
ID 16), else its legacy family (ID 1). The Timeless files carry only legacy
names, one per face ("Timeless Sans Sans Light", "Timeless Sans Sans",
"Timeless Sans Sans Medium"). So in NSH the weights are separate families,
where the web groups them under one `@font-face` family. Either our font
files get typographic names, or NSH lets an import name its family.

### Option A against #683

#683 lets an app's own crate register native components
(`#[native_components(ios)]`) in the hosts NSH builds: `nsh run`,
`nsh test --target`, and the app `nsh package` makes. **It does not make the
generated host fit ToneTempo:**
- `nsh package` writes a fixed `Info.plist`: `MinimumOSVersion` 15.0, no
  `UIBackgroundModes`, no URL types, no extensions or Watch app;
- its entitlements come only from the provisioning profile;
- its host has no Swift of ours, so no WatchConnectivity, ActivityKit or
  HealthKit glue.

The Watch app, the widget and Live Activity extension, App Groups and
background modes all need an Xcode project of ours. The prebuilt
`NativeShell.xcframework` still cannot carry an app's Rust code. So Stage 5
keeps the Stage 4 structure: our own Xcode project, linking our build of
NSH's embedding C ABI (`nsh-platform-ios`, feature `embed`, still supported
in 0.4.0) with ToneTempo's Rust set, and NSH's own `NativeShell.swift`.
That is option A as built: an owned host in `native/tonetempo-apple`.

## Stage 5: the Apple project

[`native/tonetempo-apple`](../../../../native/tonetempo-apple/README.md),
the design's §13 location. One XcodeGen spec, four targets:

| Target | Source | Result on the simulator |
| --- | --- | --- |
| `ToneTempo` (iOS 26.0) | The Swift host (moved here from the spike), the NSH TSX app and the Rust set from the spike | Runs ToneTempo's routes in NSH: profile, feed, distance, deep links, follow |
| `ToneTempo Companion Watch App` (watchOS 11.1) | The Tauri app's sources, shared | Installs and launches on a paired Watch simulator, and asks for HealthKit access ([screenshot](native-shell-stage5/watch-companion.png)) |
| `VoltraWidget` (static framework) | The Tauri app's Voltra sources | Linked into the extension |
| `ToneTempoLiveActivity` (WidgetKit extension) | The Tauri app's sources | `--live-activity-probe` starts an `Activity<VoltraAttributes>`; Voltra's renderer draws it in the Dynamic Island |

| Live Activity in the Dynamic Island | Watch companion |
|---|---|
| ![Voltra Live Activity started by the NSH host](native-shell-stage5/live-activity-island.png) | ![Watch companion on a paired simulator](native-shell-stage5/watch-companion.png) |

**Configuration, as the production app's.**
- **Identifiers:** `com.inkibra.recordless.tonetempo` and its `.watchkitapp`
  and `.liveactivity`; the Watch app's companion identifier resolves to this
  app.
- **App Group:** `group.com.inkibra.recordless.tonetempo`, in the app, the
  Watch app and the extension.
- **Background modes:** `audio`, `fetch`, `location`, `remote-notification`.
- **Other:** the `nk-tonetempo` URL scheme, every usage description,
  `NSSupportsLiveActivities`, and Voltra's Info.plist keys.

**Entitlements, as built for the simulator** (ad hoc, so read from the
binary's simulated entitlements):
- **The app:** the App Group, HealthKit with background delivery, Associated
  Domains (`applinks:tonetempo.com`), push and AutoFill.
- **The Watch app and the extension:** their entitlement files resolve to
  the App Group (and HealthKit for the Watch). Xcode embeds no simulated
  section in their binaries, so the device build is where to check them,
  with `check:apple-capabilities`.

**Size:**
- **The `.app`:** 92 MB, or 26.1 MB zipped. It includes `bundle.js` and its
  source map (23.4 MB), which should not ship ([Stage 4
  decision](#decisions-needed-for-stage-5)).
- **Companions:** the Watch app is 1.8 MB, the extension 7.3 MB.

**WatchConnectivity:** the session activates, and the watch is paired.
`isWatchAppInstalled` stays `false` when the Watch app is installed with
`simctl`, not through the iPhone; to be checked on a device.

**What Stage 5 did not prove:**
- **Device builds:** signing and provisioning wait on the Apple agreement.
- **Upgrade from the Tauri app:** same bundle identifier and App Group, so
  the data is there; not exercised.
- **The Tauri app's Swift plugins** (HealthKit, StoreKit, workout messages to
  the Watch, Voltra's token relay) are not ported. They are Tauri plugins
  today and become host services in the NSH app.
- **Voltra's sync** still writes the Tauri project. `native/tonetempo-apple`
  mirrors what it generates; on a cutover, Voltra's config points at this
  project.

## Evaluations for Stage 6

### The iOS 26 look

[`ios26-probe/`](../../recordless.tempo-api/spikes/nsh-quickjs/ios26-probe/App.tsx)
runs in the simulator in ToneTempo's theme (dark):

![iOS 26 probe: large title, SF Symbol bar button, glass card, themed slider and button, system tab bar](native-shell-stage5/ios26-probe.png)

- **System chrome comes for free.**
  - `NavPage` large titles are UIKit's own.
  - Bar buttons are SF Symbols (`ios={{ headerRightSymbol }}`).
  - `nsh/mobile`'s `TabBar` is `UITabBar`, Liquid Glass on iOS 26, with SF
    Symbol icons. The theme's `primary` tints the selected tab.
  - `AlertDialog` is the system alert or action sheet. A headless test
    answers it (`ios26-probe/App.test.tsx`).
- **Materials.** `glassEffect: "regular" | "clear"` is Liquid Glass behind any
  view on iOS 26, with `backdropFilter` elsewhere.
- **Gaps.**
  - The SF Symbol bar button keeps the system tint, not the theme's.
  - Content inside a `NavPage` must pad by `env(safe-area-inset-top)` to
    clear the header. The probe forgot to at first, and drew under the large
    title.

### Keyboard handling

Covered by NSH, no host work:
- **Inside scroll views:** a focused input is kept above the keyboard
  automatically.
- **Outside them:** NSH lifts the screen until the input clears the keyboard,
  along the keyboard's curve.
- **Bottom bars:** a bar should ride the keyboard while the content shrinks.
  It pads by `env(keyboard-inset-height)` (or `calc(…)`); `keyboardFrame()`
  is reactive.
- **Accessory bars:** `InputAccessoryView` is iOS's bar over the keyboard.

The probe's note field uses the padding. Not exercised on a simulator:
`agent-device` could not drive NSH's development host (its accessibility
capture times out), so the keyboard needs a manual check or `nsh test
--target ios`.

### The unstyled components and our tokens

`nsh/base` is behavior without a look, as Base UI is for `recordless.ui`. It
has form controls (`Checkbox`, `Radio`, `Switch`, `Select`, `Combobox`,
`NumberInput`, `OtpInput`, `Input`), `Calendar`, `DatePicker`, `TimeField`,
`Slider`, `Toast`, `Carousel`, `Command`, `Table` and `DataTable`, `Sheet`,
`Dialog`, `Menu` and more, and `nsh/base/plot`'s charts, which are drawn
natively from rows with no JS per point.

**Tokens.** NSH's theme is shadcn/ui's `cssVars` (light and dark values per
token), used by Tailwind classes, `token()` and Rust's `theme()`.
[`generate-nsh-theme.ts`](../../recordless.tempo-api/spikes/nsh-quickjs/generate-nsh-theme.ts)
generates it from `recordless.ui`'s Consumer token values, the ones the web
app's Panda theme uses. One source, no copy:
- the Consumer roles map onto shadcn's names (`background`, `primary`,
  `muted-foreground`, `ring`, …);
- ToneTempo's own roles become tokens of their own (`accent-secondary`,
  `text-subtle`, `success`, `warning`);
- the item radius and the interface family are included.

The probe and the route host use it. A real pipeline would add typography
roles, density and motion.

**What the canon says** (`design.md`, `design/resources.md`,
`design/architecture/component-ownership.md`). `recordless.ui` owns every
reusable component, and Panda is the web's only styling mechanism. So NSH
presentations need native counterparts **owned by `recordless.ui`**: the same
semantic contracts (Command Menu, typography, Slider, …) over `nsh/base`'s
behavior, styled from generated tokens. Product screens must not hold their
own styled controls. Per component:
- **Slider:** NSH's `Slider` takes the canon's Fluid Slider look from tokens
  (the probe's).
- **Command:** `Command` is the native half of the Command Menu's semantic
  contract.
- **Date and time:** `DatePicker`, `Calendar` and `TimeField` against ReUI's
  Calendar.
- **Tables and charts:** `DataTable` against the AICSS tables, and
  `nsh/base/plot` against ReUI's chart blocks.
- **Carousel:** `Carousel` is available.
- **`Toast`: not used.** The canon retired toasts: feedback stays on the
  initiating control, and attention goes to notifications.

This is a decision for Stage 6, below.

### `nsh test`

Our NSH tests already run on its machinery:
- **Network isolation:** every request fails unless the test's `network`
  answers it, and our fixtures do.
- **Jest-style `expect`:** throughout, including `toMatchObject`.
- **Host and system:** `host` params and events (`app.host.send`), the
  lifecycle (`app.setLifecycle`) and system dialogs (`onDialog`,
  `dialogs()`).
- **Manual clock, now also in the route host.** The deferred-outlet cases
  run on it:
  - the placeholder is still shown 390 ms into a 400 ms session check;
  - the deferred child commits when the clock reaches 400;
  - the report records exactly 400 and 600 ms.

  On a manual clock `performance.now()` is virtual, so the timing cases stay
  on the system clock. Beat Lab was already on it.

Test counts on 0.4.0 (the same machine):

| Suite | Result |
| --- | --- |
| Route host | 15/15 (a font case added) |
| Scenario | 8/8 |
| Cold load | 1/1 |
| Rust catalogue | 1/1 (with the `asset:/` check) |
| iOS app's host boundary | 2/2 |
| iOS 26 probe | 2/2 |
| Beat Lab | 4/4 |

### Briefly

- **WebSocket.** Native hosts provide a global `WebSocket` and the
  `websocket` module's `connect(url)` (read, write, close), under the
  `network` capability. The router's event streams are server-sent events
  over `fetch` (`router/lib/fetch-provider.ts`), so ToneTempo needs neither
  today. Whether NSH's `fetch` streams a response body incrementally is the
  question for live queries.
- **`Speech.start`.** The system's Speech framework on iOS and macOS, with a
  growing transcript. It needs the `speech` capability when an app declares
  capabilities, and the two usage descriptions. A candidate for the
  pre-workout voice check-in, which uses the microphone today.
- **`nsh publish` signing again, and key custody.** Two key levels:
  - an **offline root** that host apps trust;
  - **release keys** the root certifies per app id and time window.

  `nsh publish <pkg> --key --cert` signs a CI-built package again with
  another key, keeping its files and bytecode, after checking it is intact.
  So CI can sign with a test key and a release step with the production key.
  Custody:
  - the root stays offline (never in CI);
  - the release key goes in CI secrets or a release machine, and is
    rotatable without an app update;
  - revocation lists and per-app rollback protection are built in.

  This is a better OTA story than Tauri's today, but it needs an owner for
  the root key.

## Go / no-go for Stage 6

**GO for Stage 6: a mechanical port of the training session screen.**
- **The data path is unchanged on 0.4.0.** Navigations cost 0.5–5 ms of JS
  to NSH's commit.
- **The Apple project carries every companion and extension target**, with
  the production configuration.
- **NSH 0.4.0 removed the Stage 4 workarounds:** lifecycle, URLs, launch
  parameters, links, shipped files and fonts.

Conditions:
1. **Components and tokens: decided (November 4).** The NSH app is an
   experiment in building ToneTempo as an app, not a `recordless.ui`
   consumer, so its NSH components and the theme generator live with
   ToneTempo; the `recordless.ui` ownership rule does not apply to them.
   `recordless.ui` has no NSH components to reuse. The generator may keep
   reading `recordless.ui`'s Consumer colours so the brand stays aligned.
2. **Host services the session needs:** playback (music as the clock source,
   as on develop), location, HealthKit, the Watch messages and the Live
   Activity updates. They become Swift host services under the host grant,
   reached by the host channel (`host.call` / `host.on`) or native
   components. Background work stays native.
3. **Ship bytecode only.** Drop `bundle.js` and the source map from the app.

Stage 6 should record:
- developer experience against the React screen;
- visual fidelity (a screenshot pair);
- per-interaction cost;
- the footprint of a live session;
- the signed-package OTA path.

### Decisions for Stage 6

1. **Who owns NSH components: ToneTempo** (decided). They grow with the
   screens that need them, styled from the generated theme.
2. **Order: the chat and the music tray first** (decided), to settle the
   app shell and music navigation layout before the session itself.
3. **Publishing the NSH app to the web: last** (decided). It must stay
   possible (`nsh package --target web`, a browser URL source and a web host
   module), but it is the secondary concern.
4. **The Timeless font metadata.** Proposed: give the font files typographic
   family names (name ID 16) so the weights form one family in NSH, unless
   upstream adds a family override. *Superseded (6aa):* the font's license
   forbids renaming the fonts (`recordless.ui/fonts/timeless/README.md`), so
   only the upstream override (ask 8) can join the weights.
5. **Voltra's source of truth.** Proposed: on a cutover, Voltra's sync writes
   `native/tonetempo-apple`'s spec instead of the Tauri one.

## Stage 6, in progress: the app in NSH

The NSH screens live in the spike: `tonetempo-ui/` (components) and
`route-host/` (screens and the view both NSH apps share). They read product
state through renderer-neutral modules in `app/`, which the web app reads
too.

### 6a. The Trainer chat and the music tray

**The chat.** The conversation's state moved into
`app/trainer-conversation-store.ts`, and the web's `useTrainerConversation`
reads it. `/training` in NSH renders that store: an inverted list, the
composer (after `InputMessage`), suggestions, and the streamed reply.

**The music tray.** The music navigation's state and the DJMC host
lifetime moved into `lib/music-nav/music-nav-store.ts`. The tray follows the
web's `MusicNavigation`:
- the chat is a raised card with a grip;
- the dock below it has the disc, which turns once every 4 s;
- the grip or the dock reveals the music workspace.

The music workspace and playback are still to come.

### 6b. The app chrome: sidebar and header

**The goal:** the web's sidebar and topbar, with the same content and names,
presented the way a native iOS app presents them. ChatGPT's iOS app is the
bar for the feel. The components are in `tonetempo-ui/chrome.tsx`; the
wiring is in `route-host/route-stack.tsx`.

| Web (`recordless.ui` `Sidebar` / `SidebarInsetTopbar`) | NSH |
|---|---|
| Topbar: toggle, ToneTempo mark, "Troy · Conversation", Gym check-in | The system navigation bar, transparent over the conversation. iOS 26 draws the toggle and Gym check-in on its own Liquid Glass. The title is "Troy ⌄". |
| Workspace header: "Troy · ToneTempo" and its Trainer menu | The header title opens the Trainer menu, as ChatGPT's title opens its model picker: Trainers by Base, a check on the active one, "Find a Base / Trainer". |
| An 18 rem drawer on the card colour, over a dimmed page | The sidebar, on the same card colour, lies under the app; the app slides aside under the finger and leaves a 64 pt dimmed strip. It opens with a horizontal drag anywhere on a root page, or the toggle; a tap on the strip or a drag back closes it. A spring takes the release speed. |
| "Recent": days with icons, collapse chevrons and recap sub-rows | Plain rows, with no icons: each day, its recaps indented under it, and a rounded highlight on the current one. A day's chevron collapses its recaps ("Collapse Yesterday recaps"), as on the web. |
| User footer: avatar, name, menu, settings gear | The member's row is pinned at the bottom. Its menu holds Profile, Settings, Workout history and Logout; Settings in the menu replaces the gear. |
| Menus: dropdowns | Menus on Liquid Glass, with iOS rows: a leading check only in menus with a choice, the icon after the label. |

**The data.** The day list is now `trainingHistoryDays` in
`app/conversation-timeline.ts`, beside `composeConversationTimeline`. The web
sidebar uses it too, and its test is extended.

The route host's `openAppChrome()` and the training home's chat read one
shared conversation store, so the sidebar's days and the chat cannot
disagree. The chrome opens lazily (first sidebar open, or the training home),
so a deep link to a profile starts no conversation.

Choosing a day or recap returns to the conversation and scrolls the list to
that moment (`ChatView.reveal`). The sidebar's destinations replace the
history, as on the web, so each opens as a root page with the toggle.

**Not ported yet:** switching Trainers, the pending requests, Find a Base /
Trainer, Gym check-in and Logout. Each says so in the system alert, rather
than doing nothing.

**Verified:**
- `nsh test`: the route host is at 20/20. Three new cases cover:
  - the header, and the sidebar's days and recaps in order;
  - the Trainer menu, its not-ported alert, the account menu and its
    navigation;
  - opening and closing by drag.
- The iOS 26.1 simulator app, driven with `agent-device` 0.21.36 taps:
  - the header;
  - both menus;
  - the sidebar;
  - a recap leading back to the conversation;
  - Workout history as a root page.
- VoiceOver's tree, after one fix: the sidebar's rows are separate buttons,
  and the current one is "selected".
- The strip's dimming, by pixel: the page behind the sidebar drops from 10
  to 5, and white text from 255 to 139.

Screenshots: `drive://workspace/nsh-stage-6/` (`v2-*`, against `web-*`).

**Found on the device:**
- **Popovers in the navigation bar.** A popover anchored to a control in the
  system bar opens at the top-left: its trigger lives in another native
  hierarchy. The Trainer menu is drawn by the app under the header instead.
- **Accessibility grouping.** `importantForAccessibility="yes"` on a
  container makes it one element on iOS; `auto` keeps its rows separate.
- **Animated paint.** The design-code lint (rightly) bars paint (`opacity`)
  in `style`. So the dimming is the close target's class, not a value tied to
  the finger; the slide itself tracks the finger.

**Left on the chrome:**
- The web's timeline also has the Trainer's social posts, which the native
  app doesn't read yet; days with only posts are missing.
- A system `UIMenu` (a Swift native component) would be more native than the
  drawn glass menus, but `nsh test` and the dev host cannot render a
  host-registered view.

### 6c. The profile page

The web's `ProfilePage` (`recordless.ui` `ProfileView`) with the same
content, presented as an iOS profile. The parts are in
`tonetempo-ui/profile.tsx`; the screen is `route-host/screens/Profile.tsx`.

| Web | NSH |
|---|---|
| Topbar: the name, back, Settings (own), profile search | A transparent bar over the cover, with no title (the name is on the page). Settings and search are bar items, which iOS 26 groups on one glass capsule. |
| Cover card, portrait, name, @handle, bio, location · joined | A full-bleed cover under the bar (a brand-tinted fallback when there is none), the portrait overlapping it, the name in large type, then the rest as on the web. |
| Stats: Sessions, Followers, Following as buttons | Numbers over their labels, in three columns. Sessions opens its tab. |
| Own: Create routine, Edit profile, Notifications (n) | Create routine (primary), Edit profile, and a bell with the unread count as a badge. |
| Other: Follow / Following | A full-width Follow button: `FollowUser`, and `UnfollowUser` from Following, both bound to the query cache. |
| Tabs: Posts (grid), Sessions (timeline), Routines (catalogue) | A segmented control. Posts are a three-column grid, edge to edge, with views and a lock on hidden posts. Sessions are rows with the kind's icon, the date and the duration; the owner's list ends with Workout history. Routines are rows with the description and the duration. |

**The data.** The route host's profile view now carries what the page
shows:
- the location and join date;
- whether the profile is the signed-in member's own, from the auth context,
  so no extra read;
- the sessions and routines, with the web's duration formatting.

The posts (`GetUserPosts`) and the owner's unread count
(`GetUnreadActivityCount`) are read once the page shows, as the web's tab
reads them.

`ToneTempoRoutineType.calculateDuration` now takes an `Immutable` routine.
It only reads, and the query cache's values are immutable.

The fixtures now describe one member throughout: the auth context, the
session and `/u/runner` share Bradley's id. The follow test overrides a
second member's profile.

**Not ported:** Edit profile, Create routine, Notifications, profile search,
the follower lists and opening a post. Each says so in the
system alert.

**Verified:** the route host's `nsh test` is at 20/20. The profile tests
check the stats, the owner's actions, the posts grid, both tabs, the reads
(four for the page, then posts and the unread count) and the follow
mutation. On the iOS simulator, `agent-device` opened the profile from the
account menu and switched tabs. Screenshots: `drive://workspace/nsh-stage-6/v5-*`.

### 6d. Unfollow, the routine page, recaps, workout history and settings

- **Unfollow.** Following runs `UnfollowUser` through the query runtime,
  sharing Follow's path; the page updates from the cache.
- **The routine page** (`/routines/:id`, `screens/Routine.tsx`): the web's
  `RoutineDetails` content (name, description, duration, Start, the
  sequence with the web's `routineBlockSummary`) as an iOS detail page.
  - The URL's id is checked with the route's own `routineIdPathSchema`.
  - The profile's routine rows open it.
  - Start needs the training session, which is not ported: it says so.
  - The fixture server answers each profile routine by its id.
- **The recap sheet** (`recap-sheet.tsx`, `tonetempo-ui/workouts.tsx`): the
  recap card's facts in the system's page sheet: duration, distance,
  energy, and the Trainer's notes. The profile's sessions and the history's
  recaps open it.
  - Distances are in miles, as stored. The web's unit formatter imports
    React and the Tauri fitness plugin for the locale, so the native app
    cannot use it yet.
- **Workout history** (`screens/FeedWorkouts.tsx`): every workout by month,
  from `ToneTempoWorkoutRecordType.entries` as on the web. It shows recaps
  and the workouts recorded elsewhere (Apple Health, chat), each with its
  trust tier.
- **Settings** (`screens/Settings.tsx`): the web's sections (Account,
  Trainer & Chat, Notifications, Profile & Privacy, Support) as an iOS
  inset grouped list.
  - The member's card opens their profile.
  - The only values shown are those the page read: the profile's
    visibility and default post audience.
  - Changes are not ported and say so.
  - The web's development sections are left out.
  - The `static` probe the Stage 3 test uses is now `StaticProbe.tsx`.

**Found:**
- **No `structuredClone` in NSH's QuickJS.** The router's `copyForEditing`
  (`query-cache`) uses it, so the workout history failed under NSH. The
  route host installs a JSON-copy shim where it is missing, which is exact
  for the query cache's validated JSON. Asked upstream.
- **AlarmKit in the Apple project.** Develop's trainer alarms (#1332) add
  the alarm plugin's shared sources to the app and Live Activity targets.
  `native/tonetempo-apple/project.yml` mirrors that, with
  `NSAlarmKitUsageDescription`.

**Verified:**
- `nsh test` at 23/23: the follow test goes on to unfollow, and three new
  tests cover the workout history (with the recap sheet), the routine page
  from the profile, and settings.
- On the iOS simulator with `agent-device`: settings, the workout history,
  the recap sheet, and a routine opened from the profile.
- Screenshots: `drive://workspace/nsh-stage-6/v6-*`.

### 6e. The routine page against develop's

Compared with develop's routine page (Storybook's "Routine details", whose
story this branch had broken in Stage 3 and now renders again), the native
page gains:

- **The hero.** The cover, full bleed under the transparent bar, with a
  brand fallback when there is none or it fails. The name and duration sit
  over its foot. The cover moves at half the scroll's speed (`scrollValue`,
  on the UI thread), and the name moves into the bar once the hero has
  scrolled away; a page can now set its bar title (`setHeaderTitle`).
- **Block cards with images.** Each block's exercise image
  (`exerciseImages`, `getImageUrl`; Workout Guide line art tinted) comes
  from the exercise catalogue, read with the routine.
  - Under QuickJS the page commits in 59 ms with both reads.
  - The bundle grew 0.6 MB with the Workout Guide's catalogue.
  - The iOS host grants `GET` on the two image CDNs.
- **Start protocol** with its play icon, and "Sequence · N blocks".
- **The owner's actions, as iOS does them.**
  - **Edit mode**, from the pencil: the bar shows Cancel and Done, and Cancel
    replaces back with the swipe back off. Each block has a remove control,
    a swipe left also removes it, and a handle drags it to a new place. Done
    saves the sequence with `modifyToneTempoRoutine`.
  - **⋯** opens the system action sheet: Rename routine (a page sheet) and
    Delete Routine (confirmed in the system alert, then back to the profile,
    read again).
  - **Rename** keeps the web's rules (the name's minimum, no removing a
    description). It also checks the description's 40 to 600 characters
    before sending; the web leaves that to the server, which rejects it.
- **Share, for everyone.** The web's share content (now
  `app/routine-share.ts`, which `config.tsx` also uses) goes to the system
  share sheet. The Swift host presents it on NSH's host channel
  (`toneTempo.share`, granted in the app's `capabilities.host` and the host
  grant). Like the web, it records the share's session event and attaches
  the member's promotion code.
- **The music under every page.** The music disclosure moved from the
  training home to the app (`route-stack.tsx`), as on the web, where the
  page is the card. Pages hide it while editing (`setMusicHidden`), as the
  web hides its tray.

**Found:**
- **The fixture server keeps state.** It holds the profile's routines like
  a small server: modifications go through `fromModification`, deletes
  remove the routine, and the profile's list follows.
- **Host calls that wait on a person** must not time out: `host.call`
  rejects after 30 s by default, so the share uses `{ timeout: 0 }`.
- **Declaring capabilities in `nsh.json` makes NSH enforce them.** The
  headless app now grants its stub origin explicitly.

**Not ported:**
- Add or edit a block (the block editor).
- Auto-refine.
- Publish to Catalog (workout admins).
- Start: the training session itself.

**Verified:**
- `nsh test` at 28/28:
  - rename, including both validations;
  - edit mode: remove, drag, save;
  - a swipe removing a block, Cancel restoring the sequence, and the music
    hidden meanwhile;
  - delete from the profile and back;
  - share, with the host call's content and the session event.
- On the iOS simulator with `agent-device`: the hero and images, the system
  share sheet (dismissal answered `completed: false`), the action sheet, the
  rename sheet, and edit mode.
- Screenshots: `drive://workspace/nsh-stage-6/v10-*`, `v12-*`, against
  `web-routine-*`.

### 6f. Challenges

The member's challenges, after develop's (#1212): Challenges, a
challenge, Standings and Fuel, the profile's Challenges tab, and the
training home's Right now and sidebar group.

**What is shared with the web.** The web's challenge components mixed
wording with React. The renderer-neutral part is now
`app/challenges/challenge-wording.ts`; the web's components and the
native app both read it:

- the token's choices (`challengeEmblemSpec`: shape for difficulty,
  colour for zone, a day count or a glyph by name);
- the day grid's states (`attemptDays`);
- Today's to-dos (`todayChecklist`, `todayLockLine`);
- the card's state line (`challengeCardStatus`);
- `standingSummary` and `fuelSummary`, and the lines (`describeLock`,
  `describeClauseValue`, `describeStanding`, ...).

`challenge-presentation.tsx` keeps only the web's glyphs and badges.
`member-challenges.ts` (the reads and the snapshot) no longer imports
React: `useMemberChallenges` moved to `use-member-challenges.ts`. Web
behavior is unchanged; the stories and tests read the same values.

**The route host** (`route-host/challenge-views.ts`) runs the web's
`loadMemberChallenges` and `loadProfileChallenges` on the route tree's own
API implementations. It turns the snapshot into plain views: browse, a
challenge, standings for a period, Fuel, the training home's, and the
profile tab's. Its actions are the web's: a report check-in, water, join
and leave. Each page reads its challenges again after a change, as the
web's do.

**The screens:**
- **Challenges** (large title, the Base above it):
  - Today: a card per every-day challenge with its to-dos, each with its
    sources and action. A report records the tap and the total updates.
    Photos and meals go to the Trainer chat, as on the web. Starting a
    session says it is not ported.
  - The member's points (opens Standings), theirs, open ones with a zone
    filter, and finished ones.
- **A challenge:** the token with its progress ring (the title moves into
  the bar), the goal and its rules, the day grid with its legend, earlier
  attempts, the ramp, Today's to-dos, or a total's progress bars. Join;
  Leave asks first.
- **Standings:** a segmented control for the period, the podium, the rest
  in order, and the member's line.
- **Fuel:** a tile per nutrient against its target, with its sources;
  water with +250 ml and +500 ml; the meals from chat and from Apple
  Health; the week.
- **The profile's Challenges tab:** the points line, active, finished and
  earlier attempts.
- **The training home:** a Right now card in the thread at the start of
  today, as on the web. It is compact (each challenge's token, day and
  how much is done, then Fuel today) and opens the pages.
- **The sidebar:** a Challenges group with the active challenges and
  their standing, Browse challenges and Standings, as on the web.

The token is the web's Emblem SVG (outlines, edge, stripes, shade, ring,
glyph, seal) drawn into an NSH `Image` as a `data:` URI. The count is NSH
text over it.

**Found:**
- **QuickJS rejects `Intl.DateTimeFormat()` called without `new`.** The
  specification allows it, and `ToneTempoLogicalDay.viewerTimeZone` used
  it. It now uses `new` (same result everywhere).
- **A thread row taller than the screen loses the chat's place.** With the
  full Today checklist inside the inverted chat list, a new message or the
  streamed reply landed off screen. A larger `estimatedItemSize` did not
  help. The Right now card is compact, and the full to-dos are on the
  challenge's page.
- **`aspect-square flex-1` cells in a row come out a few points tall.** The
  day grid sizes its cells from `windowSize()`.
- **The router sends each query value as JSON** (`period="week"`). The
  fixture server reads it that way.
- **The fixture server keeps the challenges.** It starts from the web
  stories' Base, the viewer's enrollments (folded by the real fold),
  check-ins, meals and standings. These are made Bradley's and moved to
  today, and each response passes its route's validator. Joining,
  leaving and checking in change its copy.

**Not ported:**
- Starting the session that counts (the training session is deferred).
- Sending a photo (the native app has no picker; the chat rejects
  uploads).
- The composer's check-in chips.
- Disputes and receipts in the conversation (challenge moments).
- Find a Base (next).

**Verified:**
- `nsh test` at 36/36. The eight new cases cover:
  - browse: Today, standing, yours, the zone filter, and a water tap's
    request and new total;
  - a challenge's grid and Today;
  - join, then leave after the confirmation;
  - standings for another period;
  - Fuel's water;
  - the profile tab;
  - Right now opening a challenge;
  - the sidebar's group.
- On the iOS simulator with `agent-device`: the training home's Right now,
  the sidebar's group, browse (a +250 ml tap updated 1.5 to 1.75 L), a
  challenge with its day grid, standings by period, Fuel, and the
  profile's tab. Join and leave were checked under `nsh test` only.
- Screenshots: `drive://workspace/nsh-stage-6/v14-*`, `v15-*`, `v16-*`,
  against `web-challenge*`, `web-challenges-*` and
  `web-profile-challenges-*`.

### 6g. develop's Health in chat; centred bar buttons

- **The merge.** develop (#1368) moved workouts recorded outside ToneTempo
  (Apple Health, chat) from the workout history into the conversation, and
  added a Health page. The descriptors carry the Health page and its
  routes; the native app shows it as not ported. The workout history's
  shared read (`feed-reads.ts`) reads the session recaps only, as the page
  now does, and the native history follows. `trainingHistoryDays` lists the
  outside workouts under their days, as develop's sidebar does, and the
  native sidebar reads the records for it.
- **Centred bar buttons.** The app's own views in the system bar sit about
  4 pt low in iOS 26's glass. The sidebar toggle and gym check-in are now
  UIKit's own bar buttons (`ios={{ headerLeftSymbol: 'sidebar.left' }}`,
  `headerRightSymbol: 'building.2'`), which press the app's views and read
  their labels. Measured on the simulator, both glyphs are now within 1 pt
  of the glass's centre. The profile's two buttons (settings, search) share
  one slot and stay the app's views.

### 6h. The conversation's cards

The training home now shows the web's timeline (`composeConversationTimeline`),
not just messages: each day's separator, messages with what they carry,
recaps and outside workouts as cards, challenge moments, training streaks,
and Right now at the start of today.

**What is shared with the web.** The renderer-neutral parts of the web's
cards moved out of their React files, and the web reads them from there with
the same results:

- `app/workout-recap-wording.ts`: a recap's title, context, outcome, image,
  route and series (from `workout-recap-card-container.tsx`);
- `app/workout-record-wording.ts`: an outside workout's source, best metrics
  across copies, banner, series, credit and described sets (from
  `workout-record-card-container.tsx`; its test moved with it);
- `app/health/health-compact.ts`: a Health view's headline
  (`compactHealthView`) and the readings and formats the detail views share
  (from `health-view.tsx`);
- `challenge-wording.ts`: challenge moments (`describeMoment`), judgements,
  corrections and a message's receipts (`messageReceipts`), used by
  `challenge-moment.tsx` and `challenge-receipt.tsx`;
- `lib/units-format.ts`: distance, pace and body-weight formatting. The
  Tauri locale loader and React hook stay in
  `lib/services/units-format-service.ts`.

**The route host** (`route-host/timeline-views.ts`) composes the timeline
from the chat session's sources. The session now reads them once for the
chat and the sidebar: the store, recaps, outside workouts and their credit,
the member's challenges (moments and receipts), and each Health card's 90
days. A timeline entry that reads the same keeps its object, so the list
redraws only what changed. It is not recomputed on each streamed delta.

**The cards** (`tonetempo-ui/timeline.tsx`):

- Workout cards for recaps and outside workouts: the banner (the activity's
  picture, the route, or the kind's icon), context and outcome or source
  and tier, the notes' first sentence, a metric grid, what the session did
  for each challenge, and what it counted toward.
- "See recap" and "See workout" open the full view in a page sheet: notes,
  metrics, a chart per metric with samples, the route, energy, credit and
  described exercises. A recap's session is read when it opens, as on the
  web.
- Under messages:
  - the member's photos (signed);
  - check-in and meal receipts, with "Ask your coach" on a decline (sends
    the dispute) and "Sent to your coach";
  - a suggested challenge (opens it) and a routine (opens it);
  - a workout to log;
  - the Health card, with its trend;
  - "View …" for a recap elsewhere;
  - voice notes' transcripts;
  - suggested exercises with "Create routine" (sends the request).
- Challenge moments and training streaks as quiet rows.

**Found:**
- **The fixture reply was dated three days earlier.** In the timeline it
  landed among older entries, off screen; the stream fixture now dates it
  now.
- **The inverted list keeps its place, not the newest, as tall cards
  arrive.** The timeline loads in parts. The training home goes to the
  newest entry when it changes (`scrollToIndex({ index: 0 })`).
  `scrollToEnd` goes to the oldest end of an inverted list.

**Not ported:** voice playback, saving a reported workout to Apple Health,
the exercise preview, the recap video, the workout replay's scrubber (6i
adds it), and the Trainer's social posts (the native app does not read
them).

**Verified:**
- `nsh test` at 38/38. Two new cases cover the receipts and a dispute's
  request, the Health card, the suggested challenge and exercises with
  "Create routine", the workout to log, a recap's full view, the outside
  workout's credit, a streak and a locked day.
- On the iOS simulator: the chat opens at the newest entry, and the cards,
  receipts, Health card, moments, streak and a workout's full view all
  render.
- Screenshots: `drive://workspace/nsh-stage-6/v17-*`, `v18-*`, `v18b-*`.

### 6i. Recap cards: the route, the notes, the numbers and the charts

The cards now carry what the web's `WorkoutRecap` shows:

- **A run's route on its card.** A distance recap's card reads its session,
  as the web's card does (`TimelineSources.session`; the chat session reads
  each once and redraws the entry when it lands). Without a picture, the
  route is the card's media: the web's trace (faint grid, the path glowing
  in the accent colour, drawn in over a second, a marker at the start),
  with the badges over it.
- **The Trainer's notes.** The card leads with the notes' first sentence
  under the title; the full view gives them in full under "Trainer's notes"
  ("No trainer notes for this session." for a training session without).
- **The numbers.** The metric grid is the web's `RecapMetricGrid`: Duration
  first, then each metric with its label, its value in the data face
  (Azeret Mono, `font-mono`, now registered from recordless.ui's files),
  its unit and its detail line ("max 162 bpm", "average pace"). Three
  across, a square for four. Each reading is in its metric's tone, with the
  theme's accents as the web's `DataText` uses them: heart rate in the error
  colour, calories in warning, distance in the secondary accent. Outside
  workouts already had these tones; recaps now have them too, in
  `app/workout-recap-wording.ts`, so the web's recaps show the same colours.
  Energy reads before : after, in success or warning, with its change.
- **The charts.** In the full view, each metric with samples carries its
  chart: NSH's `Plot` with an `Area` fading to transparent under a `Line`
  in the metric's tone, the web's `MetricChart`. The Canvas sparkline is
  gone; the Health card's trend is the same plot.
- **The workout replay** (the web's `WorkoutReplay`): play and pause, speed
  from 4× to 64×, a `Slider` scrubber, the time against the total, a tab
  per charted metric with the moment marked on its chart, and every reading
  in the grid following the moment (its replay detail, "Pace timeline",
  under it). The route's marker moves with it.

**Fixtures.** The fixture server now answers a recap's session: training
and distance sessions with heart rate, calories, distance and pace samples
across the workout, and a route for each run. Every fixture recap wore the
watch, distance recaps have a pace and training recaps a gym.

**Found:** Azeret Mono's static files all name their family
`Azeret Mono Thin` (they come from the variable font). NSH registers them
under that name and tells the weights apart, so `font-mono` names it.

**Verified:**
- `nsh test` at 38/38. The conversation case now checks a run's route on
  its card, the full notes, a metric's chart, and that the replay plays
  (the time moves on from 0:00 against the 32:00 total). It reads the run
  card's heart rate, calories and distance colours and checks them against
  the theme's error, warning and secondary accent. The typeface case checks
  the data face.
- On the iOS simulator: a run's card with its route and the numbers, the
  full view's notes, charts and replay playing.
- Screenshots: `drive://workspace/nsh-stage-6/v19-*`, `v20-*`, `v21-*`.

### 6j. Finding a Base or Trainer, and switching Trainers

The native app finds Bases and Trainers as the web does
(`app/trainer-discovery.tsx`), and switches the conversation between the
member's Trainers.

**What is shared with the web.** `app/trainer-discovery-wording.ts` is the
renderer-neutral part of the web's discovery:
- what a failed request, selection or checkout says;
- what a Trainer preview offers (`trainerConnectionOffer`): a membership
  first, open the conversation, a pending request, or connect;
- the membership gate's wording and the plans offered.

The web's `use-base-relationship.ts`, `use-trainer-membership.ts`,
`trainer-discovery.tsx` and `trainer-membership.tsx` read it with the same
results. The one difference: the client's `Forbidden` on checkout now says
so; the web said nothing.

**The Trainers' faces.** The web draws Trainers as Blobatars.
`@inkibra/recordless.ui/blobatar-image` is the same face as an SVG `data:`
URI, which NSH's `Image` shows, from `blobatar/uri`. The React adapter
shares its palette and expressions. The native face is still, because
Blobatar's idle motion is a stylesheet layer.

**The route host.** `route-host/trainer-discovery.ts` reads the real
routes through the transport: the directory and its search, a Base's code,
the Base and Trainer previews, the member's request for the Trainer, its
membership, and the request, cancel, select and checkout calls.

**Switching Trainers replaces the conversation.**
- A new chat session reads the active Trainer, the profile and that
  Trainer's thread.
- Its readers, the training home's chat and the chrome, follow to it
  (`followChatSession`), as the web makes its store again for the new
  Trainer instance.
- Switches run one at a time. One whose readers all left meanwhile stops
  its new session instead of keeping it.

**The sheet** (`route-host/discovery-sheet.tsx`, the system's page sheet).
Three stages, as the web's in-page panel:
- the directory: search, "Enter Base code", and a card per Base;
- a Base: its picture, what it is, its coaches and its Trainers;
- a Trainer: its example conversations (a chip for each), "About", and
  what it offers, pinned under it.

Back steps through them, and Done closes the sheet. Connecting to an open
Base's Trainer opens its conversation and closes the sheet.

**Where it opens.**
- The Trainer switcher and the sidebar's "Find a Base / Trainer".
- A pending request in the switcher opens its Trainer's preview.
- One of the member's Trainers switches the conversation to it.
- The Challenges page's "Find a Base", for a member without one.

**Checkout.** Membership checkout opens Stripe with `openUrl`; `nsh.json`
grants it for https only. Managing a subscription and updating a payment
open Stripe's billing portal (`host.openBillingPortal`, added with 6m).
Back in the app, the sheet reads the membership again when the app comes
to the foreground (`lifecycle`), and Check status reads it too, as the
web re-reads on focus.

**Fixtures.** `trainer-fixture-server.ts` keeps the member's requests,
Trainers and active Trainer. There are three Bases:
- Northstar Strength, which is open: Maya, the member's other Trainer, and
  Atlas, for subscribers, with two plans.
- Ocean Beach Run Club, which reviews requests: Kai, still pending.
- Summit Climbing Collective, which is open: Juno.

A request to an open Base is confirmed at once. Selecting a Trainer changes
the profile's active Trainer and the thread the server reads. A new
Trainer's thread starts with its introduction, since the fixtures do not
stream one. The Base's picture is the web's "Artwork unavailable"
fallback, since no fixture artwork is on the CDN.

**Found:**
- **The transport sends query values as JSON** (`query=%22ocean%22`). The
  fixture server decodes them as the real server does.
- **The conversation history's query has no Trainer instance.** The
  server reads the active Trainer's thread, so the fixture server does
  too.
- **NSH has no `status` accessibility role.** The web's status lines are
  plain text in the native app.

**Not ported:** the paywall when ToneTempo itself needs a subscription
first (the error says so), and opening discovery from a link's
`tt_destination`. (The billing portal came with 6m.)

**Verified:**
- `nsh test`: the switcher test now opens the sheet. Three new cases:
  - search, a Base, a Trainer's examples and About, and a membership with
    checkout opening Stripe;
  - a pending request cancelled and asked for again;
  - a Base code, connecting to Juno and her introduction in the chat, then
    back to Troy.
- On the iOS simulator:
  - the switcher with Maya and Kai's pending request;
  - the directory, Northstar and its Trainers' faces;
  - Maya's examples, and Atlas's plans;
  - Kai pending, then cancelled;
  - connecting to Juno, which opens her conversation;
  - the switcher with Juno checked.

  Screenshots: `drive://workspace/nsh-stage-6/v22-*`, `v23-*`, `v26-*`
  and `v27-*`.
- **Duplicate names for the simulator driver.** agent-device finds a
  button whose label repeats its text twice (NSH's container and the
  button). The sheet's buttons take their name from their text.

### 6k. The block editor

The routine page's edit mode now edits blocks, as the web's
(`app/routine.tsx` with `app/routine-block-editing.tsx`).

**What is shared with the web.** `app/routine-block-draft.ts` holds:
- the block kinds;
- a new block of a kind for an exercise;
- a new set's, interval's and rest's defaults;
- which exercises a kind takes;
- the limits the editor keeps its numbers to, from the routine type's
  own bounds (`ToneTempoRoutineType`'s constants, which its Typia tags
  use).

The web's block editing reads the kinds, new blocks, defaults, exercise
categories and the entry cap from it, with the same results.
`recordless.ui`'s `RoutineBlockEditor` keeps its own copies of the
field limits; they are the same numbers.

**The routine as a draft.** The host's `editRoutine` keeps the routine's
blocks as a draft (`route-host/routine-editing.ts`). Blocks are removed,
moved, added and edited, and Done saves them together
(`modifyToneTempoRoutine`), as the web's sequence edit mode does. It
replaces `saveRoutineSequence`, which saved block ids only.

**The editor** (`route-host/block-editor-sheet.tsx`, the system's page
sheet):
- A new block: its kind, then an exercise of the kind's category (a search,
  and the equipment the member turns off or on), then its fields.
- An existing block, pressed in edit mode, opens at its fields.
- The fields of each kind, as `recordless.ui`'s `RoutineBlockEditor`:
  - the name and comments;
  - a reps block's sets: reps (NSH's `NumberInput`) and rest;
  - a timed-reps block's sets: time limit, rep goal and rest;
  - a timed block's intervals: duration and rest;
  - a drop set's maximum rounds;
  - a break's duration and kind.
- Durations step by 15 seconds and show as m:ss. Sets and intervals are
  added, removed, and moved up and down. Rows keep their place by id
  (`Each`), so a field keeps its focus while the member types.
- A circuit says it is not supported, as the web's does.

**Differences:**
- The equipment starts all on. The web starts from the member's active
  gym's equipment, which the native app does not read yet.
- Sets move with up and down buttons, not by dragging.

**Verified:**
- `nsh test`: two new cases, alongside the two edit-sequence cases (which
  still pass):
  - a new reps block: its kind, Push Ups found by name with the kettlebell
    exercises turned off, a second set and rest after the first, saved as
    `[10 reps, 30 s rest], [10 reps]`;
  - a break of 45 s for preparation, and the first block renamed, saved
    together.
- On the iOS simulator: `drive://workspace/nsh-stage-6/v28-*`.

### 6l. Notifications and the profile's people

The profile's lists and notifications, as the web profile's
(`app/profile/index.tsx`): Followers and Following (`ProfileDirectory`),
Follow requests and Search profiles (`ProfileDiscovery`), and
Notifications.

**What is shared with the web.** `app/profile/social-wording.ts` holds:
- a person's name in a list;
- what a notification says its actor did;
- a failed social action's message.

The web reads it too.

**A web fix.** The web's Notifications sheet showed each activity's id.
It now says who did what ("Maya Chen started following you"), as the
native app does.

**The host** reads the social routes:
- `GetFollowers` and `GetFollowing`;
- `GetFollowRequests`, with `AcceptFollowRequest` and
  `RejectFollowRequest`;
- `SearchSocialProfiles`, from two characters, as the web's search;
- `GetActivityStream` and `MarkActivitiesRead`.

Ids read there carry their types into the changes. An accepted request
reads the member's profile again, so its counts follow.

**The sheet** (`route-host/people-sheet.tsx`, the system's page sheet,
one at a time):
- The profile's Followers and Following stats open the lists.
- The owner has a Follow requests row; each request has Accept and Reject.
- The profile's search button searches profiles.
- The owner's bell opens Notifications:
  - each is the actor's initials, who did what, and when, with an unread
    dot;
  - the unread ones are marked read once they show, and the bell's count
    goes;
  - Load more pages, as the web's.
- A person opens their profile (`/u/:handle`). A follow notification opens
  its actor; a like or a comment would open the post, which says it is not
  in the app yet.

**Not ported:** opening a person who has no handle, since the native host
reads profiles by handle, and the post a like or a comment is about.

**Verified:**
- `nsh test`, three new cases:
  - the followers and following lists, a person opening their profile;
  - a follow request accepted, and a search from its second character;
  - the notifications' sentences, the unread ones marked read and the
    badge cleared, and a like's post said to be not in the app.
- On the iOS simulator: `drive://workspace/nsh-stage-6/v29-*`.

### 6m. Settings details

Settings' rows now open the web settings page's sheets
(`app/settings.tsx`).

**What is shared with the web.** `app/settings-wording.ts` holds:
- the communication preferences: defaults filled in, older keys read;
- the rows, and the profile privacy choices;
- the workout plan's days, times, cap, empty plan and wording ("Rest
  day", "2 workouts");
- the support links;
- what the subscription card says.

The web's settings page reads it, with the same results. Its planner,
`recordless.ui`'s `AvailabilityPlanner`, owns its own rules: a day with a
time asks for one workout at least, and no more than its times or the
cap. The native editor follows the same rules from the shared module
(`workoutPlanDayMinimum`, `workoutPlanDayLimit`, `setWorkoutPlanTarget`).

**The host** reads and saves through the routes the web's page uses
(`GetSocialProfile`, `UpdateSocialProfile`, `getToneTempoProfile`,
`updateToneTempoProfile`, `getActive`,
`clearToneTempoUserAIConversationMessages`, `checkSubscriptionStatus`,
`createBillingPortalSession`):
- Each sheet reads when it opens and saves as a whole.
- Resetting the chat starts the conversation again (the chat session is
  replaced, as switching Trainers does).
- The workout plan is a small editor on the shared rules: a day's target
  stays within its times and the cap of 3.

**The sheets** (`route-host/settings-sheets.tsx`, the system's page
sheet):
- **Profile & Privacy:** profile visibility and default post audience.
  The row's value follows a save.
- **Communication preferences:** each social activity's push and email,
  and the Trainer's push and email.
- **Trainer & Chat:**
  - the current Trainer;
  - Open Base / Trainer connections, which opens the discovery sheet;
  - the training memories, each forgotten when pressed.
- **Reset chat history:** confirmed in the system's alert.
- **Workout plan notifications:** each day's times and how many workouts,
  with the weekly target.
- **Support resources:** help, terms and privacy, in the browser.
- **The subscription row:** its title and line from the shared wording.
  Manage opens Stripe's billing portal, or the App Store's subscriptions
  for an Apple subscription, in the browser.

**Found:**
- **The fixture responder took the first matching pattern.** So
  `/profiles/search` was answered as `/profiles/:profileId` once Settings'
  `GetSocialProfile` joined the fixtures. It now tries literal paths
  first, as a router does.
- **A sheet may save only what it read.** After a failed or unfinished
  read, the privacy and communication sheets showed defaults, and Save
  would have sent them over the stored settings. Save now waits for a
  read that succeeded and for a change, as the web's guards do.
- **An NSH component's top-level conditional runs once.** Props are
  getters, but a component body runs once, so `return cond ? a : b`
  never follows `cond`. The error line is a conditional inside JSX,
  which follows it.

**Not ported, and why:**
- Sign in with Apple and Permissions need the iOS host's own sign-in and
  permission sheets.
- Sign out and Delete account end the session, and the native app has no
  sign-in to return to yet.
- Subscribing goes through the paywall, which is not in the native app.

**Verified:**
- `nsh test`, four new cases:
  - privacy chosen and saved (the row shows it), and communication
    preferences saved whole (stored values kept, changes sent);
  - a memory forgotten, chat reset after the alert, the workout plan's
    one-workout minimum and save, the billing portal and the terms
    opened;
  - a failed read: both sheets show it, Save stays off, nothing is sent;
  - Reset chat history from Settings starts the open conversation again
    (its thread is read again).
- On the iOS simulator: `drive://workspace/nsh-stage-6/v30-*`.

### 6n. Signing in, the account and permissions

The native app now starts from its own session instead of a launch
argument.

**What is shared with the web.** `app/account-wording.ts` holds the iOS
welcome screen's words (`showcaseWording`), Sign in with Apple's refusals
(`appleFailureMessage`, moved from the Tauri app), the Settings card that
links Apple, and what deleting the account does
(`deleteAccountDescription`: the grace period's end, and the subscription's
sentence). `lib/permissions/permission-wording.ts` holds each permission's
purpose, the guidance before iOS asks (location asks twice), and where to
turn a refused one on. The web's welcome screen, settings page and
permissions sheet, and the Tauri app, read them with the same results.

**The session** (`route-host/app-session.tsx`, shared by the headless host
and the iOS app):
- With a stored token the routes show; without one, the welcome screen
  (`route-host/sign-in.tsx`).
- **Get started** opens ToneTempo's web sign-in (`/tonetempo-auth-start`)
  in the system's authentication session; its callback's token is confirmed
  by reading the session, then kept.
- **Sign in with Apple** shows the system's sheet; the host makes the nonce
  and Apple signs its hash. `SignInWithApple` answers with the session, or
  asks for the name Apple did not share, then finishes with it.
- A token the server rotates is kept (`onAuthToken`); Sign out, the menu's
  Logout and a deleted account return to the welcome screen (`onSignOut`).

**The iOS host** (`native/tonetempo-apple/Sources/AccountServices.swift`),
over NSH's host channel, each answer validated by Typia where it enters the
app (`native-services.schemas.ts`):
- `toneTempo.session`: the token in the Keychain;
- `toneTempo.webAuth`: `ASWebAuthenticationSession`;
- `toneTempo.appleSignIn`: `ASAuthorizationAppleIDProvider` (the app gains
  the Sign in with Apple entitlement);
- `toneTempo.permissions`: location (While Using, then Always), Health (the
  shared `HealthSyncCoordinator`), notifications and the microphone, and the
  app's page in iOS Settings.

**Settings** links Apple, signs out, and deletes the account after the
system's alert (`scheduleAccountDeletion`); Permissions opens a sheet of
the four, each turned on through the shared guidance and then iOS.

### 6o. The paywall

`app/paywall-wording.ts` holds the paywall's words and errors, read by the
web's paywall, its checkout hook and the Tauri app's App Store purchase.
The native paywall (`route-host/paywall-sheet.tsx`) offers:
- **Start Free Trial:** Stripe checkout in the browser; back in the app,
  the subscription is read again until it is active, as the web's does on
  focus;
- **Subscribe with Apple** and **Restore purchase:** StoreKit 2 in the host
  (`toneTempo.storeKit`), then `createAppleSubscription`.

It opens from Settings' subscription row and from a chat reply the
subscription does not cover (with the Trainer's name). A subscription-only
Trainer's membership opens that Trainer's preview instead, as on the web.
The App Store product is `ToneTempoAppStoreProductId` in Info.plist; the
simulator has no App Store account, so the purchase there stops at "not
available".

### 6p. Posts

`app/feed/post-wording.ts` holds a post's actions, labels, failures and
share link (`postShareContent`), read by the web timeline's posts and the
native post sheet. `@inkibra/recordless.social-api/media-urls` gives a
post's media URLs without the package's React components (importing the
package root had pulled them into the QuickJS bundle).

The post sheet (`route-host/post-sheet.tsx`, logic in `post-logic.ts`)
shows the video with the system's controls, the author, caption, tags and
link, then likes, comments, save and share (the system's share sheet, then
`RecordPostShare`), the comments newest first and a composer; a view is
recorded when the video plays. It opens from the profile's posts, from
posts in the conversation (the followed members' feed, now in the native
timeline as on the web) and from a notification about a post.

### 6q. Save to Health

A reported workout's card (`app/reported-workout-wording.ts`, shared with
the web) saves it to Apple Health on this device (`toneTempo.health`, the
Tauri plugin's `HealthSyncCoordinator`, idempotent per report), then records
it (`recordReportedWorkout`). A failed record retries only the record. Its
button says Saving…, Saved to Health or Try again; a workout recorded on
any device shows as saved.

### 6r. A recap's video

`app/feed/recap-video-wording.ts` holds the recap card's video action,
each stage's title, the photo groups, the audiences and the failures, read
by the web's recap card and composer. The native recap video sheet
(`route-host/recap-video-sheet.tsx`, logic in `recap-video-logic.ts`):
1. this workout's photos first, then the member's; chosen in order, more
   added from the phone (NSH's picker, then `UploadLibraryImage`);
2. the render (`startToneTempoSessionRecapRender`), followed on its status
   stream (queued, writing, rendering);
3. the video, with a caption, tags and audience, posted (`CreatePost`) and
   attached to the recap;
4. View post opens it in the post sheet.

The web's voice retrospective before the video is not in the native app.

### 6s. The music workspace

`lib/music-nav/music-wording.ts` holds a collection's and a track's view,
what a collection that does not start says, and the tray's labels, read by
the web's training home. The native workspace
(`route-host/music-workspace.tsx`) reads the library through the web's
renderer-neutral music store when the tray first opens: collections
searched by title, artist or description, and a collection's tracks. The
native app has no player, so Load Collection opens the paywall without a
subscription and otherwise says playback is unavailable, as the store
answers without a player.

**Found:**
- **Random fixtures could draw a visitor's session**, which the profile's
  owner check and Settings depend on. The generator now draws a signed-in
  member, with no Apple ID linked.
- **Fixture times crossed midnight**: today's walk at 11:00 sorted to the
  bottom of the thread when the fixtures were made earlier in the day. It
  is never later than now.
- **A stage's body reads its view after the stage moves on.** A sheet whose
  body is made again per stage must track the stage first; a child keeps
  the latest view of its own kind.
- **A labelled view hides its controls on iOS.** An NSH `View` with an
  `accessibilityLabel` becomes one accessibility element, so the photo
  buttons, a post's actions and the name field under a labelled group were
  unreachable (agent-device could not see them either). Groups now label
  their heading text instead.
- **A sheet over a sheet.** Presenting one page sheet while another
  dismisses shows neither on iOS; the recap video and a notification's post
  open over the sheet they come from.

**Fixed after an independent review:**
- the recap video sheet's Try again follows its live state, and a status
  stream that ends without a verdict is unavailable for 3 s, then observed
  again (the web's probe);
- a sign-in that succeeded but could not be checked keeps its token, as its
  message says; routes that cannot start, and a session the server ends,
  return to the welcome screen;
- Delete account holds from the first press; the paywall says checkout
  opened only when it did, and stops waiting once closed;
- the share sheet's answer and Health's workout id are validated by Typia
  (the id as the record's UUID), and a failed share says so;
- a post opened with no signed-in member has no member, not an empty id.

**Limits on the simulator:**
- Sign in with Apple and Link Apple need an Apple Account signed in to the
  simulator: iOS shows its own "Sign in to your Apple Account" alert.
- StoreKit has no product without an App Store account: Subscribe with
  Apple says the subscription is not available.
- Health's authorization sheet runs out of process and takes no synthesized
  taps, so Save to Health and the Health permission were verified in
  `nsh test` only.

**Verified:**
- `nsh test`, sixteen new cases: welcome and Get started; a cancelled and a
  refused web sign-in; Apple with and without a name; a refused Apple
  sign-in; Sign out; Delete account; Link Apple; Permissions; the paywall
  (checkout and back, App Store purchase and restore, a chat reply); Save to
  Health with a record retry; a profile post and a followed member's post; a
  recap's video end to end, and its retry and dropped stream; the music
  workspace. 67 cases pass.
- On the iOS simulator: `drive://workspace/nsh-stage-6/v32-*` and later.

### 6t. An exercise's details

A suggested exercise in the conversation opens its details in a page sheet,
after the web's exercise sheet: why the Trainer chose it (the citation's
reason), its demonstration pictures, the illustrations' credit with its
links (`ExerciseArtworkCredit`'s words), its description and its
instructions as Markdown (`route-host/exercise-sheet.tsx`).

### 6u. Edit profile

`app/profile/profile-edit.ts` holds the form's words, the draft a profile
starts from and the save (`saveProfileDraft`): the name and handle on the
session only when they changed, the bio and location trimmed (empty is
absent), then the profile read again. The web's Edit profile saves through
it. The native sheet (`route-host/profile-edit-sheet.tsx`) changes the cover
and portrait from the phone's photos (uploaded at once), edits the four
fields and saves; a failed save says why and keeps the draft. The native
profile header now shows the member's cover and portrait.

### 6v. Create routine

`app/routine-creation-wording.ts` holds the web's `RoutineCreation` words,
the name's length limit and its check. The native sheet creates the routine
(`createToneTempoRoutine`), opens it, and the profile's Routines tab lists it
(its cached read is stale).

### 6w. Gym check-in

`app/current-gym-logic.ts` holds what the web's `useCurrentGym` and
`CurrentGymSheet` read, decide and say: the check-in with the Base gyms it
can be at, nearest first once the device's location is known, who is there
and the equipment review, changing gyms (the check-in before ended first),
a QR payload's location, and every message. The web's hook and sheet read
it with the same results. The native sheet (`route-host/current-gym-sheet.tsx`,
session in `current-gym-session.ts`) opens from the training home's gym
button: the current gym, presence, a QR payload, the member's private gyms
(choosing one ends the Base check-in) and the Base gyms. The phone's
location is a new op of the host's permissions service
(`toneTempo.permissions` `currentLocation`, Core Location's
`requestLocation`), validated by Typia.

### 6x. Voice notes

`lib/voice-source.ts` is how the web finds a voice note's audio (a URL, a
public or signed request, a recap's audio, or the transcript spoken in the
Trainer's voice), moved out of the React hook, which reads it. The native
app plays a note with an invisible NSH `Video` (AVPlayer plays audio):
play, stop, its seconds, and a failure under the note
(`route-host/voice-player.tsx`). The simulator's fixture server speaks the
text it is given with macOS `say`.

### 6y. A routine's training session

Start on a routine opens `/training/:routineId`, which renders in the
training home's outlet, as on the web. The session runs on the web's own
machinery (`route-host/training-run-logic.ts`): the
`TrainingSessionController` with the default announcement, completion and
session-event services and the in-page workout clock. Its words come from
`app/training-session-wording.ts` (the web page reads it too) and the
active exercise's readout from `@inkibra/recordless.ui/active-workout-readout`,
which `ActiveExercise` now reads.
1. Prep: the routine, its equipment to check off, its blocks, and the
   energy before (confirmed first); Start workout opens the paywall without
   a subscription.
2. Active: the exercise's picture, its set, target and time, the workout's
   clock, play/pause, log or complete, skip, the coach's last line and the
   blocks; Quit asks first, as the web's close does.
3. The check-in after (energy), then the workout is saved and its recap
   named.

The coach speaks through the app's player (`coachVoice`, the controller's
`TrainingSessionPlaybackController`, over silence). Not in the native
session yet: the voice check-ins before and after, and music. Editing the
sequence and rest photos came after (6aa), the Watch's heart rate after that
(6ab).

**Found:**
- **A view read at the top of a function child remakes everything under
  it.** The session notifies on every clock tick and slider step, and the
  voice player on every progress event: read whole, the slider was replaced
  mid-drag, the exercise's picture remade each second and the audio player
  remade every 250 ms. Each screen now tracks only what decides its shape
  (the stage, the note's audio) and reads stable parts (`computed` with a
  content equality) inside the expressions that show them.
- **Typia's `url` format refuses loopback addresses**, so a spoken-audio
  locator pointing at the simulator's fixture server (`127.0.0.1`) failed
  validation. The server announces `tonetempo-fixtures.local` for
  127.0.0.1 over Bonjour (`dns-sd -P`) while it runs; iOS loads a `.local`
  host over HTTP under the app's existing local-networking exception, and
  the app's network capability names it.

**Fixed after an independent review:**
- leaving a running session quits it before letting it go (its events
  sent), and a session cannot start after its screen is gone; a failed
  start returns to prep, where Start tries again;
- the check-in after a workout that counts has no way out but Finish;
- services take API results through the web's
  `requireRecordlessTempoApiResult` (now in the React-free
  `app/recordless-api-result.ts`), so a domain error reaches them as the
  web's do;
- a Base check-in being changed shows as ended before the next one starts,
  on the web as before, and presence is off again once a check-in ends;
- the location service is main-actor isolated (its pending readings are
  never touched concurrently).

**Verified:** `nsh test`: an exercise's details; Edit profile, saved and
failed; Create routine; gym check-in (nearest first, checked in with who is
there, a refused QR payload, the private gym); a voice note played, stopped
and failed; a session started, paused, logged and quit; a session that
counts, checked in after and saved; the coach speaking and stopped.
- On the iOS simulator (`drive://workspace/nsh-stage-6/v38*`): a voice note
  spoken and played to its end (its seconds shown); the gym sheet with the
  phone's location (Northstar Oakland 0.3 mi away first), checked in with
  who is there; the profile with Edit profile; Create routine opening the
  new routine; a session's prep, started, the exercise running with the
  coach's voice, Complete moving it on, and the music hidden meanwhile. The
  exercise sheet was verified in `nsh test` only (the simulator's chat
  flings past the message).

### 6z. Feedback on the profile, the composer and the gym sheet

**The profile.** The owner's actions sit across from their name, round
icons: Notifications (with the unread count), Edit profile and Settings.
The bar keeps one action, Search, as UIKit's own symbol, so it is centred
in the system's glass (two app views in the bar were not). Follow requests
are no longer a row of their own: they are the first section of
Notifications, accepted or rejected there. Create routine is the first row
of the Routines tab. A post's tile shows its poster (the post's cover, as
the web's media grid), its views and a lock over the bottom.

**The composer** is one row, as the web's `InputMessage`: the photo button,
the draft (one line, growing to four), the send button. Photos from the
phone (at most four, as the web's) wait above it, each removable, and are
uploaded with the message (`uploadChatPhoto`, the conversation store's own
photo path); a photo alone can be sent.

**The gym sheet.** The QR payload field is gone. "Check in at your gym"
offers Scan the gym's QR code (a new host service, `toneTempo.scanCode`:
VisionKit's data scanner, answered `scanned`, `cancelled` or `unavailable`,
validated by Typia) and a code field. `gymCodeMatch` (in
`app/current-gym-logic.ts`) reads a code as a gym's QR payload or a Base's
code: a Base with one gym checks in there, one with several shows only its
gyms to choose from. Base gyms show their Base's picture (its artwork).
The simulator has no camera: Scan says to enter the code instead.

**Second pass.**
- Post tiles are 3:4, three a row, as the web's media grid (`portrait`)
  and Instagram's profile.
- The Sessions tab shows each recap as the conversation's workout card (a
  training recap's picture, a run's route, the numbers, the notes), as the
  web's tab shows `WorkoutRecapCardContainer`; See recap opens the same
  full view as the conversation (charts and the workout replay). The tab
  reads its recaps when it first opens, as the web's (the profile's eager
  reads are three), and a run's session for its route.
- Routines are a grid of cards with their covers (`backgroundImage`), as
  the web's catalog grid; Create routine is the first card.
- The gym's code field and its action are one: Scan while the field is
  empty, Use code once a code is typed, enabled from three characters
  (`GYM_CODE_MIN_LENGTH`); return tries the code too.

### 6aa. The session's sequence, rest photos, the font and gym pictures

**The sequence before starting.** As on the web, the prep's sequence is a
draft for this workout only: blocks reordered by their handle, edited in
the block editor (6k), removed (a swipe or the remove control), and
"Restore original sequence" while it differs; with none left it says "No
blocks left for this workout." and Start is off. The session starts from
the draft; the routine is not changed. The routine page's editor is now a
draft (`createRoutineDraft`) that the page saves (`createRoutineEditor`) and
the session keeps; the prep shows each block as the routine page does,
summed up with the web's `trainingBlockSummary`. The two strings moved into
`app/training-session-wording.ts`, which the web page reads.

**Rest photos.** During a rest the session offers a photo, as the web's
`CaptureAction`: a camera button in a ring of the rest left, the count
beside it, fading from 14 to 5 seconds left and then gone (its look is
`@inkibra/recordless.ui/rest-capture`, which `CaptureAction` now reads). A
photo is taken with the system camera, the person in it cut out on the
phone, uploaded to the member's social library with its cutout and matte,
and its id kept on the session (`setSocialLibraryImageIds`), so the saved
workout carries it. Its failures are said at the control: no camera,
camera access off, a capture or an upload that failed (the messages and
upload error moved from the React hook to `lib/session-photo-capture.ts`).
The camera is a new host service, `toneTempo.camera`
(`SessionPhotoCamera.swift`), built from the Tauri plugins' own Swift:

- the camera plugin's `NativeCameraCapture`, `TempAssetWriter`,
  `NativeSurfaceGate` and `CameraPermissions`;
- the vision plugin's `VisionCore` `SubjectSegmenter`.

All of these are Tauri-free. The host channel carries JSON, so the photo
and cutout travel as base64. The photo is scaled to 2048 pixels on its
longer side, and segmented at that size, so the matte measures the uploaded
image. Typia validates the answer, and the matte is the social API's own
type (`native-services.schemas.ts`).

On the simulator (iOS 26.1), the control shows during a rest and dims as
the rest runs out. It opens the system camera, which on the simulator shows
a preview but takes no picture, and Dismiss answers `cancelled`
([contact sheet](drive://workspace/nsh-stage-6/6aa-sheet3.png)). A photo, its
cutout and the upload are proven headless: the test plays the camera, then
reads the multipart upload (image, cutout, matte) and the saved session's
library id. Capturing with a real camera and the person cutout (the
simulator ships no person model) are unverified until a device run.

A block's summary now says "1 round", not "1 rounds" (`trainingBlockSummary`,
on the web too).

**Correction on Tauri reuse.** The camera and vision plugins were thought to
be Tauri-coupled throughout. Only their plugin classes are, as with the
fitness plugin's Health code. The plugins' Swift now compiled into the
native app:
- Health sync (fitness plugin);
- the camera's capture and JPEG writing (camera plugin);
- the person's cutout (vision plugin);
- AlarmKit's shared code.

**The font.** The interface face did not show because `recordless.ui` is
marked side-effect free: a bare `import './fonts'` of its WOFF2 files was
dropped from the release bundle, so the family never registered. The app
now uses the faces (`brandFonts()`, logged at start), which keeps them.
The weights are still separate families (decision 4).

**Gym pictures.** The fixtures' Northstar Strength has the picture uploaded
for the web stories' Base (on the public CDN), so the directory, the Base
page and the gym sheet show it; the sheet's picture is labelled with the
Base's name. The app's network grant now allows the CDN's public social
images (`/social-api-media/images/public/`), where Base pictures live; without
it they stayed grey on the simulator.

### 6ab. The Apple Watch, shared with the Tauri app

The user chose to share the Watch code rather than port it. The phone's side
of the Watch workout moved out of the Tauri fitness plugin's
`FitnessPlugin.swift` (2,051 lines, Tauri throughout) into
`recordless.tauri-plugin-fitness/ios/Sources/WatchWorkoutLink.swift`, which
has no Tauri dependency. It holds the session (start, pause, resume, end, the
prep handshake), its metrics, the phone's published state, and the wearer's
commands with their adjudication.

How each app adapts it:
- **Answers:** a command answers through a small `WatchReply` protocol; Tauri's
  `Invoke` conforms to it in the plugin.
- **Metrics** go to the sink `startWorkout` is given (the plugin's `Channel`).
- **The wearer's commands** go to `onWatchCommandRequested` (the plugin's
  `trigger`).
- **The plugin** keeps permissions, Mindful Minutes, Health sync, locale and
  the workout clock, and forwards its Watch commands to the core.
- **Checks:** the plugin typechecks against Tauri's iOS API, and its protocol
  regression test (which digests the request contract from source) passes
  against the new file unchanged.
- **Health types:** the Health types ToneTempo asks for in one sheet are the
  core's too (`healthShareTypes`, `healthReadTypes`).

The NSH host compiles the same file. `WatchWorkoutService.swift` answers
`toneTempo.watch` (`status`, `prepare`, `start`, `pause`, `resume`, `end`,
`setPhoneState`, `acknowledge`). It sends metrics and the wearer's commands as
host events, and replaces Stage 5's logging-only `WatchLink.swift`, so there is
one session delegate. The host's Health permission now asks for the same types
as the Tauri app's sheet. Before, it asked only for Health sync's, so workouts
and heart rate were never granted.

TypeScript, renderer-neutral, read by both the web and the native session:

| Module | What moved there | Read by |
|---|---|---|
| `lib/fitness-prep-connection.ts` | The three-stage prep handshake, the prep's heart-rate state and the watch's consent | `useFitnessPrepConnection` |
| `lib/watch-command-bridge.ts` | Publishing the session to the watch, the 20-second heartbeat, routing the wearer's commands | `useWatchCommandBridge` (the Tauri plugin is its port) |
| `lib/session-heart-rate.ts` | The workout's reading | `useSessionHeartRate` |
| `@inkibra/recordless.ui/heart-rate-status` | The monitor's words | `HeartRateMonitor` |

The consent guidance, the Health action's words and the training workout's
config are shared too (`watchConsentGuidance`, `healthAccess`,
`TRAINING_WORKOUT_CONFIG`). The hooks' existing tests pass on the moved logic
(17).

The native session (`route-host/watch-logic.ts`, `training-run-logic.ts`):
- **Prep:**
  - shows the watch's monitor ("Searching for device…", "Ready to track", or
    "Fitness tracker not found" with Retry);
  - offers Set up Health access while the phone has none;
  - shows the watch's own Health guidance when it is off;
  - publishes the session to the watch (prepped, eligible once the energy is
    confirmed).
- **Start:** tracks with the watch when it was seen ready.
- **During the workout:** shows the heart rate. The wearer's start, pause,
  resume, end, complete and skip run the session's own actions and are
  acknowledged.
- **Validation:** every answer and event is checked by Typia in the plugin's
  own types.
- **Mindful Minutes** are saved through the host too (6ac).

**On the simulator** (our own iPhone 17 and Apple Watch Series 11 pair,
watchOS 26.1, [contact sheet](drive://workspace/nsh-stage-6/6ab-watch.png)):
- **Prep handshake:** after Set up Health access (HealthKit's sheet, Turn On
  All), the app woke the companion app, prepared it and showed Ready to track.
  Meanwhile the watch read the phone's published state ("Almost there —
  Finish setup on iPhone").
- **Heart rate:** started from the phone, the watch ran the workout and its
  heart rate reached the session (57 bpm, metrics every 2.5 s with sequence
  numbers).
- **Consent:** before Health was granted, the watch said its Health access
  was off and the prep showed the same guidance.

**Not verified on the simulator:**
- **The wearer's taps on the watch.** agent-device cannot drive a watchOS
  simulator; a headless test plays the host for every command.
- **Pause and end reaching the watch.** The watch had become unreachable (its
  app in the background), so the pause was refused. The end went out
  best-effort and timed out, and the phone cleared its own workout.

**Found (shared protocol, both apps):** an end that cannot reach the watch
leaves it recording. The watch's published "running" state is re-adopted by
the phone ("Re-adopting live watch workout … phone was empty"). Only the
watch's orphan check ends it, after its production interval of 30 minutes.
Fixed in 6ac.

### 6ac. A durable end, and Mindful Minutes

**The end reaches the watch.** When the immediate end fails (the watch
unreachable, or no reply in time), `WatchWorkoutLink` also queues it with
`transferUserInfo`. WatchConnectivity keeps that until the watch app next
runs, and the watch app now ends the workout it names from it
(`didReceiveUserInfo`, the same `handleEndWorkout`). A late or repeated
delivery changes nothing, because the end must name the active workout. Until
the watch reports that workout ended or failed, the phone does not re-adopt
the watch's stale "running" state, which would restart its heartbeat and keep
the workout alive. This is shared by both apps, so the Tauri app gets it too.

On the simulator pair, to force the unreachable case:
1. Started a workout, then froze the watch app's process (`kill -STOP`).
2. Discarded the workout on the phone. Its immediate end timed out, it queued
   the durable end ("Queued a durable end for watch workout …"), and it
   refused the watch's stale "running" state ("its queued end is pending").
3. Thawed the process: the watch ended the workout ("Workout complete",
   [contact sheet](drive://workspace/nsh-stage-6/6ac-durable-end.png)).

The watch app's `print` output doesn't reach the system log, so the run can't
show whether the queued end or WatchConnectivity's late delivery of the
original message ended it. Either way, the workout no longer runs to the
30-minute orphan check.

**Mindful Minutes.** The plugin's save moved into Tauri-free
`MindfulMinutes.swift`; the plugin's `saveMindfulSession` calls it, and the
NSH host answers `toneTempo.mindful` with it. The native session's finished
breathing is saved there, exactly as the web's (the controller's
`recordMindfulProgress`): a headless test runs 30 seconds of breathing and
sees one 30-second save. It is not checked on a device.

### 6ad. The distance session (GPS)

The native app now records walks, runs, jogs, hikes and rides
(`/distance/:activityType`), after the web's session page and on its machinery:
the `DistanceSessionController` with the default announcement, completion and
session-event services and the in-app workout clock
(`route-host/distance-run-logic.ts`, `screens/DistanceSession.tsx`).

What it shows and does:
- **Prep:**
  - the phone's GPS ("Acquiring GPS…" until a fix, "GPS signal locked", or
    "Location access required" with the action that asks for it);
  - the Apple Watch, as in a training session;
  - the goal (free, distance, time, calories, which needs the watch, or
    pace) and its target with − and +;
  - push or leisure;
  - the energy before; Start needs a GPS fix.
- **Active:**
  - pace, distance and time, the goal's progress and the heart rate;
  - "GPS signal lost — pace and distance paused" after the adaptive timeout
    without a fix;
  - pause, and Quit, which asks first.
- **End:** a run that counts gets the effort check-in and is saved; one that
  doesn't is discarded.
- **Watch:** the session is published to the watch as a distance context
  (distance, elapsed time, its source), and the wearer's start, pause, resume
  and end run the session's own actions.
- **Entry:** the training home's Right now offers Outside (Run, Jog, Walk,
  Hike), as the web's home does.

Moved out of the web's page and components (React-free), with the same
results:
- **`app/distance-session-logic.ts`:** the goals, motivations and targets,
  the goal the session is created with, the speed and pace shown, the goal's
  readout, the location line, the GPS signal-lost timeout and the Outside
  modes.
- **`@inkibra/recordless.ui/distance-workout-readout`:** the active readout's
  words; `DistanceWorkout` reads it.
- **`lib/geo-location-reading.ts`:** Core Location's units as the session's
  (mph, feet). The Tauri app's geolocation controller reads it too.

**The GPS on iOS** is a new host service, `toneTempo.location`
(`LocationService.swift`):
- ops `current` and `watch`/`stop`;
- best accuracy and the fitness activity type;
- background updates while a run is recorded;
- each reading sent in Core Location's units and validated by Typia where it
  enters.

It replaces Stage 4's location component and the Stage 4 demo distance page,
which the shipped app no longer maps. The Tauri geolocation plugin is a
single Tauri-coupled file, so there was no Swift to share; its unit
conversion is shared instead.

**The fixtures** gained the distance completion: a validated response,
answered for the session saved and named for its activity ("Outdoor Run").

**The session screens' shared parts** moved into `tonetempo-ui/session.tsx`
(the energy slider, classes, stage views) and `tonetempo-ui/heart-rate.tsx`
(`WatchPrepCard`). A page can now drop its leading bar item altogether
(`left: null`): a workout's check-in had shown an empty glass circle there.

**Tests:** two headless tests.
1. Outside, then the run:
   - the prep locks the GPS; calories are off without the watch;
   - a distance goal of 3.2 mi, leisure;
   - five minutes of readings at 3 m/s are recorded, and the signal-lost
     notice comes and goes;
   - the check-in, then the save, checked in the POST: activity, mode,
     target, distance, energy;
   - the GPS stops with the run.
2. Location access asked from the prep.

**On the simulator** (the iPhone with its paired watch, a simulated loop in
Golden Gate Park at 3 m/s, `simctl location start`;
[contact sheet](drive://workspace/nsh-stage-6/6ad-distance.png)):
- the prep locked the GPS, and the watch was ready to track;
- the run read 0.08 km after 26 seconds and 0.92 km after 5:09, at a pace of
  5:33 min/km, with the watch's heart rate (117 and 131 bpm);
- Quit led to Finish workout, the check-in and the save (`POST …/distance-sessions`
  200);
- the GPS watch started and stopped with the run.

**Not in the native distance session yet:**
- the coach's announcements, which the controller starts from music song
  changes (music is not ported);
- the voice check-ins.

The route map and session photos came in 6ae.

### 6ae. The route map, run photos, a catalog routine and the Health page

**The route map.** The web's distance page asks the Tauri map display plugin
for a MapKit map under the page. The native app makes the map a native
component instead: `toneTempo.routeMap` (`RouteMapComponent.swift`, an
`MKMapView` that NSH lays out like any view). It keeps the plugin's choices:
dark, muted, landmarks only, following the member. On top, it draws the route
so far in the accent colour. The page gives it the area around the last point
(`distanceMapRegion` in `app/distance-session-logic.ts`, which the web's page
reads too) and the route, thinned to 400 points. Without the host component,
in a headless test, it is an empty view.

**Run photos.** The camera action the web shows over an active run
(recordless.ui `FloatingAction`, ported to `tonetempo-ui/floating-action.tsx`):
- bottom-start, the accent fill, the count on it;
- a failure said beside it, at the control;
- the page scrolls clear of it.

A photo goes through the training session's camera and upload: the person
cut out, uploaded with its matte, and its library id kept on the saved
distance session. Both sessions now share `createSessionPhotos`
(`route-host/session-photo-logic.ts`).

**A catalog routine** (`/catalog/routines/:id`): the catalog entry's routine,
shown as a routine page the member does not own, with Share and Start.
Nothing in the app links there; links from outside the app do. The admin
publishing tools (targeting rules, unpublish) stay on the web.

**The Health page** (`/health`, from the Health menu item):
- the web's sections (Today, Training, Body and trends) and cards over the
  member's 90 days; a view with nothing to show is left out;
- each card opens its full view in a page sheet, for 7 days, 4 weeks or
  3 months.

The full views are those of the web, from `app/health/health-view.tsx`:
- readiness against the member's normal;
- sleep stages and the week against 7 hours;
- today's rings and the Move week;
- training load's weeks against the WHO's 150 minutes, and 13 weeks of
  training days;
- workout effort's zones and each workout's heart rate along them;
- body and trends charts.

`route-host/health-views.ts` makes them plain data from the web's owners
(`health-compact.ts`, `ToneTempoHealthView`). `tonetempo-ui/health.tsx` draws
them as recordless.ui does: `StatCard` with `ChangeIndicator` and `Sparkline`,
`MetricChart`, `DistributionBar`, `BulletChart`, `GoalRings`,
`CapacityZones` and `ActivityCalendar`.

Three pieces of chart logic were inside React components, so they became
React-free modules. The web components read them, with the same results:
- `@inkibra/recordless.ui/bullet-measure`: a row's bands, positions, status
  and spoken summary;
- `@inkibra/recordless.ui/activity-calendar-days`: week columns and levels;
- `@inkibra/recordless.ui/change-reading`: a change's direction and whether
  it helps.

The chat's Health card is now the same `StatCard`. The theme gains the
tertiary accent (REM sleep's tone).

**Two app maps were one.** The iOS app and the test app each kept their own
map of ported pages, so a page could pass every headless test and still show
"not ported" on the phone (the Health page did, first). Both now read
`route-host/ported-screens.ts`.

**Tests:** headless:
- the run's map and a photo (counted, uploaded, its id saved on the run);
- a catalog routine (read from the catalog, not editable, Share and Start);
- the Health page (one 90-day read, the sections, readiness and sleep for
  4 weeks, training load's bullets and calendar);
- the menu's Health item.

**On the simulator:**
- **The run** ([map and camera](drive://workspace/nsh-stage-6/v65.png)):
  - MapKit under the readout follows the member, with the route drawn
    behind the dot;
  - the camera action opens the system camera.

  The simulator's camera has no picture to take, so the photo's upload is
  proven by the headless test.
- **The Health page** ([cards](drive://workspace/nsh-stage-6/v66a.png),
  [full views](drive://workspace/nsh-stage-6/v66b.png)) renders as the web's
  story: readiness against the member's normal for 7 days and 4 weeks, sleep
  stages and the week, the rings and the Move week.
- **The catalog routine** ([page](drive://workspace/nsh-stage-6/v66c.png))
  opens with Start and Share.

### 6af. Onboarding

A member whose profile is not yet onboarded now starts in onboarding, as the
web's shell redirects there (the host's first page reads the profile). The
native flow is the web's page (`app/onboarding.tsx`), step for step
(`route-host/onboarding-logic.ts`, `screens/Onboarding.tsx`):
1. **The Trainer.** Without a first-party Trainer, the member chooses one of
   ToneTempo's (`listFirstPartyTrainerOptions`, `selectTrainer`). The
   Trainer's introduction then heads the page, and its name the header.
2. **The details,** a stage at a time, each saved to the onboarding context
   and the profile before the next:
   - goals, sex, birthday, height, weight and body fat (which may be "I
     don't know");
   - how familiar exercise feels;
   - how active a usual week is.

   Answered details are listed with Edit, which asks that question again.
3. **The gym,** from the header's gym button or the page:
   - a saved gym;
   - or a new one: its kind (with that kind's default equipment), then its
     name and equipment by category;
   - or later.
4. **The week:** each day's time slots and how many workouts (up to three,
   no more than the slots chosen), with the weekly target; or later.
5. **Permissions:** location, Apple Health and notifications, each optional,
   each explained before the system's request.
6. Then onboarding is complete, and the training home replaces it.

**One module for both apps.** The questions, what a saved answer says, the
stage after each, the profile fields the answers give, the permissions, the
time slots and the words moved from the web's page into the React-free
`app/onboarding-flow.ts`. The web page reads it, with the same results (its
tests pass unchanged). `app/gym-options.ts` names its icons instead of
importing them, and the web maps the names to lucide's (`app/gym-type-icons.ts`).

**The native parts** follow recordless.ui's (`tonetempo-ui/onboarding.tsx`):
- **AskUserQuestions:** one question at a time, "Question 2 of 6". A single
  choice moves on as it is picked. Several choices, a number (a slider, the
  value as the question formats it, exact entry) and a date (a calendar with
  month and year views) continue with Continue. Skip and Back are there.
- **GymTypeSelector** and **EquipmentSelector** in the gym sheet.
- **AvailabilityPlanner** in the schedule sheet.

The web's guided voice setup for the gym waits for the native voice work; the
equipment is chosen by hand.

**The fixtures:**
- the profile is onboarded, so every other page opens as before;
- the onboarding routes are added, with ToneTempo's three Trainers;
- the trainer fixture server lets any first-party Trainer be chosen, as the
  real server does (it had only switched among the member's own);
- the simulator's fixture server takes `ONBOARDING=1`: a profile at the start
  that each save moves on.

**Tests:** two headless tests.
1. The whole flow from `/training`:
   - the gate, the Trainer, six details, the two levels;
   - the gym later, Monday mornings once, location granted;
   - then the training home;
   - each save checked: its stage and its fields.
2. An answered detail edited, then a new home gym (its kind, name and
   equipment) saved as the active gym.

**On the simulator** (`ONBOARDING=1`):
- [the Trainer and the questions](drive://workspace/nsh-stage-6/v67a.png);
- [the birthday, height and the gym](drive://workspace/nsh-stage-6/v68a.png);
- [the week](drive://workspace/nsh-stage-6/v68b.png);
- [the permissions](drive://workspace/nsh-stage-6/v69.png), then
  [the end](drive://workspace/nsh-stage-6/v69b.png): the system's location
  prompt, "Location connected", and the training home.

Each save moved the profile on, from `onboarding-start` to `complete`.

Two fixes came from the device:
- the calendar and the number controls needed their own classes (NSH's are
  unstyled);
- the question was drawn again on every answer, which rebuilt the slider as
  it moved; it is now drawn again only when another question is asked.

A body fat of 93.9% turned out to be the fixture profile's drawn value, out
of the question's range, which every number answer is now held to.

### 6ag. No ToneTempo music; the tray; the workout in the app

**No ToneTempo music in the native app (decided November 10).** The native
app plays none; the web keeps its music. The coach talks over the member's
own music, as the Tauri app does when no ToneTempo music plays (#1361):
- the playback plugin's `VoiceClipPlayer` is now Tauri-free (a completion
  callback instead of an `Invoke`), and the native app compiles the same
  file;
- the native app answers `toneTempo.voice` with it
  (`CoachVoiceService.swift`; `play`, `stop`, `environment`). Each
  announcement takes the audio session with `.mixWithOthers`,
  `.duckOthers` and `.interruptSpokenAudioAndMixWithOthers` for its length
  only, then gives it back with `notifyOthersOnDeactivation`: music ducks,
  a podcast pauses and resumes;
- the coach's `CoachVoice` and `DistanceCoachVoice` are
  `route-host/coach-voice-logic.ts`, its answers validated where they
  enter. An NSH `Video` could not do this: its `audioSession` is only
  `default`, `playback` or `mixWithOthers`, with no ducking;
- the prep says what the member will hear (`sessionAudioNote`, moved from
  the web's two session pages into `app/training-session-wording.ts`):
  "Your music is playing: Troy talks over it…", or "No music".

The music tray, the music library and their test are gone from the native
app. Dropping ToneTempo's music everywhere is a separate, later change.

**The tray under every page** (`tonetempo-ui/undertray.tsx`, the former
music tray, after recordless.ui's `SurfaceDisclosure`) holds what the app
gives it:
- **Outside a workout: the exercise catalogue.** A dock peeks beneath the
  page ("Exercises · 864 movements"). Opened, it shows every exercise, read
  once on first opening:
  - searched by name, muscle or equipment;
  - listed by body target (`bodyTargetLabels`, new in
    `type-exercise.ts`);
  - each row with its picture, muscles and equipment.

  A row opens the exercise's details. The list is NSH's virtualized
  `Command`, the native counterpart of the web's Command Menu.
- **During a workout: the workout,** while its page is not showing:
  - the dock: the clock, the exercise now, the heart rate;
  - opened, two pages side by side (`Carousel`). The live readouts come
    first: `tonetempo-ui/metric-readout.tsx`, the native counterpart of
    #1406's `MetricReadout`, with Pause and Open workout. Then the blocks,
    or the map on a run.

**The workout is the app's** (`route-host/live-workout.ts`):
- a session page claims the workout for its routine or activity: the one
  running, or a new one;
- back leaves the page while the workout runs on (the clock, the Watch, the
  coach, the GPS). Quit moves to the right of the bar; the check-in after
  still has no way out but Finish;
- a workout that never started goes with its page;
- a page for another routine while one runs leads back to it.

**The blocks still to come can change mid-workout:**
- the session controller gained `replaceUpcomingBlocks` (on
  `ToneTempoTrainingSessionUtil.replaceUpcomingBlocks`, with
  `UpcomingBlocksFailure`). It changes the session's `nextBlocks`, and its
  `routine` to the blocks done, the one under way and the new ones, since
  a finished block is found there by id. The block under way carries on;
- Edit opens the draft in the prep's sequence editor, now shared
  (`route-host/sequence-editor.tsx`): removed, moved, edited or added.
  Done applies it, Cancel keeps what was;
- on the session page the editor takes the list's place. From the tray it
  opens in a page sheet, since the tray's pages are swiped sideways.

**Tests:**
- two controller tests: the edit applied; and refused for the block under
  way, a repeated block, or no session;
- four headless NSH tests:
  1. the coach played through `toneTempo.voice`, with the prep's note;
  2. the catalogue: read once, searched, a row's details;
  3. the tray hidden while editing;
  4. the workout left, paused from the tray, one block removed
     mid-workout, then opened again, the same workout with the change.

**On the simulator,** with the Watch pair:
- [the catalogue, searched, a row's details](drive://workspace/nsh-stage-6/v70-sheet1.png);
- [the prep's note, the workout, the page left, the tray live](drive://workspace/nsh-stage-6/v70-sheet3.png):
  the coach's starting announcement played through `toneTempo.voice` and
  finished in 3.7 s, then the next one began;
- [the tray's blocks and the edit sheet](drive://workspace/nsh-stage-6/v70-sheet4.png);
- [a block removed two blocks in, applied, the page, then quit](drive://workspace/nsh-stage-6/v71-sheet.png).

The member's own music was not playing on the simulator (`environment`
answered `otherAudioPlaying: false`): the ducking itself is the Tauri app's
player, unchanged, and is unverified here.

**Fixes from the device:**
- with the tray open, its grip stays below the status bar (`safeArea`),
  and the page fades rather than peeking above it;
- a closed tray drops its contents, so screen readers no longer reach a
  hidden list;
- the tray is made again only when the workout changes, not on every tick
  of its clock, which had thrown away an edit in progress.

**For NSH upstream:**
- `Command` has no `keyboardShouldPersistTaps`: while searching, the first
  tap on a result only closes the keyboard;
- `Video`'s `audioSession` has no ducking option.

### 6ah. Toward #1406: the scorecard's first round

[The scorecard](drive://workspace/nsh-stage-6/score/scorecard.md) set #1406's page stories beside the native app, screen by screen. [Its second round](drive://workspace/nsh-stage-6/score/scorecard-2.md) walked #1406's real pages instead of component specimens. Changes from the feedback:

**#1406 itself.** On a phone, the web's active training session drew its exercise card over Up next. `ActiveWorkout`'s card collapsed in a region with no fixed height. It is fixed in recordless.ui, with a functional story test that fails without the fix.

**Buttons.** `tonetempo-ui/button.tsx` is the native counterpart of #1406's `buttonVariants`:
- full pills;
- primary, secondary (the accent on a tint), tertiary and ghost;
- 40, 36 and 44 pt, as the web's on a touch screen, with `hitSlop` making every target 44 pt.

Every screen's buttons use it.

**Brand.**
- The wordmark is set as `BrandWordmark` sets it: italic bold, −0.043em tracking, 0.085em between the words.
- The welcome screen stands on the ToneTempo logo where #1406 has its video.
- "See how it works" draws #1406's five pages with native parts. Their words and samples are shared (`app/showcase-highlights-wording.ts`, which the web's `ShowcaseHighlights` now reads).
- iOS's launch screen and the app's starting screen show the logo, as #1406's `LaunchScreen` does.

**The tray** shows only while a workout runs. It is a raised surface (the card colour, a hairline border, a shadow) that comes in from the bottom, with its grip along its top edge. The exercise catalogue tray is gone.

**Training home:** a black composer. Its bar is now opaque, so iOS's scroll-edge effect keeps the thread from reading through it. A fade drawn by the page could not sit above the native list.

**Routine:**
- chips for the duration and blocks;
- header actions centred in their glass;
- the catalog routine's cover runs under the header, as the routine's does.

**Challenges · Today:** the web's labels ("Photo", "Log meal", shared as `todayActionLabels`), compact secondary pills, and each to-do's progress beside its sources.

**Profile:** the sections as tabs with #1406's icons.

**Run:** Distance, Pace and Time as `MetricReadout`s, and the camera beside Pause rather than floating over the figures. The coach's card shows only with words or a voice.

**Not yet:** the session preps (#1406's hold to continue, its voice check-in "Before you start", Intensity as a segmented control), the zone on the session's heart rate, challenge detail's readouts and attempt grid, and Fuel's layout.

### 6ai. Toward #1406: sessions, challenges, Fuel

[The second full-page sheets](drive://workspace/nsh-stage-6/sheet3/index.md) set every page of both apps side by side, scrolled to its end. From the feedback on them:

**Session preps** follow #1406's `WorkoutPreparation`:
- "Ready to train" with the minutes and exercises as chips;
- heart rate, then the equipment as switch rows;
- **How are you feeling?** with #1406's `LevelSurvey`: the level, the word for it, a stepped Drained–Charged scale coloured by its tone, and Confirm, folding into one row with Change;
- the sequence;
- **hold to start**: after #1406's `HoldButton`, 1.2 s with the fill sweeping across; a tap does nothing; VoiceOver's activate confirms.

The run's prep has its GPS and heart-rate chips, Goal, and Intensity as a Push | Leisure segmented control.

**The voice check-in** ("Before you start") is in both preps:
- The front desk's call now lives in a framework-free module, `lib/front-desk-voice-call.ts`, with unit tests.
- #1406's `useFrontDeskVoice` binds it to React over the browser's WebRTC.
- The native app runs it over `toneTempo.realtimeVoice`, a Swift service carrying the same events on OpenAI's realtime WebSocket, with the audio kept on the phone:
  - the microphone, through voice processing;
  - the interviewer's voice, played as it arrives and dropped when the person speaks.
- An energy the model reports sets and confirms the survey, and the conversation is kept with the workout (`appendToneTempoSessionDebriefTurns`).

Verified headless, with a scripted trainer: microphone, token, briefing, report, hang-up, saved conversation, and the refused-microphone fallback. Verified on the simulator: the Swift service compiles and the card draws. A live call needs an OpenAI key, which the local fixture server does not have.

**Challenges** follow #1406's order: points, Today, Yours, Open, Finished.

**A challenge's page** follows #1406's:
- the centred emblem with the Hard, points and joined chips;
- the short description, with the full goal behind **Details**;
- Day / Attempt / To go as readouts (To go counts days still to earn, as #1406 does);
- Today;
- the attempt in #1406's colours with its key (Earned, Spare used, Ahead) and the earlier attempts;
- a quiet Leave.

**Fuel** follows #1406's page: the targeted nutrient leads against its target, then the tone key, the other nutrients as tiles, water, and the week as bars. The meals are **one list**: chat meals, and Health meals the chat does not have. A meal only Apple Health has offers **Tell your trainer**, which opens the chat with the meal written for the member to send.

**NSH quirk:** NSH 0.4.0 draws a row of header buttons 4 pt below its glass capsule's centre (a lone button sits centred) and ignores the row's margins. The routine's row is moved up by those 4 pt. This is an upstream ask.

### 6aj. Toward #1406: the sessions under way, and the rest of the list

From the feedback on the complete set ([sheets](drive://workspace/nsh-stage-6/round5/)):
- **The training session under way** follows #1406's `ActiveWorkout`. recordless.ui's renderer-neutral `activeExerciseReadout` now owns the card's chip, set, time left and progress line, which both apps read.
- **The run under way** is #1406's one card.
- **The preps** have #1406's Apple Watch card and its chunkier energy meter. "Review Health access" sits under the check-in and opens the Permissions sheet.
- **Challenges** shows Yours and Open as #1406's rows (progress on the emblem's ring) and Finished as a grid.
- **Fuel** has no cards around protein, water or the week.
- **Communication** puts Push and Email in columns.
- **The workout plan** uses onboarding's day card, now shared.
- **Routine editing** edits a block on a tap: the row's swipe had taken the tap.
- **The block editor** is grouped, with Liquid Glass steppers (NSH's `glassEffect`). Its gap came from a capped multiline field laid out at its whole text's height.
- **NSH quirk:** NSH 0.4.0 draws every custom header item except a lone icon button 4 pt below its glass capsule's centre. `headerItemLift` compensates (upstream ask).

### 6ak. Session pages, swipe actions, a clearer block editor

- **Pages as the web's `Pager`.** The prep and the training under way use NSH's `Carousel`, with the page names as a segmented control on top: Check-in · Sequence, and Workout · Up next. The Workout page fills the screen.
- **The run under way** holds the screen, and its map fills the room above the figures.
- **Routine editing:** swiping a block reveals Edit and Delete, iOS's swipe actions.
- **The block editor:** a set's optional parts (rep goal, rest after) are rows that say what they do, with a switch and, once on, their value.

### 6al. On a real backend (PR #1216's preview, November 11)

The simulator app ran against the PR preview (`dev-spike-nsh-boundary-audit-quickjs-7f1100`)
instead of the fixture server. The fixture server stays for `nsh test` and the
repeatable walks.

- **How:** `--api=https://<preview>-tonetempo-com.inkibra.dev` chooses the
  API at launch (`native-host/app/App.tsx`), and the preview's host is granted
  in `native/tonetempo-apple/Resources/host-grants.json`. The session is
  minted with `recordless-cli auth impersonate`
  ([preview-session](../../../../skills/preview-session/SKILL.md)) and passed
  as `--auth-token`.
- **Accounts:** the preview's development seed.
  - `member@seed.example.invalid` has a routine, a gym and an ended session,
    and no subscription.
  - `entitled@seed.example.invalid` has an active subscription and no profile,
    so its walk started with onboarding.
- **Worked on the real backend:**
  - training home with the seeded conversation;
  - a routine, challenges and the standings card, Fuel, settings, a profile,
    and the distance prep;
  - finding a Base and connecting with Troy;
  - the paywall for the unsubscribed member;
  - onboarding (choosing Tommy, six questions, then gym, schedule and
    permissions later), with Tommy's generated welcome;
  - a chat turn that built a routine with "Create routine";
  - that routine trained for 5:20 and saved: its training session and recap
    are in the preview's database, and its recap is in the conversation.
- **The live voice check-in connected.** The preview minted a real realtime
  credential (`gpt-realtime-2.1`), and `toneTempo.realtimeVoice` reported
  `opened` 1.4 s after `open`. The card said "Go ahead" (live, listening),
  and ending the call closed it ("You're set").
  - A spoken turn was not exercised. The Mac's default audio input and output
    are an audio interface, so nothing reached the simulator's microphone.
    That still needs a person speaking, on a device or on a Mac whose
    microphone is the default input.
- **Fixed, found only on real data:**
  - **A saved workout's recap was missing** from an open conversation until a
    relaunch. The conversation read its recaps once, when it opened. Runs now
    report a saved workout (`onSaved`), and the open conversation reads its
    messages, recaps, workout records and challenges again
    (`readAfterWorkout`).
  - **Back to training left a back arrow**, because it replaced the session
    with a new training home on top of the routine. Leaving a session now
    starts the history again at the training home (`navigate(path, { reset })`).
  - **Fuel's tiles squeezed four into one row** ("Vegetable / s") when no
    challenge target lifted protein into the lead. They wrap in threes, as the
    web's three-column grid does.
  - **The Trainer menu's separator** sat above "Find a Base / Trainer" for a
    member with no Trainers. It now shows only between Trainers and the search.
  - The distance test covers the first two fixes, and fails without either.
- **Matches the web, so not changed:** today's "Right now" card sits at the
  start of the logical day (04:00), above a 5:28 AM welcome. A recap is named
  by the backend after the exercises actually done ("Bodyweight Squat
  Session" for a "10-Minute Lower-Body Session" left after the squats).

**Network and route cost** (iOS 26.1 simulator, QuickJS). The JavaScript route
work (match, context, loaders) stayed at 1 to 2 ms on every page. What a page
waits for is the backend:

| Page | Cold launch: reads / committed (ms) | Warm in-app: reads / committed (ms) |
| --- | --- | --- |
| Training home | 0 / 3 (the chat streams in) | 0 / 3 |
| Routine | 254 / 256 | 242 / 245 |
| Settings | 887 / 891 | |
| Profile | 1308 / 1315 | |
| Fuel | 1899 / 1904 | |
| Challenges | 2533 / 2540 | 1071 / 1074 |
| Distance prep | 0 / 3 | |

A warm request's first byte from the preview took:

| Request | First byte |
| --- | --- |
| `session` | 0.23 to 0.32 s |
| `session-recaps` | 0.35 to 0.41 s |
| `trainer-selection/active` | about 0.86 s |
| `billing/subscription-status` | 2.3 to 3.0 s |

Challenges is the web's own loader (`app/challenges/member-challenges.ts`):
six reads, then the Base's challenges, then the day rows, so three round trips
in sequence. The response to apply is less per-navigation network work (fewer
dependent rounds, or reusing what the open conversation has already read), not
Rust: QuickJS is not on this path.

- **The deploy:** the preview's first deploy failed on Cloudflare answering
  10007 ("This Worker does not exist") just after a new Worker's upload. The
  cells deploy now retries that as it retries 100146. The site-driver deploy
  hit the same lag, and a rerun passed.

### 6am. NSH 0.5.0; Bases everywhere; members' own gyms (November 11)

**NSH 0.5.0.** The app moved from 0.4.0 to 0.5.0, released the same day.

- **Crates:** crates.io's `=0.5.0` compile, so the embed crate no longer
  patches them to a release commit. They need Rust 1.97.
- **The app's directory:** 0.5's bundler ships only the files an app imports
  from inside its entry's directory, and refuses the rest. That covered about
  40 icons in `tonetempo-ui/icons` and the brand fonts in `recordless.ui`.
  - The app's directory is now the spike's `app/`. It holds the entries
    (`App.tsx` for the iOS app, `RouteHost.tsx` for the fixture-backed route
    host), the one `nsh.json`, the `tsconfig.json` that `nsh check` reads, the
    icons, and the theme and fonts that `generate-nsh-theme.ts` writes there
    (git-ignored).
  - Code stays where it was: only asset imports must be inside.
  - The tests moved into `app/` as well. `nsh test` bundles a test file as an
    app of its own directory, and registers the engine crate that the
    `nsh.json` there declares.
  - The `tsconfig.json` cannot sit at the spike's root: the Typia cache
    keys a schema file by its nearest project, and the spike's
    `*.schemas.ts` belong to the package's.
- **Headless tests:** 96 of 96 route-host tests and 2 of 2 native-host tests
  pass.
  - The theme is dark: the merged `nsh.json` carries the iOS app's
    `appearance`.
  - 0.5's test runner refuses a press whose point another view covers. It
    judged the tray's controls covered by the page card above them, which is
    translated off but keeps its frame. The faded page now takes no touches
    while the tray is open (`pointerEvents`), which is also right for the
    person using it.
  - One block-editor step now waits for its search field to show.
- **`nsh check`** is clean for the app's files. Errors remain in other
  packages' React files it follows imports into, as under 0.4.

**ToneTempo Global is the default Base.** Every Trainer instance belongs to a
Base, and ToneTempo's own Trainers (Troy, David and Tommy) are bound at Global.

- **The conversion:** Trainer instances are stored at version 3, where the
  binding is required. Version 2 rows go through the DAL's stored model
  upgrade (`models.nktttrainerinst.upgrade`, `trainer-instance-upgrade.ts`).
  - Reads already carry the persona's binding at Global.
  - The conversion, in the row's own transaction, gives the member an active
    Global membership, a confirmed connection to that Trainer, and Global as
    their selected Base when it is the Trainer they talk to.
  - An unbound instance of any other persona is rejected and stalls the
    upgrade for a person.
- **The deploy:** each deploy runs `db:upgrade`, which steps every declared
  upgrade to completion and fails the deploy on a stall. On the preview it
  converted 3 instances and completed. Production and staging had no
  unbound instance.

**Base links, codes and QR codes.**

- **The link:** a Base's link is `/tt/b/<code>` on the web and
  `nk-tonetempo://app/b/<code>` in the app. The code is the Base's slug.
  - Without an account, the link keeps the Base through sign-up, and
    onboarding offers that Base's Trainers first.
  - A signed-in member is shown the Base.
- **For coaches:** Base settings in the partner workspace show the link, its
  QR code (with a download) and the code. The workspace learns the app's
  address from its host (`memberAppUrl`).
- **Find a Base / Trainer** takes a code or any form of the link
  (`baseEntryCode`).
  - In the app it is the gym check-in's control: **Scan** reads the QR code,
    and turns into **Use code** once something is typed.
  - On the web it is a field with **Use code**.

**Members' own gyms.** Members create, edit and delete gyms outside any Base,
on the web and in the app, through the shared `app/private-gyms.ts`.

- A new gym becomes the current one. Deleting the current gym leaves the
  member at no gym: a profile's current gym is always one of its gyms.
- The Current Gym's private gyms have **Manage**, which turns a gym's row
  into its editor. Creating one uses onboarding's steps: its kind, then its
  equipment.
- The training home's gym button glows when the member is at no gym. It asks
  them to check in, or, when there is no gym to choose, to create one, which
  it opens directly.
  - On the web this is the shared `Button`'s new `attention` state: the
    accent and a breathing halo, which stays still under reduced motion.
  - In the app, the training home's bar slot normally holds UIKit's own
    `building.2` symbol, which takes the system tint and redraws nothing of
    the app's. While the button asks, the slot holds the app's own view
    instead: the icon in the accent on an accent pill, with NSH's `glow`
    motion, lifted 4 pt as the bar's other views are.

**The walk on the preview (NSH 0.5.0 build on the iOS 26.1 simulator, and the
web in headless Chromium).**

- **Web:**
  - Use code with a full Base link opened ToneTempo Global.
  - The member's Current Gym showed Manage, with the edit state.
  - Signed out, `/tt/b/tonetempo-global` showed the Base.
  - Base settings, signed in as the seed administrator, showed the link and
    the QR code.
  - The directory said "No Bases match your search" before its first answer.
    It now says "Loading Bases…" until the directory has answered.
- **iOS, as `member@seed.example.invalid`:** the member added "QA Hotel"
  (Hotel / Travel) from the Current Gym, edited it through Manage, deleted
  it, confirmed in the system alert, and was left at no gym. The button then
  asked, in the accent. Choosing Development Home again restored the member's
  original state and the plain symbol. A full Base link typed in Find a
  Base / Trainer opened Global.
- **Fixed on the way:**
  - **The sheet hand-off:** iOS presents one sheet at a time. The gym sheet
    opened while the Current Gym sheet was still going away, and never
    showed. It now waits for the Current Gym's `Dialog` `onClose`, or a page
    sheet's dismissal time where none comes (headless sends none when the
    app closes a dialog). Coming back works the same way.
  - **The bar item:** iOS draws a bar item once, so the prompt is now read
    in the header's own expression, which makes the item again when the
    prompt changes.
  - The iOS host's grants now include the status bar, which 0.5 asks for.

### 6an. Over the air: ToneTempo Dev and a channel per preview (November 12)

Each PR preview now publishes the NSH app as a signed package, and a second
shell, ToneTempo Dev, runs whichever channel it is pointed at.

- **Publishing:**
  - The preview deploy runs `deployments/02-inkibra-web/scripts/publish-nsh-ota.sh`
    (Pulumi step `publish-nsh-ota`, on when the stack has `nsh-ota` config,
    which only `dev.yaml` sets).
  - It downloads NSH 0.5.0 for Linux (checksum pinned), builds the app's logic
    and host-channel bundles, and runs `nsh publish` with the dev release key
    from SOPS.
  - It uploads to the tier's OTA host under `dist/nsh/`: the package
    (immutable, named by its hash), `latest.json` and `qr.svg` (short cache).
  - `latest.json` names the package, its sha256 and size, the build, and the
    preview's API origin, which the shell passes to the app as `--api`. One
    package serves any tier.
  - `nsh publish` builds the app's Rust crate to describe its native module,
    so the deploy job installs Rust 1.97.1 (the deploy image already has ALSA
    and pkg-config for the music engine). The package step takes about 2.5
    minutes with a cold cargo cache.
  - The PR comment gains a "ToneTempo Dev (NSH)" row and the QR code.
- **The shell** (`native/tonetempo-apple`, `DEV_SHELL=1`) has its own bundle
  id, App Group and `nk-tonetempo-dev:` scheme. Shaking opens the channel
  picker: built in, production, staging, recent channels, a scanned QR code or
  a pasted URL. Every channel has its own trust store, verified against the
  roots in `Resources/nsh-ota-roots.json`. Opening the QR code's link from
  the camera switches the channel.
- **Verified:**
  - On the simulator with a local OTA host: a dev-key package ran, and a
    package signed by an unknown root was refused, with Try again / Choose
    another / Built in.
  - From CI: run 43151644532 built, signed and published the package and
    commented on the PR. On the simulator, ToneTempo Dev opened the preview's
    channel link, downloaded that package (sha256 `072347480e3b…`, matching
    the manifest), verified it and ran it. The shell's last run reads
    "Preview spike-nsh-boundary-audit-quickjs-7f1100 ·
    10.2.0-preview-0e4a339…r43151644532a1 (build 1794458051)".
  - ToneTempo Dev is installed on a phone (device build, team signing). The
    phone scanning the PR's QR code is the remaining check.
- **Not done:** production and staging publish no package yet (no `nsh-ota`
  config). Whether a channel's trust store accepts a lower build after a
  higher one is untested; a store per channel keeps that from mattering when
  switching channels.

**Develop defects found on the way.** Merging develop brought #1499 (Typia
replaced by prepared JSON Schemas, and the tsrs toolchain). This branch is the
first preview to deploy it, and the merge surfaced four defects, fixed here
at their source:

- **The prepared runtime import.** Prepared modules imported the schema
  runtime by the preparing checkout's absolute path. CI prepares in a
  container (`/__w/core/core`) and builds on the runner, so every container
  build failed to resolve `schema-runtime/index.ts`. Develop's own staging
  release of #1499 failed the same way. Prepared modules now name the runtime
  by a placeholder that `readPreparedModule` resolves where they are read.
- **Records keyed by a union.** `Record<A | B, V>` has an index signature per
  key type, and the converter kept only the last one's key pattern.
  ToneTempo's profile session recaps response keys
  `signedTrainerNotesAudioRequests` by training or distance recap ID, so a page
  where a distance recap had Trainer's notes failed validation. The spike's
  scaled fixtures caught it. The key schemas now combine; a regression test
  is in `schema-prepare/prepare.test.ts`.
- **A checker that outlived the build.** The site type-check libraries macro
  opened its program on the process-wide tsrs API. A Bun macro's modules never
  see the process exit, so the checker outlived the `recordless.web-workers`
  build while holding its stdio, and the deploy's cells step waited for it
  until the job timed out (twice). `withVirtualProgram` opens a program on an
  API of its own and closes it after use.
- **`prepare:schemas` on macOS** read the checker's peak memory from `/proc`
  and failed after writing the cache; it now reads it only where `/proc`
  exists.

Still open, not fixed here:

- `bun test` leaves a tsrs checker running per test process. Bun's test
  runner skips the `exit` event that tsrs's own cleanup relies on, and the
  checker ignores SIGTERM.
- The random fixture generators (`fixtures-random.schemas.ts`) use
  `typia.createRandom`, which schema preparation refuses, so
  `generate-fixtures.ts` cannot run until they are ported. The generated
  fixtures still serve the tests.

### 6ao. The router owns the native app: levels, pages and queries (November 13)

The native app now runs on the router's own machinery end to end: the
router decides the navigation stack, draws pages through its page contract,
and pages read their data through its queries. The route host keeps the
actions and the native services.

- **Up and back, in the router** (`lib/levels.ts`, `lib/app-navigation`):
  - Two operations, as agreed. **Up** pops a level of the route tree: a
    `[PARENT]` replacement is pushed over its parent, a named outlet draws
    inside its parent, and a query string is page state, never a level.
    **Back** walks the location history and ignores the tree. The native back
    button and swipe mean up.
  - `matchLevels`, `upPath`, `fillPattern` and `chainPath` turn a match into
    levels (a deferred outlet is one level). Location sources keep their
    history (`previous()`, `back()`).
  - Navigation locks (`lock`, `NavigationLock`): a workout under way allows
    only `/training` and the workout's own path. Anything else says "Finish
    your workout first", and the destination opens once the workout's page
    leaves.
  - Fix: loaders on a `[PARENT]` replacement did not run (the
    `outletBranches` key); they do now, with a regression test.
- **The stack app and `RouterStack`** (`lib/stack-app.ts`, `router/nsh`):
  `createStackApp` gives `mount()`, `levels()`, push, pop, replace, up, back,
  lock, `reload` and `requireCapability`; navigation resolves at commit.
  `RouterStack` draws the shell once and a `NavStack` of levels. Each level's
  page is the web's page module (`default`, optional `skeleton`), given the
  router's page props (`params`, `ctx`, `getOutlet`, `navigate`, `up`,
  `back`, `capabilities`). The route host is a capability the shell's `main`
  outlet provides; pages get it with `capability()`.
- **The native route tree** (`app/native-route-tree.ts`) is the app's own,
  laid out for a stack: a challenge and its standings over Challenges, a
  routine over the chat (`/training/:routineId`) or over the profile it came
  from (`/u/:handle/routines/:id`), and a Base's pages over its home. Its
  pages, API routes, loaders, context and capabilities are the web tree's
  (`route-descriptors.ts`).
- **Bases** have a home (`/bases/:baseId`), with its challenges, Trainers,
  gyms and link page (a QR code drawn from the `qrcode` package, checked to
  decode on the simulator) over it. Base members, posts and schedule are not
  built: the partner members endpoint returns emails, posts have no Base
  scope, and a schedule has no type yet.
- **Pages read through the router's queries.** Every page that read through a
  route-host `readX` now reads through the shared query client:
  - Health, a Base's home, Trainers, gyms and link page, workout history, a
    routine and a catalog routine, a profile (its head, then its stats and
    routines), and settings (the session, and the privacy choices from the
    member's profile by id, as the web reads them) use `createQuery`
    definitions with the page's view in `reduce`, offered by the host as
    `RouteHost.queries`. A page reads one with `query(props.ctx, …)`.
  - The challenge pages (Challenges, a Base's challenges, a challenge,
    standings, Fuel) read the member's challenge snapshot, a loader whose
    requests depend on earlier answers (each enrollment's check-ins and
    days), which one `createQuery` cannot say. The router gained
    `observeRead` for it: the loader's requests go through the client
    (`fetchQuery`, each with its selection), and the read runs again when one
    of its selections is invalidated. `router/nsh`'s `observed()` shows any
    read observer as signals.
  - Actions invalidate instead of reloading: a routine saved, renamed,
    created or deleted invalidates the routine and the owner's profile
    routines; a check-in, water, a join or a leave invalidates the member's
    challenge reads. The pages showing them read again. The two
    `stack.reload()` calls after creating and deleting a routine, the
    route host's routine cache and the pages' hand-written re-reads are gone.
  - `QueryData` shows a page's read: its skeleton, then the page, or the
    failure state with Try again. With `follow` the page is made once and
    follows its value (a save keeps the scroll position and open sheets);
    `remakeOn` makes it again only when what it was made from changes (an
    edited profile, not a follow).
  - Two things learned: the cache is scoped per page (as `useQuery` on the
    web), so pages share entries only at the global scope (the profile's
    head reads there, so follow and the editor find it); and a page's query
    can use only the API routes its route declares.
- **Fixes on the way:** large-title pages (Fuel, Challenges, Standings) make
  their scroll view the page's root again, so iOS insets the title; on a
  phone, chat photos failed until ToneTempo Dev was reinstalled with current
  host grants (the installed app's `host-grants.json` was stale).
- **Verified:**
  - Route host `nsh test` 103/103, with new tests for: a page re-opened
    within its stale time reading from the cache; a routine renamed over the
    profile, the profile following on the tab it was on; a challenge joined
    over Challenges, the list beneath following. Native host 2/2, the
    router's NSH binding app 7/7, router 369/0.
  - On the simulator against this PR's preview (the seeded member): profile,
    Routines tab, a routine, renamed and the profile beneath showing the new
    name without being made again (then renamed back); Challenges (no open
    challenge at ToneTempo Global, so joining was not tried there), Fuel,
    Health, settings, a Base's home and gyms. Once in four tries, opening the
    Base's home from Challenges showed "This Base didn't load" with Try
    again (a failed request, not an error the API returned: checked right
    after, it answered both reads); the other three loaded.
- **Not done yet:** the sheets that read when they open (subscription, Apple
  link, privacy and communication) still call the host; Health import and
  resync, and a global challenge rotation in the seed, are still to come.

### 6ap. Apple Health in, the rest of the reads shared, Global's challenges (November 13)

- **Apple Health to ToneTempo, natively.** Before this, the native app only
  wrote reported workouts to Health; nothing read Health, so the Health page
  stayed empty. Now:
  - The iOS host's `toneTempo.health` answers the sync's reads through the
    Tauri fitness plugin's own `HealthSyncCoordinator` (already compiled into
    the app): access, anchored workout and food changes with their commits,
    and daily summaries. Each answer is validated as it enters
    (`native-services.schemas.ts`, in the plugin's types).
  - `route-host/health-sync-logic.ts` runs the web's shared steps
    (`lib/services/health-sync-service.ts`): workouts first (each delta
    stored before its anchor is committed), then daily readings (90 days the
    first time there are any, two weeks after), then food.
  - It runs when the app comes to the front (NSH's `lifecycle()`), when Health
    is allowed in onboarding, and from the Health page: Connect Apple Health
    (Health's sheet, then a full import) and Read Apple Health again. What it
    stores invalidates the Health page's, Fuel's and the challenges' reads.
  - On the simulator against the preview, the simulator's Health data (20,263
    steps) went through the sync to the preview's backend and back onto the
    Health page.
  - Not wired: background delivery (HealthKit waking the app when another app
    writes). It needs an event from the host to the app; foreground syncs
    cover it meanwhile.
- **The rest of the page data on the shared client.**
  - The profile's posts, unread notifications and challenges are a followed
    read: marking notifications read or posting a recap video invalidates
    them, so the badge clears without the page doing it by hand.
  - The training home's Right now and the sidebar's challenges follow (the
    sidebar only while it is open).
  - The profile's Sessions tab reads the shared session-recaps query; a saved
    workout invalidates workout history, the profile's stats and sessions,
    and Health.
  - The settings sheets read the member's social profile through the shared
    by-id read (the `/u/me` page's), and a privacy or communication save
    invalidates it; before, those saves left every cached copy stale.
  - The subscription is read through the web's
    `toneTempoSubscriptionStatusQuery`; a purchase invalidates it.
  - Left as reads when a sheet opens: people, notifications and search (paged
    lists), the Trainer's memories and the Apple link state.
- **ToneTempo Global's challenges rotate.** The development seed (run on every
  preview release) posts, for the month it runs in, the challenge builder's
  templates the catalog can count (`validateGoal`), unless they are up, and
  archives earlier months' seeded ones. A seed test runs it a month later:
  last month's are archived and this month's posted; the same month again
  posts nothing.
  - The first rotation on the preview posted "100 push-ups a day" with no
    exercises (the preview's catalog has no push-ups), and every client then
    rejected ToneTempo Global's whole list: Challenges did not load on the
    simulator. Reproduced headless by replaying the preview's responses into
    `nsh test`; the client's validator named the empty `exerciseIds`.
  - Fixed at the domain: `ToneTempoChallengeType.validateGoal` now reports an
    exercise clause with no exercises (the type already required one). The
    rotation posts only what it accepts and removes a seeded challenge a
    coach could not have posted, archived or not.
  - Then, on the simulator against the preview: Challenges listed 60 Hard,
    Run streak, Squat ladder and This month: 50 km; joining Run streak
    showed its Today (0 of 1.6 km), and back on Challenges it was the
    member's, read again without the page being made again.
- **Verified:** route host `nsh test` 104/104 (new: Health sync on opening and
  by hand, onboarding's Health starting the import, a challenge joined over
  Challenges), native host 2/2, router 369/0, binding 7/7, the seed's tests
  5/5, type checks clean; the iOS build and the simulator walk above.

### 6aq. Sheets as child routes; Health read by hand; the whole catalog (November 13)

- **A sheet is a child route.** Settings' six sheets are locations
  (`/settings/<sheet>`), pages in Settings' named `sheet` outlet, which
  Settings presents in the system's page sheet. This replaces "a sheet is
  page state" for sheets with their own data: each has a link, its declared
  API, a page query and a skeleton. Profile & Privacy and Communication read
  through page queries; Trainer & Chat and the workout plan are routes but
  still read as they open. The people sheet (notifications, followers) is
  next.
  - **Two router changes made it work.** The stack app kept a level "as it
    is" whenever its page was the same, so a page opening in a named outlet
    of the level shown never reached the host: such a level is now shown
    again at the commit (its key unchanged). And the NSH binding drew a
    level's page again on every update; a page now stays while its own
    identity holds (page, params, query, loader data) and its outlets draw
    in place. Pages get `outletFilled(name)` (a sheet's `open`) and an
    outlet can keep its last page (`retain`).
  - **Transitions, frame by frame on the simulator:** opening is as a native
    sheet should be: it slides up over Settings, which stays where it was
    and dims, with the sheet's content already drawn (its query shares the
    profile Settings read). Closing from a button (Cancel, Save, Done)
    slides the sheet away **empty**: NSH's `Dialog` removes its children the
    moment `open` is false. That is how every sheet in the app already
    closed, not something routes introduced; it is an NSH ask (below). A
    swipe down is the system's own dismissal.
  - Opened by link (`/settings/communication`), Settings is the one level
    and the sheet is over it; closed, the location is `/settings`.
- **Apple Health, read by hand.** On a phone the workout anchor was committed
  while its reads came back empty, so re-reads only looked for newer
  workouts. The Health page's button now asks for access (Health shows its
  sheet once), forgets the anchors and reads the 90 days again (the server
  upserts by HealthKit id), says what it read, and the page follows its data
  in place. On the simulator, with an app Health had never been asked about
  and 20 workouts in Health (seeded with the fitness plugin's harness): the
  sheet, then "Read from Apple Health: 20 workouts, 90 days of readings",
  and 20 records on the preview.
- **Previews have the whole exercise catalog.** The development seed brings
  the database in line with the bundled `exercises.json` (864, with their
  pictures), as the CLI's `sync-catalog` does; its reader moved to
  `tempo-api/lib/exercise-catalog-file`. ToneTempo Global's challenges are
  built from the stored catalog, so all six builder templates are posted.
- **Smaller:** the sidebar's Challenges group is there before the member's
  challenges are read; the conversation loads behind a chat-shaped skeleton.
- **Verified:** router 370/0 (a level's named outlet filling and emptying),
  the binding's app 8/8 (a page keeps its state while its outlet changes),
  route host `nsh test` with the settings tests unchanged and a new one (a
  sheet opened by link), the seed's tests 6/6, type checks clean.

### 6ar. Voice, alarms, widgets, the Watch, and getting started in the conversation (November 13–14)

- **Native voice.** Dictation (`toneTempo.microphone`) and the front desk's
  voice check-in over the control socket (`@inkibra/recordless.voice-sdk/live-voice-socket`,
  `toneTempo.voiceCall`), before and now after a workout (the check-out),
  and the recap composer's spoken take (`startToneTempoRetrospectiveDebrief`).
  Both conversations go with the workout's completion (`preDebriefId`,
  `postDebriefId`). Dictation was tried on the phone by the user.
- **Alarms.** The Trainer's alarms on the phone through AlarmKit
  (`toneTempo.alarms`, `alarm-sync-logic.ts`), with the member's own time
  zone and ToneTempo's Live Activity look.
- **Widgets and Live Activities from Voltra's own React renderer**, in a
  bundle of its own (`voltra-widgets.bundle.js`, `build.ts --layouts`; the
  logic bundle keeps its no-React gate), carried to the Voltra plugin's
  Swift (`toneTempo.voltra`). Seen on the simulator: the Home Screen widget's
  state, a run's Live Activity started, updated, ended, its timer in the
  Dynamic Island.
- **The Watch never holds a workout.** A 3-second grace, then the workout
  starts on the phone and the start sent to the Watch finishes in the
  background (it joins when it answers; Retry tries again). A calorie goal
  still waits for it. Workouts count from two minutes.
- **Exercise illustrations are the exercise's own pictures**, copied to the
  media bucket and listed in `images` (`imageCredit` carries the CC BY-SA
  credit); no client ships the Workout Guide (about 540 KB per bundle).
- **The header is where the member trains** ("Pick location"): their own
  recent gyms, Other locations (the Find a Base page with their gyms across
  the top), Create new, Scan to check in (named when the phone is at a Base
  gym). Base gyms are scanned, never picked. Trainer and Base switching moved
  to Settings.
- **First use is the conversation.** A new member is given a Trainer (their
  arrival Base's, else ToneTempo Global's) and lands in the chat.
  `ToneTempoProfileRequirement` says what a profile needs; the Trainer sees
  what is missing and can bring a card forward (`askProfileQuestion`).
  Apple Health is asked first (allowed, it is read and the Trainer reacts),
  then one carousel holds everything else: the details, the week, reminders,
  a handle, a profile picture and a cover (the member's own, or one of
  ToneTempo's: abstract stock in the media bucket). Each card saves on its
  own; the Trainer is told once it is done. Verified on the simulator
  against the preview: the Trainer called the tool, cards saved, a stock
  picture and cover reached the real profile.
- **The paywall after the first win** (`ToneTempoFirstWin`): before the
  first workout is saved, a member who is not covered may talk (within the
  free length) and do that workout; after it, the paywall.
- **The feed in the conversation, first part.** The native chat tells the
  Trainer what it shows (`timelineContext`); the Trainer can show a friend's
  post as a card (`showPost`); scheduled messages see what friends posted
  since yesterday and may mention one.
- **Verified:** route host `nsh test` 125+ (each feature above has its own
  tests), runtime 256+, type checks clean in tempo-api, tempo-runtime, web
  and the Tauri app, simulator walks against the preview as noted. Not seen
  on a device: the alarm ringing screen, a real Watch joining late, the
  Health card (the simulator had already answered it).

### 6as. The roadmap's last demo pieces (November 14)

- **Feed in the conversation, the web and ranking.** The web draws a post
  the Trainer showed under its message with the timeline's own post. The
  friends' activity scheduled messages see is ranked by connection strength
  (the member's likes and comments on that person's posts in 90 days, and
  following each other), then likes. Scheduled messages also carry Base
  news: challenges the member's Base published this week that they have
  not joined, so a member who follows nobody still hears from their Base.
- **The paywall, by spend too.** Every Trainer generation adds its provider
  calls' cost to the member's `ToneTempoAISpendType`; before coverage the
  free trial ends at the first win, the free conversation length, or the
  allowance ($1, or $2 when a business brought the member), whichever comes
  first. The web's session pages now let the first workout start too.
  Measured on the preview (simulator, a subscribed member): one Trainer
  reply with a suggested routine was 5 provider calls and $0.0025, so the
  free conversation length, not the $1 allowance, ends a trial today; the
  allowance guards against heavy use (photos, voice) and abuse.
- **Paywall wording.** It promised music ("A fitness DJ in your pocket");
  ToneTempo plays none of its own now, so it promises the coaching.
- **Getting started, finished.** A picture or cover can be taken with the
  camera; the carousel's cards are all as tall as the tallest, their action
  at the bottom (seen on the simulator). The web answers a profile question
  the Trainer asked under its message.
- **Gym switcher.** Checked in at a Base gym, it says who else is there;
  the sidebar no longer has Find a Base (Settings and Other locations do).
- **Not built (decided).** The first feed item of the day sent at once needs
  a feed stream per member beside the workout chain (a second durable
  chain); digests ride the existing schedule meanwhile. The abuse score.
  Scheduling and deals (steps 8–9, demo-optional). Pricing ($25 a month and
  annual) is set in Stripe and App Store Connect, not in code. Stripe
  Connect has its handoff note (drive `notes/stripe-connect-handoff.md`).

### 6at. Feed at once, scheduling and deals (November 14–15)

- **The feed's first item of the day, at once.** A schedule every ten
  minutes (`tempo-feed-highlight`) brings each follower of someone who just
  posted the post closest to them (after a 10-minute hold so a burst settles):
  a message from their current Trainer with the post as a card, and a push.
  One a member a logical day, claimed before anything is sent. Seen on the
  preview: a post by the seed administrator became the member's Trainer
  message ("Development just posted: …") with the post attached, at the
  next run.
- **Service requests (step 8).** A member asks a Base's business for a time
  from a class or appointment on the Base's page (a day in the next two
  weeks, a half hour from 7:00 AM, a note); the business confirms or
  declines it on the coaching app's Services page; the member's Trainer
  tells them in the conversation, and the service shows the answer with
  Cancel. No calendar sync yet.
- **Deals (step 9).** A business offers a deal on a service to its own Base
  (what members get, how many, how long); members claim it once from the
  Base's page; their next check-in at the location redeems it (the check-in
  notice says so). The Trainer mentions one only when the service already
  fits.
- **Seen on the preview (simulator):** the member asked Harbor Recovery for
  Sunday 5:00 PM and claimed its deal from the Global Base's page; the
  administrator confirmed it through the coaching route; the member's
  Trainer said so in the conversation ("Good news: your Sports massage …
  is confirmed. They said: …"), and the service showed the claim and the
  request.
- **Gym switcher.** A gym's check-in code typed on the Other locations page
  checks in there, as a scan does.
- **Found by the route host's tests:** `Intl.DateTimeFormat()` without
  `new` throws under QuickJS ("must be called with new"); JSC accepts it.

### 6au. First use, walked as a brand-new member (November 15)

- **Getting started is docked right above the input bar** until every open
  question is answered: Apple Health first, then one carousel (profile
  details, where they train, the week, reminders, handle, picture, cover).
  They are there because they are open, not because the Trainer chose them:
  the Trainer's `askProfileQuestion` tool is gone, and it is only told what
  is missing. The carousel folds to its title line ("12 left"); there is no
  "Not now". Cards are one short height.
- **A member given a Trainer is onboarded** (`onboardingStep: 'complete'`):
  before, a member who started in the conversation never was, so reminders
  and the feed skipped them.
- **Until the first workout, the Trainer steers to one** (`firstWinContext`).
- **Walked on the simulator against the preview** with a seed account that
  had never used ToneTempo and has no subscription, on a freshly installed
  app: Troy assigned and introduced himself; the Health card first; Health
  allowed, and Troy reacted to the imported workouts and offered a
  10-minute first session; 12 open questions docked; a walk started with no
  paywall, ran past two minutes and saved; the next message met the paywall.

### No ToneTempo music (decided November 10)

The native app plays no ToneTempo music (6ag); the coach talks over the
member's own. What porting playback would have taken (the DJMC private host,
local songs, `RecordlessPlaybackSessionController`, the Rust live mix behind
the Tauri playback plugin, a Swift media session) is no longer planned.

### What a host call costs (measured November 9)

nstudio's [native-shell-with-ns](https://github.com/nstudio/native-shell-with-ns)
runs NativeScript in NSH's QuickJS, and reports that NSH's standard route from
JS to the main thread costs about 8 µs a call on the iOS simulator, because it
wakes a sleeping thread each time. Its own spin-then-sleep hand-off costs about
0.2 µs, and a NativeScript call about 0.4 µs. We measured our own route the same
way: per call, the median of seven loops of 2,000 calls, then the median of
five launches (`--bench-host-calls`, `native-host/app/host-call-bench.ts`). The
host services are no-ops registered only under that flag.

| Route (iOS 26.1 simulator, M2 Max) | Per call, in a loop | First call after 300 ms idle |
| --- | --- | --- |
| `await` of a resolved promise (the floor) | 0.41 µs | 13 µs |
| Rust engine function (`Engine.beatSeconds`), plus that `await` | 0.41 µs | 14 µs |
| `host.call`, Swift handler replying at once on the main thread | 6.5 µs | 101 µs |
| `host.call`, async Swift handler (`Task` on the main actor) | 14.4 µs | 137 µs |
| `host.call`, 512 in flight at once | 3.4 µs | — |

What it says:
- Our main-thread route matches nstudio's figure for NSH: 6.5 µs against their
  8.1 µs, on a different Mac. Every service we wrote pays it: location,
  permissions, the camera, the watch.
- The async handler shape doubles it, to 14 µs, for the `Task` hop. Services
  that answer at once should use the reply handler.
- After a quiet moment a call costs about 100 µs, while both threads wake.
  That is the price of a single tap's call, and the 1-second watch publishes
  during a session pay it each time.
- Calls kept in flight together share the wake-ups (3.4 µs each). NSH refuses a
  call while 1,024 already wait for the host's answers.
- A Rust function of the engine crate costs nothing measurable beside the
  `await`: off-main-thread work belongs there, as their numbers say too.

None of this is on an interaction's critical path today: a navigation or a
tap makes at most a handful of host calls, so microseconds don't show.
nstudio's hand-off (about 0.2 µs) is still worth asking NSH for upstream,
because a stream of calls (sensor readings, a live waveform) would feel it.

### 6av. Businesses, people sheets as routes, and loose ends (November 15)

- **Coaching app, Services page.** A payee shows its coaches; its
  representative or an administrator adds and removes them and archives it.
  It also shows what ToneTempo brought it: requests and how many it
  confirmed, deals claimed and redeemed. A walk-in service takes opening
  hours and capacity; members see "Open today …". Requests has "Add to my
  calendar (.ics)": confirmed requests as events with the service's length,
  waiting ones as tentative (`service-request-calendar.ts`). It is a file,
  not a subscription: the backend's API routes answer with JSON only, and
  Google Calendar sync needs an OAuth client.
- **The profile's people sheets are locations**, as Settings' are:
  `/u/<handle>/followers`, `/following`, `/notifications`, `/search`, in
  the profile's `sheet` outlet. A link opens the profile with the sheet
  over it; the stack-wide `presentPeople` signal is gone.
- **Find gyms near me** in the gym switcher asks for location (the only
  place that does) and names the nearest check-in spot and how far.
- **An older app meeting a newer package** says "Update ToneTempo Dev" and
  keeps what it was running (`$hostApi` in `host-grants.json`, written into
  `latest.json` by the publisher; a test fails when the grants change
  without the number being raised).
- **Free allowance.** An abuse score lowers it: from the provider calls
  already recorded, 0 up to a person's pace (about 300 calls an hour), 1 at
  four times it, taking up to three quarters. A rule on pace, not a
  judgment of what was said.
- **Apple Watch.** A Watch that did not join a workout is tried again by
  itself when it comes into reach; the native app says "Looking for your
  Apple Watch…" and "Apple Watch not in reach".
- **One voice.** Checked, nothing to build: reminders, follow-ups, the feed
  highlight and a business's answer all go through the member's active
  Trainer (`activeTrainerInstanceId`), so a member with several Trainers
  hears from one.
- **The fixtures are committed.** Their generator needs
  `typia.createRandom`, which the schema toolchain dropped; the route-host
  suite now runs on a fresh checkout (133 tests).
- **Review (independent) of the night's work**, fixed: suggested replies
  are back while the carousel is folded; the fold, Apple Health put off and
  "where they train" answered are remembered by the phone (Health was
  asked on every launch; the gym card came back when a check-in ended and
  the Trainer was told "all set" again); a new member's arrival is recorded
  before they are marked onboarded, so the Base that brought them keeps its
  credit; the dev shell reads manifests without `hostApi`, and the
  publisher fails without one; the calendar folds by octets. Left: a
  notifications link under someone else's profile shows the viewer's own;
  opening hours cannot say overnight or 24 hours; a payee's results stop
  counting at 2,000 requests.
- **Not built: a Base's members and posts pages.** Which members a Base
  shows to other members is a privacy decision the model does not make yet
  (the members list is staff-only; coaches are public by name only).
- **Seen:** the coaching Services page in a browser on the preview; on the
  simulator against the preview, the update notice, "Open today", a link
  to `/u/me/notifications` opening the profile with the sheet over it,
  Following and a person opened from it, and the gym menu naming the
  nearest spot ("Nearest: Harbor Recovery (QA) · 2.0 mi"). Tests only: the
  calendar file, a payee's results, asking for location from the menu, the
  abuse score, the Watch retry, what the phone remembers of getting
  started.

### 6aw. Challenges: levels, personal goals, the Trainer's pick, challenging a friend (November 15)

- **Every level is seeded.** The builder's templates gained three easy ones
  a new or returning member can finish in a week ("Walk 20 minutes a day",
  "3 workouts this week", "Protein week") and a medium "4 a week for 4
  weeks"; ToneTempo Global's monthly rotation posts all ten.
- **Which level fits a member** is a rule (`ToneTempoChallengeFit`), not
  the model's guess: the days they trained in the last four weeks (their
  sessions, Apple Health's workouts, reported ones), the challenges they
  finished, their profile's fitness level. The Trainer's context marks each
  open challenge as fitting, a stretch or light, with the reason; the
  Challenges list marks those "Good fit for you" and lists them first.
- **Goals can be each member's own** (#1518). A coach marks a clause as
  scaled in the builder. Training amounts scale by level (the amount is the
  full version; a beginner does half, an intermediate three quarters), and
  a ramp scales with its clause. A protein clause can be a share of the
  member's own daily target, worked out from body weight and how active
  their days are, inside 50 to 220 g (`ToneTempoNutritionTarget`). What a
  member's numbers were worked from is kept on their enrollment when they
  join, so the target never moves; evaluation, the app and the Trainer read
  the challenge through it (`ToneTempoChallengePersonal`). Fuel shows the
  member's protein target when no challenge sets one. To anyone else, an
  enrollment leaves out what it was worked from, and a protein share reads
  as a percentage (the grams would give away body weight).
- **Challenging a friend.** A member in a challenge invites someone they
  follow who follows them back. The friend's Trainer says so in the
  conversation with the challenge as a card, and it is listed under "From
  friends" on Challenges. They can read it before they are in its Base,
  and answer once: accepting brings them into the Base as asking to join
  does (at once where it is open, on approval where it approves members,
  never where it is unpublished or by invitation only), then into the
  challenge. Each then sees how the other is doing ("Doing it with").
- **Seen on the simulator against the preview:** the Trainer picking the
  easy walk for a member with three training days in four weeks; a scaled
  challenge read as "Your version, at intermediate level and from your
  protein target of 125 g: … 3 km … 125g protein", joined, with Today at
  "0 of 3 km" and "0 of 125g"; one seed account challenging another, who
  saw "… challenged you", took it on and joined, after which the first
  account's page listed them at "Day 1 of 7".
- **An independent review** found, and these fix: accepting could bring
  someone into an unpublished Base; other members could read a protein
  target; any public member could be challenged (now only a mutual
  follow), with the sender's name unquoted in the Trainer's words; an
  accepted challenge dropped out of the app until joined; accepting wrote
  the membership before the answer; the fit read two months of every kind
  of record on each turn (now four weeks of sessions and workouts).
- **A member's challenge link** (later the same day). "Share a link" on
  Challenge a friend shares the Base's link with the challenge and the
  member in its code (`ToneTempoChallengeLink`). Whoever opens it arrives
  at that Base as through its own link, with the member recorded as who
  brought them (`referredBy`, `originReferrerId`: the credit is the
  member's, and the Base is known), and is challenged to it as a friend
  would be. Opened by someone signed in, the challenge's page opens; by
  someone new, after they sign in.
- **Loose ends closed.** A friend's challenge is pushed to the phone where
  the deployment sends pushes; the Trainer's context marks a friend's
  challenge still waiting, so it brings it up even when no message could be
  left; the page shows the goal as written beside the member's version; two
  accepts at once join the Base once; the seed replaces this month's
  challenges whose templates changed, and no others (a template's exercises
  are taken in the order of their ids).
- **Seen on the preview after these:** the reseeded push-ups, 60 Hard and
  Protein week scaled, the rest untouched across two more deploys; a seed
  member opening `nk-tonetempo://app/b/tonetempo-global~…` on the simulator
  landing on the challenge with "… challenged you" and their own version;
  an invitation refused to someone who does not follow back; another
  member's profile showing protein as 100 (a percentage) where the member
  sees 125 g; Troy giving his reason ("It fits because you've trained three
  times this month").
- **Not built:** someone without the app who opens the link gets the web;
  the push was not seen on a phone; cards for missing profile details on
  the web; points are the same whatever version was done (decided).

### 6ax. The web for everyone without an iPhone; the Tauri app retired (November 15)

Decided: the native app becomes the iPhone app and the Tauri iPhone app is
deprecated. The web app stays, for everyone without an iPhone (Android
later). What must be true before the Tauri app goes, and the code the
native app still takes from the Tauri packages, is in
`drive://workspace/notes/tauri-retirement.md`.

- **A workout runs in a browser.** The training session page stopped at
  "Training sessions run in the iOS app". Past that, a session could still
  not start: what plays the coach's announcements came only from the Tauri
  shell's playback engine. `lib/browser-voice-playback.ts` plays them
  through one `<audio>` element, started in the tap that starts the
  workout, with no music. Everything else a session needs was already
  optional (Watch, Apple Health, Live Activities).
- **Outdoor sessions stay the app's.** A browser cannot keep GPS for a
  whole session; the page says so.
- **An iPhone is sent to the app.** Someone on an iPhone is told once a
  week and can continue in the browser; Safari shows Apple's app banner,
  which opens the app at the same page, so a Base's or a challenge's link
  keeps its code.
- **Check-in by QR code needs no scanner on the web:** the code is a link,
  the phone's camera opens it, and the page checks the member in.
- **A coach's line is read without its delivery tags** (`[steady]`), on the
  web and natively (`lib/announcement-text.ts`).
- **Walked in a browser on the preview** (a seed member with a
  subscription, 420 px wide): prep, energy, hold to continue, no music,
  start; the clock ran, the coach's clips were fetched, a set was logged,
  the rest counted down, and End offered to discard a workout too short to
  count. An iPhone browser got the sheet, chose the browser, and was
  remembered. Not heard (headless), not on a real phone browser, and the
  prep page's layout at that width has a clipped heading.

### 6ay. $24.99 a month, $199.99 a year (November 15)

- Two plans in the billing catalog, each with its own Stripe price key
  (a price is immutable). The first price, $9.99, stays in the catalog,
  unsold: its subscribers keep it and are still recognised.
- Checkout takes the plan. The paywall offers both on the web and in the
  native app, from one set of amounts (`ToneTempoPlans`), and says what a
  year at once saves ($16.67 a month, 33%).
- Apple sells the monthly plan only, so "Subscribe with Apple" goes with
  monthly. An annual App Store product, and the App Store's own monthly
  price, are set in App Store Connect.

### 6az. A Base is split by location (November 15)

A regional Base is run by ToneTempo and made of separate businesses, each
with its own locations. The coaching app and the permissions now follow
that. Decisions: `drive://workspace/notes/coach-app-scoping.md`.

- **Roles.** Admin (the whole Base: ToneTempo), location manager (their
  locations: staff, settings, check-in code), coach (members at their
  locations, their Trainers). A staff membership names its locations.
  `ToneTempoBaseStaffScope` decides who reaches what.
- **Who staff see.** The members who have checked in at their locations,
  and the colleagues there. A Base can open that to every member
  (`staffVisibility`); the default is closed. The members list was
  readable by any member of a Base, with emails; it is staff only now.
- **Approval.** A manager invites coaches into their own locations and a
  Base Admin approves each. Any staff member starts a Trainer, and members
  meet it once an Admin approves a version.
- **Coaching app.** Staff and Locations open for a manager, who sees their
  own locations. The invitation names role and locations. The Base name is
  a switcher for someone who works at several Bases, and the app opens on
  the one last used.
- **Challenges.** A challenge can belong to a location and is authored by
  its staff. Members see every challenge and service in their Base, at
  every location; the challenges of their own locations come first (home,
  checked in there in the last 30 days, or their Trainer is from there).
- **Referrals.** Each location has its own code; a signup records the
  location (its own code, or a coach who works only there).
- **Money.** A premium Trainer's split between Base, location and coach is
  recorded on the Trainer and validated; nothing is paid out (Stripe
  Connect is its own workspace). A Base's own plan charges through
  ToneTempo's account, which in a ToneTempo-run Base is the Base's Admin.
- **Posts.** A Base or one of its locations tells its members something
  (`ToneTempoBasePostType`): written by its staff in the place's name,
  shown on the Base's page (web and native), and open to the Trainer for a
  scheduled message.
- **Check-in frequency orders things.** A member's locations are ranked by
  how often they go (lately counting double); challenges and posts from
  those come first, in the list and for the Trainer.
- **Staff link per location.** `/join/<locationId>` in the coaching app:
  someone asks to coach there and a Base Admin answers on the Staff page.
- **Location filter** on Clients and Pulse, and a **revenue split editor**
  on the Trainer's page.
- **Friends doing the same challenge are closer.** The feed's connection
  strength adds four for each challenge a member and someone they follow
  are both doing now. Someone they do not follow who is doing one of
  their challenges counts one: heard of, behind anyone they follow.
- **Not built.** The friends' feed in the conversation does not use
  check-in frequency; the enterprise realm; a merged view across Bases;
  payouts.

### 6ba. The free tier, habits and the first week (November 16)

What a member who is not covered may do changed from "the first workout is
free" to a free tier, and challenges learned to count habits.

- **Habits and the member's log.** A member's own record
  (`ToneTempoActivityLogType`) of a tracked habit (`ToneTempoHabit`: water,
  sleep, steps, mindful minutes, a weigh-in, reading, a day free of alcohol
  and other drugs, a supplement) or of anything in their words. It exists
  with no challenge; the Trainer logs it with `logActivity`. A challenge's
  habit part reads the log and Apple Health together, so a tap or a sentence
  counts for every challenge that asks.
- **Exercise minutes and a rhythm per part.** A part can add up every
  session of the day; a part of an every-day challenge can be asked some
  days a week, once, or every day with exceptions a week.
- **The free tier** (`ToneTempoAccess`): two challenge days, one post and
  $1 of AI spend in any seven days. A day done past the free days is kept as
  done and waits to count (`held`); the challenge finishes when it does. A
  post past the week's one is saved as a draft (`heldFor`). A workout
  starts, and the Trainer answers, while spend is left.
- **A referral is one free month.** Checkout gives one free period a
  person: thirty days when someone brought them, else the trial, and no
  discount on top. Who brought them is read from how they arrived when no
  code came with them.
- **The first week.** A Base's welcome challenge (`welcome`) takes a member
  who has never been in one; the Trainer points at today's part of it.
- **Profile from Apple Health.** The Health sync carries what Health knows
  about the member, and the server answers what the profile lacks; their
  goals stay a question.

Checked with tests against a real database (evaluation, access, the post
gate, the referrer, the profile fill) and the native suite (139 of 139).
The iOS app builds with the host's `readProfile`. Not run: Stripe checkout
after the change, and none of it on the simulator or a phone. Tried and
taken out: to-dos with buttons inside the native Today card (a
getting-started card stopped opening its sheet in the native tests).

### 6bb. Coverage from billing, Apple Health both ways, the Today card's to-dos

- **Today card.** Each active challenge shows its next open to-do with its button, after the challenge rows (`tonetempo-ui/challenges.tsx`).
- **Coverage.** ToneTempo keeps no copy of whether a member is covered. `createToneTempoCoverageReader` (billing-runtime) answers by member from billing's accounts and subscriptions; challenge evaluation and the post gate take `isCovered` and ask each time. `nkttaccess` and `rememberCoverage` are removed.
- **App Store freshness.** `recheckAppleSubscriptions` asks the App Store about every subscription billing holds there, once a day, from the hourly challenge rollover at 09:00 UTC. App Store server notifications are not set up.
- **Health in.** Daily readings re-check challenges as they arrive. `ToneTempoProfileRequirement.fromHealth` updates as well as fills: height follows Health; weight follows Health when its reading is the newer one; activity level and training experience are worked out again from recent workouts, steps and VO₂ max; sex and birthday only fill in. The mindful-minutes habit counts Health's minutes (the larger of Health's and logged).
- **Health out.** A weigh-in logged with its weight is kept and becomes the profile weight. Water and weigh-ins with a weight are written to Apple Health: `listActivityForHealth` / `markActivityInHealth`, `healthKitUuid` on the log entry, `writeLogged` in the native Health sync, the host op `saveSample`, `HealthSyncCoordinator.saveLogged`, and write permission for water and body mass. Health's reads skip the app's own samples, so nothing counts twice. Sleep is not written out.

Checked: handler and evaluation tests against a real database; the native suite, 140 of 140; the iOS simulator build; CI on `e02d958930`. On the preview, `listActivityForHealth` answers for the seed member (nothing waiting). Not run: the write to Apple Health on a simulator or phone, the App Store re-check against the App Store, and the coverage reader against real subscription rows.

### 6bc. Weigh-in weight, sleep with its times, all AI in the spend, check-in chips, who gave the free month

- **Weigh-in.** The weigh-in to-do asks for the weight (web `AskedReport`, native `log-ask-sheet.tsx`); it is kept, becomes the profile weight and goes to Apple Health.
- **Sleep.** The sleep to-do asks when they went to bed and woke, filled in with their usual night when five of their last seven recorded nights agree within 45 minutes (`ToneTempoActivityLogType.usualNight`, `getUsualNight`). The Trainer asks once, or offers the usual night, and completes the hours already logged. A night with its times is written to Apple Health unless Health already has that night; hours alone stay in ToneTempo's log. Health's readings carry when each night began and ended.
- **Feed.** A message about someone the member does not follow names the challenge they share.
- **Spend.** `createMemberSpendMeter` counts every provider call made for a member: recaps, session announcements, routine descriptions, and the Trainer's own notifications and follow-ups, beside replies and routine building. Voice counts by its characters at an estimated $0.10 per 1,000 (`ToneTempoAccess.voiceCostUsd`); the speech provider reports no cost per request.
- **Chips.** The native conversation has the web's one-tap check-ins above the input bar, once getting started is done. The Trainer is told what the Today card shows (`ToneTempoTimelineContext.today`).
- **Paywall.** A referred member who has never subscribed is told who their free first month is from (`ToneTempoAccess.View.freeMonthFrom`, the native paywall). The web paywall does not read it yet.

Checked: server tests against a real database for each; the iOS simulator build after the Swift changes. The native suite passed 142 of 142 once and failed one or two tests on other runs, a different test each time (the getting-started carousel, a conversation card, the gym menu); each passes when run alone. Two gym-switcher tests failed every run after 16:00 local, with or without these changes, because the Today card grows a lock line then and pushed the message they waited for off screen; they now wait for a later message. The suite's flakiness is not understood. Not run: anything on a simulator or phone, the App Store, or a real speech request.

### 6bd. First week beside a friend's challenge, quick sessions, service types, a place on any part, class sessions, custom logs matched, the recap's day, a challenge-day caption

- **First week.** A new member brought by a friend's or a business's challenge also gets their Base's welcome challenge (ToneTempo Global's when it has none) in their first seven days; the other challenge is left as written (`ToneTempoChallengeEnrollmentType.welcome`).
- **Quick sessions.** `ToneTempoQuickSession` builds Quick 2, Quick 5 and Quick 10 from the exercise catalog by name (bodyweight, no equipment); `seedQuickSessions` puts them in the catalog on development and preview stacks, and the Trainer offers them by name. Production has no seeding path for them yet.
- **Service types.** A service is recovery, a class, mind or other (`ToneTempoBaseServiceType.category`), set on the coaching app's Services page and shown before its terms.
- **A place on any part.** `Rhythm.at` names a Base location; the part says it ("Recovery session at Harbor Spa") and counts only with the location's QR check-in there. For a report, a habit or a photo the check-ins are the count and saying it was done is not. The builder has a "Where" choice; the member's button is the scan.
- **Class sessions.** A class lists the times it meets, each with the routine it follows (`ClassSession`), typed a line each on the Services page; the Base's page shows the next three, and on native one with a routine opens it.
- **Custom logs matched.** Something logged in the member's own words is offered to a decision model with today's open self-reported parts (`openReportedParts`); a confident match (0.8 or more) counts that part. The web composition uses TypeSafe AI's decision model (`createCustomLogMatcher`) when `tonetempo.customLogMatching` is configured; no environment sets it yet.
- **The recap's day.** A training or distance recap is written knowing the member's challenges with the workout counted (`createMemberDayDescriber`, the recap stage's `day` context).
- **Posting a challenge day.** A post made on a day that earned a challenge day starts with it as the caption ("Day 7 of Run streak, done.").

Checked: server tests against a real database for each part that touches the server, the builder and Services page tests, and the native suite (141 of 142, the one failure passing alone, as before). Not run: the decision model against TypeSafe AI (no key is configured for ToneTempo), anything on a simulator or phone, the web paywall's free-month line (not built).

### 6be. Recommended routines in rails, chosen by the server

- `ToneTempoRecommendedRoutines` builds three rails: for the member's challenges (a routine that moves an open to-do today, with why), right now (the catalog's targeting rules for the hour where the member is, heaviest first) and quick (under 15 minutes). A routine is on one rail only. Route `getRecommendedRoutines`; `readRecommendedRoutines` on the server.
- Native: the Today card's "Start something" block has Outside and the first routine of each rail; a routine opens its page. A Recommended page (`/recommended`) with a row each rail, from the sidebar.
- Web: the same page (`/challenges/recommended`) and sidebar entry; the Today block's flat list became the first of each rail.
- The Trainer reads the same rails from the server with each message; clients no longer send the routines they show.
- Before this the web picked routines in the browser with every published routine sent to it (the server's filters were commented out), and native had none.

Checked: unit tests of the rails, a server test against a real database, the native suite 144 of 144 (two new tests: the Today card row opening a routine, the sidebar's page). On the preview the API answered the seed member at night with Quick 10 on the challenge rail ("10 of your 10 minutes · Your first week") and Quick 2 and 5 on the quick rail; nothing for right now, since the preview's only other routine is for mornings. Not looked at: the web page and the native screens on a device.

### 6bf. Demo walkthroughs, and what filming them fixed (November 17)

Two videos, filmed on the preview with new demo accounts (`@demo.example.invalid`): a business opening its own Base (Bayview Collective) and a business joining a ToneTempo-run Base as one of its places (Saltwater Pilates in ToneTempo Oceanside). What they turned up, fixed:

- **A Base's link names the Base on the welcome screen** ("You're invited to …", its cover, logo and words); a location's own code names the place first, "Part of" its Base (`resolveBaseDestination` returns the location a location's code credits). The welcome headline no longer mentions music.
- **Locations have a logo**, beside their photo (`?slot=logo` on the photo routes); it shows on the place's card, its page and the welcome screen.
- **A location's own welcome challenge:** a member a location's code brought starts in that location's welcome challenge, else the Base's (`ToneTempoChallengeType.welcomeFor`).
- **The Trainer suggests the member's own places first:** the place whose code brought them, then where they check in.
- **A totals challenge counts check-ins over its window** ("4 visits in 30 days" stayed at 0).
- **The conversation follows a stream the server ended** (a later reply never arrived), without reconnecting in a loop.
- **The Base page:** type the check-in code where the camera cannot scan; "Your Base" in the sidebar; singular counts; a two-part challenge's line reads "1 of 8 workouts · 1 of 4 visits".
- **Coaching app:** an Admin changes a staff member's roles and locations in place (it said "apply through invitations", and an invitation needs its emailed token); invitations default to two weeks; a location manager's Locations page no longer fails on the Admin-only Gym Setup reviews; a manager gives a place with no payee to their own business; a single-location payee set up by its manager takes the place; a location's referral signups count for the payee that runs it; the sidebar shows the Base's logo; facts align; short service buttons.

Money (confirmed while filming): services are paid at the business, not through ToneTempo; a member is credited to the location, coach or payee whose code brought them (counts only). Paying out and paying in the app are the Stripe Connect workspace's (`notes/stripe-connect-handoff.md`).

Checked: the server, coaching-app and native suites for what changed, and each step on the preview as filmed. Not looked at: Health writes on a device; the web Base page (6bg built it).

### 6bg. Businesses and places earn from the members they bring; the web's Base page; web first (November 18)

- **Places and businesses earn.** A billing code can belong to a party, an opaque reference billing does not interpret (`tonetempo:location:<id>`, `tonetempo:payee:<id>`), as well as to the person who speaks for it. ToneTempo's party terms are 8¢ a day of each member's subscription for their first year (about 10% of $24.99 a month), owed to the party, with no discount for the member (`ToneTempoBilling` `partyReferral`). Checkout's `referrerOf` now names a party. A coach's code credits the business they work for. A place's code credits the place, spoken for by its business's representative, else the Base's owner. A friend's challenge link still credits the friend's own code and gives the member their free month. A party's code is made the first time a member it brought checks out; it earns the same either way.
- **A party's money is the party's.** Its rewards, referrals and code are left out of a person's earnings, referrals, codes and payout batches. Whoever runs the place when it is paid out gets it, through the Stripe Connect work (`notes/stripe-connect-handoff.md`). Nobody earns for a business or place they are part of. The payee card in the coaching app reads "Earned $X · $Y owed" once it has earned.
- **One business per coach in a Base.** Adding a coach who is already in another active payee is refused, naming both. Only people being added are checked, a payee can always be archived, and the Base's Admins are exempt.
- **Seen on the preview:**
  - Sam (who joined through Saltwater Pilates' code) started a trial with a Stripe test card.
  - Billing created Saltwater's code, owned by Priya, with `party` set to Saltwater's location.
  - The referral was attributed to that party on earnings terms.
  - The first reward is booked at the first renewal, after the 30-day trial, so no money shows yet. The reward and payout path is covered by `referrals.test.ts`.
- **Native paywall:** Stripe's checkout is offered beside Apple's only on the United States App Store, under guideline 3.1.1(a). The new host service `toneTempo.storefront` reads StoreKit's `Storefront.current`. An older app binary does not have that service, so it offers Apple alone (monthly), and is never sent a purchase.
- **The web's Base page** (`/tt/b/<code>`) is now laid out like the native one:
  - its cover and logo, its counts, and Check in (by code, through the check-in link page);
  - Invite a friend (the system share, else copy the link) and who you follow there;
  - tabs for Posts (its news, then its members' posts), Places, Challenges, Members and Trainers;
  - a page per place (`/tt/b/<code>/places/<id>`) with its services and Check in.

  Members, member posts and challenges show to the Base's members only, and the server enforces this.
- **Web first:** someone who joins through a Base's link on the web is offered the trial once onboarded. Checkout credits whoever brought them. Then the app is offered, with "tap Get started, and you are signed in as you". On the same iPhone the app's sign-in (`ASWebAuthenticationSession`, not ephemeral) shares Safari's session, so the account just made signs in with one tap. No one-time link is needed.
- **Filming defects fixed:**
  - Opening a Base link shows "Opening…", then the Base; it no longer shows the Find a Base list first (seen on the simulator).
  - Quick 2 is two minutes (its prep rounds up).
  - A training recap is named for its routine.
  - The coaching app's client detail no longer shows a raw member ID.
  - The slow place photo did not happen again: on a fresh install the photos showed within about 3 seconds. They are 130–280 KB.
- **Independent review** found party money booked to a person, payees that could not be archived, self-referral through one's own business, and the welcome offer running twice. All are fixed, with tests.

Checked:
- server tests for billing, base services, member source, the web app's pages and the Base page;
- the native suite, 150/150;
- the Base link and place photos on the simulator;
- the preview checkout for Sam.

Also seen in a browser on the preview, at `368f887`:
- The web Base page, as a Bayview member: its counts, members, places and a place page with its services.
- The first deploy returned 500 on `/tt/b/<code>`, because the page read `window` while rendering on the server. It is fixed, and a server-render test now covers it.
- The welcome offer: the paywall shows; once it is closed, "Your account is ready…" follows. Coming back from checkout goes straight to the app sheet.

Not checked: the storefront answer on a device with a non-US Apple Account; a reward booked at a real renewal (after the 30-day trial).

### 6bh. TestFlight, and what the first install on a phone turned up (November 18)

- **TestFlight.** `build.sh TESTFLIGHT=internal|beta CHANNEL=<manifest>` archives the production app, `com.inkibra.recordless.tonetempo`, which takes over the Tauri app's place.
  - Both builds start on the channel given when they are built: this PR's preview while it is dogfooded.
  - The internal build is a dev shell (shake the phone, or Scan a QR code, to pick another preview) and is marked for internal testing only.
  - The beta build has one channel and no picker.
  - Every target carries the app's version (2.13.0) and build number. On iPad the app supports every orientation, as the Tauri app does; App Store Connect requires that for iPad multitasking.
- **Health was never asked for what it reads.** The app counted Health as connected once it could save workouts. A phone that had the Tauri app (same bundle ID) already allowed that, so the app never showed Health's sheet. It then read only what it had saved itself: one workout, no steps or sleep. With nothing to read, the setup questions inferring how active someone is (6ba) had nothing to work from.
  - Now the host records which set of Health types it asked for, and a set it never asked for counts as not yet asked.
  - Once Health allows reading, the app reads 90 days again from the start, before the questions.
  - Inference still uses only real readings: low readings mean sedentary, but no readings at all mean the question is asked.
- **Our intro before every permission iOS asks for** (`permission-gate.ts`): Health, location (and Always), notifications, the microphone, the camera and alarms.
  - Every host call that can make iOS ask passes through the gate. When iOS would ask, a short screen first says what is coming and why.
  - Continue makes the request; Not now asks nothing.
  - A screen that already explains the permission (the getting-started cards, Settings' guide, onboarding) marks it introduced, so it isn't explained twice.
  - The host now also reports the camera's and AlarmKit's statuses.
- **The week is planned in a sheet over the conversation** (`/training/week`, the training home's `sheet` outlet), not in Settings. Saving closes it, and the conversation reads the profile again, so the "Plan your week" card goes away.
- **A watch read again once Health access is granted.** A request to read the watch again, made while a read was running, used to be dropped. It now runs once that read ends.
- **"What should we call you?"** replaces "Apple didn't share your name". Apple sends a name only the first time an Apple ID signs in to the app, so someone coming from the Tauri app is asked. The field starts empty.

Checked:
- the native suite, 151/151, with new tests for the intro (Not now asks nothing, Continue asks), the week sheet, and Health asked once and read from the start;
- on the simulator: Health's card, then Health's own sheet with no second intro; the Trainer told; the card not shown again after a relaunch; the week sheet saved over the conversation, with the setup count going from 9 to 8.

Not checked:
- on a phone that had the Tauri app (the next TestFlight build);
- the camera's and alarms' statuses on a device.

The Trainer's first reply on the simulator spoke of short sleep with no sleep readings. That is a prompt to look at, not part of this change.

### 6bi. The phone, in daily use: sign-in, alarms, and opening on what it showed (November 18)

The first days on a real phone (builds installed over the cable while the app settles; TestFlight again once it is stable).

- **Sign in with Apple failed after a sign-out** ("could not reach the server"). iOS kept the server's session cookie in the app's storage; signing out cleared the app's token but not the cookie, and the server refused the next sign-in, which carried a stale signed-in credential ("Credential must be renewed").
  - The app keeps no cookies (`forgetCookies`, at launch): its session is the Keychain's, sent with each request.
  - Sign-in routes say so (`ApiRouteConfig.signIn`: Apple, Apple in the browser, Google, password, the emailed and recovery codes). Only they read a stale credential as absent; every other route, including those that rewrite the session, still asks for it to be renewed first.
- **Signed out after an hour idle.** A signed-in credential is trusted for an hour, then the server asks for it to be renewed (`X-Context-Stale`). The native app had no renewal and took any 401 as the session ending. Its transport now renews through the session's own read, as the web app's does, and only a 401 that is not a renewal signs out. `TimezoneUtils.getCurrentTimezone` used `Intl.DateTimeFormat()` without `new`, which QuickJS rejects; fixed at its source.
- **Alarms on the phone as the Trainer sets them.**
  - Confirming or cancelling an alarm sends the member's devices a background push (`alarmsChanged`, `apns-push-type: background`). The app, woken, brings AlarmKit to the server's list and tells iOS when it is done (`toneTempo.push`, `push-logic.ts`). A push that wakes an app iOS had stopped starts the app without a window; opening it then shows that same app.
  - The app registers its APNs token on the member's session at sign-in and takes it off at sign-out. Builds installed from Xcode get sandbox tokens; the device record says so (`DeviceInfo.environment`) and the sender uses the sandbox for them.
  - In the app, the alarms are also brought over right after each Trainer reply, not only each minute.
  - The ask names the alarm ("Your Trainer set “Leg day” for 6:00 PM…"). Not now is not repeated each minute; it shows again when the Trainer sets a new alarm or the member presses Allow alarms.
  - **Settings › Alarms**: each alarm with when it rings ("Tomorrow at 6:30 AM", "Mon, Fri at 6:00 PM"), whether it is a workout reminder or counts down, and whether this phone holds them (Allow alarms when iOS has not been asked). Changing one is a word to the Trainer.
  - **A card in the conversation** for each alarm the Trainer set or cancelled (`alarmChanges` on the reply), with the way to the alarms.
  - Before this, the NSH app registered no push token at all: no push reached it. The Trainer's and challenge notifications now can.
- **The Trainer speaks when an alarm rings.** Setting an alarm starts a workflow run for its next ring (`TrainerAlarmMessage`, in the member's cell; a weekly alarm's run starts the next). At the ring, the container checks the alarm still rings then, writes a short message in the Trainer's voice from the alarm and the latest conversation (or a fixed line without the model), posts it to the conversation and sends it as a notification, once per ring. On the preview, an alarm set in chat for 8:40 PM got, at 8:40:04, "Stretch break. Step away and give your body a few easy minutes to loosen up."
- **Opening on what it showed last time.**
  - The router's `QueryClient` can keep its reads (`dehydrate`) and restore them (`hydrate`): a restored read answers at once and is read again behind it; if the answer changed, its observers are told and get it without another request. The native app keeps them when it goes to the background, for the code that read them only (a new package starts without them), and forgets them at sign-out.
  - The app's package already on the phone runs at once, with no network; the channel is checked meanwhile and a newer package is downloaded for the next launch. A manifest or package that does not answer in 20 or 30 seconds shows Try again rather than a blank screen.
  - The transport's device contexts (the signed analytics visitor and privacy choice) are kept like the session token.
  - Images: NSH 0.5 keeps downloaded images on disk (256 MB, HTTP caching rules, served stale offline); our CDN's public images are cacheable for a year. On the phone, 23 were cached under `Caches/nsh/<app>/images`.

Checked:
- server: the APNs sender's background push and sandbox devices; the alarm conversation test (the phone told on confirm and cancel, the reply's cards); a password sign-in carrying a stale credential;
- router: a restored client answering at once and its observer getting the newer answer;
- native suite 153/153, with new tests for Settings › Alarms (allow after Not now, the intro naming the alarm) and a credential renewed rather than signed out;
- on the phone: Sign in with Apple after the cookie fix; the alarm the Trainer set rang; the kept package run at once and the next one fetched (`ota-kept`, `ota-next`); APNs registration; the image cache.

Not checked:
- a background push reaching the phone and the alarm set without opening the app (the push test waits on the phone being signed in again, after the hour-idle sign-out);
- the restored reads on the phone (the next launch after this deploy).

### 6bj. The first days, water in glasses, articles everywhere the Trainer writes (November 19)

From reading one real first week as a coach would (the phone's account on the preview): joined at 11:35, Health connected, "tomorrow", a 9 AM alarm, nothing done by 11 the next day; the join day counted on its own, so nothing asked for the first 10 minutes.

- **The first days.** The Trainer asks for the first piece now on a challenge's first day (a 10-minute walk, a glass of water), not "tomorrow". Joining schedules two check-ins (day 1 at 2 PM, or two hours after joining until 8 PM; day 2 at 2 PM) on the alarm-message workflow (`enrollmentId` runs); at each, the Trainer speaks only when today's parts are not done, asking for one small piece. On days the plan has no workout, daily movement is a walk, never a workout.
- **Water in glasses.** Log water first in the row above the input bar: a sheet of a glass (250 ml · 8 oz), a mug, a bottle and a big bottle, one tap each. It counts toward a challenge's water (which already adds water logged in the app or chat to Apple Health's); with no challenge that counts water, the Trainer is told and logs it. The Trainer speaks in glasses.
- **Reminders right after Health** (our intro, then iOS), and asked again the first time the Trainer sets an alarm while they are still not allowed.
- **Articles.** A Base's articles for the Trainer now reach its scheduled messages, follow-ups and alarm messages, not only chat replies (`findAssignedTrainerArticles`). A new article reaches the Trainer by default; "Coaches only (not the Trainer)" says what the old "Internal" meant.

Checked: server tests (alarm and check-in messages, notifications with articles, first days' times), the coach app's article library test, native suite (the Log water sheet, Alarms, renewal) and type checks; CI green and deployed. Not checked: a check-in arriving on the phone (the next join on the preview), the water sheet on a device.

### 6bk. Logging first, units, a coach guiding the Trainer (November 19)

- **Logging first.** Log water (and any habit tapped in) is the member's own record (`logActivity`, `ToneTempoActivityLogType`), with or without a challenge; every challenge that asks for the habit counts it, as it counts the Trainer's logging. The old path (water only through a challenge's reported part, else told to the Trainer) is gone. Fuel reads a water habit's progress, which already adds Apple Health's.
- **Units.** Water shows in the region's units (the phone's `localeSettings().measurementSystem`, the browser's language region) unless the member chose otherwise in Settings (app and web; `ToneTempoProfileType.units`). US sizes are 8, 12, 16.9 and 32 oz.
- **A coach guides the Trainer** from a client's conversation in the coach app (`steerBaseClient`): private guidance the Trainer reads from its next message, without a review item.
- **Tried on the preview** for the phone's account: a ToneTempo Global article, "10-minute starts for desk days" (Coaches and the Trainer), assigned to its Trainer; guidance for day 2 sent from the coach app (seen on its page, hidden from the member).

Checked: server test (a tap with no challenge counted by both water challenges), coach app route test, units and container tests, native suite 154/154 (Log water in metric and US, Fuel's bottle, Settings › Units saved). Not yet seen: the Trainer's next message using the guidance and the article.

### 6bl. Quiet hours, Send now, the greeting on open (November 19)

- **Quiet hours are one rule** (`ToneTempoQuietHours`) for every message the Trainer starts: none while the member uses the app (`markAppActive` from the app and the web); otherwise from an hour before their usual bedtime to half an hour after waking (9 PM to 7:30 AM until known), moved to an hour after a late planned workout or alarm. Follow-ups and first-days check-ins keep it in place of fixed 9 PM and 8 PM cut-offs; an alarm's own message is exempt.
- **The coach chooses**: Use in its next message, or Send now. Send now runs the Trainer's message workflow at once (`steeringId` runs), or at the end of quiet hours.
- **The greeting on open**: an open (back after 30 minutes or more) starts a greeting run; the Trainer speaks only with something new since it last wrote (guidance it has not used, today's parts open with nothing from it today), in the app, without a notification. Every message the Trainer starts now follows the guidance since its last one.
- **Seen on the preview**: Send now from the coach app for the phone's account at 4:40 PM; the Trainer wrote "Bradley, rain means stay in: drink a glass of water, then do 10 minutes of the home routine before dinner." within half a minute.

Checked: rule tests, follow-up in the app late at night, the operation (guidance once, greeting with guidance, none without), the coach app's two buttons, the greeting started on an open and not on a return; native 154/154. Not seen: a greeting on the phone, the notification on the phone, guidance held to the morning.

### 6bm. Log first, matched to criteria (November 20)

- **The log is the one record.** Meals, photos, water, habits and anything in the member's own words are entries on their log (`ToneTempoActivityLogType`). An entry never names a challenge: no route or tool writes one for a part. Challenge check-ins and meal estimates are gone as records.
- **Entries match criteria, not challenges** (`ToneTempoCriterion`). Most parts match by what an entry is: habits, meal nutrients, workouts, QR visits, a meal logged from a photo. A part only the member can say they did ("Read 10 pages", key `custom:read 10 pages`) and a photo that must show something (`photo:progress`) match by judgement: one verdict per entry and criterion (`ToneTempoCriterionJudgementType`), reused by every challenge with the same criterion. The wording is the identity.
- **Judged while the day is open.** Evaluation judges the open day's entries against the criteria of the parts the member is in (`judgeOpenDay`): on each new entry, and on joining, so what was already logged today counts for a challenge joined later. The part's own words meet it at once (a to-do button logs exactly those words through `logActivity`); anything else goes to the decision model once. A criterion with no amount, already met today, is not judged again. At the 4:00 close the day keeps what it had.
- **The Trainer** logs with `logActivity` (an amount for words too: "2" for "Water, 3 L") and `logPhoto`, which records what the photo shows and its verdict on each open photo criterion; a "no" carries a reason the member sees and may take to their coach. `logReportedPart`, `logChallengePart` and `counts` are removed.
- **Disputes name the judgement**; the coach's decision replaces the Trainer's on that entry and criterion. A meal the Trainer cannot estimate is not logged, so meals carry no ruling.
- **Found and fixed on the way:** the router's query client held an error answer (refused, not signed in, a server failure) as fresh data for the read's stale time; now it is answered but read again on the next ask. A native distance session never started its coach: without ToneTempo music no song began the conversation (`handleStartedWithoutMusic` was never called), so the Trainer stayed silent all run; and its readout showed kilometres to everyone. It now speaks from the start and shows the member's units.

Checked: tempo-api, tempo-runtime (a new test: logged before joining, judged on join, the criterion reused without the model, the next day closed, the tap matched exactly) and recordless.web tests (the drizzle-kit schema test fails without this change too), router query tests, native suite. Not yet seen on the phone: the coach speaking on a run, miles on the readout.

### 6bn. Queries and mutations everywhere; own goals; the first week from recent days (November 20)

- **Every read and write is a shared query or mutation** (parts 1–11, `fb8f798` to `1915d96`). The member app, the native host and the partner app make no direct API calls; each page reads one route per query (router `defineQueryView` / `queryView` / `useQueryView` combine reads only in the view), and pages keep each query's own stale time. The partner app shares one query per route (`partner-app/partner-reads.ts`: 56 queries to 31).
- **List routes answer arrays of entities**, page information in metadata (recaps, enrollments, a Base's challenges, days, food records, standings). Recap history comes in pages of thirty with a cursor; recaps no longer copy the session's GPS route (the history read went from 154 KB to 4.2 KB on the preview).
- **The web music player is gone** (tray, the sessions' music stage, the DJMC adapter); the sidebar lists only days with a workout.
- **Own goals:** one tracked thing per member (a streak with misses, no points), theirs alone, started by the Trainer (`startOwnGoal`) or the `createOwnGoal` route, shown in Today under "Your own". The Trainer's `findChallenge` looks for an open challenge that asks for what the member wants, else offers an own goal.
- **The first week from recent days:** its movement is the member's recent daily exercise plus five minutes (10 to 45), fixed at join. Meals go to Apple Health once their day locks; one food app per day counts. The Trainer's `lookBackHealth` reads weekly averages over 28 or 90 days.
- Production's stored data: `recordless.web/docs/production-data-runbook.md`.

### 6bo. Challenges that can fail, the ladder, the Trainer reacting (November 21)

- **App Store plans:** the native app sells the product App Store Connect has (`prod_QyPrXbyxdTAzPN`) and the annual `tonetempo.annual` once StoreKit loads it (the plans ride on the storefront answer, so no host service and no host API change). The US monthly price goes to $24.99 on November 23 with current subscribers kept; the annual product was created at $199.99 and submitted for review.
- **A challenge can fail.** A miss past the spares starts the run over, or fails the challenge when its time to finish in (an end date, or days from joining) cannot hold a whole run. "Mark missed" is gone (production step 5 in the runbook drops the stored `runOut`). A day a spare covered reads "Missed, spare used"; pages say how many misses are left or what the next miss does.
- **The free start:** the day a member joins is a free try. Not done by the lock, it is no miss and day 1 is the next day (days to finish from joining move with it); not when fixed dates leave no room for a run from tomorrow.
- **The ladder:** Global posts Today (1 day), Two days and Three days before the week-long challenges; new members start in Today. The Trainer gets the member's record (the last eight finished or failed, with length and difficulty), each challenge's length, and how ToneTempo moves members up and down; when to move them is its call, and `findChallenge` can look for a length. Facts only, never tone.
- **The Trainer writes when a challenge finishes or fails,** once, after the member's quiet hours: how it ended and what is open at their Base, shortest first. Seen on the preview: the message came 33 s after the close.
- **Experience from Apple Health:** workouts and steps (12,000 a day is intermediate) each say a level and the higher stands; a VO₂ max high for the member's age and sex lifts it a step, a low one lowers it only when the level stands on little. Onboarding and every later sync go through the same `fillProfileFromHealth`.

Checked: tempo-api 1089/1089, tempo-runtime 296/296, the web Trainer-message and Global seed tests, native suite 162/162, CI. Not seen on a phone: the App Store purchases, the free start and the Trainer's message about a closed challenge (read from the preview's database).

### 6bp. The Home Screen widget shows the challenge, and turns over at 04:00 by itself (November 22)

- **The widget never redrew on an iPhone.** Every write failed with `storageFailure`: the plugin treated `UserDefaults.synchronize()` returning false as a failure, though the App Group write had landed (cfprefsd's "kCFPreferencesAnyUser with a container" notice), and stopped before the WidgetKit reload. The check is gone; the phone log reads `set_widget_state ok:true`.
- **The challenge first.** While the member is in an every-day challenge (the first Today lists), the large widget shows its days around today (ticked, spare, missed, today, to come), today's to-dos ticked as they are done, and "Locks at 4:00 · 1 miss left this week" or "Train by 4:00 to keep your streak". Medium shows the days and "First week · day 4 of 7", small "Day 4 of 7". `MemberChallengeSnapshot.glance` makes it from the read Today draws, on native and the web/Tauri training home alike.
- **The week counts every source.** Days trained come from the profile's last seven days (Apple Health and chat workouts too), not only ToneTempo sessions; the Goal row is a tick once trained and 1 on a planned day still to do (it used to count the times of day ticked, so "any time" read as 4).
- **At 04:00 with the app closed.** Each write carries the glance after the next lock as a WidgetKit timeline entry (`setWidgetState` `later`, written to the App Group key the widget extension already read): the streak ends unless today has a workout, the week moves on a day (a new week on Monday), and the challenge goes to its next day: a done day ticked, a missed one on a spare, a new run when the misses are spent, gone when it finishes or fails.
- **When it is written:** after the recaps or the challenges are read (the chat opening, a workout, the lock), after an Apple Health sync that stored workouts or readings, and on every return to the app. Pushing to the widget with the app closed (WidgetKit push from the server) is not built.

Checked: tempo-api 1099/1099 (new glance and widget-challenge tests), tonetempo-app 55/55, the plugin 37/37, native suite 162/162 and 2/2. Seen on the phone: the widget write succeeding; the new layout and the 04:00 turn are for the member to see on the Home Screen.

### 6bq. Every amount in the reader's units, with a guard (November 23)

- **One owner.** `recordless.tempo-api/lib/units-format.ts` writes every distance, pace, speed, body weight, height, water and temperature change a person reads, and every function takes the units: there are no defaults left to fall back on. The duplicates are gone (the units-format service, `ToneTempoHabit`'s water wording, `ToneTempoChallengeType.formatMeters`).
- **Whose units.** In the app, the member's choice, else the phone's or browser's region (`displayUnits` on the web, `unitsNow` on native). For the Trainer, `ToneTempoProfileType.spokenUnits` (choice, else the profile's region). For the coach portal, the coach's region.
- **What was still fixed in place, now in units:** the distance session's targets, goal and readout (web and native); recap charts, the recap card and the recap's AI text (distance and pace); workout metric rows; a reported workout's summary; Health views (body weight, distance, temperature change); the current-gym distances; onboarding's height and weight (metric asks cm and kg, stored as inches and pounds); the weigh-in sheets; the Lock Screen Live Activity (distance and average pace were always miles); the Trainer's workout context, history, Health week, outside workouts (both units side by side before), session announcements and notifications; and a challenge template titled "This month: 50 km".
- **The guard.** `lib/units-format.conformance.test.ts` reads the source of tempo-api (app, coach portal, native host), tempo-runtime (the Trainer), tonetempo-app (Live Activity and widgets) and recordless.web, and fails on a value written straight before a unit (`${d.toFixed(2)} mi`, `{weight} kg`, `/mi avg`, `'50 km'`) anywhere but the owner. Four files may, each with its reason in the test (the Trainer's litre-based logging check, a developer error, native suite fixtures, the Trainer's water wording written once for each units). A second test checks the pattern catches those shapes and leaves formatter calls alone. `lib/units-format.test.ts` checks the owner's US and metric output.

Checked: type checks (tempo-api, tempo-runtime, web, tonetempo-app, router); tests tempo-api 1124 + guard, tempo-runtime 304, tonetempo-app 56, router 382, web 578 plus the two changed suites; native suite 164/164 and 2/2; lint. Not yet seen on the phone.

### 6br. NSH 0.6.1 (November 23)

- **Pinned:** the CLI, the OTA publisher (Linux archive sha256 `9a7ac692…`), and the `nsh-core`, `nsh-base` and `nsh-platform-ios` crates are 0.6.1 (checksums in the spike's README). Its breaking changes did not touch this app: it declares no `application` or `homeDir` capability, reads no clipboard text, and its Rust uses none of the changed types (`ContextMenu`, `ModalConfig`, `Transition`). The features 0.6.0 made optional (WebSocket, updater, SVG) are in `nsh-platform-ios`'s defaults, which the embedded host keeps.
- **Host API 5.** A package built with 0.6.1 names host API 5, so a shell built on 0.5.0 (host API 4) asks for the new build instead of running it. The 0.6.1 shell ran the 0.5.0-built preview package it had kept.
- **What 0.6.1 brings that the app will use:** `nsh/mobile`'s `Haptics` (selection, impact, notification; nothing plays when the person turned system haptics off), the system `Switch` and `DateTimePicker`, iOS sheet detents, spring transitions for style and layout, and `Share` with the system share sheet. None is used yet: the completion moments and button states come next.

Checked: the engine and the embedded host compile for the iPhone and the simulator; native suite 164/164 and 2/2 on the 0.6.1 CLI; host-grants tests; a phone build (202611231855) installed over the cable, which drew the training home, read and wrote Apple Health and wrote the widget. `nsh check` reports the same 2,097 type errors under 0.5.0 and 0.6.1 (its TypeScript pass reaches the web and Node sides of shared code); not new.

### 6bs. Completion moments: the vocabulary, the auditions, Sounds & haptics (November 23)

- **The vocabulary** (`app/completion-moments.ts`): every completion is a moment in one of three tiers. Tick (water, a habit, a set, a to-do, a like, a save, a follow): on the control, within 160 ms, one light haptic and a short tick. Earned (a workout, a streak day, a challenge day): within 240 ms, a success haptic and a chime. Milestone (a challenge finished, the first week): an end card, three haptics and a fanfare, played once the server has judged it, with the app usable meanwhile (the member's decision).
- **On the phone** (`route-host/completion-feedback.ts`): NSH 0.6.1's `Haptics` and `Sound`. The sounds are made in code (`completion-tones.ts`: 16-bit WAV, decoded once at launch), so nothing is licensed or shipped as a file. NSH plays them in the `ambient` audio session: they follow the silent switch and mix with the member's music. Settings has Sounds & haptics (system switches, kept on the device); off, the state still shows. The app asks for `audio` (host API 6).
- **The auditions** (`route-host/completion-auditions.tsx`, Settings › Completion auditions on a preview or the fixtures only): three candidates each for water logged, set done, a like, and a finished challenge; the finished challenge ticks its to-do at once, shows "Checking your week…" for the judgement, and its Log water keeps working. `--auditions=play` plays them in turn for recordings. The chosen candidates move into the screens; the rest are deleted.
- **System controls:** settings, the session's equipment and the block editor use the system switch on the phone (`LabelledSwitch`); the Log water sheet rests at half height with the system grabber.
- **The write audit** (drive: `completion/write-audit.md`): of 63 writes a member can make, 3 change the screen at once (set done, block done, pause); 53 wait for the server, 25 of them two or more round trips (like and save wait two with no sign of it). That list is the order for making writes optimistic.

Checked: tempo-api tests 1126 (vocabulary, sounds, units guard); native suite 165/165 and 2/2 with a new test (switches kept, a candidate's tick heard and silent when off, a finished challenge waiting while the page stays usable); `nsh check` unchanged (2,097, all outside these files); lint; a simulator recording of every candidate. Not yet felt or heard on the phone.

### 6bt. Voice notes, everything in chat arrives with the Trainer, log cards, auditions round two (November 23)

- **Voice notes** (8832379f): a Trainer voice note is made the first time it is played (`POST /conversation/messages/:messageId/voice`), stored on its message under CAS, one generation shared by concurrent first plays. Every recap message carries one. Native playback goes through the host's voice service, so the member's music ducks; the note shows its waveform and transcript. The Trainer decides when to send one (`sendVoiceNote`), told how often its notes are played and how many it has sent; it may send at most 10 in a trailing hour and 24 in eight hours (recaps aside), past which voice is not offered at all. A profile switch turns them off. Personas carry how and when they use voice (`strategy.voiceNoteStrategy`, `personality.voiceNotePatterns`), with a Trainer Studio section; the preview's three first-party personas have theirs.
- **Nothing shows in the conversation without a sender** (83b9aec24a). A finished session, a workout from Apple Health, a post by someone the member follows and a challenge's end each arrive at once as a Trainer message holding the item, the Trainer typing in it; a carried run of the Trainer then writes its words into that message in place, with no push except the day's first post. A day locking rides the Trainer's next message within 36 hours; Right now rides today's greeting; joining a challenge posts the member's own card. The shared conversation store reads the waiting message again until its words come (every 3 s, at most a minute).
- **Log cards** (6e0394dd2a): a tapped weigh-in, water, sleep or habit is the member's card: one large value in their units, where it was kept (Your log, Saved to Apple Health), and what the kind adds (a weigh-in's change and trend, the day's water against today's target as a ring, the night on a bar from 6 PM to 2 PM, a habit's day so far). A meal's estimate leads with its calories. The Trainer's judgement is the reply.
- **Auditions, round two** (00c93fd057; drive: `completion/auditions-2-simulator.mp4`): food sent, messages, a workout finished into the conversation, the start countdown, an onboarding answer, pricing (plan, subscribed, waiting days), the medal (spin in, flip, drag to spin), the streak and a voice note arriving, two or three candidates each. `--auditions=play2` plays them in turn.

Checked: tempo-api 1129, tempo-runtime 306, web 580, ai-flow 177, tonetempo-app 56; native suite 168/168 and 2/2; `nsh check` unchanged (2,097); lint; CI green on 83b9aec24a and 6e0394dd2a; a simulator recording of round two. Not yet: a voice note heard on the phone with music playing, the live Trainer writing a carried message on the preview, the cards and candidates seen on the phone.

### 6bu. NSH 0.8.0 (December 2)

- **Pinned:** the CLI, the OTA publisher (Linux archive sha256 `fe6790b0…`, `minRuntime` 0.8.0) and the `nsh-core`, `nsh-base` and `nsh-platform-ios` crates are 0.8.0 (checksums in the spike's README); Rust stays 1.97.
- **What 0.7 and 0.8 broke here, and how it is handled:** the system `Switch` left `nsh/mobile` for the `nsh-system-controls` nshm (0.2.0, in the app's `nsh.json` and `nsh.lock`). The embedded host registers its UI set and UIKit components itself (`tonetempo_nsh_init`), as only hosts the CLI generates do that. The global `WebSocket` (dictation, the front desk check-in) needs the `websocket` feature: on in `nsh-platform-ios`'s defaults, now named in the embed. `Notifications.on("press")` (0.7) does not touch the app: it uses no NSH notifications, and NSH installs its notification delegate only in its own app delegate, never in an embedding host, on 0.6.1 as on 0.8. A press no longer focusing the pressed control (0.7) leaves the composer as it was: the keyboard stays while typing, drops after Send, and comes up for a challenge part, side by side with a 0.6.1 shell. The sidebar's reveal of an earlier recap now leaves the conversation's newest end itself: under 0.8 the rows it loads landed before `onScroll` reported the scroll and put the list back (the native suite caught it).
- **Host API 7.** A package built with 0.8.0 names host API 7; a 0.6.1 dev shell (host API 6) answers "Update ToneTempo Dev" instead of running it.
- **Workarounds of iOS bugs 0.7 and 0.8 fixed:** the 600 ms wait before the private gym sheet when Find a Base closes is gone: NSH presents the next sheet once the first is down (9 of 9 tries, fixtures and preview). The setup sheet no longer pads itself by the keyboard's height: 0.8's `Sheet` stands on the keyboard (#3330), so the padding lifted it twice. Kept, each tried without on the simulator: the setup sheet's waits before the week's sheet, the gym sheet and the scanner (with no wait, presenting the week's sheet as the setup sheet closes stops the app with UIKit's "already being presented"), the header items' 4 pt lift (still 4 pt low in iOS 26's glass), and the page's `env(keyboard-inset-height)` padding (without it NSH still clears the keyboard, by moving the input, with less room under the composer).

Checked: the engine and the embedded host compile for the simulator and the iPhone; native suite 185/185 and 2/2 on the 0.8.0 CLI; host-grants tests; tempo-api 1142, tempo-runtime 295, web 584; lint rules; `nsh check` reports the same 2,099 type errors under 0.6.1 and 0.8.0 (not new). On the simulator against PR #1613's preview: the conversation with the Trainer, a workout from start to recap, the challenge day, an alarm set from the chat, Health, dictation's socket (`ready`, then `finished` on stop; no words, as the Mac's audio input heard nothing) and the front desk check-in. Not yet: a background push on a phone (the simulator delivers none, to 0.6.1 or 0.8.0), a phone build.

## Asks for NSH upstream

- **`Dialog` should keep its children until its exit animation ends.** It
  returns nothing as soon as `open` is false, so a sheet closed from the app
  (a Cancel or Done button, a save) slides away empty; only the system's own
  swipe keeps the content. Seen frame by frame in 6aq.

1. ~~**Publish `nsh-platform-ios` so it compiles.**~~ Done in 0.5.0: its
   crates.io package compiles. (0.4.0's included `mod speech` from
   `../../nsh-platform-macos/src/speech.rs`, outside the package.)
2. **Record a release in `nsh-compat`.** None is, so no version has the
   compatibility promise to pin to.
3. **A generated host that can grow:** `nsh package` with an app's own
   Info.plist keys (background modes, URL types), entitlements, Swift
   sources, and embedded extensions and Watch apps. Or a documented
   XcodeGen/Xcode template around the embedding, so option A needs no
   hand-built host.
4. **App Rust in the Swift SDK:** a supported way to link an app's crates
   into `NativeShell.xcframework`'s runtime (today: build the `embed` C ABI
   ourselves).
5. **Host-defined capabilities:** grant a host's own services by name in a
   signed package's declaration, as `capabilities.host` does for host
   functions.
6. **Runtime size:** the iOS executable grew from 31.4 MB (0.2.0) to 57.7 MB
   (0.4.0). Feature flags to leave out what an app does not use (speech,
   shaders, code editor, diff, Markdown, plot).
7. **The performance monitor from Swift:** expose `SurfaceOptions::fps` (and
   its readings) through the C ABI and `NshAppView`.
8. **A font import's family name:** let an import (or the theme) name the
   family a face registers under, for fonts with legacy names only.
9. **The dev server and workspace packages:** `nsh run` fails to serve a font
   imported from outside the app's directory (an absolute `asset://Users/…`
   URL). `nsh build` handles it.
10. **Shipping a data file from TSX:** a TSX app cannot ship a file for
    `fetch(asset:/…)` (a `.json` import is bundled). Something like Vite's
    `?url` import.
11. **Theme reaches native bar buttons:** SF Symbol bar buttons take the
    system tint, not the theme's `primary`.
12. **`nsh test --target ios` with a large app:** the development host
    connects, drops and reconnects without finishing the load of the
    route host's 11 MB bundle ("the host left"). It also has no device
    option: it takes the first booted simulator.
13. **Popovers from the navigation bar:** a `Popover` whose trigger is in a
    `NavPage` header slot is placed at the window's top-left.
14. **`structuredClone`:** QuickJS in NSH does not define it; Bun and the
    browsers do, and shared code (the router's query cache) relies on it.
15. **`Intl` constructors called as functions:** `Intl.DateTimeFormat()`
    without `new` throws "must be called with new" in NSH's QuickJS; the
    specification allows it.
16. **Tall rows in an inverted `List`:** a row taller than the viewport
    makes the list lose its distance from the end when rows arrive.
17. **`aspectRatio` with `flex: 1` in a row:** the cell does not take its
    height from the width flex gives it.
18. **Custom bar button views in iOS 26's glass:** a `headerLeft` /
    `headerRight` view sits about 4 pt below the centre of the glass
    capsule UIKit draws around it (still so in 0.8).
19. **`List.scrollToEnd` on an inverted list:** it goes to the oldest end;
    the newest end takes `scrollToIndex({ index: 0 })`. Say which end in
    the docs, or add a `scrollToStart`.
20. **Several native bar button symbols.** `headerRightSymbol` takes one
    SF Symbol; a second action (the profile's Settings beside Search) has
    to be an app view in the bar, which iOS 26's glass does not centre.
21. **`nsh test` crashes on a `waitFor` that times out after a back
    navigation:** the runner segfaults instead of failing the test (seen
    waiting for a tab's text that a remade page had not shown yet).
22. **`Command` keeps taps while searching:** its list has no
    `keyboardShouldPersistTaps`, so the first tap on a result only closes
    the keyboard (a search list should act on it).
23. **Ducking in `Video`'s `audioSession`:** `mixWithOthers` only; a
    spoken clip over the member's own music needs `.duckOthers` (and
    `.interruptSpokenAudioAndMixWithOthers`), which the app now gets from
    its own Swift (6ag).
24. **`nsh test` gestures inside a page sheet:** a horizontal drag on a
    swipeable row in a `Dialog` sheet opened from a `Carousel` slide does not
    reach the row (the sheet's view still sits under the carousel).
25. **An app's assets outside its directory (0.5):** the bundler refuses any
    file an app imports from outside its entry's directory. A workspace's
    shared UI and fonts live in their own packages, so the app gathers them
    into one folder and copies the fonts in. Let `nsh.json` name more asset
    roots (a package's `fonts/`), or follow the imports' resolution as 0.4
    did for `nsh build`.
26. **`nsh test`'s covered check and transforms (0.5):** a press is refused
    when another view covers its point, apparently judged by frames before
    transforms (as `measure` documents for its own readings).
    A view translated out of the way (a sliding card) still covers what it
    left. The point should be tested as it is drawn.
27. **Bar items that follow state on iOS:** a `headerRight` view's later
    changes (a class, a child) do not reach the drawn bar item; only making
    the item again does. And a `headerRightSymbol` cannot take the theme's
    colour or a badge (see 11), so a symbol cannot say "this asks".
28. **`Dialog` `onClose` headless:** iOS calls it once a sheet has gone,
    which an app needs before it presents the next sheet. Headless
    `nsh test` does not call it when the app closes the dialog (`open`
    false), so apps fall back to a timer that the tests do not exercise.
29. **A modal asked for as a `Sheet` closes (0.8):** presenting a page sheet
    in the same turn a `Sheet` closes stops the app with UIKit's "Application
    tried to present modally a view controller … that is already being
    presented" (`ModalHost::present` from `present_waiting`). A `Dialog`
    closing is queued correctly; the app waits 600 ms after a `Sheet`.

## Not measured

- **On-device numbers.** Everything before Stage 4 is headless on a desktop
  CPU or the throttled wasm proxy, and Stages 4 to 5 are the iOS 26.1
  simulator. Repeat `App.test.tsx` and `package-app/` with
  `nsh test --target ios`, and the Apple project's footprint readings, on the
  oldest iPhone that runs iOS 26.
- The QuickJS heap footprint of the 11 MB bundle and its cache, against NSH's
  default 256 MB heap limit.
- Bytecode load time on a device. The web proxy runs the package's bytecode;
  native `nsh test` evaluates source.
- NSH rendering on a device. Headless commit times are measured
  ([Stage 3](#stage-3-the-hard-router-features-in-nsh)); a device's native
  view creation and layout are not.
- Development-mode cost (`immutable` deep-freeze). Production mode was measured.
- Event streams (`RenderStatusStream`) and deferred outlets. ToneTempo's route tree
  declares no deferred outlet, so `deferred-runtime` was audited for globals but not
  timed.
