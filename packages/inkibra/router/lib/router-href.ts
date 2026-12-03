declare const routerHrefBrand: unique symbol;

/** An internal application URL produced by a router path accessor. */
export type RouterHref = string & {
  readonly [routerHrefBrand]: 'RouterHref';
};

/** @internal Route builders are the only supported source of router hrefs. */
export function brandRouterHref(path: string): RouterHref {
  return path as RouterHref;
}

/** Add legacy, non-namespaced query parameters without losing route identity. */
export function appendRouterSearchParams(
  href: RouterHref,
  params: Readonly<Record<string, string>>,
): RouterHref {
  const search = new URLSearchParams(params).toString();
  if (!search) return href;
  return brandRouterHref(`${href}${href.includes('?') ? '&' : '?'}${search}`);
}

export function mergeRouterSearchParams(
  href: RouterHref,
  current: Readonly<Record<string, string>>,
  updates: Readonly<Record<string, string | null>> = {},
  clear = false,
): RouterHref {
  const destination = new URL(href, 'http://router.local');
  const params = clear ? new URLSearchParams() : new URLSearchParams(current);
  destination.searchParams.forEach((value, key) => {
    params.set(key, value);
  });
  for (const [key, value] of Object.entries(updates)) {
    if (value === null) {
      params.delete(key);
    } else {
      params.set(key, value);
    }
  }
  const search = params.toString();
  return brandRouterHref(
    `${destination.pathname}${search ? `?${search}` : ''}`,
  );
}

export function appendRouterFragment(
  href: RouterHref,
  fragment?: string,
): string {
  if (!fragment) return href;
  return `${href}#${encodeURIComponent(fragment)}`;
}
