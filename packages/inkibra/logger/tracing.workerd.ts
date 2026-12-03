/// <reference path="./cloudflare-tracing.d.ts" />
import { tracing } from 'cloudflare:workers';

export function trace<T>(name: string, operation: () => T): T {
  return tracing.enterSpan(name, operation);
}

export async function traceAsync<T>(
  name: string,
  operation: () => Promise<T>,
): Promise<T> {
  await new Promise<void>((resolve) => setTimeout(resolve, 1));
  return tracing.enterSpan(name, async (span) => {
    const startedAt = Date.now();
    try {
      return await operation();
    } finally {
      await new Promise<void>((resolve) => setTimeout(resolve, 1));
      span.setAttribute(
        'profiling.wall_ms_including_clock_yield',
        Date.now() - startedAt,
      );
    }
  });
}
