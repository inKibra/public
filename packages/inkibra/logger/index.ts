import { GetEnvironmentEnum } from '@inkibra/environment';
import pino from 'pino';

export type LogLevel = 10 | 20 | 30 | 40 | 50 | 60;
export type LogLevelLiterals =
  'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';
export class Logger {
  private constructor(
    private readonly name: string,
    private readonly logger: pino.Logger,
  ) {}

  public static createLogger(
    name: string,
    bindings: Record<string, unknown>,
    level: LogLevelLiterals,
  ) {
    return new Logger(
      name,
      pino({
        level,
        serializers: Logger.stdSerializers,
      }).child({ ...bindings, name }),
    );
  }

  public static readonly stdSerializers = pino.stdSerializers;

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

  private streams: Array<{
    level: LogLevelLiterals;
    type: string;
    stream: { write: (rec: Object) => void };
  }> = [];

  public addStream(streamConfig: {
    level: LogLevelLiterals;
    type: string;
    stream: { write: (rec: Object) => void };
  }) {
    this.streams.push(streamConfig);
  }

  // A stream's level is a minimum, not an exact match. Registering at 'info'
  // means info and everything more severe; anything else silently drops the
  // records a subscriber most wants (the auth log forwarder attaches at 'info'
  // and would otherwise never forward a single warn, error, or fatal).
  private logToStreams(level: LogLevel, rec: Object) {
    this.streams.forEach((streamConfig) => {
      if (level >= Logger.levelFromName[streamConfig.level]) {
        streamConfig.stream.write(rec);
      }
    });
  }

  public info(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 30,
      time: new Date().toISOString(),
      args,
    };
    this.logger.info(args, message);
    this.logToStreams(30, rec);
  }

  public debug(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 20,
      time: new Date().toISOString(),
      args,
    };
    this.logger.debug(args, message);
    this.logToStreams(20, rec);
  }

  public trace(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 10,
      time: new Date().toISOString(),
      args,
    };
    this.logger.trace(args, message);
    this.logToStreams(10, rec);
  }

  public fatal(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 60,
      time: new Date().toISOString(),
      args,
    };
    this.logger.fatal(args, message);
    this.logToStreams(60, rec);
  }

  public error(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 50,
      time: new Date().toISOString(),
      args,
    };
    this.logger.error(args, message);
    this.logToStreams(50, rec);
  }

  public warn(message: string, args?: unknown) {
    const rec = {
      msg: message,
      level: 40,
      time: new Date().toISOString(),
      args,
    };
    this.logger.warn(args, message);
    this.logToStreams(40, rec);
  }

  public child(bindings: Record<string, unknown> & { component: string }) {
    const newName = `${this.name}:${bindings.component}`;
    // Streams are NOT inherited, and that is a defect rather than a decision:
    // a component that takes `logger.child({ component })` silently drops every
    // record from any stream attached to its parent. Callers work around it by
    // re-attaching to each child by hand (see `createCapturedErrorLogger` in
    // @inkibra/streams-api's client test), and inheriting here would double-deliver
    // to those callers because the child would then carry two copies of the
    // same sink. Fixing this means removing those workarounds in the same
    // change; @inkibra/streams-api is currently a protected boundary.
    return new Logger(
      newName,
      this.logger.child({ ...bindings, name: newName }),
    );
  }
}

export function init(service: string) {
  const logger = Logger.createLogger(
    service,
    {
      serializers: Logger.stdSerializers,
    },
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
  return logger;
}

export default init;
