import typia from 'typia/lib/module';
import type {
  UpgradeCallV0,
  UpgradeCallV1,
  UpgradeNoteV1,
  UpgradeNoteV2,
} from './model-upgrade-contract';

export const isUpgradeNoteV1 = typia.createIs<UpgradeNoteV1>();
export const isUpgradeNoteV2 = typia.createIs<UpgradeNoteV2>();
export const isUpgradeCallV0 = typia.createIs<UpgradeCallV0>();
export const isUpgradeCallV1 = typia.createIs<UpgradeCallV1>();
