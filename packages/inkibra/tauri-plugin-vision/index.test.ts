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

const capturedInvocations: Array<{
  readonly command: string;
  readonly args: unknown;
}> = [];
const responses: unknown[] = [];
const failures: unknown[] = [];

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => {
  mockIPC(async (command, args) => {
    capturedInvocations.push({ command, args });
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    const response = responses.shift();
    if (response === undefined)
      throw new Error(`No mocked response for ${command}`);
    return response;
  });
});

const { segmentSubject } = await import('./index');

afterEach(() => {
  clearMocks();
  capturedInvocations.length = 0;
  responses.length = 0;
  failures.length = 0;
});

test('sends the source uri under the payload envelope the plugin expects', async () => {
  responses.push({ kind: 'noSubject' });

  await segmentSubject('file:///tmp/a.jpg');

  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:vision|segment_subject',
      args: {
        payload: { sourceUri: 'file:///tmp/a.jpg', minimumCoverage: undefined },
      },
    },
  ]);
});

test('forwards an explicit coverage floor, including zero', async () => {
  responses.push({ kind: 'noSubject' });

  // Zero is the interesting value: it means "accept anything Vision finds",
  // and a truthiness check would silently drop it back to the default.
  await segmentSubject('file:///tmp/a.jpg', { minimumCoverage: 0 });

  expect(capturedInvocations[0]?.args).toEqual({
    payload: { sourceUri: 'file:///tmp/a.jpg', minimumCoverage: 0 },
  });
});

test('surfaces a subject result with its cutout, box, and matte geometry intact', async () => {
  const rowCoverage = Array.from({ length: 48 }, (_, i) => i / 47);
  responses.push({
    kind: 'subject',
    cutoutUri: 'file:///tmp/subject-1.png',
    subjectBox: { x0: 0.139, y0: 0.099, x1: 0.743, y1: 0.884 },
    sourceWidth: 1290,
    sourceHeight: 1935,
    rowCoverage,
  });

  const result = await segmentSubject('file:///tmp/a.jpg');

  expect(result).toEqual({
    kind: 'subject',
    cutoutUri: 'file:///tmp/subject-1.png',
    subjectBox: { x0: 0.139, y0: 0.099, x1: 0.743, y1: 0.884 },
    sourceWidth: 1290,
    sourceHeight: 1935,
    rowCoverage,
  });
  expect(result.kind === 'subject' && result.rowCoverage.length).toBe(48);
});

test('no-subject resolves rather than rejecting', async () => {
  // The distinction the whole API rests on: a photo with nobody in it is an
  // ordinary answer, and only a real fault rejects.
  responses.push({ kind: 'noSubject' });

  await expect(segmentSubject('file:///tmp/empty.jpg')).resolves.toEqual({
    kind: 'noSubject',
  });
});

test('a native failure rejects instead of being read as an empty photo', async () => {
  // The other half of the distinction: an unreadable file must not arrive as
  // `noSubject`, or a caller silently skips every photo it failed to open.
  failures.push(new Error('unreadableImage'));

  await expect(segmentSubject('file:///tmp/missing.jpg')).rejects.toThrow(
    'unreadableImage',
  );
});
