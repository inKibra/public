// How runtime bindings resume application code (spike 8). Inside a cell
// executor every completion that resumes application code (a Worker
// Loader's reply, a socket's data) is a delivery through the input gate,
// in the context of the invocation it belongs to, exactly as a mediated
// fetch's reply or a timer is (shim.ts). The shim installs that; outside a
// cell (an app process, a unit test) completions run directly.

/**
 * Where later I/O resumes: the invocation in flight (`null` outside one).
 * The shim extends it with the running code's context (its cell).
 */
export type IoContext = { readonly invocation: number | null };

export type CellIo = {
  /**
   * Wraps a completion callback: when it is called later, it runs through
   * the input gate for the invocation that was current when it was wrapped.
   */
  resume<A extends unknown[]>(
    callback: (...args: A) => void,
  ): (...args: A) => void;
  /** The running code's context, for attributing later I/O. */
  current(): IoContext;
  /** Wraps a completion for a given context. */
  resumeFor<A extends unknown[]>(
    context: IoContext,
    callback: (...args: A) => void,
  ): (...args: A) => void;
  /** The platform's timers, not the gated ones application code sees. */
  setTimeout(callback: () => void, ms: number): { unref?(): void } | number;
  clearTimeout(handle: unknown): void;
};

const IO = Symbol.for('inkibra-cell.io');
const globals = globalThis as { [IO]?: CellIo };

const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;

const direct: CellIo = {
  resume: (callback) => callback,
  current: () => ({ invocation: null }),
  resumeFor: (_context, callback) => callback,
  setTimeout: (callback, ms) => realSetTimeout(callback, ms),
  clearTimeout: (handle) =>
    realClearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function installIo(io: CellIo): void {
  globals[IO] = io;
}

export function io(): CellIo {
  return globals[IO] ?? direct;
}

const DIAGNOSTICS = Symbol.for('inkibra-cell.diagnostics');
const diagnosticGlobals = globalThis as {
  [DIAGNOSTICS]?: Map<string, () => unknown>;
};

/** A runtime part's state for the executor's SIGUSR1 dump (diagnostics). */
export function registerDiagnostics(name: string, read: () => unknown): void {
  diagnosticGlobals[DIAGNOSTICS] ??= new Map();
  diagnosticGlobals[DIAGNOSTICS].set(name, read);
}

export function diagnostics(): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [name, read] of diagnosticGlobals[DIAGNOSTICS] ?? []) {
    try {
      out[name] = read();
    } catch (error) {
      out[name] = String(error);
    }
  }
  return out;
}
