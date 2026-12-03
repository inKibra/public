// `ctx.container.exec()`: another process in the running container, as
// Cloudflare's (workerd's api/container.c++ for the checks and their
// messages; docs: /containers/api/durable-object-container/#exec). The node
// runs it through the engine (crates/celld/container.rs, `exec`); its
// streams travel as container operations: starting it, writing its stdin,
// killing and resizing it are outputs of the cell, held at the gate, and
// reading its output and waiting for its exit are not.

import type {
  ContainerExecOptions,
  ContainerExecOutput,
  ContainerExecProcess,
} from './cell';
import { fromBase64, toBase64 } from './protocol';
import type { ContainerRequest } from './container';

const MAX_PTY_DIMENSION = 65535;

const outputMode = (mode: unknown, kind: 'stdout' | 'stderr'): string => {
  const value = mode === undefined ? 'pipe' : String(mode);
  if (
    value !== 'pipe' &&
    value !== 'ignore' &&
    !(kind === 'stderr' && value === 'combined')
  )
    throw new TypeError(`Invalid ${kind} option: ${value}`);
  return value;
};

const ptyDimension = (
  value: unknown,
  name: 'cols' | 'rows',
  fallback: number,
) => {
  if (value === undefined) return fallback;
  const number = Number(value);
  if (!(Number.isInteger(number) && number >= 1 && number <= MAX_PTY_DIMENSION))
    throw new RangeError(
      `PTY ${name} must be between 1 and ${MAX_PTY_DIMENSION}.`,
    );
  return number;
};

/** Starts `cmd` in the container; `running` is whether the container runs now. */
export async function exec(
  request: ContainerRequest,
  running: boolean,
  cmd: readonly string[],
  options: ContainerExecOptions = {},
): Promise<ContainerExecProcess> {
  if (!running)
    throw new Error(
      'exec() cannot be called on a container that is not running.',
    );
  if (!Array.isArray(cmd) || cmd.length === 0)
    throw new TypeError('exec() requires a non-empty command array.');
  const pty =
    options.pty === undefined || options.pty === false
      ? undefined
      : options.pty === true
        ? { cols: 80, rows: 24 }
        : {
            cols: ptyDimension(options.pty.cols, 'cols', 80),
            rows: ptyDimension(options.pty.rows, 'rows', 24),
          };
  const stdin = options.stdin ?? (pty === undefined ? undefined : 'pipe');
  if (typeof stdin === 'string' && stdin !== 'pipe')
    throw new TypeError(`Invalid stdin option: ${stdin}`);
  const stdoutMode = outputMode(options.stdout, 'stdout');
  let stderrMode: string;
  if (pty !== undefined) {
    stderrMode =
      options.stderr === undefined ? 'combined' : String(options.stderr);
    if (stderrMode !== 'combined')
      throw new TypeError('stderr must be "combined" when PTY is enabled.');
  } else stderrMode = outputMode(options.stderr, 'stderr');
  if (stderrMode === 'combined' && stdoutMode !== 'pipe')
    throw new TypeError('stderr: "combined" requires stdout to be "pipe".');
  // workerd's default reason says it without a full stop.
  if (options.signal?.aborted === true) {
    const reason: unknown = options.signal.reason;
    throw reason instanceof DOMException && reason.name === 'AbortError'
      ? new DOMException('The operation was aborted', 'AbortError')
      : reason;
  }
  const env: [string, string][] = [];
  for (const [name, value] of Object.entries(options.env ?? {})) {
    const text = String(value);
    if (name.includes('='))
      throw new Error(`Environment variable names cannot contain '=': ${name}`);
    if (name.includes('\0'))
      throw new Error(
        `Environment variable names cannot contain '\\0': ${name}`,
      );
    if (text.includes('\0'))
      throw new Error(
        `Environment variable values cannot contain '\\0': ${name}`,
      );
    env.push([name, text]);
  }
  if (options.cwd?.includes('\0'))
    throw new TypeError("cwd cannot contain '\\0' characters.");
  if (options.user?.includes('\0'))
    throw new TypeError("user cannot contain '\\0' characters.");

  const started = (await request('exec', {
    cmd: Array.from(cmd, String),
    env,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.user === undefined ? {} : { user: options.user }),
    stdin: stdin === undefined ? 'none' : 'pipe',
    stdout: stdoutMode,
    stderr: stderrMode,
    ...(pty === undefined ? {} : { pty }),
  })) as { id: number; pid: number };
  const id = started.id;
  const op = (name: string, args: Record<string, unknown> = {}) =>
    request(name, { id, ...args });

  // The node forgets the process once its exit is known and its output read.
  let open = (stdoutMode === 'pipe' ? 1 : 0) + (stderrMode === 'pipe' ? 1 : 0);
  let exited = false;
  const settle = () => {
    if (exited && open === 0) void op('exec.drop').catch(() => {});
  };
  const readable = (stream: 'stdout' | 'stderr') => {
    let consumed = false;
    const body = new ReadableStream<Uint8Array>(
      {
        async pull(controller) {
          consumed = true;
          const { data } = (await op('exec.read', { stream })) as {
            data: string | null;
          };
          if (data === null) {
            controller.close();
            open -= 1;
            settle();
          } else controller.enqueue(fromBase64(data));
        },
        // Nothing is read before someone reads: `output()` must find it undisturbed.
      },
      { highWaterMark: 0 },
    );
    return { body, consumed: () => consumed };
  };
  const stdout = stdoutMode === 'pipe' ? readable('stdout') : undefined;
  const stderr = stderrMode === 'pipe' ? readable('stderr') : undefined;

  let stdinStream: WritableStream<Uint8Array> | undefined;
  if (stdin === 'pipe')
    stdinStream = new WritableStream<Uint8Array>({
      async write(chunk) {
        await op('exec.write', { data: toBase64(new Uint8Array(chunk)) });
      },
      async close() {
        await op('exec.close');
      },
      async abort() {
        await op('exec.close');
      },
    });
  else if (stdin instanceof ReadableStream)
    void (async () => {
      const reader = stdin.getReader();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          await op('exec.write', { data: toBase64(new Uint8Array(value)) });
        }
      } finally {
        await op('exec.close').catch(() => {});
      }
    })();

  let exitCode: Promise<number> | undefined;
  const waitExit = () => {
    exitCode ??= op('exec.wait').then((answer) => {
      const code = Number((answer as { exitCode: number }).exitCode);
      exited = true;
      settle();
      return code;
    });
    return exitCode;
  };
  const kill = (signo = 15) => {
    if (!(Number.isInteger(signo) && signo > 0 && signo <= 64))
      throw new RangeError('Invalid signal number.');
    op('exec.kill', { signal: signo }).catch(() => {});
  };
  if (options.signal !== undefined) {
    const signal = options.signal;
    if (signal.aborted) kill(9);
    else signal.addEventListener('abort', () => kill(9), { once: true });
  }
  let outputCalled = false;
  return {
    stdin: stdinStream,
    stdout: stdout?.body,
    stderr: stderr?.body,
    pid: started.pid,
    isPty: pty !== undefined,
    get exitCode() {
      return waitExit();
    },
    async output(): Promise<ContainerExecOutput> {
      if (outputCalled)
        throw new TypeError('output() can only be called once.');
      outputCalled = true;
      for (const stream of [stdout, stderr])
        if (stream?.consumed() === true)
          throw new TypeError(
            `Cannot call output() after ${stream === stdout ? 'stdout' : 'stderr'} has started being consumed.`,
          );
      const [out, err] = await Promise.all([
        stdout === undefined
          ? new ArrayBuffer(0)
          : new Response(stdout.body).arrayBuffer(),
        stderr === undefined
          ? new ArrayBuffer(0)
          : new Response(stderr.body).arrayBuffer(),
      ]);
      return { stdout: out, stderr: err, exitCode: await waitExit() };
    },
    kill,
    resize(cols: number, rows: number) {
      if (pty === undefined)
        throw new TypeError(
          'resize() can only be called on a process that was started with a PTY.',
        );
      const c = ptyDimension(cols, 'cols', 80);
      const r = ptyDimension(rows, 'rows', 24);
      op('exec.resize', { cols: c, rows: r }).catch(() => {});
    },
  };
}
