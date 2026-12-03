use tauri::{AppHandle, command, Runtime};

use crate::{models::*, Result, AuthExt};

#[command]
pub(crate) async fn authenticate<R: Runtime>(
    app_handle: AppHandle<R>,
    payload: AuthenticateArgs,
) -> Result<AuthResult> {
    app_handle.auth().authenticate(payload)
}


#[command]
pub(crate) async fn sign_in_with_apple<R: Runtime>(
    app_handle: AppHandle<R>,
    payload: SignInWithAppleArgs,
) -> Result<SignInWithAppleResult> {
    app_handle.auth().sign_in_with_apple(payload)
}
