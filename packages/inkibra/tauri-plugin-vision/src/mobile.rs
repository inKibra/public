use serde::de::DeserializeOwned;
use tauri::{
  plugin::{PluginApi, PluginHandle},
  AppHandle, Runtime,
};

use crate::models::*;

tauri::ios_plugin_binding!(init_plugin_vision);

pub fn init<R: Runtime, C: DeserializeOwned>(
  _app: &AppHandle<R>,
  api: PluginApi<R, C>,
) -> crate::Result<Vision<R>> {
  let handle = api.register_ios_plugin(init_plugin_vision)?;
  Ok(Vision(handle))
}

pub struct Vision<R: Runtime>(PluginHandle<R>);

impl<R: Runtime> Vision<R> {
  pub fn segment_subject(
    &self,
    payload: SegmentSubjectRequest,
  ) -> crate::Result<SegmentSubjectResponse> {
    self
      .0
      .run_mobile_plugin("segmentSubject", payload)
      .map_err(Into::into)
  }
}
