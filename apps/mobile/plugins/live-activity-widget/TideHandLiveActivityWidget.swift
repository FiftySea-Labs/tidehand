import ActivityKit
import SwiftUI
import WidgetKit

// Mirrors TideHandLiveActivityAttributes from the main app module so the WidgetKit
// extension compiles standalone with an identical Codable ActivityAttributes schema.
public struct TideHandLiveActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public var status: String
    public var entityName: String
    public var detail: String
    public var runningCount: Int
    public var attentionCount: Int
    public var stepCompleted: Int
    public var stepTotal: Int
    public var deepLink: String
    public var startedAtEpochSec: Double
    public var isStale: Bool
  }

  public var cycleId: String
}

private struct TideHandLiveStyle {
  static func accentColor(for status: String) -> Color {
    switch status {
    case "attention":
      return Color(red: 0.85, green: 0.52, blue: 0.12)
    case "completed":
      return Color(red: 0.16, green: 0.62, blue: 0.36)
    case "failed":
      return Color(red: 0.80, green: 0.24, blue: 0.22)
    default:
      return Color(red: 0.79, green: 0.27, blue: 0.19)
    }
  }

  static func symbolName(for status: String) -> String {
    switch status {
    case "attention":
      return "exclamationmark.circle.fill"
    case "completed":
      return "checkmark.circle.fill"
    case "failed":
      return "xmark.circle.fill"
    default:
      return "waveform.path.ecg"
    }
  }

  static func deepLinkUrl(for raw: String) -> URL {
    if raw.hasPrefix("tidehand://"), let parsed = URL(string: raw) {
      return parsed
    }
    return URL(string: "tidehand://inbox")!
  }

  static func startedDate(from epochSec: Double) -> Date {
    guard epochSec > 0 else { return Date() }
    return Date(timeIntervalSince1970: epochSec)
  }
}

private struct LockScreenLiveActivityView: View {
  let context: ActivityViewContext<TideHandLiveActivityAttributes>

  var body: some View {
    let state = context.state
    let tint = TideHandLiveStyle.accentColor(for: state.status)
    let startedAt = TideHandLiveStyle.startedDate(from: state.startedAtEpochSec)

    VStack(alignment: .leading, spacing: 8) {
      HStack(alignment: .center, spacing: 8) {
        Image(systemName: TideHandLiveStyle.symbolName(for: state.status))
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(tint)

        Text(state.entityName)
          .font(.system(size: 14, weight: .semibold))
          .lineLimit(1)
          .privacySensitive()

        if state.runningCount > 1 && state.status == "running" {
          Text("+\(state.runningCount - 1)")
            .font(.system(size: 11, weight: .semibold))
            .foregroundStyle(.secondary)
            .monospacedDigit()
        }

        Spacer(minLength: 8)

        if state.status == "attention" && state.attentionCount > 0 {
          Text("\(state.attentionCount)")
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(tint)
            .monospacedDigit()
        } else if state.status == "running" && !context.isStale && !state.isStale {
          Text(timerInterval: startedAt...Date.distantFuture, countsDown: false)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .multilineTextAlignment(.trailing)
        }
      }

      if !state.detail.isEmpty {
        Text(state.detail)
          .font(.system(size: 13))
          .foregroundStyle(.secondary)
          .lineLimit(2)
          .privacySensitive()
      }

      if state.stepTotal > 0 {
        HStack(spacing: 8) {
          ProgressView(value: Double(min(state.stepCompleted, state.stepTotal)), total: Double(state.stepTotal))
            .tint(tint)
          Text("\(min(state.stepCompleted, state.stepTotal))/\(state.stepTotal)")
            .font(.system(size: 11, weight: .medium))
            .foregroundStyle(.secondary)
            .monospacedDigit()
        }
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 12)
    // Tap opens the target conversation or Inbox inside TideHand; never expose lock-screen L1 approval buttons.
    .widgetURL(TideHandLiveStyle.deepLinkUrl(for: state.deepLink))
  }
}

private func makeTideHandActivityConfiguration() -> ActivityConfiguration<TideHandLiveActivityAttributes> {
  ActivityConfiguration(for: TideHandLiveActivityAttributes.self) { context in
    LockScreenLiveActivityView(context: context)
  } dynamicIsland: { context in
    let state = context.state
    let tint = TideHandLiveStyle.accentColor(for: state.status)
    let startedAt = TideHandLiveStyle.startedDate(from: state.startedAtEpochSec)

    return DynamicIsland {
      DynamicIslandExpandedRegion(.leading) {
        HStack(spacing: 6) {
          Image(systemName: TideHandLiveStyle.symbolName(for: state.status))
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(tint)
          Text("TideHand")
            .font(.system(size: 12, weight: .semibold))
            .foregroundStyle(.secondary)
        }
      }

      DynamicIslandExpandedRegion(.trailing) {
        if state.status == "attention" && state.attentionCount > 0 {
          Text("\(state.attentionCount)")
            .font(.system(size: 12, weight: .bold))
            .foregroundStyle(tint)
            .monospacedDigit()
        } else if state.stepTotal > 0 {
          Text("\(min(state.stepCompleted, state.stepTotal))/\(state.stepTotal)")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(.secondary)
            .monospacedDigit()
        } else if state.status == "running" && !context.isStale && !state.isStale {
          Text(timerInterval: startedAt...Date.distantFuture, countsDown: false)
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(.secondary)
            .monospacedDigit()
            .multilineTextAlignment(.trailing)
        }
      }

      DynamicIslandExpandedRegion(.bottom) {
        VStack(alignment: .leading, spacing: 6) {
          Text(state.entityName)
            .font(.system(size: 14, weight: .semibold))
            .lineLimit(1)
            .privacySensitive()

          if !state.detail.isEmpty {
            Text(state.detail)
              .font(.system(size: 12.5))
              .foregroundStyle(.secondary)
              .lineLimit(2)
              .privacySensitive()
          }

          if state.stepTotal > 0 {
            ProgressView(value: Double(min(state.stepCompleted, state.stepTotal)), total: Double(state.stepTotal))
              .tint(tint)
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
      }
    } compactLeading: {
      Image(systemName: TideHandLiveStyle.symbolName(for: state.status))
        .font(.system(size: 13, weight: .semibold))
        .foregroundStyle(tint)
    } compactTrailing: {
      if state.status == "attention" && state.attentionCount > 0 {
        Text("\(state.attentionCount)")
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(tint)
          .monospacedDigit()
      } else if state.stepTotal > 0 {
        Text("\(min(state.stepCompleted, state.stepTotal))/\(state.stepTotal)")
          .font(.system(size: 11, weight: .semibold))
          .monospacedDigit()
      } else if state.status == "running" && !context.isStale && !state.isStale {
        Text(timerInterval: startedAt...Date.distantFuture, countsDown: false)
          .font(.system(size: 11, weight: .medium))
          .monospacedDigit()
          .frame(maxWidth: 42)
      } else {
        Image(systemName: TideHandLiveStyle.symbolName(for: state.status))
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(tint)
      }
    } minimal: {
      Image(systemName: TideHandLiveStyle.symbolName(for: state.status))
        .font(.system(size: 12, weight: .semibold))
        .foregroundStyle(tint)
    }
    .widgetURL(TideHandLiveStyle.deepLinkUrl(for: state.deepLink))
  }
}

@available(iOSApplicationExtension 18.0, *)
struct TideHandLiveActivityWidgetIOS18: Widget {
  var body: some WidgetConfiguration {
    makeTideHandActivityConfiguration()
      .supplementalActivityFamilies([.small])
  }
}

struct TideHandLiveActivityWidgetLegacy: Widget {
  var body: some WidgetConfiguration {
    makeTideHandActivityConfiguration()
  }
}

@main
struct TideHandLiveActivityWidgetBundle: WidgetBundle {
  @WidgetBundleBuilder
  var body: some Widget {
    if #available(iOSApplicationExtension 18.0, *) {
      TideHandLiveActivityWidgetIOS18()
    }
    if #unavailable(iOSApplicationExtension 18.0) {
      TideHandLiveActivityWidgetLegacy()
    }
  }
}
