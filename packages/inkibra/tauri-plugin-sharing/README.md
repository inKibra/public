# Tauri Plugin Sharing

Shares content out of a Tauri app on iOS: the system share sheet with typed
items, Instagram Stories, and TikTok Share Kit. Android shares text and links
only; every other platform rejects rather than pretending a share happened
(web guests use the Web Share API instead).

## Guest API

```ts
import {
  canShareTo,
  handleTikTokRedirect,
  shareItems,
  shareToInstagramStories,
  shareToTikTok,
} from '@inkibra/tauri-plugin-sharing';
```

### `shareItems(items: ShareItem[]): Promise<ShareOutcome>`

Presents `UIActivityViewController` with every item offered under its own
Uniform Type Identifier, so Photos, Messages, Instagram and Files each know
what they receive:

| `kind`  | Payload                                    | UTI                                            |
| ------- | ------------------------------------------ | ---------------------------------------------- |
| `text`  | `text`                                     | `public.plain-text`                            |
| `url`   | `url`                                      | `public.url`                                   |
| `image` | `source`, `mimeType` (jpeg, png, heic)     | `public.jpeg` / `public.png` / `public.heic`   |
| `video` | `source`, `mimeType` (mp4, quicktime)      | `public.mpeg-4` / `com.apple.quicktime-movie`  |
| `rich`  | `title`, `url`, optional preview `image`   | `public.url` with `LPLinkMetadata` preview     |

A media `source` is either `{ type: 'file', uri }` (a `file://` URI inside the
app sandbox; the caller owns that trust) or `{ type: 'remote', url, fileName }`
(an `https://` URL the plugin downloads into its temporary directory under
`fileName` before presenting). The outcome is `{ status: 'completed',
activityType? }` or `{ status: 'cancelled' }`; a rejection means sharing
itself failed.

### `canShareTo(destination: 'instagram-stories' | 'tiktok')`

Whether the destination app is installed. Hide the destination's button when
it is not.

### `shareToInstagramStories(share)`

Writes Instagram's documented pasteboard item (background image or MP4 video,
optional PNG sticker, colours, attribution link) with a five-minute expiry,
then opens `instagram-stories://share?source_application=<appId>`. `appId` is
the Meta app ID registered for Stories sharing.

### `shareToTikTok(share)` and `handleTikTokRedirect(url)`

Saves the media to Photos (add-only access), then sends a Share Kit request
with the saved assets: up to 35 images or exactly one video. TikTok replies by
opening `redirectUri`, a universal link registered on the TikTok developer
app; the host's deep-link handler must pass every opened URL to
`handleTikTokRedirect` first, which settles the pending share and returns
`true` for TikTok's reply.

## Host setup (iOS)

- `Info.plist` `LSApplicationQueriesSchemes`: `instagram-stories`,
  `tiktokopensdk`, `tiktoksharesdk`, `snssdk1180`, `snssdk1233`.
- TikTok: `TikTokClientKey` in `Info.plist` and a `CFBundleURLSchemes` entry
  with the same client key; the redirect universal link under the app's
  associated domain.
- `NSPhotoLibraryAddUsageDescription` (TikTok shares go through Photos).

## Layout and tests

- `share-item.ts`: the sharing contract (`ShareItem`, the outcomes, the
  destinations' shares), free of Tauri: the native shell's `toneTempo.share`
  services speak it too (`recordless.tonetempo-app/apple/Sources/ShareService.swift`).
- `index.ts`: the guest API; `index.test.ts` checks the IPC envelope.
- `src/models.rs`: the wire types; `cargo test` round-trips the guest shapes.
- `ios/SharingCore`: dependency-free decoding, type mapping, downloads and the
  Instagram pasteboard shape; `bun run test:swift` on macOS.
- `ios/Sources/tauri-plugin-sharing/NativeSharing.swift`: the share sheet,
  Instagram Stories, TikTok and its redirect with UIKit, Photos and TikTok's
  SDK, free of Tauri; the native shell compiles it (with `SharingCore`) into
  its app.
- `ios/Sources/tauri-plugin-sharing/SharingPlugin.swift`: the Tauri bridge
  over `NativeSharing`.
