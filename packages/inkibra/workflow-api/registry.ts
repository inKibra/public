import type { WorkflowDefinitionCarrier } from './type-workflow';
import type { CheckedWorkflowDefinition } from './workflow-execution';

const definitions = new WeakMap<
  WorkflowDefinitionCarrier,
  CheckedWorkflowDefinition
>();
const registry = new Map<string, CheckedWorkflowDefinition>();

/** Called only by the owner mint after binding concrete schemas and handlers. */
export function registerWorkflow(
  definition: WorkflowDefinitionCarrier,
  execution: CheckedWorkflowDefinition,
): void {
  definitions.set(definition, execution);
  definitions.set(execution, execution);
  registry.set(`${execution.name}:${execution.version}`, execution);
}

/** Host storage/wire dispatch: every returned operation checks the selected schema. */
export function getWorkflow(
  name: string,
  version: string,
): CheckedWorkflowDefinition | undefined {
  return registry.get(`${name}:${version}`);
}

export function getWorkflowExecution(
  definition: WorkflowDefinitionCarrier,
): CheckedWorkflowDefinition {
  const execution = definitions.get(definition);
  if (execution === undefined)
    throw new Error(
      'Workflow definition was not minted by the workflow owner.',
    );
  return execution;
}

export function clearRegistry(): void {
  registry.clear();
}
