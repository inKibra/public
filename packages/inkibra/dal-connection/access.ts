/**
 * Static access contract for declared DAL collections.
 *
 * A collection declaration retains, per model, the exact model type, its
 * named index map, and its partition mappings. Every query-facing signature
 * below derives its capabilities from that retained metadata and checks the
 * whole query shape, including compound-index prefixes supplied by
 * conjunctive equality, OR-alternative isolation, relationship-supplied
 * partition equalities, and contextual ordering/aggregation.
 */
import type { ComposedFilter, FilterFor, Operators } from '@inkibra/filters';
import type { Logger } from '@inkibra/logger';
import type { DbResult } from './db-result';
import type { KeySlot, KeyValue, KeyValues } from './declarations';
import type { ModelPage, PageCursor, UntrustedPageCursor } from './pagination';
import type {
  CollectionUpgradeHandle,
  ModelUpgradeHandle,
} from './model-upgrade';
import type {
  Cas,
  IndexDeclaration,
  IndexDeclarations,
  MutationResult,
  NumericQuartiles,
  OrderByTerm,
  PartitionCursor,
  ReadOptions,
  RemoveResult,
  SqliteIndexSelection,
  TypedObjectBase,
} from './driver';

// ============================================================================
// Declarations
// ============================================================================

/** Declared partitions: partition name → ordered key-slot tuple. */
export type PartitionKeys = Readonly<Record<string, readonly KeySlot[]>>;

/** Fields whose present values fit the key slot; absent values have no membership. */
type FieldsOfType<TModel, V> = {
  [F in keyof TModel & string]-?: [NonNullable<TModel[F]>] extends [never]
    ? never
    : [NonNullable<TModel[F]>] extends [V]
      ? F
      : never;
}[keyof TModel & string];

/**
 * Field paths whose present values fit the key slot, including object paths
 * (`target.postId`) up to three levels; never through arrays.
 */
type KeyPaths<
  TModel,
  V,
  Depth extends readonly unknown[] = [],
> = Depth['length'] extends 3
  ? never
  : {
      [F in keyof TModel & string]-?: [NonNullable<TModel[F]>] extends [never]
        ? never
        : NonNullable<TModel[F]> extends readonly unknown[]
          ? never
          : [NonNullable<TModel[F]>] extends [V]
            ? F
            : NonNullable<TModel[F]> extends object
              ? `${F}.${KeyPaths<NonNullable<TModel[F]>, V, [...Depth, unknown]>}`
              : never;
    }[keyof TModel & string];

/** A model's field tuple for one partition key, slot-for-slot. */
export type PartitionMappingTuple<TModel, TKey extends readonly KeySlot[]> = {
  readonly [I in keyof TKey]: KeyPaths<TModel, KeyValue<TKey[I]>>;
};

/**
 * Every declared partition must be mapped by field tuple or explicitly opted
 * out with `null`; nonparticipation is never implied by omission.
 */
export type PartitionMappings<TModel, TPartitions extends PartitionKeys> = {
  readonly [P in keyof TPartitions]: PartitionMappingTuple<
    TModel,
    TPartitions[P]
  > | null;
};

type ScalarPrimitive = string | number | boolean;

/** Resolve only an explicitly declared object path; never traverse arrays. */
type PathValue<T, P extends string> = T extends null | undefined
  ? undefined
  : T extends readonly unknown[]
    ? never
    : P extends `${infer Head}.${infer Rest}`
      ? Head extends keyof T
        ? PathValue<T[Head], Rest>
        : never
      : P extends keyof T
        ? T[P]
        : never;

type ValidValuePaths<T, P extends string> = P extends unknown
  ? [NonNullable<PathValue<T, P>>] extends [never]
    ? never
    : [NonNullable<PathValue<T, P>>] extends [ScalarPrimitive]
      ? P
      : never
  : never;

/** Fields an index kind may name for this model. */
type IndexableFields<TModel, TKind extends IndexDeclaration['kind']> = {
  [F in keyof TModel & string]-?: TKind extends 'array'
    ? NonNullable<TModel[F]> extends readonly (infer E)[]
      ? [E] extends [string] | [number]
        ? F
        : never
      : never
    : TKind extends 'substring' | 'fullText'
      ? [NonNullable<TModel[F]>] extends [string]
        ? F
        : never
      : [NonNullable<TModel[F]>] extends [ScalarPrimitive]
        ? F
        : never;
}[keyof TModel & string];

/**
 * Index declarations accepted for `TModel`: each index may only name model
 * fields its kind can serve. A misspelled or ineligible field turns the
 * offending declaration into `never`.
 */
export type ValidatedIndexDeclarations<
  TModel,
  TIndexes extends IndexDeclarations,
> = {
  readonly [K in keyof TIndexes]: TIndexes[K] extends {
    readonly kind: infer TKind extends IndexDeclaration['kind'];
    readonly fields: infer F extends readonly string[];
  }
    ? [
        Exclude<
          F[number],
          TKind extends 'value'
            ? ValidValuePaths<TModel, F[number]>
            : IndexableFields<TModel, TKind>
        >,
      ] extends [never]
      ? TIndexes[K]
      : never
    : never;
};

type IndexFieldsOfKind<
  TIndexes extends IndexDeclarations,
  TKind extends IndexDeclaration['kind'],
> = {
  [K in keyof TIndexes]: TIndexes[K] extends {
    readonly kind: TKind;
    readonly fields: infer F extends readonly string[];
  }
    ? F[number]
    : never;
}[keyof TIndexes];

/** Retained per-model declaration metadata. */
export type ModelEntry<
  TModel extends TypedObjectBase,
  TIndexes extends IndexDeclarations,
  TMappings extends Readonly<Record<string, readonly string[] | null>>,
> = {
  readonly model: TModel;
  readonly indexes: TIndexes;
  readonly mappings: TMappings;
};

export type AnyModelEntry = {
  readonly model: TypedObjectBase;
  readonly indexes: IndexDeclarations;
  readonly mappings: Readonly<Record<string, readonly string[] | null>>;
};

export type ModelRegistry = Readonly<Record<string, AnyModelEntry>>;

// ============================================================================
// Capabilities derived from one entry
// ============================================================================

/** `created` is served by the framework default; `modified` must be declared. */
type BaseScalarPath = readonly ['id'] | readonly ['created'];

/**
 * Ordered scalar access paths: declared value indexes and the always-indexed
 * base columns. Partition keys are read through the partition's own index
 * (`partition(name)`); a per-type lookup by a key field is declared.
 */
type ScalarPaths<E extends AnyModelEntry> =
  | {
      [K in keyof E['indexes']]: E['indexes'][K] extends {
        readonly kind: 'value';
        readonly fields: infer F extends readonly string[];
      }
        ? F
        : never;
    }[keyof E['indexes']]
  | BaseScalarPath;

type PresenceFields<E extends AnyModelEntry> = {
  [K in keyof E['indexes']]: E['indexes'][K] extends {
    readonly presence: infer P extends string;
  }
    ? P
    : never;
}[keyof E['indexes']];
type ValueFields<E extends AnyModelEntry> = {
  [K in keyof E['indexes']]: E['indexes'][K] extends {
    readonly kind: 'value';
    readonly fields: infer F extends readonly string[];
  }
    ? E['indexes'][K] extends { readonly presence: infer P }
      ? Exclude<F[number], P>
      : F[number]
    : never;
}[keyof E['indexes']];
type ScalarFields<E extends AnyModelEntry> =
  ValueFields<E> | BaseScalarPath[number];
type ArrayFields<E extends AnyModelEntry> = IndexFieldsOfKind<
  E['indexes'],
  'array'
>;
type SubstringFields<E extends AnyModelEntry> = IndexFieldsOfKind<
  E['indexes'],
  'substring'
>;
type FullTextIndexNames<E extends AnyModelEntry> = {
  [K in keyof E['indexes']]: E['indexes'][K] extends {
    readonly kind: 'fullText';
  }
    ? K
    : never;
}[keyof E['indexes']] &
  string;

type NumericPaths<T, P extends string> = P extends unknown
  ? NonNullable<PathValue<T, P>> extends number | readonly number[]
    ? P
    : never
  : never;

type NumericFields<E extends AnyModelEntry> = NumericPaths<
  E['model'],
  ScalarFields<E> | ArrayFields<E>
>;

type FilterFields<E extends AnyModelEntry> =
  ScalarFields<E> | PresenceFields<E> | ArrayFields<E> | SubstringFields<E>;

type FieldOperators<E extends AnyModelEntry, F> =
  | (F extends ScalarFields<E> ? ScalarOperator : never)
  | (F extends PresenceFields<E> ? Operators.IS_NULL : never)
  | (F extends SubstringFields<E> ? SubstringOperator : never)
  | (F extends ArrayFields<E>
      ? Exclude<Operators, ScalarOperator | SubstringOperator>
      : never);

/** Canonical predicates narrowed to each field's declared access kinds. */
export type ModelFilter<E extends AnyModelEntry> = ComposedFilter<{
  [F in FilterFields<E>]: Extract<
    FilterFor<PathValue<E['model'], F>>,
    { readonly operator: FieldOperators<E, F> }
  >;
}>;

/**
 * Predicates that may select rows (`filter`): array membership is not among
 * them. SQLite has no element index, so an array predicate only tests rows a
 * scalar path already selected (`refine`); both drivers follow that rule.
 */
export type ModelNarrowingFilter<E extends AnyModelEntry> = ComposedFilter<{
  [F in Exclude<FilterFields<E>, ArrayFields<E>>]: Extract<
    FilterFor<PathValue<E['model'], F>>,
    { readonly operator: FieldOperators<E, F> }
  >;
}>;

/** A field's declared value with aggregate absence represented by `null`. */
export type AggregateValue<V> =
  | (NonNullable<V> extends readonly (infer E)[] ? E : NonNullable<V>)
  | (undefined extends V ? null : never)
  | (null extends V ? null : never);

type AggregatePresent<V> =
  NonNullable<V> extends readonly (infer E)[] ? E : NonNullable<V>;

// ============================================================================
// Whole-query validation
// ============================================================================

type ScalarOperator =
  | Operators.EQUAL
  | Operators.IS_NULL
  | Operators.NOT_EQUAL
  | Operators.GREATER_THAN
  | Operators.GREATER_THAN_OR_EQUAL
  | Operators.LESS_THAN
  | Operators.LESS_THAN_OR_EQUAL
  | Operators.BETWEEN
  | Operators.IN
  | Operators.NOT_IN;
type SubstringOperator = Operators.LIKE_AND | Operators.LIKE_OR;

type GroupKey = '$and' | '$or';

/** Only required, unconditionally equal fields can satisfy a compound prefix. */
type EqualityFields<N> = {
  [K in Exclude<keyof N, GroupKey>]-?: {} extends Pick<N, K>
    ? never
    : [N[K]] extends [
          { readonly operator: Operators.EQUAL | Operators.IS_NULL },
        ]
      ? K
      : never;
}[Exclude<keyof N, GroupKey>];

/**
 * Required `IN` predicates. A single one per alternative executes as an
 * ordered merge of per-value index ranges, so it supplies the same path
 * prefix and ordering guarantee as an equality.
 */
type InFields<N> = {
  [K in Exclude<keyof N, GroupKey>]-?: {} extends Pick<N, K>
    ? never
    : [N[K]] extends [{ readonly operator: Operators.IN }]
      ? K
      : never;
}[Exclude<keyof N, GroupKey>];

type FilterClause = {
  readonly nodes: object;
  readonly equalities: object;
  readonly merges: object;
};

type EmptyClause = {
  readonly nodes: {};
  readonly equalities: {};
  readonly merges: {};
};

/** Distribute AND over alternatives without merging conflicting predicates. */
type JoinClauses<A, B> = A extends FilterClause
  ? B extends FilterClause
    ? {
        readonly nodes: A['nodes'] | B['nodes'];
        readonly equalities: A['equalities'] & B['equalities'];
        readonly merges: A['merges'] & B['merges'];
      }
    : never
  : never;

type SingleKey<K, All = K> = [K] extends [never]
  ? never
  : K extends unknown
    ? [All] extends [K]
      ? K
      : never
    : never;

/** Fields fixed per merged branch: equalities plus one ordered-merge `IN`. */
type BranchEqualities<C extends FilterClause> =
  keyof C['equalities'] | SingleKey<keyof C['merges']>;

type SeenNode<N, Seen extends readonly object[]> = Seen extends readonly [
  infer H,
  ...infer R extends readonly object[],
]
  ? (<T>() => T extends N ? 1 : 2) extends <T>() => T extends H ? 1 : 2
    ? true
    : SeenNode<N, R>
  : false;

type AndClauses<A, Seen extends readonly object[]> = A extends readonly [
  infer H,
  ...infer R,
]
  ? JoinClauses<FilterClauses<H, Seen>, AndClauses<R, Seen>>
  : A extends readonly (infer M)[]
    ? number extends A['length']
      ? EmptyClause | FilterClauses<M, Seen>
      : EmptyClause
    : EmptyClause;

type OrClauses<
  A,
  Seen extends readonly object[],
> = A extends readonly (infer M)[]
  ? [M] extends [never]
    ? EmptyClause
    : FilterClauses<M, Seen>
  : EmptyClause;

type GroupClauses<
  N,
  K extends GroupKey,
  Seen extends readonly object[],
> = K extends keyof N
  ? | ({} extends Pick<N, K> ? EmptyClause : never)
    | (undefined extends N[K] ? EmptyClause : never)
    | (K extends '$and'
        ? AndClauses<NonNullable<N[K]>, Seen>
        : OrClauses<NonNullable<N[K]>, Seen>)
  : EmptyClause;

/** A recursive type's repeated node adds no guarantees beyond its ancestor. */
type FilterClauses<
  N,
  Seen extends readonly object[] = readonly [],
> = N extends object
  ? SeenNode<N, Seen> extends true
    ? EmptyClause
    : JoinClauses<
        {
          readonly nodes: Omit<N, GroupKey>;
          readonly equalities: { readonly [K in EqualityFields<N>]: true };
          readonly merges: { readonly [K in InFields<N>]: true };
        },
        JoinClauses<
          GroupClauses<N, '$and', readonly [N, ...Seen]>,
          GroupClauses<N, '$or', readonly [N, ...Seen]>
        >
      >
  : EmptyClause;

/** Fields guaranteed equal in every full conjunctive alternative. */
export type ConjunctiveEqualities<N> = [N] extends [never]
  ? never
  : keyof FilterClauses<N>['equalities'];

type PrefixSupports<P, F, Eq> = P extends readonly [infer H, ...infer R]
  ? H extends F
    ? true
    : [H] extends [Eq]
      ? PrefixSupports<R, F, Eq>
      : false
  : false;

/** Some declared path reaches `F` with every earlier field equal in context. */
type ScalarSupported<E extends AnyModelEntry, F, Eq> = true extends (
  ScalarPaths<E> extends infer P
    ? P extends unknown
      ? PrefixSupports<P, F, Eq | 'type'>
      : never
    : never
)
  ? true
  : false;

type FieldError<E extends AnyModelEntry, K, O, Eq> = O extends ScalarOperator
  ? ScalarSupported<E, K, Eq> extends true
    ? never
    : `'${K & string}' has no declared scalar access path in this query context`
  : O extends SubstringOperator
    ? K extends SubstringFields<E>
      ? never
      : `'${K & string}' has no declared substring index`
    : K extends ArrayFields<E>
      ? never
      : `'${K & string}' has no declared array index`;

type NodeErrors<E extends AnyModelEntry, N, Eq> = N extends object
  ? {
      [K in keyof N]-?: K extends FilterFields<E>
        ? [NonNullable<N[K]>] extends [never]
          ? never
          : NonNullable<N[K]> extends { readonly operator: infer O }
            ? FieldError<E, K, O, Eq>
            : never
        : `'${K & string}' is not a declared filter field`;
    }[keyof N]
  : never;

type DeclaredFieldError<
  E extends AnyModelEntry,
  K,
  O,
> = O extends ScalarOperator
  ? K extends
      | ScalarFields<E>
      | (O extends Operators.IS_NULL ? PresenceFields<E> : never)
    ? never
    : `'${K & string}' is not a declared scalar field`
  : O extends SubstringOperator
    ? K extends SubstringFields<E>
      ? never
      : `'${K & string}' has no declared substring index`
    : K extends ArrayFields<E>
      ? never
      : `'${K & string}' has no declared array index`;

/**
 * Refinements test any declared field on the rows the narrowing filter
 * selects; they need no access path of their own.
 */
type DeclaredFieldErrors<E extends AnyModelEntry, N> =
  FilterClauses<N> extends infer C
    ? C extends FilterClause
      ? C['nodes'] extends infer M
        ? M extends object
          ? {
              [K in keyof M]-?: K extends FilterFields<E>
                ? [NonNullable<M[K]>] extends [never]
                  ? never
                  : NonNullable<M[K]> extends { readonly operator: infer O }
                    ? DeclaredFieldError<E, K, O>
                    : never
                : `'${K & string}' is not a declared filter field`;
            }[keyof M]
          : never
        : never
      : never
    : never;

/** Predicates that select rows through their access path rather than exclude them. */
type NarrowingFields<N> = N extends object
  ? {
      [K in Exclude<keyof N, GroupKey>]-?: {} extends Pick<N, K>
        ? never
        : [N[K]] extends [
              {
                readonly operator: Operators.NOT_EQUAL | Operators.NOT_IN;
              },
            ]
          ? never
          : K;
    }[Exclude<keyof N, GroupKey>]
  : never;

/** Every alternative of the narrowing filter must select through an index. */
type NarrowingErrors<F> = [F] extends [never]
  ? 'A refinement requires a narrowing filter'
  : FilterClauses<F> extends infer C
    ? C extends FilterClause
      ? [NarrowingFields<C['nodes']>] extends [never]
        ? 'Every filter alternative must narrow through a declared index before refinement'
        : never
      : never
    : never;

/** A present refinement, including one typed optional by the caller. */
type PresentRefine<S> = 'refine' extends keyof S
  ? NonNullable<S['refine' & keyof S]>
  : never;

type ScopeRefineErrors<E extends AnyModelEntry, S, F> = [
  PresentRefine<S>,
] extends [never]
  ? never
  : DeclaredFieldErrors<E, PresentRefine<S>> | NarrowingErrors<F>;

type ClauseErrors<E extends AnyModelEntry, C, Ctx> = C extends FilterClause
  ? | NodeErrors<E, C['nodes'], Ctx | BranchEqualities<C>>
    | CombinedClauseErrors<E, C, readonly [], Ctx>
  : never;

/** Validate every predicate in each full conjunctive alternative. */
export type FilterErrors<E extends AnyModelEntry, N, Ctx> = ClauseErrors<
  E,
  FilterClauses<N>,
  Ctx
>;

type FilterOf<Q> = Q extends { readonly filter?: infer F }
  ? NonNullable<F>
  : never;
type QueryClauses<Q> = Q extends { readonly filter: infer F }
  ? FilterClauses<F>
  : EmptyClause;

type ClauseSupports<E extends AnyModelEntry, F, C> = C extends FilterClause
  ? true extends CombinedPathFits<
      QueryScalarPaths<E, C>,
      C,
      readonly [{ readonly field: F; readonly direction: 'ASC' }],
      never
    >
    ? true
    : false
  : false;

type QuerySupports<E extends AnyModelEntry, F, Q> =
  false extends ClauseSupports<E, F, QueryClauses<Q>> ? false : true;

type ScalarPredicates<N> = N extends object
  ? {
      [K in keyof N]-?: [
        Extract<NonNullable<N[K]>, { readonly operator: ScalarOperator }>,
      ] extends [never]
        ? never
        : K;
    }[keyof N]
  : never;

/** One path must serve the whole scalar selection, not one path per field. */
type SelectionFits<P, Fields, Eq> = [Fields] extends [never]
  ? true
  : P extends readonly [infer H, ...infer R]
    ? H extends Eq
      ? SelectionFits<R, Exclude<Fields, H>, Eq>
      : [Exclude<Fields, H>] extends [never]
        ? true
        : false
    : false;

type OrderTuple<O> = O extends readonly unknown[]
  ? O
  : O extends OrderByTerm<string>
    ? readonly [O]
    : readonly [];

/** Equality columns do not vary; remaining order terms must match the path. */
type OrderFits<P, O, Eq, Direction = never> = O extends readonly []
  ? true
  : O extends readonly [infer Term, ...infer Rest]
    ? Term extends OrderByTerm<infer Field>
      ? Field extends Eq
        ? OrderFits<P, Rest, Eq, Direction>
        : P extends readonly [infer H, ...infer R]
          ? H extends Eq
            ? OrderFits<R, O, Eq, Direction>
            : H extends Field
              ? [Direction] extends [never]
                ? OrderFits<R, Rest, Eq, Term['direction']>
                : Term['direction'] extends Direction
                  ? OrderFits<R, Rest, Eq, Direction>
                  : false
              : false
          : false
      : false
    : false;

type CombinedPathFits<P, C extends FilterClause, O, Ctx> = P extends unknown
  ? SelectionFits<
      P,
      ScalarPredicates<C['nodes']> | Ctx,
      BranchEqualities<C> | Ctx | 'type'
    > extends true
    ? OrderFits<P, OrderTuple<O>, BranchEqualities<C> | Ctx | 'type'>
    : false
  : never;

/** A presence bit supplies the named field only for null/absence equality. */
type QueryScalarPaths<E extends AnyModelEntry, C> =
  | {
      [K in keyof E['indexes']]: E['indexes'][K] extends {
        readonly kind: 'value';
        readonly fields: infer F extends readonly string[];
      }
        ? E['indexes'][K] extends { readonly presence: infer P extends string }
          ? C extends FilterClause
            ? Extract<
                C['nodes'],
                Readonly<Record<P, { readonly operator: Operators.IS_NULL }>>
              > extends never
              ? never
              : F
            : never
          : F
        : never;
    }[keyof E['indexes']]
  | Exclude<E['mappings'][keyof E['mappings']], null>
  | BaseScalarPath;
type CombinedClauseErrors<
  E extends AnyModelEntry,
  C,
  O,
  Ctx = never,
> = C extends FilterClause
  ? true extends CombinedPathFits<QueryScalarPaths<E, C>, C, O, Ctx>
    ? never
    : 'Selection and ordering require one compatible declared scalar access path'
  : never;

type OrderErrors<E extends AnyModelEntry, Q> = Q extends {
  readonly orderBy?: infer O;
}
  ? NonNullable<O> extends 'relevance'
    ? Q extends { readonly search: object }
      ? never
      : `'relevance' ordering requires a full-text search`
    : CombinedClauseErrors<E, QueryClauses<Q>, NonNullable<O>>
  : never;

/**
 * A relationship correlates through its partition's index; its filter then
 * tests the related rows of that key, like `refine`: any declared field, no
 * access path of its own.
 */
type RelationErrors<TRegistry extends ModelRegistry, R> = R extends {
  readonly model: infer M extends keyof TRegistry;
}
  ? R extends { readonly filter?: infer F }
    ? [NonNullable<F>] extends [never]
      ? never
      : DeclaredFieldErrors<TRegistry[M], NonNullable<F>>
    : never
  : never;

type RelationListErrors<TRegistry extends ModelRegistry, L> =
  NonNullable<L> extends readonly (infer R)[]
    ? RelationErrors<TRegistry, R>
    : never;

export type QueryErrors<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
  Q,
> =
  | FilterErrors<TRegistry[TType], FilterOf<Q>, never>
  | NarrowingArrayErrors<TRegistry[TType], FilterOf<Q>>
  | OrderErrors<TRegistry[TType], Q>
  | (Q extends { readonly seededOrder: unknown; readonly orderBy: unknown }
      ? 'Choose seeded ordering or field ordering, not both'
      : never)
  | (Q extends { readonly distinctBy: { readonly within: infer F } }
      ? FilterErrors<TRegistry[TType], F, never>
      : never)
  | ScopeRefineErrors<
      TRegistry[TType],
      Q,
      Q extends { readonly filter: infer F extends object } ? F : never
    >
  | (Q extends { readonly distinctBy: infer D extends object }
      ? ScopeRefineErrors<
          TRegistry[TType],
          D,
          D extends { readonly within: infer F extends object } ? F : never
        >
      : never)
  | (Q extends { readonly having?: infer L }
      ? RelationListErrors<TRegistry, L>
      : never)
  | (Q extends { readonly lacking?: infer L }
      ? RelationListErrors<TRegistry, L>
      : never);

/**
 * Array membership in a narrowing `filter`. `ModelNarrowingFilter` omits array
 * fields, but a query is an inferred type parameter: TypeScript checks it
 * structurally against that constraint, so a key the constraint does not name
 * passes whenever another key matches (only an object with no matching key
 * fails, as a weak type). Each predicate key is checked here instead, in every
 * alternative.
 */
type NarrowingArrayErrors<E extends AnyModelEntry, N> = [N] extends [never]
  ? never
  : FilterClauses<N> extends infer C
    ? C extends FilterClause
      ? C['nodes'] extends infer M
        ? M extends object
          ? {
              [K in keyof M]-?: K extends ArrayFields<E>
                ? `'${K & string}' is array membership: it refines the rows filter selects, so it belongs in refine`
                : never;
            }[keyof M]
          : never
        : never
      : never
    : never;

/** Parameter guard: invalid queries require an impossible marker property. */
export type Checked<Errors> = [Errors] extends [never]
  ? unknown
  : { readonly __invalidQuery: Errors };

// ============================================================================
// Query shapes
// ============================================================================

type ParticipatingPartitions<E extends AnyModelEntry> = {
  [P in keyof E['mappings']]: E['mappings'][P] extends null ? never : P;
}[keyof E['mappings']] &
  string;

type PartitionParticipants<TRegistry extends ModelRegistry, P> = {
  [M in keyof TRegistry]: P extends keyof TRegistry[M]['mappings']
    ? TRegistry[M]['mappings'][P] extends null
      ? never
      : M
    : never;
}[keyof TRegistry] &
  string;

/** Relationships derived from valid partition/model pairs. */
export type RelationshipFor<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = {
  [P in ParticipatingPartitions<TRegistry[TType]>]: {
    [M in PartitionParticipants<TRegistry, P>]: {
      readonly partition: P;
      readonly model: M;
      readonly filter?: ModelFilter<TRegistry[M]>;
      readonly includeDeleted?: boolean;
    };
  }[PartitionParticipants<TRegistry, P>];
}[ParticipatingPartitions<TRegistry[TType]>];

export type SearchFor<E extends AnyModelEntry> = {
  readonly index: FullTextIndexNames<E>;
  readonly text: string;
  readonly mode: 'all' | 'any' | 'phrase';
};

type ScopeFor<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = {
  readonly sqliteIndexSelection?: SqliteIndexSelection;
  /** Narrowing predicate: one declared access path selects the rows. */
  readonly filter?: ModelNarrowingFilter<TRegistry[TType]>;
  /** Declared-field predicates tested on the rows `filter` selects. */
  readonly refine?: ModelFilter<TRegistry[TType]>;
  readonly distinctBy?: {
    readonly field: ScalarFields<TRegistry[TType]>;
    readonly within?: ModelFilter<TRegistry[TType]>;
    readonly refine?: ModelFilter<TRegistry[TType]>;
  };
  readonly search?: SearchFor<TRegistry[TType]>;
  readonly having?: readonly RelationshipFor<TRegistry, TType>[];
  readonly lacking?: readonly RelationshipFor<TRegistry, TType>[];
  readonly includeDeleted?: boolean;
};

export type ModelQuery<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = ScopeFor<TRegistry, TType> & {
  readonly limit?: number | null;
  readonly offset?: number;
  readonly seededOrder?: { readonly seed: string };
  readonly orderBy?:
    | OrderByTerm<ScalarFields<TRegistry[TType]>>
    | readonly OrderByTerm<ScalarFields<TRegistry[TType]>>[]
    | 'relevance';
};

type PresentScalarFields<E extends AnyModelEntry> = {
  [F in ScalarFields<E>]: undefined extends PathValue<E['model'], F>
    ? never
    : null extends PathValue<E['model'], F>
      ? never
      : F;
}[ScalarFields<E>];

export type ModelPageSelection<
  R extends ModelRegistry,
  T extends keyof R,
> = ScopeFor<R, T> & {
  readonly orderBy: readonly [
    OrderByTerm<ScalarFields<R[T]>>,
    ...OrderByTerm<ScalarFields<R[T]>>[],
  ];
};

type UniquePaths<E extends AnyModelEntry, Q> =
  | readonly ['id']
  | {
      [K in keyof E['indexes']]: E['indexes'][K] extends {
        readonly kind: 'value';
        readonly unique: true;
        readonly fields: infer F extends readonly string[];
      }
        ? E['indexes'][K] extends { readonly uniquenessScope: 'liveRecords' }
          ? true extends (
              Q extends { readonly includeDeleted?: infer I } ? I : false
            )
            ? never
            : F
          : F
        : never;
    }[keyof E['indexes']];

type UniquePathCovered<P, Fields> = P extends readonly string[]
  ? [Exclude<P[number], Fields>] extends [never]
    ? true
    : false
  : false;
type PageOrderErrors<
  E extends AnyModelEntry,
  Q extends { readonly orderBy: readonly OrderByTerm<string>[] },
> =
  true extends UniquePathCovered<
    UniquePaths<E, Q>,
    Q['orderBy'][number]['field'] | ConjunctiveEqualities<FilterOf<Q>>
  >
    ? never
    : 'Page ordering must include a declared unique key within the selected scope';

/** Canonical scalar comparisons exclude SQL NULL and absent values. */
type RequiredScalarPredicates<N> = N extends object
  ? ScalarPredicates<N> &
      {
        [K in keyof N]-?: {} extends Pick<N, K>
          ? never
          : undefined extends N[K]
            ? never
            : N[K] extends {
                  readonly operator: Exclude<ScalarOperator, Operators.IS_NULL>;
                }
              ? K
              : never;
      }[keyof N]
  : never;
type PagePresenceErrors<
  E extends AnyModelEntry,
  Q extends { readonly orderBy: readonly OrderByTerm<string>[] },
  C = QueryClauses<Q>,
> = C extends FilterClause
  ? Exclude<
      Q['orderBy'][number]['field'],
      PresentScalarFields<E> | RequiredScalarPredicates<C['nodes']>
    > extends never
    ? never
    : 'Nullable page ordering requires a non-null scalar predicate in every alternative'
  : never;

export type ModelScope<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = ScopeFor<TRegistry, TType>;

type AggregateFieldErrors<
  E extends AnyModelEntry,
  Q,
  TNumeric extends boolean,
> = Q extends { readonly field: infer F }
  ? F extends ArrayFields<E>
    ? never
    : QuerySupports<E, F, Q> extends true
      ? never
      : TNumeric extends true
        ? `'${F & string}' cannot be ranged in this query context`
        : `'${F & string}' cannot be aggregated in this query context`
  : never;

type AggregateFields<E extends AnyModelEntry> =
  ScalarFields<E> | ArrayFields<E>;

// ============================================================================
// Handles
// ============================================================================

export type ModelReplaceOptions = { readonly cas?: Cas };
export type ModelUpsertOptions = { readonly cas?: Cas };
export type ModelRemoveOptions = { readonly cas?: Cas };

/** An owner identity retains the selected field's canonical string/ID type. */
export type ModelOwnerConstraint<T> = {
  [F in FieldsOfType<T, string>]: {
    readonly field: F;
    readonly value: NonNullable<T[F]>;
  };
}[FieldsOfType<T, string>];

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, K>
  : never;

type DistributivePick<T, K extends keyof T> = T extends unknown
  ? Pick<T, K>
  : never;

/** Write input: DAL-managed metadata is stamped by the handle. */
export type DalWriteInput<T extends TypedObjectBase> = DistributiveOmit<
  T,
  'version' | 'created' | 'modified'
>;

export type ModelHandle<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = {
  findPage<const Q extends ModelPageSelection<TRegistry, TType>>(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | PageOrderErrors<TRegistry[TType], Q>
        | PagePresenceErrors<TRegistry[TType], Q>
      > & {
        readonly page: {
          readonly size: number;
          readonly after?:
            | PageCursor<TRegistry[TType]['model'], NoInfer<Q['orderBy']>>
            | UntrustedPageCursor;
        };
      },
  ): Promise<DbResult<ModelPage<TRegistry[TType]['model'], Q['orderBy']>>>;
  find<const Q extends ModelQuery<TRegistry, TType> = Record<never, never>>(
    logger: Logger,
    query?: Q & Checked<QueryErrors<TRegistry, TType, Q>>,
  ): Promise<DbResult<TRegistry[TType]['model'][]>>;
  select<
    const Q extends ModelQuery<TRegistry, TType> & {
      readonly fields: readonly [
        keyof TRegistry[TType]['model'] & string,
        ...(keyof TRegistry[TType]['model'] & string)[],
      ];
    },
  >(
    logger: Logger,
    query: Q & Checked<QueryErrors<TRegistry, TType, Q>>,
  ): Promise<
    DbResult<DistributivePick<TRegistry[TType]['model'], Q['fields'][number]>[]>
  >;
  findOne<const Q extends ModelScope<TRegistry, TType> = Record<never, never>>(
    logger: Logger,
    query?: Q & Checked<QueryErrors<TRegistry, TType, Q>>,
  ): Promise<DbResult<TRegistry[TType]['model'] | undefined>>;
  get(
    logger: Logger,
    id: TRegistry[TType]['model']['id'],
    options?: ReadOptions,
  ): Promise<
    DbResult<{ cas: Cas; value: TRegistry[TType]['model'] } | undefined>
  >;
  /** Missing and foreign-owned rows are indistinguishable; filtering occurs in SQL. */
  getForOwner(
    logger: Logger,
    id: TRegistry[TType]['model']['id'],
    owner: ModelOwnerConstraint<TRegistry[TType]['model']>,
    options?: ReadOptions,
  ): Promise<
    DbResult<{ cas: Cas; value: TRegistry[TType]['model'] } | undefined>
  >;
  getMany(
    logger: Logger,
    ids: readonly TRegistry[TType]['model']['id'][],
    options?: ReadOptions,
  ): Promise<DbResult<{ cas: Cas; value: TRegistry[TType]['model'] }[]>>;
  exists(
    logger: Logger,
    id: TRegistry[TType]['model']['id'],
    options?: ReadOptions,
  ): Promise<DbResult<boolean>>;
  insert(
    logger: Logger,
    value: DalWriteInput<TRegistry[TType]['model']>,
  ): Promise<DbResult<MutationResult>>;
  insertMany(
    logger: Logger,
    values: readonly DalWriteInput<TRegistry[TType]['model']>[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>>;
  replace(
    logger: Logger,
    value: TRegistry[TType]['model'],
    options?: ModelReplaceOptions,
  ): Promise<DbResult<MutationResult>>;
  upsert(
    logger: Logger,
    value: DalWriteInput<TRegistry[TType]['model']>,
    options?: ModelUpsertOptions,
  ): Promise<DbResult<MutationResult>>;
  /** Retained soft deletion; physical purge is a driver maintenance capability. */
  remove(
    logger: Logger,
    id: TRegistry[TType]['model']['id'],
    options?: ModelRemoveOptions,
  ): Promise<DbResult<RemoveResult>>;
  /**
   * Retain all live records matching a declared filter, without materializing
   * them; with `orderBy` and `limit`, only the first `limit` in that order.
   */
  removeWhere<
    const Q extends {
      readonly filter: NonNullable<ModelScope<TRegistry, TType>['filter']>;
      readonly refine?: never;
      readonly orderBy?:
        | OrderByTerm<ScalarFields<TRegistry[TType]>>
        | readonly OrderByTerm<ScalarFields<TRegistry[TType]>>[];
      readonly limit?: number;
    },
  >(
    logger: Logger,
    query: Q & Checked<QueryErrors<TRegistry, TType, Q>>,
  ): Promise<DbResult<{ affected: number }>>;
  restore(
    logger: Logger,
    id: TRegistry[TType]['model']['id'],
    options?: ModelRemoveOptions,
  ): Promise<DbResult<MutationResult>>;
  count<const Q extends ModelScope<TRegistry, TType> = Record<never, never>>(
    logger: Logger,
    query?: Q & Checked<QueryErrors<TRegistry, TType, Q>>,
  ): Promise<DbResult<number>>;
  distinct<
    const Q extends ModelScope<TRegistry, TType> & {
      readonly field: AggregateFields<TRegistry[TType]>;
    },
  >(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | AggregateFieldErrors<TRegistry[TType], Q, false>
      >,
  ): Promise<
    DbResult<AggregateValue<PathValue<TRegistry[TType]['model'], Q['field']>>[]>
  >;
  groupCount<
    const Q extends ModelScope<TRegistry, TType> & {
      readonly field: AggregateFields<TRegistry[TType]>;
      /** Count repeated array entries separately instead of once per record. */
      readonly arrayMode?: 'occurrences';
    },
  >(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | AggregateFieldErrors<TRegistry[TType], Q, false>
      >,
  ): Promise<
    DbResult<
      {
        value: AggregateValue<PathValue<TRegistry[TType]['model'], Q['field']>>;
        count: number;
      }[]
    >
  >;
  range<
    const Q extends ModelScope<TRegistry, TType> & {
      readonly field: Extract<
        AggregateFields<TRegistry[TType]>,
        NumericFields<TRegistry[TType]>
      >;
    },
  >(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | AggregateFieldErrors<TRegistry[TType], Q, true>
      >,
  ): Promise<
    DbResult<{
      min: AggregatePresent<PathValue<TRegistry[TType]['model'], Q['field']>>;
      max: AggregatePresent<PathValue<TRegistry[TType]['model'], Q['field']>>;
    } | null>
  >;
  /**
   * Sum of a numeric field over the scope; 0 when nothing matches. An array
   * field adds each distinct element once per record. Declared SQLite reads
   * need the index that serves ordering by the field after the scope's
   * equalities, and read every entry of that index range.
   */
  sum<
    const Q extends ModelScope<TRegistry, TType> & {
      readonly field: Extract<
        AggregateFields<TRegistry[TType]>,
        NumericFields<TRegistry[TType]>
      >;
    },
  >(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | AggregateFieldErrors<TRegistry[TType], Q, true>
      >,
  ): Promise<DbResult<number>>;
  quartiles<
    const Q extends ModelScope<TRegistry, TType> & {
      readonly field: Extract<
        AggregateFields<TRegistry[TType]>,
        NumericFields<TRegistry[TType]>
      >;
    },
  >(
    logger: Logger,
    query: Q &
      Checked<
        | QueryErrors<TRegistry, TType, Q>
        | AggregateFieldErrors<TRegistry[TType], Q, true>
      >,
  ): Promise<
    DbResult<NumericQuartiles<
      AggregatePresent<PathValue<TRegistry[TType]['model'], Q['field']>>
    > | null>
  >;
};

/**
 * Connection-bound handles add the model's stored upgrade, which runs its own
 * short transactions and so cannot run inside a transaction or a branch
 * checkpoint.
 */
export type ConnectionModelHandle<
  TRegistry extends ModelRegistry,
  TType extends keyof TRegistry,
> = ModelHandle<TRegistry, TType> & {
  readonly upgrade: ModelUpgradeHandle;
};

// ============================================================================
// Partition bundles and bound collections
// ============================================================================

export type PartitionBundleModels<TRegistry extends ModelRegistry, P> = {
  [M in PartitionParticipants<TRegistry, P>]: TRegistry[M]['model'][];
};

export type PartitionBundle<
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
  P extends keyof TPartitions,
> = {
  readonly key: KeyValues<TPartitions[P]>;
  readonly models: PartitionBundleModels<TRegistry, P>;
};

export type PartitionHandle<
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
  P extends keyof TPartitions,
> = {
  get(
    logger: Logger,
    params: {
      readonly key: KeyValues<TPartitions[P]>;
      readonly includeDeleted?: boolean;
    },
  ): Promise<DbResult<PartitionBundleModels<TRegistry, P>>>;
  /**
   * One ordered page across the partition's member types, newest first by
   * default, through the partition's `(key, created, id)` index. `next` is
   * present when the page is full; pass it as `after` for the following page.
   */
  page<
    M extends PartitionParticipants<TRegistry, P> = PartitionParticipants<
      TRegistry,
      P
    >,
  >(
    logger: Logger,
    params: {
      readonly key: KeyValues<TPartitions[P]>;
      readonly limit: number;
      readonly types?: readonly M[];
      readonly direction?: 'ASC' | 'DESC';
      readonly after?: PartitionCursor;
      readonly includeDeleted?: boolean;
    },
  ): Promise<
    DbResult<{
      readonly rows: readonly TRegistry[M]['model'][];
      readonly next?: PartitionCursor;
    }>
  >;
  getMany(
    logger: Logger,
    params: {
      readonly keys: readonly KeyValues<TPartitions[P]>[];
      readonly includeDeleted?: boolean;
    },
  ): Promise<DbResult<PartitionBundle<TPartitions, TRegistry, P>[]>>;
};

export type BoundCollection<
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
> = {
  readonly models: {
    readonly [M in keyof TRegistry]: ModelHandle<TRegistry, M>;
  };
  partition<P extends keyof TPartitions & string>(
    name: P,
  ): PartitionHandle<TPartitions, TRegistry, P>;
};

export type ConnectionBoundCollection<
  TPartitions extends PartitionKeys,
  TRegistry extends ModelRegistry,
> = {
  readonly models: {
    readonly [M in keyof TRegistry]: ConnectionModelHandle<TRegistry, M>;
  };
  partition<P extends keyof TPartitions & string>(
    name: P,
  ): PartitionHandle<TPartitions, TRegistry, P>;
  /** Every declared model upgrade, stepped in declaration order. */
  readonly upgrade: CollectionUpgradeHandle;
  /** Distinct first-slot partition values present in live records. */
  listDistinctPartitionValues(
    logger: Logger,
    partitionName: keyof TPartitions & string,
    options?: { readonly types?: readonly (keyof TRegistry & string)[] },
  ): Promise<DbResult<string[]>>;
};
