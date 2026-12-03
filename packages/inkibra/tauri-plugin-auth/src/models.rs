use serde::{Deserialize, Serialize};

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthenticateArgs {
  pub auth_url: String,
  pub callback_scheme: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResult {
  pub success: bool,
  pub token: Option<String>,
  pub error: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SignInWithAppleArgs {
  /// SHA-256 (hex) of the caller's raw nonce; Apple signs it into the identity token.
  pub nonce: String,
}

/// What the Sign in with Apple sheet returned. Mirrors `SignInWithAppleResult` in index.ts.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum SignInWithAppleResult {
  #[serde(rename_all = "camelCase")]
  Authorized {
    identity_token: String,
    user: String,
    // Absent, not `null`: index.ts declares these optional, and the server's
    // `fullName` is a string or nothing (Apple shares it only the first time).
    #[serde(skip_serializing_if = "Option::is_none")]
    email: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    full_name: Option<String>,
  },
  Cancelled,
  Failed { error: String },
}

#[cfg(test)]
mod tests {
  use super::SignInWithAppleResult;

  #[test]
  fn a_later_authorization_omits_the_email_and_name_apple_did_not_share() {
    let later = SignInWithAppleResult::Authorized {
      identity_token: "token".into(),
      user: "apple-user".into(),
      email: None,
      full_name: None,
    };
    assert_eq!(
      serde_json::to_value(&later).unwrap(),
      serde_json::json!({ "status": "authorized", "identityToken": "token", "user": "apple-user" })
    );
    let first = SignInWithAppleResult::Authorized {
      identity_token: "token".into(),
      user: "apple-user".into(),
      email: Some("ada@example.com".into()),
      full_name: Some("Ada Lovelace".into()),
    };
    assert_eq!(
      serde_json::to_value(&first).unwrap()["fullName"],
      serde_json::json!("Ada Lovelace")
    );
  }
}
