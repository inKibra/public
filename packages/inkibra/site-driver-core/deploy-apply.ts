import type { SiteDriverConfig } from './config';
import type { SiteDriverCompiledDeploySpec } from './deploy-compile';

export type SiteDriverKvNamespaceApplySpec = {
  title: string;
  id?: string;
  managed?: boolean;
};

export type SiteDriverDeployApplyContext = {
  accountId: string;
  compatibilityDate?: string;
  compatibilityFlags?: string[];
  keepStage?: boolean;
  r2Buckets?: Record<string, string>;
  kvNamespaces?: Record<string, SiteDriverKvNamespaceApplySpec>;
  vars?: Record<string, string>;
  secrets?: Record<string, string>;
};

export type SiteDriverDeployStdinEnvelope = {
  config: SiteDriverConfig;
  applyContext?: SiteDriverDeployApplyContext;
};

export type SiteDriverAppliedKvNamespace = {
  bindingName: string;
  id: string;
  title: string;
};

export type SiteDriverAppliedWorkerResult = {
  scriptName: string;
  routes: string[];
  r2Bindings: Record<string, string>;
  serviceBindings: Record<string, string>;
  kvBindings: Record<string, SiteDriverAppliedKvNamespace>;
  plainTextBindings: string[];
  secretNames: string[];
};

export type SiteDriverApplyResult = {
  configVersion: string;
  compiled: SiteDriverCompiledDeploySpec;
  worker: SiteDriverAppliedWorkerResult;
};

export type SiteDriverDestroyResult = {
  configVersion: string;
  scriptName: string;
  deletedWorker: boolean;
  deletedKvNamespaces: Array<{
    bindingName: string;
    id: string;
    title: string;
  }>;
};
