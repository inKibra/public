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

beforeAll(() => GlobalRegistrator.register());
afterAll(() => GlobalRegistrator.unregister());
beforeEach(() => {
  mockIPC(async (command, args) => {
    capturedInvocations.push({ command, args });
    const response = responses.shift();
    if (response === undefined)
      throw new Error(`No mocked response for ${command}`);
    return response;
  });
});
afterEach(() => {
  clearMocks();
  capturedInvocations.length = 0;
  responses.length = 0;
});

const {
  canShareTo,
  handleTikTokRedirect,
  shareItems,
  shareToInstagramStories,
  shareToTikTok,
} = await import('./index');

test('sends every item kind under the payload envelope and returns the outcome', async () => {
  responses.push({
    status: 'completed',
    activityType: 'com.apple.UIKit.activity.Message',
  });
  const items = [
    { kind: 'text', text: 'Leg day done' },
    { kind: 'url', url: 'https://tonetempo.com/tt/routines/1' },
    {
      kind: 'video',
      source: {
        type: 'remote',
        url: 'https://c.inkibra.com/recap.mp4',
        fileName: 'recap.mp4',
      },
      mimeType: 'video/mp4',
    },
    {
      kind: 'rich',
      title: 'Morning run',
      url: 'https://tonetempo.com/tt/u/1',
      image: {
        source: { type: 'file', uri: 'file:///tmp/og.jpg' },
        mimeType: 'image/jpeg',
      },
    },
  ] as const;

  const outcome = await shareItems(items);

  expect(outcome).toEqual({
    status: 'completed',
    activityType: 'com.apple.UIKit.activity.Message',
  });
  expect(capturedInvocations).toEqual([
    { command: 'plugin:sharing|share_items', args: { payload: { items } } },
  ]);
});

test('a dismissed share sheet is an outcome, not a failure', async () => {
  responses.push({ status: 'cancelled' });
  expect(await shareItems([{ kind: 'text', text: 'x' }])).toEqual({
    status: 'cancelled',
  });
});

test('destination availability unwraps to a boolean', async () => {
  responses.push({ available: true }, { available: false });
  expect(await canShareTo('instagram-stories')).toBe(true);
  expect(await canShareTo('tiktok')).toBe(false);
  expect(capturedInvocations.map((call) => call.args)).toEqual([
    { payload: { destination: 'instagram-stories' } },
    { payload: { destination: 'tiktok' } },
  ]);
});

test('stories and TikTok shares pass their request through unchanged', async () => {
  responses.push(null, { status: 'failed', errorCode: -4 });
  const stories = {
    appId: '1234567890',
    background: {
      kind: 'video',
      source: { type: 'file', uri: 'file:///tmp/recap.mp4' },
      mimeType: 'video/mp4',
    },
    contentUrl: 'https://tonetempo.com/tt/r/1',
  } as const;
  await shareToInstagramStories(stories);
  const tiktok = {
    redirectUri: 'https://tonetempo.com/tt/share/tiktok',
    media: {
      kind: 'video',
      items: [
        {
          source: { type: 'file', uri: 'file:///tmp/recap.mp4' },
          mimeType: 'video/mp4',
        },
      ],
    },
  } as const;
  expect(await shareToTikTok(tiktok)).toEqual({
    status: 'failed',
    errorCode: -4,
  });
  expect(capturedInvocations).toEqual([
    {
      command: 'plugin:sharing|share_to_instagram_stories',
      args: { payload: stories },
    },
    { command: 'plugin:sharing|share_to_tiktok', args: { payload: tiktok } },
  ]);
});

test('redirect handling reports whether TikTok claimed the URL', async () => {
  responses.push({ handled: true });
  expect(
    await handleTikTokRedirect('https://tonetempo.com/tt/share/tiktok?code=1'),
  ).toBe(true);
});
