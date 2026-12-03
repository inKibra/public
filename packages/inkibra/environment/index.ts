// Package-local, bootstrap-safe structured logger for early environment diagnostics
// Writes newline-delimited JSON to stderr; no external dependencies.
function getProcessEnv(name: string): string | undefined {
  // `process.env` must appear as the literal token here: client bundles
  // inline the build-time environment by define-replacing `process.env` with
  // an object literal. A `typeof process === 'undefined'` guard would
  // short-circuit in the browser (bare `process` is never defined there) and
  // hide the inlined values. Catch instead for runtimes without `process`.
  try {
    return process.env?.[name];
  } catch {
    return undefined;
  }
}

const envLogger = (() => {
  type Level = 'trace' | 'debug' | 'info' | 'warn' | 'error';
  const loggerName = 'inkibra.environment';
  const order: Record<Level, number> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
  };
  const configuredLevel = (
    getProcessEnv('INKIBRA_LOG_LEVEL') || 'trace'
  ).toLowerCase() as Level;
  const min = order[configuredLevel] ?? order.trace;
  function write(level: Level, msg: string, fields?: Record<string, unknown>) {
    if (order[level] < min) return;
    const ts = new Date().toISOString();
    const entry: Record<string, unknown> = {
      ts,
      level,
      logger: loggerName,
      msg,
    };
    if (fields && Object.keys(fields).length) entry.fields = fields;
    const serialized = JSON.stringify(entry);
    // Browser environment — no process.stderr
    if (typeof process === 'undefined' || !process.stderr?.write) {
      const consoleFn =
        level === 'error'
          ? console.error
          : level === 'warn'
            ? console.warn
            : level === 'debug' || level === 'trace'
              ? console.debug
              : console.log;
      consoleFn(serialized);
      return;
    }
    try {
      process.stderr.write(`${serialized}\n`);
    } catch {
      // Fallback formatting if JSON serialization fails for any reason
      process.stderr.write(
        `[${ts}] ${loggerName} ${level} ${msg} ${fields ? JSON.stringify(fields) : ''}\n`,
      );
    }
  }
  return {
    trace: (m: string, f?: Record<string, unknown>) => write('trace', m, f),
    debug: (m: string, f?: Record<string, unknown>) => write('debug', m, f),
    info: (m: string, f?: Record<string, unknown>) => write('info', m, f),
    warn: (m: string, f?: Record<string, unknown>) => write('warn', m, f),
    error: (m: string, f?: Record<string, unknown>) => write('error', m, f),
  };
})();

export function GetEnvironmentVariable(
  name: string,
  defaultValue?: string,
): string {
  const value = getProcessEnv(name);
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    if (defaultValue === undefined) {
      envLogger.error('env.required.missing', { name });
      throw new Error(`Environment Variable ${name} is not set.`);
    }
    envLogger.trace('env.default', { name, defaultValue });
    return defaultValue;
  }
  envLogger.trace('env.hit', { name });
  return value;
}

export function GetOptionalEnvironmentVariable(
  name: string,
): string | undefined {
  const value = getProcessEnv(name);
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    return undefined;
  }
  envLogger.trace('env.hit', { name });
  return value;
}

export function GetEnvironmentNumber(
  name: string,
  defaultValue?: number,
): number {
  const value = getProcessEnv(name);
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    if (defaultValue === undefined) {
      envLogger.error('env.required.missing', { name });
      throw new Error(`Environment Variable ${name} is not set.`);
    }
    envLogger.trace('env.default', { name, defaultValue });
    return defaultValue;
  }
  envLogger.trace('env.hit', { name });
  const parsedValue = parseFloat(value);
  if (Number.isNaN(parsedValue)) {
    envLogger.error('env.invalid', { name, expected: 'number', raw: value });
    throw new Error(`Environment Variable ${name} is not a number.`);
  }
  return parsedValue;
}

/**
 * Gets an environment variable that is an enum.
 * @param name The name of the environment variable
 * @param values The first value is the default value. The rest are the valid values.
 * @returns The value of the environment variable or the default value if it is not set.
 */
export function GetEnvironmentEnum<T extends string>(
  name: string,
  defaultValue: T,
  ...values: T[]
): T {
  const value = getProcessEnv(name) as T;
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    if (defaultValue === undefined) {
      envLogger.error('env.required.missing', { name });
      throw new Error(`Environment Variable ${name} is not set.`);
    }
    envLogger.trace('env.default', { name, defaultValue });
    return defaultValue;
  }
  if (!values.includes(value) && value !== defaultValue) {
    envLogger.error('env.invalid', {
      name,
      expected: [defaultValue, ...values],
      raw: value,
    });
    throw new Error(
      `Environment Variable ${name} is not the default value (${defaultValue}) or one of ${values.join(', ')}.`,
    );
  }
  envLogger.trace('env.hit', { name });
  return value;
}

// Get rid of this and replace with GetEnvironmentEnum
export function GetEnvironmentFlag(
  name: string,
  defaultValue?: boolean,
): boolean {
  const value = getProcessEnv(name);
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    if (defaultValue === undefined) {
      envLogger.error('env.required.missing', { name });
      throw new Error(`Environment Variable ${name} is not set.`);
    }
    envLogger.trace('env.default', { name, defaultValue });
    return defaultValue;
  }
  envLogger.trace('env.hit', { name });
  if (typeof value === 'boolean') {
    return value;
  }
  return value === 'true';
}

export function GetEnvironmentArray(
  name: string,
  defaultValue?: string[],
): string[] {
  const value = getProcessEnv(name);
  envLogger.trace('env.lookup', { name, source: 'process.env' });
  if (value === undefined) {
    envLogger.trace('env.miss', { name });
    if (defaultValue === undefined) {
      envLogger.error('env.required.missing', { name });
      throw new Error(`Environment Variable ${name} is not set.`);
    }
    envLogger.trace('env.default', { name, defaultValue });
    return defaultValue;
  }
  envLogger.trace('env.hit', { name });
  return value.split(',');
}
