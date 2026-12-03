use serde::{Deserialize, Serialize};

/// Where a shared file comes from. `File` is a `file://` URI inside the app
/// sandbox; `Remote` is an `https://` URL the plugin downloads before sharing.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "type")]
pub enum ShareMediaSource {
  File { uri: String },
  Remote { url: String, file_name: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub enum ShareImageType {
  #[serde(rename = "image/jpeg")]
  Jpeg,
  #[serde(rename = "image/png")]
  Png,
  #[serde(rename = "image/heic")]
  Heic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
pub enum ShareVideoType {
  #[serde(rename = "video/mp4")]
  Mp4,
  #[serde(rename = "video/quicktime")]
  QuickTime,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareImage {
  pub source: ShareMediaSource,
  pub mime_type: ShareImageType,
}

/// One thing to hand to another app; each kind is offered under its own UTI.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum ShareItem {
  Text {
    text: String,
  },
  Url {
    url: String,
  },
  Image {
    source: ShareMediaSource,
    mime_type: ShareImageType,
  },
  Video {
    source: ShareMediaSource,
    mime_type: ShareVideoType,
  },
  Rich {
    title: String,
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<ShareImage>,
  },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareItemsRequest {
  pub items: Vec<ShareItem>,
}

/// What the person did with the share sheet; cancelling is not an error.
#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "status")]
pub enum ShareOutcome {
  Completed {
    #[serde(skip_serializing_if = "Option::is_none")]
    activity_type: Option<String>,
  },
  Cancelled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ShareDestination {
  InstagramStories,
  Tiktok,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanShareToRequest {
  pub destination: ShareDestination,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CanShareToResponse {
  pub available: bool,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum InstagramStoriesBackground {
  Image {
    source: ShareMediaSource,
    mime_type: ShareImageType,
  },
  Video {
    source: ShareMediaSource,
    mime_type: ShareVideoType,
  },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstagramStoriesSticker {
  pub source: ShareMediaSource,
  pub mime_type: ShareImageType,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InstagramStoriesRequest {
  pub app_id: String,
  pub background: InstagramStoriesBackground,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub sticker: Option<InstagramStoriesSticker>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub top_color: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub bottom_color: Option<String>,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub content_url: Option<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShareVideo {
  pub source: ShareMediaSource,
  pub mime_type: ShareVideoType,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "kind")]
pub enum TikTokMedia {
  Image { items: Vec<ShareImage> },
  Video { items: [ShareVideo; 1] },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TikTokFormat {
  Default,
  GreenScreen,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TikTokShareRequest {
  pub redirect_uri: String,
  pub media: TikTokMedia,
  #[serde(skip_serializing_if = "Option::is_none")]
  pub format: Option<TikTokFormat>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", rename_all_fields = "camelCase", tag = "status")]
pub enum TikTokShareOutcome {
  Shared,
  Cancelled,
  Failed {
    error_code: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    description: Option<String>,
  },
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TikTokRedirectRequest {
  pub url: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TikTokRedirectResponse {
  pub handled: bool,
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn share_items_round_trip_the_guest_wire_shape() {
    let wire = serde_json::json!({
      "items": [
        { "kind": "text", "text": "Leg day done" },
        { "kind": "url", "url": "https://tonetempo.com/tt/routines/1" },
        {
          "kind": "image",
          "source": { "type": "file", "uri": "file:///tmp/card.png" },
          "mimeType": "image/png"
        },
        {
          "kind": "video",
          "source": {
            "type": "remote",
            "url": "https://c.inkibra.com/recap.mp4",
            "fileName": "recap.mp4"
          },
          "mimeType": "video/mp4"
        },
        {
          "kind": "rich",
          "title": "Morning run",
          "url": "https://tonetempo.com/tt/u/1",
          "image": {
            "source": { "type": "file", "uri": "file:///tmp/og.jpg" },
            "mimeType": "image/jpeg"
          }
        },
        { "kind": "rich", "title": "No preview", "url": "https://tonetempo.com" }
      ]
    });
    let request: ShareItemsRequest = serde_json::from_value(wire.clone()).unwrap();
    assert_eq!(request.items.len(), 6);
    assert!(matches!(
      request.items[3],
      ShareItem::Video { mime_type: ShareVideoType::Mp4, .. }
    ));
    assert_eq!(serde_json::to_value(&request).unwrap(), wire);
  }

  #[test]
  fn unknown_kinds_and_types_are_rejected() {
    assert!(serde_json::from_value::<ShareItem>(serde_json::json!({
      "kind": "audio", "url": "https://x"
    }))
    .is_err());
    assert!(serde_json::from_value::<ShareItem>(serde_json::json!({
      "kind": "image",
      "source": { "type": "file", "uri": "file:///a.gif" },
      "mimeType": "image/gif"
    }))
    .is_err());
  }

  #[test]
  fn tiktok_video_shares_carry_exactly_one_video() {
    let two = serde_json::json!({
      "redirectUri": "https://tonetempo.com/tt/share/tiktok",
      "media": { "kind": "video", "items": [
        { "source": { "type": "file", "uri": "file:///a.mp4" }, "mimeType": "video/mp4" },
        { "source": { "type": "file", "uri": "file:///b.mp4" }, "mimeType": "video/mp4" }
      ] }
    });
    assert!(serde_json::from_value::<TikTokShareRequest>(two).is_err());
  }

  #[test]
  fn outcomes_serialize_as_the_guest_union() {
    assert_eq!(
      serde_json::to_value(ShareOutcome::Cancelled).unwrap(),
      serde_json::json!({ "status": "cancelled" })
    );
    assert_eq!(
      serde_json::to_value(TikTokShareOutcome::Failed {
        error_code: -2,
        description: None
      })
      .unwrap(),
      serde_json::json!({ "status": "failed", "errorCode": -2 })
    );
    assert_eq!(
      serde_json::to_value(CanShareToRequest {
        destination: ShareDestination::InstagramStories
      })
      .unwrap(),
      serde_json::json!({ "destination": "instagram-stories" })
    );
  }
}
