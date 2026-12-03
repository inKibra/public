import {
  decodeSiteDriverArtifactSource,
  encodeSiteDriverArtifactSource,
} from './artifact-route';

const SITE_DRIVER_PDF_PATH_PREFIX = '/.pdf/';

export function createSiteDriverPdfPath(canonicalUrl: string): string {
  return `${SITE_DRIVER_PDF_PATH_PREFIX}${encodeSiteDriverArtifactSource(canonicalUrl)}.pdf`;
}

export function createSiteDriverPdfUrl(
  canonicalUrl: string,
  requestUrl: string | URL,
): string {
  return new URL(createSiteDriverPdfPath(canonicalUrl), requestUrl).toString();
}

export function parseSiteDriverPdfPath(
  pathname: string,
): { canonicalUrl: string } | undefined {
  if (
    !pathname.startsWith(SITE_DRIVER_PDF_PATH_PREFIX) ||
    !pathname.endsWith('.pdf')
  ) {
    return undefined;
  }

  const encoded = pathname
    .slice(SITE_DRIVER_PDF_PATH_PREFIX.length, -'.pdf'.length)
    .trim();
  if (!encoded) return undefined;

  try {
    return { canonicalUrl: decodeSiteDriverArtifactSource(encoded) };
  } catch {
    return undefined;
  }
}
