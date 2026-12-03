import typia from 'typia/lib/module';
import type {
  CurrentRow,
  LegacyRow,
} from './collection-builder.schema-runtime.test';

export const isCurrentRow = typia.createIs<CurrentRow>();
export const isLegacyRow = typia.createIs<LegacyRow>();
