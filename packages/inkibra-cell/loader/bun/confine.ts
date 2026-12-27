// The last of a loaded Worker's walls (docs/environments.md, "Worker
// Loader"), put up in its fork before any of its code runs. The code has
// all of Bun, `bun:ffi` included, so it can make any system call: what it
// has no use for is refused by the kernel, for this process and every
// thread it starts.
//
// - No process but this one: no fork, no exec. Ending this process ends
//   everything the load ever started.
// - No socket, of any kind: none is made, connected, bound or listened on.
//   The one the node asks through was listening before this (entry.ts), and
//   only accepts. Another load's is there to be seen in /proc, not reached.
// - No other process is signalled, scheduled, limited or shared memory
//   with. (Landlock scopes signals and abstract sockets from Linux 6.12;
//   this holds on every kernel.)
// - Nothing that makes or enters a namespace, mounts, traces or reads
//   another process, loads code into the kernel, or is a large part of the
//   kernel no Worker needs (bpf, io_uring, perf, userfaultfd, keyrings).

import { dlopen, ptr } from 'bun:ffi';

/** Calls by name, each architecture's number for it (arch/x86/entry/syscalls, include/uapi/asm-generic/unistd.h). */
type Numbers = Record<string, number>;
type Table = {
  audit: number;
  seccomp: number;
  clone: number;
  kill: number;
  tgkill: number;
  prlimit64: number;
  /** Refused as a network is: EACCES. */
  sockets: Numbers;
  /** Refused: EPERM. */
  denied: Numbers;
};

/** What both number alike. */
const CLONE3 = 435;
const DENIED_ON_BOTH: Numbers = {
  pidfd_send_signal: 424,
  io_uring_setup: 425,
  io_uring_enter: 426,
  io_uring_register: 427,
  open_tree: 428,
  move_mount: 429,
  fsopen: 430,
  fsconfig: 431,
  fsmount: 432,
  fspick: 433,
  pidfd_open: 434,
  pidfd_getfd: 438,
  process_madvise: 440,
  mount_setattr: 442,
  quotactl_fd: 443,
  process_mrelease: 448,
};
const TABLES: Partial<Record<string, Table>> = {
  x64: {
    audit: 0xc000003e,
    seccomp: 317,
    clone: 56,
    kill: 62,
    tgkill: 234,
    prlimit64: 302,
    sockets: { socket: 41, connect: 42, bind: 49, listen: 50 },
    denied: {
      shmget: 29,
      shmat: 30,
      shmctl: 31,
      fork: 57,
      vfork: 58,
      execve: 59,
      semget: 64,
      semop: 65,
      semctl: 66,
      msgget: 68,
      msgsnd: 69,
      msgrcv: 70,
      msgctl: 71,
      ptrace: 101,
      syslog: 103,
      rt_sigqueueinfo: 129,
      setpriority: 141,
      sched_setparam: 142,
      sched_setscheduler: 144,
      modify_ldt: 154,
      pivot_root: 155,
      chroot: 161,
      acct: 163,
      mount: 165,
      umount2: 166,
      swapon: 167,
      swapoff: 168,
      reboot: 169,
      sethostname: 170,
      setdomainname: 171,
      iopl: 172,
      ioperm: 173,
      init_module: 175,
      delete_module: 176,
      quotactl: 179,
      tkill: 200,
      sched_setaffinity: 203,
      semtimedop: 220,
      mq_open: 240,
      kexec_load: 246,
      add_key: 248,
      request_key: 249,
      keyctl: 250,
      ioprio_set: 251,
      migrate_pages: 256,
      unshare: 272,
      move_pages: 279,
      rt_tgsigqueueinfo: 297,
      perf_event_open: 298,
      name_to_handle_at: 303,
      open_by_handle_at: 304,
      setns: 308,
      process_vm_readv: 310,
      process_vm_writev: 311,
      kcmp: 312,
      finit_module: 313,
      sched_setattr: 314,
      kexec_file_load: 320,
      bpf: 321,
      execveat: 322,
      userfaultfd: 323,
    },
  },
  arm64: {
    audit: 0xc00000b7,
    seccomp: 277,
    clone: 220,
    kill: 129,
    tgkill: 131,
    prlimit64: 261,
    sockets: { socket: 198, bind: 200, listen: 201, connect: 203 },
    denied: {
      ioprio_set: 30,
      umount2: 39,
      mount: 40,
      pivot_root: 41,
      chroot: 51,
      quotactl: 60,
      acct: 89,
      unshare: 97,
      kexec_load: 104,
      init_module: 105,
      delete_module: 106,
      syslog: 116,
      ptrace: 117,
      sched_setparam: 118,
      sched_setscheduler: 119,
      sched_setaffinity: 122,
      tkill: 130,
      rt_sigqueueinfo: 138,
      setpriority: 140,
      reboot: 142,
      sethostname: 161,
      setdomainname: 162,
      mq_open: 180,
      msgget: 186,
      msgctl: 187,
      msgrcv: 188,
      msgsnd: 189,
      semget: 190,
      semctl: 191,
      semtimedop: 192,
      semop: 193,
      shmget: 194,
      shmctl: 195,
      shmat: 196,
      add_key: 217,
      request_key: 218,
      keyctl: 219,
      execve: 221,
      swapon: 224,
      swapoff: 225,
      migrate_pages: 238,
      move_pages: 239,
      rt_tgsigqueueinfo: 240,
      perf_event_open: 241,
      name_to_handle_at: 264,
      open_by_handle_at: 265,
      setns: 268,
      process_vm_readv: 270,
      process_vm_writev: 271,
      kcmp: 272,
      finit_module: 273,
      sched_setattr: 274,
      bpf: 280,
      execveat: 281,
      userfaultfd: 282,
      kexec_file_load: 294,
    },
  },
};

const LOAD = 0x20; // BPF_LD | BPF_W | BPF_ABS
const EQUAL = 0x15; // BPF_JMP | BPF_JEQ | BPF_K
const AT_LEAST = 0x35; // BPF_JMP | BPF_JGE | BPF_K
const HAS = 0x45; // BPF_JMP | BPF_JSET | BPF_K
const RETURN = 0x06; // BPF_RET | BPF_K
const ALLOW = 0x7fff0000;
const KILL = 0x80000000;
const refuse = (errno: number) => 0x00050000 | errno;
const EPERM = 1;
const EACCES = 13;
const ENOSYS = 38;
const CLONE_THREAD = 0x00010000;
/** Offsets in `struct seccomp_data`: the call, its architecture, its first argument (low half: all of an int). */
const NR = 0;
const ARCH = 4;
const ARG0 = 16;

/** An operation, how far to jump when it holds and when it does not, and its constant. */
type Instruction = [
  code: number,
  whenTrue: number,
  whenFalse: number,
  k: number,
];

/** Call `nr` ends with `result`. */
const ends = (nr: number, result: number): Instruction[] => [
  [EQUAL, 0, 1, nr],
  [RETURN, 0, 0, result],
];
/** Call `nr` is allowed when its first argument is one of `allowed`, and refused otherwise. */
const onlyFor = (nr: number, allowed: number[]): Instruction[] => [
  [EQUAL, 0, allowed.length + 3, nr],
  [LOAD, 0, 0, ARG0],
  ...allowed.map((value, i): Instruction => [
    EQUAL,
    allowed.length - i,
    0,
    value,
  ]),
  [RETURN, 0, 0, refuse(EPERM)],
  [RETURN, 0, 0, ALLOW],
];

/** The filter for process `pid`. (Each part leaves the call's number loaded for the next.) */
function filter(table: Table, pid: number): Instruction[] {
  return [
    [LOAD, 0, 0, ARCH],
    [EQUAL, 1, 0, table.audit],
    [RETURN, 0, 0, KILL],
    [LOAD, 0, 0, NR],
    // (x86-64's other numbering of the same calls.)
    [AT_LEAST, 0, 1, 0x40000000],
    [RETURN, 0, 0, refuse(EPERM)],
    ...Object.values(table.sockets).flatMap((nr) => ends(nr, refuse(EACCES))),
    ...[table.denied, DENIED_ON_BOTH]
      .flatMap((numbers) => Object.values(numbers))
      .flatMap((nr) => ends(nr, refuse(EPERM))),
    ...onlyFor(table.kill, [pid]),
    ...onlyFor(table.tgkill, [pid]),
    ...onlyFor(table.prlimit64, [0, pid]),
    // glibc starts a thread with clone when clone3 is not there; clone's flags can be read here.
    ...ends(CLONE3, refuse(ENOSYS)),
    [EQUAL, 0, 4, table.clone],
    [LOAD, 0, 0, ARG0],
    [HAS, 1, 0, CLONE_THREAD],
    [RETURN, 0, 0, refuse(EPERM)],
    [RETURN, 0, 0, ALLOW],
    [RETURN, 0, 0, ALLOW],
  ];
}

/**
 * Applies the filter to this process, for good. Call it in the fork, once
 * its socket listens. Throws when the kernel has none.
 */
export function confine(): void {
  const table = TABLES[process.arch];
  if (table === undefined)
    throw new Error(`no system call filter for ${process.arch}`);
  // (The fork's own pid, as its namespace numbers it: executor/template.ts sets it.)
  const program = filter(table, process.pid);
  const code = Buffer.alloc(program.length * 8);
  program.forEach(([op, whenTrue, whenFalse, k], i) => {
    code.writeUInt16LE(op, i * 8);
    code.writeUInt8(whenTrue, i * 8 + 2);
    code.writeUInt8(whenFalse, i * 8 + 3);
    code.writeUInt32LE(k >>> 0, i * 8 + 4);
  });
  const described = Buffer.alloc(16);
  described.writeUInt16LE(program.length, 0);
  described.writeBigUInt64LE(BigInt(ptr(code)), 8);
  const { symbols: c } = dlopen('libc.so.6', {
    prctl: { args: ['i32', 'u64', 'u64', 'u64', 'u64'], returns: 'i32' },
    syscall: { args: ['i64', 'u64', 'u64', 'u64'], returns: 'i64' },
  });
  const PR_SET_NO_NEW_PRIVS = 38;
  const PR_SET_DUMPABLE = 4;
  const SET_MODE_FILTER = 1n;
  const TSYNC = 1n;
  if (c.prctl(PR_SET_NO_NEW_PRIVS, 1n, 0n, 0n, 0n) !== 0)
    throw new Error('no_new_privs failed');
  // A crash ends the process at once, and leaves the node no dump of it.
  if (c.prctl(PR_SET_DUMPABLE, 0n, 0n, 0n, 0n) !== 0)
    throw new Error('PR_SET_DUMPABLE failed');
  const done = c.syscall(
    table.seccomp,
    SET_MODE_FILTER,
    TSYNC,
    BigInt(ptr(described)),
  );
  if (Number(done) !== 0) throw new Error('seccomp failed');
}
