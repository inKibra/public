import { invoke } from '@tauri-apps/api/core';
import type {
  ShareItem,
  ShareOutcome,
  ShareDestination,
  InstagramStoriesShare,
  TikTokShare,
  TikTokShareOutcome,
} from './share-item';

export type {
  ShareMediaSource,
  ShareImageType,
  ShareVideoType,
  ShareItem,
  ShareOutcome,
  ShareDestination,
  InstagramStoriesShare,
  TikTokShare,
  TikTokShareOutcome,
} from './share-item';

/** Presents the system share sheet with every item, each under its own type. */
export async function shareItems(
  items: readonly ShareItem[],
): Promise<ShareOutcome> {
  return await invoke<ShareOutcome>('plugin:sharing|share_items', {
    payload: { items },
  });
}

/**
 * Whether a destination app is installed and accepts a direct share. Callers
 * hide the destination's button when this is false rather than letting the
 * person tap into a failure.
 */
export async function canShareTo(
  destination: ShareDestination,
): Promise<boolean> {
  return await invoke<{ available: boolean }>('plugin:sharing|can_share_to', {
    payload: { destination },
  }).then((response) => response.available);
}

/**
 * Opens Instagram's story composer with the content. Resolves once Instagram
 * was opened; Instagram does not report whether the story was posted.
 */
export async function shareToInstagramStories(
  share: InstagramStoriesShare,
): Promise<void> {
  await invoke<void>('plugin:sharing|share_to_instagram_stories', {
    payload: share,
  });
}

export async function shareToTikTok(
  share: TikTokShare,
): Promise<TikTokShareOutcome> {
  return await invoke<TikTokShareOutcome>('plugin:sharing|share_to_tiktok', {
    payload: share,
  });
}

/**
 * Hands a URL the app was opened with to TikTok's SDK. TikTok returns a share
 * outcome by opening the `redirectUri` universal link; the host's deep-link
 * handler forwards every opened URL here first. Resolves `true` when the URL
 * was TikTok's reply (and settles the pending `shareToTikTok`), `false` when
 * the URL belongs to the app.
 */
export async function handleTikTokRedirect(url: string): Promise<boolean> {
  return await invoke<{ handled: boolean }>(
    'plugin:sharing|handle_tiktok_redirect',
    { payload: { url } },
  ).then((response) => response.handled);
}
