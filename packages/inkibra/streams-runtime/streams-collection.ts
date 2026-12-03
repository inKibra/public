import {
  defineCollection,
  discriminatorByType,
  Index,
  type ModelBase,
} from '@inkibra/dal-connection';
import type { StreamWireValue } from '@inkibra/streams-api';

export type StreamHeadRecord = ModelBase & {
  readonly type: 'HEAD';
  readonly streamKey: string;
  readonly sequence: number;
  /**
   * When the stream's newest event leaves its age retention (its append's
   * `maxAgeMs`): then nothing of the stream is left to read. Absent: the
   * newest event was appended without age retention, and stays.
   */
  readonly expiresAt?: string;
};

export type StreamEventRecord = ModelBase & {
  readonly type: 'EVENT';
  readonly streamKey: string;
  readonly sequence: number;
  readonly event: string;
  readonly data: StreamWireValue;
  readonly timestamp: string;
  readonly idempotencyKey?: string;
};

export type StreamAppendReceiptRecord = ModelBase & {
  readonly type: 'APPEND_RECEIPT';
  readonly streamKey: string;
  readonly idempotencyKey: string;
  readonly event: string;
  readonly data: StreamWireValue;
  readonly sequence: number;
};

export const streamsCollection = defineCollection('streams')
  .addModel('HEAD', {
    version: 0,
    indexes: {},
    discriminator: discriminatorByType<StreamHeadRecord>('HEAD'),
  })
  .addModel('EVENT', {
    version: 0,
    indexes: {
      streams_event_replay_idx: Index.value({
        fields: ['type', 'streamKey', 'sequence'],
      }),
      // Age retention retires oldest first; within one timestamp, by
      // sequence, so what it keeps is always a sequence suffix.
      byStreamTimestamp: Index.value({
        fields: ['streamKey', 'timestamp', 'sequence'],
      }),
    },
    discriminator: discriminatorByType<StreamEventRecord>('EVENT'),
  })
  .addModel('APPEND_RECEIPT', {
    version: 0,
    indexes: {},
    discriminator:
      discriminatorByType<StreamAppendReceiptRecord>('APPEND_RECEIPT'),
  })
  .build();

export type StreamsDriverBoundCollection = typeof streamsCollection;
