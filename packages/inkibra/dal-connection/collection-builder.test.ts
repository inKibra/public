import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  test,
} from 'bun:test';
import { Miniflare } from 'miniflare';
import { loadSchemasPlugin } from '@inkibra/build-pack/plugins/load-schemas-plugin';
import { externalizeWorkerdNodeCompatPlugin } from '@inkibra/build-pack';
import { PGlite } from '@electric-sql/pglite';
import { Operators } from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { sql } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
  type ModelHandleOf,
  type BoundCollectionOf,
  type ModelQueryOf,
  type CheckedModelQueryOf,
} from './collection-builder';
import { Index, Key } from './declarations';
import type { DalWriteInput } from './access';
import { isPost, isPostV1, isComment } from './collection-builder.test.schemas';
import type { DbResult } from './db-result';
import type { Transaction, Driver, Cas, DalFilter } from './driver';
import { exerciseOwnerReads } from './__tests__/owner-read-contract';

function unwrapOk<T, E>(result: DbResult<T, E>): T {
  if (result.isErr()) {
    throw result.error;
  }
  return result.value.value;
}

// ============================================================================
// Test Model Types
// ============================================================================

export interface Post extends ModelBase {
  id: string;
  type: 'POST';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  postId: string;
  authorId: string;
  status: 'draft' | 'published';
  title: string;
  tags: string[];
  providerIds?: { checkoutId?: string; sequence?: number };
}

export interface Comment extends ModelBase {
  id: string;
  type: 'COMMENT';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  parentPostId: string;
  authorId: string;
  content: string;
}
interface SequencePost extends ModelBase {
  id: string;
  type: 'SEQUENCE_POST';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  seq: number;
}

const isSequencePost = discriminatorByType<SequencePost>('SEQUENCE_POST');

// PostV1 for migration testing (missing 'status' field)
export interface PostV1 extends ModelBase {
  id: string;
  type: 'POST';
  version: 1;
  created: string;
  modified: string;
  deleted?: string;
  postId: string;
  authorId: string;
  title: string;
  tags: string[];
}

// Discriminated union sharing one `type`, used to pin DalWriteInput's
// distributive behavior (R1): `Omit` over a union collapses to common
// keys, so a non-distributive write-input type would silently drop
// `onlyOnA`/`onlyOnB`.
interface UnionRowA extends ModelBase {
  id: string;
  type: 'UNION_ROW';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  kind: 'a';
  onlyOnA: string;
}

interface UnionRowB extends ModelBase {
  id: string;
  type: 'UNION_ROW';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  kind: 'b';
  onlyOnB: number;
}

type UnionRow = UnionRowA | UnionRowB;

// ============================================================================
// Type Tests (compile-time verification)
// ============================================================================

// Compile-only migration of the declaration, operand, and binding proofs.
async function proveCollectionContracts(
  driver: Driver,
  tx: Transaction,
  logger: Logger,
  chooseAuthor: boolean,
) {
  const social = defineCollection('social_types')
    .addPartition('post_partition', { key: [Key.text()] })
    .addPartition('user_partition', { key: [Key.text()] })
    .addModel('POST', {
      version: 2,
      indexes: {
        byAuthor: Index.value({ fields: ['authorId'] }),
        byAuthorStatus: Index.value({ fields: ['authorId', 'status'] }),
        byStatus: Index.value({ fields: ['status'] }),
        byCheckout: Index.value({ fields: ['providerIds.checkoutId'] }),
        byTags: Index.array({ fields: ['tags'] }),
      },
      partitions: { post_partition: ['postId'], user_partition: ['authorId'] },
      discriminator: isPost,
    })
    .addModel('COMMENT', {
      version: 1,
      indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
      partitions: { post_partition: ['parentPostId'], user_partition: null },
      discriminator: isComment,
    })
    .build();
  const models = social.bind(driver).models;
  void models.POST.getForOwner(logger, 'post', {
    field: 'authorId',
    value: 'author',
  });
  void models.POST.getForOwner(logger, 'post', {
    field: 'authorId',
    // @ts-expect-error Owner values retain the selected field type.
    value: 42,
  });
  void models.POST.getForOwner(logger, 'post', {
    // @ts-expect-error Arbitrary field names cannot become owner selectors.
    field: 'missingOwner',
    value: 'author',
  });
  void models.POST.getForOwner(logger, 'post', {
    // @ts-expect-error Arrays cannot become owner identities.
    field: 'tags',
    value: 'author',
  });
  // @ts-expect-error Literal field values cannot widen to arbitrary strings.
  void models.POST.getForOwner(logger, 'post', {
    field: 'status',
    value: 'invalid',
  });
  const measurements = defineCollection('numeric_aggregate_types')
    .addModel('SEQUENCE_POST', {
      version: 1,
      indexes: { bySequence: Index.value({ fields: ['seq'] }) },
      discriminator: isSequencePost,
    })
    .build()
    .bind(driver).models.SEQUENCE_POST;
  const quartiles = await measurements.quartiles(logger, { field: 'seq' });
  if (quartiles.isOk() && quartiles.value.value !== null) {
    const median: number = quartiles.value.value.median;
    void median;
  }
  void measurements.find(logger, { seededOrder: { seed: 'room' }, limit: 5 });
  // @ts-expect-error Seeded ordering cannot silently override a field ordering.
  void measurements.find(logger, {
    seededOrder: { seed: 'room' },
    orderBy: { field: 'seq', direction: 'ASC' },
  });
  void models.POST.quartiles(logger, {
    // @ts-expect-error A string index cannot supply numeric quartiles.
    field: 'authorId',
  });
  void models.POST.find(logger, {
    distinctBy: {
      field: 'authorId',
      within: { status: { operator: Operators.EQUAL, value: 'published' } },
    },
  });
  void models.POST.find(logger, {
    // @ts-expect-error Representative selection requires a declared scalar field.
    distinctBy: { field: 'title' },
  });
  void models.POST.find(logger, {
    // @ts-expect-error Array membership does not declare scalar representative selection.
    distinctBy: { field: 'tags' },
  });
  void models.POST.find(logger, {
    distinctBy: {
      field: 'authorId',
      // @ts-expect-error The representative population preserves operand types.
      within: { status: { operator: Operators.EQUAL, value: 'invalid' } },
    },
  });
  function selectPosts<const Q extends ModelQueryOf<typeof social, 'POST'>>(
    query: CheckedModelQueryOf<typeof social, 'POST', Q>,
  ) {
    return models.POST.find<Q>(logger, query);
  }
  const independent = defineCollection('independent_access_paths')
    .addModel('POST', {
      version: 2,
      indexes: {
        author: Index.value({ fields: ['authorId'] }),
        status: Index.value({ fields: ['status'] }),
      },
      discriminator: isPost,
    })
    .build()
    .bind(driver).models.POST;
  const selectedAndOrdered = {
    filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
    orderBy: { field: 'status', direction: 'ASC' },
  } as const;
  // @ts-expect-error Separate indexes cannot prove combined selection and order, including through a variable.
  void independent.find(logger, selectedAndOrdered);
  const authorFilter = {
    authorId: { operator: Operators.EQUAL, value: 'user_1' },
  } as const;
  void independent.find(logger, {
    filter: authorFilter,
    refine: { status: { operator: Operators.EQUAL, value: 'published' } },
    orderBy: { field: 'authorId', direction: 'ASC' },
  });
  const refinedCount = await independent.count(logger, {
    filter: authorFilter,
    refine: { status: { operator: Operators.NOT_EQUAL, value: 'draft' } },
  });
  if (refinedCount.isOk()) {
    const count: number = refinedCount.value.value;
    void count;
  }
  void independent.find(logger, {
    distinctBy: {
      field: 'authorId',
      within: { status: { operator: Operators.EQUAL, value: 'published' } },
      refine: { authorId: { operator: Operators.NOT_EQUAL, value: 'other' } },
    },
  });
  // @ts-expect-error A refinement needs a narrowing filter.
  void independent.find(logger, {
    refine: { status: { operator: Operators.EQUAL, value: 'published' } },
  });
  const optionalRefine = chooseAuthor
    ? ({ status: { operator: Operators.EQUAL, value: 'published' } } as const)
    : undefined;
  void independent.find(logger, {
    filter: authorFilter,
    refine: optionalRefine,
  });
  const optionalFilter = chooseAuthor ? authorFilter : undefined;
  // @ts-expect-error An optional filter cannot narrow a refinement.
  void independent.find(logger, {
    filter: optionalFilter,
    refine: optionalRefine,
  });
  // @ts-expect-error Exclusion alone selects no access path to refine.
  void independent.find(logger, {
    filter: { authorId: { operator: Operators.NOT_EQUAL, value: 'user_1' } },
    refine: { status: { operator: Operators.EQUAL, value: 'published' } },
  });
  // @ts-expect-error Every OR alternative must narrow before refinement.
  void independent.find(logger, {
    filter: { $or: [authorFilter, {}] },
    refine: { status: { operator: Operators.EQUAL, value: 'published' } },
  });
  void independent.find(logger, {
    filter: authorFilter,
    // @ts-expect-error Refinement does not permit undeclared fields.
    refine: { title: { operator: Operators.EQUAL, value: 'hidden' } },
  });
  void independent.find(logger, {
    filter: authorFilter,
    // @ts-expect-error Refinement preserves canonical operand types.
    refine: { status: { operator: Operators.EQUAL, value: 'invalid-status' } },
  });
  // @ts-expect-error Ordering is proven by the filter, never by a refinement.
  void independent.find(logger, {
    filter: authorFilter,
    refine: { status: { operator: Operators.EQUAL, value: 'published' } },
    orderBy: { field: 'status', direction: 'ASC' },
  });
  const merged = defineCollection('ordered_merge_types')
    .addModel('POST', {
      version: 2,
      indexes: {
        byAuthorCreated: Index.value({ fields: ['authorId', 'created', 'id'] }),
        byAuthorStatusCreated: Index.value({
          fields: ['authorId', 'status', 'created', 'id'],
        }),
      },
      discriminator: isPost,
    })
    .build()
    .bind(driver).models.POST;
  const newestFirst = [
    { field: 'created', direction: 'DESC' },
    { field: 'id', direction: 'DESC' },
  ] as const;
  void merged.find(logger, {
    filter: { authorId: { operator: Operators.IN, values: ['a', 'b'] } },
    orderBy: newestFirst,
    limit: 20,
  });
  void merged.find(logger, {
    filter: {
      authorId: { operator: Operators.EQUAL, value: 'a' },
      status: { operator: Operators.IN, values: ['draft', 'published'] },
      created: { operator: Operators.LESS_THAN, value: '2026-01-01' },
    },
    orderBy: newestFirst,
  });
  // @ts-expect-error Two IN predicates cannot both merge one ordered path.
  void merged.find(logger, {
    filter: {
      authorId: { operator: Operators.IN, values: ['a', 'b'] },
      status: { operator: Operators.IN, values: ['draft', 'published'] },
    },
    orderBy: newestFirst,
  });
  // @ts-expect-error A merged IN cannot skip the path column it precedes.
  void merged.find(logger, {
    filter: { authorId: { operator: Operators.IN, values: ['a', 'b'] } },
    orderBy: { field: 'id', direction: 'DESC' },
  });
  void models.POST.find(logger, selectedAndOrdered);
  void selectPosts(selectedAndOrdered);
  void models.POST.find(logger, {
    ...selectedAndOrdered,
    sqliteIndexSelection: 'declared',
  });
  void models.POST.find(logger, {
    ...selectedAndOrdered,
    sqliteIndexSelection: 'optimizer',
  });
  void models.POST.find(logger, {
    ...selectedAndOrdered,
    // @ts-expect-error SQLite selection modes are closed, not arbitrary index names.
    sqliteIndexSelection: 'author',
  });
  const alternativeFilter = chooseAuthor
    ? ({ authorId: { operator: Operators.EQUAL, value: 'user_1' } } as const)
    : ({ status: { operator: Operators.EQUAL, value: 'draft' } } as const);
  // Inferred alternatives carry optional-undefined keys from the other arm.
  // Those absent predicates must not require unrelated array capabilities.
  void independent.find(logger, { filter: alternativeFilter });
  // @ts-expect-error A present second predicate still needs one combined path.
  void independent.find(logger, {
    filter: {
      authorId: { operator: Operators.EQUAL, value: 'user_1' },
      status: { operator: Operators.EQUAL, value: 'draft' },
    },
  });
  void models.POST.removeWhere(logger, {
    filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
  });
  // @ts-expect-error Bulk removal requires an explicit filter.
  void models.POST.removeWhere(logger, {});
  // @ts-expect-error Removal cannot combine unrelated scalar access paths.
  void independent.removeWhere(logger, {
    filter: {
      authorId: { operator: Operators.EQUAL, value: 'user_1' },
      status: { operator: Operators.EQUAL, value: 'draft' },
    },
  });
  // @ts-expect-error A helper must retain combined-path checking, not widen its query.
  void selectPosts({
    filter: { authorId: { operator: Operators.GREATER_THAN, value: 'user_1' } },
    orderBy: { field: 'status', direction: 'ASC' },
  });
  const typePrefixed = defineCollection('type_prefixed_access')
    .addModel('POST', {
      version: 2,
      indexes: {
        byAuthorStatus: Index.value({
          fields: ['type', 'authorId', 'status'],
        }),
      },
      discriminator: isPost,
    })
    .build()
    .bind(driver).models.POST;
  // The bound handle supplies type equality; callers still supply author equality.
  void typePrefixed.find(logger, selectedAndOrdered);
  // @ts-expect-error Implicit model identity does not establish unrelated prefixes.
  void typePrefixed.find(logger, {
    orderBy: { field: 'status', direction: 'ASC' },
  });
  // @ts-expect-error A reversed tuple cannot be assembled from unrelated index declarations.
  void models.POST.find(logger, {
    orderBy: [
      { field: 'status', direction: 'ASC' },
      { field: 'authorId', direction: 'ASC' },
    ],
  });
  void models.POST.find(logger, {
    orderBy: [
      { field: 'authorId', direction: 'DESC' },
      { field: 'status', direction: 'DESC' },
    ],
  });
  // @ts-expect-error Value indexes do not declare mixed physical directions.
  void models.POST.find(logger, {
    orderBy: [
      { field: 'authorId', direction: 'ASC' },
      { field: 'status', direction: 'DESC' },
    ],
  });
  // @ts-expect-error An equality in only one Boolean alternative does not support all ordered branches.
  void models.POST.find(logger, {
    filter: {
      $or: [
        { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
        { created: { operator: Operators.GREATER_THAN, value: '2026-01-01' } },
      ],
    },
    orderBy: { field: 'status', direction: 'ASC' },
  });
  void models.POST.find(logger, {
    filter: {
      'providerIds.checkoutId': { operator: Operators.EQUAL, value: 'cs_1' },
    },
    orderBy: [{ field: 'providerIds.checkoutId', direction: 'ASC' }],
  });
  void models.POST.find(logger, {
    filter: {
      // @ts-expect-error Nested scalar operands retain their declared string type.
      'providerIds.checkoutId': { operator: Operators.EQUAL, value: 1 },
    },
  });
  void models.POST.find(logger, {
    // @ts-expect-error Undeclared nested fields do not become queryable.
    filter: { 'providerIds.sequence': { operator: Operators.EQUAL, value: 1 } },
  });
  defineCollection('invalid_nested_index').addModel('POST', {
    version: 2,
    indexes: {
      // @ts-expect-error An object cannot be a scalar index terminal.
      object: Index.value({ fields: ['providerIds'] }),
      // @ts-expect-error Array traversal is not a scalar object path.
      array: Index.value({ fields: ['tags.length'] }),
      // @ts-expect-error Misspelled nested fields remain rejected.
      missing: Index.value({ fields: ['providerIds.missing'] }),
    },
    partitions: {},
    discriminator: isPost,
  });
  type PostFilter = NonNullable<
    NonNullable<Parameters<typeof models.POST.find>[1]>['filter']
  >;
  const validFilter: PostFilter = {
    authorId: { operator: Operators.EQUAL, value: 'user_1' },
    status: { operator: Operators.EQUAL, value: 'published' },
    created: { operator: Operators.GREATER_THAN, value: '2024-01-01' },
  };
  void validFilter;
  const invalidFilter: PostFilter = {
    // @ts-expect-error Non-indexed fields are not queryable.
    title: { operator: Operators.EQUAL, value: 'x' },
  };
  const oldVocabulary: PostFilter = {
    // @ts-expect-error Only the canonical operator vocabulary is accepted.
    authorId: { op: 'eq', value: 'user_1' },
  };
  const invalidOperand: PostFilter = {
    // @ts-expect-error String fields reject numeric operands.
    authorId: { operator: Operators.EQUAL, value: 123 },
  };
  const invalidScalarOnArray: PostFilter = {
    // @ts-expect-error Array containment does not grant scalar equality.
    tags: { operator: Operators.EQUAL, value: 'sports' },
  };
  void [invalidFilter, oldVocabulary, invalidOperand, invalidScalarOnArray];
  void models.POST.find(logger, {
    filter: {
      // @ts-expect-error Array membership only refines rows a scalar path selected.
      tags: { operator: Operators.ANY_IN, values: ['sports', 'news'] },
    },
  });
  // A key the narrowing filter shares (a scalar field, or a group) used to
  // admit array membership beside it; every key is now checked.
  // @ts-expect-error Array membership only refines rows a scalar path selected.
  void models.POST.find(logger, {
    filter: {
      authorId: { operator: Operators.EQUAL, value: 'user_1' },
      tags: { operator: Operators.ANY_IN, values: ['sports', 'news'] },
    },
  });
  // A filter chosen from a union (one alternative carries membership) is
  // checked per alternative, not by the keys every alternative shares.
  for (const unionFilter of [
    { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
    {
      authorId: { operator: Operators.EQUAL, value: 'user_1' },
      tags: { operator: Operators.ANY_IN, values: ['sports'] },
    },
  ] as const)
    // @ts-expect-error Array membership only refines, in every union member.
    void models.POST.find(logger, { filter: unionFilter });
  // @ts-expect-error A group beside it does not admit array membership either.
  void models.POST.find(logger, {
    filter: {
      $and: [{ authorId: { operator: Operators.EQUAL, value: 'user_1' } }],
      tags: { operator: Operators.ANY_IN, values: ['sports'] },
    },
  });
  // @ts-expect-error Array membership only refines, in every alternative.
  void models.POST.find(logger, {
    filter: {
      $or: [
        { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
        {
          authorId: { operator: Operators.EQUAL, value: 'user_2' },
          tags: { operator: Operators.ANY_IN, values: ['sports'] },
        },
      ],
    },
  });
  void models.POST.find(logger, {
    filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
    refine: {
      tags: { operator: Operators.ANY_IN, values: ['sports', 'news'] },
    },
  });
  void models.POST.find(logger, {
    filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
    refine: { tags: { operator: Operators.EVERY_IN, values: ['sports'] } },
  });
  void models.POST.find(logger, {
    orderBy: { field: 'authorId', direction: 'ASC' },
  });
  void models.POST.find(logger, {
    orderBy: { field: 'status', direction: 'DESC' },
  });
  void models.POST.find(logger, {
    orderBy: { field: 'created', direction: 'ASC' },
  });
  void models.POST.find(logger, {
    // @ts-expect-error `modified` is not a framework default; a model declares it to order by it.
    orderBy: { field: 'modified', direction: 'DESC' },
  });
  void models.POST.find(logger, {
    // @ts-expect-error Non-indexed fields cannot order results.
    orderBy: { field: 'title', direction: 'ASC' },
  });
  const posts: DbResult<Post[]> = await models.POST.find(logger, {
    filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
    orderBy: { field: 'status', direction: 'DESC' },
  });
  const comment: DbResult<{ cas: Cas; value: Comment } | undefined> =
    await models.COMMENT.get(logger, 'comment');
  void [posts, comment];
  const name: 'social_types' = social.name;
  void name;
  const compound: PostFilter = {
    authorId: { operator: Operators.EQUAL, value: 'author-1' },
    $and: [
      {
        $or: [
          { status: { operator: Operators.EQUAL, value: 'draft' } },
          { status: { operator: Operators.EQUAL, value: 'published' } },
        ],
      },
    ],
  };
  const invalidCompound: PostFilter = {
    // @ts-expect-error The top-level field map is closed.
    tenantId: { operator: Operators.EQUAL, value: 'tenant-1' },
  };
  const invalidNested: PostFilter = {
    $and: [
      {
        // @ts-expect-error Nested groups retain the closed field map.
        tenantId: { operator: Operators.EQUAL, value: 'tenant-2' },
      },
      {
        // @ts-expect-error Unsupported Boolean operators are rejected.
        $not: [],
      },
    ],
  };
  void [compound, invalidCompound, invalidNested];
  type NullableIndexedModel = Post & {
    nullableLabel: string | null;
    nullableFlag: boolean | null;
  };
  const nullable = defineCollection('nullable_types')
    .addModel('POST', {
      indexes: {
        byLabelId: Index.value({ fields: ['nullableLabel', 'id'] }),
        byFlag: Index.value({ fields: ['nullableFlag'] }),
      },
      discriminator: discriminatorByType<NullableIndexedModel>('POST'),
    })
    .build()
    .bind(driver).models.POST;
  void nullable.find(logger, {
    filter: { nullableLabel: { operator: Operators.EQUAL, value: 'active' } },
  });
  void nullable.find(logger, {
    // @ts-expect-error Nullable strings reject numeric operands.
    filter: { nullableLabel: { operator: Operators.EQUAL, value: 42 } },
  });
  void nullable.find(logger, {
    // @ts-expect-error Nullable strings reject Boolean operands.
    filter: { nullableLabel: { operator: Operators.EQUAL, value: true } },
  });
  void nullable.find(logger, {
    // @ts-expect-error Canonical equality does not accept null operands.
    filter: { nullableLabel: { operator: Operators.EQUAL, value: null } },
  });
  const nullableOrder = [
    { field: 'nullableLabel', direction: 'ASC' },
    { field: 'id', direction: 'ASC' },
  ] as const;
  void nullable.findPage(logger, {
    filter: { nullableLabel: { operator: Operators.GREATER_THAN, value: '' } },
    orderBy: nullableOrder,
    page: { size: 10 },
  });
  void nullable.findPage(logger, {
    filter: { nullableLabel: { operator: Operators.IS_NULL } },
    orderBy: [{ field: 'id', direction: 'ASC' }],
    page: { size: 10 },
  });
  // @ts-expect-error Null equality fixes an index prefix but does not prove a non-null cursor.
  void nullable.findPage(logger, {
    filter: { nullableLabel: { operator: Operators.IS_NULL } },
    orderBy: nullableOrder,
    page: { size: 10 },
  });
  // @ts-expect-error An optional model field is not a non-null cursor without a predicate.
  void nullable.findPage(logger, {
    orderBy: nullableOrder,
    page: { size: 10 },
  });
  // @ts-expect-error Every Boolean alternative must exclude NULL.
  void nullable.findPage(logger, {
    filter: {
      $or: [
        { nullableLabel: { operator: Operators.EQUAL, value: 'active' } },
        {},
      ],
    },
    orderBy: nullableOrder,
    page: { size: 10 },
  });
  const numeric = defineCollection('numeric_types')
    .addModel('SEQUENCE_POST', {
      indexes: { bySequence: Index.value({ fields: ['seq'] }) },
      discriminator: isSequencePost,
    })
    .build()
    .bind(driver).models.SEQUENCE_POST;
  void numeric.find(logger, {
    filter: { seq: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 10 } },
    orderBy: { field: 'seq', direction: 'DESC' },
    limit: 2,
    offset: 1,
  });
  const unionWrite: DalWriteInput<UnionRow> = {
    id: 'union-1',
    type: 'UNION_ROW',
    kind: 'a',
    onlyOnA: 'value',
  };
  void unionWrite;
  const bound: BoundCollectionOf<typeof social> = social.bind(tx);
  const post: ModelHandleOf<typeof social, 'POST'> = bound.models.POST;
  void post;
  // @ts-expect-error Connection-only stored upgrades cannot run in a transaction.
  void bound.models.POST.upgrade;
  void models.POST.upgrade.step(logger, { maxRows: 1, maxBytes: 1 });
  void bound.partition('post_partition').get(logger, { key: ['post-1'] });
  void bound
    .partition('post_partition')
    .getMany(logger, { keys: [['post-1']] });
  // @ts-expect-error Partition names are closed over the declaration.
  void bound.partition('missing_partition');
  const value: Post = {
    id: 'post',
    type: 'POST',
    version: 2,
    created: '',
    modified: '',
    postId: 'p',
    authorId: 'a',
    status: 'draft',
    title: 't',
    tags: [],
  };
  const write: DalWriteInput<Post> = value;
  void post.replace(logger, value, { cas: { value: 'c' } });
  void post.upsert(logger, write, { cas: { value: 'c' } });
  void post.remove(logger, value.id, { cas: { value: 'c' } });
  // @ts-expect-error find cannot override its bound transaction.
  void post.find(logger, { tx });
  // @ts-expect-error findOne cannot override its bound transaction.
  void post.findOne(logger, { tx });
  // @ts-expect-error get cannot override its bound transaction.
  void post.get(logger, value.id, { tx });
  // @ts-expect-error getMany cannot override its bound transaction.
  void post.getMany(logger, [value.id], { tx });
  // @ts-expect-error exists cannot override its bound transaction.
  void post.exists(logger, value.id, { tx });
  // @ts-expect-error count cannot override its bound transaction.
  void post.count(logger, { tx });
  // @ts-expect-error insert cannot override its bound transaction.
  void post.insert(logger, write, { tx });
  // @ts-expect-error insertMany cannot override its bound transaction.
  void post.insertMany(logger, [write], { tx });
  // @ts-expect-error replace cannot override its bound transaction.
  void post.replace(logger, value, { tx });
  // @ts-expect-error upsert cannot override its bound transaction.
  void post.upsert(logger, write, { tx });
  // @ts-expect-error remove cannot override its bound transaction.
  void post.remove(logger, value.id, { tx });
  // @ts-expect-error Upgrade steps cannot override their bound source.
  void models.POST.upgrade.step(logger, { maxRows: 1, maxBytes: 1, tx });
}
void proveCollectionContracts;

// ============================================================================
// Integration Tests with DrizzleDriver
// ============================================================================

import { DrizzleDriver } from './drivers/drizzle-driver';

const createMockLogger = (): Logger =>
  Logger.createLogger('collection-builder', {}, 'fatal');

let durableSqliteMiniflare: Miniflare;

beforeAll(async () => {
  const build = await Bun.build({
    entrypoints: ['./__tests__/durable-sqlite-worker.ts'],
    target: 'browser',
    format: 'esm',
    splitting: false,
    packages: 'bundle',
    plugins: [externalizeWorkerdNodeCompatPlugin, loadSchemasPlugin],
    external: ['cloudflare:workers'],
  });
  if (!build.success || !build.outputs[0]) {
    throw new Error('Durable SQLite worker bundle failed');
  }
  durableSqliteMiniflare = new Miniflare({
    modules: true,
    script: await build.outputs[0].text(),
    durableObjects: {
      DURABLE: { className: 'DurableTestObject', useSQLite: true },
    },
    compatibilityDate: '2026-07-28',
    compatibilityFlags: ['nodejs_compat'],
  });
});

afterAll(async () => {
  await durableSqliteMiniflare?.dispose();
});

const ownerReadEvidence = {
  owned: 'private',
  absent: [true, true, true, true],
  deniedRowsReturned: 0,
  previousOwnerHidden: true,
  transferred: 'private',
  restoredOwner: 'alice',
  deletedHidden: true,
  forensic: 'private',
  foreignForensicHidden: true,
};

describe('Collection builder durable SQLite regressions', () => {
  test('owner reads filter in SQL and resolve the visible revision before ownership', async () => {
    const response = await durableSqliteMiniflare.dispatchFetch(
      'https://contract.local/owner-reads',
    );
    const body = await response.text();
    if (response.status !== 200) throw new Error(body);
    expect(JSON.parse(body)).toEqual({
      reads: ownerReadEvidence,
      views: {
        mainOldOwnerHidden: true,
        mainNewOwner: 'after',
        pinnedOwner: 'before',
        pinnedFutureOwnerHidden: true,
      },
    });
  });
  test('retains legacy upgrade indexes while reading old rows through the collection', async () => {
    const response = await durableSqliteMiniflare.dispatchFetch(
      'https://contract.local/collection-builder-upgrade-index',
    );
    const body = await response.text();
    if (response.status !== 200) {
      throw new Error(
        `Durable Object request failed (${response.status}): ${body}`,
      );
    }
    expect(JSON.parse(body)).toEqual({
      numericOrder: [2, 10],
      numericDocumentPreserved: true,
      numericCasPreserved: true,
      numericOriginalCasStillWritable: true,
      documentPreserved: true,
      casPreserved: true,
      indexedQueryPreserved: true,
      upgradedReadPreserved: true,
      searchHits: [
        { id: 'authorization-legacy', status: 'enabled', version: 2 },
      ],
      searchMissing: [],
    });
  }, 30_000);
});

const mockLogger = createMockLogger();

describe('Collection Builder Integration Tests', () => {
  let pglite: PGlite;
  let driver: DrizzleDriver;
  let db: PgliteDatabase;

  beforeEach(async () => {
    pglite = new PGlite();
    db = drizzle(pglite);
    driver = DrizzleDriver.fromDb({ db });
  });

  afterEach(async () => {
    await pglite.close();
  });
  test('owner point reads preserve CAS, transaction rollback and retained deletion without transferring foreign rows', async () => {
    expect(await exerciseOwnerReads(driver, mockLogger)).toEqual(
      ownerReadEvidence,
    );
  });

  test('a built collection reports whether its storage is provisioned', async () => {
    type Provisioned = ModelBase & { type: 'PROVISIONED'; label: string };
    const collection = defineCollection('provisioned_state')
      .addModel('PROVISIONED', {
        version: 1,
        discriminator: discriminatorByType<Provisioned>('PROVISIONED'),
        indexes: {},
      })
      .build();
    const before = await collection.isProvisioned(mockLogger, driver);
    expect(before.isOk() && before.value.value).toBe(false);
    await collection.initialize(mockLogger, driver, {
      createIfNotExists: true,
    });
    const after = await collection.isProvisioned(mockLogger, driver);
    expect(after.isOk() && after.value.value).toBe(true);
  });

  test('presence indexes distinguish missing and null from empty and populated values', async () => {
    type PresenceRow = ModelBase & {
      type: 'PRESENCE';
      owner: string;
      payload?: string | null;
    };
    const collection = defineCollection('presence_values')
      .addModel('PRESENCE', {
        version: 1,
        discriminator: discriminatorByType<PresenceRow>('PRESENCE'),
        indexes: {
          pending: Index.presence({
            fields: ['owner', 'payload', 'id'],
            field: 'payload',
          }),
        },
      })
      .build();
    await collection.initialize(mockLogger, driver, {
      createIfNotExists: true,
    });
    const rows = collection.bind(driver).models.PRESENCE;
    for (const value of [
      { id: 'absent', owner: 'a' },
      { id: 'null', owner: 'a', payload: null },
      { id: 'empty', owner: 'a', payload: '' },
      { id: 'filled', owner: 'a', payload: 'complete' },
      { id: 'foreign', owner: 'b' },
    ]) {
      unwrapOk(await rows.insert(mockLogger, { ...value, type: 'PRESENCE' }));
    }
    const query = {
      filter: {
        owner: { operator: Operators.EQUAL, value: 'a' },
        payload: { operator: Operators.IS_NULL },
      },
      orderBy: [{ field: 'id', direction: 'ASC' }],
      page: { size: 1 },
    } as const;
    const first = unwrapOk(await rows.findPage(mockLogger, query));
    const second = unwrapOk(
      await rows.findPage(mockLogger, {
        ...query,
        page: { size: 1, after: first.nextCursor },
      }),
    );
    expect(first.items.map((row) => row.id)).toEqual(['absent']);
    expect(second.items.map((row) => row.id)).toEqual(['null']);
    unwrapOk(
      await rows.upsert(mockLogger, {
        id: 'absent',
        type: 'PRESENCE',
        owner: 'a',
        payload: 'finished',
      }),
    );
    const current = unwrapOk(
      await rows.findPage(mockLogger, { ...query, page: { size: 10 } }),
    );
    expect(current.items.map((row) => row.id)).toEqual(['null']);
  });

  test('queries declared nested scalar paths without losing absence or numeric ordering', async () => {
    const collection = defineCollection('nested_scalar_paths')
      .addModel('POST', {
        version: 2,
        indexes: {
          checkout: Index.value({
            fields: ['providerIds.checkoutId'],
            unique: true,
          }),
          sequence: Index.value({ fields: ['providerIds.sequence'] }),
        },
        partitions: {},
        discriminator: isPost,
      })
      .build();
    await collection.initialize(mockLogger, driver, {
      createIfNotExists: true,
    });
    const posts = collection.bind(driver).models.POST;
    const base = {
      type: 'POST',
      postId: 'p',
      authorId: 'a',
      status: 'draft',
      title: 't',
      tags: [],
    } as const;
    for (const [id, providerIds] of [
      ['one', { checkoutId: 'cs_one', sequence: 2 }],
      ['two', { checkoutId: 'cs_two', sequence: 10 }],
      ['missing-parent', undefined],
      ['missing-leaf', {}],
    ] as const) {
      unwrapOk(
        await posts.insert(mockLogger, { ...base, tags: [], id, providerIds }),
      );
    }
    expect(
      unwrapOk(
        await posts.find(mockLogger, {
          filter: {
            'providerIds.checkoutId': {
              operator: Operators.EQUAL,
              value: 'cs_two',
            },
          },
        }),
      ).map((row) => row.id),
    ).toEqual(['two']);
    expect(
      unwrapOk(
        await posts.find(mockLogger, {
          filter: {
            'providerIds.sequence': {
              operator: Operators.GREATER_THAN,
              value: 1,
            },
          },
          orderBy: [{ field: 'providerIds.sequence', direction: 'ASC' }],
        }),
      ).map((row) => row.id),
    ).toEqual(['one', 'two']);
    expect(
      unwrapOk(
        await posts.range(mockLogger, { field: 'providerIds.sequence' }),
      ),
    ).toEqual({ min: 2, max: 10 });
    expect(
      new Set(
        unwrapOk(
          await posts.distinct(mockLogger, { field: 'providerIds.checkoutId' }),
        ),
      ),
    ).toEqual(new Set(['cs_one', 'cs_two', null]));
    expect(
      (
        await posts.insert(mockLogger, {
          ...base,
          tags: [],
          id: 'duplicate',
          providerIds: { checkoutId: 'cs_one' },
        })
      ).isErr(),
    ).toBe(true);
    const original = unwrapOk(await posts.get(mockLogger, 'one'));
    if (original === undefined) throw new Error('Missing inserted post');
    unwrapOk(
      await posts.replace(
        mockLogger,
        {
          ...original.value,
          providerIds: { checkoutId: 'cs_changed', sequence: 3 },
        },
        { cas: original.cas },
      ),
    );
    expect(
      unwrapOk(
        await posts.find(mockLogger, {
          filter: {
            'providerIds.checkoutId': {
              operator: Operators.EQUAL,
              value: 'cs_one',
            },
          },
        }),
      ),
    ).toEqual([]);
    expect(
      unwrapOk(
        await posts.find(mockLogger, {
          filter: {
            'providerIds.checkoutId': {
              operator: Operators.EQUAL,
              value: 'cs_changed',
            },
          },
        }),
      ).map((row) => row.id),
    ).toEqual(['one']);
  });
  describe('Collection initialization and basic CRUD', () => {
    test('binding isolates independently initialized drivers', async () => {
      const collection = defineCollection('for_driver_isolation_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();
      const secondPglite = new PGlite();
      const secondDriver = DrizzleDriver.fromDb({
        db: drizzle(secondPglite),
      });
      const first = {
        id: 'post-driver-one',
        type: 'POST' as const,
        version: 2,
        created: '2026-01-01T00:00:00.000Z',
        modified: '2026-01-01T00:00:00.000Z',
        postId: 'partition-one',
        authorId: 'author-one',
        status: 'published' as const,
        title: 'first',
        tags: [],
      };
      const second = {
        ...first,
        id: 'post-driver-two',
        postId: 'partition-two',
      };
      try {
        await collection.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });
        await collection.initialize(mockLogger, secondDriver, {
          createIfNotExists: true,
        });
        const firstBound = collection.bind(driver);
        const secondBound = collection.bind(secondDriver);
        if ((await firstBound.models.POST.insert(mockLogger, first)).isErr()) {
          throw new Error('first driver insert failed');
        }
        if (
          (await secondBound.models.POST.insert(mockLogger, second)).isErr()
        ) {
          throw new Error('second driver insert failed');
        }
        const firstRows = await firstBound.models.POST.find(mockLogger);
        const secondRows = await secondBound.models.POST.find(mockLogger);
        expect(
          firstRows.isOk() ? firstRows.value.value.map((row) => row.id) : [],
        ).toEqual(['post-driver-one']);
        expect(
          secondRows.isOk() ? secondRows.value.value.map((row) => row.id) : [],
        ).toEqual(['post-driver-two']);
      } finally {
        await secondPglite.close();
      }
    });
    test('enforces unique custom indexes across all fields and preserves type isolation', async () => {
      const collection = defineCollection('custom_unique_composite_test')
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({
              fields: ['authorId'],
              unique: true,
              uniquenessScope: 'allRecords',
            }),
          },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: {
            byAuthor: Index.value({
              fields: ['authorId'],
              unique: true,
              uniquenessScope: 'allRecords',
            }),
          },
          discriminator: isComment,
        })
        .build();

      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });

      const first = {
        id: 'unique-post-1',
        type: 'POST' as const,
        authorId: 'author-1',
        postId: 'post-1',
        status: 'published' as const,
        title: 'First',
        tags: [],
        created: '2026-01-01T00:00:00.000Z',
        modified: '2026-01-01T00:00:00.000Z',
      };
      const differentKey = {
        ...first,
        id: 'unique-post-2',
        authorId: 'author-2',
      };
      const sameKeyDifferentType = {
        id: 'unique-comment-1',
        type: 'COMMENT' as const,
        authorId: first.authorId,
        parentPostId: 'post-1',
        content: 'Same author, different type',
        created: first.created,
        modified: first.modified,
      };

      const firstInsert = await collection
        .bind(driver)
        .models.POST.insert(mockLogger, first);
      const differentKeyInsert = await collection
        .bind(driver)
        .models.POST.insert(mockLogger, differentKey);
      const sameKeyDifferentTypeInsert = await collection
        .bind(driver)
        .models.COMMENT.insert(mockLogger, sameKeyDifferentType);
      const duplicateInsert = await collection
        .bind(driver)
        .models.POST.insert(mockLogger, {
          ...first,
          id: 'unique-post-duplicate',
        });

      expect(firstInsert.isOk()).toBe(true);
      expect(differentKeyInsert.isOk()).toBe(true);
      expect(sameKeyDifferentTypeInsert.isOk()).toBe(true);
      expect(duplicateInsert.isErr()).toBe(true);

      const posts = await collection.bind(driver).models.POST.find(mockLogger);
      const comments = await collection
        .bind(driver)
        .models.COMMENT.find(mockLogger);
      expect(
        unwrapOk(posts)
          .map((row) => row.id)
          .sort(),
      ).toEqual(['unique-post-1', 'unique-post-2']);
      expect(unwrapOk(comments).map((row) => row.id)).toEqual([
        'unique-comment-1',
      ]);
    });

    test('delegates distinct partition values through the typed wrapper', async () => {
      const collection = defineCollection('distinct_wrapper_test')
        .addPartition('workspace_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { workspace_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });
      await collection.bind(driver).models.POST.insert(mockLogger, {
        id: 'wrapper-post-z-1',
        type: 'POST',
        postId: 'zeta',
        authorId: 'author',
        status: 'published',
        title: 'zeta one',
        tags: [],
      });
      await collection.bind(driver).models.POST.insert(mockLogger, {
        id: 'wrapper-post-a',
        type: 'POST',
        postId: 'alpha',
        authorId: 'author',
        status: 'published',
        title: 'alpha',
        tags: [],
      });

      const values = unwrapOk(
        await collection
          .bind(driver)
          .listDistinctPartitionValues(mockLogger, 'workspace_partition'),
      );
      expect(values).toEqual(['alpha', 'zeta']);
    });

    test('inserts and retrieves a single record by ID', async () => {
      const social = defineCollection('social_get_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert a post
      const insertResult = unwrapOk(
        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'post_1',
          type: 'POST',
          postId: 'p123',
          authorId: 'user_1',
          status: 'published',
          title: 'Test Post',
          tags: ['test', 'example'],
        }),
      );

      expect(insertResult.cas).toBeDefined();

      // Get by ID
      const getResult = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'post_1'),
      );

      expect(getResult).toBeDefined();
      expect(getResult?.value.id).toBe('post_1');
      expect(getResult?.value.postId).toBe('p123');
      expect(getResult?.value.authorId).toBe('user_1');
      expect(getResult?.value.status).toBe('published');
      expect(getResult?.value.title).toBe('Test Post');
      expect(getResult?.cas).toBeDefined();
    });

    test('applies type discrimination across stored read paths', async () => {
      // Two models sharing one collection, discriminated only by `type`
      // (via `discriminatorByType`) — no predicate narrower than type.
      const social = defineCollection('social_sync_discriminator_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: discriminatorByType<Post>('POST'),
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['parentPostId'] },
          discriminator: discriminatorByType<Comment>('COMMENT'),
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'published',
        title: 'A post',
        tags: [],
      });
      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_1',
        type: 'COMMENT',
        parentPostId: 'p123',
        authorId: 'user_1',
        content: 'A comment',
      });

      // find(): each model handle sees only its own type, even though
      // both rows share the same collection table.
      const postFindResult = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger),
      );
      expect(postFindResult.map((p) => p.id)).toEqual(['post_1']);

      const commentFindResult = unwrapOk(
        await social.bind(driver).models.COMMENT.find(mockLogger),
      );
      expect(commentFindResult.map((c) => c.id)).toEqual(['comment_1']);

      // The bundle includes both participating models at the selected key.
      const partitionResult = unwrapOk(
        await social
          .bind(driver)
          .partition('post_partition')
          .get(mockLogger, { key: ['p123'] }),
      );
      expect(partitionResult.POST.map((row) => row.id)).toEqual(['post_1']);
      expect(partitionResult.COMMENT.map((row) => row.id)).toEqual([
        'comment_1',
      ]);

      // get(): a type-scoped handle refuses the OTHER type's row by id —
      // decodes through the discriminator and rejects a structurally
      // present row of the wrong type, rather than returning it typed as
      // its own model.
      const postGetOfComment = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'comment_1'),
      );
      expect(postGetOfComment).toBeUndefined();

      const commentGetOfPost = unwrapOk(
        await social.bind(driver).models.COMMENT.get(mockLogger, 'post_1'),
      );
      expect(commentGetOfPost).toBeUndefined();

      // getMany() applies the same per-row type discrimination.
      const postGetManyResult = unwrapOk(
        await social
          .bind(driver)
          .models.POST.getMany(mockLogger, ['post_1', 'comment_1']),
      );
      expect(postGetManyResult.map((r) => r.value.id)).toEqual(['post_1']);

      const commentGetManyResult = unwrapOk(
        await social
          .bind(driver)
          .models.COMMENT.getMany(mockLogger, ['post_1', 'comment_1']),
      );
      expect(commentGetManyResult.map((r) => r.value.id)).toEqual([
        'comment_1',
      ]);
    });

    test('checks if record exists', async () => {
      const social = defineCollection('social_exists_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Check non-existent record
      const existsBefore = await social
        .bind(driver)
        .models.POST.exists(mockLogger, 'post_1');
      expect(existsBefore._unsafeUnwrap().value).toBe(false);

      // Insert record
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'draft',
        title: 'Test',
        tags: [],
      });

      // Check existing record
      const existsAfter = await social
        .bind(driver)
        .models.POST.exists(mockLogger, 'post_1');
      expect(existsAfter._unsafeUnwrap().value).toBe(true);
    });

    test('replaces a record with CAS check', async () => {
      const social = defineCollection('social_replace_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert initial record
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'draft',
        title: 'Original Title',
        tags: [],
      });

      // Get the record to get CAS
      const original = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'post_1'),
      );
      expect(original).toBeDefined();

      // Replace with updated values
      if (!original) {
        throw new Error('Original record should exist');
      }
      const replaceResult = unwrapOk(
        await social.bind(driver).models.POST.replace(
          mockLogger,
          {
            ...original.value,
            status: 'published',
            title: 'Updated Title',
          },
          { cas: original.cas },
        ),
      );

      expect(replaceResult.cas).toBeDefined();

      // Verify the update
      const updated = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'post_1'),
      );
      expect(updated?.value.status).toBe('published');
      expect(updated?.value.title).toBe('Updated Title');
    });

    test('removes a record', async () => {
      const social = defineCollection('social_remove_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert record
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'draft',
        title: 'Test',
        tags: [],
      });

      // Verify it exists
      expect(
        (
          await social.bind(driver).models.POST.exists(mockLogger, 'post_1')
        )._unsafeUnwrap().value,
      ).toBe(true);

      // Remove it
      const presentRemove = unwrapOk(
        await social.bind(driver).models.POST.remove(mockLogger, 'post_1'),
      );
      expect(presentRemove.removed).toBe(true);

      // Verify it no longer exists (soft delete)
      const result = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'post_1'),
      );
      expect(result).toBeUndefined();

      const absentRemove = unwrapOk(
        await social
          .bind(driver)
          .models.POST.remove(mockLogger, 'post_never_inserted'),
      );
      expect(absentRemove.removed).toBe(false);
    });
  });

  describe('Querying individual models with find()', () => {
    test('refinements preserve selection, pagination, retained deletion and transaction visibility', async () => {
      const collection = defineCollection('refined_selection')
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId', 'id'] }),
            byAuthorStatus: Index.value({ fields: ['authorId', 'status'] }),
          },
          discriminator: isPost,
        })
        .build();
      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });
      const posts = collection.bind(driver).models.POST;
      for (const [id, authorId, status] of [
        ['a', 'member', 'published'],
        ['b', 'member', 'published'],
        ['c', 'member', 'published'],
        ['d', 'other', 'published'],
        ['e', 'member', 'draft'],
      ] as const) {
        unwrapOk(
          await posts.insert(mockLogger, {
            id,
            type: 'POST',
            postId: id,
            authorId,
            status,
            title: id,
            tags: [],
          }),
        );
      }
      const removed = unwrapOk(await posts.get(mockLogger, 'a'));
      if (!removed) throw new Error('Missing refinement fixture');
      unwrapOk(await posts.remove(mockLogger, 'a', { cas: removed.cas }));
      const query = {
        filter: { authorId: { operator: Operators.EQUAL, value: 'member' } },
        refine: { status: { operator: Operators.NOT_EQUAL, value: 'draft' } },
        orderBy: { field: 'id', direction: 'ASC' },
      } as const;
      expect(
        unwrapOk(
          await posts.find(mockLogger, { ...query, limit: 1, offset: 1 }),
        ).map((row) => row.id),
      ).toEqual(['c']);
      expect(
        unwrapOk(
          await posts.find(mockLogger, { ...query, includeDeleted: true }),
        ).map((row) => row.id),
      ).toEqual(['a', 'b', 'c']);
      const firstPage = unwrapOk(
        await posts.findPage(mockLogger, {
          filter: query.filter,
          refine: query.refine,
          orderBy: [{ field: 'id', direction: 'ASC' }],
          page: { size: 1 },
        }),
      );
      expect(firstPage.items.map((row) => row.id)).toEqual(['b']);
      expect(
        unwrapOk(
          await posts.findPage(mockLogger, {
            filter: query.filter,
            refine: query.refine,
            orderBy: [{ field: 'id', direction: 'ASC' }],
            page: { size: 5, after: firstPage.nextCursor },
          }),
        ).items.map((row) => row.id),
      ).toEqual(['c']);
      expect(
        unwrapOk(
          await posts.count(mockLogger, {
            filter: query.filter,
            refine: query.refine,
          }),
        ),
      ).toBe(2);
      expect(
        unwrapOk(
          await posts.count(mockLogger, {
            filter: query.filter,
            refine: query.refine,
            includeDeleted: true,
          }),
        ),
      ).toBe(3);
      expect(
        unwrapOk(
          await posts.groupCount(mockLogger, {
            filter: query.filter,
            refine: query.refine,
            field: 'status',
          }),
        ),
      ).toEqual([{ value: 'published', count: 2 }]);
      {
        await using tx = await driver.beginTransaction();
        const boundPosts = collection.bind(tx).models.POST;
        unwrapOk(
          await boundPosts.insert(mockLogger, {
            id: 'f',
            type: 'POST',
            postId: 'f',
            authorId: 'member',
            status: 'published',
            title: 'transaction',
            tags: [],
          }),
        );
        expect(
          unwrapOk(await boundPosts.find(mockLogger, query)).map(
            (row) => row.id,
          ),
        ).toEqual(['b', 'c', 'f']);
        expect(
          unwrapOk(
            await boundPosts.count(mockLogger, {
              filter: query.filter,
              refine: query.refine,
            }),
          ),
        ).toBe(3);
        unwrapOk(await tx.rollback());
      }
      expect(
        unwrapOk(await posts.find(mockLogger, query)).map((row) => row.id),
      ).toEqual(['b', 'c']);
    });

    test('finds all records of a model type', async () => {
      const social = defineCollection('social_find_all_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert multiple posts
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'user_1',
        status: 'published',
        title: 'First Post',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'user_2',
        status: 'draft',
        title: 'Second Post',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_3',
        type: 'POST',
        postId: 'p3',
        authorId: 'user_1',
        status: 'published',
        title: 'Third Post',
        tags: [],
      });

      // Find all posts
      const allPosts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger),
      );
      expect(allPosts).toHaveLength(3);
    });

    test('finds records with filter on indexed field', async () => {
      const social = defineCollection('social_find_filter_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byAuthorStatus: Index.value({ fields: ['authorId', 'status'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert posts
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'user_1',
        status: 'published',
        title: 'First Post',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'user_2',
        status: 'draft',
        title: 'Second Post',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_3',
        type: 'POST',
        postId: 'p3',
        authorId: 'user_1',
        status: 'published',
        title: 'Third Post',
        tags: [],
      });

      // Find posts by authorId
      const user1Posts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: { authorId: { operator: Operators.EQUAL, value: 'user_1' } },
        }),
      );
      expect(user1Posts).toHaveLength(2);
      expect(user1Posts.every((p) => p.authorId === 'user_1')).toBe(true);

      // Find posts by status
      const publishedPosts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: { status: { operator: Operators.EQUAL, value: 'published' } },
        }),
      );
      expect(publishedPosts).toHaveLength(2);
      expect(publishedPosts.every((p) => p.status === 'published')).toBe(true);

      // Find with multiple filters
      const user1Published = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'user_1' },
            status: { operator: Operators.EQUAL, value: 'published' },
          },
        }),
      );
      expect(user1Published).toHaveLength(2);
    });

    test('finds records with limit and offset', async () => {
      const social = defineCollection('social_find_pagination_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert 5 posts
      for (let i = 1; i <= 5; i++) {
        await social.bind(driver).models.POST.insert(mockLogger, {
          id: `post_${i}`,
          type: 'POST',
          postId: `p${i}`,
          authorId: 'user_1',
          status: 'published',
          title: `Post ${i}`,
          tags: [],
        });
      }

      // Find with limit
      const limitedPosts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, { limit: 2 }),
      );
      expect(limitedPosts).toHaveLength(2);

      // Find with offset
      const offsetPosts = unwrapOk(
        await social
          .bind(driver)
          .models.POST.find(mockLogger, { limit: 2, offset: 2 }),
      );
      expect(offsetPosts).toHaveLength(2);
    });

    test('findOne returns single matching record', async () => {
      const social = defineCollection('social_findone_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'user_1',
        status: 'published',
        title: 'First Post',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'user_2',
        status: 'draft',
        title: 'Second Post',
        tags: [],
      });

      // Find one by filter
      const post = unwrapOk(
        await social.bind(driver).models.POST.findOne(mockLogger, {
          filter: { authorId: { operator: Operators.EQUAL, value: 'user_2' } },
        }),
      );

      expect(post).toBeDefined();
      expect(post?.authorId).toBe('user_2');
      expect(post?.status).toBe('draft');

      // Find one that doesn't exist
      const noPost = unwrapOk(
        await social.bind(driver).models.POST.findOne(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'nonexistent' },
          },
        }),
      );
      expect(noPost).toBeUndefined();
    });

    test('getMany retrieves multiple records by IDs', async () => {
      const social = defineCollection('social_getmany_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert posts
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'user_1',
        status: 'published',
        title: 'Post 1',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'user_2',
        status: 'draft',
        title: 'Post 2',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_3',
        type: 'POST',
        postId: 'p3',
        authorId: 'user_1',
        status: 'published',
        title: 'Post 3',
        tags: [],
      });

      // Get multiple by IDs
      const posts = unwrapOk(
        await social
          .bind(driver)
          .models.POST.getMany(mockLogger, ['post_1', 'post_3']),
      );
      expect(posts).toHaveLength(2);
      expect(posts.map((p) => p.value.id).sort()).toEqual(['post_1', 'post_3']);
    });
  });

  describe('Complete partition bundles', () => {
    test('finds all records in a mixed-case partition across model types', async () => {
      const social = defineCollection('social_partition_test')
        .addPartition('postPartition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { postPartition: ['postId'] },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { postPartition: ['parentPostId'] },
          discriminator: isComment,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert a post
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'published',
        title: 'Main Post',
        tags: [],
      });

      // Insert comments on that post
      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_1',
        type: 'COMMENT',
        parentPostId: 'p123',
        authorId: 'user_2',
        content: 'First comment!',
      });

      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_2',
        type: 'COMMENT',
        parentPostId: 'p123',
        authorId: 'user_3',
        content: 'Second comment!',
      });

      // Insert a comment on a different post (should not be in partition p123)
      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_3',
        type: 'COMMENT',
        parentPostId: 'p456',
        authorId: 'user_4',
        content: 'Comment on other post',
      });

      // Query by partition - should get post and 2 comments
      const partitionRecords = unwrapOk(
        await social
          .bind(driver)
          .partition('postPartition')
          .get(mockLogger, { key: ['p123'] }),
      );

      expect(partitionRecords.POST.map((row) => row.id)).toEqual(['post_1']);
      expect(partitionRecords.COMMENT.map((row) => row.id).sort()).toEqual([
        'comment_1',
        'comment_2',
      ]);
      const nativeRows = unwrapOk(
        await driver.findByPartition<Post | Comment>(
          mockLogger,
          social.name,
          'postPartition',
          'p123',
        ),
      );
      expect(nativeRows.map((row) => row.id).sort()).toEqual([
        'comment_1',
        'comment_2',
        'post_1',
      ]);
    });

    test('partition query returns empty model groups for a missing key', async () => {
      const social = defineCollection('social_partition_empty_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert a post
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p123',
        authorId: 'user_1',
        status: 'published',
        title: 'Post',
        tags: [],
      });

      // Query non-existent partition value
      const result = unwrapOk(
        await social
          .bind(driver)
          .partition('post_partition')
          .get(mockLogger, { key: ['nonexistent'] }),
      );

      expect(result).toEqual({ POST: [] });
    });
  });

  describe('Ordered partition pages', () => {
    test('walks one partition across types newest first, pages by keyset, and narrows types', async () => {
      const social = defineCollection('partition_page_contract')
        .addPartition('post', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {},
          partitions: { post: ['postId'] },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: {},
          partitions: { post: ['parentPostId'] },
          discriminator: isComment,
        })
        .build();
      await social.initialize(mockLogger, driver, { createIfNotExists: true });
      let tick = 0;
      const bound = social.bind(driver, {
        now: () => new Date(Date.UTC(2026, 0, 1, 0, 0, tick++)),
      });
      const posts = ['hot', 'other'].map((postId) => ({
        id: `post-${postId}`,
        type: 'POST' as const,
        postId,
        authorId: 'author',
        status: 'published' as const,
        title: postId,
        tags: [],
      }));
      for (const post of posts)
        unwrapOk(await bound.models.POST.insert(mockLogger, post));
      for (let index = 0; index < 7; index++)
        for (const parentPostId of ['hot', 'other'])
          unwrapOk(
            await bound.models.COMMENT.insert(mockLogger, {
              id: `${parentPostId}-comment-${index}`,
              type: 'COMMENT',
              parentPostId,
              authorId: 'author',
              content: `comment ${index}`,
            }),
          );
      const partition = bound.partition('post');
      const seen: string[] = [];
      let after: { created: string; id: string } | undefined;
      let pages = 0;
      do {
        const page = unwrapOk(
          await partition.page(mockLogger, {
            key: ['hot'],
            limit: 3,
            ...(after === undefined ? {} : { after }),
          }),
        );
        seen.push(...page.rows.map((row) => row.id));
        after = page.next;
        pages++;
      } while (after !== undefined && pages < 10);
      expect(seen).toEqual([
        ...Array.from({ length: 7 }, (_, index) => `hot-comment-${6 - index}`),
        'post-hot',
      ]);
      const oldest = unwrapOk(
        await partition.page(mockLogger, {
          key: ['hot'],
          limit: 2,
          direction: 'ASC',
        }),
      );
      expect(oldest.rows.map((row) => row.id)).toEqual([
        'post-hot',
        'hot-comment-0',
      ]);
      const commentsOnly = unwrapOk(
        await partition.page(mockLogger, {
          key: ['hot'],
          limit: 2,
          types: ['COMMENT'],
        }),
      );
      expect(commentsOnly.rows.map((row) => row.type)).toEqual([
        'COMMENT',
        'COMMENT',
      ]);
      const bundle = unwrapOk(
        await partition.get(mockLogger, { key: ['other'] }),
      );
      expect(bundle.POST.map((row) => row.id)).toEqual(['post-other']);
      expect(bundle.COMMENT).toHaveLength(7);
    });
  });

  describe('Partition relationships', () => {
    test('having and lacking correlate through the partition index', async () => {
      const social = defineCollection('partition_relationship_contract')
        .addPartition('post', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post: ['postId'] },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post: ['parentPostId'] },
          discriminator: isComment,
        })
        .build();
      await social.initialize(mockLogger, driver, { createIfNotExists: true });
      const bound = social.bind(driver);
      for (const postId of ['a', 'b', 'c'])
        unwrapOk(
          await bound.models.POST.insert(mockLogger, {
            id: `post-${postId}`,
            type: 'POST',
            postId,
            authorId: 'author',
            status: 'published',
            title: postId,
            tags: [],
          }),
        );
      for (const [id, parentPostId, authorId] of [
        ['comment-1', 'a', 'reader'],
        ['comment-2', 'a', 'author'],
        ['comment-3', 'b', 'author'],
      ] as const)
        unwrapOk(
          await bound.models.COMMENT.insert(mockLogger, {
            id,
            type: 'COMMENT',
            parentPostId,
            authorId,
            content: id,
          }),
        );
      const byAuthor = {
        authorId: { operator: Operators.EQUAL, value: 'author' },
      } as const;
      const withComments = unwrapOk(
        await bound.models.POST.find(mockLogger, {
          filter: byAuthor,
          having: [{ partition: 'post', model: 'COMMENT' }],
        }),
      );
      expect(withComments.map((row) => row.id).sort()).toEqual([
        'post-a',
        'post-b',
      ]);
      const withoutComments = unwrapOk(
        await bound.models.POST.find(mockLogger, {
          filter: byAuthor,
          lacking: [{ partition: 'post', model: 'COMMENT' }],
        }),
      );
      expect(withoutComments.map((row) => row.id)).toEqual(['post-c']);
      const withReaderComments = unwrapOk(
        await bound.models.POST.find(mockLogger, {
          filter: byAuthor,
          having: [
            {
              partition: 'post',
              model: 'COMMENT',
              filter: {
                authorId: { operator: Operators.EQUAL, value: 'reader' },
              },
            },
          ],
        }),
      );
      expect(withReaderComments.map((row) => row.id)).toEqual(['post-a']);
    });
  });

  describe('Multiple partitions', () => {
    test('supports models in multiple partitions', async () => {
      const social = defineCollection('social_multi_partition_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addPartition('user_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byStatus: Index.value({ fields: ['status'] }) },
          partitions: {
            post_partition: ['postId'],
            user_partition: ['authorId'],
          },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: {},
          partitions: {
            post_partition: ['parentPostId'],
            user_partition: ['authorId'],
          },
          discriminator: isComment,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert posts by different users
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_1',
        type: 'POST',
        postId: 'p1',
        authorId: 'user_a',
        status: 'published',
        title: 'Post by A',
        tags: [],
      });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'post_2',
        type: 'POST',
        postId: 'p2',
        authorId: 'user_b',
        status: 'draft',
        title: 'Post by B',
        tags: [],
      });

      // Insert comments
      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_1',
        type: 'COMMENT',
        parentPostId: 'p1',
        authorId: 'user_b',
        content: "B commenting on A's post",
      });

      await social.bind(driver).models.COMMENT.insert(mockLogger, {
        id: 'comment_2',
        type: 'COMMENT',
        parentPostId: 'p2',
        authorId: 'user_a',
        content: "A commenting on B's post",
      });

      // Query by post_partition
      const post1Content = unwrapOk(
        await social
          .bind(driver)
          .partition('post_partition')
          .get(mockLogger, { key: ['p1'] }),
      );
      expect(post1Content.POST.map((row) => row.id)).toEqual(['post_1']);
      expect(post1Content.COMMENT.map((row) => row.id)).toEqual(['comment_1']);

      // Query by user_partition - get all content by user_a
      const userAContent = unwrapOk(
        await social
          .bind(driver)
          .partition('user_partition')
          .get(mockLogger, { key: ['user_a'] }),
      );
      expect(userAContent.POST.map((row) => row.id)).toEqual(['post_1']);
      expect(userAContent.COMMENT.map((row) => row.id)).toEqual(['comment_2']);

      // Query by user_partition - get all content by user_b
      const userBContent = unwrapOk(
        await social
          .bind(driver)
          .partition('user_partition')
          .get(mockLogger, { key: ['user_b'] }),
      );
      expect(userBContent.POST.map((row) => row.id)).toEqual(['post_2']);
      expect(userBContent.COMMENT.map((row) => row.id)).toEqual(['comment_1']);
    });
  });

  describe('upgrade() method', () => {
    test('keeps upgraded partition bundles complete and propagates unsupported search', async () => {
      const collection = defineCollection('upgrade_read_contract')
        .addPartition('post', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { titleSearch: Index.fullText({ fields: ['title'] }) },
          partitions: { post: ['postId'] },
          discriminator: isPost,
          upgrade: {
            mode: 'best_effort',
            fromVersion: 1,
            fromValueIndexes: ['authorId'] as const,
            fromDiscriminator: isPostV1,
            transform: (old: PostV1): Post => ({
              ...old,
              version: 2,
              status: 'draft',
            }),
            transformFilter: (filter: DalFilter) => filter,
          },
        })
        .build();
      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });
      const current = collection.bind(driver).models.POST;
      const inserted = await current.insertMany(
        mockLogger,
        Array.from({ length: 105 }, (_, index) => ({
          id: `current-${index}`,
          type: 'POST',
          postId: 'shared',
          authorId: 'author',
          status: 'published',
          title: 'matching text',
          tags: [],
        })),
      );
      if (inserted.isErr()) throw new Error(inserted.error.message);
      for (const row of inserted.value.value)
        if (row.status === 'rejected') throw row.reason;
      const old: PostV1 = {
        id: 'legacy',
        type: 'POST',
        version: 1,
        postId: 'shared',
        authorId: 'author',
        title: 'legacy text',
        tags: [],
        created: '2026-10-13T00:00:00.000Z',
        modified: '2026-10-13T00:00:00.000Z',
      };
      const legacy = await driver.insert(mockLogger, collection.name, old);
      if (legacy.isErr()) throw new Error(legacy.error.message);
      const bundle = unwrapOk(
        await collection
          .bind(driver)
          .partition('post')
          .get(mockLogger, { key: ['shared'] }),
      );
      expect(bundle.POST.map((row) => row.id).sort()).toEqual(
        [
          ...Array.from({ length: 105 }, (_, index) => `current-${index}`),
          'legacy',
        ].sort(),
      );
      expect(bundle.POST.find((row) => row.id === 'legacy')?.status).toBe(
        'draft',
      );
      const search = await current.find(mockLogger, {
        search: { index: 'titleSearch', text: 'absent', mode: 'all' },
        orderBy: 'relevance',
      });
      expect(search.isErr()).toBe(true);
      if (search.isErr()) expect(search.error.message).toContain('unsupported');
    });
    test('batch upgrades old-version records', async () => {
      const social = defineCollection('social_upgrade_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
          upgrade: {
            fromVersion: 1,
            fromValueIndexes: ['authorId'] as const,
            fromDiscriminator: isPostV1,
            transform: (old: PostV1): Post => ({
              ...old,
              status: 'draft',
            }),
            transformFilter: (filter: DalFilter) => filter,
          },
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // Insert old-version records directly via the driver (simulating pre-upgrade data)
      await db.execute(sql`
        INSERT INTO social_upgrade_test (id, type, version, created, modified, data)
        VALUES
          ('post_v1_1', 'POST', 1, NOW(), NOW(), '{"postId": "p1", "authorId": "user_1", "title": "Old Post 1", "tags": []}'::jsonb),
          ('post_v1_2', 'POST', 1, NOW(), NOW(), '{"postId": "p2", "authorId": "user_2", "title": "Old Post 2", "tags": []}'::jsonb),
          ('post_v1_3', 'POST', 1, NOW(), NOW(), '{"postId": "p3", "authorId": "user_1", "title": "Old Post 3", "tags": []}'::jsonb)
      `);

      // Step until complete, two rows at a time.
      const states: string[] = [];
      for (let step = 0; step < 5; step++) {
        const result = unwrapOk(
          await social.bind(driver).models.POST.upgrade.step(mockLogger, {
            maxRows: 2,
            maxBytes: 1024 * 1024,
          }),
        );
        states.push(result.state);
        if (result.state !== 'in-progress') break;
      }
      expect(states).toEqual(['in-progress', 'complete']);

      // Verify all records are now v2 with status field
      const allPosts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger),
      );
      expect(allPosts).toHaveLength(3);
      expect(allPosts.every((p) => p.version === 2)).toBe(true);
      expect(allPosts.every((p) => p.status === 'draft')).toBe(true);
    });

    test('reports no upgrade when none is declared', async () => {
      const social = defineCollection('social_no_upgrade_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 1,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      const result = unwrapOk(
        await social
          .bind(driver)
          .models.POST.upgrade.step(mockLogger, { maxRows: 10, maxBytes: 1 }),
      );
      expect(result.state).toBe('none');
    });

    test('a stored version without an upgrade is absent from id, exists and query reads', async () => {
      const social = defineCollection('social_stale_version_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();
      await social.initialize(mockLogger, driver, { createIfNotExists: true });
      await db.execute(sql`
        INSERT INTO social_stale_version_test (id, type, version, created, modified, data)
        VALUES ('post_stale_1', 'POST', 1, NOW(), NOW(), '{"postId": "p1", "authorId": "user_1", "status": "draft", "title": "Stale", "tags": []}'::jsonb)
      `);
      const posts = social.bind(driver).models.POST;

      expect(
        unwrapOk(await posts.get(mockLogger, 'post_stale_1')),
      ).toBeUndefined();
      // The raw row is present; the model handle agrees with get.
      expect(
        unwrapOk(
          await driver.exists(
            mockLogger,
            'social_stale_version_test',
            'post_stale_1',
          ),
        ),
      ).toBe(true);
      expect(unwrapOk(await posts.exists(mockLogger, 'post_stale_1'))).toBe(
        false,
      );
      expect(
        unwrapOk(await posts.getMany(mockLogger, ['post_stale_1'])),
      ).toEqual([]);
      expect(
        unwrapOk(
          await posts.find(mockLogger, {
            filter: {
              authorId: { operator: Operators.EQUAL, value: 'user_1' },
            },
          }),
        ),
      ).toEqual([]);
    });
  });

  describe('insertMany', () => {
    test('inserts multiple records in batch', async () => {
      const social = defineCollection('social_insertmany_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      const posts = [
        {
          id: 'post_1',
          type: 'POST' as const,
          postId: 'p1',
          authorId: 'user_1',
          status: 'published' as const,
          title: 'Post 1',
          tags: [],
        },
        {
          id: 'post_2',
          type: 'POST' as const,
          postId: 'p2',
          authorId: 'user_2',
          status: 'draft' as const,
          title: 'Post 2',
          tags: [],
        },
        {
          id: 'post_3',
          type: 'POST' as const,
          postId: 'p3',
          authorId: 'user_1',
          status: 'published' as const,
          title: 'Post 3',
          tags: [],
        },
      ];

      const results = unwrapOk(
        await social.bind(driver).models.POST.insertMany(mockLogger, posts),
      );

      expect(results).toHaveLength(3);
      expect(results.every((r) => r.status === 'fulfilled')).toBe(true);

      // Verify all were inserted
      const allPosts = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger),
      );
      expect(allPosts).toHaveLength(3);
    });
  });

  describe('bind(tx) — the only way to join a transaction', () => {
    test('bound clocks stamp every write path independently and preserve created', async () => {
      const social = defineCollection('social_bound_clock_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .build();
      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'clock-replace',
        type: 'POST',
        postId: 'replace',
        authorId: 'seed',
        status: 'draft',
        title: 'before replace',
        tags: [],
      });
      const seeded = unwrapOk(
        await social.bind(driver).models.POST.get(mockLogger, 'clock-replace'),
      );
      if (!seeded) throw new Error('expected replace target to exist');

      const firstClock = new Date('2026-02-03T04:05:06.000Z');
      const secondClock = new Date('2027-08-09T10:11:12.000Z');
      const expectClock = (value: string | undefined, clock: Date) => {
        if (value === undefined) throw new Error('expected timestamp');
        expect(new Date(value).getTime()).toBe(clock.getTime());
      };
      {
        await using firstTx = await driver.beginTransaction();
        const first = social.bind(firstTx, { now: () => firstClock });

        await first.models.POST.insert(mockLogger, {
          id: 'clock-insert',
          type: 'POST',
          postId: 'insert',
          authorId: 'first',
          status: 'draft',
          title: 'insert',
          tags: [],
        });
        await first.models.POST.insertMany(mockLogger, [
          {
            id: 'clock-batch-one',
            type: 'POST',
            postId: 'batch-one',
            authorId: 'first',
            status: 'published',
            title: 'batch one',
            tags: [],
          },
          {
            id: 'clock-batch-two',
            type: 'POST',
            postId: 'batch-two',
            authorId: 'first',
            status: 'published',
            title: 'batch two',
            tags: [],
          },
        ]);
        await first.models.POST.replace(
          mockLogger,
          { ...seeded.value, title: 'replaced', status: 'published' },
          { cas: seeded.cas },
        );
        await first.models.POST.upsert(mockLogger, {
          id: 'clock-upsert',
          type: 'POST',
          postId: 'upsert',
          authorId: 'first',
          status: 'draft',
          title: 'upsert',
          tags: [],
        });
        const secondInSameTx = social.bind(firstTx, { now: () => secondClock });
        await secondInSameTx.models.POST.insert(mockLogger, {
          id: 'clock-second-handle',
          type: 'POST',
          postId: 'second-handle',
          authorId: 'second',
          status: 'draft',
          title: 'second handle',
          tags: [],
        });
        await first.models.POST.insert(mockLogger, {
          id: 'clock-after-second-handle',
          type: 'POST',
          postId: 'after-second-handle',
          authorId: 'first',
          status: 'draft',
          title: 'first after second',
          tags: [],
        });
        const afterSecond = unwrapOk(
          await first.models.POST.get(mockLogger, 'clock-after-second-handle'),
        );
        expectClock(afterSecond?.value.created, firstClock);
        expectClock(afterSecond?.value.modified, firstClock);
        const secondHandleRow = unwrapOk(
          await secondInSameTx.models.POST.get(
            mockLogger,
            'clock-second-handle',
          ),
        );
        expectClock(secondHandleRow?.value.created, secondClock);
        expectClock(secondHandleRow?.value.modified, secondClock);

        for (const id of [
          'clock-insert',
          'clock-batch-one',
          'clock-batch-two',
          'clock-upsert',
        ]) {
          const row = unwrapOk(await first.models.POST.get(mockLogger, id));
          expectClock(row?.value.created, firstClock);
          expectClock(row?.value.modified, firstClock);
        }
        const replaced = unwrapOk(
          await first.models.POST.get(mockLogger, 'clock-replace'),
        );
        expect(replaced?.value.created).toBe(seeded.value.created);
        expectClock(replaced?.value.modified, firstClock);
        unwrapOk(await firstTx.commit());
      }
      {
        await using secondTx = await driver.beginTransaction();
        const second = social.bind(secondTx, { now: () => secondClock });

        await second.models.POST.upsert(mockLogger, {
          id: 'clock-upsert',
          type: 'POST',
          postId: 'upsert',
          authorId: 'second',
          status: 'published',
          title: 'upsert updated',
          tags: [],
        });
        const updated = unwrapOk(
          await second.models.POST.get(mockLogger, 'clock-upsert'),
        );
        expectClock(updated?.value.created, firstClock);
        expectClock(updated?.value.modified, secondClock);

        const softDeleteResult = unwrapOk(
          await second.models.POST.remove(mockLogger, 'clock-insert'),
        );
        expect(softDeleteResult.removed).toBe(true);
        const hidden = unwrapOk(
          await second.models.POST.get(mockLogger, 'clock-insert'),
        );
        expect(hidden).toBeUndefined();
        unwrapOk(await secondTx.commit());
      }

      const rawRows = (
        await db.execute(
          sql`SELECT created, modified, deleted FROM social_bound_clock_test WHERE id = 'clock-insert'`,
        )
      ).rows;
      const deletedRow = rawRows[0];
      if (!deletedRow) throw new Error('expected soft-deleted row');
      expect(new Date(String(deletedRow['created'])).toISOString()).toBe(
        firstClock.toISOString(),
      );
      expect(new Date(String(deletedRow['modified'])).toISOString()).toBe(
        secondClock.toISOString(),
      );
      expect(new Date(String(deletedRow['deleted'])).toISOString()).toBe(
        secondClock.toISOString(),
      );
    });

    describe('read paths: in-tx visibility of uncommitted writes', () => {
      test('get', async () => {
        const social = defineCollection('social_bind_get_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        await bound.models.POST.insert(mockLogger, {
          id: 'bind_get_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'draft',
          title: 'bind get',
          tags: [],
        });

        const inTx = unwrapOk(
          await bound.models.POST.get(mockLogger, 'bind_get_1'),
        );
        expect(inTx).toBeDefined();
        expect(inTx?.value.title).toBe('bind get');
      });

      test('getMany', async () => {
        const social = defineCollection('social_bind_getmany_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        await bound.models.POST.insertMany(mockLogger, [
          {
            id: 'bind_getmany_1',
            type: 'POST',
            postId: 'p1',
            authorId: 'user_1',
            status: 'draft',
            title: 'bind getMany 1',
            tags: [],
          },
          {
            id: 'bind_getmany_2',
            type: 'POST',
            postId: 'p2',
            authorId: 'user_1',
            status: 'draft',
            title: 'bind getMany 2',
            tags: [],
          },
        ]);

        const inTx = unwrapOk(
          await bound.models.POST.getMany(mockLogger, [
            'bind_getmany_1',
            'bind_getmany_2',
          ]),
        );
        expect(inTx).toHaveLength(2);
      });

      test('find', async () => {
        const social = defineCollection('social_bind_find_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        await bound.models.POST.insert(mockLogger, {
          id: 'bind_find_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'bind_find_author',
          status: 'draft',
          title: 'bind find',
          tags: [],
        });

        const inTx = unwrapOk(
          await bound.models.POST.find(mockLogger, {
            filter: {
              authorId: {
                operator: Operators.EQUAL,
                value: 'bind_find_author',
              },
            },
          }),
        );
        expect(inTx.map((p) => p.id)).toEqual(['bind_find_1']);
      });

      test('findOne', async () => {
        const social = defineCollection('social_bind_findone_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        await bound.models.POST.insert(mockLogger, {
          id: 'bind_findone_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'bind_findone_author',
          status: 'draft',
          title: 'bind findOne',
          tags: [],
        });

        const inTx = unwrapOk(
          await bound.models.POST.findOne(mockLogger, {
            filter: {
              authorId: {
                operator: Operators.EQUAL,
                value: 'bind_findone_author',
              },
            },
          }),
        );
        expect(inTx?.id).toBe('bind_findone_1');
      });

      test('exists', async () => {
        const social = defineCollection('social_bind_exists_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        expect(
          (
            await bound.models.POST.exists(mockLogger, 'bind_exists_1')
          )._unsafeUnwrap().value,
        ).toBe(false);

        await bound.models.POST.insert(mockLogger, {
          id: 'bind_exists_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'draft',
          title: 'bind exists',
          tags: [],
        });

        expect(
          (
            await bound.models.POST.exists(mockLogger, 'bind_exists_1')
          )._unsafeUnwrap().value,
        ).toBe(true);
      });

      test('countFiltered', async () => {
        const social = defineCollection('social_bind_countfiltered_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        const countBefore = unwrapOk(
          await bound.models.POST.count(mockLogger, {
            filter: {
              authorId: {
                operator: Operators.EQUAL,
                value: 'bind_countfiltered_author',
              },
            },
          }),
        );
        expect(countBefore).toBe(0);

        await bound.models.POST.insert(mockLogger, {
          id: 'bind_countfiltered_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'bind_countfiltered_author',
          status: 'draft',
          title: 'bind countFiltered',
          tags: [],
        });

        const countAfter = unwrapOk(
          await bound.models.POST.count(mockLogger, {
            filter: {
              authorId: {
                operator: Operators.EQUAL,
                value: 'bind_countfiltered_author',
              },
            },
          }),
        );
        expect(countAfter).toBe(1);
      });
    });

    describe('write paths: in-tx effect, commit persistence, and (fresh tx) rollback invisibility', () => {
      test('insert', async () => {
        const social = defineCollection('social_bind_insert_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        // Commit path.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.insert(mockLogger, {
            id: 'bind_insert_commit',
            type: 'POST',
            postId: 'p1',
            authorId: 'user_1',
            status: 'draft',
            title: 'insert commit',
            tags: [],
          });

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_insert_commit'),
          );
          expect(inTx).toBeDefined();

          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_insert_commit'),
        );
        expect(afterCommit?.value.title).toBe('insert commit');

        // Rollback path — a fresh tx.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.insert(mockLogger, {
            id: 'bind_insert_rollback',
            type: 'POST',
            postId: 'p2',
            authorId: 'user_1',
            status: 'draft',
            title: 'insert rollback',
            tags: [],
          });

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_insert_rollback'),
          );
          expect(inTx).toBeDefined();

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_insert_rollback'),
        );
        expect(afterRollback).toBeUndefined();
      });

      test('insertMany', async () => {
        const social = defineCollection('social_bind_insertmany_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        // Commit path.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.insertMany(mockLogger, [
            {
              id: 'bind_insertmany_commit_1',
              type: 'POST',
              postId: 'p1',
              authorId: 'user_1',
              status: 'draft',
              title: 'insertMany commit 1',
              tags: [],
            },
            {
              id: 'bind_insertmany_commit_2',
              type: 'POST',
              postId: 'p2',
              authorId: 'user_1',
              status: 'draft',
              title: 'insertMany commit 2',
              tags: [],
            },
          ]);

          const inTx = unwrapOk(
            await bound.models.POST.getMany(mockLogger, [
              'bind_insertmany_commit_1',
              'bind_insertmany_commit_2',
            ]),
          );
          expect(inTx).toHaveLength(2);
          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.getMany(mockLogger, [
              'bind_insertmany_commit_1',
              'bind_insertmany_commit_2',
            ]),
        );
        expect(afterCommit).toHaveLength(2);

        // Rollback path — a fresh tx.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.insertMany(mockLogger, [
            {
              id: 'bind_insertmany_rollback_1',
              type: 'POST',
              postId: 'p3',
              authorId: 'user_1',
              status: 'draft',
              title: 'insertMany rollback',
              tags: [],
            },
          ]);

          const inTx = unwrapOk(
            await bound.models.POST.getMany(mockLogger, [
              'bind_insertmany_rollback_1',
            ]),
          );
          expect(inTx).toHaveLength(1);

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.getMany(mockLogger, ['bind_insertmany_rollback_1']),
        );
        expect(afterRollback).toHaveLength(0);
      });

      test('replace (CAS)', async () => {
        const social = defineCollection('social_bind_replace_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_replace_commit',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'draft',
          title: 'original commit',
          tags: [],
        });
        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_replace_rollback',
          type: 'POST',
          postId: 'p2',
          authorId: 'user_1',
          status: 'draft',
          title: 'original rollback',
          tags: [],
        });

        // Commit path.
        {
          const current = unwrapOk(
            await social
              .bind(driver)
              .models.POST.get(mockLogger, 'bind_replace_commit'),
          );
          if (!current) throw new Error('expected row to exist');

          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.replace(
            mockLogger,
            { ...current.value, title: 'replaced in tx', status: 'published' },
            { cas: current.cas },
          );

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_replace_commit'),
          );
          expect(inTx?.value.title).toBe('replaced in tx');
          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_replace_commit'),
        );
        expect(afterCommit?.value.title).toBe('replaced in tx');
        expect(afterCommit?.value.status).toBe('published');

        // Rollback path — a fresh tx.
        {
          const current = unwrapOk(
            await social
              .bind(driver)
              .models.POST.get(mockLogger, 'bind_replace_rollback'),
          );
          if (!current) throw new Error('expected row to exist');

          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.replace(
            mockLogger,
            { ...current.value, title: 'should be rolled back' },
            { cas: current.cas },
          );

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_replace_rollback'),
          );
          expect(inTx?.value.title).toBe('should be rolled back');

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_replace_rollback'),
        );
        expect(afterRollback?.value.title).toBe('original rollback');
      });

      test('upsert', async () => {
        const social = defineCollection('social_bind_upsert_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: {
              byAuthor: Index.value({ fields: ['authorId'] }),
              byStatus: Index.value({ fields: ['status'] }),
            },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        // Commit path.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.upsert(mockLogger, {
            id: 'bind_upsert_commit',
            type: 'POST',
            postId: 'p1',
            authorId: 'user_1',
            status: 'draft',
            title: 'upsert commit',
            tags: [],
          });

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_upsert_commit'),
          );
          expect(inTx?.value.title).toBe('upsert commit');
          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_upsert_commit'),
        );
        expect(afterCommit?.value.title).toBe('upsert commit');

        // Rollback path — a fresh tx.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.upsert(mockLogger, {
            id: 'bind_upsert_rollback',
            type: 'POST',
            postId: 'p2',
            authorId: 'user_1',
            status: 'draft',
            title: 'upsert rollback',
            tags: [],
          });

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_upsert_rollback'),
          );
          expect(inTx?.value.title).toBe('upsert rollback');

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_upsert_rollback'),
        );
        expect(afterRollback).toBeUndefined();
      });

      test('remove', async () => {
        const social = defineCollection('social_bind_remove_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_remove_commit',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'draft',
          title: 'to remove, commit',
          tags: [],
        });
        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_remove_rollback',
          type: 'POST',
          postId: 'p2',
          authorId: 'user_1',
          status: 'draft',
          title: 'to remove, rollback',
          tags: [],
        });

        // Commit path.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.remove(mockLogger, 'bind_remove_commit');

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_remove_commit'),
          );
          expect(inTx).toBeUndefined();
          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_remove_commit'),
        );
        expect(afterCommit).toBeUndefined();

        // Rollback path — a fresh tx.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.remove(mockLogger, 'bind_remove_rollback');

          const inTx = unwrapOk(
            await bound.models.POST.get(mockLogger, 'bind_remove_rollback'),
          );
          expect(inTx).toBeUndefined();

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_remove_rollback'),
        );
        expect(afterRollback).toBeDefined();
        expect(afterRollback?.value.id).toBe('bind_remove_rollback');
      });

      test('softDelete(id)', async () => {
        const social = defineCollection('social_bind_softdelete_id_test')
          .addPartition('post_partition', { key: [Key.text()] })
          .addModel('POST', {
            version: 2,
            indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
            partitions: { post_partition: ['postId'] },
            discriminator: isPost,
          })
          .build();
        await social.initialize(mockLogger, driver, {
          createIfNotExists: true,
        });

        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_softdelete_id_commit',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'draft',
          title: 'softDelete(id), commit',
          tags: [],
        });
        await social.bind(driver).models.POST.insert(mockLogger, {
          id: 'bind_softdelete_id_rollback',
          type: 'POST',
          postId: 'p2',
          authorId: 'user_1',
          status: 'draft',
          title: 'softDelete(id), rollback',
          tags: [],
        });

        // Commit path.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.remove(
            mockLogger,
            'bind_softdelete_id_commit',
          );

          const inTx = unwrapOk(
            await bound.models.POST.get(
              mockLogger,
              'bind_softdelete_id_commit',
            ),
          );
          expect(inTx).toBeUndefined();
          unwrapOk(await tx.commit());
        }

        const afterCommit = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_softdelete_id_commit'),
        );
        expect(afterCommit).toBeUndefined();

        // Rollback path — a fresh tx.
        {
          await using tx = await driver.beginTransaction();
          const bound = social.bind(tx);

          await bound.models.POST.remove(
            mockLogger,
            'bind_softdelete_id_rollback',
          );

          const inTx = unwrapOk(
            await bound.models.POST.get(
              mockLogger,
              'bind_softdelete_id_rollback',
            ),
          );
          expect(inTx).toBeUndefined();

          await tx.rollback();
        }

        const afterRollback = unwrapOk(
          await social
            .bind(driver)
            .models.POST.get(mockLogger, 'bind_softdelete_id_rollback'),
        );
        expect(afterRollback).toBeDefined();
        expect(afterRollback?.value.id).toBe('bind_softdelete_id_rollback');
      });
    });

    test('multiple model operations in a single bound transaction', async () => {
      const social = defineCollection('social_bind_multi_model_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['postId'] },
          discriminator: isPost,
        })
        .addModel('COMMENT', {
          version: 1,
          indexes: { byAuthor: Index.value({ fields: ['authorId'] }) },
          partitions: { post_partition: ['parentPostId'] },
          discriminator: isComment,
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      {
        await using tx = await driver.beginTransaction();
        const bound = social.bind(tx);

        await bound.models.POST.insert(mockLogger, {
          id: 'post_bind_multi_1',
          type: 'POST',
          postId: 'p1',
          authorId: 'user_1',
          status: 'published',
          title: 'Post with comments',
          tags: [],
        });

        await bound.models.COMMENT.insert(mockLogger, {
          id: 'comment_bind_multi_1',
          type: 'COMMENT',
          parentPostId: 'p1',
          authorId: 'user_2',
          content: 'First comment',
        });

        await bound.models.COMMENT.insert(mockLogger, {
          id: 'comment_bind_multi_2',
          type: 'COMMENT',
          parentPostId: 'p1',
          authorId: 'user_3',
          content: 'Second comment',
        });
        unwrapOk(await tx.commit());
      }

      const post = unwrapOk(
        await social
          .bind(driver)
          .models.POST.get(mockLogger, 'post_bind_multi_1'),
      );
      expect(post).toBeDefined();

      const comments = unwrapOk(
        await social.bind(driver).models.COMMENT.find(mockLogger),
      );
      expect(comments).toHaveLength(2);
    });
  });

  describe('countFiltered, softDelete, and array-index filters', () => {
    test('countFiltered matches find for the same filter', async () => {
      const social = defineCollection('social_countfiltered_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byAuthorStatus: Index.value({ fields: ['authorId', 'status'] }),
            byStatus: Index.value({ fields: ['status'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: discriminatorByType<Post>('POST'),
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'count_p1',
        type: 'POST',
        postId: 'count_p1',
        authorId: 'count_author',
        status: 'published',
        title: 'x',
        tags: [],
      });
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'count_p2',
        type: 'POST',
        postId: 'count_p2',
        authorId: 'count_author',
        status: 'published',
        title: 'x',
        tags: [],
      });
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'count_p3',
        type: 'POST',
        postId: 'count_p3',
        authorId: 'count_author',
        status: 'draft',
        title: 'x',
        tags: [],
      });

      const found = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'count_author' },
            status: { operator: Operators.EQUAL, value: 'published' },
          },
        }),
      );
      const counted = unwrapOk(
        await social.bind(driver).models.POST.count(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'count_author' },
            status: { operator: Operators.EQUAL, value: 'published' },
          },
        }),
      );

      expect(found).toHaveLength(2);
      expect(counted).toBe(found.length);
    });

    test('bounded removal soft-deletes the oldest matching rows, and purge physically removes tombstones past their grace (PostgreSQL)', async () => {
      type Event = ModelBase & {
        type: 'EVENT';
        streamKey: string;
        timestamp: string;
      };
      const collection = defineCollection('bounded_removal_pg')
        .addModel('EVENT', {
          version: 1,
          indexes: {
            byStreamTimestamp: Index.value({
              fields: ['streamKey', 'timestamp'],
            }),
          },
          partitions: {},
          discriminator: discriminatorByType<Event>('EVENT'),
        })
        .build();
      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });
      const events = collection.bind(driver).models.EVENT;
      for (let index = 0; index < 6; index += 1)
        for (const streamKey of ['a', 'b'])
          unwrapOk(
            await events.insert(mockLogger, {
              id: `${streamKey}:${index}`,
              type: 'EVENT',
              streamKey,
              timestamp: `2026-08-27T00:00:0${index}.000Z`,
            }),
          );
      const expired = {
        filter: {
          streamKey: { operator: Operators.EQUAL, value: 'a' },
          timestamp: {
            operator: Operators.LESS_THAN,
            value: '2026-08-27T00:00:05.000Z',
          },
        },
        orderBy: { field: 'timestamp', direction: 'ASC' },
        limit: 2,
      } as const;
      const marked = [];
      for (let pass = 0; pass < 4; pass += 1)
        marked.push(
          unwrapOk(await events.removeWhere(mockLogger, expired)).affected,
        );
      expect(marked).toEqual([2, 2, 1, 0]);
      expect(
        unwrapOk(
          await events.find(mockLogger, {
            filter: { streamKey: { operator: Operators.EQUAL, value: 'a' } },
          }),
        ).map((row) => row.id),
      ).toEqual(['a:5']);
      const purge = async (deletedBefore: string) =>
        unwrapOk(
          await driver.purgeDeleted(mockLogger, 'bounded_removal_pg', 'EVENT', {
            filter: { streamKey: { operator: Operators.EQUAL, value: 'a' } },
            deletedBefore,
            orderBy: { field: 'timestamp', direction: 'ASC' },
            limit: 3,
          }),
        ).removed;
      expect(await purge('2000-01-01T00:00:00.000Z')).toBe(0);
      expect([
        await purge('2999-01-01T00:00:00.000Z'),
        await purge('2999-01-01T00:00:00.000Z'),
      ]).toEqual([3, 2]);
      expect(
        unwrapOk(await events.get(mockLogger, 'a:0', { includeDeleted: true })),
      ).toBeUndefined();
      expect(unwrapOk(await events.count(mockLogger))).toBe(7);

      // An order that names the id is kept: the highest id goes, not the lowest.
      const stamp = new Date().toISOString();
      unwrapOk(
        await driver.bulkUpdate<Event & ModelBase>(
          mockLogger,
          'bounded_removal_pg',
          'EVENT',
          { streamKey: { operator: Operators.EQUAL, value: 'b' } },
          { deleted: stamp, modified: stamp },
          { orderBy: { field: 'id', direction: 'DESC' }, limit: 1 },
        ),
      );
      expect(
        unwrapOk(
          await events.find(mockLogger, {
            filter: { streamKey: { operator: Operators.EQUAL, value: 'b' } },
          }),
        )
          .map((row) => row.id)
          .sort(),
      ).toEqual(['b:0', 'b:1', 'b:2', 'b:3', 'b:4']);
      // A limit that is not a positive integer is refused, not read as "all".
      for (const limit of [Number.POSITIVE_INFINITY, 0, 1.5])
        expect(
          (await events.removeWhere(mockLogger, { ...expired, limit })).isErr(),
        ).toBe(true);
      expect(unwrapOk(await events.count(mockLogger))).toBe(6);
    });

    test('SQL published-post scope agrees across reads, counts and retained removal with rollback and restoration', async () => {
      const collection = defineCollection('filtered_removal_test')
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthorStatus: Index.value({ fields: ['authorId', 'status'] }),
          },
          partitions: {},
          discriminator: discriminatorByType<Post>('POST'),
        })
        .build();
      await collection.initialize(mockLogger, driver, {
        createIfNotExists: true,
      });
      const posts = collection.bind(driver).models.POST;
      for (const [id, authorId, status] of [
        ['selected-a', 'owner', 'published'],
        ['selected-b', 'owner', 'published'],
        ['draft', 'owner', 'draft'],
        ['foreign', 'other', 'published'],
      ] as const) {
        unwrapOk(
          await posts.insert(mockLogger, {
            id,
            type: 'POST',
            postId: id,
            authorId,
            status,
            title: id,
            tags: [],
          }),
        );
      }
      unwrapOk(
        await driver.insert(mockLogger, 'filtered_removal_test', {
          id: 'old-version',
          type: 'POST',
          version: 1,
          postId: 'old-version',
          authorId: 'owner',
          status: 'published',
          title: 'old',
          tags: [],
          created: '2026-01-01T00:00:00.000Z',
          modified: '2026-01-01T00:00:00.000Z',
        }),
      );
      const query = {
        filter: {
          authorId: { operator: Operators.EQUAL, value: 'owner' },
          status: { operator: Operators.EQUAL, value: 'published' },
        },
      } as const;
      expect(
        new Set(
          unwrapOk(await posts.find(mockLogger, query)).map((row) => row.id),
        ),
      ).toEqual(new Set(['selected-a', 'selected-b']));
      expect(unwrapOk(await posts.count(mockLogger, query))).toBe(2);
      const tx = await driver.beginTransaction();
      const transactional = collection.bind(tx).models.POST;
      expect(
        unwrapOk(await transactional.removeWhere(mockLogger, query)),
      ).toEqual({ affected: 2 });
      expect(unwrapOk(await transactional.count(mockLogger, query))).toBe(0);
      unwrapOk(await tx.rollback());
      expect(unwrapOk(await posts.count(mockLogger, query))).toBe(2);
      expect(unwrapOk(await posts.removeWhere(mockLogger, query))).toEqual({
        affected: 2,
      });
      expect(unwrapOk(await posts.find(mockLogger, query))).toEqual([]);
      expect(
        new Set(unwrapOk(await posts.find(mockLogger)).map((row) => row.id)),
      ).toEqual(new Set(['draft', 'foreign']));
      const retained = unwrapOk(
        await posts.get(mockLogger, 'selected-a', { includeDeleted: true }),
      );
      expect(retained?.value.type).toBe('POST');
      expect(retained?.value.title).toBe('selected-a');
      expect(unwrapOk(await posts.removeWhere(mockLogger, query))).toEqual({
        affected: 0,
      });
      expect(
        unwrapOk(
          await posts.get(mockLogger, 'selected-a', { includeDeleted: true }),
        ),
      ).toEqual(retained);
      expect(
        unwrapOk(
          await driver.get(mockLogger, 'filtered_removal_test', 'old-version'),
        )?.value.version,
      ).toBe(1);
      if (!retained) throw new Error('Missing retained row');
      unwrapOk(
        await posts.restore(mockLogger, 'selected-a', { cas: retained.cas }),
      );
      expect(
        unwrapOk(await posts.find(mockLogger, query)).map((row) => row.id),
      ).toEqual(['selected-a']);
    });

    test('softDelete(id) hides the row from every ModelDAL, transaction, and collection read path', async () => {
      const social = defineCollection('social_softdelete_id_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byStatus: Index.value({ fields: ['status'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: discriminatorByType<Post>('POST'),
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      // softdel_id_target is the ONLY member of its partition — softDelete
      // must make that partition value disappear from
      // listDistinctPartitionValues, not merely hide it from find/get.
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'softdel_id_target',
        type: 'POST',
        postId: 'softdel_partition_sole',
        authorId: 'softdel_author',
        status: 'draft',
        title: 'target',
        tags: ['x'],
      });
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'softdel_id_sibling',
        type: 'POST',
        postId: 'softdel_partition_shared',
        authorId: 'softdel_author',
        status: 'draft',
        title: 'sibling',
        tags: ['y'],
      });

      const softDeleteResult = unwrapOk(
        await social
          .bind(driver)
          .models.POST.remove(mockLogger, 'softdel_id_target'),
      );
      expect(softDeleteResult.removed).toBe(true);

      // ModelDAL.find / findOne
      const findResult = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'softdel_author' },
          },
        }),
      );
      expect(findResult.map((p) => p.id)).toEqual(['softdel_id_sibling']);

      const findOneResult = unwrapOk(
        await social.bind(driver).models.POST.findOne(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'softdel_author' },
          },
        }),
      );
      expect(findOneResult?.id).toBe('softdel_id_sibling');

      // ModelDAL.get / getMany / exists
      const getResult = unwrapOk(
        await social
          .bind(driver)
          .models.POST.get(mockLogger, 'softdel_id_target'),
      );
      expect(getResult).toBeUndefined();

      const getManyResult = unwrapOk(
        await social
          .bind(driver)
          .models.POST.getMany(mockLogger, [
            'softdel_id_target',
            'softdel_id_sibling',
          ]),
      );
      expect(getManyResult.map((r) => r.value.id)).toEqual([
        'softdel_id_sibling',
      ]);

      expect(
        (
          await social
            .bind(driver)
            .models.POST.exists(mockLogger, 'softdel_id_target')
        )._unsafeUnwrap().value,
      ).toBe(false);

      // ModelDAL.countFiltered
      const countResult = unwrapOk(
        await social.bind(driver).models.POST.count(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'softdel_author' },
          },
        }),
      );
      expect(countResult).toBe(1);

      // Transaction get/find/exists — a fresh transaction opened AFTER the
      // (already-committed, non-tx) softDelete must also hide the row.
      {
        await using tx = await driver.beginTransaction();

        const txGet = await tx.get<Post>(
          mockLogger,
          'social_softdelete_id_test',
          'softdel_id_target',
        );
        if (txGet.isErr()) throw txGet.error;
        expect(txGet.value.value).toBeUndefined();

        const txFind = await tx.find<Post>(
          mockLogger,
          'social_softdelete_id_test',
          'POST',
          {
            filter: {
              authorId: { operator: Operators.EQUAL, value: 'softdel_author' },
            },
          },
        );
        if (txFind.isErr()) throw txFind.error;
        expect(txFind.value.value.map((p) => p.id)).toEqual([
          'softdel_id_sibling',
        ]);

        const txExists = await tx.exists(
          mockLogger,
          'social_softdelete_id_test',
          'softdel_id_target',
        );
        expect(txExists._unsafeUnwrap().value).toBe(false);

        const txGetMany = await tx.getMany<Post>(
          mockLogger,
          'social_softdelete_id_test',
          ['softdel_id_target', 'softdel_id_sibling'],
        );
        if (txGetMany.isErr()) throw txGetMany.error;
        expect(txGetMany.value.value.map((r) => r.value.id)).toEqual([
          'softdel_id_sibling',
        ]);
      }

      // Complete bundles exclude retained tombstones by default.
      const byPartition = unwrapOk(
        await social
          .bind(driver)
          .partition('post_partition')
          .get(mockLogger, { key: ['softdel_partition_sole'] }),
      );
      expect(byPartition).toEqual({ POST: [] });

      // Collection-level listDistinctPartitionValues: the sole-member
      // partition value must disappear entirely.
      const distinctValues = unwrapOk(
        await social
          .bind(driver)
          .listDistinctPartitionValues(mockLogger, 'post_partition'),
      );
      expect(distinctValues).not.toContain('softdel_partition_sole');
      expect(distinctValues).toContain('softdel_partition_shared');
    });

    test('anyIn/everyIn array-index filters use corrected containment semantics through ModelDAL', async () => {
      const social = defineCollection('social_arrayfilter_modeldal_test')
        .addPartition('post_partition', { key: [Key.text()] })
        .addModel('POST', {
          version: 2,
          indexes: {
            byAuthor: Index.value({ fields: ['authorId'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
          partitions: { post_partition: ['postId'] },
          discriminator: discriminatorByType<Post>('POST'),
        })
        .build();

      await social.initialize(mockLogger, driver, { createIfNotExists: true });

      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'arr_partial',
        type: 'POST',
        postId: 'arr_p1',
        authorId: 'arr_author',
        status: 'draft',
        title: 'partial',
        tags: ['a'],
      });
      await social.bind(driver).models.POST.insert(mockLogger, {
        id: 'arr_full',
        type: 'POST',
        postId: 'arr_p2',
        authorId: 'arr_author',
        status: 'draft',
        title: 'full',
        tags: ['a', 'b'],
      });

      const anyInResult = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'arr_author' },
          },
          refine: { tags: { operator: Operators.ANY_IN, values: ['b'] } },
        }),
      );
      expect(anyInResult.map((p) => p.id)).toEqual(['arr_full']);

      // Canonical everyIn: column contains EVERY requested value. Row ['a']
      // does NOT contain 'b' -> excluded. This is the counterexample the
      // goal names: row ⊇ values (corrected), not row ⊆ values (the old,
      // inverted drizzle semantics).
      const everyInResult = unwrapOk(
        await social.bind(driver).models.POST.find(mockLogger, {
          filter: {
            authorId: { operator: Operators.EQUAL, value: 'arr_author' },
          },
          refine: {
            tags: { operator: Operators.EVERY_IN, values: ['a', 'b'] },
          },
        }),
      );
      expect(everyInResult.map((p) => p.id)).toEqual(['arr_full']);
      expect(everyInResult.map((p) => p.id)).not.toContain('arr_partial');
    });
  });
});
