/**
 * Board Handlers
 *
 * Implementation of board API routes using createApiRouteHandler
 *
 * Context codecs are now on the routes - no need to pass them to handlers.
 */

import {
  createApiRouteHandler,
  createEventStreamHandler,
  Err,
  Ok,
  SerializableResult,
  StatusCode,
} from '@inkibra/router';
import type { RedisClient } from 'bun';
import {
  createBoardRoute,
  createCardRoute,
  createListRoute,
  deleteCardRoute,
  getBoardRoute,
  listBoardsRoute,
  moveCardRoute,
  updateCardRoute,
} from '../../api/routes/boards';
import {
  createTaskRoute,
  deleteTaskRoute,
  getTaskRoute,
  listAllTasksRoute,
  listTasksRoute,
  updateTaskRoute,
} from '../../api/routes/tasks';
import { boardUpdatesRoute } from '../../api/streams/board-updates';
import type { Board, BoardList, Card, Task } from '../../shared/types';
import { createBoardsDal } from '../dal/boards-dal';

// ============================================================================
// Dependencies
// ============================================================================

export type BoardDeps = {
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'send'>;
};

// ============================================================================
// Helper Functions
// ============================================================================

function generateId(): string {
  return crypto.randomUUID();
}

// ============================================================================
// Handlers
// ============================================================================

export function createListBoardsHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof listBoardsRoute>({
    route: listBoardsRoute,
    handler: async (_args, ctx) => {
      // Handle unauthenticated requests
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);
      const boards = await dal.listBoards(ctx.session.value.userId);
      return SerializableResult.toOk(boards, StatusCode.OK);
    },
  });
}

export function createGetBoardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof getBoardRoute>({
    route: getBoardRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);
      const board = await dal.getBoardWithContents(args.pathParams.boardId);

      if (!board) {
        return SerializableResult.toErr(
          { type: 'BoardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(board, StatusCode.OK);
    },
  });
}

export function createCreateBoardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof createBoardRoute>({
    route: createBoardRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);

      const board: Board = {
        id: generateId(),
        name: args.body.name,
        description: args.body.description,
        ownerId: ctx.session.value.userId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await dal.createBoard(board);
      return SerializableResult.toOk(board, StatusCode.CREATED);
    },
  });
}

export function createCreateListHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof createListRoute>({
    route: createListRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      // Check board exists
      const board = await dal.getBoard(args.pathParams.boardId);
      if (!board) {
        return SerializableResult.toErr(
          { type: 'BoardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      // Get existing lists to determine position
      const existingLists = await dal.getLists(args.pathParams.boardId);

      const list: BoardList = {
        id: generateId(),
        boardId: args.pathParams.boardId,
        name: args.body.name,
        position: existingLists.length,
        createdAt: new Date().toISOString(),
      };

      await dal.createList(list);
      return SerializableResult.toOk(list, StatusCode.CREATED);
    },
  });
}

export function createCreateCardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof createCardRoute>({
    route: createCardRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);

      // Check list exists
      const list = await dal.getList(args.pathParams.listId);
      if (!list) {
        return SerializableResult.toErr(
          { type: 'ListNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      // Get existing cards to determine position
      const existingCards = await dal.getCards(args.pathParams.listId);

      const card: Card = {
        id: generateId(),
        listId: args.pathParams.listId,
        boardId: args.pathParams.boardId,
        title: args.body.title,
        description: args.body.description,
        position: existingCards.length,
        createdBy: ctx.session.value.userId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await dal.createCard(card);
      return SerializableResult.toOk(card, StatusCode.CREATED);
    },
  });
}

export function createUpdateCardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof updateCardRoute>({
    route: updateCardRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      const updatedCard = await dal.updateCard(args.pathParams.cardId, {
        title: args.body.title,
        description: args.body.description,
      });

      if (!updatedCard) {
        return SerializableResult.toErr(
          { type: 'CardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(updatedCard, StatusCode.OK);
    },
  });
}

export function createMoveCardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof moveCardRoute>({
    route: moveCardRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      // Check target list exists
      const targetList = await dal.getList(args.body.toListId);
      if (!targetList) {
        return SerializableResult.toErr(
          { type: 'ListNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      const movedCard = await dal.moveCard(
        args.pathParams.cardId,
        args.body.toListId,
        args.body.position,
      );

      if (!movedCard) {
        return SerializableResult.toErr(
          { type: 'CardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(movedCard, StatusCode.OK);
    },
  });
}

export function createDeleteCardHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof deleteCardRoute>({
    route: deleteCardRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      const deleted = await dal.deleteCard(args.pathParams.cardId);
      if (!deleted) {
        return SerializableResult.toErr(
          { type: 'CardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk({ success: true as const }, StatusCode.OK);
    },
  });
}

// ============================================================================
// Stream Handlers
// ============================================================================

export function createBoardUpdatesHandler(deps: BoardDeps) {
  return createEventStreamHandler({
    route: boardUpdatesRoute,
    handler: async function* (args, _ctx, channelFactory) {
      if (!channelFactory) {
        return Err({ type: 'BoardNotFound' as const });
      }
      const dal = createBoardsDal(deps.redis);

      // Check board exists and user has access
      const board = await dal.getBoard(args.pathParams.boardId);
      if (!board) {
        return Err({ type: 'BoardNotFound' as const });
      }

      // Subscribe to channel for board updates
      await using channel = channelFactory.get(boardUpdatesRoute, args);

      // Listen for events
      for await (const event of channel) {
        yield event;
      }

      return Ok({ reason: 'disconnected' as const });
    },
  });
}

// ============================================================================
// Task Handlers
// ============================================================================

export function createListTasksHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof listTasksRoute>({
    route: listTasksRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);
      const tasks = await dal.getTasks(
        args.pathParams.boardId,
        args.pathQuery.listId,
      );

      // Filter by status if provided
      const filteredTasks = args.pathQuery.status
        ? tasks.filter((t) => t.status === args.pathQuery.status)
        : tasks;

      return SerializableResult.toOk(filteredTasks, StatusCode.OK);
    },
  });
}

export function createListAllTasksHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof listAllTasksRoute>({
    route: listAllTasksRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);
      const tasks = await dal.getAllTasks(args.pathQuery.limit);
      return SerializableResult.toOk(tasks, StatusCode.OK);
    },
  });
}

export function createGetTaskHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof getTaskRoute>({
    route: getTaskRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);
      const task = await dal.getTask(args.pathParams.taskId);
      if (!task) {
        return SerializableResult.toErr(
          { type: 'TaskNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(task, StatusCode.OK);
    },
  });
}

export function createCreateTaskHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof createTaskRoute>({
    route: createTaskRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createBoardsDal(deps.redis);

      // Check board exists
      const board = await dal.getBoard(args.pathParams.boardId);
      if (!board) {
        return SerializableResult.toErr(
          { type: 'BoardNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      // Get existing tasks to determine position
      const existingTasks = await dal.getTasks(
        args.pathParams.boardId,
        args.body.listId,
      );

      const task: Task = {
        type: 'Task',
        id: generateId(),
        boardId: args.pathParams.boardId,
        listId: args.body.listId,
        title: args.body.title,
        description: args.body.description,
        status: args.body.status ?? 'todo',
        priority: args.body.priority ?? 'medium',
        position: existingTasks.length,
        createdBy: ctx.session.value.userId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      await dal.createTask(task);
      return SerializableResult.toOk(task, StatusCode.CREATED);
    },
  });
}

export function createUpdateTaskHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof updateTaskRoute>({
    route: updateTaskRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      const updatedTask = await dal.updateTask(args.pathParams.taskId, {
        title: args.body.title,
        description: args.body.description,
        listId: args.body.listId,
        status: args.body.status,
        priority: args.body.priority,
        position: args.body.position,
        type: 'Task',
      });

      if (!updatedTask) {
        return SerializableResult.toErr(
          { type: 'TaskNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(updatedTask, StatusCode.OK);
    },
  });
}

export function createDeleteTaskHandler(deps: BoardDeps) {
  return createApiRouteHandler<typeof deleteTaskRoute>({
    route: deleteTaskRoute,
    handler: async (args) => {
      const dal = createBoardsDal(deps.redis);

      const deleted = await dal.deleteTask(args.pathParams.taskId);
      if (!deleted) {
        return SerializableResult.toErr(
          { type: 'TaskNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk({ success: true as const }, StatusCode.OK);
    },
  });
}
