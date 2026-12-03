import {
  type SignInWithAppleResult,
  signInWithApple,
} from '@inkibra/tauri-plugin-auth';
import { prepare, start } from '@inkibra/tauri-plugin-ota';
import { invoke } from '@tauri-apps/api/core';
import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';

/** Exercises the native Sign in with Apple sheet and shows what it returned. */
function AppleSignInDemo() {
  const [result, setResult] = useState<SignInWithAppleResult | 'running'>();
  return (
    <section>
      <button
        type="button"
        onClick={async () => {
          setResult('running');
          const digest = await crypto.subtle.digest(
            'SHA-256',
            new TextEncoder().encode(crypto.randomUUID()),
          );
          const nonce = Array.from(new Uint8Array(digest), (byte) =>
            byte.toString(16).padStart(2, '0'),
          ).join('');
          try {
            setResult(await signInWithApple({ nonce }));
          } catch (cause) {
            setResult({ status: 'failed', error: `invoke: ${String(cause)}` });
          }
        }}
      >
        Sign in with Apple
      </button>
      <p>
        {result === undefined
          ? 'apple: idle'
          : result === 'running'
            ? 'apple: running'
            : `apple: ${result.status}${
                result.status === 'failed'
                  ? ` ${result.error}`
                  : result.status === 'authorized'
                    ? ` user=${result.user} token=${result.identityToken.length}b`
                    : ''
              }`}
      </p>
    </section>
  );
}

function render() {
  const outlet = document.getElementById(
    'inkibra-tauri-plugin-testbed-app-outlet',
  );
  if (!outlet) {
    throw new Error('No outlet found');
  }
  ReactDOM.createRoot(outlet).render(
    <React.StrictMode>
      <h1>Splash Screen</h1>
      <AppleSignInDemo />

      <button
        onClick={async () => {
          const prepareResponse = await prepare(
            'https://github.com/inKibra/tauri-plugins/releases/download/ota-update/manifest-example.json',
          );
          console.log('prepareResponse', prepareResponse);
        }}
      >
        Prepare (Valid Update)
      </button>
      <button
        onClick={async () => {
          const prepareResponse = await prepare(
            'https://github.com/inKibra/tauri-plugins/releases/download/ota-update/manifest-example-invalid.json',
          );
          console.log('prepareResponse', prepareResponse);
        }}
      >
        Prepare (Invalid Update)
      </button>
      <button
        onClick={async () => {
          const startResponse = await start();
          console.log('startResponse', startResponse);
        }}
      >
        Start
      </button>
    </React.StrictMode>,
  );
}

window.addEventListener('unhandledrejection', (event) => {
  console.error(
    'Unhandled rejection (promise: ',
    event.promise,
    ', reason: ',
    event.reason,
    ').',
  );
});

window.onload = async () => {
  console.log('Rust console attached.');
  console.log(await invoke('greet', { name: 'inKibra' }));
  render();
};
