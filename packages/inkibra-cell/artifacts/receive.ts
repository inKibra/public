// Answers to a push the repository refuses before git sees it, in
// receive-pack's own protocol: Cloudflare's per-push limit (64 MiB of data
// sent in one push), with its words.

export const MAX_PUSH_BYTES = 64 * 1024 * 1024;
/**
 * The per-push limit in bytes: Cloudflare's 64 MiB unless a self-hosted
 * fleet raises it (`INKIBRA_ARTIFACTS_MAX_PUSH_BYTES`, or a namespace's
 * `maxPushBytes`), for a repository whose single commit is larger. A push
 * still has to fit a Worker's largest request (500 MB, cloudflare/worker.ts).
 */
export function maxPushBytes(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env.INKIBRA_ARTIFACTS_MAX_PUSH_BYTES?.trim();
  if (raw === undefined || raw === '') return MAX_PUSH_BYTES;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : MAX_PUSH_BYTES;
}
/**
 * On a push the front door (`git-http.ts`) found over the limit: the bytes it
 * sent. Its body is then its commands alone (`pushHead`): the repository
 * authorises the push as any other and refuses it, without the data. The
 * front door sets it and drops a client's own.
 */
export const PUSH_BYTES_HEADER = 'x-artifacts-push-bytes';
/** Cloudflare's per-object (per-file) limit, uncompressed. */
export const MAX_OBJECT_BYTES = 32 * 1024 * 1024;

/**
 * Cloudflare's refusal of a push holding an object over the per-object
 * limit: an unpack failure (no line per ref) and four `error:` lines.
 */
export function objectTooLarge(size: number): {
  unpack: string;
  errors: string[];
} {
  return {
    unpack: `artifacts_git_receive_pack_object_too_large: object is ${mibOf(size)}, limit is ${mibOf(MAX_OBJECT_BYTES)}`,
    errors: [
      `artifacts_git_receive_pack_object_too_large: a pushed object is ${size.toLocaleString('en-US')} bytes (${mibOf(size)}) uncompressed; the per-object limit is ${MAX_OBJECT_BYTES.toLocaleString('en-US')} bytes (${mibOf(MAX_OBJECT_BYTES)}).`,
      `to list files over the limit with their paths, run: git rev-list --objects --all | git cat-file --batch-check='%(objectsize) %(rest)' | awk '$1 > ${MAX_OBJECT_BYTES}'`,
      'the limit applies to each file, not to repository storage; retrying the same push will fail again.',
      'remove the file from the pushed commits; a later commit that deletes it is not enough.',
    ],
  };
}

const mibOf = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

/**
 * Cloudflare's documented 100,000 entries a folder, enforced as documented
 * (docs/artifacts.md, "Differences", row 11): the service refuses folders
 * from about 16,400 entries instead, so its words are unknown; these follow
 * the form of the refusals it does send. Its documented 50,000 objects a
 * push (row 9) and 1 GB a repository (row 10) are not enforced, as by the
 * service; a repository's size is bounded only where the operator sets one.
 */
export const MAX_FOLDER_ENTRIES = 100_000;

export function tooManyEntries(
  entries: number,
  limit: number = MAX_FOLDER_ENTRIES,
): { unpack: string; errors: string[] } {
  return {
    unpack: `artifacts_git_receive_pack_too_many_entries: a folder has ${entries.toLocaleString('en-US')} entries, limit is ${limit.toLocaleString('en-US')}`,
    errors: [
      `artifacts_git_receive_pack_too_many_entries: a pushed folder has ${entries.toLocaleString('en-US')} entries; the per-folder limit is ${limit.toLocaleString('en-US')} entries.`,
      'split the folder into subfolders; retrying the same push will fail again.',
    ],
  };
}

/**
 * A push whose shallow boundary came without its whole tree: refused before
 * any ref moves (git itself would refuse the ref after the repository had
 * recorded it).
 */
export function incompleteShallow(oids: readonly string[]): {
  unpack: string;
  errors: string[];
} {
  return {
    unpack: `missing objects below shallow commit ${oids[0] ?? ''}`,
    errors: [
      `the push marks ${oids.join(', ')} shallow but does not send all of ${oids.length === 1 ? 'its' : 'their'} tree, and the repository does not hold the rest.`,
      'push again from a clone that has the whole commit (a shallow clone has it), or deepen first.',
    ],
  };
}

/** A push past the operator's bound on a repository's size (`maxRepositoryBytes`). */
export function repositoryTooLarge(
  bytes: number,
  limit: number,
): { unpack: string; errors: string[] } {
  const gib = (n: number) => `${(n / (1024 * 1024 * 1024)).toFixed(2)} GiB`;
  return {
    unpack: `artifacts_repository_too_large: repository would be ${gib(bytes)}, limit is ${gib(limit)}`,
    errors: [
      `artifacts_repository_too_large: this push would bring the repository to ${bytes.toLocaleString('en-US')} bytes (${gib(bytes)}); the per-repository limit is ${limit.toLocaleString('en-US')} bytes (${gib(limit)}).`,
    ],
  };
}

const encoder = new TextEncoder();
const pkt = (data: Uint8Array | string): Uint8Array => {
  const body = typeof data === 'string' ? encoder.encode(data) : data;
  const out = new Uint8Array(body.length + 4);
  out.set(encoder.encode((body.length + 4).toString(16).padStart(4, '0')));
  out.set(body, 4);
  return out;
};
const band = (channel: number, data: Uint8Array | string) => {
  const body = typeof data === 'string' ? encoder.encode(data) : data;
  const out = new Uint8Array(body.length + 1);
  out[0] = channel;
  out.set(body, 1);
  return pkt(out);
};
const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/**
 * The commands at the start of a push's body, their flush included: what
 * `tooLargePush` reads of it. `whole` is false when `body` ends before the
 * flush; `head` then stops at the last command it holds whole.
 */
export function pushHead(body: Uint8Array): {
  head: Uint8Array;
  whole: boolean;
} {
  const decoder = new TextDecoder();
  let at = 0;
  while (body.length - at >= 4) {
    const length = Number.parseInt(
      decoder.decode(body.subarray(at, at + 4)),
      16,
    );
    // The flush that ends the commands; anything else that is no line ends them too.
    if (length === 0) return { head: body.subarray(0, at + 4), whole: true };
    if (!(length >= 4)) return { head: body.subarray(0, at), whole: true };
    if (at + length > body.length) break;
    at += length;
  }
  return { head: body.subarray(0, at), whole: false };
}

/** A push's commands (the refs it updates) and the capabilities on its first. */
export function pushCommands(body: Uint8Array): {
  refs: string[];
  capabilities: Set<string>;
} {
  const refs: string[] = [];
  let capabilities = new Set<string>();
  const decoder = new TextDecoder();
  let at = 0;
  while (body.length - at >= 4) {
    const length = Number.parseInt(
      decoder.decode(body.subarray(at, at + 4)),
      16,
    );
    if (!(length >= 4)) break;
    const line = decoder.decode(body.subarray(at + 4, at + length));
    at += length;
    const nul = line.indexOf('\0');
    if (refs.length === 0 && nul >= 0)
      capabilities = new Set(
        line
          .slice(nul + 1)
          .trim()
          .split(' '),
      );
    const ref = (nul >= 0 ? line.slice(0, nul) : line).trim().split(' ')[2];
    if (ref !== undefined) refs.push(ref);
  }
  return { refs, capabilities };
}

const mib = (bytes: number) => `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;

/**
 * Cloudflare's refusal of a push over the per-push limit, as receive-pack's
 * answer. `body` need only hold the push's commands (`pushHead`) when `bytes`
 * says what the whole push sent.
 */
export function tooLargePush(
  body: Uint8Array,
  bytes: number = body.length,
  limit: number = MAX_PUSH_BYTES,
): Uint8Array<ArrayBuffer> {
  const { refs, capabilities } = pushCommands(body);
  const reason = `artifacts_git_receive_pack_request_too_large: push is ${mib(bytes)}, limit is ${mib(limit)}`;
  const progress = [
    `error: artifacts_git_receive_pack_request_too_large: this push sent ${bytes.toLocaleString('en-US')} bytes (${mib(bytes)}); the per-push limit is ${limit.toLocaleString('en-US')} bytes (${mib(limit)}).\n`,
    'error: the limit applies to the data sent in one push, not to repository storage; retrying the same push will fail again.\n',
    'error: push in smaller steps, for example older commits first with git push <remote> <commit>:<branch>, or split large changes across commits.\n',
  ];
  const report = concat([
    pkt(`unpack ${reason}\n`),
    ...refs.map((ref) => pkt(`ng ${ref} ${reason}\n`)),
    encoder.encode('0000'),
  ]);
  if (!capabilities.has('side-band-64k') && !capabilities.has('side-band'))
    return report;
  return concat([
    ...progress.map((line) => band(2, line)),
    band(1, report),
    encoder.encode('0000'),
  ]);
}
