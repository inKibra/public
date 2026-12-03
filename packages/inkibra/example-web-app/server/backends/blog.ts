import { defineBackend } from '@inkibra/denzel-bun';
import { blogRoutes } from '../../api/routes/blog';
import {
  createCreateBlogPostHandler,
  createGetBlogPostHandler,
  createListBlogPostsHandler,
} from '../handlers/blog-handlers';

/** This backend reads nothing from infra. `Record<never, never>` says that;
 *  `Record<string, never>` would say "every property must be `never`", which
 *  no real infra value can satisfy — an anti-top, not an empty requirement. */
export type BlogBackendDeps = Record<never, never>;

export function createBlogBackend(deps: BlogBackendDeps) {
  return {
    apiHandlers: {
      listBlogPosts: createListBlogPostsHandler(deps),
      getBlogPost: createGetBlogPostHandler(deps),
      createBlogPost: createCreateBlogPostHandler(deps),
    },
  };
}

export const blogBackendDecl = defineBackend({
  name: 'blog',
  apiRoutes: blogRoutes,
  handlers: (deps: BlogBackendDeps) => createBlogBackend(deps),
});
