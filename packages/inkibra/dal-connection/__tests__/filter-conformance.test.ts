/**
 * Matcher <-> SQL conformance suite.
 *
 * For every canonical `@inkibra/filters` operator, the SAME filter
 * expression runs through `matchesFilter` over a small in-memory seed row
 * set AND through a bound model's `find` against pglite (real Postgres WHERE
 * translation) over the SAME rows inserted into a real collection. Each
 * case asserts a structural guard (its oracle result is a proper,
 * non-degenerate subset of the seed — never all rows, never none), then
 * matcher-vs-oracle, SQL-vs-oracle, and matcher-vs-SQL directly — a
 * divergence on any supported operator fails the suite.
 *
 * Organized as small per-family mini-seeds (`conformance(blockName, rows,
 * cases)`, one fresh pglite collection per block) rather than one shared
 * 17-row fixture set: each block's rows exist only to discriminate that
 * family's operators, named for what they mean in the block ('below' /
 * 'boundary' / 'above', 'true_row' / 'no_active', 'partial' / 'full' /
 * 'none', ...). Discriminating operator pairs (`gt`/`gte`, `anyIn`/
 * `everyIn`, `in`/`notIn`, `likeAnd`/`likeOr`, between-bound inclusivity)
 * sit adjacent over the same mini-seed, so the seed itself proves they
 * diverge — no separate meta-test needed.
 *
 * A module-level `coveredOperators` ledger, populated as `conformance()`
 * registers cases, backs a closing test asserting the union equals every
 * `Operators` enum member — a skipped operator fails the suite.
 *
 * What a single-field `find()` case cannot express stays bespoke: LIKE
 * empty-operand rules, the mixed-case/literal-wildcard LIKE block,
 * missing-field/null edge semantics, empty-operand array semantics
 * (degenerate all-or-nothing result sets fail the structural guard above),
 * a small mixed-bag cross-field block, and countFiltered/find agreement.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import {
  matchesFilter,
  matchesFilters,
  Operators,
  type Filters,
} from '@inkibra/filters';
import { Logger } from '@inkibra/logger';
import { sql } from 'drizzle-orm';
import { drizzle, type PgliteDatabase } from 'drizzle-orm/pglite';
import {
  type BuiltCollection,
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import type { BoundCollection, ModelEntry, ModelFilter } from '../access';
import { Index } from '../declarations';
import { DrizzleDriver } from '../drivers/drizzle-driver';

const mockLogger = Logger.createLogger('filter-conformance-test', {}, 'fatal');

/**
 * Array predicates only refine rows a scalar path selected. Every row has an id
 * after '', so this narrowing keeps the whole population for each case.
 */
const everyRow = {
  id: { operator: Operators.GREATER_THAN, value: '' },
} as const;

// ============================================================================
// Model
// ============================================================================

type Item = ModelBase & {
  id: string;
  type: 'ITEM';
  version: number;
  created: string;
  modified: string;
  deleted?: string;
  score?: number;
  label?: string;
  active?: boolean;
  tags?: string[];
  scores?: number[];
};

const itemIndexes = {
  byScore: Index.value({ fields: ['score'] }),
  byLabel: Index.value({ fields: ['label'] }),
  byActive: Index.value({ fields: ['active'] }),
  byScoreActive: Index.value({ fields: ['score', 'active'] }),
  byLabelScore: Index.value({ fields: ['label', 'score'] }),
  byTags: Index.array({ fields: ['tags'] }),
  byScores: Index.array({ fields: ['scores'] }),
  labelFragments: Index.substring({ fields: ['label'] }),
} as const;
type ItemRegistry = {
  ITEM: ModelEntry<Item, typeof itemIndexes, Record<never, never>>;
};
type ItemFilter = ModelFilter<ItemRegistry['ITEM']>;
type ItemCollection = BoundCollection<
  Record<never, never>,
  ItemRegistry
>['models'];
type ItemDeclaration = BuiltCollection<
  'filter_conformance_test',
  Record<never, never>,
  ItemRegistry
>;

type ItemRow = Partial<Item> & { id: string };

function defineItemCollection(): ItemDeclaration {
  return defineCollection('filter_conformance_test')
    .addModel('ITEM', {
      version: 1,
      indexes: itemIndexes,
      discriminator: discriminatorByType<Item>('ITEM'),
    })
    .build();
}

/**
 * Seed a fresh pglite-backed collection with `rows`. Each block/bespoke
 * section gets its own isolated PGlite instance so row ids never collide
 * across sections.
 */
async function seedCollection(rows: readonly ItemRow[]): Promise<{
  collection: ItemCollection;
  db: PgliteDatabase;
  close: () => Promise<void>;
}> {
  const pglite = new PGlite({ extensions: { pg_trgm } });
  const db = drizzle(pglite);
  const driver = DrizzleDriver.fromDb({ db });
  const declaration = defineItemCollection();
  await declaration.initialize(mockLogger, driver, { createIfNotExists: true });
  const collection = declaration.bind(driver).models;

  for (const row of rows) {
    const now = new Date().toISOString();
    const doc: Item = {
      type: 'ITEM',
      version: 1,
      created: now,
      modified: now,
      ...row,
    };
    const inserted = await collection.ITEM.insert(mockLogger, doc);
    if (inserted.isErr()) throw inserted.error;
  }

  return { collection, db, close: () => pglite.close() };
}

// ============================================================================
// conformance() runner
// ============================================================================

type ItemField = Exclude<keyof ItemFilter & string, '$and' | '$or'>;

type CaseFor<F extends ItemField> = {
  name: string;
  filter: {
    [K in F]-?: NonNullable<ItemFilter[K]>;
  };
  /** Hand-reasoned intended row ids over the block's own `rows`. */
  expected: readonly string[];
};

type ConformanceCase = { [F in ItemField]: CaseFor<F> }[ItemField];
/** Every operator exercised by a `conformance()` block, across the whole file. */
const coveredOperators = new Set<Operators>();

/**
 * Register one mini-seed block: a fresh pglite collection seeded with
 * `rows`, and one test per case proving matcher, SQL, and the
 * hand-reasoned oracle all agree.
 */
function conformance(
  blockName: string,
  rows: readonly ItemRow[],
  cases: readonly ConformanceCase[],
): void {
  describe(blockName, () => {
    let collection: ItemCollection;
    let close: () => Promise<void>;

    beforeAll(async () => {
      const seeded = await seedCollection(rows);
      collection = seeded.collection;
      close = seeded.close;
    });

    afterAll(async () => {
      await close();
    });

    for (const c of cases) {
      for (const expression of Object.values(c.filter)) {
        coveredOperators.add(expression.operator);
      }

      test(c.name, async () => {
        // Structural guard: a case whose oracle is empty or covers every
        // row cannot discriminate anything — it would pass by construction.
        expect(c.expected.length).toBeGreaterThan(0);
        expect(c.expected.length).toBeLessThan(rows.length);

        const sortedExpected = [...c.expected].sort();

        const matcherIds = rows
          .filter((row) => matchesFilters(row, c.filter))
          .map((row) => row.id)
          .sort();
        expect(matcherIds).toEqual(sortedExpected);

        const result = await collection.ITEM.find(mockLogger, {
          filter: everyRow,
          refine: c.filter,
        });
        if (result.isErr()) throw result.error;
        const sqlIds = result.value.value.map((r) => r.id).sort();
        expect(sqlIds).toEqual(sortedExpected);

        expect(matcherIds).toEqual(sqlIds);
      });
    }
  });
}

// ============================================================================
// Blocks — one mini-seed per operator family
// ============================================================================

conformance(
  'numeric comparisons (score)',
  [
    { id: 'below', score: 80 },
    { id: 'boundary', score: 100 },
    { id: 'above', score: 120 },
    { id: 'no_score' },
  ],
  [
    {
      name: 'IS_NULL selects an absent numeric field without selecting values',
      filter: { score: { operator: Operators.IS_NULL } },
      expected: ['no_score'],
    },
    {
      name: 'EQUAL on number',
      filter: { score: { operator: Operators.EQUAL, value: 100 } },
      expected: ['boundary'],
    },
    {
      name: 'NOT_EQUAL on number (missing field never matches, even negated)',
      filter: { score: { operator: Operators.NOT_EQUAL, value: 100 } },
      expected: ['above', 'below'],
    },
    {
      name: 'LESS_THAN on number',
      filter: { score: { operator: Operators.LESS_THAN, value: 100 } },
      expected: ['below'],
    },
    {
      name: 'LESS_THAN_OR_EQUAL on number',
      filter: {
        score: { operator: Operators.LESS_THAN_OR_EQUAL, value: 100 },
      },
      expected: ['below', 'boundary'],
    },
    {
      name: 'GREATER_THAN on number (gt vs gte boundary: excludes 100)',
      filter: { score: { operator: Operators.GREATER_THAN, value: 100 } },
      expected: ['above'],
    },
    {
      name: 'GREATER_THAN_OR_EQUAL on number (gt vs gte boundary: includes 100)',
      filter: {
        score: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 100 },
      },
      expected: ['above', 'boundary'],
    },
  ],
);

conformance(
  'between bound inclusivity (score)',
  [
    { id: 'below_range', score: 40 },
    { id: 'lower_bound', score: 50 },
    { id: 'mid_range', score: 100 },
    { id: 'upper_bound', score: 150 },
    { id: 'above_range', score: 160 },
  ],
  [
    {
      name: 'BETWEEN on number (both bounds inclusive)',
      filter: {
        score: {
          operator: Operators.BETWEEN,
          firstValue: 50,
          secondValue: 150,
        },
      },
      expected: ['lower_bound', 'mid_range', 'upper_bound'],
    },
  ],
);

conformance(
  'in/notIn (score)',
  [
    { id: 'member_a', score: 50 },
    { id: 'member_b', score: 100 },
    { id: 'non_member', score: 70 },
    { id: 'no_score' },
  ],
  [
    {
      name: 'IN on number (in vs notIn discriminating pair)',
      filter: { score: { operator: Operators.IN, values: [50, 100] } },
      expected: ['member_a', 'member_b'],
    },
    {
      name: 'NOT_IN on number (in vs notIn discriminating pair)',
      filter: { score: { operator: Operators.NOT_IN, values: [50, 100] } },
      expected: ['non_member'],
    },
  ],
);

conformance(
  'string comparisons (label)',
  [
    { id: 'below', label: 'apple' },
    { id: 'boundary', label: 'banana' },
    { id: 'above', label: 'cherry' },
    { id: 'no_label' },
  ],
  [
    {
      name: 'EQUAL on string',
      filter: { label: { operator: Operators.EQUAL, value: 'banana' } },
      expected: ['boundary'],
    },
    {
      name: 'NOT_EQUAL on string',
      filter: { label: { operator: Operators.NOT_EQUAL, value: 'banana' } },
      expected: ['above', 'below'],
    },
    {
      name: 'GREATER_THAN on string (lexicographic, matches SQL text comparison)',
      filter: { label: { operator: Operators.GREATER_THAN, value: 'banana' } },
      expected: ['above'],
    },
    {
      name: 'LESS_THAN on string (lexicographic, matches SQL text comparison)',
      filter: { label: { operator: Operators.LESS_THAN, value: 'banana' } },
      expected: ['below'],
    },
  ],
);

conformance(
  'in/notIn (label)',
  [
    { id: 'member_a', label: 'apple' },
    { id: 'member_b', label: 'banana' },
    { id: 'non_member', label: 'cherry' },
    { id: 'no_label' },
  ],
  [
    {
      name: 'IN on string',
      filter: {
        label: { operator: Operators.IN, values: ['apple', 'banana'] },
      },
      expected: ['member_a', 'member_b'],
    },
    {
      name: 'NOT_IN on string',
      filter: {
        label: { operator: Operators.NOT_IN, values: ['apple', 'banana'] },
      },
      expected: ['non_member'],
    },
  ],
);

conformance(
  'equality (active)',
  [
    { id: 'true_row', active: true },
    { id: 'false_row', active: false },
    { id: 'no_active' },
  ],
  [
    {
      name: 'EQUAL on boolean',
      filter: { active: { operator: Operators.EQUAL, value: true } },
      expected: ['true_row'],
    },
    {
      name: 'NOT_EQUAL on boolean (missing field never matches, even negated)',
      filter: { active: { operator: Operators.NOT_EQUAL, value: true } },
      expected: ['false_row'],
    },
  ],
);

conformance(
  'array containment (tags)',
  [
    { id: 'partial', tags: ['x'] },
    { id: 'full', tags: ['x', 'y'] },
    { id: 'none', tags: ['z'] },
    { id: 'no_tags' },
  ],
  [
    {
      name: 'ANY_IN on array (anyIn vs everyIn discriminating pair: partial-overlap row included)',
      filter: { tags: { operator: Operators.ANY_IN, values: ['x', 'y'] } },
      expected: ['full', 'partial'],
    },
    {
      name: 'EVERY_IN on array (anyIn vs everyIn discriminating pair: partial-overlap row excluded)',
      filter: { tags: { operator: Operators.EVERY_IN, values: ['x', 'y'] } },
      expected: ['full'],
    },
    {
      name: 'NOT_ANY_IN on array',
      filter: { tags: { operator: Operators.NOT_ANY_IN, values: ['x', 'y'] } },
      expected: ['none'],
    },
    {
      name: 'NOT_EVERY_IN on array',
      filter: {
        tags: { operator: Operators.NOT_EVERY_IN, values: ['x', 'y'] },
      },
      expected: ['none', 'partial'],
    },
  ],
);

conformance(
  'LIKE_AND/LIKE_OR (label)',
  [
    { id: 'both_terms', label: 'hello world' },
    { id: 'one_term', label: 'hello there' },
    { id: 'neither', label: 'goodbye moon' },
    { id: 'no_label' },
  ],
  [
    {
      name: 'LIKE_AND on string (likeAnd vs likeOr discriminating pair: requires both terms)',
      filter: {
        label: { operator: Operators.LIKE_AND, values: ['hello', 'world'] },
      },
      expected: ['both_terms'],
    },
    {
      name: 'LIKE_OR on string (likeAnd vs likeOr discriminating pair: one-term-matches row included)',
      filter: {
        label: { operator: Operators.LIKE_OR, values: ['hello', 'world'] },
      },
      expected: ['both_terms', 'one_term'],
    },
  ],
);

// ============================================================================
// Bespoke: LIKE case-insensitivity, literal wildcards, and empty operands
// ============================================================================

describe('LIKE_AND/LIKE_OR: case-insensitive literal-substring and empty-operand semantics', () => {
  const likeRows: readonly ItemRow[] = [
    { id: 'mixed_case', label: 'HELLO World' },
    { id: 'wildcard_percent', label: 'a%b' },
    { id: 'wildcard_underscore', label: 'a_b' },
    { id: 'plain', label: 'axb' },
    { id: 'no_label' },
  ];

  let collection: ItemCollection;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const seeded = await seedCollection(likeRows);
    collection = seeded.collection;
    close = seeded.close;
  });

  afterAll(async () => {
    await close();
  });

  async function assertLikeSemantics(
    expr: NonNullable<ItemFilter['label']>,
    expectedIds: readonly string[],
  ): Promise<void> {
    const sortedExpected = [...expectedIds].sort();

    const filter = { label: expr } satisfies ItemFilter;
    const matcherIds = likeRows
      .filter((row) => matchesFilters(row, filter))
      .map((row) => row.id)
      .sort();
    expect(matcherIds).toEqual(sortedExpected);

    const result = await collection.ITEM.find(mockLogger, { filter });
    if (result.isErr()) throw result.error;
    const sqlIds = result.value.value.map((r) => r.id).sort();
    expect(sqlIds).toEqual(sortedExpected);

    expect(matcherIds).toEqual(sqlIds);
  }

  test('LIKE_OR is case-insensitive: an uppercase row matches a lowercase term', async () => {
    await assertLikeSemantics(
      { operator: Operators.LIKE_OR, values: ['hello'] },
      ['mixed_case'],
    );
  });

  test('LIKE_AND treats a literal "%" term as a literal, not an SQL wildcard', async () => {
    // An unescaped '%' would match every row (a bare '%%%' pattern)
    // instead of only the row with a literal percent character.
    await assertLikeSemantics({ operator: Operators.LIKE_AND, values: ['%'] }, [
      'wildcard_percent',
    ]);
  });

  test('LIKE_AND treats a literal "_" term as a literal, not an SQL single-char wildcard', async () => {
    // An unescaped '_' would match any one character, i.e. every
    // non-empty row, instead of only the row with a literal underscore.
    await assertLikeSemantics({ operator: Operators.LIKE_AND, values: ['_'] }, [
      'wildcard_underscore',
    ]);
  });

  test('LIKE_AND([]) vacuously matches every row with the field present', async () => {
    await assertLikeSemantics({ operator: Operators.LIKE_AND, values: [] }, [
      'mixed_case',
      'wildcard_percent',
      'wildcard_underscore',
      'plain',
    ]);
  });

  test('LIKE_OR([]) matches nothing', async () => {
    await assertLikeSemantics({ operator: Operators.LIKE_OR, values: [] }, []);
  });

  test('LIKE_AND on a non-empty term never matches a row with the field missing', async () => {
    await assertLikeSemantics(
      { operator: Operators.LIKE_AND, values: ['hello'] },
      ['mixed_case'],
    );
  });
});

// ============================================================================
// Bespoke: missing-field and null edge semantics
// ============================================================================

describe('edge semantics: missing and null require explicit presence selection', () => {
  test('missing fields never match ordinary comparisons, matcher and SQL agree', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'present', score: 100 },
      { id: 'missing' },
    ];
    const { collection, close } = await seedCollection(rows);
    try {
      const exprs: ReadonlyArray<NonNullable<ItemFilter['score']>> = [
        { operator: Operators.EQUAL, value: 100 },
        { operator: Operators.NOT_EQUAL, value: 100 },
        { operator: Operators.IN, values: [100] },
        { operator: Operators.NOT_IN, values: [100] },
      ];
      for (const expr of exprs) {
        const filter = { score: expr } satisfies ItemFilter;
        expect(matchesFilters({ score: undefined }, filter)).toBe(false);

        const result = await collection.ITEM.find(mockLogger, { filter });
        if (result.isErr()) throw result.error;
        expect(result.value.value.map((r) => r.id)).not.toContain('missing');
      }
    } finally {
      await close();
    }
  });

  test('only explicit null presence matches a null field', () => {
    const sampleByOperator: Record<Operators, Filters> = {
      [Operators.IS_NULL]: { operator: Operators.IS_NULL },
      [Operators.EQUAL]: { operator: Operators.EQUAL, value: 'x' },
      [Operators.NOT_EQUAL]: { operator: Operators.NOT_EQUAL, value: 'x' },
      [Operators.GREATER_THAN]: {
        operator: Operators.GREATER_THAN,
        value: 'x',
      },
      [Operators.LESS_THAN]: { operator: Operators.LESS_THAN, value: 'x' },
      [Operators.GREATER_THAN_OR_EQUAL]: {
        operator: Operators.GREATER_THAN_OR_EQUAL,
        value: 1,
      },
      [Operators.LESS_THAN_OR_EQUAL]: {
        operator: Operators.LESS_THAN_OR_EQUAL,
        value: 1,
      },
      [Operators.BETWEEN]: {
        operator: Operators.BETWEEN,
        firstValue: 0,
        secondValue: 1,
      },
      [Operators.IN]: { operator: Operators.IN, values: ['x'] },
      [Operators.NOT_IN]: { operator: Operators.NOT_IN, values: ['x'] },
      [Operators.ANY_IN]: { operator: Operators.ANY_IN, values: ['x'] },
      [Operators.EVERY_IN]: { operator: Operators.EVERY_IN, values: ['x'] },
      [Operators.NOT_ANY_IN]: { operator: Operators.NOT_ANY_IN, values: ['x'] },
      [Operators.NOT_EVERY_IN]: {
        operator: Operators.NOT_EVERY_IN,
        values: ['x'],
      },
      [Operators.LIKE_AND]: { operator: Operators.LIKE_AND, values: ['x'] },
      [Operators.LIKE_OR]: { operator: Operators.LIKE_OR, values: ['x'] },
    };

    for (const operator of Object.values(Operators)) {
      expect(matchesFilter(null, sampleByOperator[operator])).toBe(
        operator === Operators.IS_NULL,
      );
    }
  });
});

// ============================================================================
// Bespoke: empty-operand array semantics (degenerate result sets — the
// conformance() structural guard forbids these, so they run here directly)
// ============================================================================

describe('empty-operand array semantics', () => {
  test('IN([])/NOT_IN([]) on number: matches nothing / every row with the field present', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'present_a', score: 50 },
      { id: 'present_b', score: 100 },
      { id: 'no_score' },
    ];
    const { collection, close } = await seedCollection(rows);
    try {
      const inExpr: NonNullable<ItemFilter['score']> = {
        operator: Operators.IN,
        values: [],
      };
      const inFilter = { score: inExpr } satisfies ItemFilter;
      expect(rows.filter((r) => matchesFilters(r, inFilter))).toEqual([]);
      const inResult = await collection.ITEM.find(mockLogger, {
        filter: inFilter,
      });
      if (inResult.isErr()) throw inResult.error;
      expect(inResult.value.value).toEqual([]);

      const notInExpr: NonNullable<ItemFilter['score']> = {
        operator: Operators.NOT_IN,
        values: [],
      };
      const notInFilter = { score: notInExpr } satisfies ItemFilter;
      const notInExpected = ['present_a', 'present_b'];
      expect(
        rows
          .filter((r) => matchesFilters(r, notInFilter))
          .map((r) => r.id)
          .sort(),
      ).toEqual(notInExpected);
      const notInResult = await collection.ITEM.find(mockLogger, {
        filter: notInFilter,
      });
      if (notInResult.isErr()) throw notInResult.error;
      expect(notInResult.value.value.map((r) => r.id).sort()).toEqual(
        notInExpected,
      );
    } finally {
      await close();
    }
  });

  test('ANY_IN([])/EVERY_IN([])/NOT_ANY_IN([])/NOT_EVERY_IN([]) on array', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'has_tags_a', tags: ['x'] },
      { id: 'has_tags_b', tags: [] },
      { id: 'no_tags' },
    ];
    const { collection, close } = await seedCollection(rows);
    try {
      const cases: ReadonlyArray<{
        expr: NonNullable<ItemFilter['tags']>;
        expected: readonly string[];
      }> = [
        {
          // Empty operand array: `.some()` is unconditionally false.
          expr: { operator: Operators.ANY_IN, values: [] },
          expected: [],
        },
        {
          // Empty operand array: `.every()` is vacuously true for any
          // present array, including an empty one.
          expr: { operator: Operators.EVERY_IN, values: [] },
          expected: ['has_tags_a', 'has_tags_b'],
        },
        {
          expr: { operator: Operators.NOT_ANY_IN, values: [] },
          expected: ['has_tags_a', 'has_tags_b'],
        },
        {
          expr: { operator: Operators.NOT_EVERY_IN, values: [] },
          expected: [],
        },
      ];

      for (const { expr, expected } of cases) {
        const sortedExpected = [...expected].sort();
        const filter = { tags: expr } satisfies ItemFilter;
        const matcherIds = rows
          .filter((row) => matchesFilters(row, filter))
          .map((row) => row.id)
          .sort();
        expect(matcherIds).toEqual(sortedExpected);

        const result = await collection.ITEM.find(mockLogger, {
          filter: everyRow,
          refine: filter,
        });
        if (result.isErr()) throw result.error;
        expect(result.value.value.map((r) => r.id).sort()).toEqual(
          sortedExpected,
        );
      }
    } finally {
      await close();
    }
  });

  test('a JSON-null tags value never matches any array operator, with or without operands, and never errors', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'has_tags', tags: ['x', 'y'] },
      { id: 'no_tags' },
    ];
    const { collection, db, close } = await seedCollection(rows);
    try {
      // A JSON-null value is distinct from a missing key: array fields
      // are extracted via `data->'field'` (JSONB-preserving `->`), so an
      // explicit `"tags": null` comes back as a JSONB scalar `null`, NOT
      // An explicit JSON null is distinct from a missing key and must remain
      // a scalar JSONB value for the SQL predicate to reject safely.
      await db.execute(sql`
        INSERT INTO filter_conformance_test (id, type, version, created, modified, data)
        VALUES ('null_tags', 'ITEM', 1, NOW(), NOW(), '{"tags": null}'::jsonb)
      `);
      const exprs: ReadonlyArray<NonNullable<ItemFilter['tags']>> = [
        { operator: Operators.ANY_IN, values: [] },
        { operator: Operators.ANY_IN, values: ['x'] },
        { operator: Operators.EVERY_IN, values: [] },
        { operator: Operators.EVERY_IN, values: ['x'] },
        { operator: Operators.NOT_ANY_IN, values: [] },
        { operator: Operators.NOT_ANY_IN, values: ['x'] },
        { operator: Operators.NOT_EVERY_IN, values: [] },
        { operator: Operators.NOT_EVERY_IN, values: ['x'] },
      ];

      for (const expr of exprs) {
        // Matcher: the top-level null/undefined guard in
        // `@inkibra/filters`' `matchesFilter` guarantees this.
        const filter = { tags: expr } satisfies ItemFilter;
        expect(matchesFilters({ tags: null }, filter)).toBe(false);

        // SQL: must not error, and must never include the null-tags row.
        const result = await collection.ITEM.find(mockLogger, {
          filter: everyRow,
          refine: filter,
        });
        if (result.isErr()) throw result.error;
        expect(result.value.value.map((r) => r.id)).not.toContain('null_tags');
      }

      // Sanity: the fix didn't collaterally break a real, present array.
      const anyInFilter = {
        tags: { operator: Operators.ANY_IN, values: ['x'] },
      } satisfies ItemFilter;
      const anyInResult = await collection.ITEM.find(mockLogger, {
        filter: everyRow,
        refine: anyInFilter,
      });
      if (anyInResult.isErr()) throw anyInResult.error;
      expect(anyInResult.value.value.map((r) => r.id)).toContain('has_tags');
    } finally {
      await close();
    }
  });
});

// ============================================================================
// Bespoke: cross-field filter (AND semantics a single-field case cannot express)
// ============================================================================

describe('cross-field filter: AND semantics across fields', () => {
  test('a multi-field filter matches only rows satisfying every field condition', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'both_match', score: 100, active: true },
      { id: 'score_only', score: 100, active: false },
      { id: 'active_only', score: 50, active: true },
      { id: 'neither', score: 50, active: false },
    ];
    const { collection, close } = await seedCollection(rows);
    try {
      const filter = {
        score: { operator: Operators.EQUAL, value: 100 },
        active: { operator: Operators.EQUAL, value: true },
      } satisfies ItemFilter;

      const matcherIds = rows
        .filter((row) => matchesFilters(row, filter))
        .map((row) => row.id);
      expect(matcherIds).toEqual(['both_match']);

      const result = await collection.ITEM.find(mockLogger, {
        filter,
      });
      if (result.isErr()) throw result.error;
      expect(result.value.value.map((r) => r.id)).toEqual(['both_match']);
    } finally {
      await close();
    }
  });
});

// ============================================================================
// Bespoke: countFiltered agrees with find
// ============================================================================

describe('countFiltered agrees with find', () => {
  test('countFiltered returns the same size as the equivalent find', async () => {
    const rows: readonly ItemRow[] = [
      { id: 'a', score: 80 },
      { id: 'b', score: 100 },
      { id: 'c', score: 120 },
      { id: 'd' },
    ];
    const { collection, close } = await seedCollection(rows);
    try {
      const filter = {
        score: {
          operator: Operators.GREATER_THAN_OR_EQUAL,
          value: 100,
        },
      } satisfies ItemFilter;

      const findResult = await collection.ITEM.find(mockLogger, { filter });
      if (findResult.isErr()) throw findResult.error;

      const countResult = await collection.ITEM.count(mockLogger, {
        filter,
      });
      if (countResult.isErr()) throw countResult.error;

      expect(findResult.value.value.map((r) => r.id).sort()).toEqual([
        'b',
        'c',
      ]);
      expect(countResult.value.value).toBe(findResult.value.value.length);
    } finally {
      await close();
    }
  });
});

describe('typed model compound filters', () => {
  test('find applies an outer field prefix and recursively nested AND/OR branches', async () => {
    const { collection, close } = await seedCollection([
      { id: 'compound-a', score: 11, label: 'keep', tags: ['blue'] },
      { id: 'compound-b', score: 10, label: 'keep', tags: ['blue'] },
      { id: 'compound-c', score: 20, label: 'other', tags: ['red'] },
    ]);
    try {
      const result = await collection.ITEM.find(mockLogger, {
        filter: { label: { operator: Operators.EQUAL, value: 'keep' } },
        refine: {
          $or: [
            { score: { operator: Operators.GREATER_THAN, value: 10 } },
            { tags: { operator: Operators.ANY_IN, values: ['red'] } },
          ],
        },
      });
      if (result.isErr()) throw result.error;
      expect(result.value.value.map((row) => row.id)).toEqual(['compound-a']);
    } finally {
      await close();
    }
  });
});

describe('aggregate and restore semantics', () => {
  test('numeric array quartiles count each distinct element once per record', async () => {
    const { collection, close } = await seedCollection([
      { id: 'array-a', scores: [1, 1, 2] },
      { id: 'array-b', scores: [9, 10] },
      { id: 'array-empty', scores: [] },
      { id: 'array-absent' },
    ]);
    try {
      const result = await collection.ITEM.quartiles(mockLogger, {
        field: 'scores',
      });
      if (result.isErr()) throw result.error;
      expect(result.value.value).toEqual({
        min: 1,
        lowerQuartile: 2,
        median: 9,
        upperQuartile: 9,
        max: 10,
      });
    } finally {
      await close();
    }
  });

  test('seeded SQL ordering preserves UTF-16 FNV order and offset pages over the filtered population', async () => {
    const { collection, close } = await seedCollection([
      { id: 'one', score: 1 },
      { id: 'two', score: 2 },
      { id: 'missing-parent', score: 3 },
      { id: 'missing-leaf', score: 4 },
    ]);
    try {
      const ascii = await collection.ITEM.find(mockLogger, {
        seededOrder: { seed: 'room-a' },
      });
      if (ascii.isErr()) throw ascii.error;
      expect(ascii.value.value.map((row) => row.id)).toEqual([
        'one',
        'two',
        'missing-leaf',
        'missing-parent',
      ]);
      const unicode = await collection.ITEM.find(mockLogger, {
        seededOrder: { seed: '\u{1F3B6}-room' },
        limit: 2,
        offset: 1,
      });
      if (unicode.isErr()) throw unicode.error;
      expect(unicode.value.value.map((row) => row.id)).toEqual([
        'one',
        'missing-parent',
      ]);
      const filtered = await collection.ITEM.select(mockLogger, {
        fields: ['id'],
        filter: { score: { operator: Operators.GREATER_THAN, value: 2 } },
        seededOrder: { seed: '\u{1F3B6}-room' },
        limit: 1,
      });
      if (filtered.isErr()) throw filtered.error;
      expect(filtered.value.value).toEqual([{ id: 'missing-parent' }]);
    } finally {
      await close();
    }
  });

  test('representatives are chosen before filtering, with independent missing keys and retained-delete scope', async () => {
    const { collection, close } = await seedCollection([
      { id: 'a-first', label: 'duplicate', score: 1 },
      { id: 'b-later', label: 'duplicate', score: 10 },
      { id: 'c-other', label: 'other', score: 20 },
      { id: 'd-missing', score: 30 },
      { id: 'e-missing', score: 40 },
      {
        id: '0-deleted',
        label: 'other',
        score: 50,
        deleted: '2026-01-01T00:00:00.000Z',
      },
    ]);
    try {
      const selection = {
        distinctBy: { field: 'label' },
        filter: { score: { operator: Operators.GREATER_THAN, value: 5 } },
      } as const;
      const found = await collection.ITEM.find(mockLogger, selection);
      if (found.isErr()) throw found.error;
      expect(found.value.value.map((row) => row.id).sort()).toEqual([
        'c-other',
        'd-missing',
        'e-missing',
      ]);
      const count = await collection.ITEM.count(mockLogger, selection);
      if (count.isErr()) throw count.error;
      expect(count.value.value).toBe(3);
      const spread = await collection.ITEM.quartiles(mockLogger, {
        ...selection,
        field: 'score',
      });
      if (spread.isErr()) throw spread.error;
      expect(spread.value.value).toEqual({
        min: 20,
        lowerQuartile: 30,
        median: 30,
        upperQuartile: 40,
        max: 40,
      });
      const scoped = await collection.ITEM.find(mockLogger, {
        ...selection,
        distinctBy: { field: 'label', within: selection.filter },
      });
      if (scoped.isErr()) throw scoped.error;
      expect(scoped.value.value.map((row) => row.id).sort()).toEqual([
        'b-later',
        'c-other',
        'd-missing',
        'e-missing',
      ]);
      const retained = await collection.ITEM.find(mockLogger, {
        ...selection,
        includeDeleted: true,
      });
      if (retained.isErr()) throw retained.error;
      expect(retained.value.value.map((row) => row.id).sort()).toEqual([
        '0-deleted',
        'd-missing',
        'e-missing',
      ]);
    } finally {
      await close();
    }
  });

  test('quartiles select observed ranks, scope before ranking, and ignore absent and deleted values', async () => {
    const { collection, close } = await seedCollection([
      { id: 'quartile-a', score: -10 },
      { id: 'quartile-b', score: 0 },
      { id: 'quartile-c', score: 5 },
      { id: 'quartile-d', score: 90 },
      { id: 'quartile-e', score: 1000 },
      { id: 'quartile-absent' },
      { id: 'quartile-deleted', score: 2000 },
    ]);
    try {
      const removed = await collection.ITEM.remove(
        mockLogger,
        'quartile-deleted',
      );
      if (removed.isErr()) throw removed.error;
      const spread = await collection.ITEM.quartiles(mockLogger, {
        field: 'score',
      });
      if (spread.isErr()) throw spread.error;
      expect(spread.value.value).toEqual({
        min: -10,
        lowerQuartile: 0,
        median: 5,
        upperQuartile: 90,
        max: 1000,
      });
      const even = await collection.ITEM.quartiles(mockLogger, {
        field: 'score',
        filter: {
          score: { operator: Operators.GREATER_THAN_OR_EQUAL, value: 0 },
        },
      });
      if (even.isErr()) throw even.error;
      expect(even.value.value).toEqual({
        min: 0,
        lowerQuartile: 5,
        median: 90,
        upperQuartile: 90,
        max: 1000,
      });
      const single = await collection.ITEM.quartiles(mockLogger, {
        field: 'score',
        filter: { score: { operator: Operators.EQUAL, value: 5 } },
      });
      if (single.isErr()) throw single.error;
      expect(single.value.value).toEqual({
        min: 5,
        lowerQuartile: 5,
        median: 5,
        upperQuartile: 5,
        max: 5,
      });
      const empty = await collection.ITEM.quartiles(mockLogger, {
        field: 'score',
        filter: { score: { operator: Operators.GREATER_THAN, value: 3000 } },
      });
      if (empty.isErr()) throw empty.error;
      expect(empty.value.value).toBeNull();
    } finally {
      await close();
    }
  });

  test('count hides soft deletes, restore re-exposes rows, and array aggregates use elements', async () => {
    const { collection, close } = await seedCollection([
      { id: 'aggregate-a', score: 3, tags: ['red', 'red', 'blue'] },
      { id: 'aggregate-b', score: 7, tags: ['blue'] },
    ]);
    try {
      const before = await collection.ITEM.count(mockLogger);
      if (before.isErr()) throw before.error;
      const deleted = await collection.ITEM.remove(mockLogger, 'aggregate-a');
      if (deleted.isErr()) throw deleted.error;
      const hidden = await collection.ITEM.count(mockLogger);
      if (hidden.isErr()) throw hidden.error;
      const restored = await collection.ITEM.restore(mockLogger, 'aggregate-a');
      if (restored.isErr()) throw restored.error;
      const visible = await collection.ITEM.count(mockLogger);
      if (visible.isErr()) throw visible.error;

      const distinct = await collection.ITEM.distinct(mockLogger, {
        field: 'tags',
      });
      if (distinct.isErr()) throw distinct.error;
      const grouped = await collection.ITEM.groupCount(mockLogger, {
        field: 'tags',
      });
      if (grouped.isErr()) throw grouped.error;
      const occurrences = await collection.ITEM.groupCount(mockLogger, {
        field: 'tags',
        arrayMode: 'occurrences',
      });
      if (occurrences.isErr()) throw occurrences.error;
      expect(occurrences.value.value).toEqual([
        { value: 'blue', count: 2 },
        { value: 'red', count: 2 },
      ]);
      const emptyRange = await collection.ITEM.range(mockLogger, {
        field: 'score',
        filter: {
          score: { operator: Operators.GREATER_THAN, value: 1000 },
        },
      });
      if (emptyRange.isErr()) throw emptyRange.error;
      const sum = await collection.ITEM.sum(mockLogger, { field: 'score' });
      if (sum.isErr()) throw sum.error;
      const emptySum = await collection.ITEM.sum(mockLogger, {
        field: 'score',
        filter: {
          score: { operator: Operators.GREATER_THAN, value: 1000 },
        },
      });
      if (emptySum.isErr()) throw emptySum.error;

      expect(before.value.value).toBe(2);
      expect(sum.value.value).toBe(10);
      expect(emptySum.value.value).toBe(0);
      expect(hidden.value.value).toBe(1);
      expect(visible.value.value).toBe(2);
      expect(distinct.value.value).toEqual(['blue', 'red']);
      expect(grouped.value.value).toEqual([
        { value: 'blue', count: 2 },
        { value: 'red', count: 1 },
      ]);
      expect(emptyRange.value.value).toBeNull();
    } finally {
      await close();
    }
  });
});

// ============================================================================
// Closing: every canonical operator was exercised
// ============================================================================

test('every canonical operator is exercised by the conformance suite', () => {
  const allOperators = Object.values(Operators);
  for (const operator of allOperators) {
    expect(coveredOperators.has(operator)).toBe(true);
  }
  // A skipped operator would shrink this count below the canonical list.
  expect(coveredOperators.size).toBe(allOperators.length);
});
