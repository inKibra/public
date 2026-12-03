import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import { defineError } from '@inkibra/error-base';
import { describe, expect, test } from 'bun:test';
import { stub } from '@inkibra/test-support';
import { StatusCode } from '../constants/status-code';
import { createAppRouteTree, type LoaderSchema, PARENT } from './app-routes';
import { loadMatchedBranches } from './runtime';
import { matchAppRoute } from './route-matcher';
import { SerializableResult } from './result';
const loaderFailure = defineError<
  'CONSTRUCT_CELL_TRANSPORT',
  { secret: string }
>('CONSTRUCT_CELL_TRANSPORT').message<'Construct cell transport failed'>();

const loaderSchema = stub<LoaderSchema<undefined, never>>()({
  used: {},
  unused: { response: true, error: true },
});

const RootPage = () => null;

describe('runtime loader failures', () => {
  test('exposes a canonical descriptor message without leaking descriptor data', async () => {
    const routes = createAppRouteTree({})
      .page({
        component: RootPage,
        loader: {
          schema: loaderSchema,
          load: async () => {
            throw loaderFailure.create('Construct cell transport failed', {
              secret: 'internal-transport-details',
            });
          },
        },
      })
      .outlets(() => ({}));
    const match = matchAppRoute(routes, new URL('https://example.com/'));

    const results = await loadMatchedBranches(match);

    const [loaderResult] = results;
    expect(loaderResult?.result).toEqual({
      type: 'Err',
      error: {
        type: 'RuntimeError',
        message: 'Construct cell transport failed',
      },
      statusCode: StatusCode.INTERNAL_SERVER_ERROR,
    });
    expect(JSON.stringify(loaderResult?.result)).not.toContain(
      'internal-transport-details',
    );
  });
});

describe('runtime loaders', () => {
  test('a [PARENT] replacement runs its loader, with its params', async () => {
    const Page = () => null;
    const idSchema = stub<LoaderSchema<string, never>>()({
      used: {},
      unused: { response: true, error: true },
    });
    const loaded: unknown[] = [];
    const routes = createAppRouteTree({})
      .page({ component: Page })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          routines: s
            .segment('routines')
            .page({ component: Page })
            .outlets((r) => ({
              [PARENT]: r.replacement((t) => ({
                ':id': t.leaf(':id', { schema: stringPathSchema }).page({
                  component: Page,
                  loader: {
                    schema: idSchema,
                    load: async (_api, input) => {
                      loaded.push(input.params);
                      return SerializableResult.toOk('loaded', StatusCode.OK);
                    },
                  },
                }),
              })),
            })),
        })),
      }));
    const match = matchAppRoute(
      routes,
      new URL('https://app.test/routines/r1'),
    );
    const results = await loadMatchedBranches(match);
    expect(loaded).toEqual([{ id: 'r1' }]);
    expect(results.map((result) => result.pattern)).toEqual(['/:id']);
  });
});
