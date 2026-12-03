# Fresh-Eyes Screenshot Review

Use an independent reviewer after each audited journey. The reviewer is intentionally unprimed: implementation knowledge makes internal vocabulary and weak hierarchy look normal.

## Evidence package

Provide:

- one sentence naming the persona and job;
- the complete ordered screenshot sequence;
- desktop and mobile sequences when both were audited;
- full-screen context plus element-level screenshots for dense or ambiguous regions;
- state labels only: `entry`, `opened`, `editing`, `pending`, `success`, `error`, `returned`.

Do not provide:

- expected defects;
- source files or component names;
- capability matrices;
- engineering constraints;
- the primary auditor’s findings;
- screenshots curated to show only the strongest state.

## Neutral prompt

```text
Fresh product critique. You have no project backstory and must judge only the supplied screenshots.

Persona: [role, experience, context]
Job: [outcome in the person’s language]

Inspect the screenshots in order. For each state, state:
1. What you believe the screen is for.
2. What receives your attention first.
3. What you would do next and why.
4. What you do not understand or would hesitate over.
5. What appears inactive, dangerous, unfinished, or unexpectedly technical.
6. Whether the result of the previous action is clear.

Then assess the complete journey:
- Could this persona finish without internal help?
- Where would they make a wrong choice?
- Does the ending feel complete and trustworthy?
- What single change would make the task substantially clearer?

Separate visible evidence from inference. Give each observation High, Medium, or Low confidence. Do not infer source code or architecture.
```

## Visual-design supplement

For visually dense or polish-focused work, ask separately:

- Is the primary action visually unmistakable?
- Does hierarchy follow the user’s decision order?
- Are related controls grouped and unrelated controls separated?
- Are density, spacing, typography, and contrast appropriate for the task and device?
- Do empty, loading, error, and success states feel like the same product?
- Does anything look like scaffolding, developer tooling, or an unfinished demo?

Keep taste notes below comprehension and task-impact findings.

## Synthesis

Compare independent observations with the interaction manifest:

| Outcome | Treatment |
| --- | --- |
| Both reviewers observed the same confusion | Strong finding |
| Fresh reviewer found a high-confidence issue | Reopen the live state and inspect it |
| Primary auditor found friction absent from still images | Keep when interaction evidence proves it |
| Only a taste preference differs | Record only if it affects hierarchy, trust, or consistency |
| Reviewer misunderstood screenshot chronology | Improve evidence labeling and rerun; do not dismiss silently |

Before publishing the final list, send finding titles and evidence—not source explanations—to a fresh reviewer. Ask it to mark:

- **Keep:** specific to this persona, job, and surface.
- **Generic:** advice that could apply to almost any product.
- **Duplicate:** another finding describes the same user consequence.

Drop Generic and Duplicate rows. Preserve disagreement notes when they materially affect priority.
