import { describe, expect, test } from 'bun:test';
import { Logger, type LogLevel, type LogLevelLiterals } from './index';

type CapturedRecord = {
  msg: string;
  level: number;
  time: string;
  args: unknown;
};

function captureStreamRecords(
  logger: Logger,
  level: LogLevelLiterals,
): CapturedRecord[] {
  const records: CapturedRecord[] = [];
  logger.addStream({
    level,
    type: 'test-capture',
    stream: {
      write: (rec: Object) => {
        if (
          !('msg' in rec) ||
          typeof rec.msg !== 'string' ||
          !('level' in rec) ||
          typeof rec.level !== 'number' ||
          !('time' in rec) ||
          typeof rec.time !== 'string'
        ) {
          throw new Error('Logger stream record has an invalid shape.');
        }
        records.push({
          msg: rec.msg,
          level: rec.level,
          time: rec.time,
          args: 'args' in rec ? rec.args : undefined,
        });
      },
    },
  });
  return records;
}

const levelPairs = [
  { name: 'trace', number: 10 },
  { name: 'debug', number: 20 },
  { name: 'info', number: 30 },
  { name: 'warn', number: 40 },
  { name: 'error', number: 50 },
  { name: 'fatal', number: 60 },
] as const satisfies readonly { name: LogLevelLiterals; number: LogLevel }[];

describe('Logger stream contracts', () => {
  test("an 'info' stream receives info and more severe records, but not trace or debug", () => {
    const logger = Logger.createLogger('threshold-info-test', {}, 'fatal');
    const records = captureStreamRecords(logger, 'info');

    logger.trace('trace');
    logger.debug('debug');
    logger.info('info');
    logger.warn('warn');
    logger.error('error');
    logger.fatal('fatal');

    expect(records.map(({ msg, level }) => ({ msg, level }))).toEqual([
      { msg: 'info', level: 30 },
      { msg: 'warn', level: 40 },
      { msg: 'error', level: 50 },
      { msg: 'fatal', level: 60 },
    ]);
  });

  test("'trace' and 'fatal' streams enforce the severity floor at both extremes", () => {
    const logger = Logger.createLogger('threshold-extremes-test', {}, 'fatal');
    const traceRecords = captureStreamRecords(logger, 'trace');
    const fatalRecords = captureStreamRecords(logger, 'fatal');

    logger.trace('trace');
    logger.debug('debug');
    logger.info('info');
    logger.warn('warn');
    logger.error('error');
    logger.fatal('fatal');

    expect(traceRecords.map(({ msg, level }) => ({ msg, level }))).toEqual([
      { msg: 'trace', level: 10 },
      { msg: 'debug', level: 20 },
      { msg: 'info', level: 30 },
      { msg: 'warn', level: 40 },
      { msg: 'error', level: 50 },
      { msg: 'fatal', level: 60 },
    ]);
    expect(fatalRecords.map(({ msg, level }) => ({ msg, level }))).toEqual([
      { msg: 'fatal', level: 60 },
    ]);
  });

  test('multiple streams at different thresholds each receive the correct subset', () => {
    const logger = Logger.createLogger('threshold-multiple-test', {}, 'fatal');
    const debugRecords = captureStreamRecords(logger, 'debug');
    const errorRecords = captureStreamRecords(logger, 'error');

    logger.trace('trace');
    logger.debug('debug');
    logger.info('info');
    logger.warn('warn');
    logger.error('error');
    logger.fatal('fatal');

    expect(debugRecords.map(({ msg, level }) => ({ msg, level }))).toEqual([
      { msg: 'debug', level: 20 },
      { msg: 'info', level: 30 },
      { msg: 'warn', level: 40 },
      { msg: 'error', level: 50 },
      { msg: 'fatal', level: 60 },
    ]);
    expect(errorRecords.map(({ msg, level }) => ({ msg, level }))).toEqual([
      { msg: 'error', level: 50 },
      { msg: 'fatal', level: 60 },
    ]);
  });

  test('stream records preserve message, numeric level, timestamp, and structured args', () => {
    const logger = Logger.createLogger('record-shape-test', {}, 'fatal');
    const records = captureStreamRecords(logger, 'info');
    const args = {
      requestId: 'request-123',
      user: { id: 'user-456', roles: ['admin', 'support'] },
    };

    logger.info('structured log', args);

    expect(records).toHaveLength(1);
    const [record] = records;
    if (!record) throw new Error('Expected one captured logger record.');
    expect(record.msg).toBe('structured log');
    expect(record.level).toBe(30);
    expect(typeof record.time).toBe('string');
    expect(new Date(record.time).toISOString()).toBe(record.time);
    expect(record.args).toEqual(args);
  });

  test('child loggers do not inherit the parent logger stream', () => {
    const parent = Logger.createLogger('child-stream-test', {}, 'fatal');
    const parentRecords = captureStreamRecords(parent, 'info');
    // Deliberate: inheriting streams double-delivers to a parent subscriber and
    // broke a protected @inkibra/streams test.
    const child = parent.child({ component: 'child' });

    child.error('child error');

    expect(parentRecords).toEqual([]);
  });

  test('levelFromName and nameFromLevel are exact inverses for every level', () => {
    for (const { name, number } of levelPairs) {
      expect(Logger.levelFromName[name]).toBe(number);
      expect(Logger.nameFromLevel[number]).toBe(name);
      expect(Logger.nameFromLevel[Logger.levelFromName[name]]).toBe(name);
    }
  });
});
