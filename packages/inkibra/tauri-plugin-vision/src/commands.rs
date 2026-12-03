use tauri::{command, AppHandle, Runtime};

use crate::models::*;
use crate::Result;
use crate::VisionExt;

#[command]
pub(crate) async fn segment_subject<R: Runtime>(
  app: AppHandle<R>,
  payload: SegmentSubjectRequest,
) -> Result<SegmentSubjectResponse> {
  app.vision().segment_subject(payload)
}
