use tauri::{
  plugin::{Builder, TauriPlugin},
  Manager, Runtime,
};

pub use models::*;

// The backend is UIKit and PhotoKit, so iOS is the only implemented platform.
// Android is `mobile` but has no binding, which is why the split is by OS
// rather than by the `mobile` / `desktop` cfg pair.
#[cfg(target_os = "ios")]
mod mobile;
#[cfg(not(target_os = "ios"))]
mod unsupported;

mod commands;
mod error;
mod models;

pub use error::{Error, Result};

#[cfg(target_os = "ios")]
use mobile::Camera;
#[cfg(not(target_os = "ios"))]
use unsupported::Camera;

/// Extensions to [`tauri::App`], [`tauri::AppHandle`] and [`tauri::Window`] to access the camera APIs.
pub trait CameraExt<R: Runtime> {
  fn camera(&self) -> &Camera<R>;
}

impl<R: Runtime, T: Manager<R>> crate::CameraExt<R> for T {
  fn camera(&self) -> &Camera<R> {
    self.state::<Camera<R>>().inner()
  }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("camera")
    .invoke_handler(tauri::generate_handler![
      commands::has_native_backend,
      commands::capture_photo,
      commands::pick_assets,
      commands::save_to_photos,
      commands::check_permissions,
      commands::request_permissions
    ])
    .setup(|app, api| {
      #[cfg(target_os = "ios")]
      let camera = mobile::init(app, api)?;
      #[cfg(not(target_os = "ios"))]
      let camera = unsupported::init(app, api)?;
      app.manage(camera);
      Ok(())
    })
    .build()
}
