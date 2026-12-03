import type { RuntimeLogger } from './lib/logger';

export type BackendHandlerRunContext = {
  logger?: RuntimeLogger;
  requestId?: string;
  traceId?: string;
  hostname?: string;
  referrer?: string;
  clientMeta?: unknown;
};
