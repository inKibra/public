# Product Accessibility Review

Accessibility checks support the journey audit. They do not convert an expert review into WCAG certification.

## Lighthouse baseline

Use Lighthouse as the default automated web baseline when the repository or connected Chrome environment already provides an approved path.

Rules:

- Prefer an existing package script, checked-in configuration, or Chrome DevTools Lighthouse.
- Never use `npx` or another ephemeral installer to download Lighthouse during the audit.
- Never inject axe-core or another scanner from a CDN.
- Confirm the audited document is the intended authenticated product route, not a login page, error page, or unauthenticated fallback.
- Preserve the report or exact category findings when the user requested an audit artifact.
- Report the tested URL, viewport/device mode, authentication state, and Lighthouse version/path.
- Treat the score as a baseline. Report individual failures and manual impact; do not prioritize a numeric score over the journey.

This repository currently may not provide a Lighthouse dependency or script. If no approved path exists, state `Lighthouse: not configured` and continue the manual pass. Do not modify package dependencies unless the user explicitly asks to add Lighthouse tooling.

Lighthouse uses axe-core internally for its accessibility category. That is acceptable here because Lighthouse owns the pinned execution path; the audit skill does not fetch or operate axe-core independently.

## Keyboard journey

Repeat the primary job using only the keyboard:

- Tab and Shift+Tab follow a visible, logical order.
- Enter and Space activate controls according to platform conventions.
- Arrow keys operate tabs, menus, radio groups, and listboxes where expected.
- Focus is visible against every surface.
- Opening a dialog or sheet moves focus inside it.
- Focus cannot escape behind a modal.
- Escape closes dismissible overlays.
- Closing returns focus to the trigger or another logical point.
- Hidden navigation and inactive controls do not receive focus.
- Every step needed for task completion is keyboard reachable.

Capture the first broken focus state and its consequence; do not merely list missing attributes.

## Accessibility tree

Use Playwriter’s accessibility snapshot for web and the platform hierarchy for native apps. Inspect:

- page title and primary heading;
- landmarks and navigation names;
- accessible names for icon-only controls;
- persistent names for inputs, not placeholder-only naming;
- role, value, state, and expanded/selected semantics;
- dialog/modal boundaries and labels;
- live status, error, and completion announcements;
- visual content incorrectly hidden from assistive technology;
- hidden content incorrectly exposed.

A clean tree does not prove the interaction is understandable. Compare semantics with the visible screenshot.

## Zoom, reflow, and text growth

For responsive web journeys, inspect at minimum:

- desktop viewport relevant to the product;
- 375×812 or the target mobile viewport;
- 200% browser zoom;
- 400% zoom or approximately 320 CSS-pixel reflow for core content;
- long names, addresses, counts, and validation copy when available.

Look for horizontal page scrolling, clipped actions, overlapping sticky regions, unreachable sheet controls, truncated labels, and navigation that loses its selected state.

## Touch and pointer targets

Measure important mobile controls using browser/device bounds. Inspect especially:

- icon-only buttons;
- close and overflow controls;
- navigation pills;
- checkboxes and radio rows;
- inline links;
- draggable sheet handles;
- adjacent controls whose hit regions may overlap.

Treat a small target as important when it increases wrong-action risk or prevents completion—not simply because a number missed a guideline.

## Color, contrast, and motion

- Use computed foreground/background colors or Lighthouse findings for questionable contrast.
- Verify status and meaning do not depend on color alone.
- Exercise light/dark themes when both ship.
- Emulate `prefers-reduced-motion: reduce` and confirm essential state remains understandable.
- Inspect forced-colors/high-contrast mode when relevant to the target platform.

## Native platforms

- iOS/macOS: use platform accessibility hierarchy and VoiceOver when actually available.
- Android: use platform hierarchy; Google Accessibility Scanner may supplement an explicit Android audit.
- Do not claim screen-reader coverage from an accessibility tree alone. State whether VoiceOver, TalkBack, or another screen reader was actually used.

## Reporting

Accessibility findings stay in the primary product report when they block or confuse the audited persona. Structural findings without a demonstrated journey impact may live in an accessibility appendix.

Always disclose:

- Lighthouse run/not run and why;
- keyboard journey coverage;
- accessibility-tree coverage;
- viewport/zoom coverage;
- screen reader actually used or not used;
- native platform scanner actually used or not used.
