/**
 * @inkibra/router - React integration
 *
 * React components and hooks for routing.
 *
 * Page components receive everything via props from Router:
 * - loaderData, apiRoutes, eventStreams
 * - navigate, revalidate, checkpoint
 * - params, query, pendingTransition
 *
 * Only use hooks for special cases (e.g., useOutlet in layouts).
 */

export type {
  ApiExecutionResult,
  ClientApiExecutionResult,
  RouteCreatedContext,
} from './lib/api-route';
// ============================================================================
// App Route Definitions
// ============================================================================
export type {
  AnyAppRoute,
  ApplicationApiRouteImplementations,
  AppPathConfig,
  ClientApiRouteImplementations,
  GetOutletFn,
  OutletComponent,
  OutletProps,
  PendingTransitionWithoutSkeleton,
  PendingTransitionWithSkeleton,
  RouteContextNew,
  ServerApiRouteImplementations,
  VirtualOutletConfig,
  VirtualOutletMap,
} from './lib/app-route';
export { createAppPath, createAppRoute } from './lib/app-route';
// Runtime-neutral app-shell transport contracts.
export type {
  FinalCodecContext,
  InitialLoaderData,
} from './lib/app-shell-shared';
// ============================================================================
// Capability System
// ============================================================================
export type {
  CapabilityDefinition,
  CapabilityDefinitionMap,
  CapabilityImplementation,
  CapabilityImplementationMap,
  CapabilityNames,
  CapabilityParams,
  CapabilityReturn,
  CapabilitySlot,
  RequestedCapabilitiesMap,
} from './lib/capability';
export {
  createCapabilityDefinition,
  isCapabilityDefinition,
} from './lib/capability';
export type {
  CapabilityBoundaryProps,
  UseCapabilityImplementation,
} from './lib/capability-react';
export {
  CapabilityBoundary,
  createCapabilityImplementation,
  useCapabilityCallback,
  useCapabilityValue,
  useLayoutCapabilityValue,
} from './lib/capability-react';
// ============================================================================
// AwaitResult
// ============================================================================
export type {
  AwaitResultProps,
  QueryPhase,
  QueryState as AwaitQueryState,
} from './lib/await-result';
export { AwaitResult } from './lib/await-result';
// Canonical App Definition (Fluent Builder API)
export type {
  AppDefinition,
  PrepareConfigInput,
  PreparedAppConfig,
} from './lib/create-app';
export { createApp, prepare, restore } from './lib/create-app';
// ============================================================================
// Define App (Isomorphic Config)
// ============================================================================
export type {
  AppConfigSchema,
  AppConfigSchemaType,
  BaseAppConfigSchema,
  InferConfig,
  InferRoutes,
  LoaderDataMap,
} from './lib/create-app-shared';
export { defineAppSchema, getMetaProperties } from './lib/create-app-shared';
// ============================================================================
// Fetch Transport (Client-side)
// ============================================================================
export {
  createFetchTransport,
  createLocalStorageAdapter,
  createMemoryStorageAdapter,
  createSessionStorageAdapter,
  type FetchTransport,
  type FetchTransportConfig,
  type InitialStorageData,
  type StaleContextExchange,
  type StorageAdapter,
} from './lib/fetch-provider';
// ============================================================================
// Hydrate (Client-side)
// ============================================================================
// Hydrate (deprecated v1 removed)
// ============================================================================
// Location Sources
// ============================================================================
export type { LocationSource } from './lib/location-source';
export {
  buildCheckpointUrl,
  createHashSource,
  createSegmentSource,
  createVirtualSource,
} from './lib/location-source';
// ============================================================================
// Query & Mutation Hooks
// ============================================================================
export { useQuery, useQueryView } from './lib/query-runtime-react';
export {
  QueryClient,
  type QueryKey,
  type QueryObserver,
  type QueryOptions,
  type QueryState,
} from './lib/query-client';
// ============================================================================
// Result Types
// ============================================================================
export type { Result } from './lib/result';
export { Err, isErr, isOk, match, Ok } from './lib/result';
// ============================================================================
export type { RouterHref } from './lib/router-href';
export { appendRouterSearchParams } from './lib/router-href';
// Router - Main routing system
// ============================================================================
export {
  // Types
  type AllApiRoutesUnion,
  type ApiImplementations,
  type CheckpointFn,
  type CodecRegistry,
  type EventStreamImplementations,
  type ExtractAllApiRoutes,
  type ExtractAllContextCodecs,
  // Components
  Link,
  type LinkProps,
  type MergedApiRoutes,
  type MergedContextCodecs,
  type NavigateFn,
  type NavigateOptions,
  Outlet,
  type ReadContextFn,
  Redirect,
  type RedirectProps,
  type RequiredApiImplementations,
  type RequiredContext,
  type RequiredContextByScope,
  type RouteEntry,
  type RouteMatch,
  Router,
  type RouterConfig,
  RouterContext,
  type RouterContextValue,
  // Provider (used by runServerSideRender and hydrate)
  RouterProvider,
  type RouterProviderConfig,
  type RunServerLoadersConfig,
  // Server-side
  runServerLoaders,
  type ServerLoaderResults,
  // Hooks (for layouts and special cases only)
  useCurrentParams,
  useCurrentPath,
  useMountPath,
  useReenterCurrentRoute,
  resolveMountedRouterHref,
  useOutlet,
} from './lib/router';
// ============================================================================
// EventStream Hooks - For real-time in components
// ============================================================================
export {
  type AnyEventStreamHandler,
  type EventStreamArgsOption,
  type EventStreamCompletionReducerFn,
  type EventStreamError,
  type EventStreamEventHandlers,
  type EventStreamHandler,
  type EventStreamReducerAction,
  type EventStreamReducerConfig,
  type EventStreamReducerFn,
  type EventStreamStatus,
  type UseEventStreamOptions,
  type UseEventStreamReducerReturn,
  type UseEventStreamReturn,
  useEventStream,
  useEventStreamReducer,
} from './lib/use-event-stream-hooks';
export {
  type LiveReducer,
  type UseLiveOptions,
  type UseLiveReturn,
  useLive,
} from './lib/use-event-stream-hooks';
