use serde::de::DeserializeOwned;
use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;

pub fn init<R: Runtime, C: DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<HapticFeedback<R>> {
  Ok(HapticFeedback(app.clone()))
}

/// Access to the haptic feedback APIs.
///
/// Desktop has no native haptic delivery mechanism, so every response here
/// truthfully reports `success: false` rather than claiming a haptic fired.
pub struct HapticFeedback<R: Runtime>(AppHandle<R>);

impl<R: Runtime> HapticFeedback<R> {
  pub fn impact_feedback(&self, _payload: ImpactFeedbackRequest) -> crate::Result<HapticResponse> {
    Ok(HapticResponse { success: false })
  }

  pub fn selection_feedback(&self) -> crate::Result<HapticResponse> {
    Ok(HapticResponse { success: false })
  }

  pub fn notification_feedback(&self, _payload: NotificationFeedbackRequest) -> crate::Result<HapticResponse> {
    Ok(HapticResponse { success: false })
  }
}
