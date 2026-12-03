import type { IValidation } from 'typia/lib/module';
import { createAppRouteTree, type RoutePageProps } from './app-routes';

const routes = createAppRouteTree({})
  .page({ component: () => null })
  .outlets((outlet) => ({
    main: outlet
      .outlet('main', {
        querySchema: {
          token: (): IValidation<string | undefined> => ({
            success: true,
            data: undefined,
          }),
        },
      })
      .segments((segment) => ({
        invitation: segment.leaf('invitation').page({ component: () => null }),
      })),
  }));

type Query = RoutePageProps<typeof routes.$pages.main.invitation>['query'];
const present: Query = { main: { token: 'invite-token' } };
const absent: Query = { main: { token: undefined } };
void present;
void absent;

const extraNamespace: Query = {
  main: { token: 'invite-token' },
  // @ts-expect-error only namespaces declared on this route are available
  other: {},
};
void extraNamespace;
const wrongValue: Query = {
  // @ts-expect-error query values retain their owning schema type
  main: { token: 123 },
};
void wrongValue;

// A schema-less outlet contributes no keys, so a nested outlet of the same
// name owns that namespace (route-matcher merges `{ [outlet]: validated }`).
const nested = createAppRouteTree({})
  .page({ component: () => null })
  .outlets((outlet) => ({
    main: outlet.outlet('main').segments((segment) => ({
      billing: segment
        .segment('billing')
        .page({ component: () => null })
        .outlets((billing) => ({
          main: billing
            .outlet('main', {
              querySchema: {
                couponId: (): IValidation<string | undefined> => ({
                  success: true,
                  data: undefined,
                }),
              },
            })
            .segments((child) => ({
              create: child.leaf('create').page({ component: () => null }),
            })),
        })),
    })),
  }));
type NestedQuery = RoutePageProps<
  typeof nested.$pages.main.billing.main.create
>['query'];
const coupon: NestedQuery = { main: { couponId: 'coupon-1' } };
const couponId: string | undefined = coupon.main.couponId;
void couponId;
// @ts-expect-error values are namespaced by outlet, never read at the top level
void coupon.couponId;
