import { describe, expect, test } from 'bun:test';
import { TypeID } from 'typeid-js';
import {
  type AssertLowercase,
  Brand,
  type Brand as BrandedId,
  type BrandRegex,
} from './cacheable-object-util';

function unwrapSuffix<B extends string>(id: BrandedId<B>, type: B): string {
  const result = Brand.getSuffix(id, type, ...([] as AssertLowercase<B>));
  if (result.isErr()) throw new Error(result.error.message);
  return result.value;
}

describe('Brand TypeID suffix behavior', () => {
  test('createDerivedId gives the same valid id for the same bytes, and another for other bytes', () => {
    const bytes = Uint8Array.from({ length: 16 }, (_, index) => index * 17);
    const id = Brand.createDerivedId('nkaictablerow', bytes);
    expect(id).toMatch(/^nkaictablerow_[a-z0-9]{26}$/);
    expect(Brand.idMatchesType(id, 'nkaictablerow')).toBe(true);
    expect(Brand.createDerivedId('nkaictablerow', bytes)).toBe(id);
    const other = Uint8Array.from(bytes);
    other[15] = other[15]! ^ 1;
    expect(Brand.createDerivedId('nkaictablerow', other)).not.toBe(id);
    expect(() =>
      Brand.createDerivedId('nkaictablerow', new Uint8Array(8)),
    ).toThrow('16 bytes');
  });
  test('createId2 returns an exactly prefixed lowercase alphanumeric TypeID', () => {
    const prefix = 'nkfileloc';
    const id: Brand<typeof prefix> & BrandRegex<typeof prefix> =
      Brand.createId2(prefix);

    expect(id).toMatch(/^nkfileloc_[a-z0-9]{26}$/);
  });

  test('TypeID suffix is UUID-equivalent but not a UUID string', () => {
    const original = Brand.createId2('nkfileloc');
    const suffix = unwrapSuffix(original, 'nkfileloc');
    const originalTypeId = TypeID.fromString(original);
    const uuid = originalTypeId.toUUID();

    expect(suffix).toHaveLength(26);
    expect(suffix).not.toBe(uuid);
    expect(suffix).not.toBe(uuid.replaceAll('-', ''));

    const fromSuffix = new TypeID('nksignedfileloc', suffix);
    const fromUuid = TypeID.fromUUID('nksignedfileloc', uuid);

    expect(fromSuffix.getSuffix()).toBe(suffix);
    expect(fromUuid.getSuffix()).toBe(suffix);
    expect(fromSuffix.toString()).toBe(fromUuid.toString());
  });

  test('toUuid returns the lowercase UUID the branded ID encodes', () => {
    const original = Brand.createId2('nkfileloc');
    const uuid = Brand.toUuid(original, 'nkfileloc')._unsafeUnwrap();
    expect(uuid).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(original).toBe(TypeID.fromUUID('nkfileloc', uuid).toString());
  });

  test('createWithSuffix preserves the suffix returned by getSuffix', () => {
    const original = Brand.createId2('nkfileloc');
    const suffix = unwrapSuffix(original, 'nkfileloc');

    const recreated = Brand.createWithSuffix(suffix, 'nksignedfileloc');
    const recreatedSuffix = unwrapSuffix(recreated, 'nksignedfileloc');

    expect(recreatedSuffix).toBe(suffix);
  });

  test('changePrefix preserves the TypeID identity suffix', () => {
    const original = Brand.createId2('nkfileloc');
    const suffix = unwrapSuffix(original, 'nkfileloc');

    const changed = Brand.changePrefix(
      original,
      'nkfileloc',
      'nksignedfileloc',
    );
    if (changed.isErr()) throw new Error(changed.error.message);

    expect(unwrapSuffix(changed.value, 'nksignedfileloc')).toBe(suffix);
  });
});
