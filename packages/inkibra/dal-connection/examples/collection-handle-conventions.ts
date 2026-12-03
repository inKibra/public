/**
 * Direct collection handle conventions — composition exemplar.
 *
 * A built collection's typed model handles are used directly by callers —
 * no `RecordlessDal`/`createRecordlessDal` indirection.
 *
 * Conventions demonstrated below:
 *
 *   1. `defineCollection(...).addModel(...).build()` runs ONCE. The
 *      returned `taskCollection` is a module-scope constant — it is never
 *      re-built per request or per handler; building it a second time would
 *      re-register the same Drizzle `pgTable`.
 *   2. `collection.initialize(logger, driver, options)` also runs ONCE,
 *      against a live `Driver`, before any handler touches the collection
 *      (see `initializeTaskConventionsExample` below — application
 *      bootstrap calls this exactly once).
 *   3. Handler-shaped consumers declare their dependencies as
 *      `ModelHandleOf<typeof taskCollection, 'TASK'>` — deps derive from
 *      the declaration, never from a hand-rolled subset or compatibility
 *      wrapper. Composition supplies `taskCollection.bind(driver).models.TASK`.
 *   4. Updates use replace-with-explicit-CAS: `get` reads the current value
 *      and its CAS token, then `replace(logger, updated, { cas })` writes
 *      it back — never a blind write that could silently clobber a
 *      concurrent writer.
 *   5. Filters are written in the ONE canonical `@inkibra/filters`
 *      vocabulary (`{ operator, value }`), the same vocabulary the client
 *      cache matcher and the URL DSL also speak.
 *   6. Binding at construction is the ONLY way to join a transaction:
 *      `taskCollection.bind(tx).models` returns typed model handles,
 *      with every operation running through `tx` instead of the ambient
 *      driver — there is no per-call `{ tx }` option (see
 *      `completeAllOpenTasksForProject` below).
 *
 * This file imports nothing from `recordless.web` — it is pure
 * `@inkibra/dal-connection` composition, usable by any caller.
 */

import { Operators } from '@inkibra/filters';
import type { Logger } from '@inkibra/logger';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
  type ModelHandleOf,
} from '../collection-builder';
import type { Driver, Transaction } from '../driver';
import { Index, Key } from '../declarations';

// ============================================================================
// Model
// ============================================================================

export interface Task extends ModelBase {
  id: string;
  type: 'TASK';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  projectId: string;
  assigneeId: string;
  status: 'open' | 'done';
  title: string;
}

// ============================================================================
// Collection — built ONCE (convention #1)
// ============================================================================

export const taskCollection = defineCollection('task_conventions_example')
  .addPartition('project_partition', { key: [Key.text()] })
  .addModel('TASK', {
    version: 1,
    indexes: {
      byAssignee: Index.value({ fields: ['assigneeId'] }),
      byAssigneeStatus: Index.value({ fields: ['assigneeId', 'status'] }),
      byProjectStatus: Index.value({ fields: ['projectId', 'status'] }),
      byStatus: Index.value({ fields: ['status'] }),
    },
    partitions: { project_partition: ['projectId'] },
    discriminator: discriminatorByType<Task>('TASK'),
  })
  .build();

/**
 * Application bootstrap calls this exactly once (convention #2) — never
 * per-request, never per-handler.
 */
export async function initializeTaskConventionsExample(
  logger: Logger,
  driver: Driver,
): Promise<void> {
  await taskCollection.initialize(logger, driver, { createIfNotExists: true });
}

// ============================================================================
// Handler-shaped consumers — deps typed via ModelHandleOf
// (convention #3)
// ============================================================================

export interface TaskHandlerDeps {
  taskDAL: ModelHandleOf<typeof taskCollection, 'TASK'>;
}

export interface CompleteTaskInput {
  taskId: string;
}

/**
 * Marks a task complete via read -> replace-with-CAS (convention #4): reads
 * the current value and its CAS token with `get`, then writes the update
 * through `replace(logger, value, { cas })` so a concurrent writer's change
 * is detected — via a `DB_QUERY` CAS-mismatch error — instead of silently
 * overwritten.
 */
export async function completeTask(
  logger: Logger,
  deps: TaskHandlerDeps,
  input: CompleteTaskInput,
): Promise<{ completed: boolean }> {
  const current = await deps.taskDAL.get(logger, input.taskId);
  if (current.isErr()) {
    logger.warn('completeTask: get failed', {
      taskId: input.taskId,
      code: current.error.code,
    });
    return { completed: false };
  }
  if (!current.value.value) {
    return { completed: false };
  }
  const { value: task, cas } = current.value.value;
  if (task.status === 'done') {
    return { completed: true };
  }

  const replaced = await deps.taskDAL.replace(
    logger,
    { ...task, status: 'done' },
    { cas },
  );
  if (replaced.isErr()) {
    logger.warn('completeTask: replace failed (CAS mismatch or write error)', {
      taskId: input.taskId,
      code: replaced.error.code,
    });
    return { completed: false };
  }
  return { completed: true };
}

/**
 * Canonical filter literal (convention #5): the same `{ operator, value }`
 * shape `matchesFilter`, the URL DSL, and the SQL WHERE translation all
 * speak.
 */
export async function findOpenTasksForAssignee(
  logger: Logger,
  deps: TaskHandlerDeps,
  assigneeId: string,
): Promise<Task[]> {
  const result = await deps.taskDAL.find(logger, {
    filter: {
      assigneeId: { operator: Operators.EQUAL, value: assigneeId },
      status: { operator: Operators.EQUAL, value: 'open' },
    },
  });
  if (result.isErr()) throw result.error;
  return result.value.value;
}

// ============================================================================
// Binding at construction — the only way to join a transaction
// (convention #6)
// ============================================================================

export interface CompleteAllOpenTasksInput {
  projectId: string;
}

/**
 * Atomic multi-write example (convention #6): the caller already owns a
 * transaction (e.g. the `tx` a handler receives inside
 * `deps.transactions.transact`); this
 * function binds to it directly — `taskCollection.bind(tx)` — instead of
 * touching the ambient driver or accepting a per-call `{ tx }` option.
 * Every open task in the project is read-then-replaced-with-CAS through
 * the SAME bound handle, so the whole batch commits or rolls back
 * together with the caller's transaction.
 */
export async function completeAllOpenTasksForProject(
  logger: Logger,
  tx: Transaction,
  input: CompleteAllOpenTasksInput,
): Promise<{ completed: number }> {
  const bound = taskCollection.bind(tx).models;

  const open = await bound.TASK.find(logger, {
    filter: {
      projectId: { operator: Operators.EQUAL, value: input.projectId },
      status: { operator: Operators.EQUAL, value: 'open' },
    },
  });
  if (open.isErr()) throw open.error;

  let completed = 0;
  for (const task of open.value.value) {
    const current = await bound.TASK.get(logger, task.id);
    if (current.isErr()) throw current.error;
    if (!current.value.value) continue;

    const replaced = await bound.TASK.replace(
      logger,
      { ...current.value.value.value, status: 'done' },
      { cas: current.value.value.cas },
    );
    if (replaced.isErr()) throw replaced.error;
    completed++;
  }

  return { completed };
}
