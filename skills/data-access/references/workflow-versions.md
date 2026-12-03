# Changing a deployed workflow

A durable workflow instance is stored state. A deploy that changes a
definition must leave every open instance able to finish. Read this before
changing a function workflow's step names, step order, events, operations or
version.

## What the engine binds to the stored version

Source-observed in `@inkibra/workflow-runtime`; re-check the owner if it has
moved:

- **Definitions resolve by exact `(name, version)`.** The cell resolver and the
  global registry have no aliases or ranges (`workflow-cell-runtime.ts`
  `resolveDefinition`, `workflow-api/registry.ts`). Recovery schedules each open
  instance with its stored version. If that version is not installed, its
  execution job throws `... is not installed` and is retried every
  `WORKFLOW_JOB_RETRY_DELAY_MS` indefinitely. The instance never finishes.
- **Replay is keyed by step name.** Completed steps, sleeps and resolved waits
  are memoized by name (`runtime.ts` function replay). An instance waiting on
  step `A` throws `currently waiting on A, but replay requested B` when the
  installed body reaches a different wait first. Renaming or reordering steps
  breaks instances that have recorded those steps.
- **Versions are copied into events, outputs and operation origins.**
  Received-event identity includes the version. Outputs and their operation
  invocations carry the instance's version. The operation resolver is keyed by
  name → version → operation (`operation.ts`). The output consumer accepts only
  outputs whose `(workflow, version, operation)` is installed; anything else
  stays undelivered. Event admission for an existing instance uses that
  instance's version, not the caller's.
- **`restartTerminal` requires the same version**, and an instance ID stays
  bound to the workflow and version that created it.

## Choose the change

1. **Compatible body change:** keep the version only when every state an open
   instance can be in still replays. That means the same step names in the
   same order up to every recorded wait, the same events, and the same
   operation names and correlation tokens.
2. **Otherwise publish a new version.** New instances start it, and its
   admission path names the new version.
3. **Carry open instances of the old version.** Keep the old version installed
   as a carrier. Its name, version, step names, waits, event declarations,
   operation names and reply correlation stay exactly as recorded, and its
   completion schema still accepts what the old body returns. Change only what
   its steps do. Operation implementations are bound by operation name alone
   (`bindWorkflowOperationImplementation`), so the old operation name can run
   the new steps. The old operation's contract stays in the owning API, with a
   comment explaining why and when to remove it.

Do not relabel stored instances from the old version to the new one. Events,
outputs, admission receipts and operation origins all carry the old version,
and the new body would hit the replay wait conflict above. Do not cancel and
restart either: the instance ID is bound to the old version, and external
effects already applied would run again unless every step is idempotent.

Map semantics honestly where the versions differ. If the new version retries a
step but the old body has no retry, the carrier returns the old reconciliation
outcome. It does not invent a success or a retry.

## Install and verify

- Register the carrier's definition and its operation scope wherever the
  current version is installed: typically one shared installation list, which feeds both the Worker definitions and the Bun authorization
  scopes, plus any fallback definition map.
- Test the deploy transition, not the carrier in isolation:
  1. Admit an instance on the old version and run it until it is waiting on
     its recorded operation.
  2. Recreate the cell runtime from the production installation list.
  3. Deliver the operation through the real resolver and consumer.
  4. Assert that the instance completes, still on the old version.
- Unit-test the carrier's mapping from the new steps' results to the old
  operation result.

## Retire the carrier

Remove the old definition, its operation scope and its contract only when no
instance of that version is open in any environment. Shipping the new version
is not that evidence. If no tooling can show it, say what is unverified rather
than assuming the instances drained.

## Worked example

`billing-webhook@2` replaced v1's single `billing.process-stripe-webhook`
operation with four replay-safe steps. During the transition, `billing-webhook@1`
stayed installed with v1's step names (`receive-provider-event`,
`await-billing-operation`), operation name and `billing-operation:<event id>`
correlation; its operation implementation ran the v2 steps in order and turned a
v2 `retryable-failure` into v1's reconciliation, and both versions were
registered in the host's installation list with a deploy-transition test. The carrier was
removed before any production traffic depended on v1, which is the evidence the
retirement rule asks for; see git history for the carrier itself.
