import { err, ok } from 'neverthrow';
import type { Logger } from '@inkibra/logger';
import { Operators } from '@inkibra/filters';
import type { DbResult, DbWarning } from './db-result';
import type {
  DalFilter,
  FindOptions,
  OrderByTerm,
  TypedObjectBase,
} from './driver';
import { DALErrors } from './error-codes';

declare const cursorIdentity: unique symbol;
export type PageCursor<Model, Order> = string & {
  readonly [cursorIdentity]: { readonly model: Model; readonly order: Order };
};
export type ModelPage<Model, Order> = {
  readonly items: Model[];
  readonly nextCursor: PageCursor<Model, Order> | undefined;
};
/**
 * A cursor received across a process boundary. Its query, model and storage
 * view binding is checked when the page is read, not assumed by its type. The
 * binding is a digest anyone can recompute, not a signature.
 */
export type UntrustedPageCursor = { readonly untrusted: string };
export type PageContinuation = {
  fingerprint: string;
  position: (string | number | boolean)[];
};
export type RuntimePageQuery = Omit<
  FindOptions<TypedObjectBase>,
  'limit' | 'offset' | 'orderBy'
> & {
  readonly orderBy: readonly OrderByTerm<keyof TypedObjectBase>[];
  readonly page: {
    readonly size: number;
    readonly after?: string | UntrustedPageCursor;
  };
};

/** A full final page may have a cursor followed by an empty page; no count or lookahead read. */
export async function readModelPage(
  logger: Logger,
  query: RuntimePageQuery,
  identity: readonly string[],
  find: (
    logger: Logger,
    options: FindOptions<TypedObjectBase>,
  ) => Promise<DbResult<TypedObjectBase[]>>,
): Promise<DbResult<ModelPage<TypedObjectBase, RuntimePageQuery['orderBy']>>> {
  const size = query.page.size;
  if (!Number.isSafeInteger(size) || size < 1 || query.orderBy.length === 0) {
    return err(
      DALErrors.dbQuery(
        'A page requires a positive finite size and stable ordering',
        undefined,
        'invalid-query',
      ),
    );
  }
  const { page, ...selection } = query;
  const digest = await crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(JSON.stringify([identity, selection])),
  );
  const fingerprint = Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0'),
  ).join('');
  type Selection = {
    filter: DalFilter | undefined;
    orderBy: RuntimePageQuery['orderBy'];
  };
  let selections: Selection[] = [
    { filter: query.filter, orderBy: query.orderBy },
  ];
  if (page.after !== undefined) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(
        typeof page.after === 'string' ? page.after : page.after.untrusted,
      );
    } catch {
      return err(
        DALErrors.dbQuery('Invalid page cursor', undefined, 'invalid-query'),
      );
    }
    // Lazy: drizzle-kit loads the collection-builder graph without the prepared-schema loader.
    const { validatePageContinuation } = await import('./pagination.schemas');
    const checked = validatePageContinuation(parsed);
    if (
      !checked.success ||
      checked.data.fingerprint !== fingerprint ||
      checked.data.position.length !== query.orderBy.length
    ) {
      return err(
        DALErrors.dbQuery(
          'Page cursor does not match this query and storage view',
          undefined,
          'invalid-query',
        ),
      );
    }
    const alternatives: Selection[] = [];
    const prefix: DalFilter[] = [];
    for (const [index, term] of query.orderBy.entries()) {
      const value = checked.data.position[index];
      // The cursor is bound to the query, not authenticated: its position is
      // caller-controlled, so base columns get the type their SQL compares.
      if (
        value === undefined ||
        ((term.field === 'created' || term.field === 'modified') &&
          (typeof value !== 'string' || Number.isNaN(Date.parse(value)))) ||
        (term.field === 'id' && typeof value !== 'string')
      )
        return err(
          DALErrors.dbQuery(
            'Invalid page cursor position',
            undefined,
            'invalid-query',
          ),
        );
      if (typeof value === 'boolean') {
        if (
          (term.direction === 'ASC' && !value) ||
          (term.direction === 'DESC' && value)
        ) {
          alternatives.push({
            filter: {
              $and: [
                ...prefix,
                { [term.field]: { operator: Operators.EQUAL, value: !value } },
              ],
            },
            orderBy: query.orderBy.slice(index),
          });
        }
      } else {
        alternatives.push({
          filter: {
            $and: [
              ...prefix,
              {
                [term.field]: {
                  operator:
                    term.direction === 'ASC'
                      ? Operators.GREATER_THAN
                      : Operators.LESS_THAN,
                  value,
                },
              },
            ],
          },
          orderBy: query.orderBy.slice(index),
        });
      }
      prefix.push({ [term.field]: { operator: Operators.EQUAL, value } });
    }
    if (alternatives.length === 0)
      return ok({ value: { items: [], nextCursor: undefined } });
    // Seek each disjoint lexicographic interval in order. An OR over the
    // intervals makes SQLite walk the preceding index prefix instead of seeking.
    selections = alternatives.reverse().map((alternative) => ({
      filter: {
        $and: [
          ...(query.filter === undefined ? [] : [query.filter]),
          ...(alternative.filter === undefined ? [] : [alternative.filter]),
        ],
      },
      orderBy: alternative.orderBy,
    }));
  }
  const items: TypedObjectBase[] = [];
  const warnings: DbWarning[] = [];
  for (const interval of selections) {
    const result = await find(logger, {
      ...selection,
      ...interval,
      limit: size - items.length,
    });
    if (result.isErr()) return err(result.error);
    items.push(...result.value.value);
    if (result.value.warnings) warnings.push(...result.value.warnings);
    if (items.length === size) break;
  }
  let nextCursor:
    PageCursor<TypedObjectBase, RuntimePageQuery['orderBy']> | undefined;
  const last = items.at(-1);
  if (items.length === size && last !== undefined) {
    const position: PageContinuation['position'] = [];
    for (const term of query.orderBy) {
      let value: unknown = last;
      for (const part of term.field.split('.')) {
        if (typeof value !== 'object' || value === null) {
          value = undefined;
          break;
        }
        value = Reflect.get(value, part);
      }
      if (
        typeof value !== 'string' &&
        typeof value !== 'boolean' &&
        (typeof value !== 'number' || !Number.isFinite(value))
      ) {
        return err(
          DALErrors.dbQuery(
            'Page order fields must contain present finite scalar values',
            undefined,
            'invalid-query',
          ),
        );
      }
      position.push(value);
    }
    // The owning producer has bound the position to the exact model/query/view identity.
    nextCursor = JSON.stringify({
      fingerprint,
      position,
    } satisfies PageContinuation) as PageCursor<
      TypedObjectBase,
      RuntimePageQuery['orderBy']
    >;
  }
  const [firstWarning, ...remainingWarnings] = warnings;
  return ok({
    value: { items, nextCursor },
    ...(firstWarning === undefined
      ? {}
      : { warnings: [firstWarning, ...remainingWarnings] as const }),
  });
}
