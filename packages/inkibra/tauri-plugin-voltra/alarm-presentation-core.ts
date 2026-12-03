import type { PlainLiveActivityJsonState } from './runtime';

/**
 * Voltra layouts for an AlarmKit alarm's Live Activity
 * (`apple-extension/alarm-kit/VoltraAlarmWidget.swift`). AlarmKit owns the
 * live times, so layouts use these placeholders and the widget fills them in:
 */

/** Use as a `Voltra.Timer` `endAtMs`; becomes the alarm's current fire time. */
export const VOLTRA_ALARM_FIRE_AT_MS = 4102444800000;

/** Use in `Voltra.Text`; becomes the remaining time while the alarm is paused. */
export const VOLTRA_ALARM_REMAINING_TEXT = '{{alarm.remaining}}';

/**
 * The native Pause/Resume and Stop buttons, drawn by the widget next to the
 * layout. AlarmKit actions must run natively, so these are settings rather
 * than Voltra nodes. Values the widget does not understand fall back to the
 * defaults.
 */
export type VoltraAlarmControls = {
  /**
   * The side the buttons take, on the Lock Screen and in the expanded island,
   * where they replace that side's region (put the countdown on the other
   * side). Default `'trailing'`.
   */
  readonly placement?: 'leading' | 'trailing';
  /** Button diameter in points, 32–60. Default 48. */
  readonly diameter?: number;
  /**
   * Pause/Resume: `'tinted'` is a translucent tint circle with the symbol in
   * the tint (like the system's own timer); `'filled'` is a solid tint circle
   * with a black or white symbol, whichever reads on the tint. Default
   * `'tinted'`.
   */
  readonly primaryStyle?: 'tinted' | 'filled';
  /** `#RRGGBB` for Stop's symbol, on a translucent circle of the same color. Default white. */
  readonly stopTint?: string;
};

export type VoltraAlarmLayouts = {
  /** Counting down (also shown for a snooze countdown). */
  readonly countdown: PlainLiveActivityJsonState;
  /** Paused. Falls back to `countdown` when absent. */
  readonly paused?: PlainLiveActivityJsonState;
  /** Ringing. iOS draws the alarm itself; absent, the activity shows a plain title and Stop. */
  readonly alert?: PlainLiveActivityJsonState;
  /** The native Pause/Resume and Stop buttons. All fields are optional. */
  readonly controls?: VoltraAlarmControls;
};

/**
 * Encodes the layouts into the opaque presentation string an alarm carries
 * (`AlarmSpec.presentation` in @inkibra/tauri-plugin-alarm-kit): a JSON object
 * of base64 Brotli Voltra payloads, each encoded by `encode` (natively, like
 * Live Activity state: the plugin's command, or a host that runs the plugin's
 * encoder without Tauri). Deterministic for the same layouts, so it is safe
 * in an alarm fingerprint.
 */
export async function encodeVoltraAlarmPresentationWith(
  layouts: VoltraAlarmLayouts,
  encode: (
    layout: PlainLiveActivityJsonState,
  ) => Promise<{ readonly uiJsonData: string }>,
): Promise<string> {
  const encoded: Partial<Record<'countdown' | 'paused' | 'alert', string>> = {};
  for (const mode of ['countdown', 'paused', 'alert'] as const) {
    const layout = layouts[mode];
    if (layout !== undefined) encoded[mode] = (await encode(layout)).uiJsonData;
  }
  return JSON.stringify(
    layouts.controls === undefined
      ? encoded
      : { ...encoded, controls: layouts.controls },
  );
}
