// eslint-disable-next-line no-restricted-imports -- typia validators must be authored in schema files.
import typia from 'typia';
import type { CrashRecoveryEvidence } from './workflow-output.crash-recovery';

export const validateCrashRecoveryEvidence =
  typia.createValidate<CrashRecoveryEvidence>();
