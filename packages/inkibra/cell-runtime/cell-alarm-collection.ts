import {
  defineCollectionSchema,
  Index,
  type BoundCollectionOf,
  type ModelHandleOf,
  type ModelBase,
} from '@inkibra/dal-connection';
import type { IsoDateTime } from '@inkibra/api-base/constants/timestamp';
import { isCellAlarmRecord } from './cell-alarm-collection.schemas';

export const CELL_ALARM_COLLECTION = 'cell_alarm_state';
export const CELL_ALARM_TYPE = 'CELL_ALARM';

export type CellAlarmRecord = ModelBase & {
  type: typeof CELL_ALARM_TYPE;
  name: string;
  scheduledAt: IsoDateTime;
  generation: string;
};
const cellAlarmIndexes = {
  byScheduledAtName: Index.value({ fields: ['scheduledAt', 'name'] }),
} as const;
const cellAlarmPartitions = {} as const;

export const cellAlarmCollectionSchema = defineCollectionSchema(
  CELL_ALARM_COLLECTION,
).addModel<
  CellAlarmRecord,
  typeof cellAlarmIndexes,
  typeof cellAlarmPartitions
>(CELL_ALARM_TYPE, {
  version: 0,
  indexes: cellAlarmIndexes,
  partitions: cellAlarmPartitions,
});

export const cellAlarmCollection = cellAlarmCollectionSchema.buildRuntime({
  CELL_ALARM: {
    discriminator: isCellAlarmRecord,
  },
});

export type CellAlarmCollection = typeof cellAlarmCollection;
export type CellAlarmModelDAL = ModelHandleOf<
  CellAlarmCollection,
  'CELL_ALARM'
>;
export type CellAlarmBoundCollection =
  BoundCollectionOf<CellAlarmCollection>['models'];
export type CellAlarmBoundModelDAL = CellAlarmModelDAL;
