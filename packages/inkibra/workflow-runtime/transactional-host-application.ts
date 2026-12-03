import type { Driver, Transaction } from '@inkibra/dal-connection';
import type { Logger } from '@inkibra/logger';
import type {
  TransactionalWorkflowOutputConsumer,
  WorkflowOutputConsumer,
  WorkflowOutputApplicationError,
} from '@inkibra/workflow-api';
import { WorkflowCellRuntimeError } from '@inkibra/workflow-api';
import {
  validateWorkflowPayload,
  type WorkflowContract,
  type WorkflowOutputContract,
  type WorkflowOutputPayload,
  type WorkflowSchema,
  type WorkflowSchemaData,
} from '@inkibra/workflow-api/type-workflow-contract';
import type {
  WorkflowOutputAfterCheckpointClaim,
  WorkflowOutputClaim,
  WorkflowOutputConsumerCheckpoint,
  WorkflowOutputConsumerCheckpointInput,
} from '@inkibra/workflow-api/type-workflow';
import type { JsonValue } from '@inkibra/api-base/json-value';
import { validateHostApplicationCheckpoint } from './transactional-host-application.schemas';
import { DalWorkflowStorage } from './storage-dal';
import { err, ok, type Result } from 'neverthrow';

type HostApplicationIdentity = {
  kind: 'workflow-host-application';
  version: 1;
  workflowName: string;
  workflowVersion: string;
  outputName: string;
  eventName: string;
  token: string;
};
export type HostApplicationCheckpoint = HostApplicationIdentity & {
  evidence: JsonValue;
} & ({ delivery: 'none' } | { delivery: 'event'; result: JsonValue });

export type WorkflowHostApplicationResult<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
> = { evidence: WorkflowSchemaData<E> } & (
  | { delivery: 'none' }
  | { delivery: 'event'; result: WorkflowSchemaData<O['response']['schema']> }
);
export type WorkflowAcceptedHostApplication<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
> = HostApplicationIdentity & WorkflowHostApplicationResult<O, E>;
export type WorkflowHostApplicationClaim = {
  ref: WorkflowOutputClaim['ref'];
  output: Omit<WorkflowOutputClaim['output'], 'payload'>;
};
export type WorkflowHostApplicationSettlement = 'committed' | 'discarded';

type WorkflowOutputBoundaryOptions<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
> = {
  workflow: Pick<WorkflowContract, 'name' | 'version'>;
  outputName: string;
  output: O & {
    schema: WorkflowSchema<WorkflowOutputPayload<O>>;
    response: O['response'] & {
      schema: WorkflowSchema<WorkflowSchemaData<O['response']['schema']>>;
    };
  };
  evidence: E & WorkflowSchema<WorkflowSchemaData<E>>;
};
type WorkflowOutputApplicationOptions<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
  Context,
> = WorkflowOutputBoundaryOptions<O, E> & {
  consumerId: WorkflowOutputConsumer['consumerId'];
  route: WorkflowOutputConsumer['route'];
  leaseMs: WorkflowOutputConsumer['leaseMs'];
  maxAttempts: WorkflowOutputConsumer['maxAttempts'];
  retryDelayMs: WorkflowOutputConsumer['retryDelayMs'];
  apply: (
    input: WorkflowOutputPayload<NoInfer<O>>,
    context: Context,
    claim: WorkflowHostApplicationClaim,
  ) => Promise<
    Result<WorkflowHostApplicationResult<O, E>, WorkflowOutputApplicationError>
  >;
  deliver: (
    claim: WorkflowOutputAfterCheckpointClaim,
    accepted: WorkflowAcceptedHostApplication<O, E>,
  ) => Promise<Result<void, WorkflowOutputApplicationError>>;
};
export type WorkflowHostApplicationOptions<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
  Context,
> = WorkflowOutputApplicationOptions<O, E, Context> & {
  driver: Driver;
  logger: Logger;
  settleContext?: (
    context: Context,
    outcome: WorkflowHostApplicationSettlement,
  ) => Promise<void>;
} & (
    | { bind: (transaction: Transaction) => Context; prepare?: never }
    | {
        bind?: never;
        /** Read-only external preparation. Revalidate its snapshot inside apply before writing. */
        prepare: (
          input: WorkflowOutputPayload<NoInfer<O>>,
          claim: WorkflowHostApplicationClaim,
        ) => Promise<
          Result<
            (transaction: Transaction) => Context,
            WorkflowOutputApplicationError
          >
        >;
      }
  );
export type WorkflowExternalApplicationOptions<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
  Context,
> = WorkflowOutputApplicationOptions<O, E, Context> & { context: Context };

function failure(reason: string): WorkflowCellRuntimeError {
  return WorkflowCellRuntimeError.create('Workflow cell operation failed', {
    reason,
  });
}
function readRequest<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
>(
  options: WorkflowOutputBoundaryOptions<O, E>,
  claim: WorkflowOutputClaim,
): Result<WorkflowOutputPayload<O>, WorkflowOutputApplicationError> {
  if (
    claim.output.workflowName !== options.workflow.name ||
    claim.output.workflowVersion !== options.workflow.version ||
    claim.output.name !== options.outputName ||
    claim.output.correlation.inputName !== options.output.response.name
  ) {
    return err(
      failure(
        'Host application claim does not match the selected workflow output.',
      ),
    );
  }
  const schema: WorkflowSchema<WorkflowOutputPayload<O>> =
    options.output.schema;
  return validateWorkflowPayload(
    options.workflow,
    'host-request',
    schema,
    claim.output.payload,
  );
}
function makeCheckpoint<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
>(
  options: WorkflowOutputBoundaryOptions<O, E>,
  claim: WorkflowOutputClaim,
  applied: WorkflowHostApplicationResult<O, E>,
): Result<
  WorkflowOutputConsumerCheckpointInput,
  WorkflowOutputApplicationError
> {
  const evidence = validateWorkflowPayload(
    options.workflow,
    'host-evidence',
    options.evidence,
    applied.evidence,
  );
  if (evidence.isErr()) return err(evidence.error);
  const identity: HostApplicationIdentity = {
    kind: 'workflow-host-application',
    version: 1,
    workflowName: options.workflow.name,
    workflowVersion: options.workflow.version,
    outputName: options.outputName,
    eventName: options.output.response.name,
    token: claim.output.correlation.token,
  };
  let data: HostApplicationCheckpoint;
  if (applied.delivery === 'none') {
    data = { ...identity, delivery: 'none', evidence: evidence.value };
  } else {
    const result = validateWorkflowPayload(
      options.workflow,
      'host-result',
      options.output.response.schema,
      applied.result,
    );
    if (result.isErr()) return err(result.error);
    data = {
      ...identity,
      delivery: 'event',
      result: result.value,
      evidence: evidence.value,
    };
  }
  return ok({ appliedAt: new Date().toISOString(), data });
}
function readCheckpoint<
  O extends WorkflowOutputContract,
  E extends WorkflowSchema,
>(
  options: WorkflowOutputBoundaryOptions<O, E>,
  claim: WorkflowOutputAfterCheckpointClaim,
  checkpoint: WorkflowOutputConsumerCheckpoint,
): Result<
  WorkflowAcceptedHostApplication<O, E>,
  WorkflowOutputApplicationError
> {
  const envelope = validateHostApplicationCheckpoint(checkpoint.data);
  if (!envelope.success)
    return err(
      failure('Host application checkpoint envelope failed validation.'),
    );
  const value = envelope.data;
  if (
    value.workflowName !== options.workflow.name ||
    value.workflowVersion !== options.workflow.version ||
    value.outputName !== options.outputName ||
    value.eventName !== options.output.response.name ||
    value.token !== claim.output.correlation.token
  ) {
    return err(
      failure(
        'Host application checkpoint does not match the selected workflow output.',
      ),
    );
  }
  const evidenceSchema: WorkflowSchema<WorkflowSchemaData<E>> =
    options.evidence;
  const resultSchema: WorkflowSchema<
    WorkflowSchemaData<O['response']['schema']>
  > = options.output.response.schema;
  const evidence = validateWorkflowPayload(
    options.workflow,
    'host-evidence-recovery',
    evidenceSchema,
    value.evidence,
  );
  if (evidence.isErr()) return err(evidence.error);
  if (value.delivery === 'none')
    return ok({ ...value, evidence: evidence.value });
  const result = validateWorkflowPayload(
    options.workflow,
    'host-result-recovery',
    resultSchema,
    value.result,
  );
  if (result.isErr()) return err(result.error);
  return ok({ ...value, result: result.value, evidence: evidence.value });
}
function applicationClaim(
  claim: WorkflowOutputClaim,
): WorkflowHostApplicationClaim {
  const { payload: _payload, ...output } = claim.output;
  return { ref: claim.ref, output };
}

/** Domain writes, accepted identity, evidence and result share one DAL transaction. */
export function createTransactionalWorkflowOutputConsumer<
  const O extends WorkflowOutputContract,
  const E extends WorkflowSchema,
  Context,
>(
  options: WorkflowHostApplicationOptions<O, E, Context>,
): TransactionalWorkflowOutputConsumer {
  return {
    application: 'local-transaction',
    consumerId: options.consumerId,
    route: options.route,
    leaseMs: options.leaseMs,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs,
    acceptsOutput: (output) =>
      output.workflowName === options.workflow.name &&
      output.workflowVersion === options.workflow.version &&
      output.name === options.outputName,
    applyAndCheckpoint: async (claim) => {
      const input = readRequest(options, claim);
      if (input.isErr()) return err(input.error);
      if (options.prepare !== undefined) {
        const retained = await new DalWorkflowStorage(
          options.driver,
          options.logger,
        ).getConsumerCheckpoint(options.consumerId, claim.ref.outputId);
        if (retained !== null) {
          const accepted = readCheckpoint(options, claim, retained);
          return accepted.isErr() ? err(accepted.error) : ok(retained);
        }
      }
      // Preparation may perform provider I/O; never hold the application transaction across it.
      // The checkpoint is checked again below, so concurrent acceptance still wins atomically.
      const binding =
        options.prepare === undefined
          ? ok(options.bind)
          : await options.prepare(input.value, applicationClaim(claim));
      if (binding.isErr()) return err(binding.error);
      const tx = await options.driver.beginTransaction({
        isolation: 'serializable',
      });
      let committed = false;
      let settle:
        | ((outcome: WorkflowHostApplicationSettlement) => Promise<void>)
        | undefined;
      try {
        const storage = DalWorkflowStorage.joinTransaction(tx, options.logger);
        const existing = await storage.getConsumerCheckpoint(
          options.consumerId,
          claim.ref.outputId,
        );
        if (existing !== null) {
          const accepted = readCheckpoint(options, claim, existing);
          const rolledBack = await tx.rollback();
          if (rolledBack.isErr())
            return err(
              failure(
                'Could not close read-only host application transaction.',
              ),
            );
          return accepted.isErr() ? err(accepted.error) : ok(existing);
        }
        const context = binding.value(tx);
        const settleContext = options.settleContext;
        if (settleContext !== undefined)
          settle = async (outcome) => {
            settle = undefined;
            await settleContext(context, outcome);
          };
        const applied = await options.apply(
          input.value,
          context,
          applicationClaim(claim),
        );
        const prepared = applied.andThen((value) =>
          makeCheckpoint(options, claim, value),
        );
        if (prepared.isErr()) {
          const rolledBack = await tx.rollback();
          await settle?.('discarded');
          return rolledBack.isErr()
            ? err(failure('Host application failed and rollback failed.'))
            : err(prepared.error);
        }
        const checkpoint = await storage.recordConsumerCheckpoint({
          ref: claim.ref,
          checkpoint: prepared.value,
        });
        const commit = await tx.commit();
        if (commit.isErr()) {
          const rolledBack = tx.isActive ? await tx.rollback() : ok(undefined);
          await settle?.('discarded');
          return err(
            failure(
              rolledBack.isErr()
                ? 'Host application transaction failed to commit and rollback failed.'
                : 'Host application transaction failed to commit.',
            ),
          );
        }
        committed = true;
        await settle?.('committed');
        return ok(checkpoint);
      } catch (cause) {
        if (tx.isActive) {
          const rolledBack = await tx.rollback();
          if (rolledBack.isErr()) {
            await settle?.('discarded');
            throw new AggregateError(
              [cause, rolledBack.error],
              'Host application transaction failed and rollback failed.',
            );
          }
        }
        if (!committed) await settle?.('discarded');
        throw cause;
      }
    },
    afterCheckpoint: async (claim, checkpoint) => {
      const accepted = readCheckpoint(options, claim, checkpoint);
      if (accepted.isErr()) return err(accepted.error);
      return options.deliver(claim, accepted.value);
    },
  };
}

/** Provider I/O is deliberately outside a local transaction; uncertainty is a typed provider outcome. */
export function createExternalWorkflowOutputConsumer<
  const O extends WorkflowOutputContract,
  const E extends WorkflowSchema,
  Context,
>(
  options: WorkflowExternalApplicationOptions<O, E, Context>,
): WorkflowOutputConsumer {
  return {
    application: 'external',
    consumerId: options.consumerId,
    route: options.route,
    leaseMs: options.leaseMs,
    maxAttempts: options.maxAttempts,
    retryDelayMs: options.retryDelayMs,
    acceptsOutput: (output) =>
      output.workflowName === options.workflow.name &&
      output.workflowVersion === options.workflow.version &&
      output.name === options.outputName,
    apply: async (claim) => {
      const input = readRequest(options, claim);
      if (input.isErr()) return err(input.error);
      const applied = await options.apply(
        input.value,
        options.context,
        applicationClaim(claim),
      );
      return applied.andThen((value) => makeCheckpoint(options, claim, value));
    },
    afterCheckpoint: async (claim, checkpoint) => {
      const accepted = readCheckpoint(options, claim, checkpoint);
      if (accepted.isErr()) return err(accepted.error);
      return options.deliver(claim, accepted.value);
    },
  };
}
