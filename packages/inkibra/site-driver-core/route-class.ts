export const SITE_DRIVER_ROUTE_CLASSES = [
  'public-static',
  'public-ssr',
  'private',
  'api-public-cache',
  'api-private',
  'metadata',
  'blob',
] as const;

export type SiteDriverRouteClass = (typeof SITE_DRIVER_ROUTE_CLASSES)[number];
