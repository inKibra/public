// eslint-disable-next-line no-restricted-imports -- typia is allowed in schema files
import typia from 'typia';
import type { EmptyObject } from './constants/empty-object';
import type { SimpleSuccess } from './constants/simple-success';

export const validateSimpleSuccess = typia.createValidate<SimpleSuccess>();
export const validateEmptyObject = typia.createValidate<EmptyObject>();
