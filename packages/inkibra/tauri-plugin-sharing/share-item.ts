/**
 * The sharing contract between an app's JavaScript and the iOS host: what
 * can be shared and what each share reports. Free of Tauri, so every host
 * speaks it: the Tauri plugin (`index.ts`) and the native shell's
 * `toneTempo.share` services (`recordless.tonetempo-app/apple`), both answered by
 * `ios/SharingCore`.
 */

/**
 * Where a shared file comes from.
 *
 * `file` is a `file://` URI already inside the app sandbox; the caller owns
 * that trust and must never derive it from a server response or a deep link.
 * `remote` is an `https://` URL the plugin downloads into its temporary
 * directory before presenting anything, so the receiving app gets a real file
 * with a real type rather than a link it may or may not unfurl. `fileName`
 * names that download, and its extension is what Files and Save to Photos
 * show.
 */
export type ShareMediaSource =
  | { type: 'file'; uri: string }
  | { type: 'remote'; url: string; fileName: string };

export type ShareImageType = 'image/jpeg' | 'image/png' | 'image/heic';
export type ShareVideoType = 'video/mp4' | 'video/quicktime';

/**
 * One thing to hand to another app. Each kind is offered under its own
 * Uniform Type Identifier (`public.plain-text`, `public.url`, `public.jpeg`,
 * `public.png`, `public.heic`, `public.mpeg-4`, `com.apple.quicktime-movie`),
 * so Photos, Messages, Instagram and Files each recognise what they receive.
 *
 * `rich` is a link with a preview: the share sheet header shows its title and
 * image, and apps that only take URLs still get the URL.
 */
export type ShareItem =
  | { kind: 'text'; text: string }
  | { kind: 'url'; url: string }
  | { kind: 'image'; source: ShareMediaSource; mimeType: ShareImageType }
  | { kind: 'video'; source: ShareMediaSource; mimeType: ShareVideoType }
  | {
      kind: 'rich';
      title: string;
      url: string;
      image?: { source: ShareMediaSource; mimeType: ShareImageType };
    };

/**
 * What the person did with the share sheet. `cancelled` is an ordinary
 * outcome; a rejected promise means sharing itself failed (no items, a
 * download failed, nothing to present from).
 */
export type ShareOutcome =
  { status: 'completed'; activityType?: string } | { status: 'cancelled' };

/** Apps with a direct share path besides the system share sheet. */
export type ShareDestination = 'instagram-stories' | 'tiktok';

/**
 * An Instagram Stories share: a full-screen background (one image or one
 * video) and an optional sticker drawn above it. Colours fill the space
 * around an image that does not cover the 9:16 frame. `contentUrl` becomes
 * the story's attribution link.
 *
 * `appId` is the Meta (Facebook) app ID Instagram requires as
 * `source_application`; Instagram refuses shares without a registered one.
 */
export type InstagramStoriesShare = {
  appId: string;
  background:
    | { kind: 'image'; source: ShareMediaSource; mimeType: ShareImageType }
    | { kind: 'video'; source: ShareMediaSource; mimeType: 'video/mp4' };
  sticker?: { source: ShareMediaSource; mimeType: 'image/png' };
  topColor?: `#${string}`;
  bottomColor?: `#${string}`;
  contentUrl?: string;
};

/**
 * A TikTok Share Kit share. TikTok only accepts media from the photo
 * library, so the plugin saves each file to Photos first (asking for
 * add-only Photos access) and hands TikTok the saved assets. Every item must
 * be the same kind: up to 35 images, or one video.
 *
 * The TikTok developer app's client key is host configuration, not a call
 * argument: TikTok's SDK reads `TikTokClientKey` from the app's Info.plist and
 * opens TikTok through the `CFBundleURLSchemes` entry with the same value.
 * `redirectUri` is the universal link TikTok opens to return the outcome; it
 * must be registered on the TikTok developer app.
 */
export type TikTokShare = {
  redirectUri: string;
  media:
    | {
        kind: 'image';
        items: readonly {
          source: ShareMediaSource;
          mimeType: ShareImageType;
        }[];
      }
    | {
        kind: 'video';
        items: readonly [
          { source: ShareMediaSource; mimeType: ShareVideoType },
        ];
      };
  /** `greenScreen` opens TikTok's green-screen effect instead of the editor. */
  format?: 'default' | 'greenScreen';
};

/**
 * The outcome TikTok reported. `failed` carries TikTok's own error code and
 * description; a rejected promise means the share never reached TikTok.
 */
export type TikTokShareOutcome =
  | { status: 'shared' }
  | { status: 'cancelled' }
  | { status: 'failed'; errorCode: number; description?: string };
