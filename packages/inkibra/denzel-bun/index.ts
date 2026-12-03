/**
 * @inkibra/denzel-bun
 *
 * Bun-native HTTP server for @inkibra/router with:
 * - HTTP context transport for router-owned codecs
 * - API route handlers with dependency injection
 * - EventStream handlers with generator pattern
 * - Redis-backed channel factory for multi-server event routing
 * - Bun.serve wrapper with URLPattern routing
 */

export * from './lib';
