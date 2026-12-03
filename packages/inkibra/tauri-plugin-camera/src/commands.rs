use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use crate::CameraExt;
use crate::Result;

/// Does this platform have a native camera backend?
///
/// The guest asks before calling, so it can run its own browser backend where
/// the answer is no instead of meeting `Error::UnsupportedPlatform`.
#[command]
pub(crate) async fn has_native_backend<R: Runtime>(app: AppHandle<R>) -> Result<bool> {
  app.camera().has_native_backend()
}

#[command]
pub(crate) async fn capture_photo<R: Runtime>(
  app: AppHandle<R>,
  payload: CapturePhotoRequest,
) -> Result<CapturePhotoResponse> {
  app.camera().capture_photo(payload)
}

#[command]
pub(crate) async fn pick_assets<R: Runtime>(
  app: AppHandle<R>,
  payload: PickAssetsRequest,
) -> Result<PickAssetsResponse> {
  app.camera().pick_assets(payload)
}

#[command]
pub(crate) async fn save_to_photos<R: Runtime>(
  app: AppHandle<R>,
  payload: SaveToPhotosRequest,
) -> Result<()> {
  app.camera().save_to_photos(payload)
}

#[command]
pub(crate) async fn check_permissions<R: Runtime>(app: AppHandle<R>) -> Result<PermissionStatus> {
  app.camera().check_permissions()
}

#[command]
pub(crate) async fn request_permissions<R: Runtime>(
  app: AppHandle<R>,
  payload: RequestPermissionsRequest,
) -> Result<PermissionStatus> {
  app.camera().request_permissions(payload)
}
