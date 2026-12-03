use serde::{Deserialize, Serialize};

/// Which physical camera the native capture UI should open with.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CameraFacing {
  Front,
  Back,
}

/// What the user is allowed to produce or choose.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum MediaKind {
  Image,
  Video,
}

/// Flash behaviour for the system camera UI. Ignored when the active camera
/// has no flash.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FlashMode {
  Off,
  Auto,
  On,
}

/// Recording quality for video capture, mapped onto
/// `UIImagePickerController.QualityType`.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum VideoQuality {
  Low,
  Medium,
  High,
  /// 640x480.
  Vga640x480,
  /// 960x540, iFrame.
  Iframe960x540,
  /// 1280x720, iFrame.
  Iframe1280x720,
}

/// A permission the plugin can check or request.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CameraPermission {
  Camera,
  Microphone,
  PhotoLibraryAdd,
}

/// Tauri's permission vocabulary, so guests can reuse `PermissionState`.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum PermissionState {
  Granted,
  Denied,
  Prompt,
}

/// Current authorization for everything the plugin can touch.
///
/// `pickAssets` is absent on purpose: `PHPickerViewController` runs out of
/// process and needs no authorization at all.
#[derive(Debug, Clone, Copy, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
  /// Required by `capturePhoto`.
  pub camera: PermissionState,
  /// Required by `capturePhoto` when recording video with audio.
  pub microphone: PermissionState,
  /// Required to write an asset back to the user's library.
  pub photo_library_add: PermissionState,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestPermissionsRequest {
  /// Which permissions to request. Omitted or empty requests all of them.
  pub permissions: Option<Vec<CameraPermission>>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveToPhotosRequest {
  /// `file://` URI of an asset previously returned by this plugin.
  pub uri: String,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePhotoRequest {
  /// Camera to open with. Defaults to the back camera.
  pub facing: Option<CameraFacing>,
  /// Present the system crop (image) or trim (video) step after capture.
  pub allows_editing: Option<bool>,
  /// What the camera may capture. Defaults to `["image"]`. Passing both lets
  /// the user switch modes inside the system UI.
  pub media_kinds: Option<Vec<MediaKind>>,
  /// Mode the camera opens in when `media_kinds` allows both.
  pub start_in: Option<MediaKind>,
  pub flash_mode: Option<FlashMode>,
  pub video_quality: Option<VideoQuality>,
  /// Hard cap on recording length, enforced by the system UI.
  pub video_max_duration_seconds: Option<f64>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickAssetsRequest {
  /// Maximum number of assets the user may select. `0` means the system limit.
  pub limit: Option<u32>,
  /// What the picker will show. Defaults to `["image"]`.
  pub media_kinds: Option<Vec<MediaKind>>,
  /// Return assets in the order the user tapped them, and show selection
  /// numbers instead of checkmarks. iOS 15+.
  pub ordered_selection: Option<bool>,
}

/// A media file written to the app's temporary directory.
///
/// Images are always JPEG: iOS captures HEIC by default and the routes these
/// are uploaded to reject it, so the transcode happens before the URI crosses
/// the bridge. Videos are passed through in their original container, with
/// `mimeType` reporting what it actually is.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TempAsset {
  pub uri: String,
  pub media_kind: MediaKind,
  pub mime_type: String,
  /// Pixel dimensions. For video this is the natural size with the preferred
  /// transform applied, so a portrait recording reports portrait.
  pub width: u32,
  pub height: u32,
  pub byte_size: u64,
  pub captured_at: String,
  /// Present for video only. Omitted rather than nulled for images, so the
  /// guest sees `undefined` and optional-chaining behaves as written.
  #[serde(default, skip_serializing_if = "Option::is_none")]
  pub duration_ms: Option<u64>,
}

/// Result of a native flow the user is allowed to dismiss.
///
/// Cancellation is a normal outcome, not an error, so it is modelled as an
/// absent asset rather than a rejected promise.
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CapturePhotoResponse {
  pub asset: Option<TempAsset>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PickAssetsResponse {
  pub assets: Vec<TempAsset>,
}

#[cfg(test)]
mod tests {
  use super::*;
  use serde_json::{json, to_value};

  fn asset(duration_ms: Option<u64>, media_kind: MediaKind) -> TempAsset {
    TempAsset {
      uri: "file:///tmp/asset".to_string(),
      media_kind,
      mime_type: "image/jpeg".to_string(),
      width: 4032,
      height: 3024,
      byte_size: 1234,
      captured_at: "2026-08-06T12:00:00.000Z".to_string(),
      duration_ms,
    }
  }

  #[test]
  fn temp_asset_uses_camel_case_and_omits_absent_duration() {
    let value = to_value(asset(None, MediaKind::Image)).unwrap();
    assert_eq!(
      value,
      json!({
        "uri": "file:///tmp/asset",
        "mediaKind": "image",
        "mimeType": "image/jpeg",
        "width": 4032,
        "height": 3024,
        "byteSize": 1234,
        "capturedAt": "2026-08-06T12:00:00.000Z",
      })
    );
    assert!(!value.as_object().unwrap().contains_key("durationMs"));
  }

  #[test]
  fn temp_asset_includes_video_duration_and_wire_enums_are_lowercase() {
    let value = to_value(asset(Some(4000), MediaKind::Video)).unwrap();
    assert_eq!(value["durationMs"], 4000);
    assert_eq!(value["mediaKind"], "video");
    assert_eq!(to_value(CameraFacing::Front).unwrap(), "front");
    assert_eq!(to_value(CameraFacing::Back).unwrap(), "back");
  }

  #[test]
  fn permission_status_matches_the_tauri_permission_vocabulary() {
    let value = to_value(PermissionStatus {
      camera: PermissionState::Granted,
      microphone: PermissionState::Prompt,
      photo_library_add: PermissionState::Denied,
    })
    .unwrap();

    assert_eq!(
      value,
      json!({
        "camera": "granted",
        "microphone": "prompt",
        "photoLibraryAdd": "denied",
      })
    );
    assert_eq!(to_value(CameraPermission::PhotoLibraryAdd).unwrap(), "photoLibraryAdd");
  }
}
