import {
  decodeSiteDriverArtifactSource,
  encodeSiteDriverArtifactSource,
} from './artifact-route';
const SITE_DRIVER_OG_PATH_PREFIX = '/.og/';

export function createSiteDriverOgImagePath(canonicalUrl: string): string {
  return `${SITE_DRIVER_OG_PATH_PREFIX}${encodeSiteDriverArtifactSource(canonicalUrl)}.png`;
}

export function createSiteDriverOgImageUrl(
  canonicalUrl: string,
  requestUrl: string | URL,
): string {
  return new URL(
    createSiteDriverOgImagePath(canonicalUrl),
    requestUrl,
  ).toString();
}

export function parseSiteDriverOgImagePath(
  pathname: string,
): { canonicalUrl: string } | undefined {
  if (
    !pathname.startsWith(SITE_DRIVER_OG_PATH_PREFIX) ||
    !pathname.endsWith('.png')
  ) {
    return undefined;
  }

  const encoded = pathname
    .slice(SITE_DRIVER_OG_PATH_PREFIX.length, -'.png'.length)
    .trim();
  if (!encoded) {
    return undefined;
  }

  try {
    return { canonicalUrl: decodeSiteDriverArtifactSource(encoded) };
  } catch {
    return undefined;
  }
}
