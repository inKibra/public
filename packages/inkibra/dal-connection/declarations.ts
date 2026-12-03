import type {
  IndexDeclaration,
  IndexFieldTuple,
  IndexUniqueness,
} from './driver';

export type ValueIndex<
  C extends { readonly fields: IndexFieldTuple } & IndexUniqueness,
> = {
  readonly kind: 'value';
} & C;

export type ArrayIndex<F extends IndexFieldTuple> = {
  readonly kind: 'array';
  readonly fields: F;
};

export type SubstringIndex<F extends IndexFieldTuple> = {
  readonly kind: 'substring';
  readonly fields: F;
};

export type FullTextIndex<F extends IndexFieldTuple> = {
  readonly kind: 'fullText';
  readonly fields: F;
};

export const Index = {
  value<const C extends { readonly fields: IndexFieldTuple } & IndexUniqueness>(
    config: C,
  ): ValueIndex<C> {
    return { kind: 'value', ...config };
  },
  presence<const F extends IndexFieldTuple, const P extends F[number]>(config: {
    readonly fields: F;
    readonly field: P;
  }): { readonly kind: 'value'; readonly fields: F; readonly presence: P } {
    return { kind: 'value', fields: config.fields, presence: config.field };
  },
  array<const F extends IndexFieldTuple>(config: {
    readonly fields: F;
  }): ArrayIndex<F> {
    return { kind: 'array', ...config };
  },
  substring<const F extends IndexFieldTuple>(config: {
    readonly fields: F;
  }): SubstringIndex<F> {
    return { kind: 'substring', ...config };
  },
  fullText<const F extends IndexFieldTuple>(config: {
    readonly fields: F;
  }): FullTextIndex<F> {
    return { kind: 'fullText', ...config };
  },
} as const satisfies Record<
  'value' | 'presence' | 'array' | 'substring' | 'fullText',
  (...args: never[]) => IndexDeclaration
>;

export type KeySlot = TextKey<string>;
export type TextKey<T> = {
  readonly kind: 'text';
  readonly __value?: T;
};

export const Key = {
  text<T extends string>(): TextKey<T> {
    return { kind: 'text' };
  },
} as const;

export type KeyValue<K> = K extends TextKey<infer T> ? T : never;
export type KeyValues<K extends readonly KeySlot[]> = {
  readonly [P in keyof K]: KeyValue<K[P]>;
};

export type PartitionDescriptorDeclaration<K extends readonly KeySlot[]> =
  Readonly<{ name: string; key: K }>;
