// A fleet's capabilities (docs/environments.md, "The node's capabilities"):
// what the node provides its environments' bindings with credentials of
// its own, as Cloudflare provides Workers AI and Email Service. The fleet
// declares them once; an app binds them by name (`{ "$binding": "ai" }`,
// `{ "$binding": "send-email" }`) and never holds a credential.
//
//   { "ai":   { "providers": { "cloudflare": { "kind": "cloudflare", "accountId": "…", "token": "CF_AI_TOKEN" } } },
//     "mail": { "providers": { "staging": { "kind": "bridge", "url": "https://…", "secret": "MAIL_BRIDGE_STAGING" } } } }
//
// A credential is a name; its value is sealed to the fleet's key in the
// bucket, beside the routing table (`routing/<fleet>/capabilities.json`,
// `secrets`), and only the node opens it. `cell capabilities set` writes
// the document; a node reads it again when it changes.

import type { AiSpec } from '../ai/types';
import { ENCODERS_PREFIX } from '../ai/providers/encoders';
import { AI_TASKS } from '../ai/tasks';
import type { MailSpec } from '../mail/providers';

export type NodeCapabilities = { ai?: AiSpec; mail?: MailSpec };
/** As the bucket keeps it: the credentials the providers name, each sealed to the fleet's key. */
export type CapabilitiesDocument = NodeCapabilities & {
  secrets: Record<string, string>;
};
/** As the node gives it to its helper: the credentials opened. */
export type OpenedCapabilities = NodeCapabilities & {
  values: Record<string, string>;
};

export const capabilitiesKey = (fleet: string) =>
  `routing/${fleet}/capabilities.json`;
/** What a capability's credential is sealed as: this deployment's, the fleet's (its name as the environment). */
export const CAPABILITIES_DEPLOYMENT = '$capabilities';

/** Each provider kind's settings: the plain ones and the credentials (names), required or not. */
type Fields = {
  text?: readonly string[];
  optionalText?: readonly string[];
  secrets?: readonly string[];
  optionalSecrets?: readonly string[];
};
const AI_KINDS: Record<string, Fields> = {
  cloudflare: {
    text: ['accountId'],
    optionalText: ['baseUrl'],
    secrets: ['token'],
  },
  aws: {
    text: ['region'],
    secrets: ['accessKeyId', 'secretAccessKey'],
    optionalSecrets: ['sessionToken'],
  },
  deepgram: { optionalText: ['baseUrl'], secrets: ['key'] },
  exa: { optionalText: ['baseUrl'], secrets: ['key'] },
  typesafe: { optionalText: ['baseUrl'], secrets: ['key'] },
  encoders: {},
};
const MAIL_KINDS: Record<string, Fields> = {
  bridge: { text: ['url'], secrets: ['secret'] },
  ses: {
    text: ['region'],
    optionalText: ['endpoint', 'configurationSet'],
    secrets: ['accessKeyId', 'secretAccessKey'],
    optionalSecrets: ['sessionToken'],
  },
  smtp: {
    text: ['host'],
    optionalText: ['security', 'helo'],
    optionalSecrets: ['username', 'password'],
  },
  resend: { optionalText: ['baseUrl'], secrets: ['key'] },
  http: { text: ['url'] },
};
const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;

type Providers = Readonly<Record<string, { kind: string }>>;

const providersOf = (capabilities: NodeCapabilities) =>
  [
    [AI_KINDS, capabilities.ai?.providers ?? {}],
    [MAIL_KINDS, capabilities.mail?.providers ?? {}],
  ] as const;

/** Every credential the providers name. */
export function secretNames(capabilities: NodeCapabilities): string[] {
  const names = new Set<string>();
  for (const [kinds, providers] of providersOf(capabilities))
    for (const config of Object.values(providers as Providers)) {
      const fields = kinds[config.kind];
      for (const field of [
        ...(fields?.secrets ?? []),
        ...(fields?.optionalSecrets ?? []),
      ]) {
        const name = (config as Record<string, unknown>)[field];
        if (typeof name === 'string') names.add(name);
      }
    }
  return [...names].sort();
}

/**
 * The problems of a capabilities file, as `cell capabilities set` reports
 * them: an unknown provider kind, a setting missing or of the wrong type,
 * a credential given inline instead of by name, a model or default that
 * names no provider. None: it is what the node runs.
 */
export function capabilitiesProblems(capabilities: NodeCapabilities): string[] {
  const problems: string[] = [];
  const known = new Set(['ai', 'mail']);
  for (const key of Object.keys(capabilities))
    if (!known.has(key)) problems.push(`${key}: not a capability (ai, mail)`);
  for (const [kinds, providers] of providersOf(capabilities))
    for (const [name, config] of Object.entries(providers as Providers)) {
      const where = `${kinds === AI_KINDS ? 'ai' : 'mail'}.providers.${name}`;
      const fields = kinds[config.kind];
      if (fields === undefined) {
        problems.push(
          `${where}: kind ${JSON.stringify(config.kind)} is not one of ${Object.keys(kinds).join(', ')}`,
        );
        continue;
      }
      const value = (field: string) =>
        (config as Record<string, unknown>)[field];
      for (const field of [...(fields.text ?? []), ...(fields.secrets ?? [])])
        if (typeof value(field) !== 'string')
          problems.push(`${where}.${field}: required`);
      for (const field of [
        ...(fields.secrets ?? []),
        ...(fields.optionalSecrets ?? []),
      ]) {
        const given = value(field);
        if (
          given !== undefined &&
          (typeof given !== 'string' || !NAME.test(given))
        )
          problems.push(
            `${where}.${field}: a credential's name (capital letters, digits and underscores), not its value`,
          );
      }
    }
  const ai = capabilities.ai;
  if (ai !== undefined) {
    for (const [model, row] of Object.entries(ai.models ?? {})) {
      if (ai.providers[row.provider] === undefined)
        problems.push(`ai.models.${model}: no provider ${row.provider}`);
      // (Vectors of different models do not compare: an index built with one cannot be searched with another.)
      const local = ai.providers[row.provider]?.kind === 'encoders';
      if (local && !model.startsWith(ENCODERS_PREFIX))
        problems.push(
          `ai.models.${model}: the node's embedding models are served under ${ENCODERS_PREFIX}… only, never under another model's id (their vectors are not interchangeable)`,
        );
      // An id of the node's is that model and no other, on that provider and no other.
      if (local && row.model !== undefined && row.model !== model)
        problems.push(
          `ai.models.${model}: an ${ENCODERS_PREFIX}… id is its own model; it cannot name ${row.model}`,
        );
      if (
        !local &&
        ai.providers[row.provider] !== undefined &&
        model.startsWith(ENCODERS_PREFIX)
      )
        problems.push(
          `ai.models.${model}: ${ENCODERS_PREFIX}… ids are the node's embedding models; another provider cannot serve one`,
        );
      if (!(row.task in AI_TASKS))
        problems.push(
          `ai.models.${model}: no task ${JSON.stringify(row.task)}`,
        );
    }
    for (const use of ['toMarkdown', 'websearch'] as const) {
      const named = ai[use];
      if (named !== undefined && ai.providers[named] === undefined)
        problems.push(`ai.${use}: no provider ${named}`);
    }
  }
  const mail = capabilities.mail;
  if (mail?.default !== undefined && mail.providers[mail.default] === undefined)
    problems.push(`mail.default: no provider ${mail.default}`);
  return problems;
}
