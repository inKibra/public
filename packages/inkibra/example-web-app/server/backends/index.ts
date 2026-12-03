import { createInMemoryChannelFactory } from '@inkibra/router';
import { RedisClient } from 'bun';
import { authBackendDecl, createAuthBackend } from './auth';
import { blogBackendDecl, createBlogBackend } from './blog';
import { boardBackendDecl, createBoardBackend } from './board';
import { chatBackendDecl, createChatBackend } from './chat';

const REDIS_URL = process.env.REDIS_URL || 'redis://localhost:6379';

export const redis = new RedisClient(REDIS_URL);
export const channelFactory = createInMemoryChannelFactory();

export const authBackend = createAuthBackend({ redis });
export const blogBackend = createBlogBackend({});
export const boardBackend = createBoardBackend({ redis, channelFactory });
export const chatBackend = createChatBackend({ redis, channelFactory });

export const backendDecls = [
  authBackendDecl,
  boardBackendDecl,
  chatBackendDecl,
  blogBackendDecl,
] as const;

export { authBackendDecl, blogBackendDecl, boardBackendDecl, chatBackendDecl };
