import typia from 'typia/lib/module';
import type { UpgradeMarker } from './model-upgrade';

export const validateUpgradeMarker = typia.createValidate<UpgradeMarker>();
