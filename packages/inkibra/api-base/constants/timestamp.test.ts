import { describe, expect, test } from 'bun:test';
import { validateIsoUtcInstant } from './timestamp.schemas';
import {
  type IsoDateTime,
  type IsoUtcInstant,
  toIsoDateTime,
  toIsoUtcInstant,
} from './timestamp';

describe('IsoUtcInstant', () => {
  test('rejects a bare string and an offset-bearing ISO string', () => {
    // Typia's `tags.*` are optional phantom properties with no runtime
    // representation (typia/lib/tags/TagBase.d.ts: `"typia.tag"?: Props`),
    // so a raw string is trivially assignable to any tagged string type at
    // the bare-assignment level — the type-level proof available here is
    // that a value already carrying `IsoDateTime`'s incompatible "format"
    // tag (which admits offsets — an "offset-bearing ISO string" is a
    // value of exactly this type) is rejected outright, because its tag
    // property is present but the wrong shape.
    const offsetAdmitting: IsoDateTime = toIsoDateTime(
      new Date('2026-01-01T00:00:00.000Z'),
    );
    // @ts-expect-error - IsoDateTime (offset-admitting) is not assignable to IsoUtcInstant
    const rejected: IsoUtcInstant = offsetAdmitting;
    void rejected;

    // The pattern constraint itself — exactly 3 fractional digits and a
    // literal 'Z' — is enforced by typia's generated regex validator at
    // runtime, which is where a bare string and an offset-bearing literal
    // are actually rejected.
    expect(validateIsoUtcInstant('not-a-timestamp').success).toBe(false);
    expect(validateIsoUtcInstant('2026-02-30T00:00:00.000Z').success).toBe(
      false,
    );
    expect(validateIsoUtcInstant('2026-01-01T00:00:00.000+02:00').success).toBe(
      false,
    );
    expect(validateIsoUtcInstant(toIsoUtcInstant(new Date())).success).toBe(
      true,
    );
  });

  test('toIsoUtcInstant byte-sorts chronologically across a DST-boundary fixture of 5 instants', () => {
    // US Eastern "spring forward" (2026-03-08T02:00 local -> 03:00 local)
    // lands at 2026-03-08T07:00:00.000Z. These 5 instants bracket that
    // boundary, deliberately listed out of chronological order.
    const dates = [
      new Date('2026-03-08T05:30:00.000Z'),
      new Date('2026-03-08T06:59:59.999Z'),
      new Date('2026-03-08T06:00:00.000Z'),
      new Date('2026-03-08T04:59:59.999Z'),
      new Date('2026-03-08T07:00:00.001Z'),
    ];

    const instants = dates.map(toIsoUtcInstant);
    const chronological = [...dates]
      .sort((a, b) => a.getTime() - b.getTime())
      .map(toIsoUtcInstant);
    const byteSorted = [...instants].sort();

    expect(byteSorted).toEqual(chronological);
  });
});
