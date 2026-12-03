// eslint-disable-next-line no-restricted-imports -- typia validators must be authored in schema files.
import typia from 'typia';
import type { IsoUtcInstant } from './timestamp';

export const validateIsoUtcInstant = typia.createValidate<IsoUtcInstant>();
