import { describe, expect, test } from 'bun:test';
import {
  CellAddress,
  CellAddressMissingIdError,
  CellAddressMissingNamespaceError,
  CellAddressNamespaceContainsSeparatorError,
  type CellAddress as CellAddressType,
} from './type-cell-address';

const validAddress: CellAddressType<'billing'> = 'billing/invoice-42';

// @ts-expect-error A namespace-qualified address cannot be assigned an unqualified string.
const invalidAddress: CellAddressType<'billing'> = 'invoice-42';
void invalidAddress;

// @ts-expect-error A billing address cannot be used where a shipping address is required.
const wrongNamespace: CellAddressType<'shipping'> = validAddress;
void wrongNamespace;

describe('CellAddress', () => {
  test('preserves the namespace in create result types', () => {
    const result = CellAddress.create('billing', 'invoice-42');
    if (result.isOk()) {
      const billing: CellAddressType<'billing'> = result.value;
      // @ts-expect-error A billing result must not widen into another namespace.
      const shipping: CellAddressType<'shipping'> = result.value;
      void billing;
      void shipping;
    }
  });

  test('creates and parses a namespace-qualified address', () => {
    const created = CellAddress.create('billing', 'invoice-42');
    expect(created.isOk()).toBe(true);
    expect(created._unsafeUnwrap()).toBe('billing/invoice-42');

    const parsed = CellAddress.parse('billing/invoice-42');
    expect(parsed.isOk()).toBe(true);
    expect(parsed._unsafeUnwrap()).toEqual({
      address: 'billing/invoice-42',
      namespace: 'billing',
      id: 'invoice-42',
    });
  });

  test.each([
    [
      'empty namespace',
      '',
      'id',
      CellAddressMissingNamespaceError,
      'CELL_ADDRESS_MISSING_NAMESPACE',
      'Cell address namespace is required',
      '/id',
    ],
    [
      'separator in namespace',
      'billing/invoices',
      'id',
      CellAddressNamespaceContainsSeparatorError,
      'CELL_ADDRESS_NAMESPACE_CONTAINS_SEPARATOR',
      'Cell address namespace must not contain a separator',
      'billing/invoices/id',
    ],
    [
      'empty id',
      'billing',
      '',
      CellAddressMissingIdError,
      'CELL_ADDRESS_MISSING_ID',
      'Cell address ID is required',
      'billing/',
    ],
  ] as const)(
    'rejects %s on creation',
    (_name, namespace, id, expectedError, code, message, value) => {
      const result = CellAddress.create(namespace, id);
      expect(result.isErr()).toBe(true);
      const error = result._unsafeUnwrapErr();
      expect(expectedError.is(error)).toBe(true);
      expect(error.code).toBe(code);
      expect(error.message).toBe(message);
      expect(error.data).toEqual({ value });
    },
  );

  test.each([
    [
      '',
      CellAddressMissingIdError,
      'CELL_ADDRESS_MISSING_ID',
      'Cell address ID is required',
    ],
    [
      '/id',
      CellAddressMissingNamespaceError,
      'CELL_ADDRESS_MISSING_NAMESPACE',
      'Cell address namespace is required',
    ],
    [
      'billing/',
      CellAddressMissingIdError,
      'CELL_ADDRESS_MISSING_ID',
      'Cell address ID is required',
    ],
  ] as const)(
    'rejects malformed parsed address %j',
    (value, expectedError, code, message) => {
      const result = CellAddress.parse(value);
      expect(result.isErr()).toBe(true);
      const error = result._unsafeUnwrapErr();
      expect(expectedError.is(error)).toBe(true);
      expect(error.code).toBe(code);
      expect(error.message).toBe(message);
      expect(error.data).toEqual({ value });
    },
  );
});
