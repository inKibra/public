import typia from 'typia/lib/module';
import type {
  DeploymentSecretNames,
  DeploymentWranglerVars,
  WorkerSecretsResponse,
} from './check-deployment-bindings';

export const validateParseDeploymentSecretNames =
  typia.json.createValidateParse<DeploymentSecretNames>();
export const validateParseDeploymentWranglerVars =
  typia.json.createValidateParse<DeploymentWranglerVars>();
export const validateParseWorkerSecretsResponse =
  typia.json.createValidateParse<WorkerSecretsResponse>();
