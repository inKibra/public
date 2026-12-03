import { defineBackend } from '@inkibra/denzel-bun';
import type { EventStreamChannelFactory } from '@inkibra/router';
import type { RedisClient } from 'bun';
import { chatRoutes } from '../../api/routes/chat';
import { chatMessagesRoute } from '../../api/streams';
import {
  createChatMessagesHandler,
  createCreateChannelHandler,
  createGetChannelHandler,
  createGetMessagesHandler,
  createListChannelsHandler,
  createSendMessageHandler,
} from '../handlers/chat-handlers';

export type ChatBackendDeps = {
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'send' | 'publish'>;
  channelFactory: EventStreamChannelFactory;
};

export function createChatBackend(deps: ChatBackendDeps) {
  const { redis, channelFactory } = deps;
  const handlerDeps = { redis, channelFactory };
  return {
    apiHandlers: {
      listChannels: createListChannelsHandler(handlerDeps),
      getChannel: createGetChannelHandler(handlerDeps),
      createChannel: createCreateChannelHandler(handlerDeps),
      getMessages: createGetMessagesHandler(handlerDeps),
      sendMessage: createSendMessageHandler(handlerDeps),
    },
    streamHandlers: { chatMessages: createChatMessagesHandler(handlerDeps) },
    channelFactory,
  };
}

export const chatBackendDecl = defineBackend({
  name: 'chat',
  apiRoutes: chatRoutes,
  eventStreamRoutes: { chatMessages: chatMessagesRoute },
  handlers: (deps: ChatBackendDeps) => createChatBackend(deps),
});
