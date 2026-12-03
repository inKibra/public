import {
  getPublicPagePresentationFeeds,
  isPagePresentationData,
  type PagePresentationData,
  type PagePresentationRecord,
  type PagePresentationRecordMetadata,
} from '@inkibra/site-driver-core';

const PAGE_RECORD_PREFIX = 'presentation:';

export function getDiscoveryNamespace(
  env: Record<string, unknown>,
  bindingName: string,
): KVNamespace | undefined {
  const value = env[bindingName];
  if (
    !value ||
    typeof value !== 'object' ||
    !('get' in value) ||
    !('list' in value)
  ) {
    return undefined;
  }
  return value as KVNamespace;
}

export function shouldPersistPagePresentationRecord(
  presentation: PagePresentationData | undefined,
): boolean {
  if (!presentation) return false;
  return (
    presentation.sitemap?.include === true ||
    getPublicPagePresentationFeeds(presentation).length > 0 ||
    presentation.og?.hasTemplate === true
  );
}

export function createPagePresentationRecord(args: {
  host: string;
  path: string;
  canonicalUrl: string;
  deploymentId: string;
  presentation: PagePresentationData;
}): PagePresentationRecord {
  return {
    host: args.host,
    path: args.path,
    canonicalUrl: args.canonicalUrl,
    deploymentId: args.deploymentId,
    presentation: args.presentation,
  };
}

export function createPagePresentationRecordMetadata(
  record: PagePresentationRecord,
): PagePresentationRecordMetadata {
  return {
    deploymentId: record.deploymentId,
    sitemap: record.presentation.sitemap?.include === true,
    feedKeys: getPublicPagePresentationFeeds(record.presentation).map(
      (feed) => feed.key,
    ),
    lastModified: record.presentation.sitemap?.lastModified,
  };
}

function isPagePresentationRecord(
  value: unknown,
): value is PagePresentationRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.host === 'string' &&
    typeof record.path === 'string' &&
    typeof record.canonicalUrl === 'string' &&
    typeof record.deploymentId === 'string' &&
    isPagePresentationData(record.presentation)
  );
}

export async function getPagePresentationRecord(
  namespace: KVNamespace,
  host: string,
  path: string,
): Promise<PagePresentationRecord | undefined> {
  const value = await namespace.get(pageRecordKey(host, path));
  if (!value) return undefined;
  try {
    const parsed: unknown = JSON.parse(value);
    return isPagePresentationRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export async function putPagePresentationRecord(
  namespace: KVNamespace,
  record: PagePresentationRecord,
  /**
   * Optional expiration (seconds). Set on the shared PREVIEW worker so records
   * for torn-down ephemeral preview hosts expire rather than leak; left
   * undefined on prod so records stay durable.
   */
  expirationTtlSeconds?: number,
): Promise<void> {
  const metadata = createPagePresentationRecordMetadata(record);
  await namespace.put(
    pageRecordKey(record.host, record.path),
    JSON.stringify(record),
    expirationTtlSeconds && expirationTtlSeconds > 0
      ? { metadata, expirationTtl: expirationTtlSeconds }
      : { metadata },
  );
}

export async function deletePagePresentationRecord(
  namespace: KVNamespace,
  host: string,
  path: string,
): Promise<void> {
  await namespace.delete(pageRecordKey(host, path));
}

/** KV key enumerated with metadata for fast list-only scans. */
export type PagePresentationKeyEntry = {
  name: string;
  path: string;
  metadata?: PagePresentationRecordMetadata;
};

/** Reject malformed KV metadata before it can select artifact candidates. */
function isPagePresentationRecordMetadata(
  value: unknown,
): value is PagePresentationRecordMetadata {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const metadata = value as Record<string, unknown>;
  return (
    typeof metadata.deploymentId === 'string' &&
    typeof metadata.sitemap === 'boolean' &&
    Array.isArray(metadata.feedKeys) &&
    metadata.feedKeys.every((key) => typeof key === 'string') &&
    (metadata.lastModified === undefined ||
      typeof metadata.lastModified === 'string')
  );
}

/**
 * Enumerate presentation keys for a host. KV metadata is untrusted candidate
 * indexing data; malformed metadata is discarded before artifact filtering.
 */
export async function listPagePresentationKeys(
  namespace: KVNamespace,
  host: string,
): Promise<PagePresentationKeyEntry[]> {
  const prefix = pageRecordPrefix(host);
  const entries: PagePresentationKeyEntry[] = [];
  let cursor: string | undefined;
  do {
    const page = await namespace.list<unknown>({
      prefix,
      cursor,
    });
    for (const key of page.keys) {
      entries.push({
        name: key.name,
        path: key.name.slice(prefix.length),
        metadata: isPagePresentationRecordMetadata(key.metadata)
          ? key.metadata
          : undefined,
      });
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return entries;
}

function pageRecordPrefix(host: string): string {
  return `${PAGE_RECORD_PREFIX}${host}:`;
}

function pageRecordKey(host: string, path: string): string {
  return `${pageRecordPrefix(host)}${path}`;
}
