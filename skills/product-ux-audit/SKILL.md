---
name: product-ux-audit
description: Interaction-first product and UX review of live web, mobile, or native journeys, supplied interface screenshots, and moderated usability research plans. Use whenever the user asks to dogfood, critique, walkthrough, QA, audit, review, or assess the clarity, usability, visual quality, accessibility, responsiveness, onboarding, role-based experience, or research protocol of a user-facing interface. Drive the real product when the selected mode requires it, lock the persona and job, capture or inspect screenshot evidence, obtain an independent unprimed critique, and keep backend/code-review concerns out of primary UX findings unless a user can directly observe them.
---

# Product UX Audit

Review the product a person experiences, not the implementation an engineer can inspect.

A product finding begins with something a user can see, understand, attempt, misinterpret, or feel. Source inspection may explain that finding afterward; it never substitutes for using the product.

## Select the audit depth

Choose the smallest mode that satisfies the request:

| Mode | Use for | Required evidence |
| --- | --- | --- |
| **Visual critique** | Supplied screenshot or single-surface review | Supplied full-context screenshot(s), plus detail or component images where supplied or necessary, viewport/state notes, fresh screenshot review |
| **Journey audit** | One actor completing one or more jobs | Real interaction manifest, before/during/after screenshots, fresh-eyes critique, product findings |
| **Release sweep** | Cross-role, pre-launch, “audit everything”, full UX QA | Journey and user-visible state inventory, multiple personas, desktop/mobile, role handoffs, Lighthouse where available, independent synthesis |
| **Research plan** | Planning moderated usability sessions rather than inspecting the current product | Research question, participant profile, neutral tasks, observation guide, synthesis plan |

Do not inflate a focused critique into a release sweep. Do not call an agent walkthrough “user research”; it is an expert product audit until real participants are involved.

### Diagnostic audit versus implementation signoff

Record which purpose the request has before choosing a mode:

- **Diagnostic:** inspect the supplied or live product, including broken states. A screenshot critique, exploratory journey, or research plan does not require prior typechecks, lint, or geometry measurements. Keep its verdict within the selected evidence boundary; it is not implementation acceptance.
- **Implementation signoff:** before starting the acceptance UX pass, require successful affected-package typechecks, design/source lint, direct rendered constraint measurements, and relevant behavioral checks for the current implementation. Record their command/scenario evidence and the surfaces/states covered. If any is missing or failing, mark signoff blocked; a diagnostic audit may still proceed with that label.

Geometry proof must measure the declared relationship after fonts/assets are ready: actual visible icon/logo bounds, centering, equal sizes, containment/no clipping, usable tracks, full content fit, and state stability where required. Positively locate every required target; empty locators, wrapper dimensions, CSS flags, screenshots, and a clean build cannot substitute for those assertions. A readable violated fallback is not a satisfied composition.

Passing those prerequisites does not pass UX. Conduct the independent fresh-eyes review below and let user comprehension, accessibility, and task completion reject the result. Any UX-driven code change invalidates the affected earlier measurements/checks; rerun them before renewed acceptance review.

Examples: “The build is green; sign off these resized logos” still needs visible-logo measurements and the other affected checks. “Critique this screenshot of the broken page” remains a valid diagnostic Visual critique without build access. “The UX fix changed text wrapping” requires renewed affected fit/behavior/static checks before signoff.

### Mode branches

**Visual critique from supplied screenshots:** Treat the supplied images as the complete evidence boundary. Record their viewport/state provenance, inspect every supplied full-context and detail image, run the fresh-eyes review, and publish only visible comprehension, hierarchy, consistency, trust, and polish findings. Skip live interaction, console, network, semantic-tree, and interaction-manifest requirements unless a live surface is also available. Scope the verdict to the supplied visual evidence; disclose absent detail images as a coverage limitation rather than inventing or requiring unavailable evidence. Missing live tooling alone does not make this mode Incomplete.

**Research plan:** Stop before the live-audit phases. Produce a research question, participant criteria, neutral task scenario, consent and safe-data plan, moderator and assistance protocol, observation measures, and qualitative synthesis plan. Do not open the product or issue a verdict about its current UX.

Journey audits and Release sweeps continue through the phases below. Derive release coverage from natural entry points, persona jobs, and observable lifecycle states—not source routes or API inventories.

## Load the surface owner

- Web or authenticated browser journey: use the harness browser automation with the human’s existing Chrome session, following its browser tool instructions.
- iOS, Android, macOS, tvOS, or Tauri surface: use the harness native-device automation and read its tool instructions first; also load `skill://tauri-ios` when its build/runtime workflow applies.
- Storybook or isolated visual states: load `skill://frontend/references/storybook.md`; render real components with canonical typed fixtures.
- Authenticated route or a 401/403 investigation: load the repository's session workflow (how it signs a test account in) when it has one.
- Persistent evidence artifact: follow the host workspace's artifact contract.

Use the workspace's declared services and package scripts. Never improvise a server, substitute infrastructure, or launch a fresh unauthenticated browser for an authenticated audit.

## Safety boundary

Read-only exploration is the default. Safe reversible mutations are allowed only in clearly named throwaway QA data.

Ask before any action that can:

- publish, reject, approve, delete, charge, pay, or change production-visible state;
- invite, email, message, notify, or otherwise contact a real person;
- mutate shared data whose ownership is unclear;
- leave a durable role, membership, billing, or access-control change.

Never install a package, extension, browser binary, or remote script as an incidental audit step. Never inject axe-core or another scanner from a CDN. Lighthouse may use axe-core internally; that is acceptable when Lighthouse is run through an approved local/browser path.

## Phase 1 — Lock the person and job

Before touching the UI, record:

- **Actor:** role and authority.
- **Job:** the concrete outcome they need, expressed without product navigation labels.
- **Context:** first-time or returning, time pressure, emotional state, technical comfort.
- **Device:** desktop/mobile/native, viewport or device model, pointer/keyboard/touch.
- **Starting condition:** entry URL, account, data state, and any known prerequisite.

Derive these from the request and product context. Ask only when materially different personas or jobs would change the audit.

Build task threads, not feature lists. “Prepare my shop and submit it” is a thread. “Visit Overview, Locations, Settings” is not.

Read `references/audit-method.md` for the interaction and state protocol.

## Phase 2 — Prove the interactive audit tools

For Journey audits and Release sweeps, demonstrate:

1. One real screenshot.
2. One accessibility snapshot or semantic tree.
3. One console read.
4. One interaction with a visible result.

If authenticated state, screenshot capture, or interaction is unavailable, fix the connection or mark the affected journey **Incomplete**. Do not replace the blocked journey with source review and present it as exercised.

## Phase 3 — Walk the task

Start from the actor’s natural entry point. Behave as the persona would:

1. Capture the initial screen before interacting.
2. State what appears to be the page purpose and primary action.
3. Attempt the task through visible affordances; do not deep-link around confusing navigation.
4. Capture every meaningful state transition: opened, editing, pending, success, empty, error, denied, returned.
5. Record hesitation, ambiguity, wrong turns, recovery cost, and confidence.
6. Read console/network evidence after primary actions, but keep technical noise out of product findings unless it affected the journey.
7. Return to the originating surface and verify the completed state is reflected without special knowledge.
8. End by answering as the persona: Was completion unmistakable? Would I know what happens next? Would I trust this product?

For every audited journey, maintain an interaction manifest with timestamps, action, visible result, screenshot path, and any blocked step. Evidence must reflect actual tool calls; never reconstruct a manifest afterward.

## Phase 4 — Cover meaningful states

For each major surface, inspect the states a real user is likely to encounter:

- first use and returning use;
- empty, one item, populated, and long/awkward content;
- loading or delayed response;
- validation failure and recoverable error;
- disabled or unavailable capability;
- success and post-success return;
- authorized, restricted, and unauthenticated entry where relevant;
- desktop and mobile for responsive web surfaces.

Prefer the live application. Use canonical Storybook stories or fixtures for otherwise unreachable visual states, and label that evidence as isolated-state coverage rather than end-to-end proof.

Release sweeps must include role #1/founder, an invited or partially configured user, and a later populated-workspace user when those lifecycle positions materially differ.

## Phase 5 — Product accessibility

Accessibility supports the product review; it does not replace it.

Perform the native checks in `references/accessibility.md`:

- keyboard-only completion;
- visible and logical focus;
- browser/platform accessibility tree;
- zoom, reflow, text growth, and touch targets;
- reduced motion and color-independent meaning;
- VoiceOver or Android platform checks when explicitly exercised.

Run Lighthouse as the default automated web baseline when an approved local or Chrome path exists. Do not use `npx` to download it during the audit. Do not claim Lighthouse coverage when it only audited a login page or fresh unauthenticated context. A Lighthouse score is supporting evidence, never a product verdict or WCAG certification.

## Phase 6 — Independent fresh-eyes critique

After each journey, obtain an independent review from an agent with no project history and no expected defect. Provide only:

- the locked persona and job;
- the complete ordered screenshot set, including weak/error/mobile states;
- a neutral question set from `references/fresh-eyes-review.md`.

Do not provide source locations, implementation plans, the capability matrix, or your own findings. The reviewer must first explain what it believes each screen is for and what it would do next.

Compare the fresh review with the walkthrough:

- overlap is strong evidence;
- novel high-confidence confusion requires reinspection;
- taste-only opinions stay low priority unless they affect comprehension, trust, or task completion;
- disagreement is recorded, not silently resolved in favor of the primary auditor.

If no fresh image-capable reviewer is available, mark independent review unavailable. You may perform a separate balanced screenshot pass that records evidence both for and against confusion, but label it as a fallback rather than independent review.

## Phase 7 — Diagnose after observing

Only after drafting visible findings may you inspect source to locate the cause or smallest patch.

Demote a proposed UX finding to a technical appendix when:

- it cannot be reproduced in a screenshot, interaction, or user-visible outcome;
- its title is a source filename, internal entity, or infrastructure concern;
- its severity depends on implementation risk rather than user impact;
- it says something “could fail” without exercising or visibly reproducing it;
- it would apply equally to a headless API.

A technical rule becomes a UX finding only through its visible consequence. “The handler requires the admin role” is technical. “A manager is told to handle requests but has no way to accept one” is a product finding.

## Phase 8 — Publish the product report

Use `references/report-template.md`.

The primary report is ordered by user impact:

1. Verdict and coverage honesty.
2. Screenshot-backed journey filmstrips.
3. Top five product changes.
4. Findings: comprehension, workflow, feedback, visual hierarchy, trust, accessibility.
5. What already feels clear or polished.
6. Blocked or untested states.
7. Technical QA appendix, if useful.

Severity is user-centered:

- **Critical:** the core job cannot be completed or a dangerous outcome is likely.
- **High:** the user is likely to choose wrongly, lose confidence, or cannot understand the state.
- **Medium:** completion requires hesitation, backtracking, experimentation, or external help.
- **Low:** visible polish or minor comprehension cost.

Every finding includes actor, job, screen/state/viewport, reproduction, visible evidence, user interpretation, expected interpretation, consequence, and smallest product change. Put suspected code location last.

Before publishing, give the draft findings to a fresh reviewer to mark **Keep**, **Generic**, or **Duplicate**. Drop generic and duplicate findings. A report dominated by source-level concerns has failed this skill even if those concerns are technically valid.

## Completion contract

A Journey audit or Release sweep is complete only when:

- the requested actor/jobs were actually exercised or explicitly marked blocked;
- screenshot and interaction evidence exists for every primary finding;
- an independent fresh-eyes pass occurred or its fallback is disclosed;
- accessibility coverage states exactly what ran;
- the report separates product UX from technical QA;
- no destructive or externally visible action occurred without approval.

A Visual critique is complete when every finding is grounded in supplied images, evidence limitations are explicit, and a fresh-eyes pass occurred or its fallback is disclosed. A Research plan is complete when its participant, task, moderation, safety, observation, and synthesis protocols are runnable and it makes no unsupported current-product verdict.

Implementation signoff additionally requires the recorded prerequisite gates to remain valid for the reviewed implementation and an independent acceptance UX pass. A completed diagnostic audit never implies those implementation gates passed.

Otherwise the applicable mode is **Incomplete**.

## References

- `references/audit-method.md` — task traversal, state matrix, evidence manifest.
- `references/fresh-eyes-review.md` — neutral independent screenshot-review protocol.
- `references/accessibility.md` — Lighthouse plus native manual accessibility checks.
- `references/report-template.md` — product-first report and finding format.
- `references/repo-tooling.md` — repository-native browser, device, auth, process, and evidence tools.

This workflow synthesizes established usability-testing, heuristic-evaluation, screenshot-critique, and interaction-first audit practices in repository-native form. It does not copy an upstream tool’s runtime dependencies or safety assumptions.
