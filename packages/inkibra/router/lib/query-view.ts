/**
 * A page's view over several reads, each its own query (one route each),
 * run side by side and combined only in the view: no query reads more than
 * one route, and each read shares its cache entry with every other surface
 * that runs the same query. The view sees each read's answer once all are
 * in; a mutation that touches any of them reads that one again.
 *
 * Defined beside the app's logic (`defineQueryView`, `viewRead`); a page
 * observes one through its renderer (`queryView` in `@inkibra/router/nsh`).
 */
import { type Immutable, immutable } from '@inkibra/query-cache';
import type { ApiRouteMap } from './app-route';
import type { Query } from './create-query';
import {
  observeQuery,
  type QueryObservation,
  type QueryObserver,
} from './query-observer';
import type {
  ApiImplementationsMap,
  QUERY_RUNTIME,
  RunQueryOptions,
  WithQueryRuntime,
} from './query-runtime';

/** One read of a view: a query and its arguments. */
export type QueryViewRead<TResult> = {
  readonly query: unknown;
  readonly args: unknown;
  readonly options?: RunQueryOptions;
  /** The read's answer type (never set: `viewRead` ties it to the query's). */
  readonly answer?: TResult;
};

/** A read of a view, its arguments checked against its query's. */
export function viewRead<TArgs, TResult, TCtx, TRoutes extends ApiRouteMap>(
  query: Query<TArgs, TResult, TCtx, TRoutes>,
  args: TArgs,
  options?: RunQueryOptions,
): QueryViewRead<TResult> {
  return { query, args, ...(options ? { options } : {}) };
}

export type QueryView<TArgs, TView> = {
  readonly reads: (
    args: TArgs,
  ) => Readonly<Record<string, QueryViewRead<unknown>>>;
  /** The view from the answers, and the arguments its reads were made with. */
  readonly view: (
    answers: Readonly<Record<string, unknown>>,
    args: TArgs,
  ) => TView;
};

/** Each read's answer, by the name the view gave it. */
export type QueryViewAnswers<
  TReads extends Readonly<Record<string, QueryViewRead<unknown>>>,
> = {
  readonly [K in keyof TReads]: TReads[K] extends QueryViewRead<infer R>
    ? R
    : never;
};

export function defineQueryView<
  TArgs,
  TReads extends Readonly<Record<string, QueryViewRead<unknown>>>,
  TView,
>(definition: {
  readonly reads: (args: TArgs) => TReads;
  /** Arguments that shape only the view (a reader's units) need no read. */
  readonly view: (answers: QueryViewAnswers<TReads>, args: TArgs) => TView;
}): QueryView<TArgs, TView> {
  return {
    reads: definition.reads,
    // The renderer hands the answers back by the names `reads` gave.
    view: (answers, args) =>
      definition.view(answers as QueryViewAnswers<TReads>, args),
  };
}

/**
 * A query view observed without a renderer, as `observeQuery` observes a
 * query: each read observed side by side through the page's query runtime;
 * the view's value once every read has one; the read's promise the same
 * until one of its reads starts again.
 */
export function observeQueryView<TArgs, TView>(
  ctx: Pick<
    WithQueryRuntime<unknown, ApiImplementationsMap>,
    typeof QUERY_RUNTIME
  >,
  view: QueryView<TArgs, TView>,
  args: TArgs,
): QueryObserver<TView> {
  const parts = Object.entries(view.reads(args)).map(
    ([name, part]) => [name, observeViewRead(ctx, part)] as const,
  );
  const combine = (answers: readonly unknown[]): Immutable<TView> =>
    immutable(
      view.view(
        Object.fromEntries(
          parts.map(([name], index) => [name, answers[index]]),
        ),
        args,
      ),
    );
  let promises: readonly Promise<unknown>[] = [];
  let promise: Promise<Immutable<TView>> = new Promise(() => {});
  const observe = (): QueryObservation<TView> => {
    const now = parts.map(([, observer]) => observer.current());
    const next = now.map((observation) => observation.promise);
    if (
      next.length !== promises.length ||
      next.some((each, index) => each !== promises[index])
    ) {
      promises = next;
      promise = Promise.all(next).then(combine);
      void promise.catch(() => undefined);
    }
    const values = now.map((observation) => observation.value);
    return {
      promise,
      value: values.some((value) => value === undefined)
        ? undefined
        : combine(values),
      optimistic: now.some((observation) => observation.optimistic),
    };
  };
  let observation = observe();
  const listeners = new Set<() => void>();
  const unsubscribes = parts.map(([, observer]) =>
    observer.subscribe(() => {
      observation = observe();
      for (const listener of listeners) listener();
    }),
  );
  return {
    current: () => observation,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    refetch: () =>
      Promise.all(parts.map(([, observer]) => observer.refetch())).then(
        combine,
      ),
    dispose: () => {
      for (const unsubscribe of unsubscribes) unsubscribe();
      for (const [, observer] of parts) observer.dispose();
      listeners.clear();
    },
  };
}

/** One read of a view, observed (its query and arguments checked by `viewRead`). */
function observeViewRead(
  ctx: Pick<
    WithQueryRuntime<unknown, ApiImplementationsMap>,
    typeof QUERY_RUNTIME
  >,
  part: QueryViewRead<unknown>,
): QueryObserver<unknown> {
  const observe = observeQuery as (
    ctx: Pick<
      WithQueryRuntime<unknown, ApiImplementationsMap>,
      typeof QUERY_RUNTIME
    >,
    query: unknown,
    args: unknown,
    options?: RunQueryOptions,
  ) => QueryObserver<unknown>;
  return observe(ctx, part.query, part.args, part.options);
}

/** What a query view gives its page (`useQueryView`'s value). */
export type QueryViewResult<V> =
  V extends QueryView<never, infer TView> ? Immutable<TView> : never;
