/** `logic.bundle.js`, built from `logic.ts` (which the router's check holds to these). */
import type { StackApp } from '../../lib/stack-types';
import type { RouterHref } from '../../lib/router-href';

export type PageKey = 'shell' | 'home' | 'item' | 'parent' | 'child' | 'broken';
export declare const itemQuery: unknown;
export declare const saveItemMutation: unknown;
export declare const paths: {
  readonly home: {
    readonly makeLink: (params: object) => RouterHref;
    readonly item: { readonly makeLink: (params: object) => RouterHref };
    readonly broken: { readonly makeLink: (params: object) => RouterHref };
  };
  readonly parent: {
    readonly child: { readonly makeLink: (params: object) => RouterHref };
  };
};
export declare function pageKeyOf(component: unknown): PageKey | undefined;
export declare function createTestApp(options: {
  readonly path: string;
  readonly hasSkeleton: (page: PageKey) => boolean;
}): StackApp;
