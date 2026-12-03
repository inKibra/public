# Repository-Native Audit Tooling

Use this map instead of upstream generic browser, device, server, authentication, or artifact scripts.

## Web interaction

Read the harness browser automation instructions before driving a web interface.

- Reuse the human’s Chrome context and authentication. Control an existing tab only when the human identifies it for the audit; otherwise create an audit-owned non-headless tab in that context.
- Observe the accessibility snapshot before choosing selectors.
- Capture screenshots for appearance and snapshots for semantics.
- Read console output after each primary action.
- Record network evidence when an action appears silent or fails.
- Re-observe after navigation or rerender because element references become stale.

Prefer element-level screenshots to external crop tooling. Capture a full-page or viewport screenshot alongside each element image so the reviewer retains context.

## Native and Tauri interaction

Read the harness native-device automation instructions before navigating Apple or Android applications. Load `skill://tauri-ios` for Tauri iOS build, launch, plugin, simulator, or device work.

- Do not shut down a simulator you did not clearly start for this session.
- Use platform snapshots and accessibility hierarchies.
- Capture actual device dimensions and orientation.
- Label simulator evidence separately from hardware-only behavior.

## Services

Follow the repository’s `AGENTS.md` process contract:

- start and stop declared services with the workspace's service commands;
- use package scripts for supported setup and validation;
- never hand-launch app servers, watchers, databases, or build substitutes;
- never kill or signal arbitrary PIDs.

Missing `.env`, placeholder configuration, generated styling, or required setup output is a human setup blocker—not permission to invent infrastructure.

## Authentication

Use the repository's session workflow for private routes when it has one.

- Prefer the existing authenticated Chrome context. Use an already authenticated tab only when the human identifies it for this audit; otherwise create an audit-owned tab in that context.
- Use the supported CLI impersonation flow only for existing signed-in QA accounts and approved local/dev hosts.
- Keep role sessions on separate hostnames or isolated contexts when possible.
- If auth expires mid-journey, capture the visible experience and mark subsequent coverage blocked until the correct session is restored.
- A route reviewed as a login page is not evidence for its authenticated product state.

## Role and data scenarios

Prefer, in order:

1. Existing named throwaway QA data with known ownership.
2. Canonical repository seed/fixture workflow.
3. Canonical Storybook state using real components and typed fixtures.
4. Read-only inspection of existing shared data.

Never create a parallel seed system for an audit. Never mutate production or ambiguous shared records to reach a visual state.

Storybook proves isolated component behavior and visual states. It does not prove routing, authentication, persistence, or cross-role handoffs.

## Evidence storage

For conversation-scale reviews, temporary screenshot paths plus explicit references in the final response are sufficient.

When the user requests a persistent report, review guide, or shareable evidence set, use the host workspace's artifact contract when one is available. Otherwise, use the destination and format the user requested. Do not invent a competing audit directory or create Markdown files merely because an audit ran.

A persistent evidence set should preserve:

```text
[persona]/[journey]/
  01-entry-desktop.png
  02-action-desktop.png
  03-result-desktop.png
  01-entry-mobile.png
  interaction-manifest.*
  console-network-evidence.*
  fresh-eyes-review.*
```

Use descriptive names; screenshot ordering must be clear without relying on file modification time.

## Lighthouse

First inspect repository package scripts and dependencies for an existing Lighthouse/LHCI path. Use it when present.

If no repository path exists:

- Chrome DevTools Lighthouse is acceptable as a human-assisted browser path;
- do not install `lighthouse`, `@lhci/cli`, axe-core, a browser extension, or another scanner incidentally;
- do not use `npx lighthouse`, because it downloads an unowned runtime;
- report `Lighthouse: not configured` and continue manual accessibility coverage.

Authenticated audits must prove the Lighthouse target is the intended page. A score from an unauthenticated redirect is invalid.

## Independent agents

The main session owns browser continuity. Fresh reviewers inspect completed screenshot evidence; they do not drive the shared authenticated browser.

Use a fresh UI/design-specialized agent when available. If that agent class fails or is unavailable, use a fresh general reviewer with the neutral prompt from `fresh-eyes-review.md`. Do not provide conversation history or expected findings.

A reviewer completion is not acceptance. Confirm that it inspected every supplied state and grounded observations in visible evidence.
