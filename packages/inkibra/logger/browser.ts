import { GetEnvironmentEnum } from '@inkibra/environment';

export type LogLevel = 10 | 20 | 30 | 40 | 50 | 60;
export type LogLevelLiterals =
  'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

type LogRecord = {
  msg: string;
  level: LogLevel;
  time: string;
  args?: unknown;
};

type LogStream = {
  level: LogLevelLiterals;
  type: string;
  stream: { write: (record: object) => void };
};

export class Logger {
  private readonly streams: LogStream[] = [];

  private constructor(
    private readonly name: string,
    private readonly bindings: Record<string, unknown>,
    private readonly level: LogLevelLiterals,
  ) {}

  public static createLogger(
    name: string,
    bindings: Record<string, unknown>,
    level: LogLevelLiterals,
  ): Logger {
    return new Logger(name, bindings, level);
  }

  public static readonly stdSerializers: Record<string, never> = {};

  public static readonly nameFromLevel: Record<LogLevel, string> = {
    10: 'trace',
    20: 'debug',
    30: 'info',
    40: 'warn',
    50: 'error',
    60: 'fatal',
  };

  public static readonly levelFromName: Record<LogLevelLiterals, LogLevel> = {
    trace: 10,
    debug: 20,
    info: 30,
    warn: 40,
    error: 50,
    fatal: 60,
  };

  public addStream(stream: LogStream): void {
    this.streams.push(stream);
  }

  private emit(level: LogLevel, message: string, args?: unknown): void {
    if (level < Logger.levelFromName[this.level]) return;
    const record: LogRecord = {
      msg: message,
      level,
      time: new Date().toISOString(),
      ...(args === undefined ? {} : { args }),
    };
    const output = { ...this.bindings, name: this.name, ...record };
    if (level >= 50) console.error(output);
    else if (level >= 40) console.warn(output);
    else if (level >= 30) console.info(output);
    else if (level >= 20) console.debug(output);
    else console.trace(output);
    for (const stream of this.streams) {
      if (level >= Logger.levelFromName[stream.level]) {
        stream.stream.write(record);
      }
    }
  }

  public info(message: string, args?: unknown): void {
    this.emit(30, message, args);
  }

  public debug(message: string, args?: unknown): void {
    this.emit(20, message, args);
  }

  public trace(message: string, args?: unknown): void {
    this.emit(10, message, args);
  }

  public fatal(message: string, args?: unknown): void {
    this.emit(60, message, args);
  }

  public error(message: string, args?: unknown): void {
    this.emit(50, message, args);
  }

  public warn(message: string, args?: unknown): void {
    this.emit(40, message, args);
  }

  public child(
    bindings: Record<string, unknown> & { component: string },
  ): Logger {
    return new Logger(
      `${this.name}:${bindings.component}`,
      { ...this.bindings, ...bindings },
      this.level,
    );
  }
}

export function init(service: string): Logger {
  return Logger.createLogger(
    service,
    {},
    GetEnvironmentEnum(
      'LOG_LEVEL',
      'info',
      'debug',
      'trace',
      'warn',
      'error',
      'fatal',
    ),
  );
}

export default init;
