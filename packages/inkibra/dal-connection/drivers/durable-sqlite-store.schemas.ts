import typia from 'typia/lib/module';
import type {
  StoredPayload,
  StoredRow,
  StoredRowIdentity,
  WinnerRow,
} from './durable-sqlite-store';

export const validateStoredRows = typia.createValidate<StoredRow[]>();
export const validateStoredRowIdentities =
  typia.createValidate<StoredRowIdentity[]>();
export const validateWinnerRow = typia.createValidate<WinnerRow>();
export const validateParseStoredPayload =
  typia.json.createValidateParse<StoredPayload>();
