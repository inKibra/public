use serde::{de::DeserializeOwned, Serialize};
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_voltra);

#[cfg(target_os = "ios")]
extern "C" {
  fn voltra_token_relay_cancel();
}

pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<Voltra<R>> {
  #[cfg(target_os = "ios")]
  {
    let handle = api.register_ios_plugin(init_plugin_voltra)?;
    return Ok(Voltra { handle: Some(handle) });
  }

  #[cfg(not(target_os = "ios"))]
  {
    let _ = api;
    Ok(Voltra { handle: None })
  }
}

pub fn cancel() {
  #[cfg(target_os = "ios")]
  unsafe {
    voltra_token_relay_cancel();
  }
}

pub struct Voltra<R: Runtime> {
  handle: Option<PluginHandle<R>>,
}

impl<R: Runtime> Voltra<R> {
  pub fn get_live_activity_availability(
    &self,
    request: LiveActivityAvailabilityRequest,
  ) -> crate::Result<LiveActivityAvailabilityResponse> {
    match &self.handle {
      Some(handle) => handle
        .run_mobile_plugin::<NativeLiveActivityAvailabilityResponse>("getLiveActivityAvailability", request)
        .map(Into::into)
        .map_err(Into::into)
        .and_then(|result| result),
      None => Ok(LiveActivityAvailabilityResponse {
        available: false,
        unavailable_reason: Some(LiveActivityAvailabilityUnavailableReason {
          code: crate::VoltraErrorCode::UnsupportedOs,
          message: "live activities require iOS 17.2".to_string(),
          minimum_ios_version: Some("17.2".to_string()),
        }),
      }),
    }
  }

  pub fn encode_live_activity_state(
    &self,
    request: EncodeLiveActivityStateRequest,
  ) -> crate::Result<EncodeLiveActivityStateResponse> {
    match &self.handle {
      Some(handle) => handle
        .run_mobile_plugin::<NativeEncodeLiveActivityStateResponse>("encodeLiveActivityState", request)
        .map(Into::into)
        .map_err(Into::into)
        .and_then(|result| result),
      None => Err(crate::Error::UnsupportedOs { message: "live activities require iOS 17.2".to_string(), minimum_ios_version: "17.2".to_string() }),
    }
  }

  pub fn start_live_activity(
    &self,
    request: StartLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    self.run_live_activity_command("startLiveActivity", request)
  }

  pub fn update_live_activity(
    &self,
    request: UpdateLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    self.run_live_activity_command("updateLiveActivity", request)
  }

  pub fn end_live_activity(
    &self,
    request: EndLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    self.run_live_activity_command("endLiveActivity", request)
  }

  pub fn set_widget_state(
    &self,
    request: SetWidgetStateRequest,
  ) -> crate::Result<SetWidgetStateResponse> {
    match &self.handle {
      Some(handle) => handle
        .run_mobile_plugin::<NativeSetWidgetStateResponse>("setWidgetState", request)
        .map(Into::into)
        .map_err(Into::into)
        .and_then(|result| result),
      None => Err(crate::Error::UnsupportedOs { message: "mutable Voltra widgets require iOS 14.0".to_string(), minimum_ios_version: "14.0".to_string() }),
    }
  }

  fn run_live_activity_command<A: Serialize>(
    &self,
    command: &str,
    args: A,
  ) -> crate::Result<LiveActivityCommandResponse> {
    match &self.handle {
      Some(handle) => handle
        .run_mobile_plugin::<NativeLiveActivityCommandResponse>(command, args)
        .map(Into::into)
        .map_err(Into::into)
        .and_then(|result| result),
      None => Err(crate::Error::UnsupportedOs { message: "live activities require iOS 17.2".to_string(), minimum_ios_version: "17.2".to_string() }),
    }
  }
}

impl<R: Runtime> Drop for Voltra<R> {
  fn drop(&mut self) {
    #[cfg(target_os = "ios")]
    unsafe {
      voltra_token_relay_cancel();
    }
  }
}
