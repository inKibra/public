use serde::{Deserialize, Deserializer, Serialize};

use crate::Error;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityState {
  pub ui_json_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodeLiveActivityStateRequest {
  pub ui_json_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EncodeLiveActivityStateResponse {
  pub ui_json_data: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartLiveActivityRequest {
  pub activity_name: String,
  pub state: LiveActivityState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub deep_link_url: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub stale_date_millis: Option<i64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub relevance_score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateLiveActivityRequest {
  pub activity_id: String,
  pub state: LiveActivityState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub stale_date_millis: Option<i64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub relevance_score: Option<f64>,
}

#[derive(Debug, Clone)]
pub enum LiveActivityDismissalPolicy {
  Named(LiveActivityNamedDismissalPolicy),
  AfterDateMillis { after_date_millis: i64 },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum LiveActivityNamedDismissalPolicy {
  Default,
  Immediate,
}

impl Serialize for LiveActivityDismissalPolicy {
  fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
  where
    S: serde::Serializer,
  {
    match self {
      Self::Named(named) => named.serialize(serializer),
      Self::AfterDateMillis { after_date_millis } => {
        AfterDateMillisPolicy { after_date_millis: *after_date_millis }.serialize(serializer)
      }
    }
  }
}

impl<'de> Deserialize<'de> for LiveActivityDismissalPolicy {
  fn deserialize<D>(deserializer: D) -> std::result::Result<Self, D::Error>
  where
    D: Deserializer<'de>,
  {
    #[derive(Deserialize)]
    #[serde(untagged)]
    enum RawPolicy {
      Named(LiveActivityNamedDismissalPolicy),
      AfterDateMillis(AfterDateMillisPolicy),
    }

    match RawPolicy::deserialize(deserializer)? {
      RawPolicy::Named(named) => Ok(Self::Named(named)),
      RawPolicy::AfterDateMillis(policy) => Ok(Self::AfterDateMillis { after_date_millis: policy.after_date_millis }),
    }
  }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AfterDateMillisPolicy {
  #[serde(rename = "afterDateMillis")]
  pub after_date_millis: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndLiveActivityRequest {
  pub activity_id: String,
  pub state: LiveActivityState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub dismissal_policy: Option<LiveActivityDismissalPolicy>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub stale_date_millis: Option<i64>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub relevance_score: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetWidgetStateRequest {
  pub widget_id: String,
  pub state: LiveActivityState,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub deep_link_url: Option<String>,
  /// States the widget turns to by itself at their times, with the app closed.
  #[serde(skip_serializing_if = "Option::is_none")]
  pub later: Option<Vec<WidgetLaterState>>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetLaterState {
  pub at_millis: i64,
  pub state: LiveActivityState,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WidgetStorageKeys {
  pub widget_json: String,
  pub widget_deep_link_url: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SetWidgetStateResponse {
  pub widget_id: String,
  pub storage_keys: WidgetStorageKeys,
  pub app_group_identifier: String,
  pub reloaded_kind: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityAvailabilityOwner {
  #[serde(rename = "type")]
  pub owner_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityAvailabilityRequest {
  pub owner: LiveActivityAvailabilityOwner,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityAvailabilityUnavailableReason {
  pub code: crate::VoltraErrorCode,
  pub message: String,
  #[serde(rename = "minimumIosVersion", skip_serializing_if = "Option::is_none")]
  pub minimum_ios_version: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityAvailabilityResponse {
  pub available: bool,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub unavailable_reason: Option<LiveActivityAvailabilityUnavailableReason>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveActivityCommandResponse {
  pub activity_id: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum NativeLiveActivityAvailabilityResponse {
  #[serde(rename = "ok")]
  Ok {
    available: bool,
    #[serde(rename = "unavailableReason")]
    unavailable_reason: Option<LiveActivityAvailabilityUnavailableReason>,
  },
  #[serde(rename = "error")]
  Error { error: NativeVoltraError },
}

impl From<NativeLiveActivityAvailabilityResponse> for crate::Result<LiveActivityAvailabilityResponse> {
  fn from(response: NativeLiveActivityAvailabilityResponse) -> Self {
    match response {
      NativeLiveActivityAvailabilityResponse::Ok { available, unavailable_reason } => Ok(LiveActivityAvailabilityResponse { available, unavailable_reason }),
      NativeLiveActivityAvailabilityResponse::Error { error } => Err(native_voltra_error_into_error(error)),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum NativeEncodeLiveActivityStateResponse {
  #[serde(rename = "ok")]
  Ok { #[serde(rename = "uiJsonData")] ui_json_data: String },
  #[serde(rename = "error")]
  Error { error: NativeVoltraError },
}

impl From<NativeEncodeLiveActivityStateResponse> for crate::Result<EncodeLiveActivityStateResponse> {
  fn from(response: NativeEncodeLiveActivityStateResponse) -> Self {
    match response {
      NativeEncodeLiveActivityStateResponse::Ok { ui_json_data } => Ok(EncodeLiveActivityStateResponse { ui_json_data }),
      NativeEncodeLiveActivityStateResponse::Error { error } => Err(native_voltra_error_into_error(error)),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum NativeLiveActivityCommandResponse {
  #[serde(rename = "ok")]
  Ok { #[serde(rename = "activityId")] activity_id: String },
  #[serde(rename = "error")]
  Error { error: NativeVoltraError },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NativeVoltraError {
  pub code: crate::VoltraErrorCode,
  pub message: String,
  #[serde(rename = "activityId")]
  pub activity_id: Option<String>,
  #[serde(rename = "widgetId")]
  pub widget_id: Option<String>,
  #[serde(rename = "minimumIosVersion")]
  pub minimum_ios_version: Option<String>,
  #[serde(rename = "nativeCode")]
  pub native_code: Option<String>,
}

impl From<NativeLiveActivityCommandResponse> for crate::Result<LiveActivityCommandResponse> {
  fn from(response: NativeLiveActivityCommandResponse) -> Self {
    match response {
      NativeLiveActivityCommandResponse::Ok { activity_id } => Ok(LiveActivityCommandResponse { activity_id }),
      NativeLiveActivityCommandResponse::Error { error } => Err(native_voltra_error_into_error(error)),
    }
  }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "status")]
pub enum NativeSetWidgetStateResponse {
  #[serde(rename = "ok")]
  Ok {
    #[serde(rename = "widgetId")]
    widget_id: String,
    #[serde(rename = "storageKeys")]
    storage_keys: WidgetStorageKeys,
    #[serde(rename = "appGroupIdentifier")]
    app_group_identifier: String,
    #[serde(rename = "reloadedKind")]
    reloaded_kind: String,
  },
  #[serde(rename = "error")]
  Error { error: NativeVoltraError },
}

impl From<NativeSetWidgetStateResponse> for crate::Result<SetWidgetStateResponse> {
  fn from(response: NativeSetWidgetStateResponse) -> Self {
    match response {
      NativeSetWidgetStateResponse::Ok { widget_id, storage_keys, app_group_identifier, reloaded_kind } => Ok(SetWidgetStateResponse { widget_id, storage_keys, app_group_identifier, reloaded_kind }),
      NativeSetWidgetStateResponse::Error { error } => Err(native_voltra_error_into_error(error)),
    }
  }
}

fn native_voltra_error_into_error(error: NativeVoltraError) -> Error {
  match error.code {
    crate::VoltraErrorCode::UnsupportedOs => match error.minimum_ios_version { Some(minimum_ios_version) => Error::UnsupportedOs { message: error.message, minimum_ios_version }, None => Error::NativeFailure { message: error.message, native_code: error.native_code } },
    crate::VoltraErrorCode::DeniedAuthorization => Error::DeniedAuthorization { message: error.message },
    crate::VoltraErrorCode::MalformedState => Error::MalformedState { message: error.message },
    crate::VoltraErrorCode::UnknownId => match error.activity_id { Some(activity_id) => Error::UnknownId { message: error.message, activity_id }, None => Error::NativeFailure { message: error.message, native_code: error.native_code } },
    crate::VoltraErrorCode::UnknownWidget => match error.widget_id { Some(widget_id) => Error::UnknownWidget { message: error.message, widget_id }, None => Error::NativeFailure { message: error.message, native_code: error.native_code } },
    crate::VoltraErrorCode::MissingAppGroup => Error::MissingAppGroup { message: error.message },
    crate::VoltraErrorCode::StorageFailure => Error::StorageFailure { message: error.message, native_code: error.native_code },
    crate::VoltraErrorCode::NativeFailure => Error::NativeFailure { message: error.message, native_code: error.native_code },
  }
}
