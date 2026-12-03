import typia from 'typia/lib/module';
import type { CellAlarmRecord } from './cell-alarm-collection';

export const isCellAlarmRecord = typia.createIs<CellAlarmRecord>();
