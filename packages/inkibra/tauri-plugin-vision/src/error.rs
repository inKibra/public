use serde::{Serialize, Serializer};

#[derive(Debug, thiserror::Error)]
pub enum Error {
  #[error("the image at {0} could not be read")]
  UnreadableImage(String),
  #[error("vision failed: {0}")]
  VisionFailed(String),
  #[error("the cutout could not be written")]
  CutoutWriteFailed,
  #[error("subject segmentation is only implemented on iOS")]
  UnsupportedPlatform,
  #[error(transparent)]
  Tauri(#[from] tauri::Error),
  #[cfg(target_os = "ios")]
  #[error(transparent)]
  PluginInvoke(#[from] tauri::plugin::mobile::PluginInvokeError),
}

impl Serialize for Error {
  fn serialize<S>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error>
  where
    S: Serializer,
  {
    serializer.serialize_str(self.to_string().as_ref())
  }
}

pub type Result<T> = std::result::Result<T, Error>;
