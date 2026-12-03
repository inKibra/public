import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
} from 'bun:test';
import { clearMocks, mockIPC } from '@tauri-apps/api/mocks';
import { GlobalRegistrator } from '@happy-dom/global-registrator';

const capturedInvocations: Array<{
  readonly command: string;
  readonly args: unknown;
}> = [];
const capturedPermissionChecks: string[] = [];
const responses: unknown[] = [];
const nativeBackendResponses: boolean[] = [];
const failures: unknown[] = [];
let tauriRuntime = true;

beforeEach(() => {
  mockIPC(async (command, args) => {
    if (command === 'plugin:camera|check_permissions') {
      capturedPermissionChecks.push('camera');
      const response = responses.shift();
      if (response === undefined)
        throw new Error(`No permission response for ${command}`);
      return response;
    }
    capturedInvocations.push({ command, args });
    if (command === 'plugin:camera|has_native_backend') {
      const response = nativeBackendResponses.shift();
      if (response === undefined)
        throw new Error(`No backend response for ${command}`);
      return response;
    }
    const failure = failures.shift();
    if (failure !== undefined) throw failure;
    const response = responses.shift();
    if (response === undefined) throw new Error(`No response for ${command}`);
    return response;
  });
});

function resetInvokeHarness() {
  capturedInvocations.length = 0;
  capturedPermissionChecks.length = 0;
  responses.length = 0;
  nativeBackendResponses.length = 0;
  failures.length = 0;
  tauriRuntime = true;
}

afterEach(() => {
  clearMocks();
  resetInvokeHarness();
});

const originalIsTauri = Object.getOwnPropertyDescriptor(globalThis, 'isTauri');

beforeAll(() => {
  GlobalRegistrator.register();
  Object.defineProperty(globalThis, 'isTauri', {
    configurable: true,
    get: () => tauriRuntime,
  });
});

afterAll(() => {
  GlobalRegistrator.unregister();
  if (originalIsTauri)
    Object.defineProperty(globalThis, 'isTauri', originalIsTauri);
  else Reflect.deleteProperty(globalThis, 'isTauri');
});

async function loadPluginApi() {
  return await import('./index');
}

function installPicker(files: readonly File[] | null): () => void {
  const original = HTMLInputElement.prototype.showPicker;
  Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
    configurable: true,
    value: () => {
      const input = document.querySelector('input[type="file"]');
      if (input === null) throw new Error('picker input was not created');
      if (files === null) {
        input.dispatchEvent(new Event('cancel'));
        return;
      }
      Object.defineProperty(input, 'files', {
        configurable: true,
        value: files,
      });
      input.dispatchEvent(new Event('change'));
    },
  });
  return () => {
    Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
      configurable: true,
      value: original,
    });
  };
}

test('no Tauri runtime uses the web backend without asking the plugin', async () => {
  const api = await loadPluginApi();
  tauriRuntime = false;

  await expect(api.capturePhoto()).rejects.toThrow();
  await expect(api.pickAssets()).rejects.toThrow();

  expect(capturedInvocations).toEqual([]);
});

test('desktop Tauri uses the web backend when the plugin reports no native backend', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(false, false);

  await expect(api.capturePhoto()).rejects.toThrow();
  await expect(api.pickAssets()).rejects.toThrow();

  expect(capturedInvocations).toEqual([
    { command: 'plugin:camera|has_native_backend', args: {} },
    { command: 'plugin:camera|has_native_backend', args: {} },
  ]);
});

test('web routing preserves distinct cancellation results through exported functions', async () => {
  const api = await loadPluginApi();
  tauriRuntime = false;
  const restorePicker = installPicker(null);

  try {
    await expect(api.capturePhoto()).resolves.toBeNull();
    await expect(api.pickAssets()).resolves.toEqual([]);
    expect(capturedInvocations).toEqual([]);
  } finally {
    restorePicker();
  }
});

test('web routing preserves capture and picker video result shapes through exported functions', async () => {
  const api = await loadPluginApi();
  tauriRuntime = false;
  const restorePicker = installPicker([
    new File(['video-bytes'], 'video.mp4', {
      type: 'video/mp4',
      lastModified: Date.parse('2026-08-08T12:34:56.000Z'),
    }),
  ]);
  const originalCreateObjectURL = URL.createObjectURL;
  const originalVideoSource = Object.getOwnPropertyDescriptor(
    HTMLVideoElement.prototype,
    'src',
  );
  URL.createObjectURL = () => 'blob:exported-surface';
  Object.defineProperty(HTMLVideoElement.prototype, 'src', {
    configurable: true,
    set(this: HTMLVideoElement) {
      Object.defineProperty(this, 'videoWidth', {
        configurable: true,
        value: 640,
      });
      Object.defineProperty(this, 'videoHeight', {
        configurable: true,
        value: 480,
      });
      Object.defineProperty(this, 'duration', {
        configurable: true,
        value: 2.5,
      });
      this.dispatchEvent(new Event('loadedmetadata'));
    },
  });

  try {
    const captured = await api.capturePhoto();
    const picked = await api.pickAssets();

    expect(captured?.uri).toBe('blob:exported-surface');
    expect(captured?.mediaKind).toBe('video');
    expect(captured?.mimeType).toBe('video/mp4');
    expect(captured?.width).toBe(640);
    expect(captured?.height).toBe(480);
    expect(captured?.durationMs).toBe(2500);
    expect(picked).toHaveLength(1);
    expect(picked[0]?.uri).toBe('blob:exported-surface');
    expect(picked[0]?.mediaKind).toBe('video');
    expect(picked[0]?.durationMs).toBe(2500);
  } finally {
    restorePicker();
    URL.createObjectURL = originalCreateObjectURL;
    Object.defineProperty(
      HTMLVideoElement.prototype,
      'src',
      originalVideoSource ?? {
        configurable: true,
        writable: true,
        value: '',
      },
    );
  }
});

test('web permissions and save routing avoid native commands without a backend', async () => {
  const api = await loadPluginApi();
  tauriRuntime = true;
  nativeBackendResponses.push(false, false, false);

  await expect(api.checkPermissions()).resolves.toEqual({
    camera: 'granted',
    microphone: 'granted',
    photoLibraryAdd: 'granted',
  });
  await expect(api.requestPermissions(['camera'])).resolves.toEqual({
    camera: 'granted',
    microphone: 'granted',
    photoLibraryAdd: 'granted',
  });
  // The download success path is browser-only: happy-dom cannot fetch a blob:
  // URI. Whether this call resolves or rejects HERE is an artifact of that
  // environment, not our contract, so it is deliberately not asserted — doing
  // so would pin a happy-dom limitation and break the day happy-dom fixes it.
  // What IS ours, and is asserted below, is that it never reached iOS.
  await api.saveToPhotos('blob:browser-evidence').catch(() => undefined);

  expect(capturedInvocations).toEqual([
    { command: 'plugin:camera|has_native_backend', args: {} },
    { command: 'plugin:camera|has_native_backend', args: {} },
    { command: 'plugin:camera|has_native_backend', args: {} },
  ]);
  expect(capturedInvocations.map(({ command }) => command)).not.toContain(
    'plugin:camera|check_permissions',
  );
  expect(capturedInvocations.map(({ command }) => command)).not.toContain(
    'plugin:camera|request_permissions',
  );
  expect(capturedInvocations.map(({ command }) => command)).not.toContain(
    'plugin:camera|save_to_photos',
  );
});

test('cancellation resolves as null and an empty list instead of rejecting', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(true, true);
  responses.push({ asset: null }, { assets: [] });

  await expect(api.capturePhoto()).resolves.toBeNull();
  await expect(api.pickAssets()).resolves.toEqual([]);

  expect(capturedInvocations.map(({ command }) => command)).toEqual([
    'plugin:camera|has_native_backend',
    'plugin:camera|capture_photo',
    'plugin:camera|has_native_backend',
    'plugin:camera|pick_assets',
  ]);
});

test('iOS uses native commands when the plugin reports a native backend', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(true, true);
  responses.push({ asset: null }, { assets: [] });

  await api.capturePhoto({
    facing: 'front',
    allowsEditing: true,
    mediaKinds: ['image', 'video'],
    startIn: 'video',
    flashMode: 'auto',
    videoQuality: 'iframe1280x720',
    videoMaxDurationSeconds: 12,
  });
  await api.pickAssets({
    limit: 3,
    mediaKinds: ['video', 'image'],
    orderedSelection: true,
  });

  expect(capturedInvocations).toEqual([
    { command: 'plugin:camera|has_native_backend', args: {} },
    {
      command: 'plugin:camera|capture_photo',
      args: {
        payload: {
          facing: 'front',
          allowsEditing: true,
          mediaKinds: ['image', 'video'],
          startIn: 'video',
          flashMode: 'auto',
          videoQuality: 'iframe1280x720',
          videoMaxDurationSeconds: 12,
        },
      },
    },
    { command: 'plugin:camera|has_native_backend', args: {} },
    {
      command: 'plugin:camera|pick_assets',
      args: {
        payload: {
          limit: 3,
          mediaKinds: ['video', 'image'],
          orderedSelection: true,
        },
      },
    },
  ]);
});

test('pickAssets returns bridge assets unchanged, preserving selection order and absent image duration', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(true);
  const firstAsset = {
    uri: 'file:///tmp/first.jpg',
    mediaKind: 'image' as const,
    mimeType: 'image/jpeg',
    width: 4032,
    height: 3024,
    byteSize: 1234,
    capturedAt: '2026-08-06T12:00:00.000Z',
  };
  const secondAsset = {
    uri: 'file:///tmp/second.mp4',
    mediaKind: 'video' as const,
    mimeType: 'video/mp4',
    width: 1280,
    height: 720,
    byteSize: 5678,
    capturedAt: '2026-08-06T12:01:00.000Z',
    durationMs: 4000,
  };
  responses.push({ assets: [firstAsset, secondAsset] });

  const assets = await api.pickAssets();

  expect(assets).toEqual([firstAsset, secondAsset]);
  expect(Object.hasOwn(assets[0] ?? {}, 'durationMs')).toBe(false);
  expect(assets[1]?.durationMs).toBe(4000);
  expect(capturedInvocations.map(({ command }) => command)).toEqual([
    'plugin:camera|has_native_backend',
    'plugin:camera|pick_assets',
  ]);
});

test('checkPermissions checks the camera plugin by its exact owner name', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(true);
  responses.push({
    camera: 'granted',
    microphone: 'prompt',
    photoLibraryAdd: 'denied',
  });

  await api.checkPermissions();

  expect(capturedPermissionChecks).toEqual(['camera']);
});

test('requestPermissions uses the request command payload and preserves omitted permissions', async () => {
  const api = await loadPluginApi();
  nativeBackendResponses.push(true, true);
  responses.push({}, {});

  await api.requestPermissions(['camera', 'microphone']);
  await api.requestPermissions();

  expect(capturedInvocations).toEqual([
    { command: 'plugin:camera|has_native_backend', args: {} },
    {
      command: 'plugin:camera|request_permissions',
      args: { payload: { permissions: ['camera', 'microphone'] } },
    },
    { command: 'plugin:camera|has_native_backend', args: {} },
    {
      command: 'plugin:camera|request_permissions',
      args: { payload: { permissions: undefined } },
    },
  ]);
});
