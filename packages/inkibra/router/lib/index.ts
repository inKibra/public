export type { Immutable } from '@inkibra/query-cache';
export { copyForEditing } from '@inkibra/query-cache';
/**
 * Core library exports: renderer-neutral, with no React at runtime.
 * React bindings (Router, Outlet, AwaitResult, useQuery, capability hooks,
 * event-stream hooks, app shell) are exported from '@inkibra/router/react'
 * and its client/server entries; scripts/check-runtime-boundaries.ts
 * enforces the split.
 */

// ============================================================================
// Filter expression vocabulary (re-exported from @inkibra/filters, the
// canonical implementation)
// ============================================================================
export type {
  FilterExpression,
  FilterFor,
  FilterOperator,
  Filters,
  QueryParams,
  SerializedQueryParams,
  SortDirection,
} from '@inkibra/filters';
export {
  fromURLSearchParams,
  matchesFilter,
  matchesFilters,
  Operators,
  parseFilter,
  parseQueryParams,
  serializeFilter,
  serializeQueryParams,
  toURLSearchParams,
} from '@inkibra/filters';
export type {
  RoutePolicyManifest,
  RoutePolicyManifestEntry,
  RoutePolicyRule,
} from '@inkibra/site-driver-core/artifacts';
export { routePolicyRulesFromManifest } from '@inkibra/site-driver-core/artifacts';
// ============================================================================
// API Route
// ============================================================================
export type {
  AnyApiRoute,
  AnyApiRouteSchema,
  AssertRouteCodecMap,
  AnyRouterRoute,
  ApiExecutionResult,
  ApiRouteConfig,
  ApiRouteHandlerFn,
  ApiRouteKind,
  ApiRouteSchema,
  ClientApiExecutionResult,
  CreatedApiRoute,
  FileInputDescription,
  HandlerArguments,
  HandlerResult,
  InferredRouteTypes,
  IsPublicApiRoute,
  MultipleFilesInput,
  PublicApiRouteBrand,
  PublicApiRouteConfig,
  PublicApiRouteMap,
  RouteContextCodecMap,
  RouteClientContextType,
  RouteContextErrors,
  RouteContextResultType,
  RouteContextType,
  RouteCreatedContext,
  RouteCreatesContextCodecMap,
  RouteHandlerArgs,
  RouteNamedTypes,
  RouteResponse,
  RouteSchemaContract,
  RouteTypes,
  SingleFileInput,
  TBaseResponse,
  ValidatedType,
} from './api-route';
export {
  ApiRoute,
  createAPIRoute,
  createPublicAPIRoute,
  defineRouteSchema,
  isApiRoute,
  isContextualApiRoute,
  isPublicApiRoute,
} from './api-route';
// ============================================================================
// API Route Handler
// ============================================================================
export type {
  AnyApiRouteHandler,
  ApiHandlerContext,
  ApiHandlerRoute,
  ApiRouteExecuteContext,
  ApiRouteRunExecuteContext,
  ApiRouteRunHandlerContext,
  ApiRouteHandler,
  ApiRouteHandlerConfig,
  ApiRouteHandlerContext,
  ApiRouteHandlerFunction,
  ApiRouteRunContext,
  ClientApiRouteHandler,
  ClientTransportFailure,
} from './api-route-handler';
export {
  buildApiRouteExecuteContext,
  clientTransportFailureMessage,
  createApiRouteHandler,
  createClientTransportFailure,
  isClientTransportFailure,
  splitRouteExecutionResult,
} from './api-route-handler';
// ============================================================================
// App Route
// ============================================================================
export type {
  AnyAppPath,
  AnyAppRoute,
  AnyLoaderSchema,
  AnyPathTreeNode,
  ApiRouteImplementations,
  ApiRouteMap,
  ApplicationApiRouteImplementations,
  AppPath,
  AppPathConfig,
  AppRouteCollection,
  AppRouteConfig,
  AppRouteOptions,
  ClientApiRouteImplementations,
  CombinedLoaderContext,
  EventStreamImplementations,
  EventStreamRouteMap,
  GetOutletFn,
  InheritedContextCodecsFromApiRoutes,
  IsomorphicLoaderFn,
  LoaderArgs,
  LoaderConfig,
  LoaderSchema,
  LoaderSchemaData,
  LoaderSchemaError,
  OutletComponent,
  OutletConfig,
  OutletDefinitionMap,
  OutletProps,
  PathCapabilities,
  PathParams,
  PathParamsSchema,
  PathQuery,
  PathTreeCapabilities,
  PathTreeConfig,
  PathTreeNode,
  PathTreeOutlets,
  PathTreeParams,
  PathTreeTargetOutlet,
  PathVirtualOutlets,
  PendingTransitionWithoutSkeleton,
  PendingTransitionWithSkeleton,
  ReactComponent,
  RouteAdditionalContextCodecs,
  RouteApiRoutes,
  RouteCapabilities,
  RouteContextFromCodecs,
  RouteContextNew,
  RouteEventStreams,
  RouteHasSkeleton,
  RouteLoaderData,
  RouteLoaderError,
  RouteLoaderResult,
  RouteLoaderSchema,
  RouteParams,
  RouteQueryParams,
  RouteVirtualOutlets,
  SegmentConfig,
  ServerApiRouteImplementations,
  UnwrappedContextData,
  VirtualOutletConfig,
  VirtualOutletMap,
} from './app-route';
export {
  createAppPath,
  createAppRoute,
  createPathTree,
  defineLoaderSchema,
  definePathParamsSchema,
  generateOutletId,
  matchRouteInCollection,
} from './app-route';
// ============================================================================
// App Routes (Fluent Builder API)
// ============================================================================
export type {
  AccCtx,
  ApiRoutesFromMatchableTree,
  ApiRoutesFromTree,
  AppRouteNode,
  DeferredOutletNode,
  EmptyCtx,
  EventStreamsFromTree,
  LeafNode,
  NavigateFn,
  OutletNode,
  OutletsMap,
  PageConfig,
  PageRef,
  PagesFromOutlets,
  PagesFromSegments,
  PathLeaf,
  PathSegment,
  QuerySchema,
  RoutePageProps,
  RoutePlaceholderComponent,
  RouteSkeletonProps,
  RoutePagePresentationBase,
  SegmentNode,
} from './app-routes';
export {
  collectTreeApiRoutes,
  createAppRouteTree,
  PARENT,
  parseNamespacedQuery,
  serializeNamespacedQuery,
} from './app-routes';
export { collectSyncChunkUrls } from './app-shell-preload';
export type {
  InitialLoaderData,
  StartupCapabilities,
} from './app-shell-shared';
export type { RouterHref } from './router-href';
export { appendRouterSearchParams } from './router-href';
// ============================================================================
// Capability System
// ============================================================================
export type {
  CapabilityConfig,
  CapabilityDefinition,
  CapabilityDefinitionMap,
  CapabilityImplementation,
  CapabilityImplementationMap,
  CapabilityNames,
  CapabilityParams,
  CapabilityReturn,
  CapabilitySchema,
  CapabilitySlot,
  CapabilitySlotMap,
  ClientCapabilityProviderFactories,
  ClientCapabilityProviderMap,
  RequestedCapabilitiesMap,
  Validator,
} from './capability';
export {
  CapabilityUnavailableError,
  createCapability,
  createCapabilityDefinition,
  createCapabilitySlot,
  createClientCapabilityProvider,
  createRuntimeCapabilitySlot,
  defineCapabilitySchema,
  isCapabilityDefinition,
  requireCapability,
} from './capability';
export type {
  CapabilityLintDiagnostic,
  CapabilityLintRule,
} from './capability-lint';
export { lintCapabilityUsage } from './capability-lint';
// ============================================================================
// Context Codec
// ============================================================================
export type {
  AnyContextCodec,
  AnyPlainContextCodec,
  AnySignedContextCodec,
  AssertValidCodecMap,
  ContextCodec,
  ContextCodecConfig,
  ContextCodecDataType,
  ContextCodecErrorType,
  ContextCodecMap,
  ContextCodecMapDataTypes,
  ContextTransportKeys,
  ContextCodecMapPlainNonResponseDataTypes,
  ContextCodecMapPlainNonResponseCodecs,
  ContextCodecMapErrorTypes,
  ContextCodecMapContextType,
  ContextCodecMapNonResponseDataTypes,
  ContextCodecMapResultTypes,
  ContextCodecMapWarningTypes,
  ContextCodecName,
  ContextCodecResult,
  ContextDecodeFailure,
  ContextDecodeWarning,
  ContextDecodeWarningsByCodec,
  ContextEnforceDecision,
  ContextEnforcer,
  ContextResult,
  ContextSecurityMode,
  ContextSigningRuntimeInput,
  PlainContextCodec,
  ReadContextFn,
  SignedContextCodec,
  ValidatedContextCodecMap,
} from './context-codec';
export {
  CONTEXT_DECODE_WARNINGS_SYMBOL,
  STALE_CONTEXT_HEADER,
  contextTransportKeys,
  forEachContextCodec,
  mapContextCodecValuesAsync,
  createContextCodec,
  enforce,
  resolveContextResult,
} from './context-codec';
// ============================================================================
// Context Schema
// ============================================================================
export type {
  ContextSchema,
  ContextSchemaDataType,
  ContextSchemaErrorType,
  ContextSchemaWarningType,
} from './context-schema';
export { defineContextSchema } from './context-schema';
export type {
  AppDefinition,
  PrepareConfigInput,
  PreparedAppConfig,
} from './create-app';
export { createApp, prepare, restore } from './create-app';
// ============================================================================
// Define App (Canonical - Fluent Builder)
// ============================================================================
export type {
  AppConfigSchema,
  AppConfigSchemaType,
  BaseAppConfigSchema,
  InferConfig,
  InferRoutes,
  LoaderDataMap,
} from './create-app-shared';
export {
  defineAppSchema,
  getMetaProperties,
  readMountPathMeta,
} from './create-app-shared';
export type {
  AnyMutation,
  Mutation,
  MutationArgs,
  MutationApiRoutes,
  MutationContext,
  MutationDefinition,
  MutationMapping,
  MutationResult,
  OptimisticRead,
  OptimisticUpdate,
  OptimisticUpdateFn,
  OptimisticUpdatesFn,
} from './create-mutation';
export { createMutation, optimisticUpdate } from './create-mutation';
// ============================================================================
// Query System
// ============================================================================
export type {
  AnyQuery,
  ListSelection,
  Query,
  QueryApiRoutes,
  QueryArgs,
  QueryConfig,
  QueryContext,
  QueryDefinition,
  QueryResult,
  RouteMapping,
  Selection,
  SingleSelection,
} from './create-query';
export { createQuery } from './create-query';
// ============================================================================
// EventStream Bus (NEW - Client-side)
// ============================================================================
export type {
  BusCompletionData,
  BusCompletionError,
  BusEvents,
  CompletionHandler,
  EventHandler,
  EventStreamBus,
  EventStreamBusManager,
  EventStreamBusStatus,
} from './event-stream-bus';
export {
  createEventStreamBus,
  createEventStreamBusManager,
} from './event-stream-bus';
// ============================================================================
// EventStream Channel (NEW)
// ============================================================================
export type {
  ChannelCompletion,
  ChannelCompletionType,
  ChannelEvent,
  ChannelEvents,
  ChannelMessage,
  EventStreamChannel,
  EventStreamChannelFactory,
  EventStreamChannelWireMessage,
  EventStreamRouteChannel,
} from './event-stream-channel';
export {
  createInMemoryChannelFactory,
  stableStringify,
} from './event-stream-channel';
// ============================================================================
// EventStream Handler (NEW)
// ============================================================================
export type {
  AnyEventStreamHandler,
  EventStreamExecuteContext,
  EventStreamHandler,
  EventStreamHandlerConfig,
  EventStreamHandlerContext,
  EventStreamHandlerFunction,
  EventStreamRunContext,
  HandlerContext,
  HandlerRoute,
} from './event-stream-handler';
export { createEventStreamHandler } from './event-stream-handler';
// ============================================================================
// EventStream Route
// ============================================================================
export type {
  AnyEventStreamRoute,
  AnyEventStreamRouteSchema,
  AnyRouteWithEventStreams,
  CreatedEventStreamRoute,
  EventStreamCompletion,
  EventStreamHandlerArguments,
  EventStreamHandlerGeneratorFunction,
  EventStreamParsedEvent,
  EventStreamRouteArgs,
  EventStreamRouteCompletion,
  EventStreamRouteConfig,
  EventStreamRouteEventTypes,
  EventStreamRouteKind,
  EventStreamRouteNamedTypes,
  EventStreamRouteSchema,
  EventStreamRouteTypes,
  EventStreamYieldedEvent,
  InferredEventStreamRouteTypes,
} from './event-stream-route';
export {
  createEventStreamRoute,
  defineEventStreamSchema,
  EventStreamRoute,
  isEventStreamRoute,
  validateEventStreamRouteEvent,
} from './event-stream-route';
// ============================================================================
// Fetch Provider
// ============================================================================
export type {
  FetchProviderConfig,
  FetchTransport,
  FetchTransportConfig,
  InitialStorageData,
  StaleContextExchange,
  StorageAdapter,
} from './fetch-provider';
export {
  createContextStorageKey,
  createFetchTransport,
  createLocalStorageAdapter,
  createMemoryStorageAdapter,
  createSessionStorageAdapter,
  FetchProvider,
  implementApiRoutes,
  implementEventStreamRoutes,
} from './fetch-provider';
// ============================================================================
// Location Sources
// ============================================================================
export type { LocationSource } from './location-source';
export {
  buildCheckpointUrl,
  createSegmentSource,
  createVirtualSource,
} from './location-source';
export { PublicSsrExecutionError } from './public-route-runtime';
export { buildQueryKey, QueryClient } from './query-client';
export type { QueryClientSnapshot } from './query-client';
// ============================================================================
// Query Runtime
// ============================================================================
export type {
  ApiImplementationsMap,
  AvailableRoutesFromImplementations,
  BoundMutation,
  MutationBindOptions,
  MutationFn,
  MutationRunOptions,
  QueryResultTuple,
  QueryRuntime,
  QueryRuntimeContext,
  RunQueryFn,
  RunQueryOptions,
  SkipQuery,
  WithQueryRuntime,
} from './query-runtime';
export {
  cachedReads,
  createQueryRuntime,
  pageQueryRuntime,
  QUERY_RUNTIME,
  skipQuery,
} from './query-runtime';
export type {
  QueryView,
  QueryViewAnswers,
  QueryViewRead,
  QueryViewResult,
} from './query-view';
export { defineQueryView, observeQueryView, viewRead } from './query-view';
// ============================================================================
// Result Types
// ============================================================================
export type {
  Err as ErrType,
  Ok as OkType,
  Result as ResultType,
  SerializableErrResult,
  SerializableOkResult,
  SerializableResult as SerializableResultType,
} from './result';
export {
  andThen,
  Err,
  isErr,
  isOk,
  isSerializableResultErr,
  isSerializableResultOk,
  map,
  mapErr,
  match,
  Ok,
  Result,
  SerializableResult,
  unwrap,
  unwrapErr,
  unwrapOr,
} from './result';
export type { MatchedDeferred, MatchRouteShape } from './route-matcher';
export type {
  ApiOriginRoutePolicy,
  ApiOriginRoutePolicyInput,
  RoutePolicyInspectionMetadata,
  SsrOriginRoutePolicy,
  SsrOriginRoutePolicyInput,
} from './route-policy';
export {
  deriveApiOriginRoutePolicy,
  deriveSsrOriginRoutePolicy,
} from './route-policy';
export type {
  AssertNoDuplicateApiRoutes,
  CreateRoutePolicyManifestInput,
  DuplicateApiRouteSignatures,
  MapRouteSignatures,
  RoutePolicyApiRouteMap,
  RoutePolicyApp,
  RoutePolicyEventStreamRouteMap,
  RouteSignatureOf,
} from './route-policy-manifest';
export {
  collectApiRoutePolicyEntries,
  collectAppRoutePolicyEntries,
  createRoutePolicyManifest,
  mergeApiRouteMaps,
} from './route-policy-manifest';
// ============================================================================
// Storage Driver
// ============================================================================
export type { StorageDriver } from './storage-driver';
export {
  createInMemoryStorageDriver,
  webStorageDriver,
} from './storage-driver';
// ============================================================================
// Strategy (Component Loading Strategies)
// ============================================================================
export type {
  LazyComponentRef,
  RouteComponent,
  StaticComponentRef,
  StrategyComponentRef,
  StrategyPresentationModule,
  SyncComponentRef,
} from './strategy';
export {
  // HMR utilities
  clearAllCaches,
  getImportPath,
  getPreloadedComponent,
  getRegisteredPaths,
  invalidateByPath,
  isLazyComponent,
  isPlainComponent,
  isStaticComponent,
  isStrategyComponent,
  isSyncStrategyComponent,
  LAZY_SYMBOL,
  preloadComponent,
  resolveComponent,
  STATIC_SYMBOL,
  SYNC_SYMBOL,
  strategy,
} from './strategy';
// ============================================================================
// Transport Layer
// ============================================================================
export type {
  NetworkError,
  ParseError,
  ServerError,
  StorageScope,
  TimeoutError,
  TransportCallbacks,
  TransportLevelError,
  ValidationError,
} from './transport';
export { TransportError } from './transport';
