//
//  VoltraAlarmWidget.swift
//
//  Plugin-owned source copied into the consumer's widget extension by
//  tauri-plugin-voltra/generator/sync-apple.ts when the consumer config sets
//  `alarmKit`. Do not edit the copy.
//
//  Renders AlarmKit's countdown and paused Live Activity
//  (`AlarmAttributes<AlarmKitPluginMetadata>`, from @inkibra/tauri-plugin-alarm-kit)
//  with Voltra. The layouts come from the alarm's metadata: `presentation` is a
//  JSON object `{"countdown": <payload>, "paused"?: <payload>, "alert"?: <payload>,
//  "controls"?: {placement, diameter, primaryStyle, stopTint}}` whose payload values are
//  base64 Brotli Voltra Live Activity payloads, written by the app when it
//  schedules the alarm (`encodeVoltraAlarmPresentation`). AlarmKit only knows
//  the live times, so this view fills them in before rendering:
//
//  - the number 4102444800000 (`VOLTRA_ALARM_FIRE_AT_MS`) becomes the alarm's
//    current fire time in epoch milliseconds (use it as a Timer `endAtMs`);
//  - the text `{{alarm.remaining}}` becomes the remaining time while paused.
//
//  Pause/resume and stop are native buttons (App Intents) styled by `controls`
//  (`VoltraAlarmControls` in alarm-presentation.ts), on the side it names
//  (default trailing); in the expanded island they take that side's region.
//  Without a usable presentation the plain view is shown.
//

import ActivityKit
import AlarmKit
import AppIntents
import Foundation
import SwiftUI
import VoltraWidget
import WidgetKit

private typealias AlarmContext = ActivityViewContext<AlarmAttributes<AlarmKitPluginMetadata>>

struct VoltraAlarmWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlarmAttributes<AlarmKitPluginMetadata>.self) { context in
      VoltraAlarmLockScreen(context: context)
    } dynamicIsland: { context in
      let layout = VoltraAlarmLayout.resolve(context)
      let controls = VoltraAlarmControlsConfig.resolve(context).placement
      let island = DynamicIsland {
        // The controls take one side (the layout's `controls`); the layout's
        // region on that side is not used. Priority gives the other side, where
        // the countdown goes, the width the controls don't need.
        DynamicIslandExpandedRegion(.leading, priority: controls == .leading ? 0 : 1) {
          if controls == .leading {
            VoltraAlarmIslandControls(context: context, edge: .leading)
          } else {
            layout.view(.islandExpandedLeading, context) {
              VoltraAlarmFallbackCountdown(context: context, alignment: .leading)
            }
            .padding(.leading, 6)
            .dynamicIsland(verticalPlacement: .belowIfTooWide)
          }
        }
        DynamicIslandExpandedRegion(.trailing, priority: controls == .trailing ? 0 : 1) {
          if controls == .trailing {
            VoltraAlarmIslandControls(context: context, edge: .trailing)
          } else {
            layout.view(.islandExpandedTrailing, context) {
              VoltraAlarmFallbackCountdown(context: context, alignment: .trailing)
            }
            .padding(.trailing, 6)
            // Beside the camera the slot is narrow; let a big countdown drop
            // below the camera line where the island is full width.
            .dynamicIsland(verticalPlacement: .belowIfTooWide)
          }
        }
        DynamicIslandExpandedRegion(.center) {
          layout.view(.islandExpandedCenter, context) { EmptyView() }
        }
        DynamicIslandExpandedRegion(.bottom) {
          layout.view(.islandExpandedBottom, context) { EmptyView() }
        }
      } compactLeading: {
        layout.view(.islandCompactLeading, context) {
          Image(systemName: "alarm.fill").foregroundStyle(context.attributes.tintColor)
        }
      } compactTrailing: {
        layout.view(.islandCompactTrailing, context) {
          VoltraAlarmFallbackRemaining(context: context).frame(maxWidth: 52)
        }
      } minimal: {
        layout.view(.islandMinimal, context) {
          Image(systemName: "alarm.fill").foregroundStyle(context.attributes.tintColor)
        }
      }
      if let keyline = layout?.keylineTint, let color = voltraAlarmHexColor(keyline) {
        return island.keylineTint(color)
      }
      return island.keylineTint(context.attributes.tintColor)
    }
  }
}

/// The alarm's `presentation` JSON. Unknown or malformed fields are ignored.
private struct VoltraAlarmPresentation: Decodable {
  let countdown: String?
  let paused: String?
  let alert: String?
  let controls: Controls?

  struct Controls: Decodable {
    let placement: String?
    let diameter: Double?
    let primaryStyle: String?
    let stopTint: String?
  }

  static func decode(_ context: AlarmContext) -> VoltraAlarmPresentation? {
    guard
      let raw = context.attributes.metadata?.presentation,
      let data = raw.data(using: .utf8)
    else { return nil }
    return try? JSONDecoder().decode(VoltraAlarmPresentation.self, from: data)
  }
}

enum VoltraAlarmControlsPlacement: String {
  case leading, trailing
}

/// How the native buttons look and where they go, from the layout's
/// `controls` settings; anything missing or out of range uses the default.
struct VoltraAlarmControlsConfig {
  var placement: VoltraAlarmControlsPlacement = .trailing
  var diameter: CGFloat = 48
  var filledPrimary = false
  var stopTint: Color = .white

  fileprivate static func resolve(_ context: AlarmContext) -> VoltraAlarmControlsConfig {
    var config = VoltraAlarmControlsConfig()
    guard let controls = VoltraAlarmPresentation.decode(context)?.controls else { return config }
    if let placement = controls.placement.flatMap(VoltraAlarmControlsPlacement.init(rawValue:)) {
      config.placement = placement
    }
    if let diameter = controls.diameter, (32...60).contains(diameter) {
      config.diameter = diameter
    }
    config.filledPrimary = controls.primaryStyle == "filled"
    if let tint = controls.stopTint.flatMap(voltraAlarmHexColor) {
      config.stopTint = tint
    }
    return config
  }
}

/// The Voltra layout for the alarm's current mode, with live times filled in.
struct VoltraAlarmLayout {
  static let fireAtPlaceholder = "4102444800000"
  static let remainingPlaceholder = "{{alarm.remaining}}"

  let payload: VoltraLiveActivityPayload

  var keylineTint: String? { payload.keylineTint }
  var backgroundTint: String? { payload.activityBackgroundTint }

  fileprivate static func resolve(_ context: AlarmContext) -> VoltraAlarmLayout? {
    guard let presentation = VoltraAlarmPresentation.decode(context) else { return nil }

    var fireAt = Date.now
    var remaining: TimeInterval = 0
    let encoded: String?
    switch context.state.mode {
    case .countdown(let countdown):
      fireAt = countdown.fireDate
      encoded = presentation.countdown
    case .paused(let paused):
      remaining = max(0, paused.totalCountdownDuration - paused.previouslyElapsedDuration)
      encoded = presentation.paused ?? presentation.countdown
    default:
      // Alerting: iOS draws the alarm itself; only an explicit layout replaces
      // the plain title-and-Stop view here.
      encoded = presentation.alert
    }
    guard
      let encoded,
      var json = try? BrotliCompression.decompress(base64String: encoded)
    else { return nil }
    json = json
      .replacingOccurrences(of: fireAtPlaceholder, with: String(Int64(fireAt.timeIntervalSince1970 * 1000)))
      .replacingOccurrences(
        of: remainingPlaceholder,
        with: Duration.seconds(remaining).formatted(.time(pattern: .minuteSecond))
      )
    guard let payload = try? VoltraLiveActivityPayload(jsonString: json), !payload.isUnsupportedVersion
    else { return nil }
    return VoltraAlarmLayout(payload: payload)
  }

  fileprivate func node(_ region: VoltraRegion) -> VoltraNode? {
    guard let nodes = payload.regions[region], !nodes.isEmpty else { return nil }
    return nodes.count == 1 ? nodes[0] : .array(nodes)
  }
}

/// `#RRGGBB` or `#RRGGBBAA`, as the Voltra renderers emit for tints. Voltra's
/// own parser is internal to its module.
private func voltraAlarmHexColor(_ value: String) -> Color? {
  let hex = value.hasPrefix("#") ? String(value.dropFirst()) : value
  guard hex.count == 6 || hex.count == 8, let raw = UInt64(hex, radix: 16) else { return nil }
  let rgba = hex.count == 6 ? (raw << 8) | 0xFF : raw
  return Color(
    .sRGB,
    red: Double((rgba >> 24) & 0xFF) / 255,
    green: Double((rgba >> 16) & 0xFF) / 255,
    blue: Double((rgba >> 8) & 0xFF) / 255,
    opacity: Double(rgba & 0xFF) / 255
  )
}

private extension Optional where Wrapped == VoltraAlarmLayout {
  /// The Voltra region if the layout defines it, otherwise `fallback`.
  @ViewBuilder
  func view<Fallback: View>(
    _ region: VoltraRegion,
    _ context: AlarmContext,
    @ViewBuilder fallback: () -> Fallback
  ) -> some View {
    if let node = self?.node(region) {
      Voltra(root: node, activityId: context.activityID)
    } else {
      fallback()
    }
  }
}

private struct VoltraAlarmLockScreen: View {
  let context: AlarmContext

  var body: some View {
    let layout = VoltraAlarmLayout.resolve(context)
    let controls = VoltraAlarmControlsConfig.resolve(context).placement
    HStack(alignment: .center, spacing: 12) {
      if controls == .leading {
        VoltraAlarmControls(context: context).padding(.leading, 12)
      }
      layout.view(.lockScreen, context) {
        HStack(spacing: 12) {
          Image(systemName: "alarm.fill")
            .font(.title2)
            .foregroundStyle(context.attributes.tintColor)
          VoltraAlarmFallbackTitle(context: context).font(.headline)
          Spacer()
          VoltraAlarmFallbackRemaining(context: context).font(.largeTitle.monospacedDigit())
        }
        .padding()
      }
      if controls == .trailing {
        VoltraAlarmControls(context: context).padding(.trailing, 12)
      }
    }
    .activityBackgroundTint(layout?.backgroundTint.flatMap(voltraAlarmHexColor))
  }
}

private struct VoltraAlarmIslandControls: View {
  let context: AlarmContext
  let edge: HorizontalEdge

  var body: some View {
    VoltraAlarmControls(context: context)
      .fixedSize()
      .frame(maxHeight: .infinity)
      .padding(edge == .leading ? .leading : .trailing, 6)
      .dynamicIsland(verticalPlacement: .belowIfTooWide)
  }
}

private struct VoltraAlarmFallbackCountdown: View {
  let context: AlarmContext
  let alignment: HorizontalAlignment

  var body: some View {
    VStack(alignment: alignment, spacing: 0) {
      VoltraAlarmFallbackTitle(context: context)
        .font(.footnote)
        .foregroundStyle(.secondary)
      VoltraAlarmFallbackRemaining(context: context)
        .font(.system(size: 40, weight: .light).monospacedDigit())
        .foregroundStyle(context.attributes.tintColor)
    }
  }
}

private struct VoltraAlarmFallbackTitle: View {
  let context: AlarmContext

  var body: some View {
    let presentation = context.attributes.presentation
    switch context.state.mode {
    case .countdown:
      Text(presentation.countdown?.title ?? presentation.alert.title)
    case .paused:
      Text(presentation.paused?.title ?? presentation.alert.title)
    default:
      Text(presentation.alert.title)
    }
  }
}

private struct VoltraAlarmFallbackRemaining: View {
  let context: AlarmContext

  var body: some View {
    switch context.state.mode {
    case .countdown(let countdown):
      Text(timerInterval: Date.now...countdown.fireDate, countsDown: true)
    case .paused(let paused):
      Text(
        Duration.seconds(max(0, paused.totalCountdownDuration - paused.previouslyElapsedDuration))
          .formatted(.time(pattern: .minuteSecond))
      )
    default:
      EmptyView()
    }
  }
}

/// Pause or resume, and stop, as App Intents from @inkibra/tauri-plugin-alarm-kit,
/// styled by the layout's `controls` settings. `tinted` (the default) is a
/// translucent tint circle with the symbol in the tint, like the system's own
/// Live Activity controls; `filled` is a solid tint circle.
private struct VoltraAlarmControls: View {
  let context: AlarmContext

  var body: some View {
    let id = context.state.alarmID.uuidString
    let presentation = context.attributes.presentation
    let config = VoltraAlarmControlsConfig.resolve(context)
    let tint = context.attributes.tintColor
    let primary = config.filledPrimary
      ? (ink: voltraAlarmInk(on: tint), fill: tint)
      : (ink: tint, fill: tint.opacity(0.25))
    HStack(spacing: config.diameter * 0.2) {
      switch context.state.mode {
      case .countdown:
        if let pause = presentation.countdown?.pauseButton {
          Button(intent: AlarmKitPauseIntent(alarmID: id)) {
            VoltraAlarmControlLabel(
              text: pause.text, symbol: pause.systemImageName,
              ink: primary.ink, fill: primary.fill, diameter: config.diameter
            )
          }
        }
      case .paused:
        if let resume = presentation.paused?.resumeButton {
          Button(intent: AlarmKitResumeIntent(alarmID: id)) {
            VoltraAlarmControlLabel(
              text: resume.text, symbol: resume.systemImageName,
              ink: primary.ink, fill: primary.fill, diameter: config.diameter
            )
          }
        }
      default:
        EmptyView()
      }
      Button(intent: AlarmKitStopIntent(alarmID: id)) {
        VoltraAlarmControlLabel(
          text: presentation.alert.stopButton.text,
          symbol: "xmark",
          ink: config.stopTint,
          fill: config.stopTint.opacity(0.2),
          diameter: config.diameter
        )
      }
    }
    .buttonStyle(.plain)
  }
}

private struct VoltraAlarmControlLabel: View {
  let text: LocalizedStringResource
  let symbol: String
  let ink: Color
  let fill: Color
  let diameter: CGFloat

  var body: some View {
    Image(systemName: symbol)
      .font(.system(size: diameter * 0.42, weight: .semibold))
      .foregroundStyle(ink)
      .frame(width: diameter, height: diameter)
      .background(Circle().fill(fill))
      .accessibilityLabel(Text(text))
  }
}

/// Black on a light tint (such as a neon accent), white on a dark one.
private func voltraAlarmInk(on tint: Color) -> Color {
  let rgb = tint.resolve(in: EnvironmentValues())
  let luminance = 0.2126 * rgb.linearRed + 0.7152 * rgb.linearGreen + 0.0722 * rgb.linearBlue
  return luminance > 0.4 ? .black : .white
}
