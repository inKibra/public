// Spike 9: the executor template. One Bun process per node imports the
// application bundle once and then only forks; every cell executor is a
// child of it and shares the loaded module graph copy-on-write.
//
// The template runs the shim (shim.ts) up to the point where the bundle is
// imported, then calls `serveForks()`, which never returns in the template:
// it blocks on its stdin for `fork <slot>` lines from the host and forks a
// child for each. In the child it returns, after making the process its
// own:
//
// - the event loop's epoll instances and their eventfds are recreated (a
//   forked child would otherwise share them with the template and its
//   siblings, and receive their events);
// - stdin is closed and stdout/stderr go to the slot's log;
// - Landlock is applied a second time, beneath the template's: the child
//   reaches only its own slot (`/slots/<slot>`, its host socket and cell
//   view) and its own scratch directory, may not use TCP, and is scoped
//   against signalling or reaching an abstract socket of any other process
//   (a sibling's domain is not beneath its own, so ptrace and /proc/<pid>/fd
//   of a sibling are refused too);
// - randomness is made its own (Math.random's state was the template's).
//
// Bun's process cannot simply be forked: JavaScriptCore marks its JIT region
// MADV_DONTFORK, and threads do not survive a fork. So the template clears
// that advice, runs with one GC marker (no helper threads), waits until
// JavaScriptCore's automatic threads (JIT workers, the collector) have
// exited, and refuses to fork while a thread the child would need is alive
// (Bun's work pool). The bundle is loaded with `require` and the shim is one
// file, so the work pool never starts. The fork loop itself is C
// (template-fork.c, compiled with bun:ffi's `cc`): the template runs no
// JavaScript between forks, which could start a JIT worker or the collector
// again.

import { cc, dlopen, ptr } from 'bun:ffi';
import {
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
} from 'node:fs';

const libc = dlopen('libc.so.6', {
  getpid: { args: [], returns: 'i32' },
  setenv: { args: ['ptr', 'ptr', 'i32'], returns: 'i32' },
  write: { args: ['i32', 'ptr', 'u64'], returns: 'i64' },
  close: { args: ['i32'], returns: 'i32' },
  dup3: { args: ['i32', 'i32', 'i32'], returns: 'i32' },
  open: { args: ['ptr', 'i32', 'i32'], returns: 'i32' },
  madvise: { args: ['u64', 'u64', 'i32'], returns: 'i32' },
  signal: { args: ['i32', 'u64'], returns: 'u64' },
  epoll_create1: { args: ['i32'], returns: 'i32' },
  epoll_ctl: { args: ['i32', 'i32', 'i32', 'ptr'], returns: 'i32' },
  eventfd: { args: ['u32', 'i32'], returns: 'i32' },
  prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
  syscall: { args: ['i64', 'u64', 'u64', 'u64', 'u64'], returns: 'i64' },
  dlsym: { args: ['u64', 'ptr'], returns: 'u64' },
});
const c = libc.symbols;

const MADV_DOFORK = 11;
const SIGCHLD = 17;
const SIG_DFL = 0n;
const SIG_IGN = 1n;
/** SIGHUP, SIGINT, SIGQUIT, SIGUSR1, SIGUSR2, SIGPIPE, SIGTERM. */
const IGNORED_IN_TEMPLATE = [1, 2, 3, 10, 12, 13, 15];
const O_RDONLY = 0;
const O_PATH = 0o10000000;
const O_CLOEXEC = 0o2000000;
const O_NONBLOCK = 0o4000;
const EPOLL_CTL_ADD = 1;

const cstr = (text: string) => Buffer.from(`${text}\0`);

function writeFd(fd: number, text: string): void {
  const bytes = Buffer.from(text);
  let off = 0;
  while (off < bytes.length) {
    const n = Number(c.write(fd, ptr(bytes.subarray(off)), bytes.length - off));
    if (n <= 0) return;
    off += n;
  }
}

/** Threads alive now, by name. */
export function threadNames(): string[] {
  return readdirSync('/proc/self/task').map((tid) =>
    readFileSync(`/proc/self/task/${tid}/comm`, 'utf8').trim(),
  );
}

/**
 * Threads a child would need and not have. JavaScriptCore's automatic
 * threads (JIT workers, the collector) exit when idle and are started again
 * on demand; Bun's work pool and the GC's helper threads are not.
 */
// (Bun's `JSCWarmUp` thread may linger idle; nothing waits on it.)
const MISSING_IN_CHILD = [
  /^Bun Pool/,
  /^HeapHelper/,
  /^JITWorker/,
  /ollector Thread$/,
];

export function blockingThreads(): string[] {
  return threadNames()
    .slice(1)
    .filter((name) => MISSING_IN_CHILD.some((pattern) => pattern.test(name)));
}

/** Clears MADV_DONTFORK (JavaScriptCore's JIT region) so a child keeps its code. */
function allowFork(): void {
  const smaps = readFileSync('/proc/self/smaps', 'utf8');
  let range: [bigint, bigint] | undefined;
  for (const line of smaps.split('\n')) {
    const header = /^([0-9a-f]+)-([0-9a-f]+) /.exec(line);
    if (header !== null) {
      range = [BigInt(`0x${header[1]}`), BigInt(`0x${header[2]}`)];
      continue;
    }
    if (
      range !== undefined &&
      line.startsWith('VmFlags:') &&
      / dc( |$)/.test(line)
    ) {
      if (c.madvise(range[0], range[1] - range[0], MADV_DOFORK) !== 0)
        throw new Error('madvise(MADV_DOFORK) failed');
    }
  }
}

// ---- the child's own process ------------------------------------------------------

/** The child's own epoll instances and eventfds, registered as the template's were. */
function ownEventLoop(): number {
  let rebuilt = 0;
  const link = (fd: string) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      return '';
    }
  };
  const event = Buffer.alloc(12);
  for (const fd of readdirSync('/proc/self/fd')) {
    if (link(fd) !== 'anon_inode:[eventpoll]') continue;
    const info = readFileSync(`/proc/self/fdinfo/${fd}`, 'utf8');
    const fresh = c.epoll_create1(O_CLOEXEC);
    if (fresh < 0) throw new Error('epoll_create1 failed');
    for (const match of info.matchAll(
      /^tfd:\s+(\d+) events:\s+([0-9a-f]+) data:\s+([0-9a-f]+)/gm,
    )) {
      const target = Number(match[1]);
      if (link(String(target)) === 'anon_inode:[eventfd]') {
        // A fresh eventfd at the same number, with the same flags and count.
        const own = readFileSync(`/proc/self/fdinfo/${target}`, 'utf8');
        const flags = Number.parseInt(
          /^flags:\s+([0-7]+)/m.exec(own)?.[1] ?? '0',
          8,
        );
        const count = Number.parseInt(
          /^eventfd-count:\s+([0-9a-f]+)/m.exec(own)?.[1] ?? '0',
          16,
        );
        const efd = c.eventfd(count, flags & (O_NONBLOCK | O_CLOEXEC));
        if (efd < 0 || c.dup3(efd, target, flags & O_CLOEXEC) < 0)
          throw new Error('eventfd: could not replace');
        c.close(efd);
      }
      event.writeUInt32LE(Number.parseInt(match[2] ?? '0', 16), 0);
      event.writeBigUInt64LE(BigInt(`0x${match[3]}`), 4);
      if (c.epoll_ctl(fresh, EPOLL_CTL_ADD, target, ptr(event)) !== 0)
        throw new Error(`epoll_ctl add ${target} failed`);
    }
    if (c.dup3(fresh, Number(fd), O_CLOEXEC) < 0)
      throw new Error('dup3 epoll failed');
    c.close(fresh);
    rebuilt += 1;
  }
  return rebuilt;
}

// Landlock (include/uapi/linux/landlock.h).
const SYS_CREATE_RULESET = 444;
const SYS_ADD_RULE = 445;
const SYS_RESTRICT_SELF = 446;
const PR_SET_NO_NEW_PRIVS = 38;
const FS = {
  EXECUTE: 1n << 0n,
  WRITE_FILE: 1n << 1n,
  READ_FILE: 1n << 2n,
  READ_DIR: 1n << 3n,
  TRUNCATE: 1n << 14n,
};
const NET_BIND_TCP = 1n;
const NET_CONNECT_TCP = 2n;
const SCOPE_ABSTRACT_UNIX_SOCKET = 1n;
const SCOPE_SIGNAL = 2n;

export type ChildIsolation = { abi: number; net: boolean; scoped: boolean };

/** The child's own Landlock domain, beneath the template's. */
function restrictToSlot(
  slotDir: string,
  scratch: string,
  readPaths: string[],
  execute: boolean,
): ChildIsolation {
  const abi = Number(c.syscall(SYS_CREATE_RULESET, 0n, 0n, 1n, 0n));
  if (abi < 1) throw new Error('Landlock is not available');
  const allFs = abi >= 3 ? (1n << 15n) - 1n : (1n << 13n) - 1n;
  const net = abi >= 4;
  const scoped = abi >= 6;
  const attr = Buffer.alloc(24);
  attr.writeBigUInt64LE(allFs, 0);
  attr.writeBigUInt64LE(net ? NET_BIND_TCP | NET_CONNECT_TCP : 0n, 8);
  attr.writeBigUInt64LE(
    scoped ? SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL : 0n,
    16,
  );
  const size = scoped ? 24 : net ? 16 : 8;
  const ruleset = Number(
    c.syscall(SYS_CREATE_RULESET, BigInt(ptr(attr)), BigInt(size), 0n, 0n),
  );
  if (ruleset < 0) throw new Error('landlock_create_ruleset failed');
  const read = (execute ? FS.EXECUTE : 0n) | FS.READ_FILE | FS.READ_DIR;
  const rules: [string, bigint][] = [
    ...readPaths.map((path): [string, bigint] => [path, read]),
    ['/proc', FS.READ_FILE | FS.READ_DIR],
    ['/dev', FS.READ_FILE | FS.WRITE_FILE | FS.READ_DIR | FS.TRUNCATE],
    [scratch, execute ? allFs : allFs & ~FS.EXECUTE],
    [slotDir, execute ? allFs : allFs & ~FS.EXECUTE],
  ];
  const rule = Buffer.alloc(12);
  for (const [path, access] of rules) {
    const fd = c.open(ptr(cstr(path)), O_PATH | O_CLOEXEC, 0);
    if (fd < 0) continue;
    rule.writeBigUInt64LE(access & allFs, 0);
    rule.writeInt32LE(fd, 8);
    const rc = Number(
      c.syscall(SYS_ADD_RULE, BigInt(ruleset), 1n, BigInt(ptr(rule)), 0n),
    );
    c.close(fd);
    if (rc !== 0) throw new Error(`landlock_add_rule ${path} failed`);
  }
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0)
    throw new Error('no_new_privs failed');
  if (Number(c.syscall(SYS_RESTRICT_SELF, BigInt(ruleset), 0n, 0n, 0n)) !== 0)
    throw new Error('landlock_restrict_self failed');
  c.close(ruleset);
  return { abi, net, scoped };
}

/**
 * Math.random's state lives in the global object, which every child copied
 * from the template: replace it with a generator seeded from the kernel, and
 * move the original's state on by a random count (for references captured
 * at import).
 */
function ownRandomness(): void {
  const original = Math.random;
  const seed = crypto.getRandomValues(new Uint32Array(5));
  for (let i = 0; i < (seed[4] ?? 0) % 4096; i++) original();
  let s0 = (BigInt(seed[0] ?? 1) << 32n) | BigInt(seed[1] ?? 2);
  let s1 = (BigInt(seed[2] ?? 3) << 32n) | BigInt(seed[3] ?? 4);
  const mask = (1n << 64n) - 1n;
  Math.random = () => {
    // xorshift128+
    let x = s0;
    const y = s1;
    s0 = y;
    x ^= (x << 23n) & mask;
    s1 = x ^ y ^ (x >> 17n) ^ (y >> 26n);
    return Number(((s1 + y) & mask) >> 11n) / 2 ** 53;
  };
}

export type Forked = {
  slot: string;
  /** The slot as the child sees it: `host.sock`, the cell `view`. */
  slotDir: string;
  isolation: ChildIsolation;
  epolls: number;
  /** The child's own setup after the fork (event loop, Landlock, randomness). */
  forkedMs: number;
};

/**
 * Serves fork requests until stdin closes. Returns only in a child, which by
 * then is its own process (see the header).
 */
export type TemplateLayout = {
  /** Each slot's directory (`<slotsRoot>/<slot>`): its host socket and cell view. */
  slotsRoot: string;
  /** Each child's log (`<logsRoot>/<slot>.log`). */
  logsRoot: string;
  /** What a child may read and execute: the sandbox's read-only binds. */
  readPaths: string[];
  /** Each child's scratch directory is `<scratchRoot>/<slot>`. */
  scratchRoot: string;
  /** The fork loop's C source (template-fork.c). */
  forkSource: string;
  /** Whether a child may execute what it may read (default true). */
  execute?: boolean;
};

/** The executor sandbox's layout (sandbox.rs, the template's binds). */
export const SANDBOX_LAYOUT: TemplateLayout = {
  slotsRoot: '/slots',
  logsRoot: '/logs',
  readPaths: ['/usr', '/opt/bun', '/app', '/bundle'],
  scratchRoot: '/tmp',
  forkSource: '/app/executor/template-fork.c',
};

export function serveForks(
  layout: TemplateLayout,
  ready: Record<string, unknown>,
): Forked {
  const loop = cc({
    source: layout.forkSource,
    // Without this the compiler looks for the C library's development files,
    // which a node doesn't have. The loop is given what it calls instead.
    flags: ['-nostdlib'],
    symbols: { serve_forks: { args: ['u64', 'u64', 'u64'], returns: 'i64' } },
  }).symbols;
  const [read, write, fork] = ['read', 'write', 'fork'].map((name) => {
    const address = c.dlsym(0n, ptr(cstr(name)));
    if (!address) throw new Error(`the template has no ${name}()`);
    return address;
  }) as [bigint, bigint, bigint];
  // Wait for JavaScriptCore's automatic threads to exit (they do after a
  // few seconds idle), then refuse anything a child would miss.
  const deadline = Date.now() + 60_000;
  Bun.gc(true);
  const waitStarted = Date.now();
  let reported = '';
  while (blockingThreads().length > 0 && Date.now() < deadline) {
    const now = blockingThreads().join(',');
    if (now !== reported) {
      console.error(
        `template: waiting ${Date.now() - waitStarted} ms for threads to exit: ${now}`,
      );
      reported = now;
    }
    Bun.sleepSync(250);
  }
  console.error(
    `template: threads settled after ${Date.now() - waitStarted} ms`,
  );
  const blocking = blockingThreads();
  if (blocking.length > 0)
    throw new Error(
      `the template cannot fork while these threads run: ${blocking.join(', ')}`,
    );
  // JavaScriptCore's JIT region is reserved once: one pass covers every
  // fork. From here on the template runs no JavaScript until stdin closes.
  allowFork();
  c.signal(SIGCHLD, SIG_IGN);
  // Every child dies with the template (it is the sandbox's main process):
  // a stray signal must not end it. The host stops it with SIGKILL.
  for (const signal of IGNORED_IN_TEMPLATE) c.signal(signal, SIG_IGN);
  writeFd(
    1,
    `${JSON.stringify({ t: 'template-ready', pid: process.pid, threads: threadNames(), ...ready })}\n`,
  );
  const slot = Number(loop.serve_forks(read, write, fork));
  if (slot < 0) process.exit(0);
  return becomeChild(String(slot), layout);
}

function becomeChild(slot: string, layout: TemplateLayout): Forked {
  const before = performance.now();
  c.signal(SIGCHLD, SIG_DFL);
  for (const signal of IGNORED_IN_TEMPLATE) c.signal(signal, SIG_DFL);
  // Bun caches its pid at start.
  Object.defineProperty(process, 'pid', {
    value: c.getpid(),
    writable: true,
    enumerable: true,
    configurable: true,
  });
  // stdin was the template's fork requests; stdout and stderr its report.
  const devNull = c.open(ptr(cstr('/dev/null')), O_RDONLY, 0);
  c.dup3(devNull, 0, 0);
  c.close(devNull);
  // Bun writes stdout and stderr through its own duplicates of them: every
  // descriptor open on the template's stdout or stderr becomes the log.
  const log = openSync(`${layout.logsRoot}/${slot}.log`, 'a');
  const target = (fd: string) => {
    try {
      return readlinkSync(`/proc/self/fd/${fd}`);
    } catch {
      return '';
    }
  };
  const outputs = new Set([target('1'), target('2')]);
  for (const fd of readdirSync('/proc/self/fd'))
    if (Number(fd) !== log && outputs.has(target(fd)))
      c.dup3(log, Number(fd), Number(fd) > 2 ? O_CLOEXEC : 0);
  c.close(log);
  const epolls = ownEventLoop();
  const scratch = `${layout.scratchRoot}/${slot}`;
  mkdirSync(scratch, { recursive: true });
  // The C environment too: SQLite places its temporary files by TMPDIR,
  // and the rest of /tmp is not this child's.
  for (const name of ['TMPDIR', 'SQLITE_TMPDIR', 'HOME']) {
    process.env[name] = scratch;
    c.setenv(ptr(cstr(name)), ptr(cstr(scratch)), 1);
  }
  const slotDir = `${layout.slotsRoot}/${slot}`;
  const isolation = restrictToSlot(
    slotDir,
    scratch,
    layout.readPaths,
    layout.execute ?? true,
  );
  ownRandomness();
  return {
    slot,
    slotDir,
    isolation,
    epolls,
    forkedMs: performance.now() - before,
  };
}
