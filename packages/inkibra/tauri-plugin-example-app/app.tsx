import { authenticate } from '@inkibra/tauri-plugin-auth';
import {
  capturePhoto,
  checkPermissions as checkCameraPermissions,
  type PermissionStatus,
  pickAssets,
  requestPermissions as requestCameraPermissions,
  saveToPhotos,
  type TempAsset,
} from '@inkibra/tauri-plugin-camera';
import { showContextMenu } from '@inkibra/tauri-plugin-context-menu';
import {
  checkPermissions,
  getCurrentPosition,
  requestPermissions,
  watchPosition,
} from '@inkibra/tauri-plugin-geolocation';
import {
  impactFeedback,
  notificationFeedback,
} from '@inkibra/tauri-plugin-haptic-feedback';
import {
  fetchProducts,
  purchaseProduct,
  restorePurchases,
} from '@inkibra/tauri-plugin-iap';
import { showMap } from '@inkibra/tauri-plugin-map-display';
import {
  checkPermissions as checkNotificationsPermissions,
  checkRegistrationStatus,
  registerForRemoteNotifications,
  requestPermissions as requestNotificationsPermissions,
  watchNotifications,
} from '@inkibra/tauri-plugin-notifications';
import { register } from '@inkibra/tauri-plugin-ota';
import { invoke } from '@tauri-apps/api/core';
import React, { useState } from 'react';
import ReactDOM from 'react-dom/client';

function CameraDemo() {
  const [assets, setAssets] = useState<TempAsset[]>([]);
  const [status, setStatus] = useState('idle');

  const run = async (label: string, action: () => Promise<TempAsset[]>) => {
    setStatus(`${label}: running`);
    try {
      const result = await action();
      setAssets(result);
      setStatus(
        result.length === 0
          ? `${label}: cancelled`
          : `${label}: ${result.length} asset(s)`,
      );
    } catch (cause) {
      setStatus(
        `${label}: error ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };

  const showPermissions = async (
    label: string,
    action: () => Promise<PermissionStatus>,
  ) => {
    setStatus(`${label}: running`);
    try {
      const result = await action();
      setStatus(
        `${label}: camera=${result.camera} mic=${result.microphone} photosAdd=${result.photoLibraryAdd}`,
      );
    } catch (cause) {
      setStatus(
        `${label}: error ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  };

  return (
    <section>
      <h2>Camera</h2>
      <button
        onClick={() =>
          showPermissions('checkPermissions', checkCameraPermissions)
        }
      >
        Check Permissions
      </button>
      <button
        onClick={() =>
          showPermissions('requestPermissions', () =>
            requestCameraPermissions(['camera', 'microphone']),
          )
        }
      >
        Request Permissions
      </button>
      <button
        onClick={() =>
          run('capturePhoto', async () => {
            const asset = await capturePhoto({ facing: 'back' });
            // The contract is an explicit null for a dismissal. `undefined`
            // would mean the native bridge dropped the key, which reads as a
            // cancellation and would otherwise pass unnoticed.
            if (asset === undefined) {
              throw new Error('bridge returned undefined, expected null');
            }
            return asset ? [asset] : [];
          })
        }
      >
        Capture Photo
      </button>
      <button
        onClick={() =>
          run('recordVideo', async () => {
            const asset = await capturePhoto({
              mediaKinds: ['video'],
              videoQuality: 'iframe1280x720',
              videoMaxDurationSeconds: 15,
            });
            if (asset === undefined) {
              throw new Error('bridge returned undefined, expected null');
            }
            return asset ? [asset] : [];
          })
        }
      >
        Record Video
      </button>
      <button onClick={() => run('pickAssets', () => pickAssets({ limit: 3 }))}>
        Pick Photos
      </button>
      <button
        onClick={() =>
          run('pickMedia', () =>
            pickAssets({
              limit: 3,
              mediaKinds: ['image', 'video'],
              orderedSelection: true,
            }),
          )
        }
      >
        Pick Photos + Videos
      </button>
      <p data-testid="camera-status">{status}</p>
      {assets.map((asset) => (
        <figure key={asset.uri}>
          <figcaption>
            {asset.mediaKind} · {asset.width}x{asset.height} · {asset.byteSize}{' '}
            bytes · {asset.mimeType}
            {asset.durationMs == null ? '' : ` · ${asset.durationMs}ms`}
          </figcaption>
          <button
            onClick={async () => {
              setStatus('saveToPhotos: running');
              try {
                await saveToPhotos(asset.uri);
                setStatus('saveToPhotos: saved');
              } catch (cause) {
                setStatus(
                  `saveToPhotos: error ${cause instanceof Error ? cause.message : String(cause)}`,
                );
              }
            }}
          >
            Save to Photos
          </button>
        </figure>
      ))}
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
      <h1>Hello World</h1>
      <CameraDemo />
      <button
        onClick={async () => {
          const selectedId = await showContextMenu([
            {
              title: 'Hello',
              id: 'hello',
            },
          ]);
          console.log('selectedId', selectedId);
        }}
      >
        Show Context Menu
      </button>
      <button
        onClick={async () => {
          const showMapResponse = await showMap({
            region: {
              latitude: 37.7749295,
              longitude: -122.419416,
              latitudeDelta: 0.01,
              longitudeDelta: 0.01,
            },
            style: 'dark',
            mapType: 'mutedStandard',
            poiFilter: ['landmark'],
            showBuildings: true,
            showTraffic: false,
            cameraPitch: 45,
          });
          console.log('showMapResponse', showMapResponse);
        }}
      >
        Show Map
      </button>
      <button
        onClick={async () => {
          const impactFeedbackResponse = await impactFeedback('heavy');
          console.log('impactFeedbackResponse', impactFeedbackResponse);
        }}
      >
        Impact Feedback
      </button>
      <button
        onClick={async () => {
          const notificationFeedbackResponse =
            await notificationFeedback('success');
          console.log(
            'notificationFeedbackResponse capability',
            notificationFeedbackResponse.success,
          );
        }}
      >
        Notification Feedback
      </button>
      <button
        onClick={async () => {
          let permissionsStatus = await checkPermissions();
          if (permissionsStatus.location !== 'granted') {
            permissionsStatus = await requestPermissions(['location'], true);
          }
          if (permissionsStatus.location === 'denied') {
            console.log('Location permission denied');
            return;
          }
          const currentPosition = await getCurrentPosition();
          console.log('currentPosition', currentPosition);
        }}
      >
        Get Current Position
      </button>
      <button
        onClick={async () => {
          const watchId = await watchPosition(
            {
              enableHighAccuracy: true,
              timeout: 10000,
              maximumAge: 10000,
              requestUpdatesInBackground: true,
            },
            (position) => {
              console.log('position', position);
            },
          );
          console.log('watchId', watchId);
        }}
      >
        Watch Position
      </button>
      <button
        onClick={async () => {
          const products = await fetchProducts(['sub_example']);
          console.log('products', products);
        }}
      >
        Fetch Products
      </button>
      <button
        onClick={async () => {
          const purchaseResponse = await purchaseProduct('sub_example');
          console.log('purchaseResponse', purchaseResponse);
        }}
      >
        Purchase Product
      </button>
      <button
        onClick={async () => {
          const restorePurchasesResponse = await restorePurchases();
          console.log('restorePurchasesResponse', restorePurchasesResponse);
        }}
      >
        Restore Purchases
      </button>
      <button
        onClick={async () => {
          const authenticateResponse = await authenticate({
            authUrl: 'https://example.inkibra.dev/auth-start',
            callbackScheme: 'nk-example',
          });
          console.log('authenticateResponse', authenticateResponse);
        }}
      >
        Authenticate
      </button>
      <button
        onClick={async () => {
          const checkNotificationsPermissionsResponse =
            await checkNotificationsPermissions();
          console.log(
            'checkNotificationsPermissionsResponse',
            checkNotificationsPermissionsResponse,
          );
        }}
      >
        Check Notifications Permissions
      </button>
      <button
        onClick={async () => {
          const requestNotificationsPermissionsResponse =
            await requestNotificationsPermissions();
          console.log(
            'requestNotificationsPermissionsResponse',
            requestNotificationsPermissionsResponse,
          );
        }}
      >
        Request Notifications Permissions
      </button>
      <button
        onClick={async () => {
          const registerForRemoteNotificationsResponse =
            await registerForRemoteNotifications();
          console.log(
            'registerForRemoteNotificationsResponse',
            registerForRemoteNotificationsResponse,
          );
        }}
      >
        Register for Remote Notifications
      </button>
      <button
        onClick={async () => {
          const checkRegistrationStatusResponse =
            await checkRegistrationStatus();
          console.log(
            'checkRegistrationStatusResponse',
            checkRegistrationStatusResponse,
          );
        }}
      >
        Check Registration Status
      </button>
      <button
        onClick={async () => {
          await watchNotifications((event) => {
            console.log('watchNotificationsResponse', event);
          });
        }}
      >
        Watch Notifications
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

register(async () => {
  console.log('Rust console attached.');
  console.log(await invoke('greet', { name: 'inKibra' }));
  render();
});
