import { describe, expect, test } from 'bun:test';
import type { IValidation } from 'typia/lib/module';
import { stringPathSchema } from '../__tests__/fixtures/path.schemas';
import {
  createPathTree,
  definePathParamsSchema,
  type PathTreeParams,
} from './app-route';
import { createAppRouteTree } from './app-routes';
import { createContextCodec } from './context-codec';
import { defineContextSchema } from './context-schema';
import {
  extractActiveOutletSchemas,
  filterQueryParamsForNavigation,
  getActiveOutletPaths,
  type MatchedBranch,
  matchAppRoute,
  matchesWholePath,
} from './route-matcher';
import { strategy } from './strategy';

const NoopComponent = () => null;
const NoopRef = strategy.sync(async () => ({
  default: NoopComponent,
}));

type BranchLike = { readonly kind: 'leaf' | 'segment' | 'deferred' };

function okValidation<T>(data: T): IValidation<T> {
  return { success: true, data };
}

const authCodec = createContextCodec({
  name: 'auth',
  scope: 'session',
  defaultValue: null as { subject: string } | null,
  schema: defineContextSchema<{ subject: string } | null>({
    dataValidator: () => okValidation(null),
  }),
});

function queryValue(input: unknown): IValidation<string> {
  if (typeof input === 'string') {
    return okValidation(input);
  }
  return { success: false, errors: [], data: input };
}

type ParsedMemberId = {
  readonly type: 'MemberId';
  readonly value: string;
};

function memberIdValidation(input: unknown): IValidation<ParsedMemberId> {
  if (typeof input === 'string' && input.startsWith('m_')) {
    return okValidation({ type: 'MemberId', value: input });
  }
  return { success: false, errors: [], data: input };
}

const memberIdSchema = definePathParamsSchema<ParsedMemberId>({
  param: memberIdValidation,
});

function getSegmentBranch<TBranch extends BranchLike | null | undefined>(
  branch: TBranch,
) {
  if (!branch || branch.kind !== 'segment') {
    throw new Error('Expected segment branch');
  }
  return branch;
}

function getLeafBranch<TBranch extends BranchLike | null | undefined>(
  branch: TBranch,
) {
  if (!branch || branch.kind !== 'leaf') {
    throw new Error('Expected leaf branch');
  }
  return branch;
}

function getDeferredBranch<TBranch extends BranchLike | null | undefined>(
  branch: TBranch,
) {
  if (!branch || branch.kind !== 'deferred') {
    throw new Error('Expected deferred branch');
  }
  return branch;
}

function getDeferredBranchFromOutlets(
  outlets: Readonly<Record<string | symbol, MatchedBranch | null>>,
) {
  for (const outletName of Object.keys(outlets)) {
    const branch = outlets[outletName];
    if (branch?.kind === 'deferred') return branch;
  }
  for (const outletName of Object.getOwnPropertySymbols(outlets)) {
    const branch = outlets[outletName];
    if (branch?.kind === 'deferred') return branch;
  }
  throw new Error('Expected deferred branch');
}

describe('matchAppRoute param inheritance', () => {
  test('inherits parent params into nested outlet leaf', () => {
    const routes = createAppRouteTree({})
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          personas: s
            .segment('personas')
            .page({ component: NoopRef })
            .outlets((o) => ({
              main: o.outlet('main').segments((s) => ({
                ':personaId': s
                  .segment(':personaId', { schema: stringPathSchema })
                  .page({ component: NoopRef })
                  .outlets((o) => ({
                    main: o.outlet('main').segments((s) => ({
                      studio: s.leaf('studio').page({ component: NoopRef }),
                    })),
                  })),
              })),
            })),
        })),
      }));

    const result = matchAppRoute(
      routes,
      new URL('https://example.com/personas/p123/studio'),
    );

    const personasBranch = getSegmentBranch(result.outlets.main ?? null);
    const personaBranch = getSegmentBranch(personasBranch.outlets.main ?? null);
    const studioBranch = getLeafBranch(personaBranch.outlets.main ?? null);

    expect(studioBranch.params.personaId).toBe('p123');
  });

  test('inherits all ancestor params into deeply nested leaf', () => {
    const routes = createAppRouteTree({})
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          orgs: s
            .segment('orgs')
            .page({ component: NoopRef })
            .outlets((o) => ({
              main: o.outlet('main').segments((s) => ({
                ':orgId': s
                  .segment(':orgId', { schema: stringPathSchema })
                  .page({ component: NoopRef })
                  .outlets((o) => ({
                    main: o.outlet('main').segments((s) => ({
                      personas: s
                        .segment('personas')
                        .page({ component: NoopRef })
                        .outlets((o) => ({
                          main: o.outlet('main').segments((s) => ({
                            ':personaId': s
                              .segment(':personaId', {
                                schema: stringPathSchema,
                              })
                              .page({ component: NoopRef })
                              .outlets((o) => ({
                                main: o.outlet('main').segments((s) => ({
                                  lab: s
                                    .leaf('lab')
                                    .page({ component: NoopRef }),
                                })),
                              })),
                          })),
                        })),
                    })),
                  })),
              })),
            })),
        })),
      }));

    const result = matchAppRoute(
      routes,
      new URL('https://example.com/orgs/o42/personas/p987/lab'),
    );

    const orgsBranch = getSegmentBranch(result.outlets.main ?? null);
    const orgBranch = getSegmentBranch(orgsBranch.outlets.main ?? null);
    const personasBranch = getSegmentBranch(orgBranch.outlets.main ?? null);
    const personaBranch = getSegmentBranch(personasBranch.outlets.main ?? null);
    const labBranch = getLeafBranch(personaBranch.outlets.main ?? null);

    expect(labBranch.params.orgId).toBe('o42');
    expect(labBranch.params.personaId).toBe('p987');
  });
});

describe('matchAppRoute segment parser params', () => {
  test('invalid dynamic segment schema returns no match', () => {
    const routes = createAppRouteTree({})
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          ':memberId': s.leaf(':memberId', { schema: memberIdSchema }).page({
            component: NoopRef,
          }),
        })),
      }));

    const result = matchAppRoute(
      routes,
      new URL('https://example.com/not-a-member'),
    );

    expect(result.outlets.main).toBeNull();
    expect(result.routeShape.executedPatterns).toEqual(['']);
  });

  test('segment schema success data replaces the wire param for descendants', () => {
    const routes = createAppRouteTree({})
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          ':memberId': s
            .segment(':memberId', { schema: memberIdSchema })
            .page({ component: NoopRef })
            .outlets((o) => ({
              details: o.outlet('details').segments((s) => ({
                profile: s.leaf('profile').page({ component: NoopRef }),
              })),
            })),
        })),
      }));

    const result = matchAppRoute(
      routes,
      new URL('https://example.com/m_123/profile'),
    );

    const memberBranch = getSegmentBranch(result.outlets.main ?? null);
    const profileBranch = getLeafBranch(memberBranch.outlets.details ?? null);
    const parsed = { type: 'MemberId', value: 'm_123' };

    expect(memberBranch.params.memberId).toEqual(parsed);
    expect(memberBranch.params.memberId).not.toBe('m_123');
    expect(profileBranch.params.memberId).toEqual(parsed);
  });

  test('schema-less dynamic segments keep the wire string value', () => {
    const routes = createAppRouteTree({})
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          ':memberId': s
            .segment(':memberId', { schema: stringPathSchema })
            .page({ component: NoopRef })
            .outlets((o) => ({
              details: o.outlet('details').segments((s) => ({
                profile: s.leaf('profile').page({ component: NoopRef }),
              })),
            })),
        })),
      }));

    const result = matchAppRoute(
      routes,
      new URL('https://example.com/m_123/profile'),
    );

    const memberBranch = getSegmentBranch(result.outlets.main ?? null);
    const profileBranch = getLeafBranch(memberBranch.outlets.details ?? null);

    expect(memberBranch.params.memberId).toBe('m_123');
    expect(typeof memberBranch.params.memberId).toBe('string');
    expect(profileBranch.params.memberId).toBe('m_123');
  });
});

describe('PathTree parser params', () => {
  test('invalid dynamic segment schema returns null', () => {
    const memberPath = createPathTree().addSegment(':memberId', {
      schema: memberIdSchema,
    });

    expect(memberPath.match('/not-a-member')).toBeNull();
  });

  test('segment schema success data is stored on the node params and match result', () => {
    const memberPath = createPathTree().addSegment(':memberId', {
      schema: memberIdSchema,
    });
    const match = memberPath.match('/m_123');
    if (!match) {
      throw new Error('Expected parsed member path to match');
    }

    type MemberPathParams = PathTreeParams<typeof memberPath>;
    const storedNodeParam: MemberPathParams['memberId'] = match.params.memberId;
    const parsedParam: ParsedMemberId = storedNodeParam;

    expect(parsedParam).toEqual({ type: 'MemberId', value: 'm_123' });
    expect(parsedParam).not.toBe('m_123');
  });

  test('schema-less dynamic segments keep the wire string value', () => {
    const rawPath = createPathTree().addSegment(':rawId');
    const match = rawPath.match('/m_123');
    if (!match) {
      throw new Error('Expected raw member path to match');
    }

    const rawId: string = match.params.rawId;

    expect(rawId).toBe('m_123');
    expect(typeof rawId).toBe('string');
  });
});

describe('matchAppRoute public metadata', () => {
  test('cascades explicit public state through root and segment ordinary descendants while private controls remain private', () => {
    const rootPublicRoutes = createAppRouteTree({ auth: authCodec })
      .public()
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          section: s
            .segment('section')
            .page({ component: NoopRef })
            .outlets((o) => ({
              detail: o.outlet('detail').segments((s) => ({
                child: s.leaf('child').page({ component: NoopRef }),
              })),
            })),
        })),
      }));

    const rootPublicMatch = matchAppRoute(
      rootPublicRoutes,
      new URL('https://example.com/section/child'),
    );
    const rootPublicSection = getSegmentBranch(
      rootPublicMatch.outlets.main ?? null,
    );
    const rootPublicChild = getLeafBranch(
      rootPublicSection.outlets.detail ?? null,
    );

    expect(rootPublicMatch.root?.public).toBe(true);
    expect(rootPublicSection.public).toBe(true);
    expect(rootPublicChild.public).toBe(true);
    expect(rootPublicMatch.routeShape).toMatchObject({
      publicPrefix: true,
      executedPatterns: ['', '/section', '/child'],
    });

    const segmentPublicRoutes = createAppRouteTree({ auth: authCodec })
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          shell: s
            .segment('shell')
            .public()
            .page({ component: NoopRef })
            .outlets((o) => ({
              child: o.outlet('child').segments((s) => ({
                pane: s.leaf('pane').page({ component: NoopRef }),
              })),
            })),
        })),
      }));

    const segmentPublicMatch = matchAppRoute(
      segmentPublicRoutes,
      new URL('https://example.com/shell/pane'),
    );
    const segmentPublicShell = getSegmentBranch(
      segmentPublicMatch.outlets.main ?? null,
    );
    const segmentPublicPane = getLeafBranch(
      segmentPublicShell.outlets.child ?? null,
    );

    expect(segmentPublicMatch.root?.public).toBe(false);
    expect(segmentPublicShell.public).toBe(true);
    expect(segmentPublicPane.public).toBe(true);
    expect(segmentPublicMatch.routeShape.publicPrefix).toBe(false);

    const privateRoutes = createAppRouteTree({ auth: authCodec })
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          private: s
            .segment('private')
            .page({ component: NoopRef })
            .outlets((o) => ({
              child: o.outlet('child').segments((s) => ({
                pane: s.leaf('pane').page({ component: NoopRef }),
              })),
            })),
        })),
      }));

    const privateMatch = matchAppRoute(
      privateRoutes,
      new URL('https://example.com/private/pane'),
    );
    const privateSegment = getSegmentBranch(privateMatch.outlets.main ?? null);
    const privatePane = getLeafBranch(privateSegment.outlets.child ?? null);

    expect(privateMatch.root?.public).toBe(false);
    expect(privateSegment.public).toBe(false);
    expect(privatePane.public).toBe(false);
    expect(privateMatch.routeShape.publicPrefix).toBe(false);
  });
});

describe('matchAppRoute deferred metadata', () => {
  function buildPublicDeferredRoutes() {
    return createAppRouteTree({ auth: authCodec })
      .public()
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          ':orgId': s
            .segment(':orgId', { schema: stringPathSchema })
            .page({ component: NoopRef })
            .outlets((o) => ({
              member: o
                .deferred('member', {
                  context: ['auth'] as const,
                  resolve: async () => {},
                })
                .segments((s) => ({
                  ':childId': s
                    .leaf(':childId', { schema: stringPathSchema })
                    .page({
                      component: NoopRef,
                    }),
                })),
            })),
        })),
      }));
  }

  test('exposes an unmatched deferred boundary on the matched parent URL', () => {
    const result = matchAppRoute(
      buildPublicDeferredRoutes(),
      new URL('https://example.com/o42'),
    );

    const orgBranch = getSegmentBranch(result.outlets.main ?? null);
    const deferredBranch = getDeferredBranch(orgBranch.outlets.member ?? null);

    expect(deferredBranch).toMatchObject({
      kind: 'deferred',
      outletName: 'member',
      outletPath: ['main', 'member'],
      pattern: '/:orgId',
      config: { selectedKeys: ['auth'] },
      public: true,
      childMatch: null,
    });
    expect(result.routeShape.deferredBoundaries).toEqual([
      {
        outletName: 'member',
        outletPath: ['main', 'member'],
        boundaryPattern: '/:orgId',
        selectedKeys: ['auth'],
        descendantPattern: null,
        source: 'executed-public-prefix',
      },
    ]);
    expect(result.routeShape.executedPatterns).toEqual([
      '',
      '/:orgId',
      '/:orgId',
    ]);
    expect(result.routeShape.publicPrefix).toBe(true);
  });

  test('matches a same-path deferred index leaf only when no child segments remain', () => {
    const routes = createAppRouteTree({ auth: authCodec })
      .public()
      .page({ component: NoopRef })
      .outlets((o) => ({
        main: o.outlet('main').segments((s) => ({
          ':orgId': s
            .segment(':orgId', { schema: stringPathSchema })
            .page({ component: NoopRef })
            .outlets((o) => ({
              member: o
                .deferred('member', {
                  context: ['auth'] as const,
                  resolve: async () => {},
                })
                .segments((s) => ({
                  '': s.leaf('').page({ component: NoopRef }),
                  child: s.leaf('child').page({ component: NoopRef }),
                })),
            })),
        })),
      }));

    const parentUrlMatch = matchAppRoute(
      routes,
      new URL('https://example.com/o42'),
    );
    const parentOrgBranch = getSegmentBranch(
      parentUrlMatch.outlets.main ?? null,
    );
    const parentDeferredBranch = getDeferredBranchFromOutlets(
      parentOrgBranch.outlets,
    );
    const indexBranch = getLeafBranch(parentDeferredBranch.childMatch);

    expect(parentDeferredBranch).toMatchObject({
      kind: 'deferred',
      outletName: 'member',
      outletPath: ['main', 'member'],
      pattern: '/:orgId',
      config: { selectedKeys: ['auth'] },
      public: true,
    });
    expect(indexBranch).toMatchObject({
      kind: 'leaf',
      outletPath: ['main', 'member'],
      params: { orgId: 'o42' },
      pattern: '',
      public: false,
    });
    expect(parentUrlMatch.routeShape).toMatchObject({
      publicPrefix: true,
      executedPatterns: ['', '/:orgId', '/:orgId'],
      deferredBoundaries: [
        {
          outletName: 'member',
          outletPath: ['main', 'member'],
          boundaryPattern: '/:orgId',
          selectedKeys: ['auth'],
          descendantPattern: '',
          source: 'executed-public-prefix',
        },
      ],
    });

    const extraSegmentMatch = matchAppRoute(
      routes,
      new URL('https://example.com/o42/extra'),
    );
    const extraOrgBranch = getSegmentBranch(
      extraSegmentMatch.outlets.main ?? null,
    );
    const extraDeferredBranch = getDeferredBranchFromOutlets(
      extraOrgBranch.outlets,
    );

    expect(extraDeferredBranch.childMatch).toBeNull();
    expect(extraSegmentMatch.routeShape.deferredBoundaries).toEqual([
      {
        outletName: 'member',
        outletPath: ['main', 'member'],
        boundaryPattern: '/:orgId',
        selectedKeys: ['auth'],
        descendantPattern: null,
        source: 'executed-public-prefix',
      },
    ]);

    const childUrlMatch = matchAppRoute(
      routes,
      new URL('https://example.com/o42/child'),
    );
    const childOrgBranch = getSegmentBranch(childUrlMatch.outlets.main ?? null);
    const childDeferredBranch = getDeferredBranchFromOutlets(
      childOrgBranch.outlets,
    );
    const childBranch = getLeafBranch(childDeferredBranch.childMatch);

    expect(childBranch).toMatchObject({
      kind: 'leaf',
      outletPath: ['main', 'member'],
      params: { orgId: 'o42' },
      pattern: '/child',
      public: false,
    });
    expect(childUrlMatch.routeShape.deferredBoundaries).toEqual([
      {
        outletName: 'member',
        outletPath: ['main', 'member'],
        boundaryPattern: '/:orgId',
        selectedKeys: ['auth'],
        descendantPattern: '/child',
        source: 'executed-public-prefix',
      },
    ]);
  });

  test('keeps a private child match behind the deferred boundary without executing its pattern', () => {
    const result = matchAppRoute(
      buildPublicDeferredRoutes(),
      new URL('https://example.com/o42/c17'),
    );

    const orgBranch = getSegmentBranch(result.outlets.main ?? null);
    const deferredBranch = getDeferredBranchFromOutlets(orgBranch.outlets);
    const childBranch = getLeafBranch(deferredBranch.childMatch);

    expect(childBranch.public).toBe(false);
    expect(childBranch.params).toEqual({ orgId: 'o42', childId: 'c17' });
    expect(childBranch.pattern).toBe('/:childId');
    expect(result.routeShape.executedPatterns).toEqual([
      '',
      '/:orgId',
      '/:orgId',
    ]);
    expect(result.routeShape.executedPatterns).not.toContain('/:childId');
    expect(result.routeShape.deferredBoundaries).toEqual([
      {
        outletName: 'member',
        outletPath: ['main', 'member'],
        boundaryPattern: '/:orgId',
        selectedKeys: ['auth'],
        descendantPattern: '/:childId',
        source: 'executed-public-prefix',
      },
    ]);
    expect(result.routeShape.publicPrefix).toBe(true);
  });

  test('keeps deferred child outlet query params active for navigation persistence', () => {
    const routes = createAppRouteTree({ auth: authCodec })
      .public()
      .page({ component: NoopRef })
      .outlets((o) => ({
        member: o
          .deferred('member', {
            context: ['auth'] as const,
            querySchema: { tab: queryValue },
            resolve: async () => {},
          })
          .segments((s) => ({
            profile: s
              .segment('profile')
              .page({ component: NoopRef })
              .outlets((o) => ({
                drawer: o
                  .outlet('drawer', { querySchema: { mode: queryValue } })
                  .segments((s) => ({
                    details: s.leaf('details').page({ component: NoopRef }),
                  })),
              })),
          })),
      }));

    const result = matchAppRoute(
      routes,
      new URL(
        'https://example.com/profile/details?member.tab=%22activity%22&member.drawer.mode=%22wide%22&other.value=%22drop%22',
      ),
    );

    expect([...getActiveOutletPaths(result)].sort()).toEqual([
      'member',
      'member.drawer',
    ]);
    expect(Object.keys(extractActiveOutletSchemas(result)).sort()).toEqual([
      'member',
      'member.drawer',
    ]);

    const persisted = filterQueryParamsForNavigation(
      new URLSearchParams(
        'member.tab=%22activity%22&member.drawer.mode=%22wide%22&other.value=%22drop%22&plain=value',
      ),
      getActiveOutletPaths(result),
    );

    expect([...persisted.entries()]).toEqual([
      ['member.tab', '"activity"'],
      ['member.drawer.mode', '"wide"'],
    ]);
  });
});

describe('matchesWholePath', () => {
  const tree = createAppRouteTree({})
    .page({ component: NoopRef })
    .outlets((root) => ({
      main: root.outlet('main').segments((segments) => ({
        '': segments.leaf('').page({ component: NoopRef }),
        pricing: segments.leaf('pricing').page({ component: NoopRef }),
        guides: segments
          .segment('guides')
          .page({ component: NoopRef })
          .outlets((outlets) => ({
            main: outlets.outlet('main').segments((guides) => ({
              '': guides.leaf('').page({ component: NoopRef }),
              ':slug': guides
                .leaf(':slug', { schema: stringPathSchema })
                .page({ component: NoopRef }),
            })),
          })),
      })),
    }));
  const whole = (path: string) => {
    const url = new URL(path, 'https://site.example');
    return matchesWholePath(matchAppRoute(tree, url), url);
  };

  test('a page that spends the whole path matches', () => {
    expect(whole('/')).toBe(true);
    expect(whole('/pricing')).toBe(true);
    expect(whole('/guides')).toBe(true);
    expect(whole('/guides/where-to-start')).toBe(true);
  });

  test('a leaf with path left over is not a page there', () => {
    expect(whole('/pricing/x')).toBe(false);
    expect(whole('/guides/where-to-start/x')).toBe(false);
    expect(whole('/nope')).toBe(false);
  });
});
