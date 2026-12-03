use serde::de::DeserializeOwned;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_sharing);

// initializes the Kotlin or Swift plugin classes
pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<Sharing<R>> {
  #[cfg(target_os = "android")]
  let handle = api.register_android_plugin("com.inkibra.tauri.plugin.sharing", "SharePlugin")?;
  #[cfg(target_os = "ios")]
  let handle = api.register_ios_plugin(init_plugin_sharing)?;
  Ok(Sharing(handle))
}

/// Access to the sharing APIs.
pub struct Sharing<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Sharing<R> {
  pub fn share_items(&self, payload: ShareItemsRequest) -> crate::Result<ShareOutcome> {
    self.0.run_mobile_plugin("shareItems", payload).map_err(Into::into)
  }

  pub fn can_share_to(&self, payload: CanShareToRequest) -> crate::Result<CanShareToResponse> {
    self.0.run_mobile_plugin("canShareTo", payload).map_err(Into::into)
  }

  pub fn share_to_instagram_stories(&self, payload: InstagramStoriesRequest) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin("shareToInstagramStories", payload)
      .map_err(Into::into)
  }

  pub fn share_to_tiktok(&self, payload: TikTokShareRequest) -> crate::Result<TikTokShareOutcome> {
    self.0.run_mobile_plugin("shareToTikTok", payload).map_err(Into::into)
  }

  pub fn handle_tiktok_redirect(
    &self,
    payload: TikTokRedirectRequest,
  ) -> crate::Result<TikTokRedirectResponse> {
    self
      .0
      .run_mobile_plugin("handleTikTokRedirect", payload)
      .map_err(Into::into)
  }
}
