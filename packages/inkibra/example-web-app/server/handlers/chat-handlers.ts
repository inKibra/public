/**
 * Chat Handlers
 *
 * Implementation of chat API routes using createApiRouteHandler
 *
 * Context codecs are now on the routes - no need to pass them to handlers.
 */

import {
  createApiRouteHandler,
  createEventStreamHandler,
  type EventStreamChannelFactory,
  Err,
  Ok,
  SerializableResult,
  StatusCode,
} from '@inkibra/router';
import type { RedisClient } from 'bun';
import {
  createChannelRoute,
  getChannelRoute,
  getMessagesRoute,
  listChannelsRoute,
  sendMessageRoute,
} from '../../api/routes/chat';
import { chatMessagesRoute } from '../../api/streams/chat-messages';
import type { Channel, Message } from '../../shared/types';
import { createChatDal } from '../dal/chat-dal';

// ============================================================================
// Dependencies
// ============================================================================

export type ChatDeps = {
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'send'>;
  channelFactory: EventStreamChannelFactory;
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

export function createListChannelsHandler(deps: ChatDeps) {
  return createApiRouteHandler<typeof listChannelsRoute>({
    route: listChannelsRoute,
    handler: async (args) => {
      const dal = createChatDal(deps.redis);
      const channels = await dal.listChannels(args.pathQuery.boardId);
      return SerializableResult.toOk(channels, StatusCode.OK);
    },
  });
}

export function createGetChannelHandler(deps: ChatDeps) {
  return createApiRouteHandler<typeof getChannelRoute>({
    route: getChannelRoute,
    handler: async (args) => {
      const dal = createChatDal(deps.redis);
      const channel = await dal.getChannel(args.pathParams.channelId);

      if (!channel) {
        return SerializableResult.toErr(
          { type: 'ChannelNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(channel, StatusCode.OK);
    },
  });
}

export function createCreateChannelHandler(deps: ChatDeps) {
  return createApiRouteHandler<typeof createChannelRoute>({
    route: createChannelRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createChatDal(deps.redis);

      const channel: Channel = {
        id: generateId(),
        name: args.body.name,
        description: args.body.description,
        boardId: args.body.boardId ?? null,
        createdBy: ctx.session.value.userId,
        createdAt: new Date().toISOString(),
      };

      await dal.createChannel(channel);
      return SerializableResult.toOk(channel, StatusCode.CREATED);
    },
  });
}

export function createGetMessagesHandler(deps: ChatDeps) {
  return createApiRouteHandler<typeof getMessagesRoute>({
    route: getMessagesRoute,
    handler: async (args) => {
      const dal = createChatDal(deps.redis);

      // Check channel exists
      const channel = await dal.getChannel(args.pathParams.channelId);
      if (!channel) {
        return SerializableResult.toErr(
          { type: 'ChannelNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      const messages = await dal.getMessages(args.pathParams.channelId, {
        limit: args.pathQuery.limit,
        before: args.pathQuery.before,
      });

      return SerializableResult.toOk(messages, StatusCode.OK);
    },
  });
}

export function createSendMessageHandler(deps: ChatDeps) {
  return createApiRouteHandler<typeof sendMessageRoute>({
    route: sendMessageRoute,
    handler: async (args, ctx) => {
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const dal = createChatDal(deps.redis);

      // Check channel exists
      const channel = await dal.getChannel(args.pathParams.channelId);
      if (!channel) {
        return SerializableResult.toErr(
          { type: 'ChannelNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      const message: Message = {
        id: generateId(),
        channelId: args.pathParams.channelId,
        content: args.body.content,
        authorId: ctx.session.value.userId,
        authorUsername: ctx.session.value.username,
        createdAt: new Date().toISOString(),
      };

      await dal.createMessage(message);

      // Publish to the application-owned EventStream channel.
      await using streamChannel = deps.channelFactory.get(chatMessagesRoute, {
        pathParams: { channelId: args.pathParams.channelId },
        pathQuery: {},
      });
      await streamChannel.publish('message_created', { message });
      console.debug('[sendMessage] Published message_created event', {
        channelId: args.pathParams.channelId,
        messageId: message.id,
      });

      return SerializableResult.toOk(message, StatusCode.CREATED);
    },
  });
}

// ============================================================================
// Stream Handlers
// ============================================================================

export function createChatMessagesHandler(deps: ChatDeps) {
  return createEventStreamHandler({
    route: chatMessagesRoute,
    handler: async function* (args, _ctx, channelFactory) {
      if (!channelFactory) {
        return Err({ type: 'ChannelNotFound' as const });
      }
      const dal = createChatDal(deps.redis);

      // Check channel exists
      const chatChannel = await dal.getChannel(args.pathParams.channelId);
      if (!chatChannel) {
        return Err({ type: 'ChannelNotFound' as const });
      }

      // Send a test message immediately to verify connection works
      console.log('[chatMessages] yielding test message_created event');
      yield {
        event: 'message_created' as const,
        data: {
          message: {
            id: 'test-' + Date.now(),
            channelId: args.pathParams.channelId,
            content: '🔗 Stream connected!',
            authorId: 'system',
            authorUsername: 'System',
            createdAt: new Date().toISOString(),
          },
        },
      };

      // Subscribe to channel for chat messages
      await using channel = channelFactory.get(chatMessagesRoute, args);

      // Listen for events
      for await (const event of channel) {
        console.log('[chatMessages] yielding event from redis', event);
        yield event;
      }

      return Ok({ reason: 'disconnected' as const });
    },
  });
}
