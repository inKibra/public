use serde::{Deserialize, Serialize, Serializer};

pub type Result<T> = std::result::Result<T, Error>;

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum VoltraErrorCode {
  UnsupportedOs,
  DeniedAuthorization,
  MalformedState,
  UnknownId,
  UnknownWidget,
  MissingAppGroup,
  StorageFailure,
  NativeFailure,
}

impl VoltraErrorCode {
  pub const fn as_str(self) -> &'static str {
    match self {
      Self::UnsupportedOs => "unsupportedOs",
      Self::DeniedAuthorization => "deniedAuthorization",
      Self::MalformedState => "malformedState",
      Self::UnknownId => "unknownId",
      Self::UnknownWidget => "unknownWidget",
      Self::MissingAppGroup => "missingAppGroup",
      Self::StorageFailure => "storageFailure",
      Self::NativeFailure => "nativeFailure",
    }
  }
}

#[derive(Debug, thiserror::Error)]
pub enum Error {
  #[error("Voltra feature requires iOS {minimum_ios_version} or newer")]
  UnsupportedOs { message: String, minimum_ios_version: String },
  #[error("{message}")]
  DeniedAuthorization { message: String },
  #[error("Malformed Voltra Live Activity state: {message}")]
  MalformedState { message: String },
  #[error("{message}")]
  UnknownId { message: String, activity_id: String },
  #[error("{message}")]
  UnknownWidget { message: String, widget_id: String },
  #[error("{message}")]
  MissingAppGroup { message: String },
  #[error("Voltra widget storage failure: {message}")]
  StorageFailure { message: String, native_code: Option<String> },
  #[error("Native Live Activity failure: {message}")]
  NativeFailure { message: String, native_code: Option<String> },
  #[cfg(mobile)]
  #[error(transparent)]
  PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
}

impl Error {
  fn code(&self) -> VoltraErrorCode {
    match self {
      Self::UnsupportedOs { .. } => VoltraErrorCode::UnsupportedOs,
      Self::DeniedAuthorization { .. } => VoltraErrorCode::DeniedAuthorization,
      Self::MalformedState { .. } => VoltraErrorCode::MalformedState,
      Self::UnknownId { .. } => VoltraErrorCode::UnknownId,
      Self::UnknownWidget { .. } => VoltraErrorCode::UnknownWidget,
      Self::MissingAppGroup { .. } => VoltraErrorCode::MissingAppGroup,
      Self::StorageFailure { .. } => VoltraErrorCode::StorageFailure,
      Self::NativeFailure { .. } => VoltraErrorCode::NativeFailure,
      #[cfg(mobile)]
      Self::PluginInvoke(_) => VoltraErrorCode::NativeFailure,
    }
  }

  fn native_message(&self) -> String {
    match self {
      Self::UnsupportedOs { message, .. } => message.clone(),
      Self::DeniedAuthorization { message } => message.clone(),
      Self::MalformedState { message } => message.clone(),
      Self::UnknownId { message, .. } => message.clone(),
      Self::UnknownWidget { message, .. } => message.clone(),
      Self::MissingAppGroup { message } => message.clone(),
      Self::StorageFailure { message, .. } => message.clone(),
      Self::NativeFailure { message, .. } => message.clone(),
      #[cfg(mobile)]
      Self::PluginInvoke(error) => error.to_string(),
    }
  }
}

impl Serialize for Error {
  fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
  where
    S: Serializer,
  {
    use serde::ser::SerializeMap;
    let mut map = serializer.serialize_map(None)?;
    map.serialize_entry("code", self.code().as_str())?;
    map.serialize_entry("message", &self.native_message())?;
    match self {
      Self::UnsupportedOs { minimum_ios_version, .. } => map.serialize_entry("minimumIosVersion", minimum_ios_version)?,
      Self::UnknownId { activity_id, .. } => map.serialize_entry("activityId", activity_id)?,
      Self::UnknownWidget { widget_id, .. } => map.serialize_entry("widgetId", widget_id)?,
      Self::StorageFailure { native_code: Some(native_code), .. } => {
        map.serialize_entry("nativeCode", native_code)?
      }
      Self::NativeFailure { native_code: Some(native_code), .. } => {
        map.serialize_entry("nativeCode", native_code)?
      }
      _ => {}
    }
    map.end()
  }
}
