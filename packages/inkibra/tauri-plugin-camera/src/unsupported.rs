use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;
use crate::Error;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Camera<R>> {
  Ok(Camera(app.clone()))
}

/// Access to the camera APIs on platforms the plugin does not implement.
///
/// The plugin wraps UIKit and PhotoKit, so desktop and Android have no backend.
/// They get an explicit error rather than a silently empty result, because an
/// empty result is indistinguishable from the user cancelling.
pub struct Camera<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Camera<R> {
  /// No native camera here, so the guest runs its own browser backend.
  ///
  /// This is what replaces the blanket error for the two capture commands:
  /// the guest asks before it calls, so `capture_photo` and `pick_assets`
  /// below are no longer reachable on this platform. They stay, and stay
  /// loud, for anything that calls them directly.
  pub fn has_native_backend(&self) -> crate::Result<bool> {
    Ok(false)
  }

  pub fn capture_photo(
    &self,
    _payload: CapturePhotoRequest,
  ) -> crate::Result<CapturePhotoResponse> {
    Err(Error::UnsupportedPlatform("capturePhoto"))
  }

  pub fn pick_assets(&self, _payload: PickAssetsRequest) -> crate::Result<PickAssetsResponse> {
    Err(Error::UnsupportedPlatform("pickAssets"))
  }

  pub fn save_to_photos(&self, _payload: SaveToPhotosRequest) -> crate::Result<()> {
    Err(Error::UnsupportedPlatform("saveToPhotos"))
  }

  pub fn check_permissions(&self) -> crate::Result<PermissionStatus> {
    Err(Error::UnsupportedPlatform("checkPermissions"))
  }

  pub fn request_permissions(
    &self,
    _payload: RequestPermissionsRequest,
  ) -> crate::Result<PermissionStatus> {
    Err(Error::UnsupportedPlatform("requestPermissions"))
  }
}
