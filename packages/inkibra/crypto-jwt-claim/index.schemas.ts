// eslint-disable-next-line no-restricted-imports -- typia validators must be authored in schema files.
import typia from 'typia/lib/module';
import type { IRegisteredTokenObject } from './index';

export const validateRegisteredTokenObject =
  typia.createValidate<IRegisteredTokenObject>();
