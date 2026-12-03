export type RuntimeLogLevel =
  'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

export type RuntimeLogger = {
  trace(message: string, args?: unknown): void;
  debug(message: string, args?: unknown): void;
  info(message: string, args?: unknown): void;
  warn(message: string, args?: unknown): void;
  error(message: string, args?: unknown): void;
  fatal(message: string, args?: unknown): void;
  child(
    bindings: Record<string, unknown> & { component: string },
  ): RuntimeLogger;
};

const levelValue: Record<RuntimeLogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

/** Fetch-standard default logging without a Node or Bun logging dependency. */
export function createRuntimeLogger(
  name: string,
  bindings: Record<string, unknown>,
  level: RuntimeLogLevel,
): RuntimeLogger {
  const threshold = levelValue[level];
  const emit = (
    entryLevel: RuntimeLogLevel,
    message: string,
    args?: unknown,
  ) => {
    if (levelValue[entryLevel] < threshold) return;
    const record = { ...bindings, name, level: entryLevel, message, args };
    if (entryLevel === 'fatal' || entryLevel === 'error') {
      console.error(record);
    } else if (entryLevel === 'warn') {
      console.warn(record);
    } else if (entryLevel === 'info') {
      console.info(record);
    } else {
      console.debug(record);
    }
  };

  return {
    trace: (message, args) => emit('trace', message, args),
    debug: (message, args) => emit('debug', message, args),
    info: (message, args) => emit('info', message, args),
    warn: (message, args) => emit('warn', message, args),
    error: (message, args) => emit('error', message, args),
    fatal: (message, args) => emit('fatal', message, args),
    child: (childBindings) =>
      createRuntimeLogger(
        `${name}:${childBindings.component}`,
        { ...bindings, ...childBindings },
        level,
      ),
  };
}
