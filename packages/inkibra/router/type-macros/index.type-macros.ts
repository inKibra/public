import typia from 'typia/lib/module';
import type { RouteSchemaContract } from '../lib/api-route';

type LoaderSchemaContract = {
  response: unknown;
  error: unknown;
};

type ContextSchemaContract = {
  data: unknown;
  warning: unknown;
  error: unknown;
};

type EventStreamSchemaContract = {
  pathParams: Record<string, unknown>;
  pathQuery: Record<string, unknown>;
  eventTypes: Record<string, unknown>;
  completionData: unknown;
  completionError: unknown;
};

type CapabilitySchemaContract = {
  request: unknown;
  response: unknown;
};

type AppSchemaContract = {
  config: unknown;
};

// Route and event-stream validators are built on their first call, not when
// the schema module loads: an app declares every route up front, but a session
// calls only some of them. In Native Shell's QuickJS this cuts the logic's cold
// load by about 45% (router/docs/native-shell-feasibility.md); validation is
// unchanged. Each macro defines its own `lazy` because macro bodies are
// inlined at call sites and must be self-contained.

export function defineRouteSchema<T extends RouteSchemaContract>() {
  const lazy = <TArgs extends unknown[], TResult>(
    make: () => (...args: TArgs) => TResult,
  ) => {
    let validate: ((...args: TArgs) => TResult) | undefined;
    return (...args: TArgs): TResult => {
      if (validate === undefined) validate = make();
      return validate(...args);
    };
  };
  return {
    pathParams: lazy(() => typia.createValidate<T['pathParams']>()),
    pathQuery: lazy(() => typia.createValidate<T['pathQuery']>()),
    body: lazy(() => typia.createValidate<T['body']>()),
    response: lazy(() => typia.createValidate<T['response']>()),
  };
}

export function defineLoaderSchema<T extends LoaderSchemaContract>() {
  return {
    response: typia.createValidate<T['response']>(),
    error: typia.createValidate<T['error']>(),
  };
}

export function defineContextSchema<T extends ContextSchemaContract>() {
  return {
    dataValidator: typia.createValidate<T['data']>(),
    // Mirrors the real defineContextSchema's own field construction
    // (router/lib/context-schema.ts:104-106) verbatim: the runtime
    // ContextSchema<TData, TWarning, TError> shape carries these three
    // phantom brand fields alongside dataValidator. This template forgot
    // them; pre-Phase-3 that was invisible because the old engine never
    // ran real diagnostics against macro-expanded content -- fixed at the
    // source now that the stricter engine correctly flags the mismatch.
    _dataType: undefined as unknown as T['data'],
    _warningType: undefined as unknown as T['warning'],
    _errorType: undefined as unknown as T['error'],
  };
}

export function definePathParamsSchema<TParam>() {
  return {
    param: typia.createValidate<TParam>(),
  };
}

export function defineEventStreamSchema<T extends EventStreamSchemaContract>() {
  const lazy = <TArgs extends unknown[], TResult>(
    make: () => (...args: TArgs) => TResult,
  ) => {
    let validate: ((...args: TArgs) => TResult) | undefined;
    return (...args: TArgs): TResult => {
      if (validate === undefined) validate = make();
      return validate(...args);
    };
  };
  return {
    pathParams: lazy(() => typia.createValidate<T['pathParams']>()),
    pathQuery: lazy(() => typia.createValidate<T['pathQuery']>()),
    eventTypes: lazy(() => typia.createValidate<Partial<T['eventTypes']>>()),
    completionData: lazy(() => typia.createValidate<T['completionData']>()),
    completionError: lazy(() => typia.createValidate<T['completionError']>()),
  };
}

export function defineCapabilitySchema<T extends CapabilitySchemaContract>() {
  return {
    request: typia.createValidate<T['request']>(),
    response: typia.createValidate<T['response']>(),
  };
}

export function defineAppSchema<T extends AppSchemaContract>() {
  return {
    config: typia.createValidate<T['config']>(),
  };
}
