/**
 * Workflow runtime engine for executing stages and managing workflow state
 */

import {
  WorkflowPendingAdmissionsError,
  validateWorkflowAdmissionResolution,
  type WorkflowChildSettled,
  type WorkflowRetentionPolicy,
  type WorkflowRetirement,
  type WorkflowAdmissionResolution,
  type WorkflowBoundSchemaEvent,
  type WorkflowEventWaitOptions,
  type WorkflowEventWaitResult,
} from '@inkibra/workflow-api';
import { serializeError } from '@inkibra/error-base';
import type { Logger } from '@inkibra/logger';
import { err, ok, type Result } from 'neverthrow';
import type {
  CompleteWorkflowRuntime,
  ConcurrencyLimitConfig,
  ConcurrencyLease,
  ConcurrencyScope,
  JobQueue,
  ScheduleExecutionOptions,
  WorkflowEventDispatchResult,
  WorkflowEventLogicalIdentity,
  WorkflowExactInstanceEventDispatchParams,
  WorkflowExactInstanceEventDispatchResult,
  WorkflowExecutionEnsureResult,
  WorkflowJobState,
  WorkflowOutputReconciliationParams,
  WorkflowRunningReconciliationResult,
  WorkflowOutputReconciliationResult,
  WorkflowRuntimeOptions,
  WorkflowOutputConsumer,
  WorkflowOutputApplicationError,
  WorkflowStartOptions,
  WorkflowWaitReconciliationResult,
} from '@inkibra/workflow-api/type-workflow-service';
import { JsonValue } from '@inkibra/api-base/json-value';
import type {
  AnyFunctionWorkflowDefinition,
  AnyStageWorkflowDefinition,
  AnyWorkflowDefinition,
  FailureResult,
  WorkflowDefinitionCarrier,
  RuntimeContext,
  StageResult,
  StepApi,
  StepRunOptions,
  StepWaitOptions,
  StepWaitResult,
  WorkflowEvent,
  WorkflowInitialInstance,
  WorkflowInstance,
  WorkflowOutputAfterCheckpointClaim,
  WorkflowOutputClaim,
  WorkflowOutputClaimRef,
  WorkflowOutputConsumerCheckpoint,
  WorkflowActionableOutput,
  WorkflowStorage,
  WorkflowParentLink,
  WorkflowTransitionCommit,
  WorkflowTransitionCommitResult,
} from '@inkibra/workflow-api/type-workflow';
import { WorkflowTransitionConflictError } from '@inkibra/workflow-api/type-workflow';
import { workflowRuntimeStart } from '@inkibra/workflow-api/workflow-execution';
import {
  getWorkflow,
  getWorkflowExecution,
} from '@inkibra/workflow-api/registry';
import {
  validateWorkflowPayload,
  WorkflowStartFailedError,
  WorkflowValidationError,
} from '@inkibra/workflow-api/type-workflow-contract';
import { WorkflowCellRuntimeError } from '@inkibra/workflow-api/type-workflow-cell';
import { validateWorkflowDeadline } from '@inkibra/workflow-api/type-workflow.schemas';
import { validateWorkflowEventLogicalIdentity } from '@inkibra/workflow-api/type-workflow-service.schemas';

class FunctionExecutionYield extends Error {
  constructor(readonly reason: 'sleep' | 'wait' | 'concurrency' | 'failed') {
    super(`Function workflow yielded: ${reason}`);
  }
}

class WorkflowLeaseLostError extends Error {
  constructor(readonly instanceId: string) {
    super(`Workflow lease lost for instance ${instanceId}`);
  }
}

export function createWorkflowRuntime(
  storage: WorkflowStorage,
  logger: Logger,
  jobQueue: JobQueue,
  options: WorkflowRuntimeOptions = {},
): CompleteWorkflowRuntime {
  const runtimeLogger = logger.child({ component: 'workflow-runtime' });
  const concurrencyOptions = options.concurrency;
  const configuredConsumers = options.outputConsumer;
  const outputConsumers =
    configuredConsumers === undefined
      ? []
      : configuredConsumers.application === 'registry'
        ? configuredConsumers.consumers
        : [configuredConsumers];
  function resolveOutputConsumer(
    output: WorkflowActionableOutput,
  ): WorkflowOutputConsumer | undefined {
    let selected: WorkflowOutputConsumer | undefined;
    for (const consumer of outputConsumers) {
      if (consumer.acceptsOutput && !consumer.acceptsOutput(output)) continue;
      if (selected !== undefined)
        throw new WorkflowOutputConsumerConfigurationError(
          'Workflow output matched multiple configured consumers',
          { outputId: output.id },
        );
      selected = consumer;
    }
    return selected;
  }
  function selectedDefinition(
    name: string,
    version: string,
  ): AnyWorkflowDefinition {
    const definition = getWorkflow(name, version);
    if (definition === undefined)
      throw new Error(`Workflow ${name}@${version} is not installed.`);
    return definition;
  }

  function recoveryFailure(
    definition: AnyWorkflowDefinition,
    boundary: string,
    expected: string,
    value: JsonValue | undefined,
  ): WorkflowValidationError {
    return WorkflowValidationError.create(
      'Workflow payload failed its selected owner schema',
      {
        workflowName: definition.name,
        workflowVersion: definition.version,
        boundary,
        errors: [{ path: '$input', expected, value }],
      },
    );
  }

  function checkedInstance(
    instance: WorkflowInstance<JsonValue>,
  ): Result<WorkflowInstance<JsonValue>, WorkflowValidationError> {
    const definition = selectedDefinition(
      instance.workflowName,
      instance.version,
    );
    if (definition.kind !== instance.definitionKind)
      return err(
        recoveryFailure(
          definition,
          'recovery-kind',
          'installed workflow kind',
          instance.definitionKind,
        ),
      );
    const input = validateWorkflowPayload(
      definition.contract,
      'recovery-input',
      definition.contract.input,
      instance.input,
    );
    if (input.isErr()) return err(input.error);
    if (instance.status === 'completed' && definition.kind === 'function') {
      return validateWorkflowPayload(
        definition.contract,
        'recovery-completion',
        definition.contract.completion,
        instance.snapshot,
      ).map((snapshot) => ({ ...instance, input: input.value, snapshot }));
    }
    if (definition.kind === 'stage') {
      return validateWorkflowPayload(
        definition.contract,
        'recovery-snapshot',
        definition.snapshot,
        instance.snapshot,
      ).map((snapshot) => ({ ...instance, input: input.value, snapshot }));
    }
    return ok({ ...instance, input: input.value });
  }

  function checkedOutputPayload(
    definition: AnyWorkflowDefinition,
    output: {
      name: string;
      payload: JsonValue;
      correlation: { inputName: string };
    },
  ): Result<JsonValue, WorkflowValidationError> {
    const selected = definition.contract.outputs[output.name];
    if (
      selected === undefined ||
      selected.response.name !== output.correlation.inputName
    )
      return err(
        recoveryFailure(
          definition,
          'output-recovery',
          'selected output schema and response correlation',
          output,
        ),
      );
    return validateWorkflowPayload(
      definition.contract,
      `output:${output.name}`,
      selected.schema,
      output.payload,
    );
  }

  function checkedHistory(
    definition: AnyWorkflowDefinition,
    events: WorkflowEvent[],
  ): Result<WorkflowEvent[], WorkflowValidationError> {
    const checked: WorkflowEvent[] = [];
    for (const event of events) {
      if (event.eventType !== 'event_received') {
        checked.push(event);
        continue;
      }
      const identity = validateWorkflowEventLogicalIdentity(event.payload);
      if (
        !identity.success ||
        identity.data.workflowName !== definition.name ||
        identity.data.workflowVersion !== definition.version
      )
        return err(
          recoveryFailure(
            definition,
            'event-recovery',
            'selected workflow event identity',
            event.payload,
          ),
        );
      const selected = definition.contract.events[identity.data.eventName];
      if (selected === undefined || selected.name !== identity.data.eventName)
        return err(
          recoveryFailure(
            definition,
            'event-recovery',
            'selected workflow event',
            event.payload,
          ),
        );
      const payload = validateWorkflowPayload(
        definition.contract,
        `event-recovery:${selected.name}`,
        selected.schema,
        identity.data.payload,
      );
      if (payload.isErr()) return err(payload.error);
      checked.push({
        ...event,
        payload: { ...identity.data, payload: payload.value },
      });
    }
    return ok(checked);
  }
  /**
   * A terminal status starts the retention clock of a contract that declares
   * one: `retainUntil` is when the instance and its history may be removed.
   */
  async function withTerminalRetention(
    commit: WorkflowTransitionCommit,
  ): Promise<WorkflowTransitionCommit> {
    if (commit.terminalOutput === undefined || commit.retainUntil !== undefined)
      return commit;
    const status = commit.updates.status;
    const current = await storage.getInstance(commit.instanceId);
    const retention =
      current === null
        ? undefined
        : getWorkflow(current.workflowName, current.version)?.contract
            .retention;
    if (retention === undefined) return commit;
    const retainedMs =
      status === 'completed'
        ? retention.historyMs
        : Math.max(retention.historyMs, retention.failedMs);
    return {
      ...commit,
      retainUntil: new Date(
        Date.parse(commit.now ?? new Date().toISOString()) + retainedMs,
      ).toISOString(),
    };
  }
  async function commitTransition(
    commit: WorkflowTransitionCommit,
  ): Promise<WorkflowTransitionCommitResult> {
    const result = await storage.commitTransition(
      await withTerminalRetention(commit),
    );
    try {
      await options.afterTransitionCommitted?.(commit.instanceId);
    } catch (error) {
      runtimeLogger.error(
        'Workflow transition committed but notification failed',
        {
          instanceId: commit.instanceId,
          transitionAlreadyCommitted: true,
          error: serializeError(error),
        },
      );
    }
    return result;
  }
  for (const outputConsumer of outputConsumers) {
    assertPositiveFinite('outputConsumer.leaseMs', outputConsumer.leaseMs);
    assertPositiveInteger(
      'outputConsumer.maxAttempts',
      outputConsumer.maxAttempts,
    );
    assertNonNegativeFinite(
      'outputConsumer.retryDelayMs',
      outputConsumer.retryDelayMs,
    );
  }
  const lockLeaseMs = options.lockLeaseMs ?? 30000;
  const lockContentionRetryMinIntervalMs =
    options.lockContentionRetryMinIntervalMs ?? 5000;
  if (
    !Number.isFinite(lockContentionRetryMinIntervalMs) ||
    lockContentionRetryMinIntervalMs <= 0
  ) {
    throw new Error(
      'lockContentionRetryMinIntervalMs must be a positive finite number',
    );
  }
  const lockRetryScheduledAtByInstance = new Map<string, number>();
  const lockRetryScheduleInFlightByInstance = new Map<string, Promise<void>>();

  /**
   * Start a new workflow instance
   */
  async function startWorkflow(
    workflow: AnyWorkflowDefinition,
    input: JsonValue,
    options?: WorkflowStartOptions,
  ): Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>> {
    return startWorkflowInstance(workflow, input, options, undefined);
  }

  /**
   * `parent` is engine-internal: only a running instance in this cell may ask
   * to be told about a child, never a wire caller.
   */
  async function startWorkflowInstance(
    workflow: AnyWorkflowDefinition,
    input: JsonValue,
    options: WorkflowStartOptions | undefined,
    parent: WorkflowParentLink | undefined,
  ): Promise<Result<WorkflowInstance<JsonValue>, WorkflowValidationError>> {
    const checkedInput = validateWorkflowPayload(
      workflow.contract,
      'engine-start',
      workflow.contract.input,
      input,
    );
    if (checkedInput.isErr()) return err(checkedInput.error);
    input = checkedInput.value;
    const instanceId = options?.instanceId ?? crypto.randomUUID();
    const now = new Date().toISOString();
    const definitionKind = workflow.kind;
    const initialized =
      workflow.kind === 'stage' ? workflow.initialize(input) : ok({});
    if (initialized.isErr()) return err(initialized.error);

    const existing = await storage.getInstance(instanceId);
    if (existing) {
      if (
        existing.workflowName !== workflow.name ||
        existing.version !== workflow.version ||
        existing.definitionKind !== workflow.kind
      ) {
        throw new Error(
          `Workflow instance id ${instanceId} already belongs to workflow ${existing.workflowName}`,
        );
      }
      if (
        existing.status === 'failed' ||
        existing.status === 'cancelled' ||
        existing.status === 'completed'
      ) {
        if (!options?.restartTerminal) {
          return checkedInstance(existing);
        }
        const transition = await commitTransition({
          instanceId,
          allowRestartFromTerminal: true,
          updates: {
            status: 'running',
            definitionKind,
            currentStage: definitionKind === 'stage' ? 'start' : '__function__',
            snapshot: initialized.value,
            input,
            eventTokens: [],
            waitMode: undefined,
            waitingStepKey: undefined,
            waitTimeoutAt: undefined,
            timeoutJobId: undefined,
            waitTimeoutNext: undefined,
            contextData: {},
            lock: undefined,
            retainUntil: undefined,
          },
          events: [
            {
              eventType: 'started',
              payload: {
                input,
                definitionKind,
                restartedFrom: existing.status,
              },
              timestamp: now,
            },
          ],
          now,
        });
        if (transition.events.length === 0) {
          return ok(transition.instance);
        }
        if (existing.timeoutJobId) {
          await jobQueue.removeJob(existing.timeoutJobId);
        }
        runtimeLogger.info('Workflow restarted from terminal status', {
          instanceId,
          workflowName: workflow.name,
          restartedFrom: existing.status,
        });
        await jobQueue.scheduleExecution(
          instanceId,
          workflow.name,
          workflow.version,
          0,
        );
        return ok(transition.instance);
      }
      return checkedInstance(existing);
    }

    // Create initial instance
    const snapshot: JsonValue = initialized.value;

    const instance: WorkflowInitialInstance<JsonValue> = {
      id: instanceId,
      workflowName: workflow.name,
      version: workflow.version,
      status: 'running',
      definitionKind,
      currentStage: definitionKind === 'stage' ? 'start' : '__function__',
      snapshot,
      input,
      eventTokens: [],
      contextData: {},
      ...(parent === undefined ? {} : { parent }),
      created: now,
      modified: now,
    };

    const startedEvent = {
      eventType: 'started' as const,
      payload: { input, definitionKind },
      timestamp: now,
    };

    let savedInstance: WorkflowInstance<JsonValue>;
    try {
      // The instance row and its `started` event go in ONE transaction. Split
      // across two calls, a crash between them leaves a running instance with
      // no `started` event, and the duplicate branch below then adopts that
      // row permanently — so the event would never appear.
      savedInstance = await storage.saveInstance(instance, [startedEvent]);
    } catch (error) {
      // This recovers an AMBIGUOUS save: one that may or may not have landed —
      // a duplicate insert from a concurrent starter, or a save that committed
      // and then failed to report (see the ambiguous-creation contract test).
      // Reading back and finding a matching instance is the resolution.
      //
      // Keep this recovery scoped to the atomic instance-and-event save.
      let duplicate: WorkflowInstance<JsonValue> | null;
      try {
        duplicate = await storage.getInstance(instanceId);
      } catch {
        // The read is diagnostic. If it fails we know nothing new, so surface
        // the original save failure rather than replacing it with a read error.
        throw error;
      }
      if (
        duplicate &&
        duplicate.workflowName === workflow.name &&
        duplicate.version === workflow.version &&
        duplicate.definitionKind === workflow.kind
      ) {
        if (
          duplicate.status !== 'failed' &&
          duplicate.status !== 'cancelled' &&
          duplicate.status !== 'completed'
        ) {
          await ensureWorkflowExecution({
            instanceId,
            workflowName: workflow.name,
            workflowVersion: workflow.version,
          });
        }
        return checkedInstance(duplicate);
      }
      throw error;
    }

    runtimeLogger.info('Workflow started', {
      instanceId,
      workflowName: workflow.name,
      definitionKind,
    });

    await jobQueue.scheduleExecution(
      instanceId,
      workflow.name,
      workflow.version,
      0,
    );
    runtimeLogger.info('Scheduled first workflow execution', { instanceId });

    return ok(savedInstance);
  }

  /**
   * Execute the current stage/tick of a workflow instance
   * This is called by the worker when a job runs
   */
  async function executeWorkflowStage(
    definition: WorkflowDefinitionCarrier,
    instanceId: string,
  ): Promise<Result<void, WorkflowOutputApplicationError>> {
    const workflow = getWorkflowExecution(definition);
    const instance = await storage.getInstance(instanceId);
    if (!instance) {
      runtimeLogger.debug('Skipped execution for missing workflow instance', {
        instanceId,
      });
      return ok(undefined);
    }
    if (
      instance.workflowName !== workflow.name ||
      instance.version !== workflow.version ||
      instance.definitionKind !== workflow.kind
    )
      throw new Error(
        'Workflow execution does not match its stored owner identity.',
      );

    if (instance.status === 'completed' || instance.status === 'failed') {
      runtimeLogger.warn('Attempted to execute completed or failed workflow', {
        instanceId,
        status: instance.status,
      });
      return settleWorkflowExecution(instanceId);
    }

    if (instance.status === 'cancelled') {
      runtimeLogger.debug('Skipped execution for cancelled workflow', {
        instanceId,
      });
      return settleWorkflowExecution(instanceId);
    }

    // Try to acquire lock
    const executionId = crypto.randomUUID();
    const locked = await storage.lockInstance(
      instanceId,
      executionId,
      lockLeaseMs,
    );
    if (!locked) {
      const nowMs = Date.now();
      const lastRetryScheduledAt =
        lockRetryScheduledAtByInstance.get(instanceId);
      const withinRetryThrottleWindow =
        typeof lastRetryScheduledAt === 'number' &&
        nowMs - lastRetryScheduledAt < lockContentionRetryMinIntervalMs;

      const contentionLog = withinRetryThrottleWindow
        ? runtimeLogger.debug.bind(runtimeLogger)
        : runtimeLogger.warn.bind(runtimeLogger);

      contentionLog('Failed to acquire lock for workflow execution', {
        instanceId,
        retryThrottleWindowMs: lockContentionRetryMinIntervalMs,
        contentionThrottled: withinRetryThrottleWindow,
      });

      await scheduleRetryAfterLockContention(workflow, instanceId, nowMs);

      return ok(undefined);
    }

    lockRetryScheduledAtByInstance.delete(instanceId);

    let lockLeaseLost = false;
    // A rejected concurrency-lease heartbeat means we may no longer hold the
    // lease. Logging it is not enough — without this flag the execution keeps
    // running under a lease another worker may now own, which is exactly what
    // the lease exists to prevent. Mirrors `lockLeaseLost` below.
    let workflowLeaseLost = false;
    const assertExecutionLeaseActive = async (): Promise<void> => {
      if (lockLeaseLost || workflowLeaseLost) {
        throw new WorkflowLeaseLostError(instanceId);
      }

      const stillOwned = await storage.heartbeatLock(
        instanceId,
        executionId,
        lockLeaseMs,
      );
      if (!stillOwned) {
        lockLeaseLost = true;
        throw new WorkflowLeaseLostError(instanceId);
      }
    };

    const workflowLease = await acquireWorkflowExecutionLease(workflow);
    if (!workflowLease) {
      runtimeLogger.info('Workflow execution deferred by concurrency policy', {
        instanceId,
        workflowName: workflow.name,
      });
      try {
        await scheduleRetry(workflow, instanceId);
      } finally {
        await storage.unlockInstance(instanceId, executionId);
      }
      return ok(undefined);
    }

    const lockHeartbeatMs = Math.max(1000, Math.floor(lockLeaseMs / 3));
    const lockHeartbeat = setInterval(() => {
      void storage
        .heartbeatLock(instanceId, executionId, lockLeaseMs)
        .then((ok) => {
          if (!ok) {
            lockLeaseLost = true;
            runtimeLogger.warn('Failed to heartbeat workflow lock', {
              instanceId,
              executionId,
            });
          }
        })
        .catch((error) => {
          lockLeaseLost = true;
          runtimeLogger.warn('Workflow lock heartbeat errored', {
            instanceId,
            executionId,
            error: serializeError(error),
          });
        });
    }, lockHeartbeatMs);

    let workflowLeaseHeartbeat: Parameters<typeof clearInterval>[0] | undefined;
    if (concurrencyOptions && workflowLease.scopes.length > 0) {
      const leaseMs = concurrencyOptions.leaseMs ?? 30000;
      const heartbeatMs = Math.max(1000, Math.floor(leaseMs / 3));
      workflowLeaseHeartbeat = setInterval(() => {
        // `void` alone leaves a rejected heartbeat as an unhandled rejection:
        // silent, and on some runtimes fatal. Logging alone is not enough
        // either — a heartbeat we could not renew means the lease may have
        // expired and another worker may now hold it, so mark it lost and let
        // `assertExecutionLeaseActive` abort at the next checkpoint.
        void workflowLease.heartbeat().catch((heartbeatError: unknown) => {
          workflowLeaseLost = true;
          runtimeLogger.warn('workflow lease heartbeat failed', {
            instanceId,
            heartbeatError,
          });
        });
      }, heartbeatMs);
    }

    let cleanupError: unknown;
    let thrown: { error: unknown } | undefined;
    let executionOutcome:
      Result<void, WorkflowOutputApplicationError> | undefined;
    try {
      try {
        await assertExecutionLeaseActive();
        const checked = checkedInstance(locked);
        if (checked.isErr()) {
          await persistValidationFailure(locked, checked.error);
        } else if (
          checked.value.status === 'waiting' &&
          (checked.value.waitTimeoutAt === undefined ||
            Date.now() < Date.parse(checked.value.waitTimeoutAt))
        ) {
          runtimeLogger.debug(
            'Skipped execution before workflow wait resolved',
            {
              instanceId,
            },
          );
        } else if (workflow.kind === 'function') {
          await executeFunctionWorkflow(
            workflow,
            checked.value,
            assertExecutionLeaseActive,
          );
        } else {
          await executeStage(
            workflow,
            checked.value,
            assertExecutionLeaseActive,
          );
        }
      } catch (error) {
        if (error instanceof WorkflowLeaseLostError) {
          const current = await storage.getInstance(instanceId);
          if (!current || current.status === 'cancelled') {
            runtimeLogger.debug('Stopped cancelled workflow execution', {
              instanceId,
            });
            executionOutcome = ok(undefined);
          } else {
            executionOutcome = err(
              WorkflowCellRuntimeError.create(
                'Workflow cell operation failed',
                { reason: error.message },
                error,
              ),
            );
          }
        } else if (error instanceof WorkflowTransitionConflictError) {
          await scheduleRetryAfterLockContention(
            workflow,
            instanceId,
            Date.now(),
          );
          executionOutcome = err(
            WorkflowCellRuntimeError.create(
              'Workflow cell operation failed',
              { reason: error.message },
              error,
            ),
          );
        } else {
          thrown = { error };
        }
      }
    } finally {
      clearInterval(lockHeartbeat);
      clearInterval(workflowLeaseHeartbeat);
      // A cleanup failure must not replace the execution error that got us
      // here — throwing from `finally` discards the in-flight error entirely,
      // so the worker would see "unlock failed" and never learn why the
      // workflow actually failed. Both operations are always attempted and the
      // first failure is recorded, never thrown from here.
      try {
        await workflowLease.release();
      } catch (releaseError) {
        cleanupError ??= releaseError;
        runtimeLogger.warn('workflow lease release failed', {
          instanceId,
          releaseError,
        });
      }
      try {
        await storage.unlockInstance(instanceId, executionId);
      } catch (unlockError) {
        cleanupError ??= unlockError;
        runtimeLogger.warn('workflow instance unlock failed', {
          instanceId,
          executionId,
          unlockError,
        });
      }
    }

    if (thrown !== undefined) {
      // The failure was committed before the throw; a parent waiting on this
      // instance should hear now, not on a later retry.
      const failed = await storage.getInstance(instanceId).catch(() => null);
      if (failed !== null) await notifyParent(failed);
      throw thrown.error;
    }
    if (executionOutcome?.isErr()) return executionOutcome;
    if (cleanupError !== undefined) {
      return err(
        WorkflowCellRuntimeError.create(
          'Workflow cell operation failed',
          { reason: 'Workflow execution cleanup failed' },
          cleanupError,
        ),
      );
    }
    return executionOutcome ?? settleWorkflowExecution(instanceId);
  }

  /** Wakes the parent that started this instance once it is terminal. */
  async function notifyParent(
    instance: WorkflowInstance<JsonValue>,
  ): Promise<void> {
    const parent = instance.parent;
    if (
      parent === undefined ||
      (instance.status !== 'completed' &&
        instance.status !== 'failed' &&
        instance.status !== 'cancelled')
    )
      return;
    const payload: WorkflowChildSettled = {
      instanceId: instance.id,
      status: instance.status,
    };
    try {
      const dispatched = await dispatchEvent({
        workflowName: parent.workflowName,
        workflowVersion: parent.workflowVersion,
        eventName: parent.eventName,
        token: parent.token,
        payload,
        instanceId: parent.instanceId,
      });
      if (dispatched.isErr())
        runtimeLogger.error('Workflow parent notification was rejected', {
          instanceId: instance.id,
          parentInstanceId: parent.instanceId,
          error: serializeError(dispatched.error),
        });
    } catch (error) {
      // The parent re-reads its child when it next wakes; a lost notification
      // delays it, never strands it.
      runtimeLogger.error('Workflow parent notification failed', {
        instanceId: instance.id,
        parentInstanceId: parent.instanceId,
        error: serializeError(error),
      });
    }
  }

  async function settleWorkflowExecution(
    instanceId: WorkflowTransitionCommit['instanceId'],
  ): Promise<Result<void, WorkflowOutputApplicationError>> {
    const released = await options.afterExecutionReleased?.(instanceId);
    if (released?.isErr())
      runtimeLogger.error('Workflow release callback failed', {
        instanceId,
        error: serializeError(released.error),
      });

    const outputInstance = await storage.getInstance(instanceId);
    if (!outputInstance) return released ?? ok(undefined);
    await notifyParent(outputInstance);
    if (outputConsumers.length > 0) {
      for await (const output of storage.iterateOutputsForInstance(instanceId, {
        status: 'pending',
      })) {
        if (output.kind !== 'actionable' || output.status !== 'pending')
          continue;
        const outputConsumer = resolveOutputConsumer(output);
        if (outputConsumer === undefined) continue;
        try {
          const claims = await storage.claimOutput({
            consumerId: outputConsumer.consumerId,
            route: outputConsumer.route,
            leaseMs: outputConsumer.leaseMs,
            maxAttempts: outputConsumer.maxAttempts,
            outputId: output.id,
            limit: 1,
          });
          for (const claim of claims) {
            await jobQueue.scheduleOutputDelivery(claim.ref);
          }
        } catch (error) {
          runtimeLogger.error('Failed to schedule fresh workflow output', {
            instanceId,
            outputId: output.id,
            error: serializeError(error),
          });
        }
      }
    }
    if (
      options.onTerminalInstance &&
      (outputInstance.status === 'completed' ||
        outputInstance.status === 'failed' ||
        outputInstance.status === 'cancelled')
    ) {
      const terminal = await options.onTerminalInstance(outputInstance);
      if (terminal.isErr())
        runtimeLogger.error('Workflow terminal callback failed', {
          instanceId,
          error: serializeError(terminal.error),
        });
      if (released?.isErr()) return err(released.error);
      return terminal;
    }
    return released ?? ok(undefined);
  }

  /**
   * Emit an event to waiting workflows
   */
  async function dispatchEvent(params: {
    workflowName: string;
    workflowVersion?: string;
    eventName: string;
    token: string;
    payload: JsonValue;
    instanceId?: string;
  }): Promise<Result<WorkflowEventDispatchResult, WorkflowValidationError>> {
    const { workflowName, workflowVersion, eventName, token, instanceId } =
      params;

    const exactInstance = instanceId
      ? await storage.getInstance(instanceId)
      : undefined;
    // Find workflows waiting for this token
    const instances = exactInstance
      ? [exactInstance]
      : await storage.findInstancesByToken(token);

    const result: WorkflowEventDispatchResult = {
      matchedInstances: 0,
      resumedInstances: 0,
      promotedInstances: 0,
      scheduledInstances: 0,
      failedInstances: 0,
    };

    runtimeLogger.info('Emitting event to waiting workflows', {
      workflowName,
      eventName,
      token,
      instanceId,
      instanceCount: instances.length,
    });

    // Resume each waiting workflow
    for (const instance of instances) {
      try {
        if (instance.workflowName !== workflowName) {
          continue;
        }
        const current = await storage.getInstance(instance.id);
        if (
          !current ||
          current.workflowName !== workflowName ||
          (workflowVersion !== undefined && current.version !== workflowVersion)
        ) {
          continue;
        }
        const definition = selectedDefinition(
          current.workflowName,
          current.version,
        );
        const selectedEvent = definition.contract.events[eventName];
        if (selectedEvent === undefined || selectedEvent.name !== eventName)
          return err(
            recoveryFailure(
              definition,
              `event:${eventName}`,
              'selected owner event schema',
              params.payload,
            ),
          );
        const checkedPayload = validateWorkflowPayload(
          definition.contract,
          `event:${eventName}`,
          selectedEvent.schema,
          params.payload,
        );
        if (checkedPayload.isErr()) return err(checkedPayload.error);
        const payload = checkedPayload.value;
        const hasToken = current.eventTokens.includes(token);
        const eventWorkflowVersion = current.version;
        // Indexed lookup on (instanceId, eventType, token) — NOT a scan of the
        // instance's history. The token is the selective part of the identity;
        // the full comparison below then runs over the receipts for this token
        // only, which is bounded by redelivery count rather than by how many
        // transitions the instance has taken.
        const alreadyReceived = (
          await storage.selectReceivedEventsByToken(current, token)
        ).some((event) => {
          const receivedIdentity = getReceivedEventLogicalIdentity(
            event.payload,
          );
          return (
            receivedIdentity !== undefined &&
            workflowEventLogicalIdentityEquals(receivedIdentity, {
              workflowName,
              workflowVersion: eventWorkflowVersion,
              eventName,
              token,
              payload,
            })
          );
        });
        if (!hasToken && alreadyReceived) {
          result.matchedInstances += 1;
          continue;
        }
        if (!hasToken) {
          continue;
        }
        result.matchedInstances += 1;
        const now = new Date().toISOString();

        const waitMode = current.waitMode ?? 'all';
        const updatedTokens =
          waitMode === 'all'
            ? current.eventTokens.filter((t) => t !== token)
            : [];

        const shouldResume =
          waitMode === 'all' ? updatedTokens.length === 0 : true;

        const events: Parameters<typeof storage.commitTransition>[0]['events'] =
          [
            {
              eventType: 'event_received',
              payload: {
                workflowName,
                workflowVersion: eventWorkflowVersion,
                eventName,
                token,
                payload,
              },
              timestamp: now,
            },
          ];
        if (shouldResume && current.definitionKind === 'function') {
          events.push({
            eventType: 'function_wait_resolved',
            payload: {
              stepName: current.waitingStepKey ?? null,
              token,
              timedOut: false,
              payload,
            },
            timestamp: now,
          });
        }

        await commitTransition({
          instanceId: current.id,
          updates: {
            eventTokens: shouldResume ? [] : updatedTokens,
            status: shouldResume ? 'running' : 'waiting',
            timeoutJobId: shouldResume ? undefined : current.timeoutJobId,
            waitMode: shouldResume ? undefined : waitMode,
            waitingStepKey: shouldResume ? undefined : current.waitingStepKey,
            waitTimeoutAt: shouldResume ? undefined : current.waitTimeoutAt,
            waitTimeoutNext: shouldResume ? undefined : current.waitTimeoutNext,
          },
          events,
          now,
        });
        // Resume workflow
        if (shouldResume) {
          result.resumedInstances += 1;
          let resumedByPromote = false;
          if (instance.timeoutJobId) {
            try {
              resumedByPromote = await jobQueue.promoteJob(
                instance.timeoutJobId,
              );
            } catch (error) {
              runtimeLogger.warn(
                'Failed to promote timeout job; falling back to immediate schedule',
                {
                  instanceId: instance.id,
                  jobId: instance.timeoutJobId,
                  error: serializeError(error),
                },
              );
            }

            if (resumedByPromote) {
              result.promotedInstances += 1;
              runtimeLogger.info('Promoted timeout job to run immediately', {
                instanceId: instance.id,
                jobId: instance.timeoutJobId,
              });
            }
          }

          if (!resumedByPromote) {
            // Timeout job was missing/non-runnable (or absent); schedule immediate execution.
            await jobQueue.scheduleExecution(
              instance.id,
              instance.workflowName,
              instance.version,
              0,
            );
            result.scheduledInstances += 1;
            runtimeLogger.info('Scheduled immediate execution via job queue', {
              instanceId: instance.id,
              timeoutJobId: instance.timeoutJobId,
            });
          }
        }
      } catch (error) {
        result.failedInstances += 1;
        runtimeLogger.error('Failed to process event for instance', {
          instanceId: instance.id,
          error: serializeError(error),
        });
      }
    }

    return ok(result);
  }

  async function dispatchEventToInstance(
    params: WorkflowExactInstanceEventDispatchParams,
  ): Promise<
    Result<WorkflowExactInstanceEventDispatchResult, WorkflowValidationError>
  > {
    const expected: WorkflowEventLogicalIdentity = {
      workflowName: params.workflowName,
      workflowVersion: params.workflowVersion,
      eventName: params.eventName,
      token: params.token,
      payload: params.payload,
    };
    const current = await storage.getInstance(params.instanceId);
    if (!current) {
      return ok({
        status: 'instance-not-found',
        instanceId: params.instanceId,
      });
    }

    const observedIdentity = findReceivedEventLogicalIdentityByToken(
      await storage.selectReceivedEventsByToken(current, params.token),
      params.token,
    );
    if (observedIdentity) {
      if (workflowEventLogicalIdentityEquals(observedIdentity, expected)) {
        return ok({
          status: 'observed-equivalent',
          instanceId: params.instanceId,
          identity: observedIdentity,
        });
      }
      return ok({
        status: 'identity-conflict',
        instanceId: params.instanceId,
        expected,
        observed: observedIdentity,
      });
    }

    if (
      current.workflowName !== params.workflowName ||
      current.version !== params.workflowVersion
    ) {
      return ok({
        status: 'identity-conflict',
        instanceId: params.instanceId,
        expected,
        observed: {
          workflowName: current.workflowName,
          workflowVersion: current.version,
          eventName: params.eventName,
          token: params.token,
          payload: params.payload,
        },
      });
    }
    if (current.status === 'cancelled')
      return ok({ status: 'cancelled', instanceId: params.instanceId });

    if (!current.eventTokens.includes(params.token)) {
      return holdEarlyReply(current, params);
    }

    const dispatched = await dispatchEvent(params);
    if (dispatched.isErr()) return err(dispatched.error);
    const dispatch = dispatched.value;
    if (dispatch.failedInstances > 0) {
      throw new Error(
        `Failed to deliver workflow event ${params.eventName} with token ${params.token} to instance ${params.instanceId}`,
      );
    }
    if (dispatch.matchedInstances !== 1) {
      return ok({ status: 'not-waiting', instanceId: params.instanceId });
    }

    return ok({
      status: 'delivered',
      instanceId: params.instanceId,
      dispatch,
    });
  }

  async function emitEvent(params: {
    workflowName: string;
    eventName: string;
    token: string;
    payload: JsonValue;
  }): Promise<Result<void, WorkflowValidationError>> {
    const dispatched = await dispatchEvent(params);
    if (dispatched.isErr()) return err(dispatched.error);
    if (dispatched.value.failedInstances > 0)
      throw new Error(
        'Workflow event dispatch failed; delivery was not acknowledged.',
      );
    return ok(undefined);
  }

  async function emitEventAndReport(params: {
    workflowName: string;
    eventName: string;
    token: string;
    payload: JsonValue;
  }): Promise<Result<WorkflowEventDispatchResult, WorkflowValidationError>> {
    return dispatchEvent(params);
  }

  /**
   * A reply can arrive before its workflow waits for it: the workflow posts
   * its request (`emitOutput`) and starts waiting as two transitions, and a
   * host may answer in between. A reply to a request the instance posted is
   * kept as a receipt; the wait finds it (`takeEarlyReplies`). Anything else
   * is still not awaited.
   */
  async function holdEarlyReply(
    current: WorkflowInstance<JsonValue>,
    params: WorkflowExactInstanceEventDispatchParams,
  ): Promise<
    Result<WorkflowExactInstanceEventDispatchResult, WorkflowValidationError>
  > {
    const notWaiting = ok({
      status: 'not-waiting' as const,
      instanceId: params.instanceId,
    });
    if (current.status !== 'running' && current.status !== 'waiting')
      return notWaiting;
    let requested = false;
    for await (const output of storage.iterateOutputsForInstance(current.id))
      if (
        output.kind === 'actionable' &&
        output.correlation.token === params.token &&
        output.correlation.inputName === params.eventName
      ) {
        requested = true;
        break;
      }
    if (!requested) return notWaiting;
    const definition = selectedDefinition(
      current.workflowName,
      current.version,
    );
    const selectedEvent = definition.contract.events[params.eventName];
    if (selectedEvent === undefined || selectedEvent.name !== params.eventName)
      return err(
        recoveryFailure(
          definition,
          `event:${params.eventName}`,
          'selected owner event schema',
          params.payload,
        ),
      );
    const checkedPayload = validateWorkflowPayload(
      definition.contract,
      `event:${params.eventName}`,
      selectedEvent.schema,
      params.payload,
    );
    if (checkedPayload.isErr()) return err(checkedPayload.error);
    const now = new Date().toISOString();
    await commitTransition({
      instanceId: current.id,
      events: [
        {
          eventType: 'event_received',
          payload: {
            workflowName: current.workflowName,
            workflowVersion: current.version,
            eventName: params.eventName,
            token: params.token,
            payload: checkedPayload.value,
          },
          timestamp: now,
        },
      ],
      now,
    });
    runtimeLogger.info('Held a reply that arrived before its wait', {
      instanceId: current.id,
      eventName: params.eventName,
      token: params.token,
    });
    // The wait may have started while the receipt was written: deliver it
    // the usual way then. A wait that starts later finds the receipt.
    const after = await storage.getInstance(current.id);
    if (after?.eventTokens.includes(params.token)) {
      const dispatched = await dispatchEvent(params);
      if (dispatched.isErr()) return err(dispatched.error);
      return ok({
        status: 'delivered',
        instanceId: current.id,
        dispatch: dispatched.value,
      });
    }
    return ok({
      status: 'delivered',
      instanceId: current.id,
      dispatch: {
        matchedInstances: 1,
        resumedInstances: 0,
        promotedInstances: 0,
        scheduledInstances: 0,
        failedInstances: 0,
      },
    });
  }

  async function emitEventToInstanceAndReport(
    params: WorkflowExactInstanceEventDispatchParams,
  ): Promise<
    Result<WorkflowExactInstanceEventDispatchResult, WorkflowValidationError>
  > {
    return dispatchEventToInstance(params);
  }

  async function ensureWorkflowExecution(params: {
    instanceId: string;
    workflowName: string;
    workflowVersion?: string;
  }): Promise<WorkflowExecutionEnsureResult> {
    const { instanceId, workflowName, workflowVersion } = params;
    const instance = await storage.getInstance(instanceId);

    if (!instance) {
      return {
        status: 'skipped',
        instanceId,
        reason: 'instance_not_found',
      };
    }

    if (instance.workflowName !== workflowName) {
      return {
        status: 'skipped',
        instanceId,
        instanceStatus: instance.status,
        reason: 'workflow_name_mismatch',
      };
    }

    if (
      instance.status === 'completed' ||
      instance.status === 'failed' ||
      instance.status === 'cancelled'
    ) {
      return {
        status: 'skipped',
        instanceId,
        instanceStatus: instance.status,
        reason: 'terminal_status',
      };
    }

    if (instance.status === 'waiting' && instance.timeoutJobId) {
      try {
        const promoted = await jobQueue.promoteJob(instance.timeoutJobId);
        if (promoted) {
          return {
            status: 'promoted',
            instanceId,
            instanceStatus: instance.status,
            jobId: instance.timeoutJobId,
          };
        }
      } catch (error) {
        runtimeLogger.warn(
          'Failed to promote timeout job while ensuring workflow execution',
          {
            instanceId,
            jobId: instance.timeoutJobId,
            error: serializeError(error),
          },
        );
      }
    }

    const jobId = await jobQueue.scheduleExecution(
      instance.id,
      instance.workflowName,
      workflowVersion ?? instance.version,
      0,
    );

    return {
      status: 'scheduled',
      instanceId,
      instanceStatus: instance.status,
      jobId,
    };
  }

  async function reconcileRunningExecutions(params?: {
    workflowName?: string;
  }): Promise<WorkflowRunningReconciliationResult> {
    const instances = await listRunnableInstances(params?.workflowName);
    const result: WorkflowRunningReconciliationResult = {
      checkedInstances: instances.length,
      scheduledInstances: 0,
      skippedInstances: 0,
      failedInstances: 0,
    };

    for (const instance of instances) {
      try {
        if (instance.status !== 'running') {
          result.skippedInstances += 1;
          continue;
        }

        // Recovery already loaded the instance. Execution rechecks durable
        // state before running, just as it does for recovered waiting jobs.
        const jobId = await jobQueue.scheduleExecution(
          instance.id,
          instance.workflowName,
          instance.version,
          0,
        );

        result.scheduledInstances += 1;
        runtimeLogger.info('Reconciled running workflow execution', {
          instanceId: instance.id,
          workflowName: instance.workflowName,
          jobId,
          status: 'scheduled',
        });
      } catch (error) {
        result.failedInstances += 1;
        runtimeLogger.error('Failed to reconcile running workflow execution', {
          instanceId: instance.id,
          workflowName: instance.workflowName,
          error: serializeError(error),
        });
      }
    }

    return result;
  }

  async function reconcileWaitingExecutions(params?: {
    workflowName?: string;
    now?: Date;
  }): Promise<WorkflowWaitReconciliationResult> {
    const nowMs = (params?.now ?? new Date()).getTime();
    const result: WorkflowWaitReconciliationResult = {
      checkedInstances: 0,
      scheduledInstances: 0,
      skippedInstances: 0,
      failedInstances: 0,
    };
    let after: NonNullable<
      Parameters<WorkflowStorage['listWaitingInstancesWithTimeout']>[0]
    >['after'];
    const pageSize = 100;
    for (;;) {
      const instances = await storage.listWaitingInstancesWithTimeout({
        workflowName: params?.workflowName,
        limit: pageSize,
        after,
      });
      result.checkedInstances += instances.length;
      const last = instances.at(-1);
      if (last !== undefined) {
        if (last.waitTimeoutAt === undefined)
          throw new Error('Indexed waiting instance is missing its timeout');
        after = { waitTimeoutAt: last.waitTimeoutAt, id: last.id };
      }

      for (const instance of instances) {
        try {
          if (!instance.waitTimeoutAt) {
            result.skippedInstances += 1;
            continue;
          }

          const timeoutAtMs = Date.parse(instance.waitTimeoutAt);
          if (!Number.isFinite(timeoutAtMs)) {
            result.failedInstances += 1;
            runtimeLogger.error(
              'Waiting workflow has invalid timeout timestamp',
              {
                instanceId: instance.id,
                waitTimeoutAt: instance.waitTimeoutAt,
              },
            );
            continue;
          }

          const remainingDelayMs = Math.max(0, timeoutAtMs - nowMs);
          let futureTimeoutJobId: string | undefined;
          if (remainingDelayMs > 0) {
            let timeoutJobState: WorkflowJobState | null = null;
            if (instance.timeoutJobId) {
              timeoutJobState = await jobQueue.getJobState(
                instance.timeoutJobId,
              );
              if (
                timeoutJobState === 'waiting' ||
                timeoutJobState === 'delayed' ||
                timeoutJobState === 'active' ||
                timeoutJobState === 'prioritized' ||
                timeoutJobState === 'waiting-children'
              ) {
                result.skippedInstances += 1;
                continue;
              }
            }

            futureTimeoutJobId =
              instance.timeoutJobId && timeoutJobState === null
                ? instance.timeoutJobId
                : createReconciledTimeoutJobId(
                    instance.id,
                    instance.waitTimeoutAt,
                  );
          }

          const jobId = await jobQueue.scheduleExecution(
            instance.id,
            instance.workflowName,
            instance.version,
            remainingDelayMs,
            futureTimeoutJobId
              ? {
                  jobId: futureTimeoutJobId,
                }
              : undefined,
          );

          result.scheduledInstances += 1;
          runtimeLogger.info('Reconciled waiting workflow execution', {
            instanceId: instance.id,
            waitTimeoutAt: instance.waitTimeoutAt,
            timeoutJobId: instance.timeoutJobId,
            scheduledJobId: jobId,
            delayMs: remainingDelayMs,
          });
        } catch (error) {
          result.failedInstances += 1;
          runtimeLogger.error(
            'Failed to reconcile waiting workflow execution',
            {
              instanceId: instance.id,
              error: serializeError(error),
            },
          );
        }
      }
      if (instances.length < pageSize) break;
    }

    return result;
  }

  async function reconcileWorkflowOutputs(
    params: WorkflowOutputReconciliationParams = {},
  ): Promise<WorkflowOutputReconciliationResult> {
    if (params.limit !== undefined) {
      assertPositiveInteger(
        'workflow output reconciliation limit',
        params.limit,
      );
    }
    const pendingOutputs = await storage.listPendingOutputs({
      now: params.now,
      limit: params.limit,
    });
    let scheduledOutputs = 0;
    let missingConsumerError:
      WorkflowOutputConsumerConfigurationError | undefined;
    for (const output of pendingOutputs) {
      const outputConsumer = resolveOutputConsumer(output);
      if (outputConsumer === undefined) {
        missingConsumerError = new WorkflowOutputConsumerConfigurationError(
          'Pending actionable workflow output has no configured consumer',
          { outputId: output.id, pendingOutputs: pendingOutputs.length },
        );
        continue;
      }
      const claims = await storage.claimOutput({
        consumerId: outputConsumer.consumerId,
        route: outputConsumer.route,
        leaseMs: outputConsumer.leaseMs,
        maxAttempts: outputConsumer.maxAttempts,
        outputId: output.id,
        limit: 1,
        now: params.now,
      });
      for (const claim of claims) {
        await jobQueue.scheduleOutputDelivery(claim.ref);
        scheduledOutputs += 1;
      }
    }

    if (missingConsumerError) {
      throw new WorkflowOutputReconciliationError(
        'Workflow output reconciliation completed with observable failures',
        {
          pendingOutputs: pendingOutputs.length,
          scheduledOutputs,
          missingConsumerError,
        },
      );
    }

    return {
      pendingOutputs: pendingOutputs.length,
      scheduledOutputs,
    };
  }

  async function deliverWorkflowOutput(
    ref: WorkflowOutputClaimRef,
  ): Promise<Result<void, WorkflowOutputApplicationError>> {
    const currentOutput = await storage.getOutput(ref.outputId);
    if (currentOutput === null || currentOutput.kind !== 'actionable')
      throw new WorkflowOutputConsumerConfigurationError(
        'Workflow output delivery references no actionable output',
        { outputId: ref.outputId },
      );
    const outputConsumer = resolveOutputConsumer(currentOutput);
    if (!outputConsumer) {
      throw new WorkflowOutputConsumerConfigurationError(
        'Workflow output delivery attempted without a configured consumer',
        {
          outputId: ref.outputId,
          claimConsumerId: ref.consumerId,
        },
      );
    }
    if (ref.consumerId !== outputConsumer.consumerId) {
      throw new WorkflowOutputConsumerConfigurationError(
        'Workflow output delivery claim does not match configured consumer route',
        {
          outputId: ref.outputId,
          claimConsumerId: ref.consumerId,
          configuredConsumerId: outputConsumer.consumerId,
          configuredRoute: outputConsumer.route,
        },
      );
    }
    const definition = selectedDefinition(
      currentOutput.workflowName,
      currentOutput.workflowVersion,
    );
    const payload = checkedOutputPayload(definition, currentOutput);
    if (payload.isOk()) currentOutput.payload = payload.value;

    if (
      currentOutput.status === 'delivered' &&
      currentOutput.consumerId === outputConsumer.consumerId &&
      currentOutput.route === outputConsumer.route &&
      currentOutput.attempts.succeeded.attemptId === ref.attemptId
    ) {
      if (payload.isErr()) return err(payload.error);
      const replayedClaim: WorkflowOutputAfterCheckpointClaim = {
        output: currentOutput,
        ref,
        checkpoint: currentOutput.checkpoint,
      };
      const activated = await runAfterConsumerCheckpointHook(
        replayedClaim,
        currentOutput.checkpoint,
      );
      if (activated.isErr()) return err(activated.error);
      await storage.markOutputDelivered({ ref });
      return ok(undefined);
    }
    if (currentOutput.status !== 'claimed') {
      return ok(undefined);
    }
    if (
      currentOutput.consumerId !== outputConsumer.consumerId ||
      currentOutput.route !== outputConsumer.route
    ) {
      throw new WorkflowOutputConsumerConfigurationError(
        'Claimed workflow output does not match configured consumer route',
        {
          outputId: ref.outputId,
          claimConsumerId: currentOutput.consumerId,
          claimRoute: currentOutput.route,
          configuredConsumerId: outputConsumer.consumerId,
          configuredRoute: outputConsumer.route,
          status: currentOutput.status,
        },
      );
    }

    const currentAttempt = currentOutput.attempts.open;
    if (
      currentAttempt.attemptId !== ref.attemptId ||
      currentAttempt.consumerId !== ref.consumerId ||
      currentAttempt.consumerId !== outputConsumer.consumerId ||
      currentAttempt.route !== outputConsumer.route
    ) {
      throw new WorkflowOutputConsumerConfigurationError(
        'Workflow output delivery ref is not the latest claimed attempt',
        {
          outputId: ref.outputId,
          claimConsumerId: ref.consumerId,
          claimRoute: currentAttempt?.route,
          configuredConsumerId: outputConsumer.consumerId,
          configuredRoute: outputConsumer.route,
          status: currentOutput.status,
        },
      );
    }

    const storedCheckpoint = await storage.getConsumerCheckpoint(
      outputConsumer.consumerId,
      ref.outputId,
    );
    const claim: WorkflowOutputClaim = {
      output: currentOutput,
      ref,
      checkpoint: storedCheckpoint,
    };

    if (!storedCheckpoint) {
      const claimExpiresAtMs = Date.parse(currentAttempt.expiresAt);
      if (
        !Number.isFinite(claimExpiresAtMs) ||
        Date.now() >= claimExpiresAtMs
      ) {
        throw new WorkflowOutputConsumerConfigurationError(
          'Workflow output delivery claim has expired',
          {
            outputId: ref.outputId,
            claimConsumerId: ref.consumerId,
            claimRoute: currentAttempt.route,
            configuredConsumerId: outputConsumer.consumerId,
            configuredRoute: outputConsumer.route,
            status: currentOutput.status,
          },
        );
      }
    }

    if (storedCheckpoint) {
      const retryAt = currentOutput.checkpointRetry?.retryAt;
      if (retryAt !== undefined && Date.parse(retryAt) > Date.now()) {
        await jobQueue.scheduleOutputReconciliation(
          Math.max(1, Date.parse(retryAt) - Date.now()),
        );
        return ok(undefined);
      }
      if (payload.isErr()) {
        await recordCheckpointDeliveryFailure(
          ref,
          outputConsumer,
          payload.error,
        );
        return err(payload.error);
      }
      const activated = await runAfterConsumerCheckpointHook(
        claim,
        storedCheckpoint,
      );
      if (activated.isErr()) return err(activated.error);
      await storage.markOutputDelivered({ ref });
      return ok(undefined);
    }

    const recordFailure = async (error: unknown): Promise<void> => {
      const deadLetter =
        currentOutput.attempts.failed.length + 1 >= outputConsumer.maxAttempts;
      const retryAt = deadLetter
        ? undefined
        : new Date(Date.now() + outputConsumer.retryDelayMs).toISOString();
      const failed = await storage.recordOutputDeliveryFailure(
        retryAt
          ? { ref, error: serializeError(error), retryAt }
          : { ref, error: serializeError(error), deadLetter: true },
      );
      if (failed && retryAt)
        await jobQueue.scheduleOutputReconciliation(
          Math.max(0, Date.parse(retryAt) - Date.now()),
        );
    };
    if (payload.isErr()) {
      await recordFailure(payload.error);
      return err(payload.error);
    }

    let application: Result<
      WorkflowOutputConsumerCheckpoint,
      WorkflowOutputApplicationError
    >;
    try {
      if (outputConsumer.application === 'local-transaction') {
        application = await outputConsumer.applyAndCheckpoint(claim);
      } else {
        const checkpoint = await outputConsumer.apply(claim);
        application = checkpoint.isErr()
          ? err(checkpoint.error)
          : ok(
              await storage.recordConsumerCheckpoint({
                ref,
                checkpoint: checkpoint.value,
              }),
            );
      }
    } catch (error) {
      const checkpoint = await storage.getConsumerCheckpoint(
        outputConsumer.consumerId,
        ref.outputId,
      );
      if (checkpoint === null) await recordFailure(error);
      else await recordCheckpointDeliveryFailure(ref, outputConsumer, error);
      throw error;
    }
    if (application.isErr()) {
      const checkpoint = await storage.getConsumerCheckpoint(
        outputConsumer.consumerId,
        ref.outputId,
      );
      if (checkpoint === null) await recordFailure(application.error);
      else
        await recordCheckpointDeliveryFailure(
          ref,
          outputConsumer,
          application.error,
        );
      return err(application.error);
    }
    const activated = await runAfterConsumerCheckpointHook(
      claim,
      application.value,
    );
    if (activated.isErr()) return err(activated.error);
    await storage.markOutputDelivered({ ref });
    return ok(undefined);
  }

  async function recordCheckpointDeliveryFailure(
    ref: WorkflowOutputClaimRef,
    consumer: WorkflowOutputConsumer,
    error: unknown,
  ): Promise<void> {
    const now = Date.now();
    const retryAt = new Date(
      now + Math.max(1, consumer.retryDelayMs),
    ).toISOString();
    const updated = await storage.recordOutputCheckpointFailure({
      ref,
      error: serializeError(error),
      maxAttempts: consumer.maxAttempts,
      now: new Date(now).toISOString(),
      retryAt,
    });
    if (updated?.status === 'claimed')
      await jobQueue.scheduleOutputReconciliation(
        Math.max(1, Date.parse(retryAt) - Date.now()),
      );
  }

  async function runAfterConsumerCheckpointHook(
    claim: WorkflowOutputAfterCheckpointClaim,
    checkpoint: WorkflowOutputConsumerCheckpoint,
  ): Promise<Result<void, WorkflowOutputApplicationError>> {
    const outputConsumer = resolveOutputConsumer(claim.output);
    if (!outputConsumer?.afterCheckpoint) return ok(undefined);
    let result: Result<void, WorkflowOutputApplicationError>;
    try {
      result = await outputConsumer.afterCheckpoint(claim, checkpoint);
    } catch (error) {
      await recordCheckpointDeliveryFailure(claim.ref, outputConsumer, error);
      throw error;
    }
    if (result.isErr()) {
      await recordCheckpointDeliveryFailure(
        claim.ref,
        outputConsumer,
        result.error,
      );
      runtimeLogger.error('Workflow output after-checkpoint hook failed', {
        outputId: claim.ref.outputId,
        attemptId: claim.ref.attemptId,
        consumerId: claim.ref.consumerId,
        route: claim.output.route,
        error: serializeError(result.error),
      });
    }
    return result;
  }

  async function getWorkflowInstance(
    instanceId: string,
  ): Promise<
    Result<WorkflowInstance<JsonValue> | null, WorkflowValidationError>
  > {
    const instance = await storage.getInstance(instanceId);
    if (!instance) {
      return ok(null);
    }
    return checkedInstance(instance);
  }

  async function listWorkflowInstancesByToken(params: {
    workflowName: string;
    token: string;
    statuses?: WorkflowInstance<JsonValue>['status'][];
  }): Promise<WorkflowInstance<JsonValue>[]> {
    const instances = await storage.findInstancesByToken(params.token);
    const statuses = params.statuses;

    return instances.filter((instance) => {
      if (instance.workflowName !== params.workflowName) {
        return false;
      }

      if (!statuses || statuses.length === 0) {
        return true;
      }

      return statuses.includes(instance.status);
    });
  }

  async function cancelWorkflowInstance(params: {
    instanceId: string;
    reason?: string;
    expectedModified?: string;
    retention?: WorkflowRetentionPolicy;
  }): Promise<boolean> {
    return (await retireWorkflowInstance(params)) === 'cancelled';
  }

  async function retireWorkflowInstance(params: {
    instanceId: string;
    reason?: string;
    expectedModified?: string;
    retention?: WorkflowRetentionPolicy;
  }): Promise<WorkflowRetirement> {
    const maxUpdateAttempts = 3;
    for (let attempt = 1; attempt <= maxUpdateAttempts; attempt += 1) {
      const instance = await storage.getInstance(params.instanceId);
      if (!instance) {
        return 'unchanged';
      }
      // The caller observed an earlier run; this one is not theirs to stop.
      if (
        params.expectedModified !== undefined &&
        instance.modified !== params.expectedModified
      ) {
        return 'unchanged';
      }

      if (
        instance.status === 'completed' ||
        instance.status === 'failed' ||
        instance.status === 'cancelled'
      ) {
        // An earlier cancel may have stopped before discarding.
        if (getWorkflow(instance.workflowName, instance.version) === undefined)
          await storage.discardUnsettledOutputs(instance.id);
        // Terminal before retention existed: start its clock now.
        if (
          params.retention !== undefined &&
          instance.retainUntil === undefined &&
          (await storage.retainTerminalInstance(
            instance.id,
            new Date(
              Date.now() +
                Math.max(params.retention.historyMs, params.retention.failedMs),
            ).toISOString(),
          ))
        )
          return 'retained';
        return 'unchanged';
      }

      const timeoutJobId = instance.timeoutJobId;
      try {
        const now = new Date().toISOString();
        const payload = { reason: params.reason ?? null };
        await commitTransition({
          instanceId: params.instanceId,
          updates: {
            status: 'cancelled',
            eventTokens: [],
            waitMode: undefined,
            waitingStepKey: undefined,
            waitTimeoutAt: undefined,
            waitTimeoutNext: undefined,
            timeoutJobId: undefined,
            lock: undefined,
          },
          events: [
            {
              eventType: 'failed',
              payload: { cancelled: true, ...payload },
              timestamp: now,
            },
          ],
          terminalOutput: {
            kind: 'terminal',
            name: 'cancelled',
            payload,
            status: 'cancelled',
          },
          ...(params.retention === undefined
            ? {}
            : {
                retainUntil: new Date(
                  Date.parse(now) +
                    Math.max(
                      params.retention.historyMs,
                      params.retention.failedMs,
                    ),
                ).toISOString(),
              }),
          now,
        });

        await jobQueue.removeExecutionJobs(instance.id);

        if (timeoutJobId) {
          await jobQueue.removeJob(timeoutJobId);
        }

        // A retired version's operations have no installed resolver or
        // consumer: its undelivered outputs would wake output reconciliation
        // forever and hold back retention. Nothing can apply them; drop them.
        if (
          getWorkflow(instance.workflowName, instance.version) === undefined
        ) {
          const discarded = await storage.discardUnsettledOutputs(instance.id);
          if (discarded > 0)
            runtimeLogger.info(
              'Discarded undeliverable outputs of a retired workflow',
              {
                instanceId: instance.id,
                workflowName: instance.workflowName,
                workflowVersion: instance.version,
                discarded,
              },
            );
        }

        // Checkpoint evidence proves application already happened. Finish its
        // consumer-owned delivery, never reapply or blanket-skip external hooks.
        for await (const output of storage.iterateOutputsForInstance(
          instance.id,
          {
            status: 'claimed',
          },
        )) {
          if (output.kind !== 'actionable' || output.status !== 'claimed')
            continue;
          const consumer = resolveOutputConsumer(output);
          if (
            consumer === undefined ||
            consumer.consumerId !== output.consumerId ||
            consumer.route !== output.route
          )
            continue;
          const checkpoint = await storage.getConsumerCheckpoint(
            output.consumerId,
            output.id,
          );
          if (checkpoint === null) continue;
          const settled = await deliverWorkflowOutput({
            outputId: output.id,
            consumerId: output.consumerId,
            attemptId: checkpoint.attemptId,
          });
          if (settled.isErr())
            runtimeLogger.warn(
              'Cancelled workflow checkpoint settlement deferred',
              {
                instanceId: instance.id,
                outputId: output.id,
                error: serializeError(settled.error),
              },
            );
        }

        const cancelled = await storage.getInstance(instance.id);
        if (cancelled !== null) await notifyParent(cancelled);

        runtimeLogger.info('Cancelled workflow instance', {
          instanceId: params.instanceId,
          workflowName: instance.workflowName,
          reason: params.reason,
        });
        return 'cancelled';
      } catch (error) {
        if (!(error instanceof WorkflowTransitionConflictError)) {
          throw error;
        }
        if (attempt === maxUpdateAttempts) {
          throw error;
        }
      }
    }
    return 'unchanged';
  }

  /**
   * Execute a stage-based workflow stage
   */
  async function executeStage(
    workflow: AnyStageWorkflowDefinition,
    stored: WorkflowInstance<JsonValue>,
    assertLeaseActive?: () => Promise<void>,
  ): Promise<void> {
    const instance = await resumeElapsedStageTimer(stored, assertLeaseActive);
    const { id: instanceId, currentStage, snapshot } = instance;

    const stageLogger = runtimeLogger.child({
      component: 'workflow-stage',
      instanceId,
      stageName: currentStage,
    });

    const stageDefinition = workflow.stages[currentStage];
    if (!stageDefinition) {
      throw new Error(
        `Stage ${currentStage} not found in workflow ${workflow.name}`,
      );
    }

    stageLogger.info('Executing stage');

    const contextData = instance.contextData ?? {};

    const stageHistory = await storage.getStageEvents(instanceId);
    if (stageHistory === undefined)
      throw new Error('Stage has no durable entry event.');
    const { entry } = stageHistory;
    if (workflow.history === 'current-stage') {
      await storage.retireStageHistory(instanceId, entry, 16);
    }
    const receivedEvents = checkedHistory(workflow, stageHistory.received);
    if (receivedEvents.isErr()) {
      await persistValidationFailure(instance, receivedEvents.error);
      return;
    }
    const stageEventsByName = new Map<
      string,
      Array<Pick<WorkflowEvent, 'id' | 'sequence' | 'timestamp' | 'payload'>>
    >();

    for (const event of receivedEvents.value) {
      const payload = asObject(event.payload);
      const eventName = payload?.eventName;
      if (typeof eventName !== 'string') {
        continue;
      }

      const eventPayload = payload?.payload;
      if (eventPayload === undefined) {
        continue;
      }

      const existing = stageEventsByName.get(eventName) ?? [];
      existing.push({
        id: event.id,
        sequence: event.sequence,
        timestamp: event.timestamp,
        payload: eventPayload,
      });
      stageEventsByName.set(eventName, existing);
    }

    const events: RuntimeContext<JsonValue>['events'] = Object.fromEntries(
      Object.keys(workflow.contract.events).map((eventName) => [
        eventName,
        { received: () => stageEventsByName.get(eventName) ?? [] },
      ]),
    );
    const runtime: RuntimeContext<JsonValue> = {
      instanceId,
      events,
      stageExecutionId: entry.id,
      isWorkflowInstalled: (name, version) =>
        getWorkflow(name, version) !== undefined,
      cancelWorkflow: (childId, reason) =>
        cancelWorkflowInstance({
          instanceId: childId,
          reason,
          retention: workflow.contract.retention,
        }),
      startWorkflow: async ({ notify, ...child }) => {
        // A child left by another version of the same workflow (its definition
        // possibly no longer installed) is the parent's to settle, not an error.
        const existing = await storage.getInstance(child.instanceId);
        if (
          existing !== null &&
          existing.workflowName === child.workflowName &&
          existing.version !== child.workflowVersion
        )
          return ok(existing);
        const definition = getWorkflow(
          child.workflowName,
          child.workflowVersion,
        );
        if (definition === undefined)
          return err(
            recoveryFailure(
              workflow,
              `child:${child.instanceId}`,
              'installed child workflow',
              child.workflowName,
            ),
          );
        return startWorkflowInstance(
          definition,
          child.input,
          { instanceId: child.instanceId },
          notify === undefined
            ? undefined
            : {
                instanceId,
                workflowName: workflow.name,
                workflowVersion: workflow.version,
                eventName: notify.eventName,
                token: notify.token,
              },
        );
      },
    };

    // Handle a due stage wait timeout before invoking the stage.
    if (
      instance.status === 'waiting' &&
      instance.waitTimeoutAt &&
      instance.waitTimeoutNext &&
      Date.now() >= new Date(instance.waitTimeoutAt).getTime()
    ) {
      stageLogger.info('Wait timeout expired, transitioning to timeout stage', {
        timeoutNext: instance.waitTimeoutNext,
      });

      const now = new Date().toISOString();
      await commitTransition({
        instanceId,
        updates: {
          status: 'running',
          currentStage: instance.waitTimeoutNext,
          eventTokens: [],
          waitMode: undefined,
          waitTimeoutAt: undefined,
          waitTimeoutNext: undefined,
          timeoutJobId: undefined,
          contextData,
        },
        events: [
          {
            eventType: 'stage_completed',
            stageName: currentStage,
            payload: { timedOut: true, next: instance.waitTimeoutNext },
            timestamp: now,
          },
        ],
        expectedLockExecutionId: instance.lock?.executionId,
        now,
      });

      await jobQueue.scheduleExecution(
        instanceId,
        workflow.name,
        workflow.version,
        0,
      );
      return;
    }

    // Execute stage
    let result: StageResult<JsonValue>;
    try {
      const executed = await stageDefinition.execute(snapshot, runtime);
      if (executed.isErr()) {
        await persistValidationFailure(instance, executed.error);
        return;
      }
      result = executed.value;
    } catch (error) {
      const errorDetails = serializeError(error);
      stageLogger.error('Stage execution failed', { error: errorDetails });

      const now = new Date().toISOString();
      const payload = { error: errorDetails };
      await commitTransition({
        instanceId,
        updates: {
          status: 'failed',
          contextData,
        },
        events: [
          {
            eventType: 'failed',
            stageName: currentStage,
            payload,
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'failed',
          payload,
          status: 'failed',
        },
        expectedLockExecutionId: instance.lock?.executionId,
        now,
      });

      throw error;
    }

    // Handle result
    if (assertLeaseActive) {
      await assertLeaseActive();
    }

    await handleStageResult(
      workflow,
      instance,
      result,
      contextData,
      assertLeaseActive,
    );
  }

  /**
   * A stage sleep, or a stage failure's retry backoff, is a durable timer: the
   * instance waits with a deadline, no tokens and no timeout stage. Once the
   * deadline has passed it runs again, in the stage it is already in. An
   * execution before the deadline never gets here: `executeWorkflowStage`
   * skips a wait that has not resolved.
   */
  async function resumeElapsedStageTimer(
    instance: WorkflowInstance<JsonValue>,
    assertLeaseActive?: () => Promise<void>,
  ): Promise<WorkflowInstance<JsonValue>> {
    if (
      instance.status !== 'waiting' ||
      instance.eventTokens.length > 0 ||
      instance.waitTimeoutNext !== undefined ||
      instance.waitTimeoutAt === undefined ||
      Date.now() < Date.parse(instance.waitTimeoutAt)
    )
      return instance;
    if (assertLeaseActive) await assertLeaseActive();
    const now = new Date().toISOString();
    const resumed = await commitTransition({
      instanceId: instance.id,
      updates: {
        status: 'running',
        waitMode: undefined,
        waitTimeoutAt: undefined,
        timeoutJobId: undefined,
      },
      events: [],
      expectedLockExecutionId: instance.lock?.executionId,
      now,
    });
    // Keep the input and snapshot already checked against the owner schemas.
    return {
      ...resumed.instance,
      input: instance.input,
      snapshot: instance.snapshot,
    };
  }

  /**
   * Execute a function-style workflow tick with durable step replay.
   */
  async function executeFunctionWorkflow(
    workflow: AnyFunctionWorkflowDefinition,
    instance: WorkflowInstance<JsonValue>,
    assertLeaseActive?: () => Promise<void>,
  ): Promise<void> {
    const { id: instanceId } = instance;
    const stageLogger = runtimeLogger.child({
      component: 'workflow-function',
      instanceId,
      workflowName: workflow.name,
      mode: 'function',
    });

    // This run's history only: a restarted instance keeps earlier runs' rows
    // until the restart retires them, and replay must never read them.
    const history = checkedHistory(
      workflow,
      await storage.getRunEvents(instanceId),
    );
    if (history.isErr()) {
      await persistValidationFailure(instance, history.error);
      return;
    }
    if (assertLeaseActive) {
      await assertLeaseActive();
    }

    const completedSteps = new Map<string, JsonValue>();
    const startedSteps = new Set<string>();
    const completedSleeps = new Set<string>();
    const sleepSchedule = new Map<string, { dueAt: string }>();
    const resolvedWaits = new Map<string, StepWaitResult>();
    const receivedByToken = new Map<string, JsonValue>();
    // Receipts from before this run belong to an earlier run.
    const runStartSequence = history.value[0]?.sequence ?? 0;
    const admissionResolutions = new Map<string, WorkflowAdmissionResolution>();

    for (const event of history.value) {
      if (event.eventType === 'function_admission_resolved') {
        const resolution = validateWorkflowAdmissionResolution(event.payload);
        if (!resolution.success)
          throw new Error('Persisted admission resolution failed validation');
        admissionResolutions.set(resolution.data.stepName, resolution.data);
        continue;
      }
      const payload = asObject(event.payload);
      if (!payload) {
        continue;
      }
      if (event.eventType === 'function_step_started') {
        if (typeof payload.stepName === 'string') {
          startedSteps.add(payload.stepName);
        }
        continue;
      }

      if (event.eventType === 'function_step_completed') {
        if (typeof payload.stepName === 'string') {
          if (payload.result !== undefined) {
            completedSteps.set(payload.stepName, payload.result);
          }
        }
        continue;
      }

      if (event.eventType === 'function_sleep_scheduled') {
        if (
          typeof payload.stepName === 'string' &&
          typeof payload.dueAt === 'string'
        ) {
          sleepSchedule.set(payload.stepName, { dueAt: payload.dueAt });
        }
        continue;
      }

      if (event.eventType === 'function_sleep_completed') {
        if (typeof payload.stepName === 'string') {
          completedSleeps.add(payload.stepName);
        }
        continue;
      }

      if (event.eventType === 'event_received') {
        const receipt = getReceivedEventLogicalIdentity(event.payload);
        if (receipt !== undefined)
          receivedByToken.set(receipt.token, receipt.payload);
        continue;
      }

      if (event.eventType === 'function_wait_resolved') {
        if (typeof payload.stepName === 'string') {
          const timedOut = payload.timedOut === true;
          const token =
            typeof payload.token === 'string' ? payload.token : undefined;
          const waitResult: StepWaitResult =
            timedOut || payload.payload === undefined
              ? { timedOut, token }
              : { timedOut, token, payload: payload.payload };
          resolvedWaits.set(payload.stepName, waitResult);
        }
      }
    }

    let mutableInstance = instance;

    const step: StepApi = {
      instanceId,
      fail: async (failure): Promise<never> => {
        // A failure that asks for retry runs the workflow again after its
        // backoff: completed steps replay, so only what failed runs again.
        const retry = failureRetryPlan(
          failure,
          [...sleepSchedule.keys()].filter((name) =>
            name.startsWith(failureRetryStepPrefix),
          ).length,
        );
        if (retry !== undefined) {
          stageLogger.info('Function workflow failure will be retried', {
            reason: failure.reason,
            attempt: retry.attempt,
            backoffMs: retry.backoffMs,
          });
          await step.sleep(
            `${failureRetryStepPrefix}${retry.attempt}`,
            retry.backoffMs,
          );
        }
        const now = new Date().toISOString();
        await commitTransition({
          instanceId,
          updates: { status: 'failed' },
          events: [{ eventType: 'failed', payload: failure, timestamp: now }],
          terminalOutput: {
            kind: 'terminal',
            name: 'failed',
            payload: failure,
            status: 'failed',
          },
          expectedLockExecutionId: instance.lock?.executionId,
          outputs: failure.outputs,
          now,
        });
        throw new FunctionExecutionYield('failed');
      },
      waitForEvent: async <P extends JsonValue>(
        event: WorkflowBoundSchemaEvent<P>,
        options: WorkflowEventWaitOptions,
      ): Promise<WorkflowEventWaitResult<P>> => {
        if (workflow.contract.events[event.name] !== event) {
          return step.fail({
            type: 'failure',
            reason: 'Event belongs to another workflow',
          });
        }
        const previous = admissionResolutions.get(options.name);
        if (previous) {
          if (previous.eventName !== event.name) {
            return step.fail({
              type: 'failure',
              reason: 'Replayed wait selected a different event',
            });
          }
          if (previous.result.status === 'timed-out') return previous.result;
          const validated = event.schema.validate(previous.result.payload);
          if (!validated.success)
            return step.fail({
              type: 'failure',
              reason: 'Persisted event payload failed its installed schema',
            });
          return { ...previous.result, payload: validated.data };
        }
        const pending = await storage.getPendingAdmission(
          instanceId,
          event.name,
          options.token,
        );
        if (pending) {
          const validated = event.schema.validate(pending.payload);
          if (!validated.success)
            return step.fail({
              type: 'failure',
              reason: 'Pending event payload failed its installed schema',
            });
          const result: WorkflowEventWaitResult<JsonValue> = {
            status: 'received',
            eventId: pending.eventId,
            token: pending.token,
            payload: pending.payload,
          };
          const resolution: WorkflowAdmissionResolution = {
            stepName: options.name,
            eventName: event.name,
            result,
          };
          const now = new Date().toISOString();
          const transition = await commitTransition({
            instanceId,
            consumeAdmissionId: pending.id,
            updates: {
              status: 'running',
              eventTokens: [],
              waitMode: undefined,
              waitingStepKey: undefined,
              waitTimeoutAt: undefined,
              timeoutJobId: undefined,
            },
            events: [
              {
                eventType: 'function_admission_resolved',
                payload: resolution,
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          mutableInstance = transition.instance;
          admissionResolutions.set(options.name, resolution);
          return { ...result, payload: validated.data };
        }
        const waited = await waitForTokens('any', {
          name: options.name,
          tokens: [`workflow-admission:${event.name}:${options.token}`],
          timeout: options.timeout,
        });
        if (!waited.timedOut)
          return step.fail({
            type: 'failure',
            reason:
              'Typed event wait received an exact reply instead of admission',
          });
        const resolution: WorkflowAdmissionResolution = {
          stepName: options.name,
          eventName: event.name,
          result: { status: 'timed-out' },
        };
        const now = new Date().toISOString();
        const transition = await commitTransition({
          instanceId,
          events: [
            {
              eventType: 'function_admission_resolved',
              payload: resolution,
              timestamp: now,
            },
          ],
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        mutableInstance = transition.instance;
        admissionResolutions.set(options.name, resolution);
        return { status: 'timed-out' };
      },
      run: async (
        options: StepRunOptions,
        fn: () => Promise<JsonValue>,
      ): Promise<JsonValue> => {
        const { name, resource } = options;
        const completed = completedSteps.get(name);
        if (completed !== undefined) return completed;

        if (options.replay === 'never' && startedSteps.has(name)) {
          const result = options.interruptedResult;
          const now = new Date().toISOString();
          const transition = await commitTransition({
            instanceId,
            events: [
              {
                eventType: 'function_step_completed',
                payload: { stepName: name, result },
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          mutableInstance = transition.instance;
          completedSteps.set(name, result);
          return result;
        }

        let resourceLease: ConcurrencyLease | null = null;
        if (resource) {
          resourceLease = await acquireResourceExecutionLease(
            resource,
            options.maxActive,
          );
          if (!resourceLease) {
            await scheduleRetry(workflow, instanceId);
            throw new FunctionExecutionYield('concurrency');
          }
        }

        try {
          if (options.replay === 'never') {
            const now = new Date().toISOString();
            const transition = await commitTransition({
              instanceId,
              events: [
                {
                  eventType: 'function_step_started',
                  payload: { stepName: name },
                  timestamp: now,
                },
              ],
              expectedLockExecutionId: instance.lock?.executionId,
              now,
            });
            mutableInstance = transition.instance;
            startedSteps.add(name);
          }

          const result = await fn();
          const now = new Date().toISOString();
          const transition = await commitTransition({
            instanceId,
            events: [
              {
                eventType: 'function_step_completed',
                payload: { stepName: name, result },
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          mutableInstance = transition.instance;
          completedSteps.set(name, result);
          return result;
        } finally {
          if (resourceLease) {
            await resourceLease.release();
          }
        }
      },

      sleep: async (name: string, duration: string | number): Promise<void> => {
        if (completedSleeps.has(name)) {
          return;
        }

        const scheduled = sleepSchedule.get(name);

        if (!scheduled) {
          const durationMs =
            typeof duration === 'number' ? duration : parseDuration(duration);
          const dueAt = new Date(Date.now() + durationMs).toISOString();

          const timeoutJobId = await jobQueue.scheduleExecution(
            instanceId,
            workflow.name,
            workflow.version,
            durationMs,
          );

          const now = new Date().toISOString();
          const transition = await commitTransition({
            instanceId,
            updates: {
              status: 'waiting',
              waitMode: 'all',
              waitingStepKey: name,
              waitTimeoutAt: dueAt,
              timeoutJobId,
              eventTokens: [],
            },
            events: [
              {
                eventType: 'function_sleep_scheduled',
                payload: { stepName: name, dueAt, duration },
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          mutableInstance = transition.instance;

          throw new FunctionExecutionYield('sleep');
        }

        if (Date.now() < new Date(scheduled.dueAt).getTime()) {
          throw new FunctionExecutionYield('sleep');
        }

        {
          const now = new Date().toISOString();
          const transition = await commitTransition({
            instanceId,
            updates: {
              status: 'running',
              waitMode: undefined,
              waitingStepKey: undefined,
              waitTimeoutAt: undefined,
              timeoutJobId: undefined,
              eventTokens: [],
            },
            events: [
              {
                eventType: 'function_sleep_completed',
                payload: { stepName: name },
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          mutableInstance = transition.instance;
        }

        completedSleeps.add(name);
      },

      waitForAny: async (options: StepWaitOptions): Promise<StepWaitResult> => {
        return waitForTokens('any', options);
      },

      waitForAll: async (options: StepWaitOptions): Promise<StepWaitResult> => {
        const result = await waitForTokens('all', options);
        const payloads: Record<string, JsonValue> = {};
        for (const token of options.tokens) {
          const payload =
            receivedByToken.get(token) ??
            (result.token === token ? result.payload : undefined);
          if (payload !== undefined) payloads[token] = payload;
        }
        return { ...result, payloads };
      },

      startWorkflow: async (child) => {
        const stepName = `start-workflow:${child.instanceId}`;
        if (completedSteps.has(stepName)) return ok(undefined);
        const definition = getWorkflow(
          child.workflowName,
          child.workflowVersion,
        );
        if (definition === undefined)
          return err(
            recoveryFailure(
              workflow,
              `child:${child.instanceId}`,
              'installed child workflow',
              child.workflowName,
            ),
          );
        let started: Awaited<ReturnType<typeof startWorkflowInstance>>;
        try {
          started = await startWorkflowInstance(
            definition,
            child.input,
            { instanceId: child.instanceId },
            undefined,
          );
        } catch (error) {
          // The runtime's own control flow passes through; anything else
          // (storage unavailable) is a start that can be asked again.
          if (isRuntimeControlError(error)) throw error;
          stageLogger.warn('Child workflow start failed', {
            childInstanceId: child.instanceId,
            error: serializeError(error),
          });
          return err(
            WorkflowStartFailedError.create('Workflow child start failed', {
              workflowName: child.workflowName,
              workflowVersion: child.workflowVersion,
              instanceId: child.instanceId,
              cause: error instanceof Error ? error.message : String(error),
            }),
          );
        }
        if (started.isErr()) return err(started.error);
        const now = new Date().toISOString();
        const transition = await commitTransition({
          instanceId,
          events: [
            {
              eventType: 'function_step_completed',
              payload: { stepName, result: null },
              timestamp: now,
            },
          ],
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        mutableInstance = transition.instance;
        completedSteps.set(stepName, null);
        return ok(undefined);
      },

      emitOutput: async (
        name: string,
        payload: JsonValue,
        correlation,
      ): Promise<void> => {
        const eventKey = `output:${name}:${JSON.stringify(correlation)}`;
        if (completedSteps.has(eventKey)) {
          return;
        }
        const now = new Date().toISOString();
        const result = await commitTransition({
          instanceId,
          events: [
            {
              eventType: 'function_step_completed',
              payload: { stepName: eventKey, result: null },
              timestamp: now,
            },
          ],
          outputs: [{ kind: 'actionable', name, payload, correlation }],
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        mutableInstance = result.instance;
        completedSteps.set(eventKey, null);
      },
    };

    const waitForTokens = async (
      mode: 'any' | 'all',
      options: StepWaitOptions,
    ): Promise<StepWaitResult> => {
      const { name, tokens, timeout } = options;

      const resolvedWait = resolvedWaits.get(name);
      if (resolvedWait !== undefined) {
        return resolvedWait;
      }

      if (
        mutableInstance.waitingStepKey &&
        mutableInstance.waitingStepKey !== name
      ) {
        throw new Error(
          `Workflow is currently waiting on ${mutableInstance.waitingStepKey}, but replay requested ${name}`,
        );
      }

      if (mutableInstance.waitingStepKey === name) {
        if (mutableInstance.status === 'running') {
          const transition = await commitTransition({
            instanceId,
            updates: { status: 'waiting' },
            events: [],
            expectedLockExecutionId: instance.lock?.executionId,
          });
          mutableInstance = transition.instance;
        }
        const timedOut =
          mutableInstance.waitTimeoutAt !== undefined &&
          Date.now() >= new Date(mutableInstance.waitTimeoutAt).getTime() &&
          mutableInstance.eventTokens.length > 0;

        if (timedOut) {
          const waitResult: StepWaitResult = { timedOut: true };

          {
            const now = new Date().toISOString();
            const transition = await commitTransition({
              instanceId,
              updates: {
                status: 'running',
                eventTokens: [],
                waitMode: undefined,
                waitingStepKey: undefined,
                waitTimeoutAt: undefined,
                timeoutJobId: undefined,
              },
              events: [
                {
                  eventType: 'function_wait_resolved',
                  payload: { stepName: name, timedOut: true },
                  timestamp: now,
                },
              ],
              expectedLockExecutionId: instance.lock?.executionId,
              now,
            });
            mutableInstance = transition.instance;
          }

          resolvedWaits.set(name, waitResult);
          return waitResult;
        }

        throw new FunctionExecutionYield('wait');
      }

      let timeoutJobId: string | undefined;
      let waitTimeoutAt: string | undefined;

      if (timeout !== undefined) {
        const timeoutMs =
          typeof timeout === 'number' ? timeout : parseDuration(timeout);
        waitTimeoutAt = new Date(Date.now() + timeoutMs).toISOString();

        timeoutJobId = await jobQueue.scheduleExecution(
          instanceId,
          workflow.name,
          workflow.version,
          timeoutMs,
        );
      }

      {
        const now = new Date().toISOString();
        const transition = await commitTransition({
          instanceId,
          updates: {
            status: 'waiting',
            eventTokens: tokens,
            waitMode: mode,
            waitingStepKey: name,
            waitTimeoutAt,
            timeoutJobId,
          },
          events: [
            {
              eventType: 'function_waiting',
              payload: {
                stepName: name,
                mode,
                tokens,
                timeout: waitTimeoutAt ?? null,
              },
              timestamp: now,
            },
          ],
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        mutableInstance = transition.instance;
      }

      const early = await takeEarlyReplies(name, mode, tokens);
      if (early !== undefined) return early;

      throw new FunctionExecutionYield('wait');
    };

    /**
     * Replies that arrived before this wait started (`holdEarlyReply`): kept
     * as receipts in this run that no earlier wait resolved. They resolve the
     * wait now, or for `waitForAll` leave it waiting on the rest. Checked
     * after the wait is committed, so a reply arriving meanwhile is either
     * found here or delivered to the wait.
     */
    const takeEarlyReplies = async (
      name: string,
      mode: 'any' | 'all',
      tokens: readonly string[],
    ): Promise<StepWaitResult | undefined> => {
      const resolvedTokens = new Set(
        [...resolvedWaits.values()].flatMap((wait) =>
          wait.token === undefined ? [] : [wait.token],
        ),
      );
      const early = new Map<string, JsonValue>();
      for (const token of tokens) {
        if (resolvedTokens.has(token)) continue;
        for (const event of await storage.selectReceivedEventsByToken(
          mutableInstance,
          token,
        )) {
          const receipt = getReceivedEventLogicalIdentity(event.payload);
          if (event.sequence >= runStartSequence && receipt !== undefined)
            early.set(token, receipt.payload);
        }
      }
      if (early.size === 0) return undefined;
      for (const [token, payload] of early) receivedByToken.set(token, payload);
      const remaining = tokens.filter((token) => !early.has(token));
      if (mode === 'all' && remaining.length > 0) {
        const transition = await commitTransition({
          instanceId,
          updates: { eventTokens: remaining },
          events: [],
          expectedLockExecutionId: instance.lock?.executionId,
        });
        mutableInstance = transition.instance;
        return undefined;
      }
      const token =
        mode === 'any'
          ? tokens.find((candidate) => early.has(candidate))
          : tokens.at(-1);
      const payload = token === undefined ? undefined : early.get(token);
      if (token === undefined || payload === undefined) return undefined;
      const now = new Date().toISOString();
      const transition = await commitTransition({
        instanceId,
        updates: {
          status: 'running',
          eventTokens: [],
          waitMode: undefined,
          waitingStepKey: undefined,
          waitTimeoutAt: undefined,
          timeoutJobId: undefined,
        },
        events: [
          {
            eventType: 'function_wait_resolved',
            payload: { stepName: name, token, timedOut: false, payload },
            timestamp: now,
          },
        ],
        expectedLockExecutionId: instance.lock?.executionId,
        now,
      });
      mutableInstance = transition.instance;
      const result: StepWaitResult = { timedOut: false, token, payload };
      resolvedWaits.set(name, result);
      return result;
    };

    try {
      // A failure retry is a sleep the handler never calls again: settle it
      // here (or keep waiting) before the run starts over.
      for (const name of sleepSchedule.keys())
        if (
          name.startsWith(failureRetryStepPrefix) &&
          !completedSleeps.has(name)
        )
          await step.sleep(name, 0);
      const executed = await workflow.execute(mutableInstance.input, step);
      if (executed.isErr()) {
        await persistValidationFailure(mutableInstance, executed.error);
        return;
      }
      const result = executed.value;

      const now = new Date().toISOString();
      await commitTransition({
        instanceId,
        updates: {
          status: 'completed',
          snapshot: result,
          eventTokens: [],
          waitMode: undefined,
          waitingStepKey: undefined,
          waitTimeoutAt: undefined,
          timeoutJobId: undefined,
        },
        events: [
          {
            eventType: 'completed',
            payload: result,
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'completed',
          payload: result,
          status: 'completed',
        },
        expectedLockExecutionId: instance.lock?.executionId,
        now,
      });

      stageLogger.info('Function workflow completed');
    } catch (error) {
      if (error instanceof FunctionExecutionYield) {
        stageLogger.debug('Function workflow yielded', {
          reason: error.reason,
        });
        return;
      }
      if (error instanceof WorkflowPendingAdmissionsError) {
        throw error;
      }
      if (error instanceof WorkflowTransitionConflictError) {
        throw error;
      }
      if (error instanceof WorkflowLeaseLostError) {
        throw error;
      }

      const now = new Date().toISOString();
      const payload = { error: serializeError(error) };
      await commitTransition({
        instanceId,
        updates: {
          status: 'failed',
        },
        events: [
          {
            eventType: 'failed',
            payload,
            timestamp: now,
          },
        ],
        terminalOutput: {
          kind: 'terminal',
          name: 'failed',
          payload,
          status: 'failed',
        },
        expectedLockExecutionId: instance.lock?.executionId,
        now,
      });

      throw error;
    }
  }

  async function persistValidationFailure(
    instance: WorkflowInstance<JsonValue>,
    error: WorkflowValidationError,
  ): Promise<void> {
    const now = new Date().toISOString();
    const payload = { error: serializeError(error) };
    await commitTransition({
      instanceId: instance.id,
      updates: { status: 'failed' },
      events: [
        {
          eventType: 'failed',
          stageName: instance.currentStage,
          payload,
          timestamp: now,
        },
      ],
      terminalOutput: {
        kind: 'terminal',
        name: 'failed',
        payload,
        status: 'failed',
      },
      expectedLockExecutionId: instance.lock?.executionId,
      now,
    });
  }

  /**
   * Handle the result of a stage execution
   */
  async function handleStageResult(
    workflow: AnyStageWorkflowDefinition,
    instance: WorkflowInstance<JsonValue>,
    result: StageResult<JsonValue>,
    contextData: Record<string, JsonValue>,
    assertLeaseActive?: () => Promise<void>,
  ): Promise<void> {
    const { id: instanceId } = instance;
    const now = new Date().toISOString();
    const commit = async (transition: WorkflowTransitionCommit) => {
      if (assertLeaseActive) {
        await assertLeaseActive();
      }
      return commitTransition(transition);
    };

    switch (result.type) {
      case 'transition': {
        await commit({
          instanceId,
          updates: {
            currentStage: result.next,
            snapshot: result.snapshot,
            contextData,
          },
          events: [
            {
              eventType: 'stage_completed',
              stageName: result.next,
              payload: result.snapshot,
              timestamp: now,
            },
          ],
          outputs: result.outputs,
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        await jobQueue.scheduleExecution(
          instanceId,
          workflow.name,
          workflow.version,
          0,
        );
        return;
      }

      case 'complete': {
        await commit({
          instanceId,
          updates: {
            status: 'completed',
            contextData,
          },
          events: [
            {
              eventType: 'completed',
              payload: result.result,
              timestamp: now,
            },
          ],
          outputs: result.outputs,
          terminalOutput: {
            kind: 'terminal',
            name: 'completed',
            payload: result.result,
            status: 'completed',
          },
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        runtimeLogger.info('Workflow completed', { instanceId });
        return;
      }

      case 'failure': {
        const retry = failureRetryPlan(
          result,
          stageFailureRetriesSinceEntry(await storage.getRunEvents(instanceId)),
        );
        if (retry !== undefined) {
          const dueAt = new Date(Date.now() + retry.backoffMs).toISOString();
          // The backoff is a durable timer (see `resumeElapsedStageTimer`):
          // nothing runs the stage again before `dueAt`, a restart included.
          const timeoutJobId = await jobQueue.scheduleExecution(
            instanceId,
            workflow.name,
            workflow.version,
            retry.backoffMs,
          );
          await commit({
            instanceId,
            updates: {
              status: 'waiting',
              eventTokens: [],
              waitMode: undefined,
              waitTimeoutAt: dueAt,
              waitTimeoutNext: undefined,
              timeoutJobId,
              contextData,
            },
            // Not a stage entry (`getStageEvents`): the retry is the same
            // stage execution, with its received events and execution id.
            // Outputs go out only with the terminal failure.
            events: [
              {
                eventType: 'failure_retry_scheduled',
                stageName: instance.currentStage,
                payload: {
                  dueAt,
                  backoffMs: retry.backoffMs,
                  attempt: retry.attempt,
                  reason: result.reason,
                },
                timestamp: now,
              },
            ],
            expectedLockExecutionId: instance.lock?.executionId,
            now,
          });
          runtimeLogger.info('Workflow stage failure will be retried', {
            instanceId,
            stage: instance.currentStage,
            reason: result.reason,
            attempt: retry.attempt,
            backoffMs: retry.backoffMs,
          });
          return;
        }
        const payload = {
          reason: result.reason,
          data: result.data ?? null,
        };
        await commit({
          instanceId,
          updates: {
            status: 'failed',
            contextData,
          },
          events: [
            {
              eventType: 'failed',
              payload,
              timestamp: now,
            },
          ],
          outputs: result.outputs,
          terminalOutput: {
            kind: 'terminal',
            name: 'failed',
            payload,
            status: 'failed',
          },
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        runtimeLogger.info('Workflow failed', {
          instanceId,
          reason: result.reason,
        });
        return;
      }

      case 'sleep':
      case 'sleepUntil': {
        const deadline =
          result.type === 'sleepUntil'
            ? validateWorkflowDeadline(result.deadline)
            : undefined;
        if (deadline && !deadline.success)
          throw new Error('Workflow deadline failed validation.');
        const durationMs =
          result.type === 'sleepUntil'
            ? Math.max(0, Date.parse(result.deadline) - Date.now())
            : typeof result.duration === 'number'
              ? result.duration
              : parseDuration(result.duration);
        const dueAt =
          result.type === 'sleepUntil'
            ? result.deadline
            : new Date(Date.now() + durationMs).toISOString();
        // The sleep is a durable timer (see `resumeElapsedStageTimer`), not
        // just a delayed job: a running instance is one any recovery may run
        // at once, so the next stage would start before `dueAt` (#1396).
        const timeoutJobId = await jobQueue.scheduleExecution(
          instanceId,
          workflow.name,
          workflow.version,
          durationMs,
        );
        await commit({
          instanceId,
          updates: {
            status: 'waiting',
            currentStage: result.next,
            snapshot: result.snapshot,
            eventTokens: [],
            waitMode: undefined,
            waitTimeoutAt: dueAt,
            waitTimeoutNext: undefined,
            timeoutJobId,
            contextData,
          },
          events: [
            {
              eventType: 'sleep_scheduled',
              stageName: result.next,
              payload:
                result.type === 'sleepUntil'
                  ? { dueAt, deadline: result.deadline }
                  : { dueAt, duration: result.duration },
              timestamp: now,
            },
          ],
          outputs: result.outputs,
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        runtimeLogger.info('Sleep scheduled via job queue', {
          instanceId,
          dueAt,
          delayMs: durationMs,
          timeoutJobId,
        });
        return;
      }

      case 'waitFor': {
        let timeoutJobId: string | undefined;
        let waitTimeoutAt: string | undefined;
        if (result.timeout) {
          const deadline =
            result.timeout.type === 'sleepUntil'
              ? validateWorkflowDeadline(result.timeout.deadline)
              : undefined;
          if (deadline && !deadline.success)
            throw new Error('Workflow wait deadline failed validation.');
          const durationMs =
            result.timeout.type === 'sleepUntil'
              ? Math.max(0, Date.parse(result.timeout.deadline) - Date.now())
              : typeof result.timeout.duration === 'number'
                ? result.timeout.duration
                : parseDuration(result.timeout.duration);
          waitTimeoutAt =
            result.timeout.type === 'sleepUntil'
              ? result.timeout.deadline
              : new Date(Date.now() + durationMs).toISOString();
          timeoutJobId = await jobQueue.scheduleExecution(
            instanceId,
            workflow.name,
            workflow.version,
            durationMs,
          );
          runtimeLogger.info('Timeout scheduled via job queue', {
            instanceId,
            dueAt: waitTimeoutAt,
            delayMs: durationMs,
            timeoutJobId,
          });
        }
        await commit({
          instanceId,
          updates: {
            status: 'waiting',
            eventTokens: result.tokens,
            waitMode: result.mode,
            waitTimeoutAt,
            waitTimeoutNext: result.timeout?.next,
            snapshot: result.snapshot,
            contextData,
            timeoutJobId,
          },
          events: [],
          outputs: result.outputs,
          expectedLockExecutionId: instance.lock?.executionId,
          now,
        });
        runtimeLogger.info('Waiting for events', {
          instanceId,
          tokens: result.tokens,
          mode: result.mode,
        });
        return;
      }
    }
  }

  async function scheduleRetry(
    workflow: { name: string; version: string },
    instanceId: string,
    delayMs?: number,
    options?: ScheduleExecutionOptions,
  ): Promise<void> {
    const retryDelayMs = delayMs ?? concurrencyOptions?.retryDelayMs ?? 1000;

    await jobQueue.scheduleExecution(
      instanceId,
      workflow.name,
      workflow.version,
      retryDelayMs,
      options,
    );
  }

  async function scheduleRetryAfterLockContention(
    workflow: { name: string; version: string },
    instanceId: string,
    now: number,
  ): Promise<void> {
    const inFlightRetry = lockRetryScheduleInFlightByInstance.get(instanceId);
    if (inFlightRetry) {
      await inFlightRetry;
      return;
    }

    const lastScheduledAt = lockRetryScheduledAtByInstance.get(instanceId);

    if (
      typeof lastScheduledAt === 'number' &&
      now - lastScheduledAt < lockContentionRetryMinIntervalMs
    ) {
      runtimeLogger.debug(
        'Skipped lock contention retry; retry already pending',
        {
          instanceId,
          minIntervalMs: lockContentionRetryMinIntervalMs,
          elapsedMs: now - lastScheduledAt,
        },
      );
      return;
    }

    const schedulePromise = scheduleRetry(
      workflow,
      instanceId,
      lockContentionRetryMinIntervalMs,
      {
        jobId: createLockContentionRetryJobId(instanceId),
      },
    )
      .then(() => {
        lockRetryScheduledAtByInstance.set(instanceId, now);
      })
      .finally(() => {
        lockRetryScheduleInFlightByInstance.delete(instanceId);
      });

    lockRetryScheduleInFlightByInstance.set(instanceId, schedulePromise);
    await schedulePromise;
  }

  async function acquireWorkflowExecutionLease(workflow: {
    name: string;
  }): Promise<ConcurrencyLease | null> {
    if (!concurrencyOptions) {
      return createNoopLease();
    }

    const maxActive = resolveMaxActive(
      concurrencyOptions.workflows?.[workflow.name],
      undefined,
    );

    if (!maxActive || maxActive <= 0) {
      return createNoopLease();
    }

    const scopes: ConcurrencyScope[] = [
      {
        kind: 'workflow',
        key: workflow.name,
        maxActive,
      },
    ];

    return concurrencyOptions.manager.acquire(
      scopes,
      concurrencyOptions.leaseMs ?? 30000,
    );
  }

  async function acquireResourceExecutionLease(
    resource: string,
    defaultMaxActive: number | undefined,
  ): Promise<ConcurrencyLease | null> {
    if (!concurrencyOptions) {
      return createNoopLease();
    }

    const maxActive = resolveMaxActive(
      concurrencyOptions.resources?.[resource],
      defaultMaxActive,
    );

    if (!maxActive || maxActive <= 0) {
      return createNoopLease();
    }

    const scopes: ConcurrencyScope[] = [
      {
        kind: 'resource',
        key: resource,
        maxActive,
      },
    ];

    return concurrencyOptions.manager.acquire(
      scopes,
      concurrencyOptions.leaseMs ?? 30000,
    );
  }

  async function listRunnableInstances(
    workflowName: string | undefined,
  ): Promise<WorkflowInstance<JsonValue>[]> {
    return storage.listRunningInstances({ workflowName });
  }
  return {
    [workflowRuntimeStart]: startWorkflow,
    executeWorkflowStage,
    emitEvent,
    emitEventAndReport,
    emitEventToInstanceAndReport,
    ensureWorkflowExecution,
    reconcileRunningExecutions,
    reconcileWaitingExecutions,
    reconcileWorkflowOutputs,
    deliverWorkflowOutput,
    listWorkflowInstancesByToken,
    cancelWorkflowInstance,
    retireWorkflowInstance,
    getWorkflowInstance,
  };
}

type WorkflowOutputConsumerErrorContext = {
  outputId?: string;
  claimConsumerId?: string;
  claimRoute?: string;
  configuredConsumerId?: string;
  configuredRoute?: string;
  status?: string;
  pendingOutputs?: number;
};

class WorkflowOutputConsumerConfigurationError extends Error {
  readonly context: WorkflowOutputConsumerErrorContext;

  constructor(message: string, context: WorkflowOutputConsumerErrorContext) {
    super(message);
    this.name = 'WorkflowOutputConsumerConfigurationError';
    this.context = context;
  }
}

type WorkflowOutputReconciliationErrorContext = {
  pendingOutputs: number;
  scheduledOutputs: number;
  missingConsumerError?: WorkflowOutputConsumerConfigurationError;
};

class WorkflowOutputReconciliationError extends Error {
  readonly context: WorkflowOutputReconciliationErrorContext;

  constructor(
    message: string,
    context: WorkflowOutputReconciliationErrorContext,
  ) {
    super(message);
    this.name = 'WorkflowOutputReconciliationError';
    this.context = context;
  }
}

function getReceivedEventLogicalIdentity(
  value: JsonValue,
): WorkflowEventLogicalIdentity | undefined {
  const payload = asObject(value);
  if (!payload) {
    return undefined;
  }
  const workflowName = payload.workflowName;
  const workflowVersion = payload.workflowVersion;
  const eventName = payload.eventName;
  const token = payload.token;
  const eventPayload = payload.payload;
  if (
    typeof workflowName !== 'string' ||
    typeof workflowVersion !== 'string' ||
    typeof eventName !== 'string' ||
    typeof token !== 'string' ||
    eventPayload === undefined
  ) {
    return undefined;
  }
  return {
    workflowName,
    workflowVersion,
    eventName,
    token,
    payload: eventPayload,
  };
}

function findReceivedEventLogicalIdentityByToken(
  events: WorkflowEvent[],
  token: string,
): WorkflowEventLogicalIdentity | undefined {
  for (const event of events) {
    if (event.eventType !== 'event_received') {
      continue;
    }
    const identity = getReceivedEventLogicalIdentity(event.payload);
    if (identity?.token === token) {
      return identity;
    }
  }
  return undefined;
}

function workflowEventLogicalIdentityEquals(
  left: WorkflowEventLogicalIdentity,
  right: WorkflowEventLogicalIdentity,
): boolean {
  return (
    left.workflowName === right.workflowName &&
    left.workflowVersion === right.workflowVersion &&
    left.eventName === right.eventName &&
    left.token === right.token &&
    jsonValueEquals(left.payload, right.payload)
  );
}

function jsonValueEquals(left: JsonValue, right: JsonValue): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left !== typeof right) {
    return false;
  }
  if (typeof left !== 'object' || left === null || right === null) {
    return false;
  }
  if (JsonValue.isArray(left) || JsonValue.isArray(right)) {
    if (!JsonValue.isArray(left) || !JsonValue.isArray(right)) {
      return false;
    }
    if (left.length !== right.length) {
      return false;
    }
    return left.every((value, index) => {
      const rightValue = right[index];
      return rightValue !== undefined && jsonValueEquals(value, rightValue);
    });
  }

  const leftObject = asObject(left);
  const rightObject = asObject(right);
  if (!leftObject || !rightObject) {
    return false;
  }
  const leftEntries = Object.entries(leftObject);
  const rightEntries = Object.entries(rightObject);
  if (leftEntries.length !== rightEntries.length) {
    return false;
  }
  return leftEntries.every(([key, value]) => {
    const rightValue = rightObject[key];
    if (value === undefined || rightValue === undefined) {
      return false;
    }
    return jsonValueEquals(value, rightValue);
  });
}
/** Step names of the sleeps that space out a failure's retries. */
const failureRetryStepPrefix = 'failure-retry:';
/** Defaults when a failure asks for `retry` without saying how much. */
const defaultFailureRetry = { maxAttempts: 3, backoffMs: 60_000 } as const;

/**
 * Whether a failure gets another attempt: `maxAttempts` counts every run of
 * the workflow (the first included); `retriesSoFar` are those already spent.
 */
function failureRetryPlan(
  failure: { readonly retry?: FailureResult['retry'] },
  retriesSoFar: number,
): { attempt: number; backoffMs: number } | undefined {
  if (failure.retry === undefined) return undefined;
  const maxAttempts =
    failure.retry.maxAttempts ?? defaultFailureRetry.maxAttempts;
  if (retriesSoFar + 1 >= maxAttempts) return undefined;
  return {
    attempt: retriesSoFar + 1,
    backoffMs: failure.retry.backoffMs ?? defaultFailureRetry.backoffMs,
  };
}

/**
 * The failure retries spent since the current stage was entered: each stage
 * entry gets its own budget, so a stage that retried earlier, or a stage
 * entered again in a loop, does not use up another's.
 */
function stageFailureRetriesSinceEntry(
  events: readonly WorkflowEvent[],
): number {
  let retries = 0;
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index];
    if (event === undefined) continue;
    if (event.eventType === 'failure_retry_scheduled') {
      retries += 1;
      continue;
    }
    if (
      event.eventType === 'stage_completed' ||
      event.eventType === 'sleep_scheduled' ||
      event.eventType === 'started'
    )
      break;
  }
  return retries;
}

/** Errors the runtime throws to steer execution; never a step's failure. */
function isRuntimeControlError(error: unknown): boolean {
  return (
    error instanceof FunctionExecutionYield ||
    error instanceof WorkflowLeaseLostError ||
    error instanceof WorkflowTransitionConflictError ||
    error instanceof WorkflowPendingAdmissionsError
  );
}

function asObject(
  value: JsonValue,
): Record<string, JsonValue | undefined> | undefined {
  if (typeof value !== 'object' || value === null || JsonValue.isArray(value)) {
    return undefined;
  }

  return value;
}

function createReconciledTimeoutJobId(
  instanceId: string,
  waitTimeoutAt: string,
): string {
  return `reconcile-timeout-${instanceId}-${encodeURIComponent(waitTimeoutAt)}`;
}

function createLockContentionRetryJobId(instanceId: string): string {
  // A stable per-instance ID lets the in-memory queue coalesce contention retries.
  return `lock-contention-retry-${instanceId}`;
}

function createNoopLease(): ConcurrencyLease {
  return {
    scopes: [],
    heartbeat: async () => {},
    release: async () => {},
  };
}

function resolveMaxActive(
  configured: number | ConcurrencyLimitConfig | undefined,
  fallback: number | undefined,
): number | undefined {
  if (typeof configured === 'number') {
    return configured;
  }

  if (configured && typeof configured.maxActive === 'number') {
    return configured.maxActive;
  }

  return fallback;
}

function assertPositiveFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive finite number`);
  }
}

function assertPositiveInteger(name: string, value: number): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
}

function assertNonNegativeFinite(name: string, value: number): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`${name} must be a non-negative finite number`);
  }
}

/**
 * Step durations: `30 seconds`, `5 minutes`, `2 hours`, `1 day`, the short
 * `30s` / `5m` / `2h` / `1d`, or whole milliseconds (`"5000"`). Anything else
 * throws: read as a number, `20m` would silently mean 20 ms.
 */
function parseDuration(duration: string): number {
  const units: Record<string, number> = {
    second: 1000,
    s: 1000,
    minute: 60 * 1000,
    m: 60 * 1000,
    hour: 60 * 60 * 1000,
    h: 60 * 60 * 1000,
    day: 24 * 60 * 60 * 1000,
    d: 24 * 60 * 60 * 1000,
  };
  const match = /^(\d+)\s*(?:(day|hour|minute|second)s?|(s|m|h|d))$/i.exec(
    duration,
  );
  const unit = (match?.[2] ?? match?.[3])?.toLowerCase();
  const scale = unit === undefined ? undefined : units[unit];
  if (match !== null && scale !== undefined)
    return Number.parseInt(match[1] ?? '0', 10) * scale;
  if (/^\d+$/.test(duration)) return Number.parseInt(duration, 10);
  throw new Error(`Unreadable workflow step duration: ${duration}`);
}
