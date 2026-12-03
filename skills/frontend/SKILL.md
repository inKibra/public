---
name: frontend
description: Build and verify domain-owned React UI with Panda CSS, page-owned data loading, canonical props and real component/page stories. Follow the repository's design canon; load Storybook mechanics on demand.
---

# Frontend

Before any UI, component or styling work, read the repository's design canon, as its root instructions name it, and its component-ownership rules. The canon governs design and semantic component contracts; this skill supplies engineering mechanics, not a competing aesthetic. Apply the canon's semantic-component definition and selection ladder before designing an API.

Use clear hierarchy, intentional spacing/typography and optical alignment. Accessibility is correctness: semantic controls, labels, keyboard interaction, visible focus, readable contrast and appropriate reduced-motion behavior. Polish with restraint; no universal font bans, mandatory staggered entrances, shadows instead of every border, or fixed press-scale values for every control. Motion should clarify state and remain responsive/interruptible. Specify transition properties, not transition: all; avoid speculative will-change. Use stable numeric layout where changing numbers would otherwise shift controls.

## Ownership

Reusable semantic components belong in the repository's shared UI package; domain-facing pages own product mapping, routing, state and composition. A product-named composition is not a substitute for the canon's semantic contract. Shared UI may preserve opaque generic IDs but must not import product domain types. Reuse real public components rather than fork them in an app or story.

Props representing domain/API/SDK data import or derive the canonical contract. An intentional view model needs an explicit mapping; purely visual state can stay local. Use skill://type-system for IDs, discriminants, absence and boundary types.

Pages own fetching, effects and refresh cadence. Presentational components receive data and `on*` intent callbacks, not an API surface. Passing a freshly constructed API object into an effect-owning child can create request/cancellation loops when the child reports fetched data back to its parent; memoizing that object alone does not correct ownership. Keep route clients and capability selection at the page boundary, including for mounted-but-closed sheets. Verify request cadence with the surface both open and closed when changing its loading lifecycle.

## React and Panda

In Panda packages:

- Static styles live in sibling `*.css.ts` files using package-local generated `styled-system/css` helpers.
- Use css for one-off classes, cva for finite variants, cx for composition, and derive recipe props with RecipeVariantProps.
- Import styles as `import * as styles from './component-name.css'` and use className.
- Keep Panda values statically analyzable: literals, design tokens or CSS custom properties. Runtime measurements, drag coordinates and high-frequency animation values belong in React/motion style, not dynamically generated classes.
- Use the package's existing panda:codegen script when changing style inputs. Missing generated output from incomplete setup belongs to canonical materialization, not a substitute styling system.
- Don't add Emotion imports, css props or jsxImportSource to Panda packages. Existing legacy Emotion packages do not establish a new Panda convention.

Use kebab-case .tsx files, PascalCase components and local `[ComponentName]Props` types unless another module needs them exported. Prefer grid when the layout fits it. Don't use JSX IIFEs or hide them in useMemo; use direct render logic or a meaningful component extraction.

## Stories and verification

Create a story by default for a new or materially changed component **and page**, showing how to use it and what it can do. Render the real implementation, not a demo reconstruction. Put controls in Storybook chrome and explanations in supported metadata/docs, never in extra canvas panels or prose.

Colocate `component-name.story.tsx` with `component-name.tsx`, and page stories
with their page, by default. Follow the owning Storybook discovery configuration
where it already has a different layout; shared fixtures belong to the package
test-fixture owner. The [Storybook reference](references/storybook.md) shows the
current colocated and configured-exception patterns.

Use `@testing-library/react` for component/hook interaction and state contracts,
with real components/providers, accessible queries and the package's DOM setup.
See [React Testing Library](../testing/references/react-testing-library.md).
This complements actual browser/Storybook verification; it does not prove
layout or visual polish. Stub policy stays in `skill://testing`.

Load [Storybook authoring](references/storybook.md) for the actual repository APIs. Inspect and interact with the changed surface; compilation isn't visual or functional proof. Use meaningful comparisons to distinguish intentional changes from regressions, without mandatory baseline-approval ceremony. Follow skill://testing for lasting regression coverage.

For completion signoff, run the applicable checks and inspect actual content geometry and interaction before a product UX review. Use `skill://product-ux-audit` for independent UX assessment when requested or useful; diagnostic UX reviews may investigate an already-broken surface without waiting for checks. DOM assertions alone do not establish legibility or visual quality.
