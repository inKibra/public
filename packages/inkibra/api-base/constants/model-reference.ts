import type { tags } from 'typia/lib/module';

/**
 * Entities a construct's model sees only through context references. A model
 * never reads their canonical identity: the model-context boundary turns each
 * value it finds in a schema position marked with this kind into the
 * reference the construct's reference book issues for it. `shaped` marks a
 * value saved with its own schema (its shape is only known when it is
 * saved): the boundary carries on inside it by that schema.
 */
export const MODEL_REFERENCE_KINDS = ['blob', 'person', 'shaped'] as const;
export type ModelReferenceKind = (typeof MODEL_REFERENCE_KINDS)[number];

/** The JSON Schema keyword that marks a model reference position. */
export const MODEL_REFERENCE_KEYWORD = 'x-reference';

export function isModelReferenceKind(
  value: unknown,
): value is ModelReferenceKind {
  return MODEL_REFERENCE_KINDS.some((kind) => kind === value);
}

/**
 * Marks a type as a model reference in its generated JSON Schema
 * (`"x-reference": kind`). Metadata only: validation ignores it, and LLM
 * schemas drop it. (Not Typia's `JsonSchemaPlugin`: its `undefined` value
 * would take a tagged type out of `JsonValue`.)
 */
export type ModelReference<K extends ModelReferenceKind> = tags.TagBase<{
  target: 'string' | 'object';
  kind: 'modelReference';
  value: K;
  exclusive: true;
  schema: { 'x-reference': K };
}>;
