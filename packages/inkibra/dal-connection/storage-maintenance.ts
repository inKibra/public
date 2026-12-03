/**
 * Storage maintenance contracts: what a store holds (`StorageReport`) and the
 * startup index work of a Durable Object collection (`IndexEvolution`).
 * Implemented by the Durable Object SQLite driver; isomorphic so hosts can
 * return them.
 */

/**
 * One collection's startup index work (`evolveIndexes`), a transaction per
 * step. Steps report rows, not durations: inside a Worker the clock does not
 * advance during synchronous SQLite work.
 */
export type IndexEvolution = {
  readonly collection: string;
  readonly steps: readonly {
    readonly step: string;
    /** Rows the step removed, for revision purges. */
    readonly rows?: number;
  }[];
};

/** One model type's rows at one stored version. */
export type StoredTypeStorage = {
  readonly type: string;
  /** Rows at a version their model no longer declares are invisible to its reads. */
  readonly version: number;
  readonly rows: number;
  /** Rows a read of the main view can return; all rows on an unversioned table. */
  readonly headRows: number;
  readonly payloadBytes: number;
  readonly largestPayloadBytes: number;
};

export type CollectionStorage = {
  readonly collection: string;
  /** `other`: the stored table differs from the declared one. */
  readonly layout: 'missing' | 'current' | 'other';
  readonly types: readonly StoredTypeStorage[];
};

export type StorageReport = {
  /** The whole Durable Object database, from SQLite's page count. */
  readonly databaseBytes: number;
  readonly collections: readonly CollectionStorage[];
};
