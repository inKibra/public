use tauri::{command, AppHandle, Runtime};

use crate::{models::*, Result, VoltraExt};

#[command]
pub(crate) async fn get_live_activity_availability<R: Runtime>(
  app: AppHandle<R>,
  payload: LiveActivityAvailabilityRequest,
) -> Result<LiveActivityAvailabilityResponse> {
  app.voltra().get_live_activity_availability(payload)
}

#[command]
pub(crate) async fn encode_live_activity_state<R: Runtime>(
  app: AppHandle<R>,
  payload: EncodeLiveActivityStateRequest,
) -> Result<EncodeLiveActivityStateResponse> {
  app.voltra().encode_live_activity_state(payload)
}

#[command]
pub(crate) async fn start_live_activity<R: Runtime>(
  app: AppHandle<R>,
  payload: StartLiveActivityRequest,
) -> Result<LiveActivityCommandResponse> {
  app.voltra().start_live_activity(payload)
}

#[command]
pub(crate) async fn update_live_activity<R: Runtime>(
  app: AppHandle<R>,
  payload: UpdateLiveActivityRequest,
) -> Result<LiveActivityCommandResponse> {
  app.voltra().update_live_activity(payload)
}

#[command]
pub(crate) async fn end_live_activity<R: Runtime>(
  app: AppHandle<R>,
  payload: EndLiveActivityRequest,
) -> Result<LiveActivityCommandResponse> {
  app.voltra().end_live_activity(payload)
}

#[command]
pub(crate) async fn set_widget_state<R: Runtime>(
  app: AppHandle<R>,
  payload: SetWidgetStateRequest,
) -> Result<SetWidgetStateResponse> {
  app.voltra().set_widget_state(payload)
}
