import typia from 'typia/lib/module';
import type { HostApplicationCheckpoint } from './transactional-host-application';

export const validateHostApplicationCheckpoint =
  typia.createValidate<HostApplicationCheckpoint>();
