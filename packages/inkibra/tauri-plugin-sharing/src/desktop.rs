use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;
use crate::Error;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Sharing<R>> {
  Ok(Sharing(app.clone()))
}

/// Desktop has no share sheet or destination apps here: every call rejects
/// rather than pretending a share happened. Web guests use `navigator.share`.
pub struct Sharing<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Sharing<R> {
  pub fn share_items(&self, _payload: ShareItemsRequest) -> crate::Result<ShareOutcome> {
    Err(Error::Unsupported)
  }

  pub fn can_share_to(&self, _payload: CanShareToRequest) -> crate::Result<CanShareToResponse> {
    Ok(CanShareToResponse { available: false })
  }

  pub fn share_to_instagram_stories(&self, _payload: InstagramStoriesRequest) -> crate::Result<()> {
    Err(Error::Unsupported)
  }

  pub fn share_to_tiktok(&self, _payload: TikTokShareRequest) -> crate::Result<TikTokShareOutcome> {
    Err(Error::Unsupported)
  }

  pub fn handle_tiktok_redirect(
    &self,
    _payload: TikTokRedirectRequest,
  ) -> crate::Result<TikTokRedirectResponse> {
    Ok(TikTokRedirectResponse { handled: false })
  }
}
