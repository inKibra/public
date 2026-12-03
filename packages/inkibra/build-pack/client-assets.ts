import type { ReactNode } from 'react';
import { createElement } from 'react';
import type { ClientBundleInfo } from './client-stub';

export type { ClientBundleInfo } from './client-stub';

/** Transform a client manifest into the stylesheet and entry script elements for a document head. */
export function getClientAssetTags(manifest: ClientBundleInfo): ReactNode[] {
  const tags: ReactNode[] = [];

  if (manifest.cssUrl) {
    tags.push(
      createElement('link', {
        key: 'css',
        rel: 'stylesheet',
        href: manifest.cssUrl,
      }),
    );
  }

  tags.push(
    createElement('script', {
      key: 'entry',
      type: 'module',
      src: manifest.entryUrl,
    }),
  );

  return tags;
}
