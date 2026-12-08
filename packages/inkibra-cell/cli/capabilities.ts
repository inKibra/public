// `cell capabilities`: what a fleet's nodes provide its environments'
// bindings, with credentials only the nodes hold (cloudflare/capabilities/
// spec.ts; docs/environments.md, "The node's capabilities"): the AI
// catalog and the mail providers. The fleet declares them once, here; an
// app binds them by name and never holds a credential.
//
//   cell capabilities set --fleet F --file capabilities.json [--secrets values.json] --store URL
//   cell capabilities show --fleet F --store URL
//
// Each credential a provider names is sealed to the fleet's key, bound to
// the fleet (`$capabilities`, the fleet's name, its name), and kept in the
// document (`routing/<fleet>/capabilities.json`); the nodes open it. `set`
// needs a value for every name the providers give: from `--secrets`, or one
// the document already holds (kept sealed as it was).

export {
  capabilitiesKey,
  type NodeCapabilities,
} from '../cloudflare/capabilities/spec';
import {
  type CapabilitiesDocument,
  CAPABILITIES_DEPLOYMENT,
  capabilitiesKey,
  capabilitiesProblems,
  type NodeCapabilities,
  secretNames,
} from '../cloudflare/capabilities/spec';
import { binding, readFleetKey, SecretError, seal } from './secrets';
import { readJson, type Store, toJson } from './store';

/** Seals `values` for the fleet: each opens only as this fleet's capability credential of its name. */
export function sealCapabilityValues(
  publicKey: string,
  fleet: string,
  values: Readonly<Record<string, string>>,
  ephemeral?: (name: string, value: string) => Uint8Array,
): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      seal(
        publicKey,
        binding(CAPABILITIES_DEPLOYMENT, fleet, name),
        value,
        ephemeral?.(name, value),
      ),
    ]),
  );
}

/**
 * The fleet's document for `capabilities`: refused with its problems, or
 * when a credential the providers name has no value (none given, none
 * kept). Values no provider names any more are dropped.
 */
export function capabilitiesDocument(
  capabilities: NodeCapabilities,
  sealed: Readonly<Record<string, string>>,
): CapabilitiesDocument {
  const problems = capabilitiesProblems(capabilities);
  const names = secretNames(capabilities);
  const missing = names.filter((name) => sealed[name] === undefined);
  if (missing.length > 0)
    problems.push(
      `no value for ${missing.join(', ')} (--secrets FILE: { "NAME": "value" })`,
    );
  if (problems.length > 0)
    throw new SecretError(`capabilities:\n  ${problems.join('\n  ')}`);
  return {
    ...capabilities,
    secrets: Object.fromEntries(names.map((name) => [name, sealed[name]!])),
  };
}

export async function setCapabilities(
  store: Store,
  fleet: string,
  capabilities: NodeCapabilities,
  values: Readonly<Record<string, string>>,
) {
  const publicKey = await readFleetKey(store, fleet);
  if (publicKey === null)
    throw new SecretError(
      `fleet ${fleet} has no key: bunx cell fleet init --fleet ${fleet} ... --key-out FILE`,
    );
  const kept =
    (await readJson<CapabilitiesDocument>(store, capabilitiesKey(fleet)))
      ?.secrets ?? {};
  const document = capabilitiesDocument(capabilities, {
    ...kept,
    ...sealCapabilityValues(publicKey, fleet, values),
  });
  await store.put(capabilitiesKey(fleet), toJson(document));
  return showDocument(fleet, document);
}

/** What a fleet provides, its credentials by name only. */
export async function showCapabilities(store: Store, fleet: string) {
  const document = await readJson<CapabilitiesDocument>(
    store,
    capabilitiesKey(fleet),
  );
  if (document === null) return { fleet, capabilities: null };
  return showDocument(fleet, document);
}

function showDocument(fleet: string, document: CapabilitiesDocument) {
  const { secrets, ...capabilities } = document;
  return { fleet, capabilities, credentials: Object.keys(secrets).sort() };
}
