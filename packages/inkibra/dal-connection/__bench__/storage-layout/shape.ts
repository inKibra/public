/**
 * A construct-shaped collection for storage-layout measurements: one versioned
 * table holding many model types, dominated by transcript rows, with a few
 * person-owned types that a person ("audience") partition groups together and
 * one array field (group membership). Synthetic on purpose: the DAL is a
 * foundation and must not import its consumers.
 */
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../../collection-builder';
import { Index, Key } from '../../declarations';

export type LogEntry = ModelBase & {
  type: 'LOG';
  lane: string;
  seq: number;
  ts: string;
  kind: string;
  conversationId: string;
  text: string;
};
export type Person = ModelBase & { type: 'PERSON'; displayLabel: string };
export type Endpoint = ModelBase & {
  type: 'ENDPOINT';
  endpointKey: string;
  personId: string;
};
export type Lane = ModelBase & {
  type: 'LANE';
  pattern: string;
  preparedPersonId?: string;
};
export type Grant = ModelBase & {
  type: 'GRANT';
  sourceKey: string;
  audienceKey: string;
  state: 'active' | 'revoked';
  grantKey: string;
};
export type Conversation = ModelBase & {
  type: 'CONVERSATION';
  lane: string;
  memberEndpointIds: string[];
  memberPersonIds: string[];
};
export type Filler<T extends string> = ModelBase & {
  type: T;
  name: string;
  tags?: string[];
};

/** Schema changes applied to a populated table; each touches one small type. */
export type ShapeVariant =
  | 'none'
  /** FILLER_A joins the audience partition through `name`. */
  | 'joins-partition'
  /** FILLER_B declares an array index on `tags`. */
  | 'array-index'
  /** FILLER_C declares one more per-type value index. */
  | 'value-index';

export const SHAPE_VARIANTS: readonly ShapeVariant[] = [
  'none',
  'joins-partition',
  'array-index',
  'value-index',
];

function core() {
  return defineCollection('layout_bench', { versioned: true })
    .addPartition('audience', { key: [Key.text()] })
    .addModel('LOG', {
      version: 1,
      discriminator: discriminatorByType<LogEntry>('LOG'),
      partitions: { audience: null },
      indexes: {
        byLaneSeq: Index.value({ fields: ['lane', 'seq', 'id'] }),
        byLaneTs: Index.value({ fields: ['lane', 'ts', 'seq', 'id'] }),
        byConversationId: Index.value({ fields: ['conversationId'] }),
        byKind: Index.value({ fields: ['kind'] }),
        bySeq: Index.value({ fields: ['seq'] }),
      },
    })
    .addModel('PERSON', {
      version: 1,
      discriminator: discriminatorByType<Person>('PERSON'),
      partitions: { audience: ['id'] },
      indexes: {},
    })
    .addModel('ENDPOINT', {
      version: 1,
      discriminator: discriminatorByType<Endpoint>('ENDPOINT'),
      partitions: { audience: ['personId'] },
      indexes: {
        byEndpointKey: Index.value({ fields: ['endpointKey'], unique: true }),
        // Per-type lookups by a partition key are declared.
        byPerson: Index.value({ fields: ['personId'] }),
      },
    })
    .addModel('LANE', {
      version: 1,
      discriminator: discriminatorByType<Lane>('LANE'),
      partitions: { audience: ['preparedPersonId'] },
      indexes: {
        byPattern: Index.value({ fields: ['pattern'], unique: true }),
      },
    })
    .addModel('GRANT', {
      version: 1,
      discriminator: discriminatorByType<Grant>('GRANT'),
      partitions: { audience: ['audienceKey'] },
      indexes: {
        bySourceStateGrant: Index.value({
          fields: ['sourceKey', 'state', 'grantKey'],
        }),
      },
    })
    .addModel('CONVERSATION', {
      version: 1,
      discriminator: discriminatorByType<Conversation>('CONVERSATION'),
      partitions: { audience: null },
      indexes: {
        byLane: Index.value({ fields: ['lane'] }),
        byMemberEndpoints: Index.array({ fields: ['memberEndpointIds'] }),
      },
    });
}

const fillerDeclaration = <T extends string>(type: T) => ({
  version: 1,
  discriminator: discriminatorByType<Filler<T>>(type),
  partitions: { audience: null },
  indexes: { byName: Index.value({ fields: ['name'] }) },
});

/** Many small models share the table; one stands in for them, three carry the schema changes. */
export function buildShape(variant: ShapeVariant = 'none') {
  const shared = core().addModel('FILLER', fillerDeclaration('FILLER'));
  const a =
    variant === 'joins-partition'
      ? shared.addModel('FILLER_A', {
          ...fillerDeclaration('FILLER_A'),
          partitions: { audience: ['name'] },
        })
      : shared.addModel('FILLER_A', fillerDeclaration('FILLER_A'));
  const b =
    variant === 'array-index'
      ? a.addModel('FILLER_B', {
          ...fillerDeclaration('FILLER_B'),
          indexes: {
            byName: Index.value({ fields: ['name'] }),
            byTags: Index.array({ fields: ['tags'] }),
          },
        })
      : a.addModel('FILLER_B', fillerDeclaration('FILLER_B'));
  const c =
    variant === 'value-index'
      ? b.addModel('FILLER_C', {
          ...fillerDeclaration('FILLER_C'),
          indexes: {
            byName: Index.value({ fields: ['name'] }),
            byCreatedName: Index.value({ fields: ['created', 'name'] }),
          },
        })
      : b.addModel('FILLER_C', fillerDeclaration('FILLER_C'));
  return c.build();
}

export const layoutBench = buildShape();
