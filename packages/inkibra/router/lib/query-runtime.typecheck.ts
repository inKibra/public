import type { IValidation } from 'typia/lib/module';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import {
  createQuery,
  type Query,
  type QueryApiRoutes,
  type QueryArgs,
  type QueryContext,
  type QueryResult,
  type RouteMapping,
} from './create-query';
import {
  createMutation,
  type MutationApiRoutes,
  type MutationArgs,
  type MutationContext,
  type MutationResult,
} from './create-mutation';
import type { QueryResultTuple, RunQueryFn } from './query-runtime';
import { SerializableResult } from './result';

type Expect<T extends true> = T;
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2
    ? true
    : false;

type QueryArguments = { itemId: string };
type QueryContextValue = { tenantId: string };
type QueryOutput = { itemId: string; tenantId: string };

const response = SerializableResult.toOk(
  { itemId: 'item-1', tenantId: 'tenant-1' } satisfies QueryOutput,
  StatusCode.OK,
);

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

const itemRoute = createAPIRoute({
  name: 'QueryExtractorItem',
  method: HttpMethod.GET,
  path: '/api/typecheck/query-extractor/:itemId',
  schema: defineRouteSchema<
    { itemId: string },
    Record<string, never>,
    undefined,
    typeof response
  >({
    pathParams: () => okValidation({ itemId: 'item-1' }),
    pathQuery: () => okValidation({}),
    body: () => okValidation(undefined),
    response: () => okValidation(response),
  }),
});

const query = createQuery({
  apiRoutes: { item: itemRoute },
  map: (args: QueryArguments, ctx: QueryContextValue) => ({
    item: {
      handle: [
        {
          pathParams: { itemId: args.itemId },
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        ctx,
      ],
      select: { type: 'QueryExtractorItem', id: args.itemId },
    },
  }),
  reduce: (): QueryOutput => ({ itemId: 'item-1', tenantId: 'tenant-1' }),
});
type QueryRouteMap = { item: typeof itemRoute };

type MutationArguments = { itemId: string; label: string };
type MutationOutput = { itemId: string; label: string };

const mutation = createMutation<
  QueryRouteMap,
  MutationArguments,
  MutationOutput,
  QueryContextValue
>({
  apiRoutes: { item: itemRoute },
  map: (args, ctx) => ({
    item: {
      handle: [
        {
          pathParams: { itemId: args.itemId },
          pathQuery: {},
          body: undefined,
          files: undefined,
        },
        ctx,
      ],
      select: { type: 'QueryExtractorItem', id: args.itemId },
    },
  }),
});

type MutationArgsAreExact = Expect<
  Equal<MutationArgs<typeof mutation>, MutationArguments>
>;
type MutationResultIsExact = Expect<
  Equal<MutationResult<typeof mutation>, MutationOutput>
>;
type MutationContextIsExact = Expect<
  Equal<MutationContext<typeof mutation>, QueryContextValue>
>;
type MutationApiRoutesAreExact = Expect<
  Equal<MutationApiRoutes<typeof mutation>, QueryRouteMap>
>;

const mutationArgsAreExact: MutationArgsAreExact = true;
const mutationResultIsExact: MutationResultIsExact = true;
const mutationContextIsExact: MutationContextIsExact = true;
const mutationApiRoutesAreExact: MutationApiRoutesAreExact = true;
void [
  mutationArgsAreExact,
  mutationResultIsExact,
  mutationContextIsExact,
  mutationApiRoutesAreExact,
];

const validMutationArgs: MutationArgs<typeof mutation> = {
  itemId: 'item-2',
  label: 'updated',
};
const validMutationContext: MutationContext<typeof mutation> = {
  tenantId: 'tenant-2',
};
const validMutationResult: MutationResult<typeof mutation> = {
  itemId: 'item-2',
  label: 'updated',
};
void [validMutationArgs, validMutationContext, validMutationResult];

type ApiRoutesAreExact = Expect<
  Equal<QueryApiRoutes<typeof query>, QueryRouteMap>
>;

const apiRoutesAreExact: ApiRoutesAreExact = true;
void apiRoutesAreExact;
declare const runQuery: RunQueryFn<QueryContextValue, QueryRouteMap>;
const tuple = runQuery(query, { itemId: 'item-2' });
type TupleIsExact = Expect<Equal<typeof tuple, QueryResultTuple<QueryOutput>>>;
const tupleIsExact: TupleIsExact = true;
void tupleIsExact;
declare const runQueryWithoutItemRoute: RunQueryFn<
  QueryContextValue,
  Record<string, never>
>;
// @ts-expect-error A query requiring an unbound route cannot cross the typed runQuery boundary.
runQueryWithoutItemRoute(query, { itemId: 'item-2' });
declare const queryWithWrongContext: Query<
  QueryArguments,
  QueryOutput,
  { subject: string },
  QueryRouteMap
>;
// @ts-expect-error RunQueryFn must reject a query with an incompatible context.
runQuery(queryWithWrongContext, { itemId: 'item-2' });
// @ts-expect-error RunQueryFn must reject a non-Query argument.
runQuery({ notAQuery: true }, { itemId: 'item-2' });

type ArgsAreExact = Expect<Equal<QueryArgs<typeof query>, QueryArguments>>;
type ResultIsExact = Expect<Equal<QueryResult<typeof query>, QueryOutput>>;
type ContextIsExact = Expect<
  Equal<QueryContext<typeof query>, QueryContextValue>
>;

const argsAreExact: ArgsAreExact = true;
const resultIsExact: ResultIsExact = true;
const contextIsExact: ContextIsExact = true;
void [argsAreExact, resultIsExact, contextIsExact];

const validArgs: QueryArgs<typeof query> = { itemId: 'item-2' };
const validContext: QueryContext<typeof query> = { tenantId: 'tenant-2' };
const validResult: QueryResult<typeof query> = {
  itemId: 'item-2',
  tenantId: 'tenant-2',
};
void [validArgs, validContext, validResult];

// @ts-expect-error QueryArgs must reject missing or unrelated argument fields.
const invalidArgs: QueryArgs<typeof query> = { otherId: 'item-2' };
// @ts-expect-error QueryContext must reject missing or unrelated context fields.
const invalidContext: QueryContext<typeof query> = { subject: 'tenant-2' };
const invalidResult: QueryResult<typeof query> = {
  // @ts-expect-error QueryResult must reject a result with the wrong field type.
  itemId: 42,
  tenantId: 'tenant-2',
};
// @ts-expect-error QueryResult must not widen to an unrelated primitive.
const widenedResult: QueryResult<typeof query> = 'not-a-query-result';
void [invalidArgs, invalidContext, invalidResult, widenedResult];

query.getKey(validArgs, validContext);
// @ts-expect-error getKey must consume the query's extracted argument type.
query.getKey({ itemId: 42 }, validContext);
// @ts-expect-error getKey must consume the query's extracted context type.
query.getKey(validArgs, { tenant: 'tenant-2' });

function projectionRoute<T>(name: string, values: T[]) {
  const response = SerializableResult.toOk(values, StatusCode.OK);
  return createAPIRoute({
    name,
    method: HttpMethod.GET,
    path: `/api/typecheck/${name}`,
    schema: defineRouteSchema({
      pathParams: () => okValidation({}),
      pathQuery: () => okValidation({}),
      body: () => okValidation(undefined),
      response: () => okValidation(response),
    }),
  });
}

const entityListRoute = projectionRoute('entities', [
  { type: 'Entity' as const, id: '1' },
]);
const stringListRoute = projectionRoute('strings', ['remote']);
const listMapping = {
  handle: [
    { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
    {},
  ],
  projection: 'entity-list',
  select: { type: 'Entity' },
} satisfies RouteMapping<typeof entityListRoute, {}>;

// @ts-expect-error A projected selection must use the response entity's typename.
const wrongEntityMapping: RouteMapping<typeof entityListRoute, {}> = {
  ...listMapping,
  select: { type: 'OtherEntity' },
};

const scalarListMapping: RouteMapping<typeof stringListRoute, {}> = {
  handle: listMapping.handle,
  select: { type: 'Entity' },
  // @ts-expect-error A string array cannot opt into entity-list projection.
  projection: 'entity-list',
};

// @ts-expect-error Entity arrays must explicitly choose cache projection or server response.
const ambiguousListMapping: RouteMapping<typeof entityListRoute, {}> = {
  handle: listMapping.handle,
  select: { type: 'Entity' },
};

const serverOwnedListMapping = {
  handle: listMapping.handle,
  projection: 'response',
  select: { type: 'server-list' },
} satisfies RouteMapping<typeof entityListRoute, {}>;

void [
  wrongEntityMapping,
  scalarListMapping,
  ambiguousListMapping,
  serverOwnedListMapping,
];
