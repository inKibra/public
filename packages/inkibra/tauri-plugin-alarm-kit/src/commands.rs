use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use serde_json::Value;
use crate::AlarmKitExt;
use crate::Result;

#[command]
pub(crate) async fn get_authorization_status<R: Runtime>(app: AppHandle<R>) -> Result<NativeResponse> {
  app.alarm_kit().run("getAuthorizationStatus", Value::Null)
}

#[command]
pub(crate) async fn request_authorization<R: Runtime>(app: AppHandle<R>) -> Result<NativeResponse> {
  app.alarm_kit().run("requestAuthorization", Value::Null)
}

#[command]
pub(crate) async fn schedule_alarm<R: Runtime>(app: AppHandle<R>, payload: NativePayload) -> Result<NativeResponse> {
  app.alarm_kit().run("scheduleAlarm", payload)
}

#[command]
pub(crate) async fn cancel_alarm<R: Runtime>(app: AppHandle<R>, payload: NativePayload) -> Result<NativeResponse> {
  app.alarm_kit().run("cancelAlarm", payload)
}

#[command]
pub(crate) async fn list_alarms<R: Runtime>(app: AppHandle<R>) -> Result<NativeResponse> {
  app.alarm_kit().run("listAlarms", Value::Null)
}
