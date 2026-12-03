import {
  checkPermissions as checkPluginPermissions,
  convertFileSrc,
  invoke,
  isTauri,
  type PermissionState,
} from '@tauri-apps/api/core';
import {
  capturePhotoWeb,
  permissionsWeb,
  pickAssetsWeb,
  saveToPhotosWeb,
} from './web.js';

export type { PermissionState };

/** A permission the plugin can check or request. */
export type CameraPermission = 'camera' | 'microphone' | 'photoLibraryAdd';

/**
 * Current authorization for everything the plugin can touch.
 *
 * `pickAssets` is absent on purpose: `PHPickerViewController` runs out of
 * process and needs no authorization at all.
 */
export type PermissionStatus = {
  /** Required by `capturePhoto`. */
  camera: PermissionState;
  /** Required by `capturePhoto` when recording video with audio. */
  microphone: PermissionState;
  /** Required to write an asset back to the user's library. */
  photoLibraryAdd: PermissionState;
};

export type CameraFacing = 'front' | 'back';

/** What the user is allowed to produce or choose. */
export type MediaKind = 'image' | 'video';

/** Flash behaviour. Ignored when the active camera has no flash. */
export type FlashMode = 'off' | 'auto' | 'on';

/** Recording quality, mapped onto `UIImagePickerController.QualityType`. */
export type VideoQuality =
  'low' | 'medium' | 'high' | 'vga640x480' | 'iframe960x540' | 'iframe1280x720';

/**
 * A media file written to the app's temporary directory.
 *
 * Images are always JPEG FROM THE iOS BACKEND: iOS captures HEIC by default
 * and the routes these are uploaded to reject it, so the transcode happens
 * before the URI crosses the bridge. Videos keep their original container and
 * report it in `mimeType`.
 *
 * The browser backend does no transcoding — it returns the file the user
 * chose. A consumer uploading to those same routes must therefore check
 * `mimeType` rather than trust it, which is a real gap for HEIC picked in a
 * browser and is carried into Phase 5.
 */
export type TempAsset = {
  /**
   * Where the bytes are, in the form the NATIVE side reads.
   *
   * `file://` on iOS, where the plugin writes into the app's temporary
   * directory. That is the form another native plugin wants — the subject
   * segmenter reads it directly — but a WKWebView page is not allowed to
   * `fetch` a `file://` URL. Guest code reading these bytes itself must go
   * through `toFetchableUri`, and the host app must grant this directory to
   * its `asset_protocol_scope`.
   *
   * In a browser it is an object URL (`blob:`), because a page cannot write
   * to that directory. That form IS directly fetchable, and stays alive until
   * revoked, so a consumer holding one past upload should call
   * `URL.revokeObjectURL`.
   */
  uri: string;
  mediaKind: MediaKind;
  /**
   * `image/jpeg`, `video/quicktime` or `video/mp4` from the iOS backend,
   * which transcodes. In a browser it is whatever the chosen file reports,
   * so a consumer that must have JPEG has to convert or reject rather than
   * assume — see the note on this type about images always being JPEG, which
   * is an iOS guarantee and not a universal one.
   */
  mimeType: string;
  /**
   * Pixel dimensions. For video this is the natural size with the preferred
   * transform applied, so a portrait recording reports portrait.
   */
  width: number;
  height: number;
  byteSize: number;
  /**
   * ISO-8601. When the asset was written, on iOS. In a browser it is the
   * chosen file's `lastModified`, which for a fresh capture is the same
   * moment and for a library pick is when that file was last written — not
   * when the person picked it.
   */
  capturedAt: string;
  /** Present for video only. */
  durationMs?: number;
};

export type CapturePhotoOptions = {
  /** Camera to open with. Defaults to the back camera. */
  facing?: CameraFacing;
  /** Present the system crop (image) or trim (video) step after capture. */
  allowsEditing?: boolean;
  /**
   * What the camera may capture. Defaults to `['image']`. Passing both lets the
   * user switch modes inside the system UI.
   */
  mediaKinds?: MediaKind[];
  /** Mode the camera opens in when `mediaKinds` allows both. */
  startIn?: MediaKind;
  flashMode?: FlashMode;
  videoQuality?: VideoQuality;
  /** Hard cap on recording length, enforced by the system UI. */
  videoMaxDurationSeconds?: number;
};

export type PickAssetsOptions = {
  /** Maximum selectable assets. Omit or pass `0` for the system limit. */
  limit?: number;
  /** What the picker will show. Defaults to `['image']`. */
  mediaKinds?: MediaKind[];
  /**
   * Return assets in the order the user tapped them, and show selection numbers
   * instead of checkmarks. Requires iOS 15; ignored below it.
   */
  orderedSelection?: boolean;
};

type CapturePhotoResponse = {
  asset: TempAsset | null;
};

type PickAssetsResponse = {
  assets: TempAsset[];
};

/**
 * Is there a native camera on this platform?
 *
 * The plugin answers for itself — `true` from the iOS backend, `false` from
 * every other target. Deliberately NOT `isTauri()`: that asks whether a Tauri
 * runtime exists, which is true on desktop Tauri as well, and routing on it
 * sent desktop straight to the blanket error this phase exists to remove.
 * "Is there a native backend" is the question that actually decides which
 * implementation can serve the call.
 *
 * Outside Tauri entirely there is no plugin to ask, so `invoke` throwing means
 * no native backend — the only case where absence is inferred rather than
 * reported, and it cannot mask an iOS fault because on iOS the command exists.
 */
async function hasNativeBackend(): Promise<boolean> {
  if (!isTauri()) return false;
  return invoke<boolean>('plugin:camera|has_native_backend');
}

/**
 * Presents the system camera UI.
 *
 * Resolves to `null` when the user dismisses it — cancellation is a normal
 * outcome, not an error.
 */
export async function capturePhoto(
  options: CapturePhotoOptions = {},
): Promise<TempAsset | null> {
  // Backend selection, not error recovery. Catching the native command's
  // failure and falling back would hide a real iOS fault behind a browser
  // picker; asking which backend exists cannot.
  if (!(await hasNativeBackend())) return capturePhotoWeb(options);
  const response = await invoke<CapturePhotoResponse>(
    'plugin:camera|capture_photo',
    {
      payload: {
        facing: options.facing,
        allowsEditing: options.allowsEditing,
        mediaKinds: options.mediaKinds,
        startIn: options.startIn,
        flashMode: options.flashMode,
        videoQuality: options.videoQuality,
        videoMaxDurationSeconds: options.videoMaxDurationSeconds,
      },
    },
  );
  return response.asset;
}

/**
 * Presents the system photo picker.
 *
 * Resolves to an empty array when the user dismisses it without choosing
 * anything. Assets are returned in selection order.
 */
export async function pickAssets(
  options: PickAssetsOptions = {},
): Promise<TempAsset[]> {
  if (!(await hasNativeBackend())) return pickAssetsWeb(options);
  const response = await invoke<PickAssetsResponse>(
    'plugin:camera|pick_assets',
    {
      payload: {
        limit: options.limit,
        mediaKinds: options.mediaKinds,
        orderedSelection: options.orderedSelection,
      },
    },
  );
  return response.assets;
}

/**
 * Converts a `TempAsset.uri` into a URL the webview can actually read.
 *
 * A page cannot `fetch` a `file://` URL, so guest code that uploads these
 * bytes has to ask through Tauri's asset protocol instead. This is only half
 * of what that takes: the host app MUST also grant the plugin's temp
 * directory to its `asset_protocol_scope`, or the request is refused.
 *
 * A browser object URL is already readable and is returned unchanged, so a
 * caller can hand any `TempAsset.uri` to this without branching on platform.
 */
export function toFetchableUri(uri: string): string {
  if (!uri.startsWith('file://')) return uri;
  return convertFileSrc(decodeURIComponent(uri.slice('file://'.length)));
}

/** Reads current authorization without prompting. */
export async function checkPermissions(): Promise<PermissionStatus> {
  if (!(await hasNativeBackend())) return permissionsWeb();
  return await checkPluginPermissions('camera');
}

/**
 * Prompts for the named permissions, or all of them when omitted.
 *
 * Only an undecided permission produces a system prompt. iOS never re-prompts
 * once the user has answered, so a `denied` result means the app has to send
 * the user to Settings — calling this again will not help.
 */
export async function requestPermissions(
  permissions?: CameraPermission[],
): Promise<PermissionStatus> {
  // Nothing to prompt for on the web, so this reports the same standing
  // answer as checkPermissions rather than pretending a prompt happened.
  if (!(await hasNativeBackend())) return permissionsWeb();
  return await invoke<PermissionStatus>('plugin:camera|request_permissions', {
    payload: { permissions },
  });
}

/**
 * Writes a file from the app's sandbox into the user's photo library.
 *
 * Requires `NSPhotoLibraryAddUsageDescription`. Prompts for add-only access on
 * first use and rejects when the user has denied it — unlike capture and pick,
 * there is no meaningful "cancelled" outcome here.
 *
 * Accepts **any** readable `file://` URI in the app's sandbox, not just assets
 * this plugin produced: `pickAssets` is a general source, so this is a general
 * sink. The URI is therefore trusted input and the caller owns that trust —
 * never derive it from a user-supplied string, a server response, or a deep
 * link. Files that are neither image nor video are rejected.
 */
export async function saveToPhotos(uri: string): Promise<void> {
  if (!(await hasNativeBackend())) return saveToPhotosWeb(uri);
  await invoke<void>('plugin:camera|save_to_photos', {
    payload: { uri },
  });
}
