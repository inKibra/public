import type { Logger } from '@inkibra/logger';
import { Filter } from '@inkibra/observable-cache';
import { err, ok } from 'neverthrow';
import type { DbResult } from './db-result';
import type {
  Cas,
  Driver,
  EnsureCollectionOptions,
  MutationResult,
  TypedObjectBase,
} from './driver';
import { DALErrors } from './error-codes';

export type FindOptions<T extends TypedObjectBase, K extends keyof T> = {
  limit?: number;
  offset?: number;
  filter?: Filter<T, K | 'created' | 'modified' | 'deleted'>;
  orderBy?:
    | {
        field: K | 'created' | 'modified';
        direction: 'ASC' | 'DESC';
      }
    | readonly {
        field: K | 'created' | 'modified';
        direction: 'ASC' | 'DESC';
      }[];
};

type BaseObject = TypedObjectBase;

type OnlySimple<T> = {
  [P in keyof Required<T>]: Required<T>[P] extends string | number | boolean
    ? P extends keyof BaseObject
      ? never
      : P
    : never;
}[Exclude<keyof Required<T>, keyof BaseObject>];

type OnlySimpleArray<T> = {
  [P in keyof Required<T>]: Required<T>[P] extends Array<string> | Array<number>
    ? P
    : never;
}[keyof Required<T>];

type Deleted<TModel extends BaseObject> = {
  type: 'DELETED';
  oldType: TModel['type'];
  id: string;
};

export class DalBase<
  TModel extends BaseObject,
  TValueIndexes extends Array<Extract<OnlySimple<TModel>, string>>,
  TArrayIndexes extends Array<Extract<OnlySimpleArray<TModel>, string>>,
  TUpdates,
  TCollectionName extends string,
> {
  #driver: Driver;
  #type: TModel['type'];
  #version: TModel['version'];
  #valueIndexes: TValueIndexes;
  #arrayIndexes: TArrayIndexes;
  #collection: TCollectionName;
  #discriminator: (data: unknown) => data is TModel;
  static async init<
    TModel extends BaseObject,
    TValueIndexes extends Array<Extract<OnlySimple<TModel>, string>>,
    TArrayIndexes extends Array<Extract<OnlySimpleArray<TModel>, string>>,
    TUpdates,
    TCollectionName extends string,
  >(
    logger: Logger,
    {
      driver,
      type,
      version,
      valueIndexes,
      arrayIndexes,
      collection,
      discriminator,
      ensureCollectionOptions,
    }: {
      driver: Driver;
      type: TModel['type'];
      version: TModel['version'];
      valueIndexes: TValueIndexes;
      arrayIndexes: TArrayIndexes;
      collection: TCollectionName;
      discriminator: (data: unknown) => data is TModel;
      ensureCollectionOptions?: EnsureCollectionOptions;
    },
  ) {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'init',
    });

    const dal = new DalBase<
      TModel,
      TValueIndexes,
      TArrayIndexes,
      TUpdates,
      TCollectionName
    >({
      driver,
      type,
      version,
      valueIndexes,
      arrayIndexes,
      collection,
      discriminator,
    });

    // Ensure collection and indexes
    await driver.ensureCollection(
      logger,
      {
        name: collection,
        indexes: [
          { fields: ['type'] },
          { fields: ['version'] },
          { fields: ['id'] },
          { fields: ['deleted'] },
          ...valueIndexes.map((f) => ({ fields: [f] })),
          ...arrayIndexes.map((f) => ({ fields: [f] })),
        ],
      },
      ensureCollectionOptions,
    );

    // Ensure type-specific indexes
    await driver.ensureIndex(logger, collection, { fields: ['type'] }, type);
    if (version !== undefined) {
      await driver.ensureIndex(
        logger,
        collection,
        { fields: ['version'] },
        type,
      );
    }
    for (const indexedProperty of valueIndexes) {
      await driver.ensureIndex(
        logger,
        collection,
        { fields: [indexedProperty] },
        type,
      );
    }
    for (const indexedProperty of arrayIndexes) {
      await driver.ensureIndex(
        logger,
        collection,
        { fields: [indexedProperty] },
        type,
      );
    }

    return dal;
  }
  protected constructor({
    driver,
    type,
    version,
    valueIndexes,
    arrayIndexes,
    collection,
    discriminator,
  }: {
    driver: Driver;
    type: TModel['type'];
    version: TModel['version'];
    valueIndexes: TValueIndexes;
    arrayIndexes: TArrayIndexes;
    collection: TCollectionName;
    discriminator: (data: unknown) => data is TModel;
  }) {
    this.#driver = driver;
    this.#type = type;
    this.#version = version;
    this.#valueIndexes = valueIndexes;
    this.#arrayIndexes = arrayIndexes;
    this.#collection = collection;
    this.#discriminator = discriminator;
  }
  public get driver(): Driver {
    return this.#driver;
  }
  public get db(): Driver {
    // Backward compatibility alias
    return this.#driver;
  }
  public get version(): TModel['version'] {
    // TODO: enforce version selection on make query
    return this.#version;
  }

  public get discriminator(): (data: unknown) => data is TModel {
    return this.#discriminator;
  }
  public get type(): TModel['type'] {
    return this.#type;
  }
  public get valueIndexes(): TValueIndexes {
    return this.#valueIndexes;
  }
  public get arrayIndexes(): TArrayIndexes {
    return this.#arrayIndexes;
  }
  public get collection(): TCollectionName {
    return this.#collection;
  }
  public makeQuery(
    logger: Logger,
    {
      limit = 100,
      offset,
      filter,
    }: FindOptions<TModel, TValueIndexes[number] | TArrayIndexes[number]>,
    queryCommand = '*',
    includeDeleted = false,
  ) {
    let queryClause = '';
    const queryArgs: Array<
      string | boolean | number | readonly string[] | readonly number[]
    > = [this.type];
    const queryArgsOffset = 1;
    queryClause = `${queryClause}`;
    if (this.version !== undefined) {
      queryClause = `${queryClause} AND version=$${
        queryArgs.length + queryArgsOffset
      }`;
      queryArgs.push(this.version);
    }
    for (const key in filter) {
      if (Reflect.has(filter, key)) {
        const condition = Reflect.get(filter, key) as Filter.Filters;

        if (condition) {
          if ('operator' in condition) {
            switch (condition.operator) {
              case Filter.Operators.IS_NULL:
                throw new Error(
                  'Null-presence filters are unsupported by the legacy collection service',
                );
              case Filter.Operators.EQUAL:
                // thing = 5;
                queryClause = `${queryClause} AND \`${key}\`=$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition?.value);
                break;
              case Filter.Operators.LIKE_AND:
                if (condition.values.length) {
                  queryClause = `${queryClause} AND \`${key}\` LIKE '%${condition.values[0]}%'`;
                  for (let i = 1; i < condition.values.length; i++) {
                    queryClause = `${queryClause} AND \`${key}\` LIKE '%${condition.values[i]}%'`;
                  }
                }
                break;
              case Filter.Operators.LIKE_OR:
                if (condition.values.length) {
                  queryClause = `${queryClause} AND \`${key}\` LIKE '%${condition.values[0]}%'`;
                  for (let i = 1; i < condition.values.length; i++) {
                    queryClause = `${queryClause} OR \`${key}\` LIKE '%${condition.values[i]}%'`;
                  }
                }
                break;
              case Filter.Operators.NOT_EQUAL:
                // thing != 5;
                queryClause = `${queryClause} AND \`${key}\`!=$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.value);
                break;
              case Filter.Operators.BETWEEN:
                // thing BETWEEN 5 AND 10;
                queryClause = `${queryClause} AND \`${key}\` BETWEEN $${
                  queryArgs.length + queryArgsOffset
                } AND $${queryArgs.length + queryArgsOffset + 1}`;
                queryArgs.push(condition.firstValue);
                queryArgs.push(condition.secondValue);
                break;
              case Filter.Operators.GREATER_THAN:
                // thing > 5;
                queryClause = `${queryClause} AND \`${key}\`>$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.value);
                break;
              case Filter.Operators.LESS_THAN:
                // thing < 5;
                queryClause = `${queryClause} AND \`${key}\`<$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.value);
                break;
              case Filter.Operators.GREATER_THAN_OR_EQUAL:
                // thing >= 5;
                queryClause = `${queryClause} AND \`${key}\`>=$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.value);
                break;
              case Filter.Operators.LESS_THAN_OR_EQUAL:
                // thing <= 5;
                queryClause = `${queryClause} AND \`${key}\`<=$${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.value);
                break;
              case Filter.Operators.IN:
                // thing IN ["thing1", "thing2"];
                queryClause = `${queryClause} AND \`${key}\` IN $${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.values);
                break;
              case Filter.Operators.NOT_IN:
                // thing NOT IN ["thing1", "thing2"];
                queryClause = `${queryClause} AND \`${key}\` NOT IN $${
                  queryArgs.length + queryArgsOffset
                }`;
                queryArgs.push(condition.values);
                break;
              case Filter.Operators.ANY_IN:
                // ANY thing IN things SATISFIES thing IN ["thing1", "thing2"] END;
                queryClause = `${queryClause} AND ANY \`${key}\` IN \`${key}\` SATISFIES \`${key}\` IN $${
                  queryArgs.length + queryArgsOffset
                } END`;
                queryArgs.push(condition.values);
                break;
              case Filter.Operators.EVERY_IN:
                // EVERY thing IN things SATISFIES thing IN ["thing1", "thing2"] END;
                queryClause = `${queryClause} AND EVERY \`${key}\` IN \`${key}\` SATISFIES \`${key}\` IN $${
                  queryArgs.length + queryArgsOffset
                } END`;
                queryArgs.push(condition.values);
                break;
              case Filter.Operators.NOT_ANY_IN:
                // NOT ANY thing IN things SATISFIES thing IN ["thing1", "thing2"] END;
                queryClause = `${queryClause} AND NOT ANY \`${key}\` IN \`${key}\` SATISFIES \`${key}\` IN $${
                  queryArgs.length + queryArgsOffset
                } END`;
                queryArgs.push(condition.values);
                break;
              case Filter.Operators.NOT_EVERY_IN:
                // NOT EVERY thing IN things SATISFIES thing IN ["thing1", "thing2"] END;
                queryClause = `${queryClause} AND NOT EVERY \`${key}\` IN \`${key}\` SATISFIES \`${key}\` IN $${
                  queryArgs.length + queryArgsOffset
                } END`;
                queryArgs.push(condition.values);
                break;
            }
          }
        }
      }
    }
    queryClause = `${queryClause} LIMIT $${queryArgs.length + queryArgsOffset}`;
    queryArgs.push(limit);
    if (offset) {
      queryClause = `${queryClause} OFFSET $${queryArgs.length + queryArgsOffset}`;
      queryArgs.push(offset);
    }
    const query = `SELECT ${queryCommand} FROM bucket WHERE ${
      includeDeleted === false ? 'deleted IS MISSING and' : ''
    } type=$1 ${queryClause}`;
    logger.debug('Generated query', { query, queryArgs });
    return { query, queryArgs };
  }
  public async find(
    logger: Logger,
    {
      limit,
      filter,
      offset,
      orderBy,
    }: FindOptions<TModel, TValueIndexes[number] | TArrayIndexes[number]>,
    _consistent = true,
  ): Promise<DbResult<TModel[]>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'find',
    });
    logger.trace('find', { limit, filter, orderBy });

    const result = await this.#driver.find<TModel>(
      logger,
      this.collection,
      this.type,
      {
        limit,
        filter: filter as unknown as Filter<
          TModel,
          keyof TModel | 'created' | 'modified' | 'deleted'
        >,
        offset,
        orderBy,
      },
    );

    if (result.isErr()) {
      return result;
    }

    // Filter with discriminator
    const ret = result.value.value.filter(this.#discriminator);
    return ok({ value: ret, warnings: result.value.warnings });
  }
  public async findOne(
    logger: Logger,
    {
      filter,
    }: Pick<
      FindOptions<TModel, TValueIndexes[number] | TArrayIndexes[number]>,
      'filter'
    >,
    consistent = false,
  ): Promise<DbResult<TModel | undefined>> {
    const limit = 1;
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'findOne',
    });
    logger.trace('find', { limit, filter });
    const result = await this.find(logger, { limit, filter }, consistent);
    if (result.isErr()) {
      return err(result.error);
    }
    const [ret] = result.value.value;
    return ok({ value: ret, warnings: result.value.warnings });
  }
  public async exists(logger: Logger, id: string) {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'exists',
    });
    logger.trace('exists', { id });
    const res = await this.#driver.exists(logger, this.collection, id);
    return res;
  }

  public async get(
    logger: Logger,
    id: TModel['id'],
  ): Promise<DbResult<{ cas: Cas; value: TModel } | undefined>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'get',
    });
    logger.trace('get', { id });

    const result = await this.#driver.get<TModel>(logger, this.collection, id);

    if (result.isErr()) {
      return result;
    }

    const record = result.value.value;
    if (!record) {
      return ok({ value: undefined, warnings: result.value.warnings });
    }

    if (this.#discriminator(record.value)) {
      return ok({ value: record, warnings: result.value.warnings });
    }

    const reason = `get failed: type mismatch between ${this.type} and the returned type`;
    logger.warn(reason);
    return err(DALErrors.dbQuery(reason));
  }

  public async getMany(
    logger: Logger,
    ids: TModel['id'][],
  ): Promise<DbResult<{ value: TModel; cas: Cas }[]>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'getMany',
    });
    logger.trace('getMany', { ids });

    const result = await this.#driver.getMany<TModel>(
      logger,
      this.collection,
      ids,
    );

    if (result.isErr()) {
      return result;
    }

    const ret: { value: TModel; cas: Cas }[] = [];
    for (const [index, item] of result.value.value.entries()) {
      if (this.#discriminator(item.value)) {
        ret.push(item);
      } else {
        logger.warn(`getMany: type mismatch for id ${ids[index]}`);
      }
    }

    return ok({ value: ret, warnings: result.value.warnings });
  }

  public async replace(
    logger: Logger,
    cas: Cas,
    value: TModel,
  ): Promise<DbResult<{ cas: Cas }>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'replace',
    });
    logger.trace('replace', { cas, value });

    const result = await this.#driver.replace(logger, this.collection, cas, {
      ...value,
      modified: new Date().toISOString(),
    } as TModel);
    return result;
  }
  public async update(
    logger: Logger,
    existing: { cas: Cas; value: TModel },
    updates: TUpdates,
  ): Promise<DbResult<{ cas: Cas; value: TModel }>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'update',
    });
    logger.trace('update', { id: existing, updates });

    const obj = existing.value;
    Object.assign(obj, updates);
    const result = await this.#driver.replace(
      logger,
      this.collection,
      existing.cas,
      obj,
    );

    if (result.isErr()) {
      return result as DbResult<{ cas: Cas; value: TModel }>;
    }

    return ok({
      value: { cas: result.value.value.cas, value: obj },
      warnings: result.value.warnings,
    });
  }
  public async delete(
    logger: Logger,
    existing: { cas: Cas; value: TModel },
  ): Promise<DbResult<{ cas: Cas; value: Deleted<TModel> }>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'delete',
    });
    logger.trace('delete', { existing });

    const obj = existing.value;
    const deleted = Object.assign(obj, {
      type: 'DELETED',
      deleted: new Date().toISOString(),
      oldType: obj.type,
    });
    const result = await this.#driver.replace(
      logger,
      this.collection,
      existing.cas,
      deleted,
    );

    if (result.isErr()) {
      return result as DbResult<{ cas: Cas; value: Deleted<TModel> }>;
    }

    return ok({
      value: { cas: result.value.value.cas, value: deleted as Deleted<TModel> },
      warnings: result.value.warnings,
    });
  }

  public async insert(
    logger: Logger,
    obj: TModel,
    created = new Date().toISOString(),
  ): Promise<DbResult<MutationResult>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'insert',
    });
    logger.trace('insert', { obj: obj.id });

    const result = await this.#driver.insert(logger, this.collection, {
      ...obj,
      created,
      modified: created,
    } as TModel);

    return result;
  }

  public async insertMany(
    logger: Logger,
    objs: TModel[],
  ): Promise<DbResult<PromiseSettledResult<MutationResult>[]>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'insertMany',
    });
    logger.trace('insertMany', { objs: objs.map((o) => o.id) });

    const created = new Date().toISOString();
    const result = await this.#driver.insertMany(
      logger,
      this.collection,
      objs.map((obj) => ({ ...obj, created, modified: created }) as TModel),
    );

    return result;
  }

  public async countFiltered(
    logger: Logger,
    {
      filter,
    }: {
      filter: Filter<
        TModel,
        | TValueIndexes[number]
        | TArrayIndexes[number]
        | 'created'
        | 'modified'
        | 'deleted'
      >;
    },
    _consistent = true,
  ): Promise<DbResult<number>> {
    logger = logger.child({
      component: 'dal-connection: service',
      method: 'count',
    });
    logger.trace('count', { filter });

    const result = await this.#driver.countFiltered(
      logger,
      this.collection,
      this.type,
      filter as unknown as Filter<
        TModel,
        keyof TModel | 'created' | 'modified' | 'deleted'
      >,
    );

    return result;
  }
}
