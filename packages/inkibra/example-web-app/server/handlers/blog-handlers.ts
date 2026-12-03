/**
 * Blog API Handlers
 *
 * Implementation of blog API routes using createApiRouteHandler.
 * Uses in-memory storage (no external dependencies).
 */

import {
  createApiRouteHandler,
  SerializableResult,
  StatusCode,
} from '@inkibra/router';
import {
  createBlogPostRoute,
  getBlogPostRoute,
  listBlogPostsRoute,
} from '../../api/routes/blog';
import * as blogDal from '../dal/blog-dal';

// ============================================================================
// Dependencies (none for blog - uses in-memory storage)
// ============================================================================

export type BlogDeps = Record<string, never>;

// ============================================================================
// Handlers
// ============================================================================

/**
 * List all blog posts
 */
export function createListBlogPostsHandler(_deps: BlogDeps) {
  return createApiRouteHandler({
    route: listBlogPostsRoute,
    handler: async () => {
      const posts = blogDal.listBlogPosts();
      return SerializableResult.toOk(posts, StatusCode.OK);
    },
  });
}

/**
 * Get a single blog post by ID
 */
export function createGetBlogPostHandler(_deps: BlogDeps) {
  return createApiRouteHandler({
    route: getBlogPostRoute,
    handler: async (args) => {
      // Public API routes type path params as string | number; the DAL key
      // is the string form the URL carried.
      const post = blogDal.getBlogPost(String(args.pathParams.postId));

      if (!post) {
        return SerializableResult.toErr(
          { type: 'PostNotFound' as const },
          StatusCode.NOT_FOUND,
        );
      }

      return SerializableResult.toOk(post, StatusCode.OK);
    },
  });
}

/**
 * Create a new blog post
 */
export function createCreateBlogPostHandler(_deps: BlogDeps) {
  return createApiRouteHandler({
    route: createBlogPostRoute,
    handler: async (args, ctx) => {
      // Require authentication
      if (ctx.session.type === 'Err' || !ctx.session.value) {
        return SerializableResult.toErr(
          { type: 'Unauthorized' as const },
          StatusCode.NOT_AUTHENTICATED,
        );
      }

      const { title, content } = args.body;
      const post = blogDal.createBlogPost(
        title,
        content,
        ctx.session.value.userId,
        ctx.session.value.username,
      );

      return SerializableResult.toOk(post, StatusCode.CREATED);
    },
  });
}
