import type { Brand } from '@inkibra/observable-cache';

export type JobProgressType<JobBrand extends string, JobBody = undefined> = {
  jobId: Brand<JobBrand>;
  status: 'pending' | 'running';
  body: JobBody;
};

export type JobResultType<JobBrand extends string, Result> = {
  jobId: Brand<JobBrand>;
  status: 'complete';
  result: Result;
};
