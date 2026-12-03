import type { Logger } from '@inkibra/logger';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../collection-builder';
import type { Driver, VersionedDriver } from '../driver';
import { ReadBudget, STANDALONE_READ_BUDGET } from '../read-safety';

type OwnedRow = ModelBase & { type: 'OWNED'; ownerId: string; payload: string };
const ownedCollection = (name: string, versioned = false) =>
  defineCollection(name, { versioned })
    .addModel('OWNED', {
      version: 1,
      discriminator: discriminatorByType<OwnedRow>('OWNED'),
      indexes: {},
      partitions: {},
    })
    .build();

export async function exerciseOwnerReads(driver: Driver, logger: Logger) {
  const collection = ownedCollection('owner_read_contract');
  await collection.initialize(logger, driver, { createIfNotExists: true });
  const model = collection.bind(driver).models.OWNED;
  const owner = { field: 'ownerId', value: 'alice' } as const;
  (
    await model.insert(logger, {
      id: 'owned',
      type: 'OWNED',
      ownerId: 'alice',
      payload: 'private',
    })
  )._unsafeUnwrap();
  (
    await model.insert(logger, {
      id: 'foreign',
      type: 'OWNED',
      ownerId: 'bob',
      payload: 'foreign secret',
    })
  )._unsafeUnwrap();
  const owned = (
    await model.getForOwner(logger, 'owned', owner)
  )._unsafeUnwrap().value;
  if (!owned) throw new Error('Owned fixture is missing');
  (
    await driver.insert(logger, collection.schema.name, {
      ...owned.value,
      id: 'old-version',
      version: 0,
    })
  )._unsafeUnwrap();
  (
    await driver.insert(logger, collection.schema.name, {
      ...owned.value,
      id: 'other-type',
      type: 'OTHER',
    })
  )._unsafeUnwrap();
  const budget = new ReadBudget(STANDALONE_READ_BUDGET);
  const absent = await budget.run(async () => {
    const values = [];
    for (const id of ['foreign', 'missing', 'old-version', 'other-type']) {
      values.push(
        (await model.getForOwner(logger, id, owner))._unsafeUnwrap().value ===
          undefined,
      );
    }
    return values;
  });
  const tx = await driver.beginTransaction();
  let transferred: string | undefined;
  let previousOwnerHidden = false;
  try {
    const bound = collection.bind(tx).models.OWNED;
    (
      await bound.replace(
        logger,
        { ...owned.value, ownerId: 'bob' },
        { cas: owned.cas },
      )
    )._unsafeUnwrap();
    previousOwnerHidden =
      (await bound.getForOwner(logger, 'owned', owner))._unsafeUnwrap()
        .value === undefined;
    transferred = (
      await bound.getForOwner(logger, 'owned', {
        field: 'ownerId',
        value: 'bob',
      })
    )._unsafeUnwrap().value?.value.payload;
  } finally {
    await tx.rollback();
  }
  const afterRollback = (
    await model.getForOwner(logger, 'owned', owner)
  )._unsafeUnwrap().value;
  if (!afterRollback) throw new Error('Rollback lost the owned row');
  (
    await model.remove(logger, 'owned', { cas: afterRollback.cas })
  )._unsafeUnwrap();
  const deletedHidden =
    (await model.getForOwner(logger, 'owned', owner))._unsafeUnwrap().value ===
    undefined;
  const forensic = (
    await model.getForOwner(logger, 'owned', owner, { includeDeleted: true })
  )._unsafeUnwrap().value;
  if (!forensic) throw new Error('Retained owner row is missing');
  const foreignForensicHidden =
    (
      await model.getForOwner(
        logger,
        'owned',
        { field: 'ownerId', value: 'bob' },
        { includeDeleted: true },
      )
    )._unsafeUnwrap().value === undefined;
  (await model.restore(logger, 'owned', { cas: forensic.cas }))._unsafeUnwrap();
  return {
    owned: owned.value.payload,
    absent,
    deniedRowsReturned: budget.usage.rowsReturned,
    previousOwnerHidden,
    transferred,
    restoredOwner: (
      await model.getForOwner(logger, 'owned', owner)
    )._unsafeUnwrap().value?.value.ownerId,
    deletedHidden,
    forensic: forensic.value.payload,
    foreignForensicHidden,
  };
}

export async function exerciseOwnerReadViews(
  driver: VersionedDriver,
  logger: Logger,
) {
  const collection = ownedCollection('owner_read_views', true);
  await collection.initialize(logger, driver, { createIfNotExists: true });
  const model = collection.bind(driver).models.OWNED;
  (
    await model.insert(logger, {
      id: 'changing',
      type: 'OWNED',
      ownerId: 'alice',
      payload: 'before',
    })
  )._unsafeUnwrap();
  const original = (
    await model.getForOwner(logger, 'changing', {
      field: 'ownerId',
      value: 'alice',
    })
  )._unsafeUnwrap().value;
  if (!original) throw new Error('Versioned owner fixture is missing');
  const branch = (await driver.openBranch())._unsafeUnwrap().value;
  try {
    (
      await model.replace(
        logger,
        { ...original.value, ownerId: 'bob', payload: 'after' },
        { cas: original.cas },
      )
    )._unsafeUnwrap();
    const checkpoint = (await branch.checkpoint())._unsafeUnwrap().value;
    try {
      const pinned = collection.bind(checkpoint.source).models.OWNED;
      return {
        mainOldOwnerHidden:
          (
            await model.getForOwner(logger, 'changing', {
              field: 'ownerId',
              value: 'alice',
            })
          )._unsafeUnwrap().value === undefined,
        mainNewOwner: (
          await model.getForOwner(logger, 'changing', {
            field: 'ownerId',
            value: 'bob',
          })
        )._unsafeUnwrap().value?.value.payload,
        pinnedOwner: (
          await pinned.getForOwner(logger, 'changing', {
            field: 'ownerId',
            value: 'alice',
          })
        )._unsafeUnwrap().value?.value.payload,
        pinnedFutureOwnerHidden:
          (
            await pinned.getForOwner(logger, 'changing', {
              field: 'ownerId',
              value: 'bob',
            })
          )._unsafeUnwrap().value === undefined,
      };
    } finally {
      (await checkpoint.discard())._unsafeUnwrap();
    }
  } finally {
    (await branch.retire())._unsafeUnwrap();
  }
}
