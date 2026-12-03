use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Voltra<R>> {
  Ok(Voltra(app.clone()))
}

pub struct Voltra<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Voltra<R> {
  pub fn get_live_activity_availability(
    &self,
    _request: LiveActivityAvailabilityRequest,
  ) -> crate::Result<LiveActivityAvailabilityResponse> {
    let _ = &self.0;
    Ok(LiveActivityAvailabilityResponse {
      available: false,
      unavailable_reason: Some(LiveActivityAvailabilityUnavailableReason {
        code: crate::VoltraErrorCode::UnsupportedOs,
        message: "live activities require iOS 17.2".to_string(),
        minimum_ios_version: Some("17.2".to_string()),
      }),
    })
  }

  pub fn encode_live_activity_state(
    &self,
    _request: EncodeLiveActivityStateRequest,
  ) -> crate::Result<EncodeLiveActivityStateResponse> {
    let _ = &self.0;
    Err(crate::Error::UnsupportedOs { message: "live activity state encoding requires iOS".to_string(), minimum_ios_version: "17.2".to_string() })
  }

  pub fn start_live_activity(
    &self,
    _request: StartLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    let _ = &self.0;
    Err(crate::Error::UnsupportedOs { message: "live activities require iOS 17.2".to_string(), minimum_ios_version: "17.2".to_string() })
  }

  pub fn update_live_activity(
    &self,
    _request: UpdateLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    let _ = &self.0;
    Err(crate::Error::UnsupportedOs { message: "live activities require iOS 17.2".to_string(), minimum_ios_version: "17.2".to_string() })
  }

  pub fn end_live_activity(
    &self,
    _request: EndLiveActivityRequest,
  ) -> crate::Result<LiveActivityCommandResponse> {
    let _ = &self.0;
    Err(crate::Error::UnsupportedOs { message: "live activities require iOS 17.2".to_string(), minimum_ios_version: "17.2".to_string() })
  }

  pub fn set_widget_state(
    &self,
    _request: SetWidgetStateRequest,
  ) -> crate::Result<SetWidgetStateResponse> {
    let _ = &self.0;
    Err(crate::Error::UnsupportedOs { message: "mutable Voltra widgets require iOS 14.0".to_string(), minimum_ios_version: "14.0".to_string() })
  }
}
