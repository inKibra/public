import { afterAll, afterEach, beforeAll, expect, test } from 'bun:test';
import { GlobalRegistrator } from '@happy-dom/global-registrator';
import { capturePhotoWeb, pickAssetsWeb } from './web';

beforeAll(() => {
  GlobalRegistrator.register();
});

afterEach(() => {
  document.body.replaceChildren();
});

afterAll(() => {
  GlobalRegistrator.unregister();
});

function installPicker(
  files: readonly File[] | null,
  failure?: Error,
): () => void {
  const original = HTMLInputElement.prototype.showPicker;
  Object.defineProperty(HTMLInputElement.prototype, 'showPicker', {
    configurable: true,
    value: () => {
      const input = document.querySelector('input[type="file"]');
      if (input === null) throw new Error('picker input was not created');
      if (failure !== undefined) throw failure;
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

test('capture maps video metadata and removes its hidden input after change', async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = () => 'blob:test-capture';
  const originalVideoSource = Object.getOwnPropertyDescriptor(
    HTMLVideoElement.prototype,
    'src',
  );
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
        value: 1.25,
      });
      this.dispatchEvent(new Event('loadedmetadata'));
    },
  });
  const restorePicker = installPicker([
    new File(['video-bytes'], 'capture.mp4', {
      type: 'video/mp4',
      lastModified: Date.parse('2026-08-08T12:34:56.000Z'),
    }),
  ]);

  try {
    const asset = await capturePhotoWeb({ mediaKinds: ['video'] });

    expect(asset).not.toBeNull();
    expect(asset?.uri).toBe('blob:test-capture');
    expect(asset?.mediaKind).toBe('video');
    expect(asset?.mimeType).toBe('video/mp4');
    expect(asset?.width).toBe(640);
    expect(asset?.height).toBe(480);
    expect(asset?.durationMs).toBe(1250);
    expect(asset?.byteSize).toBe(11);
    expect(asset?.capturedAt).toBe('2026-08-08T12:34:56.000Z');
    expect(document.querySelectorAll('input')).toHaveLength(0);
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

test('capture cancel resolves null while picker cancel resolves an empty list and removes inputs', async () => {
  const restorePicker = installPicker(null);
  try {
    await expect(capturePhotoWeb({})).resolves.toBeNull();
    expect(document.querySelectorAll('input')).toHaveLength(0);

    await expect(pickAssetsWeb({})).resolves.toEqual([]);
    expect(document.querySelectorAll('input')).toHaveLength(0);
  } finally {
    restorePicker();
  }
});

test('picker errors reject distinctly and remove the hidden input', async () => {
  const restorePicker = installPicker(null, new Error('not a user gesture'));
  try {
    await expect(capturePhotoWeb({})).rejects.toThrow(
      'camera: the file picker must be opened from a user gesture',
    );
    expect(document.querySelectorAll('input')).toHaveLength(0);

    await expect(pickAssetsWeb({})).rejects.toThrow(
      'camera: the file picker must be opened from a user gesture',
    );
    expect(document.querySelectorAll('input')).toHaveLength(0);
  } finally {
    restorePicker();
  }
});

test('picker limit truncates videos without changing selection order', async () => {
  const originalCreateObjectURL = URL.createObjectURL;
  URL.createObjectURL = () => 'blob:test-picker';
  const originalVideoSource = Object.getOwnPropertyDescriptor(
    HTMLVideoElement.prototype,
    'src',
  );
  Object.defineProperty(HTMLVideoElement.prototype, 'src', {
    configurable: true,
    set(this: HTMLVideoElement) {
      Object.defineProperty(this, 'videoWidth', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(this, 'videoHeight', {
        configurable: true,
        value: 1,
      });
      Object.defineProperty(this, 'duration', {
        configurable: true,
        value: 1,
      });
      this.dispatchEvent(new Event('loadedmetadata'));
    },
  });
  const files = [
    new File(['first'], 'first.mp4', { type: 'video/mp4', lastModified: 1 }),
    new File(['second'], 'second.mp4', { type: 'video/mp4', lastModified: 2 }),
    new File(['third'], 'third.mp4', { type: 'video/mp4', lastModified: 3 }),
  ];
  const restorePicker = installPicker(files);

  try {
    const assets = await pickAssetsWeb({ limit: 2, mediaKinds: ['video'] });

    expect(assets.map(({ capturedAt }) => capturedAt)).toEqual([
      '1970-01-01T00:00:00.001Z',
      '1970-01-01T00:00:00.002Z',
    ]);
    expect(assets.map(({ uri }) => uri)).toEqual([
      'blob:test-picker',
      'blob:test-picker',
    ]);
    expect(assets.map(({ durationMs }) => durationMs)).toEqual([1000, 1000]);
    expect(document.querySelectorAll('input')).toHaveLength(0);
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
