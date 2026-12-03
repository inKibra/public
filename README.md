# inKibra Open Source

The open source base of [inKibra](https://inkibra.com)'s monorepo: the
foundations, services and tools its products are built on, inKibra Cell (the
platform they run on), and the agent skills that say how code here is built.
Start a monorepo from it: add your own packages beside these.

## Start

```bash
bun install
bun run prepare:schemas   # generated validators for every schemas.ts
bun run check:tsc         # typecheck every package
```

Agents: read [AGENTS.md](./AGENTS.md) first.

## inKibra Cell

[`packages/inkibra-cell`](./packages/inkibra-cell/README.md) runs Workers-style
applications (Durable Objects, R2, D1, queues, containers, AI) on machines you
own, from a bucket of releases: a fleet of nodes, its CLI, and the Cloudflare
compatibility layer.

## Skills

How code in this repository is placed, typed, stored and tested
([`skills/`](./skills)): [architecture](./skills/architecture/SKILL.md), [data-access](./skills/data-access/SKILL.md), [frontend](./skills/frontend/SKILL.md), [product-ux-audit](./skills/product-ux-audit/SKILL.md), [tauri-ios](./skills/tauri-ios/SKILL.md), [testing](./skills/testing/SKILL.md), [type-system](./skills/type-system/SKILL.md).

## Packages

### Foundations

- **@inkibra/api-base** -- Shared API primitives: typed files, session events, remote binary locators, HTTP constants, serializable results, query and file-input helpers
- **@inkibra/build-pack** -- Inkibra shared Bun build plugins (assets resolver, schema loader, etc)
- **@inkibra/crypto-jwt-claim** -- Library for signing and parsing jwt claims
- **@inkibra/dal-connection** -- Typed data access layer: models, indexes, queries and transactions over PostgreSQL (Drizzle; PGlite for development and tests) and SQLite cells
- **@inkibra/environment** -- Typed environment variable reads (string, number, boolean, enum, array) and structured logging setup
- **@inkibra/error-base** -- Structured errors: the defineError() factory and error descriptors
- **@inkibra/filters** -- Canonical filter expression vocabulary: operator constants, per-value-type unions, in-memory matching, and URL DSL serialization
- **@inkibra/instruction-state-model** -- Utilities for creating instructions and views around data that can be safely treated like a finite state machine
- **@inkibra/logger** -- Structured logging (pino) with levels and child loggers
- **@inkibra/observable-cache** -- Observable cache over Immutable.js maps and RxJS streams
- **@inkibra/og** -- Open Graph capture/extract library
- **@inkibra/query-cache** -- Query cache with DSL support, staleness tracking, and SSR hydration
- **@inkibra/router** -- Type-safe routing with Result types, transport layer, and React integration
- **@inkibra/storage-proxy** -- Proxy that keeps object properties in sync with localStorage or sessionStorage
- **@inkibra/storybook** -- AST-based storybook discovery and testing utilities
- **@inkibra/test-support** -- Test collaborators, DOM setup and isolated service fixtures shared by the packages here

### Services

- **@inkibra/cell** -- Cell identity (CellAddress) and cell runtime context types
- **@inkibra/cell-runtime** -- celld and Worker hosting for Inkibra cell modules
- **@inkibra/router-runtime** -- Runtime-neutral server execution for @inkibra/router
- **@inkibra/schema-runtime** -- Runtime for prepared JSON Schema validators: lazy pi-schema compilation, Typia-shaped results and a schema walker for clone, prune and equality.
- **@inkibra/streams-api** -- Isomorphic ordered stream contracts and cell client
- **@inkibra/streams-runtime** -- Hosted SQLite persistence and execution for Inkibra streams
- **@inkibra/workflow-api** -- Isomorphic workflow definitions, contracts, and authoring APIs
- **@inkibra/workflow-runtime** -- Hosted persistence and execution for Inkibra workflows

### Web hosts (Denzel)

- **@inkibra/denzel-bun** -- Bun-native HTTP server and context transport for @inkibra/router
- **@inkibra/denzel-cli** -- Denzel CLI for CDN worker deployment and management
- **@inkibra/denzel-cloudflare** -- Cloudflare Workers runtime adapter for @inkibra/router
- **@inkibra/denzel-workers** -- Cloudflare CDN worker package for denzel deployment system
- **@inkibra/example-web-app** -- Example web app demonstrating @inkibra/router and @inkibra/denzel-bun

### Sites

- **@inkibra/site-driver-cli** -- CLI for compiling and operating Site Driver deployments
- **@inkibra/site-driver-core** -- Shared contracts and header helpers for Site Driver
- **@inkibra/site-driver-react** -- React SSR primitives for Site Driver
- **@inkibra/site-driver-workers** -- Site Driver worker runtime

### Tauri plugins

- **@inkibra/tauri-plugin-alarm-kit** -- AlarmKit alarms and countdowns for Tauri iOS apps
- **@inkibra/tauri-plugin-auth** -- iOS authentication for Tauri apps (ASWebAuthenticationSession with keychain storage)
- **@inkibra/tauri-plugin-camera** -- Native camera capture and photo picking for Tauri iOS apps
- **@inkibra/tauri-plugin-context-menu** -- Native context menus with custom actions for Tauri iOS apps
- **@inkibra/tauri-plugin-example-app** -- Reference Tauri iOS app demonstrating every inKibra Tauri plugin
- **@inkibra/tauri-plugin-geolocation** -- Device position (altitude, heading, speed) for Tauri apps
- **@inkibra/tauri-plugin-haptic-feedback** -- Haptic feedback patterns for Tauri iOS apps
- **@inkibra/tauri-plugin-iap** -- In-app purchases for Tauri iOS apps: products, purchases and subscription validation
- **@inkibra/tauri-plugin-map-display** -- Interactive MapKit maps for Tauri iOS apps
- **@inkibra/tauri-plugin-notifications** -- Push notifications and their permissions for Tauri iOS apps
- **@inkibra/tauri-plugin-ota** -- Over-the-air frontend updates for Tauri iOS apps, without App Store resubmission
- **@inkibra/tauri-plugin-sharing** -- Native iOS sharing (UIActivityViewController) for Tauri apps
- **@inkibra/tauri-plugin-vision** -- On-device subject segmentation (a cutout and its box) with Apple Vision for Tauri iOS apps
- **@inkibra/tauri-plugin-voltra** -- Native Voltra integration for Tauri applications

## License

- `packages/inkibra`: MIT, see [LICENSE](./LICENSE) (each package carries its own copy).
- `packages/inkibra-cell`: the [Functional Source License 1.1, MIT Future License](./packages/inkibra-cell/LICENSE)
  (FSL-1.1-MIT): use it for anything but a competing commercial product or service; each
  version becomes MIT two years after it is published. The crates vendored from
  denoland/celld (`crates/celld`, `crates/logic`, `crates/ltx`) stay Apache-2.0; see its
  [NOTICE](./packages/inkibra-cell/NOTICE).
- `skills/`: MIT.
