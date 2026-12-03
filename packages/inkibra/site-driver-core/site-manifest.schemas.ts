// eslint-disable-next-line no-restricted-imports -- typia validators must be authored in schema files.
import typia from 'typia';
import type { SiteDriverSiteManifest } from './site-manifest';

export const validateSiteDriverSiteManifestWire =
  typia.createValidate<SiteDriverSiteManifest>();
