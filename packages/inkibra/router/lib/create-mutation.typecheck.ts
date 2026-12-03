import type { Immutable } from '@inkibra/query-cache';
import { HttpMethod } from '../constants/http-method';
import { StatusCode } from '../constants/status-code';
import { createAPIRoute, defineRouteSchema } from './api-route';
import { createMutation } from './create-mutation';
import { SerializableResult } from './result';

type Entity = {
  type: 'Item';
  id: string;
  label: string;
  details: { labels: string[] };
};
const entity: Entity = {
  type: 'Item',
  id: 'one',
  label: 'before',
  details: { labels: [] },
};
const response = SerializableResult.toOk(entity, StatusCode.OK);
const route = createAPIRoute({
  name: 'MutationEntityTypeProof',
  method: HttpMethod.POST,
  path: '/mutation-entity-type-proof',
  schema: defineRouteSchema<
    Record<string, never>,
    Record<string, never>,
    undefined,
    typeof response
  >({
    pathParams: () => ({ success: true, data: {} }),
    pathQuery: () => ({ success: true, data: {} }),
    body: () => ({ success: true, data: undefined }),
    response: () => ({ success: true, data: response }),
  }),
});

createMutation({
  apiRoutes: { item: route },
  map: (args: { id: string; label: string }, ctx: Record<string, never>) => ({
    item: {
      handle: [
        { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
        ctx,
      ],
      select: { type: 'Item', id: args.id },
    },
  }),
  optimistic: (args, current) => {
    const exact: Immutable<Entity> | undefined = current;
    void exact;
    if (!current) return undefined;
    // @ts-expect-error Cached entity fields are immutable.
    current.label = 'mutated';
    // @ts-expect-error Nested arrays cannot be mutated either.
    current.details.labels.push('mutated');
    // @ts-expect-error The current entity is not an unrelated route payload.
    const unrelated: { other: number } = current;
    void unrelated;
    return {
      ...current,
      label: args.label,
      details: { labels: [...current.details.labels] },
    };
  },
});

createMutation({
  apiRoutes: { item: route },
  map: (args: { id: string; label: string }, ctx: Record<string, never>) => ({
    item: {
      handle: [
        { pathParams: {}, pathQuery: {}, body: undefined, files: undefined },
        ctx,
      ],
      select: { type: 'Item', id: args.id },
    },
  }),
  // @ts-expect-error Partial entities cannot become optimistic versions.
  optimistic: (args) => ({ type: 'Item', id: args.id, label: args.label }),
});
