import { defineBackend } from '@inkibra/denzel-bun';
import type { RedisClient } from 'bun';
import { authRoutes } from '../../api/routes';
import {
  createGetCurrentUserHandler,
  createLoginHandler,
  createLogoutHandler,
} from '../handlers/auth-handlers';

export type AuthBackendDeps = {
  redis: Pick<RedisClient, 'get' | 'set' | 'del' | 'send'>;
};

export const authBackendDecl = defineBackend({
  name: 'auth',
  apiRoutes: authRoutes,
  handlers: (deps: AuthBackendDeps) => createAuthBackend(deps),
});

export function createAuthBackend(deps: AuthBackendDeps) {
  return {
    apiHandlers: {
      login: createLoginHandler(deps),
      logout: createLogoutHandler(deps),
      getCurrentUser: createGetCurrentUserHandler(deps),
    },
  };
}
