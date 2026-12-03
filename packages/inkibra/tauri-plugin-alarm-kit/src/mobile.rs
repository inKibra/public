use serde::de::DeserializeOwned;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_alarm_kit);

pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<AlarmKit<R>> {
  #[cfg(target_os = "ios")]
  {
    let handle = api.register_ios_plugin(init_plugin_alarm_kit)?;
    return Ok(AlarmKit { handle: Some(handle) });
  }

  #[cfg(not(target_os = "ios"))]
  {
    let _ = api;
    Ok(AlarmKit { handle: None })
  }
}

/// iOS forwards to the Swift plugin; other mobile targets answer `unsupportedOs`.
pub struct AlarmKit<R: Runtime> {
  handle: Option<PluginHandle<R>>,
}

impl<R: Runtime> AlarmKit<R> {
  pub fn run(&self, method: &str, payload: NativePayload) -> crate::Result<NativeResponse> {
    match &self.handle {
      Some(handle) => handle
        .run_mobile_plugin::<NativeResponse>(method, payload)
        .map_err(Into::into),
      None => Ok(unsupported_os_response()),
    }
  }
}
