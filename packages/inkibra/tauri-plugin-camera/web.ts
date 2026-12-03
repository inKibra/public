/**
 * The browser backend.
 *
 * The plugin wraps UIKit and PhotoKit, so off iOS there is no native camera to
 * call. Rather than the blanket error `unsupported.rs` returns, these two
 * commands run against the browser's own capture and picker surfaces, so a
 * consumer never has to ask what platform it is on.
 *
 * ## Cancellation, which is the whole difficulty
 * `<input type="file">` historically gave no signal when a user dismissed the
 * picker — the element simply never fired `change`, which is indistinguishable
 * from a user who is still deciding. That is precisely the ambiguity
 * `unsupported.rs:14-18` refused to ship. The modern `cancel` event closes it:
 * dismissal fires `cancel`, selection fires `change`, and exactly one of them
 * arrives. Both contracts are then honest —
 * `capturePhoto` resolves `null`, `pickAssets` resolves `[]`, and neither is
 * confusable with a failure, which rejects.
 *
 * **This requires a browser that fires `cancel` on a file input** — Chrome 113,
 * Firefox 109, Safari 16.4, all 2023. Below that a dismissal produces no event
 * and the returned promise stays pending until the caller gives up.
 *
 * That is not feature-detectable. `'oncancel' in HTMLElement.prototype` is true
 * far earlier, because the IDL attribute was added for `<dialog>`, so a probe
 * would report support in browsers that never fire it — a false assurance,
 * which is worse than a documented limit. The alternatives are worse still: a
 * timeout would report a cancel the user never made, and the window-focus
 * heuristic fires on any tab switch. A pending promise is at least not a lie,
 * and the caller can abandon it.
 *
 * ## What `uri` means here
 * A browser cannot write to the app's temporary directory, so `uri` is an
 * object URL rather than a `file://` path. It is still a URI the app can read
 * — `fetch`, `<img>` and `FormData` all accept it — which is everything a
 * consumer does with it. The caller owns revoking it; see `TempAsset.uri`.
 */
import type {
  CapturePhotoOptions,
  MediaKind,
  PermissionStatus,
  PickAssetsOptions,
  TempAsset,
} from './index';

/** Generous: this only has to outlast decoding bytes already in memory. */
const PROBE_TIMEOUT_MS = 10_000;

/** Matches the iOS writer's quality so the two backends produce like sizes. */
const JPEG_QUALITY = 0.9;

/** Long enough for the browser to have started reading the blob. */
const REVOKE_AFTER_DOWNLOAD_MS = 60_000;

const ACCEPT: Record<MediaKind, string> = {
  image: 'image/*',
  video: 'video/*',
};

const acceptFor = (kinds: readonly MediaKind[] | undefined): string =>
  (kinds && kinds.length > 0 ? kinds : (['image'] as const))
    .map((kind) => ACCEPT[kind])
    .join(',');

/**
 * Resolve to the chosen files, or `null` when the user dismissed the picker.
 *
 * `null` and `[]` are different answers and the difference is load-bearing:
 * dismissal is `null` here, and each command maps it to its own contract.
 */
const openPicker = (options: {
  accept: string;
  multiple: boolean;
  capture: boolean;
}): Promise<readonly File[] | null> => {
  const { promise, resolve, reject } = Promise.withResolvers<
    readonly File[] | null
  >();
  const input = document.createElement('input');
  input.type = 'file';
  input.accept = options.accept;
  input.multiple = options.multiple;
  // Asks a mobile browser for the camera rather than the gallery. Desktop
  // browsers ignore it, which is why capturePhoto still works there.
  //
  // setAttribute, NOT `input.capture = ...`. lib.dom declares a `capture`
  // property so the assignment typechecks, but it is not on
  // HTMLInputElement.prototype at runtime — the assignment silently creates a
  // plain expando, the attribute is never set, and the camera hint is lost
  // with nothing to show for it. Verified in-browser before fixing.
  if (options.capture) input.setAttribute('capture', 'environment');
  input.style.display = 'none';

  let settled = false;
  const finish = (result: readonly File[] | null) => {
    if (settled) return;
    settled = true;
    input.remove();
    resolve(result);
  };

  input.addEventListener('change', () => finish([...(input.files ?? [])]));
  // The event that makes cancellation observable at all.
  input.addEventListener('cancel', () => finish(null));

  document.body.appendChild(input);
  try {
    input.showPicker();
  } catch (cause) {
    // showPicker throws when it was not called from a user gesture, and
    // click() would silently do nothing in that case. A consumer needs to know
    // it wired the call up wrong rather than see a phantom cancel.
    settled = true;
    input.remove();
    reject(
      new Error('camera: the file picker must be opened from a user gesture', {
        cause,
      }),
    );
  }
  return promise;
};

/** Natural pixel dimensions and duration, for video only. */
const probeVideo = (
  file: File,
  url: string,
): Promise<{ width: number; height: number; durationMs: number }> => {
  const { promise, resolve, reject } = Promise.withResolvers<{
    width: number;
    height: number;
    durationMs: number;
  }>();
  // A decoder that fires neither `loadedmetadata` nor `error` — a truncated
  // container is the usual way — would leave this pending forever and take the
  // whole capture with it. The bytes are already in memory, so anything this
  // slow is broken rather than loading.
  const stall = setTimeout(
    () =>
      reject(new Error(`camera: timed out reading metadata for ${file.name}`)),
    PROBE_TIMEOUT_MS,
  );
  void promise.catch(() => undefined).finally(() => clearTimeout(stall));

  const video = document.createElement('video');
  video.preload = 'metadata';
  video.addEventListener('loadedmetadata', () =>
    resolve({
      width: video.videoWidth,
      height: video.videoHeight,
      durationMs: Math.round(video.duration * 1000),
    }),
  );
  video.addEventListener('error', () =>
    reject(new Error(`camera: could not read video metadata for ${file.name}`)),
  );
  video.src = url;
  return promise;
};

/**
 * Re-encode a chosen image as JPEG.
 *
 * The iOS backend already guarantees this — it transcodes because the routes
 * these get uploaded to reject HEIC — and without doing the same here the
 * guarantee would hold on one platform and not the other. Safari on an iPhone
 * hands out HEIC from the library, so the browser path is exactly where the
 * rejected format comes from.
 *
 * `imageOrientation: 'from-image'` matters: a canvas drops EXIF, so a photo
 * taken in portrait would come back rotated without it. The bitmap is baked
 * upright and the stored dimensions describe what you actually see.
 */
const transcodeToJpeg = async (
  file: File,
): Promise<{ blob: Blob; width: number; height: number }> => {
  const bitmap = await createImageBitmap(file, {
    imageOrientation: 'from-image',
  });
  try {
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext('2d');
    if (context === null)
      throw new Error(`camera: no 2d context to transcode ${file.name}`);
    context.drawImage(bitmap, 0, 0);

    const { promise, resolve, reject } = Promise.withResolvers<Blob>();
    canvas.toBlob(
      (blob) =>
        blob === null
          ? reject(new Error(`camera: could not encode ${file.name} as JPEG`))
          : resolve(blob),
      'image/jpeg',
      JPEG_QUALITY,
    );
    return { blob: await promise, width: bitmap.width, height: bitmap.height };
  } finally {
    bitmap.close();
  }
};

const toTempAsset = async (file: File): Promise<TempAsset> => {
  if (file.type.startsWith('video/')) {
    // Video keeps its original container on both backends, so there is
    // nothing to normalise and no in-page transcoder worth having.
    const uri = URL.createObjectURL(file);
    try {
      const { width, height, durationMs } = await probeVideo(file, uri);
      return {
        uri,
        mediaKind: 'video',
        mimeType: file.type,
        width,
        height,
        byteSize: file.size,
        capturedAt: new Date(file.lastModified).toISOString(),
        durationMs,
      };
    } catch (error) {
      URL.revokeObjectURL(uri);
      throw error;
    }
  }

  const { blob, width, height } = await transcodeToJpeg(file);
  return {
    uri: URL.createObjectURL(blob),
    mediaKind: 'image',
    // The transcode is what makes this true rather than a hope.
    mimeType: 'image/jpeg',
    width,
    height,
    // The re-encoded size, not the original: this is the file a consumer
    // uploads, so reporting the source size would misstate what it is holding.
    byteSize: blob.size,
    capturedAt: new Date(file.lastModified).toISOString(),
  };
};

export const capturePhotoWeb = async (
  options: CapturePhotoOptions,
): Promise<TempAsset | null> => {
  const files = await openPicker({
    accept: acceptFor(options.mediaKinds),
    multiple: false,
    capture: true,
  });
  if (files === null) return null;
  const file = files[0];
  // `change` with an empty FileList is a real, user-reachable state: it is
  // what a browser fires when a selection is cleared rather than made. The
  // outcome is "no photo", which is what `null` means on this command — it is
  // not a failure, because nothing failed, and it is not an invented asset.
  //
  // This is deliberately NOT a catch-all for a malfunctioning picker. A picker
  // that breaks throws from showPicker or never fires, and both of those
  // reject rather than land here.
  if (file === undefined) return null;
  return toTempAsset(file);
};

export const pickAssetsWeb = async (
  options: PickAssetsOptions,
): Promise<TempAsset[]> => {
  const limit = options.limit ?? 0;
  const files = await openPicker({
    accept: acceptFor(options.mediaKinds),
    multiple: limit !== 1,
    capture: false,
  });
  // Dismissal is `[]` here — the plugin's documented contract for this
  // command, and deliberately NOT the `null` capturePhoto uses.
  if (files === null) return [];
  const selected = limit > 0 ? files.slice(0, limit) : files;
  // allSettled, not all: with `all` a single rejection abandons the assets
  // that already succeeded, and their object URLs stay pinned for the life of
  // the document because nobody is left holding them to revoke.
  const settled = await Promise.allSettled(selected.map(toTempAsset));
  const failure = settled.find((r) => r.status === 'rejected');
  if (failure !== undefined) {
    for (const result of settled) {
      if (result.status === 'fulfilled') URL.revokeObjectURL(result.value.uri);
    }
    throw failure.reason;
  }
  return settled.map((r) => (r as PromiseFulfilledResult<TempAsset>).value);
};

/**
 * Authorization on the web, which is a shorter story than on iOS.
 *
 * `<input type="file">` needs no permission of any kind. It is gated by a user
 * gesture, and if the browser or OS wants camera consent it asks for it
 * itself, outside our reach and without telling us. So there is nothing to
 * check and nothing we could prompt for.
 *
 * Reporting `granted` rather than throwing is the honest answer to "may I
 * capture" — the answer is yes, and nothing here can refuse. Throwing was
 * actively harmful: the README teaches gating the camera button on this, so a
 * consumer following the docs disabled a capture that works.
 *
 * `photoLibraryAdd` is `granted` for the same reason: `saveToPhotos`
 * downloads, and a download needs no permission either.
 *
 * This would stop being true if the capture surface ever became
 * `getUserMedia`, which does require camera permission and can be queried
 * through the Permissions API. That is a different capture design, not a
 * different answer to this one.
 */
export const permissionsWeb = (): PermissionStatus => ({
  camera: 'granted',
  microphone: 'granted',
  photoLibraryAdd: 'granted',
});

/**
 * The web stand-in for writing into the photo library: hand the file to the
 * browser's download flow.
 *
 * There is no photo library to write to, and a download is where a browser
 * puts a file the user asked to keep. Like the iOS path this has no
 * "cancelled" outcome — we cannot observe what the browser does with it after
 * the click, so this resolves once the download has been started, not once it
 * has landed.
 */
export const saveToPhotosWeb = async (uri: string): Promise<void> => {
  const response = await fetch(uri);
  if (!response.ok) throw new Error(`camera: could not read ${uri} to save it`);
  const blob = await response.blob();
  const href = URL.createObjectURL(blob);
  try {
    const link = document.createElement('a');
    link.href = href;
    // A name the browser will accept; the extension follows the real type
    // rather than the URI, which for a blob: URI carries no extension at all.
    link.download = `capture-${Date.now()}.${blob.type === 'video/quicktime' ? 'mov' : blob.type === 'video/mp4' ? 'mp4' : 'jpg'}`;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
  } finally {
    // Revoked on a turn of the event loop rather than immediately: revoking
    // synchronously after click() can cancel the download in some browsers
    // before it has read the blob.
    setTimeout(() => URL.revokeObjectURL(href), REVOKE_AFTER_DOWNLOAD_MS);
  }
};
