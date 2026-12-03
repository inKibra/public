# Real component and page stories

Create stories by default for components and pages, demonstrating usage and capabilities. Wrap the actual implementation with the necessary providers, router/app shell and canonical typed fixtures; don't reconstruct its logic in the story.

## Colocate with the real owner

The default pair is `component-name.tsx` and `component-name.story.tsx` in the
same directory; a page's `index.story.tsx` belongs beside its `index.tsx`.
Use the story to import and wrap that owner, never to recreate its logic.
Shared fixtures/utilities belong in the owning package's `__tests__/` fixture
tree; story-only orchestration stays small and does not become a fake app.

Discovery must include the actual story location. A package's
`storybook.config.ts` says where it discovers stories (for example colocated
`components/**/*.story.tsx` plus page stories under its app directories, or a
dedicated `storybook/stories/` directory); follow it rather than adding
undiscovered colocated stories or migrating unrelated stories in a component
task. Check the package's config before choosing the path.

## Use this repository's Storybook

The owner is `@inkibra/storybook`, not an assumed upstream CSF API. Its `StoryVariant` has an AST-extractable `meta` object and a `Story` callback; `StoryProps` supplies onRegisterInput/onOutput/runtime. Inspect the owner's current types and nearby stories before authoring.

- Meta supports id, label, category, tags and components. Use static object literals for discovery.
- Register interactive inputs through onRegisterInput so they render in the Storybook chrome controls host. The runtime disables those controls in capture/test modes.
- Don't invent args/argTypes or a description property that the local owner does not expose. Use supported metadata for labels/organization and adjacent component documentation for longer usage explanations.
- Keep explanatory prose and custom demo controls out of the canvas. The canvas shows the real component/page, not a presentation around it.
- A small controlled-prop adapter is legitimate: connect Storybook input state/callbacks to the real component. Do not duplicate state transitions, rendering logic or business behavior merely to make the story look correct.
- Use the repository-root catalog (`bun run storybook`) to browse package-owned stories; discovery and fixtures remain with their real owners.

Sources: `packages/inkibra/storybook/types.ts`, `discovery/extract.ts` and `runtime/iframe.tsx`. Packages' `storybook.config.ts` files differ (page stories beside pages, or a component-story directory); follow the owning package's discovery config rather than impose one path everywhere.

## Useful states and fixtures

Expose meaningful variations through the existing controls mechanism: ordinary usage, longer content, meaningful empty/error/pending states, and relevant layout constraints. Choose variants that explain the component rather than enumerate every incidental prop combination.

Domain-shaped fixtures use canonical exported types and existing owner constructors/builders or sourced fixtures. No story-only shadow DTOs, casts to make an incomplete instance compile, or fake reimplementation of app behavior. External boundaries can be controlled as needed for isolation; keep real owned components and providers runnable.

Use real media fixtures and the actual app theme/providers. Match the intended viewport and content geometry, and scroll through the entire journey to its final action. A clipped first screen is not proof that a page composition works.

## Verification and comparisons

Exercise the actual controls and interactions; inspect component and page surfaces at relevant sizes. Storybook proves the isolated surface, not persistence or app wiring substituted by fixtures.
For automated component/hook contracts use
[React Testing Library](../../testing/references/react-testing-library.md).
General fixture and `@inkibra/test-support` stub policy lives in
`skill://testing`; an incomplete stub is not valid domain data for a story.

Use before/after captures when they help. Do not call a post-edit screenshot a pre-edit baseline. Investigate unexpected visual changes before updating expectations. Intentional design changes may require correcting an existing snapshot; don't update it simply to make an unintended regression green. No blanket baseline-approval ritual or mandatory new visual test suite.

General fixture/regression standards: `skill://testing`. Styling and design scope: `skill://frontend`.
