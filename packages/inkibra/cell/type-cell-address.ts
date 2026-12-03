import { defineError, type ErrorDescriptorType } from '@inkibra/error-base';
import { err, ok, type Result } from 'neverthrow';

export type CellAddress<TNamespace extends string = string> =
  `${TNamespace}/${string}`;

export type CellAddressParts<TNamespace extends string = string> = {
  address: CellAddress<TNamespace>;
  namespace: TNamespace;
  id: string;
};

export const CellAddressMissingNamespaceError = defineError<
  'CELL_ADDRESS_MISSING_NAMESPACE',
  { value: string }
>(
  'CELL_ADDRESS_MISSING_NAMESPACE',
).message<'Cell address namespace is required'>();
export type CellAddressMissingNamespaceError = ErrorDescriptorType<
  typeof CellAddressMissingNamespaceError
>;

export const CellAddressNamespaceContainsSeparatorError = defineError<
  'CELL_ADDRESS_NAMESPACE_CONTAINS_SEPARATOR',
  { value: string }
>(
  'CELL_ADDRESS_NAMESPACE_CONTAINS_SEPARATOR',
).message<'Cell address namespace must not contain a separator'>();
export type CellAddressNamespaceContainsSeparatorError = ErrorDescriptorType<
  typeof CellAddressNamespaceContainsSeparatorError
>;

export const CellAddressMissingIdError = defineError<
  'CELL_ADDRESS_MISSING_ID',
  { value: string }
>('CELL_ADDRESS_MISSING_ID').message<'Cell address ID is required'>();
export type CellAddressMissingIdError = ErrorDescriptorType<
  typeof CellAddressMissingIdError
>;

export type CellAddressError =
  | CellAddressMissingNamespaceError
  | CellAddressNamespaceContainsSeparatorError
  | CellAddressMissingIdError;

export namespace CellAddress {
  export function create<TNamespace extends string>(
    namespace: TNamespace,
    id: string,
  ): Result<CellAddress<TNamespace>, CellAddressError> {
    if (namespace.length === 0) {
      return err(
        CellAddressMissingNamespaceError.create(
          'Cell address namespace is required',
          { value: `${namespace}/${id}` },
        ),
      );
    }
    if (namespace.includes('/')) {
      return err(
        CellAddressNamespaceContainsSeparatorError.create(
          'Cell address namespace must not contain a separator',
          { value: `${namespace}/${id}` },
        ),
      );
    }
    if (id.length === 0) {
      return err(
        CellAddressMissingIdError.create('Cell address ID is required', {
          value: `${namespace}/${id}`,
        }),
      );
    }

    const address: CellAddress<TNamespace> = `${namespace}/${id}`;
    return ok(address);
  }

  export function parse(
    value: string,
  ): Result<
    CellAddressParts,
    CellAddressMissingNamespaceError | CellAddressMissingIdError
  > {
    const separator = value.indexOf('/');
    if (separator === 0) {
      return err(
        CellAddressMissingNamespaceError.create(
          'Cell address namespace is required',
          { value },
        ),
      );
    }
    if (separator < 0 || separator === value.length - 1) {
      return err(
        CellAddressMissingIdError.create('Cell address ID is required', {
          value,
        }),
      );
    }

    const namespace = value.slice(0, separator);
    const id = value.slice(separator + 1);
    const address: CellAddress = `${namespace}/${id}`;
    return ok({ address, namespace, id } satisfies CellAddressParts);
  }
}
