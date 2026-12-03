import type {
  WorkflowInitialInstance,
  WorkflowInstance,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';

export function createWorkflowInstanceFixture(params: {
  id: string;
  workflowName: string;
  now: string;
  version?: WorkflowInstance<JsonValue>['version'];
  definitionKind?: WorkflowInstance<JsonValue>['definitionKind'];
  currentStage?: WorkflowInstance<JsonValue>['currentStage'];
  snapshot?: WorkflowInstance<JsonValue>['snapshot'];
  input?: WorkflowInstance<JsonValue>['input'];
  eventTokens?: WorkflowInstance<JsonValue>['eventTokens'];
  waitMode?: WorkflowInstance<JsonValue>['waitMode'];
  waitingStepKey?: WorkflowInstance<JsonValue>['waitingStepKey'];
  waitTimeoutAt?: WorkflowInstance<JsonValue>['waitTimeoutAt'];
  timeoutJobId?: WorkflowInstance<JsonValue>['timeoutJobId'];
  waitTimeoutNext?: WorkflowInstance<JsonValue>['waitTimeoutNext'];
  contextData?: WorkflowInstance<JsonValue>['contextData'];
  modified?: WorkflowInstance<JsonValue>['modified'];
}): WorkflowInitialInstance<JsonValue> {
  return {
    id: params.id,
    workflowName: params.workflowName,
    version: params.version ?? '1.0.0',
    status: 'running',
    definitionKind: params.definitionKind ?? 'function',
    currentStage: params.currentStage ?? '__function__',
    snapshot: params.snapshot ?? {},
    input: params.input,
    eventTokens: params.eventTokens ?? [],
    waitMode: params.waitMode,
    waitingStepKey: params.waitingStepKey,
    waitTimeoutAt: params.waitTimeoutAt,
    timeoutJobId: params.timeoutJobId,
    waitTimeoutNext: params.waitTimeoutNext,
    contextData: params.contextData ?? {},
    created: params.now,
    modified: params.modified ?? params.now,
  };
}
