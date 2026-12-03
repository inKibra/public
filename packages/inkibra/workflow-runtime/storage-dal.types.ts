import type { WorkflowOutputReadiness } from './storage-output-readiness';
import type { ModelBase } from '@inkibra/dal-connection';
import type {
  WorkflowEvent,
  WorkflowInstance,
  WorkflowOutput,
  WorkflowOutputConsumerCheckpoint,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

type WorkflowStorageDocumentBase = Pick<
  ModelBase,
  'id' | 'version' | 'created' | 'modified'
>;

/**
 * `workflow-storage-rows-over-aggregate` Phase 3: this is the persisted
 * aggregate owner — it flattens `WorkflowInstance` directly onto the row
 * (minus `events`/`outputs`, which are no longer part of the document at
 * all) instead of nesting it under a `workflow` field. `version` on
 * `WorkflowStorageDocumentBase` is the row's model/schema version
 * (`ModelBase.version`); the workflow definition's own version string is
 * renamed `workflowVersion` at this boundary to avoid colliding with it.
 */
export type WorkflowInstanceDocumentWire = WorkflowStorageDocumentBase &
  Omit<
    WorkflowInstance<JsonValue>,
    // `events` and `outputs` are already absent from `WorkflowInstance` — they
    // are named here anyway so that reintroducing either on the domain type
    // cannot silently start persisting history back into the instance
    // document, which is the exact shape this goal removed.
    'id' | 'version' | 'created' | 'modified' | 'events' | 'outputs'
  > & {
    type: 'WORKFLOW_INSTANCE';
    workflowVersion: WorkflowInstance<JsonValue>['version'];
  };

export type WorkflowEventDocumentWire = WorkflowStorageDocumentBase & {
  type: 'WORKFLOW_EVENT';
  instanceId: WorkflowEvent['instanceId'];
  eventType: WorkflowEvent['eventType'];
  stageName?: WorkflowEvent['stageName'];
  payload: WorkflowEvent['payload'];
  timestamp: WorkflowEvent['timestamp'];
  /**
   * Authoritative replay-order cursor — backed by a numeric generated DAL
   * column (`workflow-storage-rows-over-aggregate` Phase 3).
   */
  sequence: WorkflowEvent['sequence'];
  /**
   * The correlation token of an `event_received` event, lifted out of
   * `payload` onto the row and backed by an indexed DAL column.
   *
   * Denormalized for one reason: answering "has this instance already received
   * this event?" is the per-dispatch hot path, and the token is the selective
   * part of the identity. Left inside `payload`, that question can only be
   * answered by fetching and decoding every event row for the instance — the
   * linear cost this goal exists to remove. Promoted, it is one indexed lookup.
   *
   * Absent for every other event type, so the column is NULL for them and the
   * dedupe query reads `eventType = 'event_received' AND token = ?`.
   * `event_wait` carries `tokens` (plural) and is deliberately NOT indexed
   * here — that is wait state, not a receipt.
   */
  token?: string;
};

export type WorkflowOutputDocumentWire = WorkflowStorageDocumentBase &
  WorkflowOutputReadiness & {
    type: 'WORKFLOW_OUTPUT';
    instanceId: WorkflowOutput['workflowInstanceId'];
    status: WorkflowOutput['status'];
    /** Domain transition time; DAL `modified` is independent wall-clock metadata. */
    outputModifiedAt: WorkflowOutput['modified'];
    /**
     * Authoritative ordering cursor, denormalized out of `output` so a numeric
     * generated DAL column can index it — exactly as the event wire does.
     * Without it the only orderable column is `id`, which is
     * `workflow-output:<instanceId>:<sequence>` and therefore sorts
     * lexicographically: 2, 10, 100 comes back 10, 100, 2.
     */
    sequence: WorkflowOutput['sequence'];
    output: WorkflowOutput;
  };

export type WorkflowCheckpointDocumentWire = WorkflowStorageDocumentBase &
  WorkflowOutputConsumerCheckpoint & {
    type: 'WORKFLOW_CONSUMER_CHECKPOINT';
    /**
     * Denormalized for the `instance` partition
     * (`workflow-storage-rows-over-aggregate` Phase 1: additive only —
     * nothing writes it yet).
     */
    instanceId?: string;
  };
