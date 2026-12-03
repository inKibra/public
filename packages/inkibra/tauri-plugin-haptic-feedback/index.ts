import { invoke } from '@tauri-apps/api/core';

export type HapticResponse = {
  success: boolean;
};

export async function impactFeedback(
  style: 'light' | 'medium' | 'heavy',
): Promise<HapticResponse> {
  return await invoke<HapticResponse>(
    'plugin:haptic-feedback|impact_feedback',
    {
      payload: {
        style,
      },
    },
  );
}

export async function selectionFeedback(): Promise<HapticResponse> {
  return await invoke<HapticResponse>(
    'plugin:haptic-feedback|selection_feedback',
  );
}

export async function notificationFeedback(
  style: 'success' | 'warning' | 'error',
): Promise<HapticResponse> {
  return await invoke<HapticResponse>(
    'plugin:haptic-feedback|notification_feedback',
    {
      payload: {
        style,
      },
    },
  );
}
