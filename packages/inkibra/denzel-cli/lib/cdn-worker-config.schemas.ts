// eslint-disable-next-line no-restricted-imports -- typia is allowed in schemas
import typia from 'typia';
import type {
  CdnWorkerConfig,
  CdnWorkerDeploymentRecord,
} from './cdn-worker-config';

export const validateParseCdnWorkerConfig =
  typia.json.createValidateParse<CdnWorkerConfig>();

export const validateParseCdnWorkerDeploymentRecord =
  typia.json.createValidateParse<CdnWorkerDeploymentRecord>();
