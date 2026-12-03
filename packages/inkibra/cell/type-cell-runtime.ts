import type { Transaction } from '@inkibra/dal-connection';
import type { CellAddress } from './type-cell-address';

export type CellAlarmHandler = (scheduledAt: number) => void | Promise<void>;

export type CellAlarm = {
  schedule: (scheduledAt: number | Date) => Promise<void>;
  cancel: () => Promise<void>;
};

export type CellAlarmTransactionRegistry = {
  schedule: (name: string, scheduledAt: number | Date) => Promise<void>;
  cancel: (name: string) => Promise<void>;
  publish: () => void;
};

export type CellAlarmRegistry = {
  register: (name: string, handler: CellAlarmHandler) => CellAlarm;
  bindTransaction: (transaction: Transaction) => CellAlarmTransactionRegistry;
};

export type CellRuntimeContext<
  TDatabase,
  TAddress extends CellAddress = CellAddress,
> = {
  address: TAddress;
  database: TDatabase;
  alarms: CellAlarmRegistry;
};
