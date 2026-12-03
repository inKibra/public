# @inkibra/tauri-plugin-camera

Native camera capture and photo/video picking for Tauri iOS apps.

The plugin's vocabulary is assets and URIs. It returns a file URI and stops —
no upload logic, and no app-specific metadata. A consumer attaches its own
domain fields (workout ids, capture context) on top of what it gets back.

## Install

```bash
bun add @inkibra/tauri-plugin-camera
```

`src-tauri/Cargo.toml`:

```toml
tauri-plugin-camera = { path = "../../tauri-plugin-camera" }
```

`src-tauri/src/lib.rs`:

```rust
tauri::Builder::default()
    .plugin(tauri_plugin_camera::init())
```

`src-tauri/capabilities/default.json`:

```json
{ "permissions": ["camera:default"] }
```

## Required iOS usage strings

The system prompts crash-on-missing rather than fail soft, so these must exist
before the corresponding call is made. Put them in `src-tauri/Info.ios.plist`,
which Tauri merges into the generated `Info.plist`:

| Key | Needed for |
| --- | --- |
| `NSCameraUsageDescription` | `capturePhoto` |
| `NSMicrophoneUsageDescription` | `capturePhoto` with `mediaKinds: ['video']` |
| `NSPhotoLibraryAddUsageDescription` | writing assets back to the library |

`pickAssets` needs **no** photo-library string: `PHPickerViewController` runs out
of process and hands over only what the user selected.

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
	<key>NSCameraUsageDescription</key>
	<string>Take photos to attach to your content.</string>
	<key>NSMicrophoneUsageDescription</key>
	<string>Record audio with videos you capture.</string>
	<key>NSPhotoLibraryAddUsageDescription</key>
	<string>Save photos you capture back to your library.</string>
</dict>
</plist>
```

ToneTempo's iOS app declares these in `recordless.tonetempo-app/apple/project.yml`.

## Permissions

```ts
import {
  checkPermissions,
  requestPermissions,
} from '@inkibra/tauri-plugin-camera';

const status = await checkPermissions();
// { camera: 'prompt', microphone: 'prompt', photoLibraryAdd: 'prompt' }

if (status.camera === 'prompt') {
  await requestPermissions(['camera']);
}
```

`checkPermissions()` never prompts. `requestPermissions(names?)` prompts only
for permissions still in the `prompt` state and resolves with the resulting
status; omit the argument to request all three.

**A `denied` result is terminal.** iOS never re-prompts once the user has
answered, so calling `requestPermissions` again does nothing — the app has to
send the user to Settings.

`capturePhoto` fails fast when the camera is denied, and when the microphone is
denied for a video capture, rather than presenting the system UI. A denied
camera makes `UIImagePickerController` show a black viewfinder with no delegate
signal, which is unrecoverable from the guest's point of view.

`pickAssets` needs no permission at all.

## API

```ts
import { capturePhoto, pickAssets } from '@inkibra/tauri-plugin-camera';

const photo = await capturePhoto({ facing: 'back' });
if (photo) {
  // photo.uri is a file:// JPEG in the app temp directory
}

const assets = await pickAssets({
  limit: 3,
  mediaKinds: ['image', 'video'],
  orderedSelection: true,
});
```

### `capturePhoto(options?): Promise<TempAsset | null>`

Presents the system camera. Resolves to `null` when the user dismisses it —
**cancellation is a normal outcome, not an error.**

| Option | Type | Notes |
| --- | --- | --- |
| `facing` | `'front' \| 'back'` | Defaults to back. Ignored if unavailable. |
| `allowsEditing` | `boolean` | System crop (image) or trim (video) step. |
| `mediaKinds` | `MediaKind[]` | Defaults to `['image']`. Both lets the user switch modes in the system UI. |
| `startIn` | `MediaKind` | Opening mode when both kinds are allowed. |
| `flashMode` | `'off' \| 'auto' \| 'on'` | Ignored when the active camera has no flash. |
| `videoQuality` | `VideoQuality` | `low`, `medium`, `high`, `vga640x480`, `iframe960x540`, `iframe1280x720`. |
| `videoMaxDurationSeconds` | `number` | Enforced by the system UI. |

Rejects when the requested media kind is unavailable, for example asking for
video on a simulator. Every option is checked against the device's advertised
capabilities first, because assigning an unsupported media type to
`UIImagePickerController` raises an uncatchable ObjC exception.

### `pickAssets(options?): Promise<TempAsset[]>`

Presents `PHPickerViewController`. Resolves to `[]` when dismissed without a
selection. Assets come back in selection order.

| Option | Type | Notes |
| --- | --- | --- |
| `limit` | `number` | `0` or omitted means the system limit. |
| `mediaKinds` | `MediaKind[]` | Defaults to `['image']`. |
| `orderedSelection` | `boolean` | Numbered selection instead of checkmarks. |

### `saveToPhotos(uri): Promise<void>`

Writes a file from the app's sandbox into the user's photo library via
PhotoKit.

Requires `NSPhotoLibraryAddUsageDescription`, and prompts for add-only access
on first use. Unlike capture and pick there is no cancellation outcome: a
denied permission rejects, because the caller asked for something that did not
happen.

```ts
const asset = await capturePhoto();
if (asset) {
  await saveToPhotos(asset.uri);
}
```

#### Any sandbox file is accepted, deliberately

`saveToPhotos` is **not** restricted to assets this plugin produced. `pickAssets`
is a general source — it returns anything in the library — so this is a general
sink. An app that renders a video, assembles a recap, or downloads an image
should be able to save it without laundering it through a capture first, and
the plugin offers no import verb that would make that possible.

```ts
await saveToPhotos(renderedComposition.uri); // supported
```

The consequences are worth stating plainly rather than discovering:

- **The URI is trusted input, and the caller owns that trust.** Anything the app
  can read, it can copy into the user's library.
- **Never derive this URI from untrusted input** — a user-supplied string, a
  server response, a deep link. That turns a convenience into a sink an attacker
  can aim.
- The file's real content type is resolved before saving, and anything that is
  neither an image nor a movie is rejected with a legible error instead of
  PhotoKit's opaque change-request failure.

If an app wants this narrower, the enforcement point is the capability, not the
plugin: scope `camera:allow-save-to-photos` in the consuming app rather than
expecting the plugin to hardcode a directory.

### `TempAsset`

```ts
type TempAsset = {
  uri: string;            // file:// in the app temp directory
  mediaKind: 'image' | 'video';
  mimeType: string;       // image/jpeg | video/quicktime | video/mp4
  width: number;          // pixels, orientation applied
  height: number;
  byteSize: number;
  capturedAt: string;     // ISO-8601
  durationMs?: number;    // video only
};
```

**Images are always JPEG.** iOS captures HEIC by default and typical upload
routes accept only JPEG/PNG/WEBP, so the transcode happens in Swift before the
URI crosses the bridge. No consumer ever sees HEIC.

**Videos are passed through** in their original container. Re-encoding a long
recording would cost seconds of wall time and a generation of quality, so
`mimeType` reports what the file actually is instead.

Files land in `NSTemporaryDirectory()/tauri-plugin-camera/`. iOS reclaims that
directory at its discretion, so a consumer that needs an asset to survive should
upload or copy it rather than holding the URI.

## Platform support

iOS only. Desktop builds compile and every call returns an explicit
"requires iOS" error, so a mis-targeted build fails loudly instead of looking
like a cancellation.

## Testing on the simulator

- `pickAssets` works fully, including mixed photo/video selection. Seed media
  with `xcrun simctl addmedia <UDID> clip.mp4`.
- `capturePhoto` presents the real system camera sheet — iOS 26 simulators
  expose mock capture devices — but the shutter produces no image, so an actual
  capture needs hardware.
- Video recording is unavailable on the simulator and returns the
  "cannot capture video on this device" error.
