use tauri::{
  plugin::{Builder, TauriPlugin},
  Manager, Runtime,
};

pub use error::{Error, Result, VoltraErrorCode};
pub use models::*;

mod commands;
#[cfg(desktop)]
mod desktop;
mod error;
#[cfg(mobile)]
mod mobile;
mod models;

#[cfg(desktop)]
use desktop::Voltra;
#[cfg(mobile)]
use mobile::Voltra;

/// Extensions to access the Voltra APIs from a Tauri app handle.
pub trait VoltraExt<R: Runtime> {
  fn voltra(&self) -> &Voltra<R>;
}

impl<R: Runtime, T: Manager<R>> VoltraExt<R> for T {
  fn voltra(&self) -> &Voltra<R> {
    self.state::<Voltra<R>>().inner()
  }
}

/// Initializes the native Voltra plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("voltra")
    .invoke_handler(tauri::generate_handler![
      commands::get_live_activity_availability,
      commands::encode_live_activity_state,
      commands::start_live_activity,
      commands::update_live_activity,
      commands::end_live_activity,
      commands::set_widget_state,
    ])
    .setup(|app, api| {
      #[cfg(mobile)]
      let voltra = mobile::init(app, api)?;
      #[cfg(desktop)]
      let voltra = desktop::init(app, api)?;
      app.manage(voltra);
      Ok(())
    })
    .on_drop(|_app| {
      #[cfg(mobile)]
      mobile::cancel();
    })
    .build()
}
