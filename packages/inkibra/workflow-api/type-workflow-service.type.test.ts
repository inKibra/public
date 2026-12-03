import type { WorkflowStartOptions } from './type-workflow-service';

// @ts-expect-error restarting a terminal workflow requires its existing instance id.
export const restartWithoutInstanceId: WorkflowStartOptions = {
  restartTerminal: true,
};
