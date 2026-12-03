import { defineBackend } from '@inkibra/denzel-bun';
import type { EventStreamChannelFactory } from '@inkibra/router';
import type { RedisClient } from 'bun';
import { boardRoutes, taskRoutes } from '../../api/routes';
import { boardUpdatesRoute } from '../../api/streams';
import {
  createBoardUpdatesHandler,
  createCreateBoardHandler,
  createCreateCardHandler,
  createCreateListHandler,
  createCreateTaskHandler,
  createDeleteCardHandler,
  createDeleteTaskHandler,
  createGetBoardHandler,
  createGetTaskHandler,
  createListAllTasksHandler,
  createListBoardsHandler,
  createListTasksHandler,
  createMoveCardHandler,
  createUpdateCardHandler,
  createUpdateTaskHandler,
} from '../handlers/board-handlers';

export type BoardBackendDeps = {
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'send'>;
  channelFactory: EventStreamChannelFactory;
};

export function createBoardBackend(deps: BoardBackendDeps) {
  const { redis, channelFactory } = deps;
  const handlerDeps = { redis };
  return {
    apiHandlers: {
      listBoards: createListBoardsHandler(handlerDeps),
      getBoard: createGetBoardHandler(handlerDeps),
      createBoard: createCreateBoardHandler(handlerDeps),
      createList: createCreateListHandler(handlerDeps),
      createCard: createCreateCardHandler(handlerDeps),
      updateCard: createUpdateCardHandler(handlerDeps),
      moveCard: createMoveCardHandler(handlerDeps),
      deleteCard: createDeleteCardHandler(handlerDeps),
      listAllTasks: createListAllTasksHandler(handlerDeps),
      listTasks: createListTasksHandler(handlerDeps),
      getTask: createGetTaskHandler(handlerDeps),
      createTask: createCreateTaskHandler(handlerDeps),
      updateTask: createUpdateTaskHandler(handlerDeps),
      deleteTask: createDeleteTaskHandler(handlerDeps),
    },
    streamHandlers: { boardUpdates: createBoardUpdatesHandler(handlerDeps) },
    channelFactory,
  };
}

export const boardBackendDecl = defineBackend({
  name: 'board',
  apiRoutes: { ...boardRoutes, ...taskRoutes },
  eventStreamRoutes: { boardUpdates: boardUpdatesRoute },
  handlers: (deps: BoardBackendDeps) => createBoardBackend(deps),
});
