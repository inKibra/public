# Product UX Report Template

Lead with the experience. Put implementation diagnosis last.

```markdown
# [Product / journey] UX audit

## Verdict
[Clear / Conditional / Confusing / Blocked / Incomplete]

- Persona: …
- Job: …
- Surface and viewport: …
- Evidence: N interactions, N screenshots
- Fresh-eyes review: completed / fallback / unavailable
- Accessibility: Lighthouse …; keyboard …; tree …; screen reader …
- Blocked coverage: …

## The journey

### 1. [Entry state]
![Entry](path)
- What the person sees: …
- What they likely believe: …
- What they do next: …
- Confidence or hesitation: …

### 2. [Meaningful next state]
![State](path)
…

## Top five product changes

| Priority | Change | Person and job | Why it matters | Evidence |
| --- | --- | --- | --- | --- |
| 1 | … | … | … | screenshot / interaction |

## Findings

### [Severity] [Finding title in user language]
- Actor and job:
- Surface/state/viewport:
- Reproduce:
  1. …
  2. …
- Visible evidence:
- User interpretation:
- Expected interpretation:
- Consequence:
- Smallest product change:
- Fresh-review confidence:
- Evidence: [screenshots, interaction entry]
- Suspected location: [optional, last]

## What already works
- [Specific clear/polished behavior with evidence]

## Independent review synthesis
- Agreements:
- Novel observations rechecked:
- Material disagreements:

## Blocked and untested states
- …

## Technical QA appendix
- [Only source, infrastructure, authorization, transaction, or test concerns that do not belong in the product findings]
```

## Verdict vocabulary

Use words that describe the audited experience:

- **Clear:** the persona completed the job and understood completion; no Critical or High product findings.
- **Conditional:** the core job worked, but important states or devices remain blocked or Medium friction is material.
- **Confusing:** the job technically completed but likely causes a wrong choice, external-help dependency, or low confidence.
- **Blocked:** the persona could not complete the core job because of the product.
- **Incomplete:** tooling, authentication, data, or missing evidence prevented a legitimate verdict.

Do not call an audit `Pass` because source and tests look correct.

## Finding-title test

A strong title can be understood without repository knowledge:

- Strong: “Managers cannot tell how a waiting request becomes theirs.”
- Strong: “Submitting the shop leaves the owner unsure who reviews it next.”
- Weak: “Request handler lacks manager transition.”
- Weak: “Review resolution is non-transactional.”

Move weak technical findings to the appendix unless a reproduced visible consequence supports a rewritten product finding.

## Top-five selection

Rank by:

1. Core-job blockage.
2. Likelihood of a wrong or dangerous action.
3. Comprehension and confidence loss.
4. Frequency across key personas.
5. Improvement leverage across multiple screens.

Do not pad the list. Fewer than five is better when only fewer than five evidence-backed changes matter.

## Positive evidence

Include what already works. Product reviews that report only defects lose the design system’s successful patterns and make prioritization harder. Positive observations need the same specificity as findings: persona, state, and screenshot or interaction evidence.

## Closing product judgment

End with one short paragraph answering:

- Does the product explain itself?
- Does it feel coherent across the journey?
- Does the person finish with confidence?
- What is the dominant feeling: control, momentum, uncertainty, or unfinishedness?

This is a product judgment grounded in the evidence filmstrip, not a generic “looks polished” statement.
