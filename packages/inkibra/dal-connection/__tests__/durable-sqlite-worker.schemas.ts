import typia from 'typia/lib/module';
import type {
  IndexedUpgradeV1,
  IndexedUpgradeV2,
} from './durable-sqlite-worker';

export const isIndexedUpgradeV1 = typia.createIs<IndexedUpgradeV1>();
export const isIndexedUpgradeV2 = typia.createIs<IndexedUpgradeV2>();
