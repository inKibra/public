import type {
  JobQueue,
  WorkflowJobState,
} from '@inkibra/workflow-api/type-workflow-service';
import type { WorkflowOutputClaimRef } from '@inkibra/workflow-api/type-workflow';

export function createJobQueueSpy(options?: {
  promoteResult?: boolean | ((jobId: string) => boolean | Promise<boolean>);
  jobStates?: Record<string, WorkflowJobState | null>;
  onRemoveJob?: (jobId: string) => void | Promise<void>;
  onRemoveExecutionJobs?: (instanceId: string) => void | Promise<void>;
}) {
  const scheduled: Array<{
    instanceId: string;
    workflowName: string;
    workflowVersion: string;
    delayMs?: number;
    jobId: string;
  }> = [];
  const scheduledOutputDeliveries: Array<{
    ref: WorkflowOutputClaimRef;
    jobId: string;
  }> = [];
  const scheduledOutputReconciliations: Array<{
    delayMs?: number;
    jobId: string;
  }> = [];
  const promoted: string[] = [];
  const removed: string[] = [];
  const removedExecutionJobs: string[] = [];
  const queue: JobQueue = {
    scheduleExecution: async (
      instanceId,
      workflowName,
      workflowVersion,
      delayMs,
      options,
    ) => {
      const jobId =
        options?.jobId ??
        (delayMs === undefined || delayMs <= 0
          ? `exec-${instanceId}`
          : `${instanceId}:${Date.now()}:${crypto.randomUUID()}`);
      scheduled.push({
        instanceId,
        workflowName,
        workflowVersion,
        delayMs,
        jobId,
      });
      return jobId;
    },
    promoteJob: async (jobId) => {
      promoted.push(jobId);
      const configured = options?.promoteResult;
      if (typeof configured === 'function') {
        return await configured(jobId);
      }

      return configured ?? true;
    },
    removeJob: async (jobId) => {
      removed.push(jobId);
      await options?.onRemoveJob?.(jobId);
      return true;
    },
    removeExecutionJobs: async (instanceId) => {
      removedExecutionJobs.push(instanceId);
      await options?.onRemoveExecutionJobs?.(instanceId);
      return 1;
    },
    scheduleOutputDelivery: async (ref) => {
      const jobId = `workflow-output-dispatch:${ref.outputId}:${ref.consumerId}:${ref.attemptId}`;
      if (
        scheduledOutputDeliveries.some((delivery) => delivery.jobId === jobId)
      ) {
        return jobId;
      }
      scheduledOutputDeliveries.push({ ref, jobId });
      return jobId;
    },
    scheduleOutputReconciliation: async (delayMs) => {
      const jobId =
        delayMs === undefined || delayMs <= 0
          ? 'workflow-output-reconcile'
          : `workflow-output-reconcile-${delayMs}`;
      if (scheduledOutputReconciliations.some((job) => job.jobId === jobId)) {
        return jobId;
      }
      scheduledOutputReconciliations.push({ delayMs, jobId });
      return jobId;
    },
    getJobState: async (jobId) => options?.jobStates?.[jobId] ?? null,
  };

  return {
    queue,
    scheduled,
    scheduledOutputDeliveries,
    promoted,
    scheduledOutputReconciliations,
    removed,
    removedExecutionJobs,
  };
}
