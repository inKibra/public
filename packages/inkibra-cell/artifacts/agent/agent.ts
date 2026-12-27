// The git agent: the process in a repository cell's container (docs/artifacts.md).
// Real git does the work: upload-pack, receive-pack, index-pack, repack,
// cat-file. The agent keeps a bare repository on the container's disk as a
// cache of what the cell says: the refs, the shallow boundary and the packs
// (fetched from object storage by the URLs the cell signs). It holds no
// authority: a push becomes visible only when the cell has committed it.
//
// Only the cell talks to it (the node carries the cell's requests to the
// container's port). Every request but /sync names the state generation the
// cell expects; an agent holding another answers 409 and the cell syncs.
//
//   POST /sync           { generation, head, refs, shallow, packs: [{ name, sha256, get, idx? }] }
//   GET  /info-refs?service=git-upload-pack|git-receive-pack   (Git-Protocol header)
//   POST /upload-pack    the client's request body; streams git's answer
//   POST /receive-pack?txn=T   framed answer: 'P' proposal, then 'G' git output, 'X' the end
//   POST /decide/T       { upload: { pack, idx } } -> uploaded; then { results: { ref: null | reason } }
//   POST /import?txn=T   { url, branch, depth } -> framed as /receive-pack (no 'G')
//   POST /repack?txn=T   {} -> framed proposal of one pack holding everything reachable
//   POST /read           { op: blob | tree | commit | file | log, ... }
//   POST /hook/T         the pre-receive hook (hook.ts), from inside the container
//
// Frames: one byte of type, a 4-byte big-endian length, the payload.
//
// Environment: PORT (8080), AGENT_DIR (/data): the repository is $AGENT_DIR/repo.

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';

const PORT = Number(process.env.PORT ?? 8080);
const DIR = process.env.AGENT_DIR ?? '/data';
const REPO = join(DIR, 'repo');
const HOOKS = process.env.AGENT_HOOKS ?? join(import.meta.dir, 'hooks');
const GIT = process.env.AGENT_GIT ?? 'git';
const ZERO = '0'.repeat(40);

/**
 * A pack the repository holds: fetched by URL (`get`, `idx`), or (with
 * `attached`) linked by the node into the pack mount already, as
 * `<alternates>/pack/pack-<name>.pack` and `.idx`.
 */
type PackRef =
  | {
      name: string;
      sha256: string;
      get: string;
      idx?: string;
      attached?: false;
    }
  | { name: string; sha256: string; attached: true };
type State = {
  generation: number;
  head: string;
  refs: Record<string, string>;
  shallow: string[];
  packs: PackRef[];
  /** The node's pack mount, when packs are attached there. */
  alternates?: string;
};

let generation = -1;

// ---- git ------------------------------------------------------------------

/**
 * The agent's environment without configuration git would take as its
 * command line's (`GIT_CONFIG_COUNT`/`_KEY_n`/`_VALUE_n`,
 * `GIT_CONFIG_PARAMETERS`): it outranks the repository's own, so a host
 * that sets `core.hooksPath` that way (a developer machine's git tooling)
 * replaced the pre-receive hook, and pushes landed without the cell.
 */
const hostEnv = Object.fromEntries(
  Object.entries(process.env).filter(
    ([name]) =>
      name !== 'GIT_CONFIG_PARAMETERS' &&
      !/^GIT_CONFIG_(COUNT|KEY_\d+|VALUE_\d+)$/.test(name),
  ),
);

const gitEnv = (extra: Record<string, string> = {}) => ({
  ...hostEnv,
  GIT_DIR: REPO,
  GIT_TERMINAL_PROMPT: '0',
  GIT_CONFIG_NOSYSTEM: '1',
  HOME: DIR,
  ARTIFACTS_BUN: process.execPath,
  ...extra,
});

async function git(
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
    stdin?: Uint8Array | string;
    gitDir?: string;
  } = {},
): Promise<{ code: number; stdout: Uint8Array; stderr: string }> {
  const child = Bun.spawn([GIT, ...args], {
    cwd: options.cwd ?? DIR,
    env: {
      ...gitEnv(options.env),
      ...(options.gitDir === undefined ? {} : { GIT_DIR: options.gitDir }),
    },
    stdin:
      options.stdin === undefined
        ? 'ignore'
        : new Blob([options.stdin as BlobPart]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { code, stdout, stderr };
}

async function gitOk(
  args: string[],
  options: Parameters<typeof git>[1] = {},
): Promise<string> {
  const result = await git(args, options);
  if (result.code !== 0)
    throw new Error(`git ${args.join(' ')}: ${result.stderr.trim()}`);
  return new TextDecoder().decode(result.stdout);
}

const CONFIG: [string, string][] = [
  ['core.hooksPath', HOOKS],
  ['core.logAllRefUpdates', 'false'],
  ['gc.auto', '0'],
  ['receive.unpackLimit', '1'],
  ['transfer.unpackLimit', '1'],
  ['receive.autogc', 'false'],
  ['receive.denyDeleteCurrent', 'false'],
  // As Cloudflare's: a push may bring history cut off below its commits (a
  // shallow clone's, or a tip sent alone); the boundaries it needs are kept
  // with the push (`neededShallow`).
  ['receive.shallowUpdate', 'true'],
  ['receive.denyCurrentBranch', 'ignore'],
  ['uploadpack.allowFilter', 'true'],
  ['uploadpack.allowAnySHA1InWant', 'true'],
  ['uploadpack.allowReachableSHA1InWant', 'true'],
  ['uploadpack.allowTipSHA1InWant', 'true'],
  // Off, as Cloudflare's: git answers want-ref with wanted-refs before shallow-info, which clients refuse.
  ['uploadpack.allowRefInWant', 'false'],
  ['http.receivepack', 'true'],
  ['protocol.version', '2'],
];

let configured: Promise<void> | undefined;
function ensureRepo(): Promise<void> {
  configured ??= (async () => {
    if (!existsSync(join(REPO, 'HEAD'))) {
      mkdirSync(DIR, { recursive: true });
      await gitOk(['init', '--bare', '--quiet', REPO]);
    }
    // Each start: a disk kept from an earlier agent gets this one's settings.
    for (const [name, value] of CONFIG) await gitOk(['config', name, value]);
  })().catch((error) => {
    configured = undefined;
    throw error;
  });
  return configured;
}

// ---- state: refs, shallow, packs ---------------------------------------------

const packDir = () => join(REPO, 'objects', 'pack');
const havePack = (name: string) =>
  existsSync(join(packDir(), `pack-${name}.pack`)) &&
  existsSync(join(packDir(), `pack-${name}.idx`));

async function download(
  url: string,
  path: string,
  sha256?: string,
): Promise<void> {
  const response = await fetch(url);
  if (!response.ok || response.body === null)
    throw new Error(`download ${new URL(url).pathname}: ${response.status}`);
  const hash = createHash('sha256');
  const sink = Bun.file(path).writer();
  for await (const chunk of response.body) {
    hash.update(chunk);
    sink.write(chunk);
  }
  await sink.end();
  const digest = hash.digest('hex');
  if (sha256 !== undefined && digest !== sha256) {
    rmSync(path, { force: true });
    throw new Error(
      `download ${new URL(url).pathname}: sha256 ${digest}, expected ${sha256}`,
    );
  }
}

/** Puts a pack from object storage in the repository, verified; its index is fetched too, or built. */
async function attachPack(
  pack: Extract<PackRef, { get: string }>,
): Promise<void> {
  if (havePack(pack.name)) return;
  mkdirSync(packDir(), { recursive: true });
  const tmp = join(DIR, 'incoming');
  mkdirSync(tmp, { recursive: true });
  const packPath = join(tmp, `pack-${pack.name}.pack`);
  const idxPath = join(tmp, `pack-${pack.name}.idx`);
  await download(pack.get, packPath, pack.sha256);
  if (pack.idx !== undefined) await download(pack.idx, idxPath);
  else await gitOk(['index-pack', '-o', idxPath, packPath]);
  // The index first: git looks for packs by their index.
  renameSync(packPath, join(packDir(), `pack-${pack.name}.pack`));
  renameSync(idxPath, join(packDir(), `pack-${pack.name}.idx`));
}

function writeRefs(state: State): void {
  // packed-refs is the whole truth: loose refs (left by receive-pack) go.
  const lines = Object.entries(state.refs)
    .filter(([name]) => name !== 'HEAD')
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([name, oid]) => `${oid} ${name}\n`);
  const packed = join(REPO, 'packed-refs');
  writeFileSync(`${packed}.tmp`, `# pack-refs with: sorted\n${lines.join('')}`);
  renameSync(`${packed}.tmp`, packed);
  for (const top of readdirSync(join(REPO, 'refs')))
    rmSync(join(REPO, 'refs', top), { recursive: true, force: true });
  mkdirSync(join(REPO, 'refs', 'heads'), { recursive: true });
  mkdirSync(join(REPO, 'refs', 'tags'), { recursive: true });
  writeFileSync(join(REPO, 'HEAD.tmp'), `ref: ${state.head}\n`);
  renameSync(join(REPO, 'HEAD.tmp'), join(REPO, 'HEAD'));
  const shallow = join(REPO, 'shallow');
  if (state.shallow.length === 0) rmSync(shallow, { force: true });
  else {
    writeFileSync(
      `${shallow}.tmp`,
      state.shallow.map((oid) => `${oid}\n`).join(''),
    );
    renameSync(`${shallow}.tmp`, shallow);
  }
}

let syncing: Promise<void> = Promise.resolve();
async function sync(state: State): Promise<void> {
  const run = syncing.then(async () => {
    await ensureRepo();
    // The node's pack mount: git reads the packs linked there in place.
    const alternates = join(REPO, 'objects', 'info', 'alternates');
    if (state.alternates !== undefined) {
      mkdirSync(join(REPO, 'objects', 'info'), { recursive: true });
      writeFileSync(alternates, `${state.alternates}\n`);
      // A link the node just made may take a moment to show through the
      // bind mount (a VM's file sharing): looked for again, briefly.
      for (const pack of state.packs) {
        if (pack.attached !== true) continue;
        const files = ['pack', 'idx'].map((ext) =>
          join(state.alternates as string, 'pack', `pack-${pack.name}.${ext}`),
        );
        for (
          let attempt = 0;
          !files.every((file) => existsSync(file));
          attempt++
        ) {
          if (attempt >= 100)
            throw new Error(`pack ${pack.name} is not attached`);
          await Bun.sleep(50);
        }
      }
    }
    // Several at once: a pack is fetched once however many ask.
    await Promise.all(
      state.packs.map((pack) =>
        pack.attached === true ? undefined : attachPack(pack),
      ),
    );
    writeRefs(state);
    generation = state.generation;
  });
  syncing = run.catch(() => undefined);
  await run;
}

// ---- framing ------------------------------------------------------------------

function frame(type: string, payload: Uint8Array | string): Uint8Array {
  const body =
    typeof payload === 'string' ? new TextEncoder().encode(payload) : payload;
  const out = new Uint8Array(5 + body.length);
  out[0] = type.charCodeAt(0);
  new DataView(out.buffer).setUint32(1, body.length);
  out.set(body, 5);
  return out;
}

// ---- pkt-line -----------------------------------------------------------------

const pkt = (data: string | Uint8Array): Uint8Array => {
  const body = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  const out = new Uint8Array(body.length + 4);
  out.set(
    new TextEncoder().encode((body.length + 4).toString(16).padStart(4, '0')),
  );
  out.set(body, 4);
  return out;
};
// A fresh one each time: a buffer handed to a stream may be transferred (detached).
const flush = () => new TextEncoder().encode('0000');

/** Splits pkt-lines; null for a flush. Returns what is left over. */
function readPkts(buffer: Uint8Array): {
  lines: (Uint8Array | null)[];
  rest: Uint8Array;
} {
  const lines: (Uint8Array | null)[] = [];
  let at = 0;
  while (buffer.length - at >= 4) {
    const length = Number.parseInt(
      new TextDecoder().decode(buffer.subarray(at, at + 4)),
      16,
    );
    if (Number.isNaN(length)) throw new Error('bad pkt-line');
    if (length < 4) {
      lines.push(null);
      at += 4;
      continue;
    }
    if (buffer.length - at < length) break;
    lines.push(buffer.subarray(at + 4, at + length));
    at += length;
  }
  return { lines, rest: buffer.subarray(at) };
}

const concat = (parts: Uint8Array[]): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/**
 * receive-pack's answer with the cell's verdicts in its report: a ref the
 * cell refused reads `ng <ref> <reason>` whatever git said. With side-band,
 * the report is band 1's payload; progress (band 2) passes as it comes.
 */
async function* rewriteReport(
  output: ReadableStream<Uint8Array>,
  sideband: boolean,
  verdicts: () => Record<string, string | null>,
  errorLines: () => readonly string[] = () => [],
): AsyncGenerator<Uint8Array> {
  let buffer: Uint8Array = new Uint8Array();
  const report: Uint8Array[] = [];
  const rewrite = (payload: Uint8Array): Uint8Array => {
    const { lines } = readPkts(payload);
    const results = verdicts();
    const out: Uint8Array[] = [];
    for (const line of lines) {
      if (line === null) {
        out.push(flush());
        continue;
      }
      const text = new TextDecoder().decode(line);
      // The cell refused the pack itself: an unpack failure, and (as
      // Cloudflare answers one) no line for each ref.
      const unpack = results.$unpack;
      if (typeof unpack === 'string') {
        if (text.startsWith('unpack ')) out.push(pkt(`unpack ${unpack}\n`));
        else if (!/^(ok|ng|option) /.test(text)) out.push(pkt(line));
        continue;
      }
      const match = /^(ok|ng) (\S+)(?: (.*))?\n?$/.exec(text);
      const reason = match === null ? undefined : results[match[2] ?? ''];
      if (match !== null && typeof reason === 'string')
        out.push(pkt(`ng ${match[2]} ${reason}\n`));
      else out.push(line.length === 0 ? pkt(line) : pkt(line));
    }
    return concat(out);
  };
  for await (const chunk of output) {
    buffer = concat([buffer, chunk]);
    const { lines, rest } = readPkts(buffer);
    buffer = new Uint8Array(rest);
    for (const line of lines) {
      if (!sideband) {
        report.push(line === null ? flush() : pkt(line));
        continue;
      }
      if (line === null) continue; // the final flush: sent after the report
      if (line[0] === 1) report.push(line.subarray(1));
      else yield pkt(line);
    }
  }
  if (!sideband) {
    yield rewrite(concat(report));
    return;
  }
  // The cell's own words for a refusal, as `remote: error:` lines.
  for (const message of errorLines())
    yield pkt(
      concat([
        new Uint8Array([2]),
        new TextEncoder().encode(`error: ${message}\n`),
      ]),
    );
  const rewritten = rewrite(concat(report));
  for (let at = 0; at < rewritten.length; at += 65515)
    yield pkt(
      concat([new Uint8Array([1]), rewritten.subarray(at, at + 65515)]),
    );
  yield flush();
}

/**
 * A receive-pack request's leading pkt-lines: the shallow boundaries it sends
 * (they come first), then the capabilities on its first command.
 */
function pushHead(body: Uint8Array): {
  shallow: string[];
  capabilities: Set<string>;
} {
  const decoder = new TextDecoder();
  const shallow: string[] = [];
  let at = 0;
  while (body.length - at >= 4) {
    const length = Number.parseInt(
      decoder.decode(body.subarray(at, at + 4)),
      16,
    );
    // A flush, or a line cut short: no command.
    if (!(length > 4) || body.length - at < length) break;
    const text = decoder.decode(body.subarray(at + 4, at + length));
    at += length;
    const boundary = /^shallow ([0-9a-f]{40,64})\n?$/.exec(text);
    if (boundary !== null) {
      shallow.push(boundary[1] as string);
      continue;
    }
    const nul = text.indexOf('\0');
    return {
      shallow,
      capabilities: new Set(
        nul < 0
          ? []
          : text
              .slice(nul + 1)
              .trim()
              .split(' '),
      ),
    };
  }
  return { shallow, capabilities: new Set() };
}

/**
 * Of the boundaries a push sends, those the repository needs: commits it
 * holds once the push lands (in the push's quarantine, or already) whose
 * parents it does not hold. git records the same in its shallow file.
 */
async function neededShallow(
  quarantine: string,
  offered: readonly string[],
): Promise<{ needed: string[]; incomplete: string[] }> {
  const env: Record<string, string> =
    quarantine === ''
      ? {}
      : {
          GIT_OBJECT_DIRECTORY: quarantine,
          GIT_ALTERNATE_OBJECT_DIRECTORIES: join(REPO, 'objects'),
        };
  const needed: string[] = [];
  for (const oid of offered) {
    const commit = await git(['cat-file', 'commit', oid], { env });
    if (commit.code !== 0) continue;
    const header =
      new TextDecoder().decode(commit.stdout).split('\n\n')[0] ?? '';
    const parents = [...header.matchAll(/^parent ([0-9a-f]{40,64})$/gm)].map(
      (match) => match[1] as string,
    );
    if (parents.length === 0) continue;
    const present = await git(['cat-file', '--batch-check=%(objectname)'], {
      stdin: `${parents.join('\n')}\n`,
      env,
    });
    if (new TextDecoder().decode(present.stdout).includes(' missing'))
      needed.push(oid);
  }
  // A boundary stands for everything below it but its parents: its tree,
  // whole. One whose tree (or any object in it) neither the push nor the
  // repository holds would be recorded, and its ref written, before git's
  // own connectivity check for shallow updates refused it. Refused here.
  const incomplete: string[] = [];
  for (const oid of needed) {
    const walk = await git(
      ['rev-list', '--objects', '--no-walk', '--missing=print', oid],
      { env },
    );
    const missing = new TextDecoder()
      .decode(walk.stdout)
      .split('\n')
      .some((line) => line.startsWith('?'));
    if (walk.code !== 0 || missing) incomplete.push(oid);
  }
  return { needed, incomplete };
}

// ---- transactions: a push, an import, a repack --------------------------------

type Proposal = {
  updates: { ref: string; old: string; new: string }[];
  /** The largest object the push brings, uncompressed (a push's proposal only). */
  largestObject?: number;
  /** Shallow boundaries the push sent without their whole tree: the cell refuses the push. */
  incompleteShallow?: string[];
  largestFolder?: number;
  packs: {
    name: string;
    sha256: string;
    size: number;
    idxSha256: string;
    path: string;
    idx: string;
  }[];
  shallow?: string[];
  atomic?: boolean;
};

type Txn = {
  proposal: (proposal: Proposal) => void;
  /** The cell's verdicts, once it has decided. */
  decided: Promise<Record<string, string | null>>;
  decide: (results: Record<string, string | null>) => void;
  packs: Proposal['packs'];
  /** The shallow boundaries a push sent. */
  shallow: string[];
};
const txns = new Map<string, Txn>();

function newTxn(id: string, onProposal: (proposal: Proposal) => void): Txn {
  let decide!: (results: Record<string, string | null>) => void;
  const decided = new Promise<Record<string, string | null>>((resolve) => {
    decide = resolve;
  });
  const txn: Txn = {
    proposal: onProposal,
    decided,
    decide,
    packs: [],
    shallow: [],
  };
  txns.set(id, txn);
  return txn;
}

async function describePacks(dir: string): Promise<Proposal['packs']> {
  if (!existsSync(dir)) return [];
  const packs: Proposal['packs'] = [];
  for (const file of readdirSync(dir)) {
    const match = /^pack-([0-9a-f]{40,64})\.pack$/.exec(file);
    if (match === null) continue;
    const path = join(dir, file);
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(path))
      hash.update(chunk as Buffer);
    const idx = join(dir, `pack-${match[1]}.idx`);
    packs.push({
      name: match[1] as string,
      sha256: hash.digest('hex'),
      size: statSync(path).size,
      idxSha256: new Bun.CryptoHasher('sha256')
        .update(new Uint8Array(await Bun.file(idx).arrayBuffer()))
        .digest('hex'),
      path,
      idx,
    });
  }
  return packs;
}

async function upload(url: string, path: string): Promise<void> {
  const response = await fetch(url, {
    method: 'PUT',
    body: Bun.file(path),
    headers: { 'content-length': String(statSync(path).size) },
  });
  if (!response.ok)
    throw new Error(
      `upload ${new URL(url).pathname}: ${response.status} ${(await response.text()).slice(0, 200)}`,
    );
}

/** A framed answer: the proposal when it is made, then whatever `rest` yields. */
function framed(
  start: (
    emit: (type: string, payload: Uint8Array | string) => void,
  ) => Promise<void>,
): Response {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c;
    },
  });
  const emit = (type: string, payload: Uint8Array | string) =>
    controller.enqueue(frame(type, payload));
  void start(emit)
    .catch((error) =>
      emit(
        'X',
        JSON.stringify({
          error: String(error instanceof Error ? error.message : error),
        }),
      ),
    )
    .finally(() => controller.close());
  return new Response(stream, {
    headers: { 'content-type': 'application/x-artifacts-frames' },
  });
}

const stagePath = (id: string) => {
  if (!/^[0-9a-f-]{8,64}$/.test(id)) throw new Error('bad stage id');
  return join(DIR, 'stage', id);
};

async function receivePack(request: Request, txnId: string): Promise<Response> {
  const body = await requestBody(request);
  const { shallow, capabilities } = pushHead(body);
  return framed(async (emit) => {
    const txn = newTxn(txnId, (proposal) =>
      emit(
        'P',
        JSON.stringify({
          ...proposal,
          atomic: capabilities.has('atomic'),
          packs: proposal.packs.map(({ path: _p, idx: _i, ...pack }) => pack),
        }),
      ),
    );
    txn.shallow = shallow;
    try {
      const child = Bun.spawn([GIT, 'receive-pack', '--stateless-rpc', REPO], {
        cwd: DIR,
        env: gitEnv({
          ARTIFACTS_TXN: txnId,
          ARTIFACTS_AGENT: `http://127.0.0.1:${PORT}`,
        }),
        stdin: new Blob([body as BlobPart]),
        stdout: 'pipe',
        stderr: 'pipe',
      });
      const stderr = new Response(child.stderr).text();
      const sideband =
        capabilities.has('side-band-64k') || capabilities.has('side-band');
      // No hook ran (nothing to update): git's answer stands.
      const verdicts = () =>
        txns.get(txnId) === undefined ? {} : (decidedNow.get(txnId) ?? {});
      const errors = () =>
        (verdicts().$errors ?? '').split('\n').filter((line) => line !== '');
      for await (const part of rewriteReport(
        child.stdout,
        sideband,
        verdicts,
        errors,
      ))
        emit('G', part);
      const code = await child.exited;
      emit('X', JSON.stringify({ code, stderr: (await stderr).slice(-2000) }));
    } finally {
      txns.delete(txnId);
      decidedNow.delete(txnId);
    }
    void txn;
  });
}
const decidedNow = new Map<string, Record<string, string | null>>();

/** The pre-receive hook's call: propose, wait for the cell, answer the hook. */
async function hook(txnId: string, request: Request): Promise<Response> {
  const txn = txns.get(txnId);
  if (txn === undefined)
    return Response.json({ exit: 1, message: 'no such push' });
  const { updates, quarantine } = (await request.json()) as {
    updates: Proposal['updates'];
    quarantine: string;
  };
  txn.packs = await describePacks(join(quarantine, 'pack'));
  const boundaries = await neededShallow(quarantine, txn.shallow);
  txn.proposal({
    updates,
    packs: txn.packs,
    ...(await pushedObjects(quarantine, txn.packs)),
    shallow: boundaries.needed,
    ...(boundaries.incomplete.length === 0
      ? {}
      : { incompleteShallow: boundaries.incomplete }),
  });
  const results = await txn.decided;
  decidedNow.set(txnId, results);
  const accepted =
    results.$unpack === undefined &&
    updates.some((update) => results[update.ref] === null);
  return Response.json({ exit: accepted ? 0 : 1 });
}

/** Folders this large or larger are counted (the per-folder limit is checked in the cell). */
const FOLDER_COUNTED_FROM = 1_000;

/** A push's largest object (uncompressed) and its largest folder (entries), from its quarantined packs. */
async function pushedObjects(
  quarantine: string,
  packs: Proposal['packs'],
): Promise<{ largestObject: number; largestFolder: number }> {
  let largest = 0;
  let folder = 0;
  for (const pack of packs) {
    const listed = await git(['show-index'], {
      stdin: new Uint8Array(await Bun.file(pack.idx).arrayBuffer()),
    });
    const ids = new TextDecoder()
      .decode(listed.stdout)
      .split('\n')
      .map((line) => line.split(' ')[1])
      .filter((id): id is string => id !== undefined && id !== '');
    if (ids.length === 0) continue;
    const env = {
      GIT_OBJECT_DIRECTORY: quarantine,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(REPO, 'objects'),
    };
    const sizes = await git(
      ['cat-file', '--batch-check=%(objecttype) %(objectsize) %(objectname)'],
      { stdin: `${ids.join('\n')}\n`, env },
    );
    for (const line of new TextDecoder().decode(sizes.stdout).split('\n')) {
      const [type, sized, id] = line.split(' ');
      const size = Number(sized);
      if (!Number.isFinite(size)) continue;
      if (size > largest) largest = size;
      // A folder's entries are counted only when it could hold 1,000 or
      // more: an entry takes at least 28 bytes of its tree.
      if (
        type === 'tree' &&
        id !== undefined &&
        size >= FOLDER_COUNTED_FROM * 28
      ) {
        const listed = await git(['ls-tree', id], { env });
        const entries = new TextDecoder()
          .decode(listed.stdout)
          .split('\n')
          .filter((entry) => entry !== '').length;
        if (entries > folder) folder = entries;
      }
    }
  }
  return { largestObject: largest, largestFolder: folder };
}

async function decide(txnId: string, request: Request): Promise<Response> {
  const txn = txns.get(txnId);
  if (txn === undefined)
    return new Response('no such transaction', { status: 404 });
  const body = (await request.json()) as {
    upload?: Record<string, { pack: string; idx: string }>;
    /** Copies the transaction's packs into the node's outbox, for the cell to adopt. */
    outbox?: { dir: string; prefix: string };
    results?: Record<string, string | null>;
  };
  if (body.outbox !== undefined) {
    // One name each, at the outbox's top (the node adopts single names).
    mkdirSync(body.outbox.dir, { recursive: true });
    const files: Record<string, { pack: string; idx: string }> = {};
    for (const pack of txn.packs) {
      const name = `${body.outbox.prefix}-pack-${pack.name}`;
      await Bun.write(
        join(body.outbox.dir, `${name}.pack`),
        Bun.file(pack.path),
      );
      await Bun.write(join(body.outbox.dir, `${name}.idx`), Bun.file(pack.idx));
      files[pack.name] = { pack: `${name}.pack`, idx: `${name}.idx` };
    }
    return Response.json({ files });
  }
  if (body.upload !== undefined) {
    for (const pack of txn.packs) {
      const urls = body.upload[pack.name];
      if (urls === undefined) continue;
      await upload(urls.pack, pack.path);
      await upload(urls.idx, pack.idx);
    }
    return Response.json({ uploaded: true });
  }
  if (body.results !== undefined) txn.decide(body.results);
  return Response.json({ decided: true });
}

/** git's words for an import that failed, as Cloudflare's codes. */
function importFailure(
  stderr: string,
  url: string,
  branch: string | null,
): { code: string; message: string } {
  const text = stderr.toLowerCase();
  if (
    text.includes('could not read username') ||
    text.includes('authentication failed') ||
    text.includes(' 401') ||
    text.includes('terminal prompts disabled')
  )
    return {
      code: 'REMOTE_AUTH_REQUIRED',
      message: `Repository "${url}" requires authentication (HTTP 401). Only public repositories can be imported.`,
    };
  if (
    branch !== null &&
    (text.includes("couldn't find remote ref") ||
      text.includes('remote branch') ||
      text.includes('not our ref'))
  )
    return { code: 'NOT_FOUND', message: `Branch not found: "${branch}".` };
  if (
    text.includes('could not resolve host') ||
    text.includes('failed to connect') ||
    text.includes('connection refused') ||
    text.includes('timed out') ||
    text.includes(' 5')
  )
    return {
      code: 'UPSTREAM_UNAVAILABLE',
      message: 'The upstream service is unavailable. Please retry.',
    };
  if (
    text.includes('not found') ||
    text.includes(' 404') ||
    text.includes('not valid') ||
    text.includes('does not appear to be a git repository')
  )
    return {
      code: 'NOT_FOUND',
      message: `Repository "${url}" was not found. Verify the URL is correct and the repository is public.`,
    };
  return {
    code: 'UPSTREAM_UNAVAILABLE',
    message: 'The upstream service is unavailable. Please retry.',
  };
}

/** An import: the remote's branch fetched into a scratch repository, as one pack the cell commits like a push. */
async function importRepo(request: Request, txnId: string): Promise<Response> {
  const { url, branch, depth } = (await request.json()) as {
    url: string;
    branch: string | null;
    depth: number | null;
  };
  return framed(async (emit) => {
    const scratch = join(DIR, `import-${txnId}`);
    rmSync(scratch, { recursive: true, force: true });
    try {
      await gitOk(['init', '--bare', '--quiet', scratch], { gitDir: scratch });
      let name = branch;
      if (name === null) {
        const listed = await git(['ls-remote', '--symref', url, 'HEAD'], {
          gitDir: scratch,
        });
        if (listed.code !== 0) {
          emit(
            'X',
            JSON.stringify({
              failure: importFailure(listed.stderr, url, null),
            }),
          );
          return;
        }
        const symref = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(
          new TextDecoder().decode(listed.stdout),
        );
        name = symref?.[1] ?? 'main';
      }
      const fetched = await git(
        [
          'fetch',
          '--quiet',
          '--no-tags',
          ...(depth === null ? [] : [`--depth=${depth}`]),
          url,
          `+refs/heads/${name}:refs/heads/${name}`,
        ],
        { gitDir: scratch },
      );
      if (fetched.code !== 0) {
        emit(
          'X',
          JSON.stringify({
            failure: importFailure(fetched.stderr, url, branch),
          }),
        );
        return;
      }
      await gitOk(['repack', '-a', '-d', '-q'], { gitDir: scratch });
      const oid = (
        await gitOk(['rev-parse', `refs/heads/${name}`], { gitDir: scratch })
      ).trim();
      const shallowFile = join(scratch, 'shallow');
      const shallow = existsSync(shallowFile)
        ? (await Bun.file(shallowFile).text())
            .split('\n')
            .filter((l) => l !== '')
        : [];
      const txn = newTxn(txnId, () => undefined);
      txn.packs = await describePacks(join(scratch, 'objects', 'pack'));
      emit(
        'P',
        JSON.stringify({
          branch: name,
          updates: [{ ref: `refs/heads/${name}`, old: ZERO, new: oid }],
          packs: txn.packs.map(({ path: _p, idx: _i, ...pack }) => pack),
          shallow,
        }),
      );
      const results = await txn.decided;
      if (results[`refs/heads/${name}`] === null) await adopt(txn.packs);
      emit('X', JSON.stringify({ code: 0 }));
    } finally {
      txns.delete(txnId);
      rmSync(scratch, { recursive: true, force: true });
    }
  });
}

/** Moves committed packs into the repository (they are in object storage already). */
async function adopt(packs: Proposal['packs']): Promise<void> {
  await ensureRepo();
  mkdirSync(packDir(), { recursive: true });
  for (const pack of packs) {
    if (havePack(pack.name)) continue;
    renameSync(pack.path, join(packDir(), `pack-${pack.name}.pack`));
    renameSync(pack.idx, join(packDir(), `pack-${pack.name}.idx`));
  }
}

/** Compaction: one pack of every object reachable from the refs (and the shallow boundary). */
async function repack(txnId: string): Promise<Response> {
  return framed(async (emit) => {
    const out = join(DIR, `repack-${txnId}`);
    rmSync(out, { recursive: true, force: true });
    mkdirSync(out, { recursive: true });
    try {
      const name = (
        await gitOk(
          // Everything the packs hold, reachable or not: a compaction never
          // loses an object a client may still ask for by its id.
          [
            'pack-objects',
            '--revs',
            '--all',
            '--keep-unreachable',
            '--delta-base-offset',
            '-q',
            join(out, 'pack'),
          ],
          { stdin: '' },
        )
      ).trim();
      // pack-objects names its files pack-<name>.*; describePacks wants pack-<name>.pack.
      const txn = newTxn(txnId, () => undefined);
      txn.packs = (await describePacks(out)).filter(
        (pack) => pack.name === name,
      );
      emit(
        'P',
        JSON.stringify({
          updates: [],
          packs: txn.packs.map(({ path: _p, idx: _i, ...pack }) => pack),
        }),
      );
      const results = await txn.decided;
      if (results.$repack === null) await adopt(txn.packs);
      emit('X', JSON.stringify({ code: 0 }));
    } finally {
      txns.delete(txnId);
      rmSync(out, { recursive: true, force: true });
    }
  });
}

// ---- reads --------------------------------------------------------------------

async function objectType(oid: string): Promise<string | null> {
  const result = await git(['cat-file', '-t', oid]);
  return result.code === 0
    ? new TextDecoder().decode(result.stdout).trim()
    : null;
}

const MODE_TYPES: Record<string, string> = {
  '40000': 'tree',
  '100644': 'blob',
  '100755': 'exec',
  '120000': 'symlink',
  '160000': 'gitlink',
};

async function readTree(oid: string): Promise<unknown> {
  const type = await objectType(oid);
  if (type === null || type === 'blob') return null;
  const listed = await git(['ls-tree', '-z', `${oid}^{tree}`]);
  if (listed.code !== 0) return null;
  return new TextDecoder()
    .decode(listed.stdout)
    .split('\0')
    .filter((entry) => entry !== '')
    .map((entry) => {
      const [meta = '', name = ''] = entry.split('\t');
      const [rawMode = '', , hash = ''] = meta.split(' ');
      const mode = rawMode.replace(/^0+/, '');
      return { name, mode, hash, type: MODE_TYPES[mode] ?? 'blob' };
    });
}

function parseCommit(hash: string, raw: string) {
  const split = raw.indexOf('\n\n');
  const headers = split < 0 ? raw : raw.slice(0, split);
  let message = split < 0 ? '' : raw.slice(split + 2);
  if (message.endsWith('\n')) message = message.slice(0, -1);
  let treeHash = '';
  const parents: string[] = [];
  const person = {
    author: { name: '', email: '', at: 0 },
    committer: { name: '', email: '', at: 0 },
  };
  for (const line of headers.split('\n')) {
    const space = line.indexOf(' ');
    const key = line.slice(0, space);
    const value = line.slice(space + 1);
    if (key === 'tree') treeHash = value;
    else if (key === 'parent') parents.push(value);
    else if (key === 'author' || key === 'committer') {
      const match = /^(.*?) <([^>]*)> (-?\d+) [+-]\d{4}$/.exec(value);
      if (match !== null)
        person[key] = {
          name: match[1] ?? '',
          email: match[2] ?? '',
          at: Number(match[3]),
        };
    }
  }
  return {
    hash,
    treeHash,
    message,
    author: { name: person.author.name, email: person.author.email },
    committer: { name: person.committer.name, email: person.committer.email },
    parents,
    authoredAt: person.author.at,
    committedAt: person.committer.at,
  };
}

async function readCommits(
  oids: string[],
): Promise<ReturnType<typeof parseCommit>[]> {
  if (oids.length === 0) return [];
  const batch = await git(['cat-file', '--batch'], {
    stdin: `${oids.join('\n')}\n`,
  });
  const out: ReturnType<typeof parseCommit>[] = [];
  const bytes = batch.stdout;
  let at = 0;
  const decoder = new TextDecoder();
  while (at < bytes.length) {
    const newline = bytes.indexOf(10, at);
    const header = decoder.decode(bytes.subarray(at, newline));
    at = newline + 1;
    const [oid = '', type = '', size = '0'] = header.split(' ');
    if (type === 'missing' || size === undefined) continue;
    const length = Number(size);
    const content = decoder.decode(bytes.subarray(at, at + length));
    at += length + 1;
    if (type === 'commit') out.push(parseCommit(oid, content));
  }
  return out;
}

/** Bytes larger than this are refused as MEMORY_LIMIT (Cloudflare's per-file limit is 32 MiB). */
const MAX_READ = 64 * 1024 * 1024;

async function blobBytes(spec: string): Promise<Response> {
  const check = await git(['cat-file', '--batch-check'], {
    stdin: `${spec}\n`,
  });
  const [, type = 'missing', size = '0'] = new TextDecoder()
    .decode(check.stdout)
    .trim()
    .split(' ');
  if (type !== 'blob') return Response.json(null);
  if (Number(size) > MAX_READ)
    return new Response('memory limit', { status: 413 });
  const blob = await git(['cat-file', 'blob', spec]);
  if (blob.code !== 0) return Response.json(null);
  return new Response(blob.stdout as BodyInit, {
    headers: { 'content-type': 'application/octet-stream' },
  });
}

async function read(body: Record<string, unknown>): Promise<Response> {
  await ensureRepo();
  const op = body.op;
  const oid = String(body.oid ?? '');
  if (op === 'blob') return blobBytes(oid);
  if (op === 'tree') return Response.json(await readTree(oid));
  if (op === 'commit') {
    if ((await objectType(oid)) !== 'commit') return Response.json(null);
    return Response.json((await readCommits([oid]))[0] ?? null);
  }
  if (op === 'file') {
    const commit = await git([
      'rev-parse',
      '--verify',
      '--quiet',
      `${oid}^{commit}`,
    ]);
    if (commit.code !== 0) return Response.json(null);
    const resolved = new TextDecoder().decode(commit.stdout).trim();
    const listed = await git([
      'ls-tree',
      '-z',
      resolved,
      '--',
      String(body.path),
    ]);
    const entry = new TextDecoder().decode(listed.stdout).split('\0')[0] ?? '';
    const [meta = '', name = ''] = entry.split('\t');
    const [, type = '', hash = ''] = meta.split(' ');
    if (listed.code !== 0 || type !== 'blob' || name !== body.path)
      return Response.json(null);
    return blobBytes(hash);
  }
  if (op === 'log') {
    const limit = Number(body.limit);
    if (limit <= 0) return Response.json([]);
    const commit = await git([
      'rev-parse',
      '--verify',
      '--quiet',
      `${oid}^{commit}`,
    ]);
    if (commit.code !== 0) return Response.json([]);
    const listed = await git([
      'rev-list',
      '--first-parent',
      `--max-count=${limit}`,
      `--skip=${Number(body.offset ?? 0)}`,
      new TextDecoder().decode(commit.stdout).trim(),
    ]);
    if (listed.code !== 0) return Response.json([]);
    return Response.json(
      await readCommits(
        new TextDecoder()
          .decode(listed.stdout)
          .split('\n')
          .filter((line) => line !== ''),
      ),
    );
  }
  if (op === 'peel') {
    // A ref's target as a commit (an annotated tag peeled), or null.
    const commit = await git([
      'rev-parse',
      '--verify',
      '--quiet',
      `${oid}^{commit}`,
    ]);
    return Response.json(
      commit.code === 0 ? new TextDecoder().decode(commit.stdout).trim() : null,
    );
  }
  return new Response('unknown read', { status: 400 });
}

// ---- smart HTTP -----------------------------------------------------------------

/**
 * A request's body: sent with it, or staged first in parts (`/stage/<id>`,
 * named by `x-artifacts-staged`), as the node carries a body to a port whole
 * and only up to a size.
 */
async function requestBody(request: Request): Promise<Uint8Array> {
  const staged = request.headers.get('x-artifacts-staged');
  let bytes: Uint8Array;
  if (staged !== null) {
    const path = stagePath(staged);
    bytes = new Uint8Array(await Bun.file(path).arrayBuffer());
    rmSync(path, { force: true });
  } else bytes = new Uint8Array(await request.arrayBuffer());
  return request.headers.get('content-encoding') === 'gzip'
    ? new Uint8Array(gunzipSync(bytes))
    : bytes;
}

function protocolEnv(request: Request): Record<string, string> {
  const protocol = request.headers.get('git-protocol');
  return protocol === null ? {} : { GIT_PROTOCOL: protocol };
}

async function infoRefs(request: Request, service: string): Promise<Response> {
  const command =
    service === 'git-upload-pack' ? 'upload-pack' : 'receive-pack';
  const result = await git(
    [command, '--stateless-rpc', '--advertise-refs', REPO],
    { env: protocolEnv(request) },
  );
  if (result.code !== 0) return new Response(result.stderr, { status: 500 });
  return new Response(
    concat([pkt(`# service=${service}\n`), flush(), result.stdout]),
    {
      headers: {
        'content-type': `application/x-${service}-advertisement`,
        'cache-control': 'no-cache',
      },
    },
  );
}

async function uploadPack(request: Request): Promise<Response> {
  const body = await requestBody(request);
  const child = Bun.spawn([GIT, 'upload-pack', '--stateless-rpc', REPO], {
    cwd: DIR,
    env: gitEnv(protocolEnv(request)),
    stdin: new Blob([body as BlobPart]),
    stdout: 'pipe',
    stderr: 'inherit',
  });
  return new Response(child.stdout, {
    headers: {
      'content-type': 'application/x-git-upload-pack-result',
      'cache-control': 'no-cache',
    },
  });
}

// ---- the server -------------------------------------------------------------------

const server = Bun.serve({
  port: PORT,
  hostname: process.env.AGENT_HOST ?? '0.0.0.0',
  idleTimeout: 0,
  async fetch(request) {
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith('/hook/'))
        return await hook(url.pathname.slice(6), request);
      if (url.pathname.startsWith('/decide/'))
        return await decide(url.pathname.slice(8), request);
      if (url.pathname === '/health') return Response.json({ generation });
      if (url.pathname.startsWith('/stage/') && request.method === 'POST') {
        const path = stagePath(url.pathname.slice(7));
        mkdirSync(join(DIR, 'stage'), { recursive: true });
        appendFileSync(path, new Uint8Array(await request.arrayBuffer()));
        return Response.json({ staged: statSync(path).size });
      }
      if (url.pathname === '/sync' && request.method === 'POST') {
        await sync((await request.json()) as State);
        return Response.json({ generation });
      }
      const expected = Number(
        request.headers.get('x-artifacts-generation') ?? Number.NaN,
      );
      if (expected !== generation)
        return Response.json({ generation }, { status: 409 });
      const txn = url.searchParams.get('txn') ?? crypto.randomUUID();
      if (url.pathname === '/info-refs')
        return await infoRefs(request, url.searchParams.get('service') ?? '');
      if (url.pathname === '/upload-pack') return await uploadPack(request);
      if (url.pathname === '/receive-pack')
        return await receivePack(request, txn);
      if (url.pathname === '/import') return await importRepo(request, txn);
      if (url.pathname === '/repack') return await repack(txn);
      if (url.pathname === '/read')
        return await read((await request.json()) as Record<string, unknown>);
      return new Response('not found', { status: 404 });
    } catch (error) {
      console.error('agent:', error);
      return new Response(
        String(error instanceof Error ? error.message : error),
        { status: 500 },
      );
    }
  },
});
console.log(`artifacts agent on ${server.port}`);
