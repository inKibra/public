/**
 * Exercises `collection-handle-conventions.ts` against a real pglite-backed
 * driver — proving the exemplar isn't just type-checked-but-never-run.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { Logger } from '@inkibra/logger';
import { drizzle } from 'drizzle-orm/pglite';
import { DrizzleDriver } from '../drivers/drizzle-driver';
import {
  completeAllOpenTasksForProject,
  completeTask,
  findOpenTasksForAssignee,
  initializeTaskConventionsExample,
  type TaskHandlerDeps,
  taskCollection,
} from './collection-handle-conventions';

const mockLogger = Logger.createLogger('collection-conventions', {}, 'fatal');

describe('collection-handle-conventions example', () => {
  let deps: TaskHandlerDeps;
  let pglite: PGlite;
  let driver: DrizzleDriver;

  beforeAll(async () => {
    pglite = new PGlite();
    const db = drizzle(pglite);
    driver = DrizzleDriver.fromDb({ db });
    await initializeTaskConventionsExample(mockLogger, driver);
    // Deps derive from the already-built, already-initialized collection —
    // no second construction (convention #3).
    deps = { taskDAL: taskCollection.bind(driver).models.TASK };
  });

  afterAll(async () => {
    await pglite.close();
  });

  test('completeTask reads then replaces with CAS, and findOpenTasksForAssignee filters via the canonical vocabulary', async () => {
    const inserted = await deps.taskDAL.insert(mockLogger, {
      id: 'task_1',
      type: 'TASK',
      projectId: 'proj_1',
      assigneeId: 'user_1',
      status: 'open',
      title: 'Ship the exemplar',
    });
    if (inserted.isErr()) throw inserted.error;

    const otherAssigneeInserted = await deps.taskDAL.insert(mockLogger, {
      id: 'task_2',
      type: 'TASK',
      projectId: 'proj_1',
      assigneeId: 'user_2',
      status: 'open',
      title: "Someone else's task",
    });
    if (otherAssigneeInserted.isErr()) throw otherAssigneeInserted.error;

    const openBefore = await findOpenTasksForAssignee(
      mockLogger,
      deps,
      'user_1',
    );
    expect(openBefore.map((t) => t.id)).toEqual(['task_1']);

    const completed = await completeTask(mockLogger, deps, {
      taskId: 'task_1',
    });
    expect(completed.completed).toBe(true);

    const openAfter = await findOpenTasksForAssignee(
      mockLogger,
      deps,
      'user_1',
    );
    expect(openAfter).toEqual([]);

    // Idempotent: completing an already-done task is a no-op success, not
    // a CAS conflict (the handler checks status before writing).
    const completedAgain = await completeTask(mockLogger, deps, {
      taskId: 'task_1',
    });
    expect(completedAgain.completed).toBe(true);

    // Unaffected sibling row proves the filter is scoped to its assignee.
    const stillOpenForOther = await findOpenTasksForAssignee(
      mockLogger,
      deps,
      'user_2',
    );
    expect(stillOpenForOther.map((t) => t.id)).toEqual(['task_2']);
  });

  test('completeAllOpenTasksForProject binds to the caller-supplied transaction — commits every open task together, rolls back together', async () => {
    const inserted1 = await deps.taskDAL.insert(mockLogger, {
      id: 'batch_task_1',
      type: 'TASK',
      projectId: 'proj_batch',
      assigneeId: 'user_1',
      status: 'open',
      title: 'Batch task 1',
    });
    if (inserted1.isErr()) throw inserted1.error;

    const inserted2 = await deps.taskDAL.insert(mockLogger, {
      id: 'batch_task_2',
      type: 'TASK',
      projectId: 'proj_batch',
      assigneeId: 'user_2',
      status: 'open',
      title: 'Batch task 2',
    });
    if (inserted2.isErr()) throw inserted2.error;

    // Commit path: the caller begins the tx, the exemplar function only
    // binds to it — no per-call `{ tx }` option anywhere.
    {
      await using tx = await driver.beginTransaction();
      const result = await completeAllOpenTasksForProject(mockLogger, tx, {
        projectId: 'proj_batch',
      });
      expect(result.completed).toBe(2);
      const committed = await tx.commit();
      if (committed.isErr()) throw committed.error;
    }

    const afterCommit1 = await deps.taskDAL.get(mockLogger, 'batch_task_1');
    if (afterCommit1.isErr()) throw afterCommit1.error;
    expect(afterCommit1.value.value?.value.status).toBe('done');

    const afterCommit2 = await deps.taskDAL.get(mockLogger, 'batch_task_2');
    if (afterCommit2.isErr()) throw afterCommit2.error;
    expect(afterCommit2.value.value?.value.status).toBe('done');

    // Rollback path: leaving the scope without commit — nothing sticks.
    const inserted3 = await deps.taskDAL.insert(mockLogger, {
      id: 'batch_task_3',
      type: 'TASK',
      projectId: 'proj_batch_rollback',
      assigneeId: 'user_1',
      status: 'open',
      title: 'Batch task 3',
    });
    if (inserted3.isErr()) throw inserted3.error;

    {
      await using tx = await driver.beginTransaction();
      const result = await completeAllOpenTasksForProject(mockLogger, tx, {
        projectId: 'proj_batch_rollback',
      });
      expect(result.completed).toBe(1);
    }

    const afterRollback = await deps.taskDAL.get(mockLogger, 'batch_task_3');
    if (afterRollback.isErr()) throw afterRollback.error;
    expect(afterRollback.value.value?.value.status).toBe('open');
  });
});
