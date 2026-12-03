/**
 * Array-membership queries before and after "membership only refines" (#1438).
 * The models mirror the index declarations of the production call sites that
 * moved an array predicate from `filter` to `refine`: workflow event tokens,
 * Tempo exercises, base memberships and trainer articles, mail attachments and
 * provider usage completions. Synthetic on purpose: the DAL is a foundation and
 * must not import its consumers.
 *
 * Each query has the shape develop's callers used (`before`: the array
 * predicate inside `filter`) and the shape they use now (`after`: the scalar
 * `filter` selects, `refine` holds the array predicate).
 */
import { Operators } from '@inkibra/filters';
import {
  defineCollection,
  discriminatorByType,
  type ModelBase,
} from '../../collection-builder';
import { Index } from '../../declarations';

export type WfInstance = ModelBase & {
  type: 'WF_INSTANCE';
  workflowName: string;
  status: 'running' | 'waiting' | 'completed';
  eventTokens: string[];
};
export type Exercise = ModelBase & {
  type: 'EXERCISE';
  level: 'beginner' | 'intermediate' | 'expert';
  equipment: string[];
  bodyTargets: string[];
};
export type Membership = ModelBase & {
  type: 'MEMBERSHIP';
  baseId: string;
  principalId: string;
  status: 'active' | 'left';
  joinedAt: string;
  roles: string[];
};
export type Article = ModelBase & {
  type: 'ARTICLE';
  baseId: string;
  visibility: 'member' | 'both' | 'trainer';
  status: 'draft' | 'trainer-published' | 'base-approved';
  trainerPersonaIds: string[];
};
export type MailMessage = ModelBase & {
  type: 'MAIL';
  mailboxId: string;
  receivedAt: string;
  attachmentIds: string[];
};
export type UsageCompletion = ModelBase & {
  type: 'USAGE';
  accountId: string;
  attributedAt: string;
  providerCallLegIds: string[];
};

export const refineBench = defineCollection('refine_bench')
  .addModel('WF_INSTANCE', {
    version: 1,
    // workflow-runtime/storage-dal.table.ts instanceIndexes (scalar subset).
    indexes: {
      byWorkflowNameId: Index.value({ fields: ['workflowName', 'id'] }),
      byStatusId: Index.value({ fields: ['status', 'id'] }),
      byWorkflowStatusId: Index.value({
        fields: ['workflowName', 'status', 'id'],
      }),
      byStatusWorkflowId: Index.value({
        fields: ['status', 'workflowName', 'id'],
      }),
      byEventTokens: Index.array({ fields: ['eventTokens'] }),
    },
    discriminator: discriminatorByType<WfInstance>('WF_INSTANCE'),
  })
  .addModel('EXERCISE', {
    version: 1,
    // recordless.web/db/collections/tempo-api.ts nkttexercise.
    indexes: {
      byLevel: Index.value({ fields: ['level'] }),
      byEquipment: Index.array({ fields: ['equipment'] }),
      byBodyTargets: Index.array({ fields: ['bodyTargets'] }),
    },
    discriminator: discriminatorByType<Exercise>('EXERCISE'),
  })
  .addModel('MEMBERSHIP', {
    version: 1,
    // tempo-api.ts nkttbasemembership.
    indexes: {
      byBasePrincipalStatus: Index.value({
        fields: ['baseId', 'principalId', 'status'],
      }),
      byBaseStatusJoinedId: Index.value({
        fields: ['baseId', 'status', 'joinedAt', 'id'],
      }),
      byBaseStatusId: Index.value({ fields: ['baseId', 'status', 'id'] }),
      byRoles: Index.array({ fields: ['roles'] }),
      byBaseId: Index.value({ fields: ['baseId'] }),
      byStatus: Index.value({ fields: ['status'] }),
    },
    discriminator: discriminatorByType<Membership>('MEMBERSHIP'),
  })
  .addModel('ARTICLE', {
    version: 1,
    // tempo-api.ts nktttrainerarticle.
    indexes: {
      byBaseVisibilityStatus: Index.value({
        fields: ['baseId', 'visibility', 'status'],
      }),
      byBaseId: Index.value({ fields: ['baseId'] }),
      byStatus: Index.value({ fields: ['status'] }),
      byTrainerPersonaIds: Index.array({ fields: ['trainerPersonaIds'] }),
    },
    discriminator: discriminatorByType<Article>('ARTICLE'),
  })
  .addModel('MAIL', {
    version: 1,
    // recordless.mail-runtime/collection.ts nkmailmessage (the indexes these reads use).
    indexes: {
      byMailboxReceivedId: Index.value({
        fields: ['mailboxId', 'receivedAt', 'id'],
      }),
      byReceivedAt: Index.value({ fields: ['receivedAt'] }),
      byAttachmentIds: Index.array({ fields: ['attachmentIds'] }),
    },
    discriminator: discriminatorByType<MailMessage>('MAIL'),
  })
  .addModel('USAGE', {
    version: 1,
    // recordless.billing-runtime/collection-schema.ts completionIndexes (subset).
    indexes: {
      byAccountIdCursor: Index.value({ fields: ['accountId', 'id'] }),
      byAccountAttributed: Index.value({
        fields: ['accountId', 'attributedAt'],
      }),
      byProviderCallLeg: Index.array({ fields: ['providerCallLegIds'] }),
    },
    discriminator: discriminatorByType<UsageCompletion>('USAGE'),
  })
  .build();

export const TABLE = 'refine_bench';

/** Row counts per model at scale 1; `scale` multiplies them. */
export const BASE_COUNTS = {
  WF_INSTANCE: 20_000,
  EXERCISE: 3_000,
  MEMBERSHIP: 20_000,
  ARTICLE: 10_000,
  MAIL: 20_000,
  USAGE: 20_000,
} as const;

export type SeedRow = {
  id: string;
  type: string;
  created: string;
  data: object;
};

const EQUIPMENT = [
  'none',
  'dumbbell',
  'barbell',
  'kettlebell',
  'band',
  'bench',
  'cable',
  'machine',
];
const TARGETS = [
  'chest',
  'back',
  'legs',
  'glutes',
  'shoulders',
  'arms',
  'core',
  'calves',
  'hips',
  'full-body',
];
const WORKFLOWS = [
  'inkibra.mcp.call',
  'inkibra.mcp.session',
  'construct.impulse',
  'construct.response',
  'construct.nap',
  'mail.delivery',
  'site.build',
  'voice.session',
];
const at = (seconds: number) =>
  new Date(Date.UTC(2026, 0, 1) + seconds * 1000).toISOString();
/** Deterministic subset of `values`: bit k of a hash of (seed, k). */
function pick(values: readonly string[], seed: number, density: number) {
  const out: string[] = [];
  for (const [k, value] of values.entries()) {
    const h = Math.imul(seed * 31 + k + 1, 2654435761) >>> 0;
    if (h % 100 < density) out.push(value);
  }
  return out;
}

/** All seed rows; ids are stable so queries can name existing values. */
export function* seedRows(scale = 1): Generator<SeedRow> {
  const n = (type: keyof typeof BASE_COUNTS) => BASE_COUNTS[type] * scale;
  for (let i = 0; i < n('WF_INSTANCE'); i++) {
    // 2% running, 8% waiting, 90% completed history.
    const status =
      i % 50 === 0 ? 'running' : i % 50 <= 4 ? 'waiting' : 'completed';
    const workflowName = WORKFLOWS[i % WORKFLOWS.length] ?? 'construct.nap';
    const eventTokens = [`tok-${i}`];
    if (workflowName.startsWith('inkibra.mcp.') && i % 3 === 0)
      eventTokens.push('mcp-result');
    yield {
      id: `wf-${i}`,
      type: 'WF_INSTANCE',
      created: at(i),
      data: { workflowName, status, eventTokens },
    };
  }
  for (let i = 0; i < n('EXERCISE'); i++) {
    const equipment = pick(EQUIPMENT.slice(1), i, 25);
    yield {
      id: `ex-${i}`,
      type: 'EXERCISE',
      created: at(i),
      data: {
        level: (['beginner', 'intermediate', 'expert'] as const)[i % 3],
        equipment: equipment.length === 0 ? ['none'] : equipment,
        bodyTargets: pick(TARGETS, i + 7, 30),
      },
    };
  }
  const bases = 200 * scale;
  for (let i = 0; i < n('MEMBERSHIP'); i++) {
    // Per base: about 1 in 10 members coaches, 1 in 33 administers.
    const rank = Math.floor(i / bases);
    const roles =
      rank % 33 === 1 ? ['admin'] : rank % 10 === 3 ? ['coach'] : ['member'];
    yield {
      id: `mem-${i}`,
      type: 'MEMBERSHIP',
      created: at(i),
      data: {
        baseId: `base-${i % bases}`,
        principalId: `user-${i}`,
        status: i % 5 === 0 ? 'left' : 'active',
        joinedAt: at(i),
        roles,
      },
    };
  }
  for (let i = 0; i < n('ARTICLE'); i++) {
    const base = i % bases;
    const personas = 1 + (i % 3);
    yield {
      id: `art-${i}`,
      type: 'ARTICLE',
      created: at(i),
      data: {
        baseId: `base-${base}`,
        visibility: (['member', 'both', 'trainer'] as const)[i % 3],
        status: (['draft', 'trainer-published', 'base-approved'] as const)[
          (i >> 1) % 3
        ],
        trainerPersonaIds: Array.from(
          { length: personas },
          (_, k) => `persona-${base}-${(i + k) % 20}`,
        ),
      },
    };
  }
  const mailboxes = 50 * scale;
  for (let i = 0; i < n('MAIL'); i++) {
    yield {
      id: `mail-${i}`,
      type: 'MAIL',
      created: at(i),
      data: {
        mailboxId: `mailbox-${i % mailboxes}`,
        receivedAt: at(i),
        attachmentIds: Array.from(
          { length: i % 3 },
          (_, k) => `blob-${i}-${k}`,
        ),
      },
    };
  }
  const accounts = 100 * scale;
  for (let i = 0; i < n('USAGE'); i++) {
    yield {
      id: `use-${i}`,
      type: 'USAGE',
      created: at(i),
      data: {
        accountId: `acct-${i % accounts}`,
        attributedAt: at(i),
        providerCallLegIds: [`leg-${i}`, `leg-${i}-retry`],
      },
    };
  }
}

export type BenchQuery = {
  /** Call site the query mirrors. */
  readonly site: string;
  readonly name: string;
  readonly model: keyof typeof BASE_COUNTS;
  readonly method: 'find' | 'findPage' | 'select';
  readonly before: object;
  readonly after: object;
};

const eq = (value: string) => ({ operator: Operators.EQUAL, value }) as const;
const anyIn = (...values: string[]) =>
  ({ operator: Operators.ANY_IN, values }) as const;

const mcpRange = [
  { workflowName: { operator: Operators.GREATER_THAN, value: 'inkibra.mcp.' } },
  { workflowName: { operator: Operators.LESS_THAN, value: 'inkibra.mcp/' } },
] as const;
const mcpLive = [
  { status: eq('running') },
  { status: eq('waiting'), eventTokens: anyIn('mcp-result') },
] as const;
const unavailable = ['barbell', 'cable', 'machine', 'bench'];
const article = {
  baseId: eq('base-7'),
  $or: [{ visibility: eq('member') }, { visibility: eq('both') }],
  status: {
    operator: Operators.IN,
    values: ['trainer-published', 'base-approved'],
  },
} as const;

export const QUERIES: readonly BenchQuery[] = [
  {
    site: 'workflow-runtime storage-dal findInstancesByToken',
    name: 'workflow token',
    model: 'WF_INSTANCE',
    method: 'findPage',
    before: {
      filter: { status: eq('waiting'), eventTokens: anyIn('tok-101') },
      orderBy: [{ field: 'id', direction: 'ASC' }],
      page: { size: 1000 },
    },
    after: {
      filter: { status: eq('waiting') },
      refine: { eventTokens: anyIn('tok-101') },
      orderBy: [{ field: 'id', direction: 'ASC' }],
      page: { size: 1000 },
    },
  },
  {
    site: 'web-cells construct composition MCP scan',
    name: 'MCP workflow scan',
    model: 'WF_INSTANCE',
    method: 'select',
    before: {
      fields: ['id', 'workflowName'],
      filter: { $and: mcpRange, $or: mcpLive },
      orderBy: [
        { field: 'workflowName', direction: 'ASC' },
        { field: 'id', direction: 'ASC' },
      ],
      limit: 100,
    },
    after: {
      fields: ['id', 'workflowName'],
      filter: { $and: mcpRange },
      refine: { $or: mcpLive },
      orderBy: [
        { field: 'workflowName', direction: 'ASC' },
        { field: 'id', direction: 'ASC' },
      ],
      limit: 100,
    },
  },
  {
    site: 'tempo search-exercises-tool',
    name: 'exercise search',
    model: 'EXERCISE',
    method: 'find',
    before: {
      limit: Infinity,
      filter: {
        equipment: { operator: Operators.NOT_ANY_IN, values: unavailable },
        bodyTargets: anyIn('legs', 'glutes'),
        level: { operator: Operators.IN, values: ['beginner', 'intermediate'] },
      },
    },
    after: {
      limit: Infinity,
      filter: {
        level: { operator: Operators.IN, values: ['beginner', 'intermediate'] },
      },
      refine: {
        equipment: { operator: Operators.NOT_ANY_IN, values: unavailable },
        bodyTargets: anyIn('legs', 'glutes'),
      },
    },
  },
  {
    site: 'tempo partner-base-memberships (other admins)',
    name: 'base admins',
    model: 'MEMBERSHIP',
    method: 'find',
    before: {
      filter: {
        baseId: eq('base-7'),
        status: eq('active'),
        id: { operator: Operators.NOT_EQUAL, value: 'mem-7' },
        roles: anyIn('admin'),
      },
      limit: 1,
    },
    after: {
      filter: {
        baseId: eq('base-7'),
        status: eq('active'),
        id: { operator: Operators.NOT_EQUAL, value: 'mem-7' },
      },
      refine: { roles: anyIn('admin') },
      limit: 1,
    },
  },
  {
    site: 'tempo partner-base-memberships (coach successor)',
    name: 'base coach successor',
    model: 'MEMBERSHIP',
    method: 'find',
    before: {
      filter: {
        baseId: eq('base-7'),
        status: eq('active'),
        roles: anyIn('coach'),
      },
      orderBy: { field: 'joinedAt', direction: 'ASC' },
      limit: 2,
    },
    after: {
      filter: { baseId: eq('base-7'), status: eq('active') },
      refine: { roles: anyIn('coach') },
      orderBy: { field: 'joinedAt', direction: 'ASC' },
      limit: 2,
    },
  },
  {
    site: 'tempo tone-tempo-user-ai-conversation',
    name: 'assigned articles (member)',
    model: 'ARTICLE',
    method: 'find',
    before: {
      filter: { ...article, trainerPersonaIds: anyIn('persona-7-8') },
      limit: 50,
    },
    after: {
      filter: article,
      refine: { trainerPersonaIds: anyIn('persona-7-8') },
      limit: 50,
    },
  },
  {
    site: 'tempo trainer-articles (assignment check)',
    name: 'assigned articles (base)',
    model: 'ARTICLE',
    method: 'find',
    before: {
      filter: { baseId: eq('base-7'), trainerPersonaIds: anyIn('persona-7-8') },
      limit: 100,
    },
    after: {
      filter: { baseId: eq('base-7') },
      refine: { trainerPersonaIds: anyIn('persona-7-8') },
      limit: 100,
    },
  },
  {
    site: 'mail-runtime mail-store attachment',
    name: 'mail attachment',
    model: 'MAIL',
    method: 'find',
    before: {
      filter: {
        mailboxId: eq('mailbox-11'),
        attachmentIds: anyIn('blob-1061-0'),
      },
    },
    after: {
      filter: { mailboxId: eq('mailbox-11') },
      refine: { attachmentIds: anyIn('blob-1061-0') },
    },
  },
  {
    site: 'billing-runtime provider-usage reports',
    name: 'usage by call leg',
    model: 'USAGE',
    method: 'find',
    before: {
      filter: {
        accountId: eq('acct-42'),
        providerCallLegIds: anyIn('leg-4242'),
      },
      limit: 100,
      offset: 0,
      orderBy: { field: 'id', direction: 'ASC' },
    },
    after: {
      filter: { accountId: eq('acct-42') },
      refine: { providerCallLegIds: anyIn('leg-4242') },
      limit: 100,
      offset: 0,
      orderBy: { field: 'id', direction: 'ASC' },
    },
  },
];

/**
 * Model handles called untyped: the `before` shapes are what develop's API
 * accepted, and this branch's typed API rejects them at compile time.
 */
export type UntypedHandle = {
  find(logger: unknown, query: object): Promise<UntypedResult>;
  findPage(logger: unknown, query: object): Promise<UntypedResult>;
  select(logger: unknown, query: object): Promise<UntypedResult>;
};
type UntypedResult = {
  isErr(): boolean;
  readonly error?: unknown;
  readonly value?: { readonly value: unknown };
};

/** Rows a result returned: an array, or a page's items. */
export function returned(value: unknown): number {
  if (Array.isArray(value)) return value.length;
  if (typeof value === 'object' && value !== null && 'items' in value) {
    const items: unknown = value.items;
    return Array.isArray(items) ? items.length : 0;
  }
  return 0;
}
