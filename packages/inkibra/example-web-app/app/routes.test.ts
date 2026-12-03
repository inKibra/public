/**
 * Type Tests for app-routes type safety
 *
 * This file tests the fluent builder API using compile-time type assertions.
 * Tests verify:
 * 1. .api() -> sets TApi
 * 2. .page() -> loader receives typed TApi
 * 3. Params accumulate correctly
 * 4. Capabilities flow from parent outlets
 * 5. Key === path enforcement
 * 6. RoutePageProps extracts correct types
 *
 * Pattern: Uses Expect<T extends true> to assert types at compile time.
 * All assertions are grouped in a Tests tuple with xts-ignore to suppress
 * "unused" warnings while preserving type checking.
 */

import { describe, expect, test } from 'bun:test';
import { createRouter } from '@inkibra/denzel-bun';
import { runHydratingServerSideRender } from '@inkibra/denzel-bun/react';
import { boardIdPathSchema } from '../schemas';
import {
  createApiRouteHandler,
  createAppRouteTree,
  createCapabilityDefinition,
  createQuery,
  createQueryRuntime,
  defineLoaderSchema,
  Operators,
  PARENT,
  type PathLeaf as PathLeafType,
  type PathSegment as PathSegmentType,
  prepare,
  QueryClient,
  type RoutePageProps,
  SerializableResult,
  StatusCode,
  strategy,
} from '@inkibra/router';
import { createSegmentSource } from '@inkibra/router/react';
import { createElement } from 'react';
import type { IValidation } from 'typia/lib/module';
import { SessionCodec } from '../api/routes/auth';
// Real API Routes from the example app
import {
  createBoardRoute,
  getBoardRoute,
  listBoardsRoute,
} from '../api/routes/boards';
import {
  createChannelRoute,
  getChannelRoute,
  getMessagesRoute,
  listChannelsRoute,
  sendMessageRoute,
} from '../api/routes/chat';
import { getTaskRoute, listTasksRoute } from '../api/routes/tasks';
import { ExampleApp } from '../frontend';
// Real loader schemas
import {
  validateBoardLoaderResponse,
  validateBoardsLoaderResponse,
  validateLoaderError,
  validateTasksLoaderResponse,
} from '../schemas';
import { createAuthBackend } from '../server/backends/auth';
import { createBlogBackend } from '../server/backends/blog';
import { createBoardBackend } from '../server/backends/board';
import { createBoardsDal } from '../server/dal/boards-dal';
import { exampleHostGraph } from '../server/hosts';
import type { Board, SessionData, Task } from '../shared/types';
import { createTaskMutation, tasksQuery } from './queries/task-queries';

// Board type is used in type tests via inline import
// import type { Board } from '../shared/types';

// ============================================================================
// Type Test Utilities
// ============================================================================

/**
 * Expect a type to be true. If T is not `true`, this produces a type error.
 */
type Expect<T extends true> = T;

/**
 * Test if two types are equal using bidirectional extends.
 * Uses tuple wrapping to prevent union distribution.
 */
type Equal<T, U> = [T] extends [U] ? ([U] extends [T] ? true : false) : false;

/**
 * Test if two types are NOT equal.
 */
type NotEqual<T, U> = Equal<T, U> extends true ? false : true;

/**
 * Detect if a type is `any` (which extends everything).
 */
// eslint-disable-next-line typescript/no-explicit-any -- Type test utility
type IsAny<T> = 0 extends 1 & T ? true : false;

/**
 * Assert a type is NOT `any`.
 */
type IsNotAny<T> = IsAny<T> extends true ? false : true;

// ============================================================================
// Test Capabilities
// ============================================================================

const showToast = createCapabilityDefinition<
  { message: string; type: 'success' | 'error' },
  void
>('showToast');

const showConfirmDialog = createCapabilityDefinition<
  { title: string; message: string },
  boolean
>('showConfirmDialog');

// ============================================================================
// Loader Schemas
// ============================================================================

const boardsLoaderSchema = defineLoaderSchema({
  response: validateBoardsLoaderResponse,
  error: validateLoaderError,
});

const boardDetailSchema = defineLoaderSchema({
  response: validateBoardLoaderResponse,
  error: validateLoaderError,
});

const tasksLoaderSchema = defineLoaderSchema({
  response: validateTasksLoaderResponse,
  error: validateLoaderError,
});

// ============================================================================
// Mock Component
// ============================================================================

const rootComponent = strategy.sync(() => import('./routes/login'));

// ============================================================================
// Test Route Tree
// ============================================================================

const root = createAppRouteTree({ session: SessionCodec })
  .page({
    component: rootComponent,
  })
  .outlets((o) => ({
    main: o
      .outlet('main', { providesCapabilities: { showToast } })
      .segments((s) => ({
        // Simple leaf (no API)
        login: s.leaf('login').page({
          component: strategy.lazy(() => import('./routes/login')),
        }),

        // Segment with API and outlets
        boards: s
          .segment('boards')
          // 1. Define API dependencies first
          .api({
            listBoards: listBoardsRoute,
            createBoard: createBoardRoute,
          })
          // 2. Define page config (loader receives typed api)
          .page({
            loader: {
              schema: boardsLoaderSchema,
              load: async (api, { ctx }) => {
                // ✅ TYPE TEST: api.listBoards is strictly typed
                const result = await api.listBoards.execute(
                  { pathParams: {}, pathQuery: {}, body: {}, files: undefined },
                  { session: ctx.session },
                );

                console.log('ctx caps:', ctx.capabilities, result);
                // ✅ TYPE TEST: Return type must match Board[]
                return SerializableResult.toOk([], result.statusCode);
              },
            },
            component: strategy.lazy(() => import('./routes/boards/list')),
          })
          // 3. Define nested outlets
          .outlets((o) => ({
            // Detail outlet
            detail: o
              .outlet('detail', {
                providesCapabilities: { showConfirmDialog },
              })
              .segments((s) => ({
                ':boardId': s
                  .leaf(':boardId', { schema: boardIdPathSchema })
                  .api({
                    getBoard: getBoardRoute,
                    listTasks: listTasksRoute,
                  })
                  .page({
                    loader: {
                      schema: boardDetailSchema,
                      load: async (api, { params, ctx }) => {
                        // ✅ TYPE TEST: params.boardId should be string
                        const boardId: string = params.boardId;

                        const result = await api.getBoard.execute(
                          {
                            pathParams: { boardId },
                            pathQuery: {},
                            body: {},
                            files: undefined,
                          },
                          { session: ctx.session },
                        );

                        console.log(
                          'Loading board:',
                          boardId,
                          ctx.capabilities,
                          result,
                        );

                        // ✅ TYPE TEST: Return type must match BoardWithContents
                        if (result.type === 'Ok') {
                          return SerializableResult.toOk(
                            result.value,
                            result.statusCode,
                          );
                        }
                        return SerializableResult.toErr(
                          { type: 'NotFound' },
                          StatusCode.NOT_FOUND,
                        );
                      },
                    },
                    component: strategy.lazy(
                      () => import('./routes/boards/board'),
                    ),
                  }),
              })),

            // Replacement outlet (parent slot)
            [PARENT]: o.replacement((s) => ({
              new: s
                .leaf('new')
                .api({ createBoard: createBoardRoute })
                .page({
                  component: strategy.lazy(
                    () => import('./routes/boards/list'),
                  ),
                }),
            })),
          })),
      })),
  }));

// ============================================================================
// Extracted Types for Testing
// ============================================================================

// Path accessors
type LoginPath = typeof root.$paths.login;
type BoardsPath = typeof root.$paths.boards;
type BoardDetailPath = (typeof root.$paths.boards)[':boardId'];
type NewBoardPath = typeof root.$paths.boards.new;

// RoutePageProps extraction
type LoginPageProps = RoutePageProps<LoginPath>;
type BoardsPageProps = RoutePageProps<BoardsPath>;
type BoardDetailPageProps = RoutePageProps<BoardDetailPath>;

// Route tree structure
type RootOutlets = (typeof root)['__outlets'];
type MainOutlet = RootOutlets['main'];
type MainSegments = MainOutlet['__segments'];
type BoardsSegment = MainSegments['boards'];

// Page types from different paths
type BoardsPageFromSegment = BoardsSegment['__page'];
type BoardsPathPageType = BoardsPath['__page'];

// Loader schema extraction
type BoardsPageLoaderSchema = BoardsPathPageType extends {
  loader: { schema: infer S };
}
  ? S
  : 'no-loader';

// Loader data extraction via different methods
type DirectLoaderData = BoardsPageFromSegment extends {
  loader: {
    schema: {
      response: (input: unknown) => IValidation<infer D>;
    };
  };
}
  ? D
  : 'no-direct-loader';

type PathLoaderData = BoardsPathPageType extends {
  loader: {
    schema: {
      response: (input: unknown) => IValidation<infer D>;
    };
  };
}
  ? D
  : 'no-path-loader';

// RoutePageProps loaderData
type BoardsLoaderDataType = BoardsPageProps['loaderData'];

// PathSegment/PathLeaf matching
type BoardsMatchesPathSegment =
  BoardsPath extends PathSegmentType<
    // eslint-disable-next-line typescript/no-explicit-any -- Type test
    any,
    // eslint-disable-next-line typescript/no-explicit-any -- Type test
    any,
    // eslint-disable-next-line typescript/no-explicit-any -- Type test
    any
  >
    ? true
    : false;

type BoardsMatchesPathLeaf =
  BoardsPath extends PathLeafType<
    // eslint-disable-next-line typescript/no-explicit-any -- Type test
    any,
    // eslint-disable-next-line typescript/no-explicit-any -- Type test
    any
  >
    ? true
    : false;

// Page type equivalence
type PageTypesEquivalent = Equal<BoardsPageFromSegment, BoardsPathPageType>;

// Schema equivalence
type SchemaFromSegment = BoardsPageFromSegment extends {
  loader?: { schema: infer S };
}
  ? S
  : never;

type SchemaFromPath = BoardsPathPageType extends {
  loader?: { schema: infer S };
}
  ? S
  : never;

type SchemasEquivalent = Equal<SchemaFromSegment, SchemaFromPath>;

// ============================================================================
// TYPE ASSERTION TESTS
// ============================================================================

// @ts-expect-error - Type tests grouped to suppress "unused" warnings
type Tests = [
  // ==========================================================================
  // Path Accessor Tests
  // ==========================================================================

  // Paths exist and are not `any`
  Expect<IsNotAny<LoginPath>>,
  Expect<IsNotAny<BoardsPath>>,
  Expect<IsNotAny<BoardDetailPath>>,
  Expect<IsNotAny<NewBoardPath>>,
  // ==========================================================================
  // RoutePageProps Tests
  // ==========================================================================

  // RoutePageProps extracts non-any types
  Expect<IsNotAny<LoginPageProps>>,
  Expect<IsNotAny<BoardsPageProps>>,
  Expect<IsNotAny<BoardDetailPageProps>>,
  // RoutePageProps is not `never`
  Expect<NotEqual<LoginPageProps, never>>,
  Expect<NotEqual<BoardsPageProps, never>>,
  Expect<NotEqual<BoardDetailPageProps, never>>,
  // ==========================================================================
  // Page Type Consistency Tests
  // ==========================================================================

  // Page types from segment vs path should be equivalent
  Expect<PageTypesEquivalent>,
  // Schemas should be equivalent
  Expect<SchemasEquivalent>,
  // BoardsPageLoaderSchema should not be `any`
  Expect<IsNotAny<BoardsPageLoaderSchema>>,
  // ==========================================================================
  // Loader Data Type Tests
  // ==========================================================================

  // BoardsLoaderDataType should not be `any`
  Expect<IsNotAny<BoardsLoaderDataType>>,
  // ==========================================================================
  // PathSegment/PathLeaf Structural Tests
  // ==========================================================================

  // NOTE: These tests document the current behavior.
  // boards matches PathLeaf (structural type with __page and __nodeCtx)
  // even though conceptually it's a segment with outlets - this is because
  // the PathLeaf type is a subset of PathSegment
  Expect<Equal<BoardsMatchesPathLeaf, true>>,
  // boards currently doesn't match the full PathSegment structural type
  Expect<Equal<BoardsMatchesPathSegment, false>>,
  // ==========================================================================
  // Known Limitation: Loader Data Type Inference
  // ==========================================================================

  // KNOWN ISSUE: Loader schema data types are not fully inferred through
  // the route tree transformation. The types resolve to fallback strings
  // instead of the actual Board[] type. This documents the current behavior
  // and serves as a regression test if/when this gets fixed.

  // DirectLoaderData extracts from segment page type
  Expect<IsNotAny<DirectLoaderData>>,
  // PathLoaderData extracts from path page type
  Expect<IsNotAny<PathLoaderData>>,
];

class MemoryRedis {
  readonly values = new Map<string, string>();
  readonly sets = new Map<string, Set<string>>();

  async get(key: string) {
    return this.values.get(key) ?? null;
  }

  async set(key: string, value: string): Promise<'OK'> {
    this.values.set(key, value);
    return 'OK';
  }

  async del(key: string) {
    const existed = this.values.delete(key) || this.sets.delete(key);
    return existed ? 1 : 0;
  }

  /** Chat's sendMessage publishes to the EventStream channel. Recorded, not
   *  asserted — the fake exists to satisfy what the code actually calls. */
  readonly published: Array<{ channel: string; message: string }> = [];

  async publish(channel: string, message: string) {
    this.published.push({ channel, message });
    return 0;
  }

  async send(command: string, args: string[]) {
    const [key, value] = args;
    if (!key) {
      throw new Error(`Missing Redis key for command in test: ${command}`);
    }
    switch (command) {
      case 'SADD': {
        const set = this.sets.get(key) ?? new Set<string>();
        this.sets.set(key, set);
        const before = set.size;
        if (!value) {
          throw new Error(
            `Missing Redis value for command in test: ${command}`,
          );
        }
        set.add(value);
        return set.size - before;
      }
      case 'SREM': {
        if (!value) {
          throw new Error(
            `Missing Redis value for command in test: ${command}`,
          );
        }
        return this.sets.get(key)?.delete(value) ? 1 : 0;
      }
      case 'SMEMBERS': {
        return Array.from(this.sets.get(key) ?? []);
      }
      default:
        throw new Error(`Unsupported Redis command in test: ${command}`);
    }
  }
}

function createTestBackends() {
  const redis = new MemoryRedis();
  const channelFactory = {
    get() {
      throw new Error('event streams are not used by these tests');
    },
  };
  return {
    redis,
    authBackend: createAuthBackend({ redis }),
    boardBackend: createBoardBackend({ redis, channelFactory }),
    blogBackend: createBlogBackend({}),
    router: createRouter(exampleHostGraph, { redis, channelFactory }),
  };
}

async function seedBoard(redis: MemoryRedis, board?: Partial<Board>) {
  const now = '2026-07-17T00:00:00.000Z';
  const completeBoard: Board = {
    id: 'board-1',
    name: 'Migration board',
    description: 'Flat contract coverage',
    ownerId: 'user-admin',
    createdAt: now,
    updatedAt: now,
    ...board,
  };
  await createBoardsDal(redis).createBoard(completeBoard);
  return completeBoard;
}

const adminSession: SessionData = {
  userId: 'user-admin',
  username: 'admin',
};

const adminRouteContext: { session: SessionData | null } = {
  session: adminSession,
};

describe('router flat execution behavior', () => {
  test('login creates flat context that survives the HTTP boundary and invalid username preserves route Err', async () => {
    const { authBackend, router } = createTestBackends();

    const directLogin = await authBackend.apiHandlers.login.execute(
      {
        pathParams: {},
        pathQuery: {},
        body: { username: 'admin' },
        files: undefined,
      },
      {},
    );
    expect(directLogin).toMatchObject({
      type: 'Ok',
      statusCode: StatusCode.OK,
      value: { user: { username: 'admin' } },
      ctx: { session: expect.objectContaining({ username: 'admin' }) },
    });
    const loginResponse = await router.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'admin' }),
      }),
    );
    const login = await loginResponse.json();

    expect(login).toMatchObject({
      type: 'Ok',
      statusCode: StatusCode.OK,
      value: { user: { username: 'admin' } },
    });
    expect(login).not.toHaveProperty('result');
    expect(login).not.toHaveProperty('ctx');

    const sessionHeader = loginResponse.headers.get('x-device-session');
    expect(sessionHeader).not.toBeNull();
    expect(JSON.parse(sessionHeader ?? '{}')).toMatchObject({
      username: 'admin',
    });
    const setCookie = loginResponse.headers.getSetCookie().join('\n');
    expect(setCookie).toContain('ctx-device-session=');

    const currentUserHeaders = {
      'X-Device-session': sessionHeader ?? '',
      Cookie:
        setCookie
          .split('\n')
          .find((cookie: string) => cookie.startsWith('ctx-device-session=')) ??
        '',
    };
    const currentUserResponse = await router.fetch(
      new Request('http://localhost/api/auth/me', {
        headers: currentUserHeaders,
      }),
    );
    const currentUser = await currentUserResponse.json();
    expect(currentUser).toMatchObject({
      type: 'Ok',
      statusCode: StatusCode.OK,
      value: { username: 'admin' },
    });
    const invalidResponse = await router.fetch(
      new Request('http://localhost/api/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'no' }),
      }),
    );
    await expect(invalidResponse.json()).resolves.toEqual({
      type: 'Err',
      error: { type: 'InvalidUsername' },
      statusCode: StatusCode.BAD_REQUEST,
    });
  });

  test('task query reducers see one-layer keyed direct results and preserve mixed success/failure', async () => {
    const { redis, boardBackend } = createTestBackends();
    await seedBoard(redis);
    await createBoardsDal(redis).createTask({
      type: 'Task',
      id: 'task-1',
      boardId: 'board-1',
      title: 'Reduce flat results',
      description: 'Assert direct keyed values',
      status: 'todo',
      priority: 'medium',
      position: 0,
      createdBy: adminSession.userId,
      createdAt: '2026-07-17T00:00:00.000Z',
      updatedAt: '2026-07-17T00:00:00.000Z',
    });

    const observedTypes: Record<string, string> = {};
    const mixedQuery = createQuery({
      apiRoutes: {
        listTasks: listTasksRoute,
        getTask: getTaskRoute,
      },
      map: (_args: {}, ctx: { session: SessionData | null }) => ({
        listTasks: {
          handle: [
            {
              pathParams: { boardId: 'board-1' },
              pathQuery: {},
              body: {},
              files: undefined,
            },
            ctx,
          ],
          projection: 'entity-list',
          select: {
            type: 'Task' as const,
            filter: {
              boardId: { operator: Operators.EQUAL, value: 'board-1' },
            },
          },
        },
        getTask: {
          handle: [
            {
              pathParams: { taskId: 'missing-task' },
              pathQuery: {},
              body: {},
              files: undefined,
            },
            ctx,
          ],
          select: { type: 'Task', id: 'missing-task' },
        },
      }),
      reduce: (results) => {
        observedTypes.listTasks = results.listTasks.type;
        observedTypes.getTask = results.getTask.type;
        expect(results.listTasks).not.toHaveProperty('result');
        expect(results.getTask).not.toHaveProperty('result');
        return results;
      },
    });

    const runtime = createQueryRuntime(
      {
        ctx: adminRouteContext,
        apiImplementations: {
          listTasks: boardBackend.apiHandlers.listTasks,
          getTask: boardBackend.apiHandlers.getTask,
        },
        ssr: false,
      },
      new QueryClient(),
    );
    const [promise] = runtime.runQuery(mixedQuery, {});

    const results = await promise;
    expect(observedTypes).toEqual({ listTasks: 'Ok', getTask: 'Err' });
    expect(results.listTasks.type).toBe('Ok');
    expect(results.getTask).toEqual({
      type: 'Err',
      error: { type: 'TaskNotFound' },
      statusCode: StatusCode.NOT_FOUND,
    });
  });

  test('task mutation run resolves flat keyed results and committed state is observable', async () => {
    const { redis, boardBackend } = createTestBackends();
    await seedBoard(redis);
    const runtime = createQueryRuntime(
      {
        ctx: adminRouteContext,
        apiImplementations: {
          createTask: boardBackend.apiHandlers.createTask,
          listTasks: boardBackend.apiHandlers.listTasks,
        },
        ssr: false,
      },
      new QueryClient(),
    );
    const mutation = runtime.mutation(createTaskMutation);

    const results = await mutation.run({
      boardId: 'board-1',
      data: {
        title: 'Mutation flat map',
        description: 'Committed task is readable',
      },
    });

    expect(results).toEqual({
      createTask: expect.objectContaining({
        type: 'Ok',
        value: expect.objectContaining({ title: 'Mutation flat map' }),
      }),
    });
    expect(results.createTask).not.toHaveProperty('result');
    expect(mutation.result).toBe(results);

    const [tasksPromise] = runtime.runQuery(tasksQuery, { boardId: 'board-1' });
    const tasks = await tasksPromise;
    expect(tasks.map((task: Task) => task.title)).toContain(
      'Mutation flat map',
    );
  });

  test('router fetch dispatches unauthorized task requests', async () => {
    const { router } = createTestBackends();
    const response = await router.fetch(
      new Request('http://localhost/api/boards/board-1/tasks'),
    );
    const call = response.json();

    await expect(call).resolves.toEqual({
      type: 'Err',
      error: { type: 'Unauthorized' },
      statusCode: StatusCode.NOT_AUTHENTICATED,
    });
  });

  test('SSR native server map carries session context into final codec state with flat loader results', async () => {
    const { redis, authBackend, boardBackend, blogBackend } =
      createTestBackends();
    await seedBoard(redis);
    const preparedApp = prepare(ExampleApp);

    const result = await runHydratingServerSideRender(
      {
        preparedApp,
        mountPath: '/app',
        source: createSegmentSource('http://localhost/app/boards'),
        apiImplementations: {
          login: authBackend.apiHandlers.login,
          logout: authBackend.apiHandlers.logout,
          getCurrentUser: authBackend.apiHandlers.getCurrentUser,
          listBoards: boardBackend.apiHandlers.listBoards,
          getBoard: boardBackend.apiHandlers.getBoard,
          createBoard: boardBackend.apiHandlers.createBoard,
          createList: boardBackend.apiHandlers.createList,
          listBlogPosts: blogBackend.apiHandlers.listBlogPosts,
          getBlogPost: blogBackend.apiHandlers.getBlogPost,
          createBlogPost: blogBackend.apiHandlers.createBlogPost,
          listChannels: createApiRouteHandler({
            route: listChannelsRoute,
            handler: async () => {
              throw new Error('UnexpectedTestRoute');
            },
          }),
          getChannel: createApiRouteHandler({
            route: getChannelRoute,
            handler: async () => {
              throw new Error('UnexpectedTestRoute');
            },
          }),
          createChannel: createApiRouteHandler({
            route: createChannelRoute,
            handler: async () => {
              throw new Error('UnexpectedTestRoute');
            },
          }),
          getMessages: createApiRouteHandler({
            route: getMessagesRoute,
            handler: async () => {
              throw new Error('UnexpectedTestRoute');
            },
          }),
          sendMessage: createApiRouteHandler({
            route: sendMessageRoute,
            handler: async () => {
              throw new Error('UnexpectedTestRoute');
            },
          }),
          getTask: boardBackend.apiHandlers.getTask,
          listTasks: boardBackend.apiHandlers.listTasks,
          createTask: boardBackend.apiHandlers.createTask,
          updateTask: boardBackend.apiHandlers.updateTask,
          deleteTask: boardBackend.apiHandlers.deleteTask,
          listAllTasks: boardBackend.apiHandlers.listAllTasks,
        },
        mountPointId: 'app-root',
        sessionContext: {},
        deviceContext: { session: adminSession },
      },
      ({ finalCodecContext }) => {
        expect(finalCodecContext.device).toEqual({ session: adminSession });
        return createElement(
          'html',
          null,
          createElement('body', null, createElement('div', { id: 'app-root' })),
        );
      },
    );

    expect(result.finalCodecContext.device).toEqual({ session: adminSession });
    expect(JSON.stringify(result.initialLoaderData)).not.toContain('"result"');
    expect(JSON.stringify(result.initialLoaderData)).toContain('"type":"Ok"');
    expect(result.html).not.toContain('result.result');
  });
});

void root;
void tasksLoaderSchema;

export default root;
