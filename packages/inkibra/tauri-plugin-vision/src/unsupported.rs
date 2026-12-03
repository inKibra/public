use tauri::{plugin::PluginApi, AppHandle, Runtime};

use crate::models::*;
use crate::{Error, Result};

pub fn init<R: Runtime, C: serde::de::DeserializeOwned>(
  app: &AppHandle<R>,
  _api: PluginApi<R, C>,
) -> crate::Result<Vision<R>> {
  Ok(Vision(app.clone()))
}

/// Vision's person segmentation is an Apple framework, so every other
/// platform refuses rather than pretending. A caller must be able to tell
/// "this device cannot do it" from "this photo has nobody in it".
pub struct Vision<R: Runtime>(AppHandle<R>);

impl<R: Runtime> Vision<R> {
  pub fn segment_subject(
    &self,
    _payload: SegmentSubjectRequest,
  ) -> Result<SegmentSubjectResponse> {
    Err(Error::UnsupportedPlatform)
  }
}
