use tauri::{
  plugin::{Builder, TauriPlugin},
  Manager, Runtime,
};

pub use models::*;

// The backend is Apple's Vision framework, so iOS is the only implemented
// platform. Android is `mobile` but has no binding, which is why the split is
// by OS rather than by the `mobile` / `desktop` cfg pair.
#[cfg(target_os = "ios")]
mod mobile;
#[cfg(not(target_os = "ios"))]
mod unsupported;

mod commands;
mod error;
mod models;

pub use error::{Error, Result};

#[cfg(target_os = "ios")]
use mobile::Vision;
#[cfg(not(target_os = "ios"))]
use unsupported::Vision;

/// Extensions to [`tauri::App`], [`tauri::AppHandle`] and [`tauri::Window`] to
/// access the subject-segmentation APIs.
pub trait VisionExt<R: Runtime> {
  fn vision(&self) -> &Vision<R>;
}

impl<R: Runtime, T: Manager<R>> crate::VisionExt<R> for T {
  fn vision(&self) -> &Vision<R> {
    self.state::<Vision<R>>().inner()
  }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("vision")
    .invoke_handler(tauri::generate_handler![commands::segment_subject])
    .setup(|app, api| {
      #[cfg(target_os = "ios")]
      let vision = mobile::init(app, api)?;
      #[cfg(not(target_os = "ios"))]
      let vision = unsupported::init(app, api)?;
      app.manage(vision);
      Ok(())
    })
    .build()
}
