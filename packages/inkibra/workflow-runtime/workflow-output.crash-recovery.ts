import type { JsonValue } from '@inkibra/api-base/json-value';

export type CrashRecoveryEvidence = {
  pid: number;
  boundary: string;
  scheduledArgs?: JsonValue;
  instance?: JsonValue;
  events?: JsonValue;
  outputs?: JsonValue;
  claim?: JsonValue;
  output?: JsonValue;
  checkpoint?: JsonValue;
};
