import { resolve, sep } from 'node:path';
import type {
  HostRouterRuntime,
  RuntimeAssetDescriptor,
} from '@inkibra/router-runtime';

async function serveAsset(
  request: Request,
  descriptor: RuntimeAssetDescriptor,
): Promise<Response> {
  const file = Bun.file(descriptor.sourcePath);
  if (!(await file.exists())) {
    console.error('[Router] Domain asset source file missing', {
      path: new URL(request.url).pathname,
      sourcePath: descriptor.sourcePath,
    });
    return new Response('Domain asset unavailable', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    });
  }
  return new Response(request.method === 'HEAD' ? null : file, {
    headers: { 'Content-Type': descriptor.contentType },
  });
}

async function servePublishedAsset(
  request: Request,
  published: { readonly mountPath: string; readonly localDir: string },
): Promise<Response | undefined> {
  const pathname = new URL(request.url).pathname;
  const relativePath =
    published.mountPath === ''
      ? pathname
      : pathname.slice(published.mountPath.length);
  const cleanRelativePath = relativePath.startsWith('/')
    ? relativePath.slice(1)
    : relativePath;
  const root = resolve(published.localDir);
  const filePath = resolve(root, cleanRelativePath);
  if (filePath !== root && !filePath.startsWith(`${root}${sep}`)) {
    return undefined;
  }

  const file = Bun.file(filePath);
  if (!(await file.exists())) return undefined;

  const isDevelopment = process.env.NODE_ENV !== 'production';
  const isJavaScript = filePath.endsWith('.js') || filePath.endsWith('.mjs');
  const cacheControl =
    isDevelopment && isJavaScript
      ? 'no-cache, no-store, must-revalidate'
      : 'public, max-age=31536000, immutable';
  return new Response(request.method === 'HEAD' ? null : file, {
    headers: {
      'Content-Type': file.type,
      'Cache-Control': cacheControl,
    },
  });
}

export const bunHostRouterRuntime: HostRouterRuntime = {
  serveAsset,
  servePublishedAsset,
};
