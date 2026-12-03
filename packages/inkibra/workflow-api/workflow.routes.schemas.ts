import { defineRouteSchema } from '@inkibra/router/lib/api-route';
import typia from 'typia/lib/module';
import type { WorkflowRouteContract } from './workflow.routes';

export const startWorkflowSchema =
  defineRouteSchema<WorkflowRouteContract<'start'>>();
export const acceptWorkflowEventSchema =
  defineRouteSchema<WorkflowRouteContract<'acceptEvent'>>();
export const emitWorkflowEventToInstanceSchema =
  defineRouteSchema<WorkflowRouteContract<'emitEventToInstance'>>();
export const getWorkflowInstanceSchema =
  defineRouteSchema<WorkflowRouteContract<'getInstance'>>();
export const cancelWorkflowInstanceSchema =
  defineRouteSchema<WorkflowRouteContract<'cancel'>>();
export const ensureWorkflowSchedulesSchema =
  defineRouteSchema<WorkflowRouteContract<'ensureSchedules'>>();
export const nudgeWorkflowScheduleSchema =
  defineRouteSchema<WorkflowRouteContract<'nudgeSchedule'>>();
export const validateOperationWorkflowPathParams =
  typia.createValidate<Record<string, never>>();
export const validateOperationWorkflowPathQuery =
  typia.createValidate<Record<string, never>>();
