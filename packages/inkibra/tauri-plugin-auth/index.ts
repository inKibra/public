import { invoke } from '@tauri-apps/api/core';

export type AuthenticateArgs = {
  authUrl: string;
  callbackScheme: string;
};

export type AuthResult = {
  success: boolean;
  token?: string;
  error?: string;
};

export async function authenticate(
  args: AuthenticateArgs,
): Promise<AuthResult> {
  return await invoke('plugin:auth|authenticate', { payload: args });
}

export type SignInWithAppleArgs = {
  /** SHA-256 (hex) of the raw nonce the server will be shown. */
  nonce: string;
};

/** What the native Sign in with Apple sheet returned. */
export type SignInWithAppleResult =
  | {
      status: 'authorized';
      identityToken: string;
      /** Apple's stable user identifier (the token's `sub`). */
      user: string;
      /** Shared on first authorization only; may be a Hide My Email relay. */
      email?: string;
      /** Shared on first authorization only. */
      fullName?: string;
    }
  | { status: 'cancelled' }
  | { status: 'failed'; error: string };

export async function signInWithApple(
  args: SignInWithAppleArgs,
): Promise<SignInWithAppleResult> {
  return await invoke('plugin:auth|sign_in_with_apple', { payload: args });
}
