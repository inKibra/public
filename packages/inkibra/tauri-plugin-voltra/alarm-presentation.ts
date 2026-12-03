import {
  encodeVoltraAlarmPresentationWith,
  type VoltraAlarmLayouts,
} from './alarm-presentation-core';
import { encodeLiveActivityState } from './runtime';

export * from './alarm-presentation-core';

/**
 * Encodes the layouts into the opaque presentation string an alarm carries
 * (`AlarmSpec.presentation` in @inkibra/tauri-plugin-alarm-kit), with the
 * plugin's native encoder. Deterministic for the same layouts, so it is safe
 * in an alarm fingerprint.
 */
export async function encodeVoltraAlarmPresentation(
  layouts: VoltraAlarmLayouts,
): Promise<string> {
  return await encodeVoltraAlarmPresentationWith(
    layouts,
    encodeLiveActivityState,
  );
}
