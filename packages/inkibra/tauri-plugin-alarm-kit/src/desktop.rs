use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<AlarmKit<R>> {
  Ok(AlarmKit(app.clone()))
}

/// Desktop has no AlarmKit: every command answers `unsupportedOs`.
pub struct AlarmKit<R: Runtime>(AppHandle<R>);

impl<R: Runtime> AlarmKit<R> {
  pub fn run(&self, _method: &str, _payload: NativePayload) -> crate::Result<NativeResponse> {
    let _ = &self.0;
    Ok(unsupported_os_response())
  }
}
