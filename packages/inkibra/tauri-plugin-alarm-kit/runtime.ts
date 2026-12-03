import { invoke } from '@tauri-apps/api/core';
import { createAlarmKitClient } from './alarm-kit-client';

export * from './alarm-kit-client';

/** AlarmKit through the Tauri plugin. */
const tauri = createAlarmKitClient((command, args) =>
  invoke<unknown>(`plugin:alarm-kit|${command}`, args),
);

export const getAuthorizationStatus = tauri.getAuthorizationStatus;
/**
 * Shows the system AlarmKit permission prompt when the status is
 * `notDetermined`; otherwise resolves the existing status without prompting.
 */
export const requestAuthorization = tauri.requestAuthorization;
/** Schedules `spec`. An existing alarm with the same id is replaced. */
export const scheduleAlarm = tauri.scheduleAlarm;
export const cancelAlarm = tauri.cancelAlarm;
export const listAlarms = tauri.listAlarms;
