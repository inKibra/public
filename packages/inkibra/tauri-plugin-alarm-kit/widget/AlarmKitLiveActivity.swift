// The plugin's plain SwiftUI view for an alarm's Live Activity, for consumers
// that don't render their own (ToneTempo renders with Voltra instead; see
// `tauri-plugin-voltra/apple-extension/alarm-kit`). Compiled into the
// consumer's widget extension together with `ios/Shared`, which defines
// `AlarmKitPluginMetadata` and the pause/resume/stop intents.
//
// The consumer extension supplies its own `@main` WidgetBundle that lists
// `AlarmKitLiveActivityWidget()`.

import ActivityKit
import AlarmKit
import AppIntents
import SwiftUI
import WidgetKit

struct AlarmKitLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    ActivityConfiguration(for: AlarmAttributes<AlarmKitPluginMetadata>.self) { context in
      HStack(alignment: .center, spacing: 12) {
        Image(systemName: "alarm.fill")
          .font(.title2)
          .foregroundStyle(context.attributes.tintColor)
        AlarmKitTitle(attributes: context.attributes, state: context.state)
          .font(.headline)
        Spacer()
        AlarmKitRemaining(state: context.state)
          .font(.largeTitle.monospacedDigit())
        AlarmKitControls(attributes: context.attributes, state: context.state)
      }
      .padding()
    } dynamicIsland: { context in
      DynamicIsland {
        DynamicIslandExpandedRegion(.leading) {
          AlarmKitControls(attributes: context.attributes, state: context.state)
            .fixedSize()
            .frame(maxHeight: .infinity)
            .padding(.leading, 6)
            .dynamicIsland(verticalPlacement: .belowIfTooWide)
        }
        // Priority gives the countdown the width the controls don't need.
        DynamicIslandExpandedRegion(.trailing, priority: 1) {
          VStack(alignment: .trailing, spacing: 0) {
            AlarmKitTitle(attributes: context.attributes, state: context.state)
              .font(.footnote)
              .foregroundStyle(.secondary)
            AlarmKitRemaining(state: context.state)
              .font(.system(size: 40, weight: .light).monospacedDigit())
              .foregroundStyle(context.attributes.tintColor)
          }
          .padding(.trailing, 6)
          .dynamicIsland(verticalPlacement: .belowIfTooWide)
        }
      } compactLeading: {
        Image(systemName: "alarm.fill").foregroundStyle(context.attributes.tintColor)
      } compactTrailing: {
        AlarmKitRemaining(state: context.state)
          .monospacedDigit()
          .frame(maxWidth: 52)
      } minimal: {
        Image(systemName: "alarm.fill").foregroundStyle(context.attributes.tintColor)
      }
      .keylineTint(context.attributes.tintColor)
    }
  }
}

private struct AlarmKitTitle: View {
  let attributes: AlarmAttributes<AlarmKitPluginMetadata>
  let state: AlarmPresentationState

  var body: some View {
    switch state.mode {
    case .countdown:
      Text(attributes.presentation.countdown?.title ?? attributes.presentation.alert.title)
    case .paused:
      Text(attributes.presentation.paused?.title ?? attributes.presentation.alert.title)
    default:
      Text(attributes.presentation.alert.title)
    }
  }
}

private struct AlarmKitRemaining: View {
  let state: AlarmPresentationState

  var body: some View {
    switch state.mode {
    case .countdown(let countdown):
      Text(timerInterval: Date.now...countdown.fireDate, countsDown: true)
    case .paused(let paused):
      let remaining = max(0, paused.totalCountdownDuration - paused.previouslyElapsedDuration)
      Text(Duration.seconds(remaining).formatted(.time(pattern: .minuteSecond)))
    default:
      EmptyView()
    }
  }
}

/// Pause or resume, and stop. Labels and symbols come from the alarm's own
/// presentation (the spec's `countdown.pauseLabel` / `resumeLabel`). Styled
/// like the system's Live Activity controls: a translucent tint circle for the
/// main action, translucent gray for Stop.
struct AlarmKitControls: View {
  let attributes: AlarmAttributes<AlarmKitPluginMetadata>
  let state: AlarmPresentationState

  var body: some View {
    let id = state.alarmID.uuidString
    let tint = attributes.tintColor
    HStack(spacing: 10) {
      switch state.mode {
      case .countdown:
        if let pause = attributes.presentation.countdown?.pauseButton {
          Button(intent: AlarmKitPauseIntent(alarmID: id)) {
            AlarmKitControlLabel(text: pause.text, symbol: pause.systemImageName, ink: tint, fill: tint.opacity(0.25))
          }
        }
      case .paused:
        if let resume = attributes.presentation.paused?.resumeButton {
          Button(intent: AlarmKitResumeIntent(alarmID: id)) {
            AlarmKitControlLabel(text: resume.text, symbol: resume.systemImageName, ink: tint, fill: tint.opacity(0.25))
          }
        }
      default:
        EmptyView()
      }
      Button(intent: AlarmKitStopIntent(alarmID: id)) {
        AlarmKitControlLabel(
          text: attributes.presentation.alert.stopButton.text,
          symbol: "xmark",
          ink: .white,
          fill: Color.white.opacity(0.2)
        )
      }
    }
    .buttonStyle(.plain)
  }
}

private struct AlarmKitControlLabel: View {
  let text: LocalizedStringResource
  let symbol: String
  let ink: Color
  let fill: Color

  var body: some View {
    Image(systemName: symbol)
      .font(.system(size: 20, weight: .semibold))
      .foregroundStyle(ink)
      .frame(width: 48, height: 48)
      .background(Circle().fill(fill))
      .accessibilityLabel(Text(text))
  }
}
