import type { tags } from 'typia/lib/module';

export type IsoDateTime = string & tags.Format<'date-time'>;

export function toIsoDateTime(date: Date): IsoDateTime {
  return date.toISOString() as IsoDateTime;
}

/**
 * A UTC instant pinned to exactly three fractional-second digits and a
 * literal `Z` offset. `UtcMillisZ` is a distinct Typia tag kind so it can
 * compose with `IsoDateTime`'s Format tag: both the calendar validation and
 * byte-shape constraint run, while this remains a subtype of `IsoDateTime`.
 * Production code constructs values through `toIsoUtcInstant`; parsed values
 * must be validated before use.
 */
export type UtcMillisZ = tags.TagBase<{
  target: 'string';
  kind: 'utcMillisZ';
  value: undefined;
  validate: `(/^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$/.test($input))`;
  exclusive: true;
  schema: {
    pattern: '^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3}Z$';
  };
}>;

export type IsoUtcInstant = IsoDateTime & UtcMillisZ;

export function toIsoUtcInstant(date: Date): IsoUtcInstant {
  return date.toISOString() as IsoUtcInstant;
}
