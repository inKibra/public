// Export new driver architecture
//
// IMPORTANT: This barrel must stay free of server-only transitive imports
// (postgres, drizzle-orm/bun-sql, Node built-ins) because client packages
// like ai-construct re-export from here and end up in browser builds.
//
// Server-only modules are available via direct deep imports:
//   '@inkibra/dal-connection/drivers/drizzle-driver'
//   '@inkibra/dal-connection/create-driver'
//   '@inkibra/dal-connection/service'

export * from './access';
export type { ModelPage, PageCursor, UntrustedPageCursor } from './pagination';
export * from './collection-builder';
export * from './declarations';
export * from './collections';
export * from './db-result';
export * from './driver';
export * from './error-codes';
export * from './model-upgrade';
export * from './read-only-source';
export * from './storage-maintenance';
export * from './storage-clock';
export * from './transaction-cycle';

export * from './transaction-runtime';
