import { describe, expect, test } from 'bun:test';
import {
  createClone,
  createEquals,
  createIs,
  createPrune,
  createValidate,
  createValidateEquals,
  define,
  mapReferences,
  preparedUnitRoot,
  type Schema,
  type SchemaEntry,
} from './index';

// Hand-written prepared schemas, in the shape the generator emits.
define({
  Address__a1b2c3d4: {
    type: 'object',
    properties: {
      street: { type: 'string', minLength: 1 },
      zip: { type: 'string' },
    },
    required: ['street'],
  },
  Shape__a1b2c3d5: {
    anyOf: [
      {
        type: 'object',
        properties: {
          kind: { const: 'circle' },
          radius: { type: 'number', exclusiveMinimum: 0 },
        },
        required: ['kind', 'radius'],
      },
      {
        type: 'object',
        properties: {
          kind: { const: 'rect' },
          w: { type: 'number' },
          h: { type: 'number' },
        },
        required: ['kind', 'w', 'h'],
      },
    ],
  },
  Tree__a1b2c3d6: {
    type: 'object',
    properties: {
      value: { type: 'integer', minimum: 0, maximum: 4294967295 },
      children: { type: 'array', items: { $ref: '#/$defs/Tree__a1b2c3d6' } },
    },
    required: ['value', 'children'],
  },
  Order__a1b2c3d7: {
    type: 'object',
    properties: {
      email: { type: 'string', format: 'email' },
      home: { $ref: '#/$defs/Address__a1b2c3d4' },
      items: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            qty: { type: 'integer', minimum: 0, maximum: 4294967295 },
          },
          required: ['qty'],
        },
      },
      'odd-key': { type: 'boolean' },
      shape: { $ref: '#/$defs/Shape__a1b2c3d5' },
      likes: {
        type: 'object',
        propertyNames: { pattern: '^nksocpost_[a-z0-9]{26}$' },
        additionalProperties: { type: 'boolean' },
      },
    },
    required: ['email', 'home', 'items', 'shape'],
  },
});

const order: SchemaEntry = {
  schema: { $ref: '#/$defs/Order__a1b2c3d7' },
  acceptsUndefined: false,
};
const validOrder = {
  email: 'a@b.co',
  home: { street: 'Main' },
  items: [{ qty: 1 }],
  shape: { kind: 'circle', radius: 2 },
};

describe('Typia-shaped validation results', () => {
  const validate = createValidate<typeof validOrder>(order);

  test('success carries the input as data and no errors key', () => {
    expect(validate(validOrder)).toEqual({ success: true, data: validOrder });
  });

  test('a missing required property is reported at the property with its expected type', () => {
    const result = validate({ ...validOrder, home: {} });
    expect(result.success).toBe(false);
    if (result.success) return;
    expect(result.errors).toEqual([
      {
        path: '$input.home.street',
        expected: '(string & MinLength<1>)',
        value: undefined,
      },
    ]);
  });

  test('array indexes and Typia integer tags', () => {
    const result = validate({
      ...validOrder,
      items: [{ qty: 1 }, { qty: -1 }],
    });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      {
        path: '$input.items[1].qty',
        expected: '(number & Type<"uint32">)',
        value: -1,
      },
    ]);
  });

  test('formats', () => {
    const result = validate({ ...validOrder, email: 'nope' });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      {
        path: '$input.email',
        expected: '(string & Format<"email">)',
        value: 'nope',
      },
    ]);
  });

  test('keys that are not identifiers use bracket notation', () => {
    const result = validate({ ...validOrder, 'odd-key': 'yes' });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      { path: '$input["odd-key"]', expected: 'boolean', value: 'yes' },
    ]);
  });

  test('a referenced definition is named by its TypeScript name', () => {
    const result = validate({ ...validOrder, home: 'Main' });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      { path: '$input.home', expected: 'Address', value: 'Main' },
    ]);
  });

  test('a discriminated union reports inside the branch its tag selects', () => {
    const result = validate({
      ...validOrder,
      shape: { kind: 'rect', w: 1, h: 'tall' },
    });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      { path: '$input.shape.h', expected: 'number', value: 'tall' },
    ]);
  });

  test('index signature keys are validated by their key type', () => {
    expect(
      validate({
        ...validOrder,
        likes: { nksocpost_0123456789abcdefghijklmnop: true },
      }).success,
    ).toBe(true);
    const result = validate({ ...validOrder, likes: { 'not-a-post': true } });
    expect(result.success).toBe(false);
  });

  test('a top-level undefined fails unless the entry accepts it', () => {
    const result = validate(undefined);
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual([
      { path: '$input', expected: 'Order', value: undefined },
    ]);
    const optional = createValidate<string | undefined>({
      schema: { type: 'string' },
      acceptsUndefined: true,
    });
    expect(optional(undefined)).toEqual({ success: true, data: undefined });
    expect(
      createIs<string | undefined>({
        schema: { type: 'string' },
        acceptsUndefined: true,
      })(undefined),
    ).toBe(true);
  });

  test('recursive definitions', () => {
    const tree = createValidate({
      schema: { $ref: '#/$defs/Tree__a1b2c3d6' },
      acceptsUndefined: false,
    });
    expect(
      tree({ value: 1, children: [{ value: 2, children: [] }] }).success,
    ).toBe(true);
    const result = tree({
      value: 1,
      children: [{ value: 2, children: [{ value: 1.5, children: [] }] }],
    });
    if (result.success) throw new Error('expected failure');
    expect(result.errors[0]?.path).toBe('$input.children[0].children[0].value');
  });
});

describe('strict (equals) validation', () => {
  const strict = createValidateEquals<typeof validOrder>(order);

  test('rejects undeclared properties at any depth, reported as expected undefined', () => {
    const result = strict({
      ...validOrder,
      home: { street: 'Main', extra: 1 },
      top: true,
    });
    if (result.success) throw new Error('expected failure');
    expect(result.errors).toEqual(
      expect.arrayContaining([
        { path: '$input.home.extra', expected: 'undefined', value: 1 },
        { path: '$input.top', expected: 'undefined', value: true },
      ]),
    );
  });

  test('a key holding undefined is absent, declared or not (as Typia and JSON treat it)', () => {
    expect(strict({ ...validOrder, top: undefined }).success).toBe(true);
    const record = createValidate<Record<string, string>>({
      schema: { type: 'object', additionalProperties: { type: 'string' } },
      acceptsUndefined: false,
    });
    expect(record({ a: 'x', b: undefined }).success).toBe(true);
    expect(record({ a: 1 }).success).toBe(false);
  });

  test('the open validator of the same definition still accepts extras', () => {
    expect(createValidate(order)({ ...validOrder, top: true }).success).toBe(
      true,
    );
  });

  test('index signatures stay open in strict mode', () => {
    expect(
      strict({
        ...validOrder,
        likes: { nksocpost_0123456789abcdefghijklmnop: true },
      }).success,
    ).toBe(true);
  });
});

describe('schema walker', () => {
  const address: SchemaEntry = {
    schema: { $ref: '#/$defs/Address__a1b2c3d4' },
    acceptsUndefined: false,
  };
  const shape: SchemaEntry = {
    schema: { $ref: '#/$defs/Shape__a1b2c3d5' },
    acceptsUndefined: false,
  };

  test('clone keeps declared properties only and does not share objects', () => {
    const input = { street: 'Main', zip: '1', extra: 'x' };
    const cloned = createClone<{ street: string; zip?: string }>(address)(
      input,
    );
    expect(cloned).toEqual({ street: 'Main', zip: '1' });
    expect(cloned).not.toBe(input);
  });

  test('clone routes a union by its discriminant', () => {
    expect(createClone(shape)({ kind: 'rect', w: 1, h: 2, radius: 9 })).toEqual(
      { kind: 'rect', w: 1, h: 2 },
    );
  });

  test('clone routes a union whose branches share a constant by the one that differs', () => {
    const changed: SchemaEntry = {
      schema: {
        anyOf: [
          {
            type: 'object',
            properties: {
              kind: { const: 'changed' },
              outcome: { const: 'rejected' },
              code: { type: 'string' },
            },
            required: ['kind', 'outcome', 'code'],
          },
          {
            type: 'object',
            properties: {
              kind: { const: 'changed' },
              outcome: { const: 'applied' },
              id: { type: 'string' },
            },
            required: ['kind', 'outcome', 'id'],
          },
        ],
      },
      acceptsUndefined: false,
    };
    const applied = { kind: 'changed', outcome: 'applied', id: 'message-1' };
    expect(createClone(changed)(applied)).toEqual(applied);
  });

  test('prune deletes undeclared properties in place', () => {
    const value: { street: string; extra?: string } = {
      street: 'Main',
      extra: 'x',
    };
    createPrune(address)(value);
    expect(value).toEqual({ street: 'Main' });
  });

  test('equals compares declared properties only', () => {
    const equals = createEquals<object>(address);
    expect(
      equals({ street: 'Main', extra: 1 }, { street: 'Main', extra: 2 }),
    ).toBe(true);
    expect(equals({ street: 'Main' }, { street: 'Other' })).toBe(false);
    expect(equals({ street: 'Main', zip: undefined }, { street: 'Main' })).toBe(
      true,
    );
    expect(
      createEquals<object>(shape)(
        { kind: 'circle', radius: 1 },
        { kind: 'rect', w: 1, h: 1 },
      ),
    ).toBe(false);
  });
});

describe('model references', () => {
  define({
    PersonId__r1r2r3r4: {
      type: 'string',
      pattern: '^person_[a-z0-9]+$',
      'x-reference': 'person',
    },
    Manifest__r1r2r3r5: {
      allOf: [{ $ref: '#/$defs/Address__a1b2c3d4' }, { 'x-reference': 'blob' }],
    },
    Owned__r1r2r3r6: {
      type: 'object',
      properties: {
        owner: { $ref: '#/$defs/PersonId__r1r2r3r4' },
        file: { $ref: '#/$defs/Manifest__r1r2r3r5' },
        either: {
          anyOf: [
            {
              type: 'object',
              properties: {
                kind: { const: 'person' },
                who: { $ref: '#/$defs/PersonId__r1r2r3r4' },
              },
              required: ['kind', 'who'],
            },
            {
              type: 'object',
              properties: { kind: { const: 'none' }, who: { type: 'string' } },
              required: ['kind', 'who'],
            },
          ],
        },
        people: {
          type: 'array',
          items: { $ref: '#/$defs/PersonId__r1r2r3r4' },
        },
      },
      required: ['owner', 'file', 'either', 'people'],
    },
  });

  test('each marked position is replaced, and only declared data is kept', () => {
    const seen: string[] = [];
    const mapped = mapReferences(
      preparedUnitRoot({ $ref: '#/components/schemas/Owned__r1r2r3r6' }),
      {
        owner: 'person_a',
        file: { street: 'Main', extra: 'hidden' },
        either: { kind: 'none', who: 'person_not_marked' },
        people: ['person_b', 'person_c'],
        internal: 'never shown',
      },
      (kind, value) => {
        seen.push(kind);
        return kind === 'person' ? `ref:${String(value)}` : 'ref:file';
      },
    );
    expect(mapped).toEqual({
      owner: 'ref:person_a',
      file: 'ref:file',
      either: { kind: 'none', who: 'person_not_marked' },
      people: ['ref:person_b', 'ref:person_c'],
    });
    expect(seen).toEqual(['person', 'blob', 'person', 'person']);
  });

  test('a union branch is chosen before its references are read', () => {
    expect(
      mapReferences(
        { $ref: '#/$defs/Owned__r1r2r3r6' },
        {
          owner: 'person_a',
          file: { street: 'Main' },
          either: { kind: 'person', who: 'person_d' },
          people: [],
        },
        (_kind, value) => `ref:${String(value)}`,
      ),
    ).toMatchObject({ either: { kind: 'person', who: 'ref:person_d' } });
  });

  test('when every branch its constants name rejects a value, another branch that accepts it is walked', () => {
    // Two branches share `kind: 'file'` and both need a field the value lacks;
    // the general branch accepts it, so its reference is still replaced.
    const blob: Schema = { type: 'string', 'x-reference': 'blob' };
    const schema: Schema = {
      anyOf: [
        {
          type: 'object',
          properties: {
            kind: { const: 'file' },
            id: blob,
            a: { type: 'number' },
          },
          required: ['kind', 'id', 'a'],
        },
        {
          type: 'object',
          properties: {
            kind: { const: 'file' },
            id: blob,
            b: { type: 'number' },
          },
          required: ['kind', 'id', 'b'],
        },
        {
          type: 'object',
          properties: { kind: { type: 'string' }, id: blob },
          required: ['kind', 'id'],
        },
      ],
    };
    expect(
      mapReferences(
        schema,
        { kind: 'file', id: 'raw-blob-id' },
        (kind, value) => `<${kind}:${String(value)}>`,
      ),
    ).toEqual({ kind: 'file', id: '<blob:raw-blob-id>' });
  });

  test('a tagged type clones, prunes and compares by its base', () => {
    const tagged: SchemaEntry = {
      schema: { $ref: '#/$defs/Manifest__r1r2r3r5' },
      acceptsUndefined: false,
    };
    expect(createClone(tagged)({ street: 'Main', extra: 'x' })).toEqual({
      street: 'Main',
    });
    const value: { street: string; extra?: string } = {
      street: 'Main',
      extra: 'x',
    };
    createPrune<typeof value>(tagged)(value);
    expect(value).toEqual({ street: 'Main' });
    const equals = createEquals<object>(tagged);
    expect(equals({ street: 'Main' }, { street: 'Main', extra: 1 })).toBe(true);
    expect(equals({ street: 'Main' }, { street: 'Other' })).toBe(false);
  });

  test('a sole constant match that the value fails gives way to the branch that accepts it', () => {
    const either: SchemaEntry = {
      schema: {
        anyOf: [
          {
            type: 'object',
            properties: {
              kind: { const: 'person' },
              who: { $ref: '#/$defs/PersonId__r1r2r3r4' },
            },
            required: ['kind', 'who'],
          },
          {
            type: 'object',
            properties: { kind: { type: 'string' }, text: { type: 'string' } },
            required: ['kind', 'text'],
          },
        ],
      },
      acceptsUndefined: false,
    };
    expect(createClone(either)({ kind: 'person', text: 'hello' })).toEqual({
      kind: 'person',
      text: 'hello',
    });
  });
});
