import typia from 'typia/lib/module';
import type { PageContinuation } from './pagination';

export const validatePageContinuation =
  typia.createValidate<PageContinuation>();
