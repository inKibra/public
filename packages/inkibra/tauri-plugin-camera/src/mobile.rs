use serde::de::DeserializeOwned;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_camera);

pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<Camera<R>> {
  #[cfg(target_os = "ios")]
  let handle = api.register_ios_plugin(init_plugin_camera)?;
  Ok(Camera(handle))
}

/// Access to the camera APIs.
pub struct Camera<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Camera<R> {
  pub fn has_native_backend(&self) -> crate::Result<bool> {
    Ok(true)
  }

  pub fn capture_photo(&self, payload: CapturePhotoRequest) -> crate::Result<CapturePhotoResponse> {
    self
      .0
      .run_mobile_plugin("capturePhoto", payload)
      .map_err(Into::into)
  }

  pub fn pick_assets(&self, payload: PickAssetsRequest) -> crate::Result<PickAssetsResponse> {
    self
      .0
      .run_mobile_plugin("pickAssets", payload)
      .map_err(Into::into)
  }

  pub fn save_to_photos(&self, payload: SaveToPhotosRequest) -> crate::Result<()> {
    self
      .0
      .run_mobile_plugin("saveToPhotos", payload)
      .map_err(Into::into)
  }

  pub fn check_permissions(&self) -> crate::Result<PermissionStatus> {
    self
      .0
      .run_mobile_plugin("checkPermissions", ())
      .map_err(Into::into)
  }

  pub fn request_permissions(
    &self,
    payload: RequestPermissionsRequest,
  ) -> crate::Result<PermissionStatus> {
    self
      .0
      .run_mobile_plugin("requestPermissions", payload)
      .map_err(Into::into)
  }
}
