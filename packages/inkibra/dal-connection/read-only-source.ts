import { err } from 'neverthrow';
import type {
  DataOperations,
  Transaction,
  TransactionOptions,
  ViewSource,
} from './driver';
import { DALErrors } from './error-codes';

/** Reject mutations before driver admission, including helpers which misclassify a read. */
export function readOnlyDataOperations(source: DataOperations): DataOperations {
  const denied = async () =>
    err(DALErrors.dbQuery('Source is read-only', undefined, 'read-only'));
  return Object.freeze({
    readViewIdentity: source.readViewIdentity,
    get: source.get.bind(source),
    getMany: source.getMany.bind(source),
    find: source.find.bind(source),
    findPartition: source.findPartition.bind(source),
    select: source.select.bind(source),
    exists: source.exists.bind(source),
    countFiltered: source.countFiltered.bind(source),
    aggregate: source.aggregate.bind(source),
    insert: denied,
    insertMany: denied,
    upsert: denied,
    replace: denied,
    remove: denied,
    softRemove: denied,
    restore: denied,
    bulkUpdate: denied,
  });
}

/** Preserve host-owned transaction lifetime without exposing writable data operations. */
export function readOnlyTransaction(source: Transaction): Transaction {
  return Object.freeze({
    ...readOnlyDataOperations(source),
    get isActive() {
      return source.isActive;
    },
    commit: source.commit.bind(source),
    rollback: source.rollback.bind(source),
    [Symbol.asyncDispose]: source[Symbol.asyncDispose].bind(source),
  });
}

/** No connection/maintenance escape hatch; nested transactions remain read-only. */
export function readOnlyViewSource(source: ViewSource): ViewSource {
  return Object.freeze({
    ...readOnlyDataOperations(source),
    async beginTransaction(options?: TransactionOptions) {
      return readOnlyTransaction(await source.beginTransaction(options));
    },
  });
}
