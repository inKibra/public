use serde_json::{json, Value};

/// Native command payloads and responses are forwarded as JSON. The guest SDK
/// owns and validates the wire contract (`native-wire.ts`); Rust only routes it.
pub type NativePayload = Value;
pub type NativeResponse = Value;

pub const MINIMUM_IOS_VERSION: &str = "26.0";

/// The `unsupportedOs` failure every command answers with off iOS.
pub fn unsupported_os_response() -> NativeResponse {
  json!({
    "status": "error",
    "error": { "code": "unsupportedOs", "minimumIosVersion": MINIMUM_IOS_VERSION },
  })
}

#[cfg(test)]
mod tests {
  use super::*;

  #[test]
  fn unsupported_os_response_matches_the_guest_wire_contract() {
    assert_eq!(
      unsupported_os_response(),
      json!({
        "status": "error",
        "error": { "code": "unsupportedOs", "minimumIosVersion": "26.0" },
      })
    );
  }
}
