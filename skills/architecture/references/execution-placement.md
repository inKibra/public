# Execution placement

Where does execution live: client, per-principal server compute, or a shared
service? The repository's preference is a thin server — but thin-server is
about **authority geometry, not geography**. Separate what must be trusted
from what can be derived, and place each accordingly. Answer the placement
question when the feature actually has distributed or long-lived state;
there is no required plan table or review gate.

## Thin server does not mean wasteful persistence

Keep the two boundaries separate:

- **Database → server:** push the server operation's declared predicates,
  ordering, and limits through the canonical persistence/query owner. The
  backend should not materialize rows it does not need and discard them in
  memory.
- **Server → client:** preserve the API's established authority placement. A
  successful mutation normally returns only the canonical object it created or
  modified. The client requests other domain objects through their owning
  routes and performs view filtering, sorting, projection, and other
  derivation. Response metadata is reserved for non-domain response adjuncts,
  such as pagination data or a scoped access token needed to use a returned
  object. Never put additional domain objects in metadata. Backend handlers
  and route contracts are shaped around domain objects/types and operations;
  clients compose them into pages. The backend never models pages, screens,
  component trees, or hydration needs.

Query pushdown implements an existing server operation efficiently; it does
not authorize moving client-owned work onto the server. Good domain design
keeps client follow-up requests reasonable without creating page-specific
backend operations or response bundles.

## The instruction state model

When a feature needs replayable instruction-driven state, model it as a
deterministic fold over an ordered log. The log is authoritative; derived
state is a projection. Do not introduce an instruction log or extra runtime
for ordinary CRUD merely to follow this pattern.

## The four referee roles

For that instruction-driven design, distinguish four responsibilities:

| Role | Job | Wants to live |
| --- | --- | --- |
| Sequencer | Assign total order to instructions | user-near |
| Admission | Validate envelopes before entry: auth, quota, rate, size | user-near, before our infrastructure |
| Durability | Own the instruction log; all other state is a projection | data-near |
| Effect referee | Validate anything escaping the state machine: cross-principal writes, money, external side effects | data-near |

Everything else — engines, folds, projections, queries — is derived work and
belongs at the edge.

## The placement ladder

Engines run at the **most principal-local host that satisfies the liveness
requirement**:

1. **User device.** The client runs the engine, submits instructions,
   rebuilds state from the log. Requires a client online.
2. **Per-principal isolated compute, server-side** (actor-per-entity,
   single-writer cells over a thin coordination substrate). Required when
   work must continue with no client online. Prefer the narrowest existing
   host that satisfies that liveness requirement.
3. **Shared service.** Appropriate for actual cross-principal invariants,
   secret-dependent validation or non-deterministic dependencies. Use the
   concrete need, not a default diagram, to justify shared execution.

## Count semantic runtimes, not machines

Each host interpreting domain instructions carries their semantic contract.
Envelope-only infrastructure need not become another domain implementation.
Do not add runtime replicas or compatibility/version-negotiation machinery
for hypothetical deployment combinations; current components move together.

Referee *bookkeeping* (sequence counters, unacked buffers, quota state) is
not semantic state. Domain state is — and domain state lives where the
repository's migration tooling runs (Postgres), never lazily-migrated
per-object in a rented runtime's storage.

## Buy vs build the referee

Rent the referee unless one of two named constraints forbids it:

- **Data gravity** — transitions must commit atomically (or
  cursor-idempotently) with Postgres state the rest of the system owns.
- **Compute shape** — the engine's work does not fit invocation-bounded
  runtimes (e.g. LLM tool loops).

Use the actual data/compute constraint to select existing infrastructure.
These responsibilities may be hosted separately when the feature needs it;
do not split them merely to populate a design table.

## Discipline clauses

- **Single door.** A sequencer's ordering is real only if every producer —
  internal jobs included — routes through it. Two ingress paths make the
  ordering decorative.
- **Idempotent fold.** Consumers apply instructions dedup-keyed by sequence
  or stable identity, checked inside the domain transaction. The honest
  contract is at-least-once delivery plus a monotonic cursor; "atomic ack"
  across two stores is a myth.
- **No speculative infrastructure.** Add infrastructure only for a concrete
  requested requirement or observed constraint. Do not spend the task
  designing hypothetical doormen, buffers or fairness systems.

## Repository precedents

- Client playback and view derivation can remain on the user device while
  the domain server owns authorization and durable records.
- Long-running agent execution needs server-side liveness and its actual
  transactional and effect boundaries.

Use current source and maintained design docs for exact wiring. Task histories
are not a substitute for current architecture.
