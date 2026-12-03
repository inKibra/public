import type { TypedObjectBase } from './driver';

/** SQL projections encode each present selected value as JSON, preserving null,
 * booleans, arrays and objects without transferring the rest of the document. */
export function decodeProjection<
  T extends TypedObjectBase,
  K extends keyof T & string,
>(row: Record<string, unknown>, fields: readonly K[]): Pick<T, K> {
  const result: Record<string, unknown> = {};
  for (const [index, field] of fields.entries()) {
    const encoded = row[`f${index}`];
    // SQL NULL means absent; a present JSON null arrives as the string "null".
    if (encoded === null || encoded === undefined) continue;
    if (typeof encoded !== 'string')
      throw new Error('Invalid stored projection encoding');
    Object.defineProperty(result, field, {
      value: JSON.parse(encoded),
      enumerable: true,
      configurable: true,
      writable: true,
    });
  }
  // Owning storage decoder: every selected key is populated from its stored JSON
  // value; callers retain the model and key set rather than choosing a result DTO.
  return result as Pick<T, K>;
}
