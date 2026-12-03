use serde_json::{json, Value};
use tauri_plugin_voltra::{
  EncodeLiveActivityStateRequest, EncodeLiveActivityStateResponse, EndLiveActivityRequest, Error, LiveActivityAvailabilityRequest, LiveActivityAvailabilityResponse, LiveActivityAvailabilityUnavailableReason, LiveActivityCommandResponse, NativeEncodeLiveActivityStateResponse, NativeLiveActivityAvailabilityResponse, NativeLiveActivityCommandResponse, NativeSetWidgetStateResponse, SetWidgetStateRequest, SetWidgetStateResponse, WidgetStorageKeys,
};

fn assert_no_token_fields(value: &Value) {
  const FORBIDDEN: &[&str] = &[
    "token",
    "pushToken",
    "pushToStartToken",
    "updateToken",
    "activityUpdateToken",
    "inputPushToken",
    "input-push-token",
    "apnsToken",
    "bearerSecret",
    "proofBearerSecret",
  ];
  match value {
    Value::Object(fields) => {
      for field in FORBIDDEN {
        assert!(!fields.contains_key(*field), "forbidden token field {field} in {value}");
      }
      for nested in fields.values() {
        assert_no_token_fields(nested);
      }
    }
    Value::Array(items) => {
      for nested in items {
        assert_no_token_fields(nested);
      }
    }
    _ => {}
  }
}

#[test]
fn live_activity_requests_use_guest_contract_field_names_without_token_fields() {
  let serialized = json!({
    "start": serde_json::from_value::<tauri_plugin_voltra::StartLiveActivityRequest>(json!({
      "activityName": "ToneTempo Live",
      "deepLinkUrl": "nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123",
      "state": { "uiJsonData": "BASE64_BROTLI_START" },
      "staleDateMillis": 1_785_283_201_000_i64,
      "relevanceScore": 0.75
    }))
    .expect("start request should deserialize"),
    "update": serde_json::from_value::<tauri_plugin_voltra::UpdateLiveActivityRequest>(json!({
      "activityId": "activity-start-123",
      "state": { "uiJsonData": "BASE64_BROTLI_UPDATE" },
      "staleDateMillis": 1_785_283_202_000_i64,
      "relevanceScore": 0.5
    }))
    .expect("update request should deserialize"),
    "end": serde_json::from_value::<EndLiveActivityRequest>(json!({
      "activityId": "activity-start-123",
      "state": { "uiJsonData": "BASE64_BROTLI_END" },
      "dismissalPolicy": { "afterDateMillis": 1_785_283_260_000_i64 },
      "staleDateMillis": 1_785_283_203_000_i64,
      "relevanceScore": 0.25
    }))
    .expect("end request should deserialize"),
  });

  assert_eq!(
    serialized,
    json!({
      "start": {
        "activityName": "ToneTempo Live",
        "deepLinkUrl": "nk-tonetempo://voltra-live-activity-proof?runId=voltra-run-123",
        "state": { "uiJsonData": "BASE64_BROTLI_START" },
        "staleDateMillis": 1_785_283_201_000_i64,
        "relevanceScore": 0.75
      },
      "update": {
        "activityId": "activity-start-123",
        "state": { "uiJsonData": "BASE64_BROTLI_UPDATE" },
        "staleDateMillis": 1_785_283_202_000_i64,
        "relevanceScore": 0.5
      },
      "end": {
        "activityId": "activity-start-123",
        "state": { "uiJsonData": "BASE64_BROTLI_END" },
        "dismissalPolicy": { "afterDateMillis": 1_785_283_260_000_i64 },
        "staleDateMillis": 1_785_283_203_000_i64,
        "relevanceScore": 0.25
      },
    })
  );
  assert_no_token_fields(&serialized);
}

#[test]
fn encode_live_activity_state_contract_uses_plain_json_request_and_encoded_state_response() {
  let request: EncodeLiveActivityStateRequest = serde_json::from_value(json!({
    "uiJsonData": "{\"ls\":[{\"type\":\"text\",\"props\":{\"text\":\"Tempo 128\"}}],\"isl_exp_c\":[],\"isl_exp_l\":[],\"isl_exp_t\":[],\"isl_exp_b\":[],\"isl_cmp_l\":[],\"isl_cmp_t\":[],\"isl_min\":[]}"
  }))
  .expect("plain live activity JSON request should deserialize");
  assert_eq!(
    serde_json::to_value(request).expect("plain live activity JSON request should serialize"),
    json!({
      "uiJsonData": "{\"ls\":[{\"type\":\"text\",\"props\":{\"text\":\"Tempo 128\"}}],\"isl_exp_c\":[],\"isl_exp_l\":[],\"isl_exp_t\":[],\"isl_exp_b\":[],\"isl_cmp_l\":[],\"isl_cmp_t\":[],\"isl_min\":[]}"
    })
  );

  let response = EncodeLiveActivityStateResponse {
    ui_json_data: "BASE64_BROTLI_ENCODED_LIVE_STATE".to_owned(),
  };
  let serialized = serde_json::to_value(response).expect("encoded live activity response should serialize");
  assert_eq!(serialized, json!({ "uiJsonData": "BASE64_BROTLI_ENCODED_LIVE_STATE" }));
  assert_no_token_fields(&serialized);
}

#[test]
fn native_encode_live_activity_state_response_converts_success_and_malformed_state_error() {
  let ok: NativeEncodeLiveActivityStateResponse = serde_json::from_value(json!({
    "status": "ok",
    "uiJsonData": "BASE64_BROTLI_ENCODED_LIVE_STATE"
  }))
  .expect("native encoder success response should deserialize");
  let ok_result: Result<EncodeLiveActivityStateResponse, Error> = ok.into();
  assert_eq!(
    serde_json::to_value(ok_result.expect("native encoder ok should convert")).unwrap(),
    json!({ "uiJsonData": "BASE64_BROTLI_ENCODED_LIVE_STATE" })
  );

  let malformed: NativeEncodeLiveActivityStateResponse = serde_json::from_value(json!({
    "status": "error",
    "error": {
      "code": "malformedState",
      "message": "live activity state is not valid JSON"
    }
  }))
  .expect("native encoder malformedState response should deserialize");
  let error_result: Result<EncodeLiveActivityStateResponse, Error> = malformed.into();
  assert_eq!(
    serde_json::to_value(error_result.expect_err("malformed native encoder response should convert to structured error")).unwrap(),
    json!({
      "code": "malformedState",
      "message": "live activity state is not valid JSON"
    })
  );

  let malformed_responses = [
    json!({ "status": "ok" }),
    json!({ "status": "ok", "uiJsonData": 17 }),
    json!({ "status": "error", "error": { "code": "malformedState" } }),
  ];
  for malformed in malformed_responses {
    let parsed = serde_json::from_value::<NativeEncodeLiveActivityStateResponse>(malformed.clone());
    assert!(parsed.is_err(), "malformed native encoder response should fail closed: {malformed}");
  }
}

#[test]
fn dismissal_policy_deserializes_the_typescript_guest_shape_and_rejects_unknown_names() {
  let immediate = json!({
    "activityId": "activity-1",
    "state": { "uiJsonData": "BASE64_BROTLI_END" },
    "dismissalPolicy": "immediate"
  });
  let parsed_immediate: EndLiveActivityRequest = serde_json::from_value(immediate.clone())
    .expect("string dismissal policy should match the TypeScript guest contract");
  assert_eq!(serde_json::to_value(parsed_immediate).unwrap(), immediate);

  let after_date = json!({
    "activityId": "activity-1",
    "state": { "uiJsonData": "BASE64_BROTLI_END" },
    "dismissalPolicy": { "afterDateMillis": 1_785_283_260_000_i64 }
  });
  let parsed_after_date: EndLiveActivityRequest = serde_json::from_value(after_date.clone())
    .expect("object dismissal policy should match the TypeScript guest contract");
  assert_eq!(serde_json::to_value(parsed_after_date).unwrap(), after_date);

  let invalid = serde_json::from_value::<EndLiveActivityRequest>(json!({
    "activityId": "activity-1",
    "state": { "uiJsonData": "BASE64_BROTLI_END" },
    "dismissalPolicy": "later"
  }));
  assert!(invalid.is_err(), "unknown dismissal policy names must be malformed payloads");
}

#[test]
fn command_results_are_same_id_echoes_without_token_fields() {
  let response = LiveActivityCommandResponse { activity_id: "activity-start-123".to_owned() };
  let serialized = serde_json::to_value(response).expect("response should serialize");

  assert_eq!(serialized, json!({ "activityId": "activity-start-123" }));
  assert_no_token_fields(&serialized);
}

#[test]
fn live_activity_availability_contract_distinguishes_available_unavailable_and_desktop_fallback() {
  let request: LiveActivityAvailabilityRequest = serde_json::from_value(json!({
    "owner": { "type": "recordless.tonetempo.training" }
  }))
  .expect("availability request should deserialize the public owner shape");
  assert_eq!(
    serde_json::to_value(request).expect("availability request should serialize"),
    json!({ "owner": { "type": "recordless.tonetempo.training" } })
  );

  let available = LiveActivityAvailabilityResponse {
    available: true,
    unavailable_reason: None,
  };
  assert_eq!(
    serde_json::to_value(available).expect("available response should serialize without an unavailableReason"),
    json!({ "available": true })
  );

  let denied = LiveActivityAvailabilityResponse {
    available: false,
    unavailable_reason: Some(LiveActivityAvailabilityUnavailableReason {
      code: tauri_plugin_voltra::VoltraErrorCode::DeniedAuthorization,
      message: "Live Activities are disabled by ActivityKit authorization".to_owned(),
      minimum_ios_version: None,
    }),
  };
  assert_eq!(
    serde_json::to_value(denied).expect("denied availability response should serialize"),
    json!({
      "available": false,
      "unavailableReason": {
        "code": "deniedAuthorization",
        "message": "Live Activities are disabled by ActivityKit authorization"
      }
    })
  );

  let desktop_unsupported = LiveActivityAvailabilityResponse {
    available: false,
    unavailable_reason: Some(LiveActivityAvailabilityUnavailableReason {
      code: tauri_plugin_voltra::VoltraErrorCode::UnsupportedOs,
      message: "live activities require iOS 17.2".to_owned(),
      minimum_ios_version: Some("17.2".to_owned()),
    }),
  };
  assert_eq!(
    serde_json::to_value(desktop_unsupported).expect("desktop unsupported availability response should serialize"),
    json!({
      "available": false,
      "unavailableReason": {
        "code": "unsupportedOs",
        "message": "live activities require iOS 17.2",
        "minimumIosVersion": "17.2"
      }
    })
  );
}

#[test]
fn native_availability_response_converts_success_and_rejects_malformed_variants() {
  let available: NativeLiveActivityAvailabilityResponse = serde_json::from_value(json!({
    "status": "ok",
    "available": true
  }))
  .expect("native available response should deserialize");
  let available_result: Result<LiveActivityAvailabilityResponse, Error> = available.into();
  assert_eq!(
    serde_json::to_value(available_result.expect("native available response should convert")).unwrap(),
    json!({ "available": true })
  );

  let denied: NativeLiveActivityAvailabilityResponse = serde_json::from_value(json!({
    "status": "ok",
    "available": false,
    "unavailableReason": {
      "code": "deniedAuthorization",
      "message": "Live Activities are disabled by ActivityKit authorization"
    }
  }))
  .expect("native denied response should deserialize");
  let denied_result: Result<LiveActivityAvailabilityResponse, Error> = denied.into();
  assert_eq!(
    serde_json::to_value(denied_result.expect("native denied response should convert")).unwrap(),
    json!({
      "available": false,
      "unavailableReason": {
        "code": "deniedAuthorization",
        "message": "Live Activities are disabled by ActivityKit authorization"
      }
    })
  );

  let unsupported: NativeLiveActivityAvailabilityResponse = serde_json::from_value(json!({
    "status": "ok",
    "available": false,
    "unavailableReason": {
      "code": "unsupportedOs",
      "message": "Live Activities require iOS 17.2 or newer",
      "minimumIosVersion": "17.2"
    }
  }))
  .expect("native unsupported response should deserialize");
  let unsupported_result: Result<LiveActivityAvailabilityResponse, Error> = unsupported.into();
  assert_eq!(
    serde_json::to_value(unsupported_result.expect("native unsupported response should convert")).unwrap(),
    json!({
      "available": false,
      "unavailableReason": {
        "code": "unsupportedOs",
        "message": "Live Activities require iOS 17.2 or newer",
        "minimumIosVersion": "17.2"
      }
    })
  );

  let malformed_args: NativeLiveActivityAvailabilityResponse = serde_json::from_value(json!({
    "status": "error",
    "error": {
      "code": "malformedState",
      "message": "get live activity availability arguments are malformed"
    }
  }))
  .expect("native malformed availability args response should deserialize");
  let malformed_args_result: Result<LiveActivityAvailabilityResponse, Error> = malformed_args.into();
  assert_eq!(
    serde_json::to_value(malformed_args_result.expect_err("malformed native availability args should convert to structured error")).unwrap(),
    json!({
      "code": "malformedState",
      "message": "get live activity availability arguments are malformed"
    })
  );

  let malformed_responses = [
    json!({ "status": "ok" }),
    json!({ "status": "error", "error": { "code": "malformedState" } }),
    json!({
      "status": "ok",
      "available": false,
      "unavailableReason": {
        "code": "unsupportedOs",
        "message": "wrong live activity minimum",
        "minimumIosVersion": 17.2
      }
    }),
  ];

  for malformed in malformed_responses {
    let parsed = serde_json::from_value::<NativeLiveActivityAvailabilityResponse>(malformed.clone());
    assert!(parsed.is_err(), "malformed availability response should fail closed: {malformed}");
  }
}

#[test]
fn structured_errors_serialize_every_guest_branch() {
  let cases = [
    (
      Error::UnsupportedOs { message: "live activities require iOS 17.2".to_owned(), minimum_ios_version: "17.2".to_owned() },
      json!({
        "code": "unsupportedOs",
        "message": "live activities require iOS 17.2",
        "minimumIosVersion": "17.2",
      }),
    ),
    (
      Error::DeniedAuthorization { message: "Live Activities are disabled or denied by ActivityKit authorization".to_owned() },
      json!({
        "code": "deniedAuthorization",
        "message": "Live Activities are disabled or denied by ActivityKit authorization",
      }),
    ),
    (
      Error::MalformedState { message: "uiJsonData is not valid base64 Brotli JSON".to_owned() },
      json!({
        "code": "malformedState",
        "message": "uiJsonData is not valid base64 Brotli JSON",
      }),
    ),
    (
      Error::UnknownId { message: "Unknown Live Activity ID: activity-missing".to_owned(), activity_id: "activity-missing".to_owned() },
      json!({
        "code": "unknownId",
        "message": "Unknown Live Activity ID: activity-missing",
        "activityId": "activity-missing",
      }),
    ),
    (
      Error::UnknownWidget { message: "Unknown Voltra widget ID: missing-widget".to_owned(), widget_id: "missing-widget".to_owned() },
      json!({
        "code": "unknownWidget",
        "message": "Unknown Voltra widget ID: missing-widget",
        "widgetId": "missing-widget",
      }),
    ),
    (
      Error::MissingAppGroup { message: "Voltra App Group is not configured".to_owned() },
      json!({
        "code": "missingAppGroup",
        "message": "Voltra App Group is not configured",
      }),
    ),
    (
      Error::StorageFailure { message: "failed to synchronize".to_owned(), native_code: Some("group.com.inkibra".to_owned()) },
      json!({
        "code": "storageFailure",
        "message": "failed to synchronize",
        "nativeCode": "group.com.inkibra",
      }),
    ),
    (
      Error::NativeFailure { message: "ActivityKit request failed".to_owned(), native_code: Some("AKErrorDomain/2".to_owned()) },
      json!({
        "code": "nativeFailure",
        "message": "ActivityKit request failed",
        "nativeCode": "AKErrorDomain/2",
      }),
    ),
  ];

  for (error, expected) in cases {
    assert_eq!(serde_json::to_value(error).expect("error should serialize"), expected);
  }
}

#[test]
fn native_command_responses_convert_to_success_or_structured_error() {
  let ok: NativeLiveActivityCommandResponse = serde_json::from_value(json!({
    "status": "ok",
    "activityId": "activity-start-123"
  }))
  .expect("native ok response should deserialize");
  let ok_result: Result<LiveActivityCommandResponse, Error> = ok.into();
  assert_eq!(
    serde_json::to_value(ok_result.expect("native ok should convert to command response")).unwrap(),
    json!({ "activityId": "activity-start-123" })
  );

  let native_failure: NativeLiveActivityCommandResponse = serde_json::from_value(json!({
    "status": "error",
    "error": {
      "code": "unknownId",
      "message": "Unknown Live Activity ID: activity-missing",
      "activityId": "activity-missing"
    }
  }))
  .expect("native error response should deserialize");
  let error_result: Result<LiveActivityCommandResponse, Error> = native_failure.into();
  let error = error_result.expect_err("native error should convert to structured Rust error");
  assert_eq!(
    serde_json::to_value(error).expect("error should serialize"),
    json!({
      "code": "unknownId",
      "message": "Unknown Live Activity ID: activity-missing",
      "activityId": "activity-missing",
    })
  );
}


#[test]
fn widget_state_contract_uses_plain_json_storage_keys_and_structured_errors() {
  let parsed: SetWidgetStateRequest = serde_json::from_value(json!({
    "widgetId": "tonetempo-proof",
    "state": { "uiJsonData": "{\"small\":{}}" },
    "deepLinkUrl": "nk-tonetempo://widget?runId=voltra-run-123"
  }))
  .expect("widget state request should deserialize");
  assert_eq!(serde_json::to_value(parsed).unwrap(), json!({
    "widgetId": "tonetempo-proof",
    "state": { "uiJsonData": "{\"small\":{}}" },
    "deepLinkUrl": "nk-tonetempo://widget?runId=voltra-run-123"
  }));

  let response = SetWidgetStateResponse {
    widget_id: "tonetempo-proof".to_owned(),
    storage_keys: WidgetStorageKeys {
      widget_json: "Voltra_Widget_JSON_tonetempo-proof".to_owned(),
      widget_deep_link_url: "Voltra_Widget_DeepLinkURL_tonetempo-proof".to_owned(),
    },
    app_group_identifier: "group.com.inkibra.recordless.tonetempo".to_owned(),
    reloaded_kind: "Voltra_Widget_tonetempo-proof".to_owned(),
  };
  let serialized = serde_json::to_value(response).unwrap();
  assert_eq!(serialized, json!({
    "widgetId": "tonetempo-proof",
    "storageKeys": {
      "widgetJson": "Voltra_Widget_JSON_tonetempo-proof",
      "widgetDeepLinkUrl": "Voltra_Widget_DeepLinkURL_tonetempo-proof"
    },
    "appGroupIdentifier": "group.com.inkibra.recordless.tonetempo",
    "reloadedKind": "Voltra_Widget_tonetempo-proof"
  }));
  assert_no_token_fields(&serialized);

  let native_unsupported: NativeSetWidgetStateResponse = serde_json::from_value(json!({
    "status": "error",
    "error": {
      "code": "unsupportedOs",
      "message": "mutable Voltra widgets require iOS 14.0",
      "minimumIosVersion": "14.0"
    }
  }))
  .expect("native widget unsupported response should deserialize");
  let error_result: Result<SetWidgetStateResponse, Error> = native_unsupported.into();
  assert_eq!(
    serde_json::to_value(error_result.expect_err("unsupported widget response should convert to error")).unwrap(),
    json!({
      "code": "unsupportedOs",
      "message": "mutable Voltra widgets require iOS 14.0",
      "minimumIosVersion": "14.0"
    })
  );
}
