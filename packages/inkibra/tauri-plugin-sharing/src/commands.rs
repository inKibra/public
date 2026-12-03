use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use crate::Result;
use crate::SharingExt;

#[command]
pub(crate) async fn share_items<R: Runtime>(
  app: AppHandle<R>,
  payload: ShareItemsRequest,
) -> Result<ShareOutcome> {
  app.sharing().share_items(payload)
}

#[command]
pub(crate) async fn can_share_to<R: Runtime>(
  app: AppHandle<R>,
  payload: CanShareToRequest,
) -> Result<CanShareToResponse> {
  app.sharing().can_share_to(payload)
}

#[command]
pub(crate) async fn share_to_instagram_stories<R: Runtime>(
  app: AppHandle<R>,
  payload: InstagramStoriesRequest,
) -> Result<()> {
  app.sharing().share_to_instagram_stories(payload)
}

#[command]
pub(crate) async fn share_to_tiktok<R: Runtime>(
  app: AppHandle<R>,
  payload: TikTokShareRequest,
) -> Result<TikTokShareOutcome> {
  app.sharing().share_to_tiktok(payload)
}

#[command]
pub(crate) async fn handle_tiktok_redirect<R: Runtime>(
  app: AppHandle<R>,
  payload: TikTokRedirectRequest,
) -> Result<TikTokRedirectResponse> {
  app.sharing().handle_tiktok_redirect(payload)
}
