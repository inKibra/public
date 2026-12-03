# Audit Method

Use this reference for Journey and Release modes.

## Task-thread inventory

Describe each thread as an outcome in the actor’s language:

```text
Actor: first-time shop owner
Job: prepare a physical shop and submit it for marketplace approval
Start: signed in on mobile, no location selected
End: submission is acknowledged and the owner knows who acts next
```

Avoid route-shaped threads such as “check Overview, Locations, and Settings.” Navigation is evidence about whether the task is discoverable, not the definition of the task.

## Interaction manifest

Record entries as the work occurs:

| Time | Actor intent | Action | Visible result | Evidence | Confidence/hesitation |
| --- | --- | --- | --- | --- | --- |
| 14:05:02 | Find shop setup | Opened Locations from mobile navigation | Location list appeared | `01-locations.png` | Label was clear |
| 14:05:18 | Add stock | Opened Guided Shop Setup | Photo explanation appeared | `02-setup-entry.png` | Unsure whether photos were required |

Each primary task needs:

- entry screenshot;
- at least one real navigation or input action;
- primary action or closest safe reversible equivalent;
- pending/result screenshot when the state exists;
- console/network observation after the primary action;
- clear end-state verification;
- return-path verification for A → B → A journeys.

Do not batch-create timestamps or describe actions that were not performed.

## State matrix

Choose states based on user likelihood and risk, not mechanical completeness:

| State | Product question |
| --- | --- |
| First use | Can the person infer the purpose without internal help? |
| Empty | Does the screen explain why it is empty and how to change that? |
| Populated | Can the person scan, prioritize, and distinguish items? |
| Long/awkward data | Do real names, addresses, translations, and counts remain legible? |
| Loading | Is progress visible and are duplicate actions prevented? |
| Error | Does the person understand what failed, what remains safe, and how to recover? |
| Disabled/unavailable | Is the reason visible before the person tries? |
| Success | Is completion unmistakable and is the next owner/action clear? |
| Return | Does the originating surface reflect the completed change? |
| Restricted role | Does the product explain the role boundary without exposing dead controls? |

Use canonical Storybook states when a live state is unsafe or impractical. Label isolated screenshots as `Storybook`, never `Live journey`.

## Heuristic lenses

Apply these after walking the task. Each lens must connect to an observed moment:

1. **Status:** Did the person know what the system was doing and whether it finished?
2. **Real-world language:** Did labels match the person’s vocabulary rather than entities, IDs, payloads, or workflow statuses?
3. **Control and recovery:** Could the person cancel, go back, revise, or recover without fear?
4. **Consistency:** Did similar actions and states behave alike?
5. **Prevention:** Did the interface prevent predictable mistakes before submission?
6. **Recognition:** Were valid choices visible instead of requiring memory or internal knowledge?
7. **Efficiency:** Did returning users gain speed without hiding the path from newcomers?
8. **Focus:** Did hierarchy emphasize the job rather than implementation detail?
9. **Recovery:** Did errors explain the failed action, preserved state, and next step?
10. **Guidance:** Was help available at the decision point where it was needed?

Do not create one finding per heuristic. Multiple lenses often describe one root experience.

## First-time and returning-user passes

For a first-time pass, assume no source access, internal documentation, shared vocabulary, or colleague guidance. Record every point where success depends on any of those.

For a returning pass, repeat the task and evaluate:

- whether the path is faster;
- whether previous state is remembered appropriately;
- whether recent changes and pending work are visible;
- whether repeated confirmations or explanations become friction.

## Product-level metrics

Use lightweight task metrics when helpful:

- task completed / partially completed / blocked;
- number of meaningful decisions;
- wrong turns and recovery actions;
- unexplained waits;
- places external help was needed;
- confidence at completion: clear / uncertain / misleading.

Do not turn the audit into synthetic precision. A screenshot-backed hesitation is more useful than an invented usability score.
