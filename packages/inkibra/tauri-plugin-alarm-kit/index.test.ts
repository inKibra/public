import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import type { AlarmSpec } from './alarm-spec';

const invocations: Array<{ command: string; args: unknown }> = [];
const responses: unknown[] = [];
const rejections: unknown[] = [];

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());

beforeEach(() => {
  mockIPC(async (command, args) => {
    invocations.push({ command, args });
    const rejection = rejections.shift();
    if (rejection !== undefined) throw rejection;
    if (responses.length === 0) throw new Error(`No response for ${command}`);
    return responses.shift();
  });
});

afterEach(() => {
  clearMocks();
  invocations.length = 0;
  responses.length = 0;
  rejections.length = 0;
});

const api = () => import('./index');

const alertSpec: AlarmSpec = {
  id: '6f9619ff-8b86-4d01-b42d-00cf4fc964ff',
  kind: 'alert',
  title: 'Leg day',
  stopLabel: 'Stop',
  schedule: { type: 'relative', hour: 6, minute: 30, weekdays: ['monday'] },
};

test('scheduleAlarm sends the validated spec with its fingerprint', async () => {
  const { scheduleAlarm, alarmSpecFingerprint } = await api();
  responses.push({ status: 'ok', id: alertSpec.id });

  const result = await scheduleAlarm(alertSpec);

  expect(result._unsafeUnwrap()).toBe(alertSpec.id);
  expect(invocations).toEqual([
    {
      command: 'plugin:alarm-kit|schedule_alarm',
      args: {
        payload: {
          spec: alertSpec,
          fingerprint: alarmSpecFingerprint(alertSpec),
        },
      },
    },
  ]);
});

test('scheduleAlarm rejects an invalid spec without invoking native code', async () => {
  const { scheduleAlarm } = await api();

  const uppercase = await scheduleAlarm({
    ...alertSpec,
    id: alertSpec.id.toUpperCase(),
  });
  const badHour = await scheduleAlarm({
    ...alertSpec,
    schedule: { type: 'relative', hour: 24, minute: 0, weekdays: [] },
  });

  expect(uppercase._unsafeUnwrapErr().code).toBe('invalidSpec');
  expect(badHour._unsafeUnwrapErr().code).toBe('invalidSpec');
  expect(invocations).toEqual([]);
});

test('native failures map to package-owned errors without native messages', async () => {
  const { cancelAlarm, listAlarms, requestAuthorization } = await api();
  responses.push(
    {
      status: 'error',
      error: {
        code: 'unknownId',
        id: alertSpec.id,
        message: 'raw native text',
      },
    },
    {
      status: 'error',
      error: { code: 'unsupportedOs', minimumIosVersion: '26.0' },
    },
  );

  const cancelled = await cancelAlarm(alertSpec.id);
  const listed = await listAlarms();

  expect(cancelled._unsafeUnwrapErr()).toEqual({
    code: 'unknownId',
    message: 'The requested alarm was not found.',
    data: { id: alertSpec.id },
  });
  expect(listed._unsafeUnwrapErr()).toEqual({
    code: 'unsupportedOs',
    message: 'AlarmKit requires iOS 26.0 or newer.',
    data: { minimumIosVersion: '26.0' },
  });

  rejections.push('plugin invoke failed');
  const requested = await requestAuthorization();
  expect(requested._unsafeUnwrapErr().code).toBe('nativeFailure');
});

test('malformed or mismatched native responses are invalidResponse', async () => {
  const { getAuthorizationStatus, scheduleAlarm, listAlarms } = await api();
  responses.push(
    { status: 'ok', authorization: 'maybe' },
    { status: 'ok', id: '00000000-0000-4000-8000-000000000000' },
    { status: 'ok', alarms: [{ id: alertSpec.id, state: 'ringing' }] },
  );

  expect((await getAuthorizationStatus())._unsafeUnwrapErr().code).toBe(
    'invalidResponse',
  );
  expect((await scheduleAlarm(alertSpec))._unsafeUnwrapErr().code).toBe(
    'invalidResponse',
  );
  expect((await listAlarms())._unsafeUnwrapErr().code).toBe('invalidResponse');
});

test('listAlarms and getAuthorizationStatus return the validated values', async () => {
  const { getAuthorizationStatus, listAlarms } = await api();
  responses.push(
    { status: 'ok', authorization: 'authorized' },
    {
      status: 'ok',
      alarms: [
        { id: alertSpec.id, state: 'scheduled', fingerprint: 'fp' },
        { id: '00000000-0000-4000-8000-000000000000', state: 'alerting' },
      ],
    },
  );

  expect((await getAuthorizationStatus())._unsafeUnwrap()).toBe('authorized');
  expect((await listAlarms())._unsafeUnwrap()).toEqual([
    { id: alertSpec.id, state: 'scheduled', fingerprint: 'fp' },
    { id: '00000000-0000-4000-8000-000000000000', state: 'alerting' },
  ]);
});

test('fingerprints ignore key order, absent fields and weekday order', async () => {
  const { alarmSpecFingerprint } = await api();
  const reordered: AlarmSpec = {
    schedule: {
      weekdays: ['friday', 'monday'],
      minute: 30,
      hour: 6,
      type: 'relative',
    },
    stopLabel: 'Stop',
    title: 'Leg day',
    kind: 'alert',
    id: alertSpec.id,
    snooze: undefined,
  };
  const sorted: AlarmSpec = {
    ...alertSpec,
    schedule: {
      type: 'relative',
      hour: 6,
      minute: 30,
      weekdays: ['monday', 'friday'],
    },
  };
  expect(alarmSpecFingerprint(reordered)).toBe(alarmSpecFingerprint(sorted));
  expect(alarmSpecFingerprint(sorted)).not.toBe(
    alarmSpecFingerprint(alertSpec),
  );
});

test('a new Live Activity presentation changes the fingerprint', async () => {
  const { alarmSpecFingerprint } = await api();
  const designed: AlarmSpec = {
    ...alertSpec,
    presentation: '{"countdown":"a"}',
  };
  const redesigned: AlarmSpec = {
    ...alertSpec,
    presentation: '{"countdown":"b"}',
  };
  expect(alarmSpecFingerprint(designed)).not.toBe(
    alarmSpecFingerprint(alertSpec),
  );
  expect(alarmSpecFingerprint(designed)).not.toBe(
    alarmSpecFingerprint(redesigned),
  );
});
