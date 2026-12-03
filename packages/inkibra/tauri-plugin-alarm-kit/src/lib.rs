use tauri::{
  plugin::{Builder, TauriPlugin},
  Manager, Runtime,
};

#[cfg(desktop)]
mod desktop;
#[cfg(mobile)]
mod mobile;

mod commands;
mod error;
mod models;

pub use error::{Error, Result};
pub use models::*;

#[cfg(desktop)]
use desktop::AlarmKit;
#[cfg(mobile)]
use mobile::AlarmKit;

/// Extensions to [`tauri::App`], [`tauri::AppHandle`] and [`tauri::Window`] to access the AlarmKit APIs.
pub trait AlarmKitExt<R: Runtime> {
  fn alarm_kit(&self) -> &AlarmKit<R>;
}

impl<R: Runtime, T: Manager<R>> crate::AlarmKitExt<R> for T {
  fn alarm_kit(&self) -> &AlarmKit<R> {
    self.state::<AlarmKit<R>>().inner()
  }
}

/// Initializes the plugin.
pub fn init<R: Runtime>() -> TauriPlugin<R> {
  Builder::new("alarm-kit")
    .invoke_handler(tauri::generate_handler![
      commands::get_authorization_status,
      commands::request_authorization,
      commands::schedule_alarm,
      commands::cancel_alarm,
      commands::list_alarms,
    ])
    .setup(|app, api| {
      #[cfg(mobile)]
      let alarm_kit = mobile::init(app, api)?;
      #[cfg(desktop)]
      let alarm_kit = desktop::init(app, api)?;
      app.manage(alarm_kit);
      Ok(())
    })
    .build()
}
