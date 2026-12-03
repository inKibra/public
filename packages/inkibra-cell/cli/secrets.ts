// Secrets travel with the deployment (docs/deployment-graph.md, "Secrets"):
// `bunx cell secrets set|remove|list`.
//
//   routing/<fleet>/key.json             the fleet's public key
//   deployments/<d>/secrets/<sha256>.json  a secret set: an environment's values, each sealed
//
// A value is **sealed** to the fleet's public key with its deployment, its
// environment's id and its name bound into the seal. Writing one needs only
// the public key: someone who can write the bucket cannot read a value
// back, and a sealed value placed in another environment's set, or under
// another name, does not open. The fleet's nodes hold the private key
// (`INKIBRA_CELL_FLEET_KEY_FILE`); how it reaches a node is the operator's
// choice (a file, instance metadata, a wrapped key), not a cloud's secret
// service.
//
// A set is immutable and addressed by its hash. Changing a secret writes a
// new set and a ledger entry naming it, so the environment's state says
// which set is current and the ledger says who changed which names when.
// Nodes swap the set in place; no process restarts.
//
// The seal: an ephemeral X25519 key agreement with the fleet's key, HKDF-
// SHA-256 over the shared secret (salt: both public keys; info: the
// binding), then AES-256-GCM with the binding as associated data. Each
// seal has its own ephemeral key, so its own cipher key. `crates/celld/
// secrets.rs` opens it.

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  type KeyObject,
} from 'node:crypto';
import { append, current } from './ledger';
import { keys, readJson, type Store, toJson } from './store';

/** A name that is another environment's secret: the node opens the source's value, as the source's. */
export type SecretReference = {
  deployment: string;
  environment: string;
  name: string;
};
export type SecretSet = {
  deployment: string;
  environment: string;
  values: Record<string, string>;
  references?: Record<string, SecretReference>;
};
export type FleetKey = {
  algorithm: 'x25519-hkdf-sha256-aes256gcm';
  publicKey: string;
};

export class SecretError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecretError';
  }
}

const NAME = /^[A-Z][A-Z0-9_]{0,127}$/;
// The DER wrapping of a raw X25519 key (RFC 8410).
const SPKI = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8 = Buffer.from('302e020100300506032b656e04220420', 'hex');
const publicFromRaw = (raw: Uint8Array) =>
  createPublicKey({
    key: Buffer.concat([SPKI, raw]),
    format: 'der',
    type: 'spki',
  });
const privateFromRaw = (raw: Uint8Array) =>
  createPrivateKey({
    key: Buffer.concat([PKCS8, raw]),
    format: 'der',
    type: 'pkcs8',
  });
const rawPublic = (key: KeyObject) =>
  new Uint8Array(key.export({ format: 'der', type: 'spki' }).subarray(-32));
const rawPrivate = (key: KeyObject) =>
  new Uint8Array(key.export({ format: 'der', type: 'pkcs8' }).subarray(-32));

/** What a seal is bound to: it opens only as this deployment's, this environment's, this name's value. */
export const binding = (
  deployment: string,
  environment: string,
  name: string,
) =>
  Buffer.from(`inkibra-cell secret v1\0${deployment}\0${environment}\0${name}`);

function cipherKey(
  shared: Uint8Array,
  ephemeral: Uint8Array,
  fleet: Uint8Array,
  bound: Uint8Array,
) {
  return new Uint8Array(
    hkdfSync('sha256', shared, Buffer.concat([ephemeral, fleet]), bound, 32),
  );
}

/** A new fleet key pair: the public key for the bucket, the private key (base64, 32 bytes) for the nodes. */
export function generateFleetKey(): { publicKey: string; privateKey: string } {
  const pair = generateKeyPairSync('x25519');
  return {
    publicKey: Buffer.from(rawPublic(pair.publicKey)).toString('base64'),
    privateKey: Buffer.from(rawPrivate(pair.privateKey)).toString('base64'),
  };
}

/** The public key of a fleet's private key (base64, 32 bytes each). */
export function fleetPublicKey(privateKey: string): string {
  const raw = new Uint8Array(Buffer.from(privateKey.trim(), 'base64'));
  if (raw.length !== 32)
    throw new SecretError('the fleet key is not an X25519 private key');
  return Buffer.from(rawPublic(createPublicKey(privateFromRaw(raw)))).toString(
    'base64',
  );
}

/** The fleet's public key in the bucket; `null` before `fleet init`. */
export async function readFleetKey(
  store: Store,
  fleet: string,
): Promise<string | null> {
  return (
    (await readJson<FleetKey>(store, keys.fleetKey(fleet)))?.publicKey ?? null
  );
}

/** Seals `value` to the fleet's key, bound to `bound`. `ephemeral` (a raw private key) is for tests' fixed vectors. */
export function seal(
  fleetPublicKey: string,
  bound: Uint8Array,
  value: string,
  ephemeral?: Uint8Array,
): string {
  const fleet = new Uint8Array(Buffer.from(fleetPublicKey, 'base64'));
  if (fleet.length !== 32)
    throw new SecretError('the fleet key is not an X25519 public key');
  const mine =
    ephemeral === undefined
      ? generateKeyPairSync('x25519').privateKey
      : privateFromRaw(ephemeral);
  const minePublic = rawPublic(createPublicKey(mine));
  const shared = new Uint8Array(
    diffieHellman({ privateKey: mine, publicKey: publicFromRaw(fleet) }),
  );
  const cipher = createCipheriv(
    'aes-256-gcm',
    cipherKey(shared, minePublic, fleet, bound),
    new Uint8Array(12),
  );
  cipher.setAAD(bound);
  const sealed = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
  return Buffer.concat([minePublic, sealed, cipher.getAuthTag()]).toString(
    'base64',
  );
}

/** Opens a sealed value with the fleet's private key (what a node does). `null`: it does not open under this binding. */
export function open(
  fleetPrivateKey: string,
  bound: Uint8Array,
  sealed: string,
): string | null {
  const bytes = new Uint8Array(Buffer.from(sealed, 'base64'));
  if (bytes.length < 32 + 16) return null;
  const fleet = privateFromRaw(
    new Uint8Array(Buffer.from(fleetPrivateKey, 'base64')),
  );
  const ephemeral = bytes.subarray(0, 32);
  const shared = new Uint8Array(
    diffieHellman({ privateKey: fleet, publicKey: publicFromRaw(ephemeral) }),
  );
  const decipher = createDecipheriv(
    'aes-256-gcm',
    cipherKey(shared, ephemeral, rawPublic(createPublicKey(fleet)), bound),
    new Uint8Array(12),
  );
  decipher.setAAD(bound);
  decipher.setAuthTag(bytes.subarray(bytes.length - 16));
  try {
    return Buffer.concat([
      decipher.update(bytes.subarray(32, bytes.length - 16)),
      decipher.final(),
    ]).toString('utf8');
  } catch {
    return null;
  }
}

/** Writes the fleet's public key, once. */
export async function putFleetKey(
  store: Store,
  fleet: string,
  publicKey: string,
): Promise<void> {
  const key: FleetKey = {
    algorithm: 'x25519-hkdf-sha256-aes256gcm',
    publicKey,
  };
  if (!(await store.putIfVersion(keys.fleetKey(fleet), toJson(key), null)))
    throw new SecretError(`fleet ${fleet} already has a key`);
}

async function fleetKey(store: Store, fleet: string): Promise<string> {
  const key = await readJson<FleetKey>(store, keys.fleetKey(fleet));
  if (key === null)
    throw new SecretError(
      `fleet ${fleet} has no key: bunx cell fleet init --fleet ${fleet} ... --key-out FILE`,
    );
  return key.publicKey;
}

type Contents = {
  values: Record<string, string>;
  references: Record<string, SecretReference>;
};
const sorted = <T>(record: Record<string, T>): Record<string, T> =>
  Object.fromEntries(
    Object.entries(record).sort(([a], [b]) => a.localeCompare(b)),
  );

/** Writes the environment's next secret set and the ledger entry that makes it current. */
async function change(
  store: Store,
  deployment: string,
  environment: string,
  edit: (now: Contents) => Contents & { changed: string[]; removed: string[] },
) {
  type Written = {
    set: string | null;
    names: string[];
    changed: string[];
    removed: string[];
  };
  const written: { value?: Written } = {};
  const entry = await append(store, deployment, environment, async (now) => {
    const before =
      now.state.secrets === undefined
        ? null
        : await readJson<SecretSet>(
            store,
            keys.secrets(deployment, now.state.secrets.set),
          );
    if (now.state.secrets !== undefined && before === null)
      throw new SecretError(`secret set ${now.state.secrets.set} is missing`);
    const next = edit({
      values: { ...(before?.values ?? {}) },
      references: { ...(before?.references ?? {}) },
    });
    if (next.changed.length === 0 && next.removed.length === 0) return null;
    const set: SecretSet = {
      deployment,
      environment,
      values: sorted(next.values),
      ...(Object.keys(next.references).length === 0
        ? {}
        : { references: sorted(next.references) }),
    };
    const names = [
      ...Object.keys(set.values),
      ...Object.keys(set.references ?? {}),
    ].sort();
    const bytes = toJson(set);
    const sha = createHash('sha256').update(bytes).digest('hex');
    // The set before the entry that names it.
    await store.put(keys.secrets(deployment, sha), bytes, { ifAbsent: true });
    written.value = {
      set: sha,
      names,
      changed: next.changed,
      removed: next.removed,
    };
    return {
      transition: {
        kind: 'secrets',
        set: sha,
        changed: next.changed,
        removed: next.removed,
      },
      state: { ...now.state, secrets: { set: sha, names } },
    };
  });
  if (entry !== null && written.value !== undefined)
    return { seq: entry.n, ...written.value };
  // Nothing changed: the set as it is.
  const now = (await current(store, deployment, environment)).state.secrets;
  const unchanged: Written = {
    set: now?.set ?? null,
    names: now?.names ?? [],
    changed: [],
    removed: [],
  };
  return { seq: null, ...unchanged };
}

const without = <T>(
  record: Record<string, T>,
  names: string[],
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(record).filter(([name]) => !names.includes(name)),
  );

/**
 * `secrets set`: seals each value for this environment and makes the new set
 * current. A name that was a reference becomes the environment's own value.
 */
export async function setSecrets(
  store: Store,
  fleet: string,
  deployment: string,
  environment: string,
  values: Record<string, string>,
) {
  for (const name of Object.keys(values))
    if (!NAME.test(name))
      throw new SecretError(
        `secret name '${name}': capital letters, digits and underscores, starting with a letter`,
      );
  const publicKey = await fleetKey(store, fleet);
  const sealed = Object.fromEntries(
    Object.entries(values).map(([name, value]) => [
      name,
      seal(publicKey, binding(deployment, environment, name), value),
    ]),
  );
  const names = Object.keys(sealed);
  return change(store, deployment, environment, (now) => ({
    values: { ...now.values, ...sealed },
    references: without(now.references, names),
    changed: names.sort(),
    removed: [],
  }));
}

/**
 * `secrets copy`: the environment's `name` becomes a **reference** to
 * another environment's secret (of the same deployment unless `from`
 * names another). Nothing is copied: a node that runs the environment
 * opens the source's value, as the source's, each time it opens this set,
 * and follows the source when it rotates. The reference is a ledger entry
 * of this environment, so who granted what is on record.
 *
 * The last command wins: a reference replaces the environment's own value
 * of that name, and `secrets set` replaces a reference with an own value.
 * A reference to a reference is recorded as a reference to its source.
 */
export async function copySecrets(
  store: Store,
  deployment: string,
  environment: string,
  from: { deployment?: string; environment: string },
  names: string[],
  options: { as?: string } = {},
) {
  if (options.as !== undefined && names.length !== 1)
    throw new SecretError('--as renames one secret');
  const sourceDeployment = from.deployment ?? deployment;
  if (sourceDeployment === deployment && from.environment === environment)
    throw new SecretError('an environment cannot copy from itself');
  const sourceState = (await current(store, sourceDeployment, from.environment))
    .state.secrets;
  const source =
    sourceState === undefined
      ? null
      : await readJson<SecretSet>(
          store,
          keys.secrets(sourceDeployment, sourceState.set),
        );
  const references: Record<string, SecretReference> = {};
  for (const name of names) {
    const target = options.as ?? name;
    if (!NAME.test(target))
      throw new SecretError(
        `secret name '${target}': capital letters, digits and underscores, starting with a letter`,
      );
    const onward = source?.references?.[name];
    if (onward !== undefined) references[target] = onward;
    else if (source?.values[name] !== undefined)
      references[target] = {
        deployment: sourceDeployment,
        environment: from.environment,
        name,
      };
    else
      throw new SecretError(
        `${sourceDeployment}/${from.environment} has no secret ${name}`,
      );
  }
  const targets = Object.keys(references);
  return change(store, deployment, environment, (now) => {
    const changed = targets
      .filter(
        (name) =>
          JSON.stringify(now.references[name]) !==
            JSON.stringify(references[name]) || name in now.values,
      )
      .sort();
    return {
      values: without(now.values, targets),
      references: { ...now.references, ...references },
      changed,
      removed: [],
    };
  });
}

export async function removeSecrets(
  store: Store,
  deployment: string,
  environment: string,
  names: string[],
) {
  return change(store, deployment, environment, (now) => {
    const removed = names
      .filter((name) => name in now.values || name in now.references)
      .sort();
    return {
      values: without(now.values, names),
      references: without(now.references, names),
      changed: [],
      removed,
    };
  });
}

/** `secrets list`: the names, and where each referenced one comes from; never a value. */
export async function listSecrets(
  store: Store,
  deployment: string,
  environment: string,
): Promise<{
  set: string | null;
  names: string[];
  references: Record<string, SecretReference>;
}> {
  const secrets = (await current(store, deployment, environment)).state.secrets;
  const set =
    secrets === undefined
      ? null
      : await readJson<SecretSet>(store, keys.secrets(deployment, secrets.set));
  return {
    set: secrets?.set ?? null,
    names: secrets?.names ?? [],
    references: set?.references ?? {},
  };
}
