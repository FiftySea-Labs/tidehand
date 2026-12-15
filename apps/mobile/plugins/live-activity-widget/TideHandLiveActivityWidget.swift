import ActivityKit
import SwiftUI
import UIKit
import WidgetKit

// Mirrors TideHandLiveActivityAttributes from the main app module so the WidgetKit
// extension compiles standalone with an identical Codable ActivityAttributes schema.
public struct TideHandLiveActivityAttributes: ActivityAttributes {
  public struct ContentState: Codable, Hashable {
    public var status: String
    public var phase: String
    public var phaseLabel: String
    public var entityKind: String
    public var entityName: String
    public var avatarKind: String
    public var avatarTone: String
    public var avatarGlyph: String
    public var avatarFileName: String?
    public var detail: String
    public var progressMode: String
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

// MARK: - Editorial Translucent Glass Palette (Proposal A)

private enum TideHandPalette {
  private static func rgba(_ hex: UInt32, alpha: CGFloat = 1) -> UIColor {
    UIColor(
      red: CGFloat((hex >> 16) & 0xFF) / 255,
      green: CGFloat((hex >> 8) & 0xFF) / 255,
      blue: CGFloat(hex & 0xFF) / 255,
      alpha: alpha
    )
  }

  private static func adaptive(_ light: UIColor, _ dark: UIColor) -> Color {
    Color(UIColor { $0.userInterfaceStyle == .dark ? dark : light })
  }

  // Warm stone / warm obsidian translucent Lock Screen platter tint.
  static let lockScreenBackground = adaptive(rgba(0xF7F5F0, alpha: 0.82), rgba(0x1A1918, alpha: 0.74))
  static let lockScreenBackgroundAOD = adaptive(rgba(0xF7F5F0, alpha: 0.48), rgba(0x1A1918, alpha: 0.42))
  static let systemActionForeground = adaptive(rgba(0x181818, alpha: 0.88), rgba(0xF4F2EF, alpha: 0.90))

  // Text hierarchy for Lock Screen (light & dark adaptive).
  static let inkPrimary = adaptive(rgba(0x181818), rgba(0xF4F2EF))
  static let inkSecondary = adaptive(rgba(0x181818, alpha: 0.68), rgba(0xF4F2EF, alpha: 0.72))
  static let inkMuted = adaptive(rgba(0x181818, alpha: 0.48), rgba(0xF4F2EF, alpha: 0.54))
  static let trackFill = adaptive(rgba(0x181818, alpha: 0.10), rgba(0xFFFFFF, alpha: 0.13))
  static let avatarCutout = adaptive(rgba(0xF2EFE9), rgba(0x1C1B1A))

  // Dynamic Island text hierarchy (always on black TrueDepth surface).
  static let islandPrimary = Color(red: 244 / 255, green: 242 / 255, blue: 239 / 255)
  static let islandSecondary = Color.white.opacity(0.74)
  static let islandMuted = Color.white.opacity(0.52)
  static let islandTrack = Color.white.opacity(0.16)

  // Semantic accents aligned with TideHand tokens (`apps/mobile/src/theme/tokens.ts`).
  static let coral = adaptive(rgba(0xC94630), rgba(0xE86A53))
  static let coralIsland = Color(red: 232 / 255, green: 106 / 255, blue: 83 / 255)
  static let amber = adaptive(rgba(0xB4690E), rgba(0xF5B85C))
  static let amberIsland = Color(red: 245 / 255, green: 184 / 255, blue: 92 / 255)
  static let green = adaptive(rgba(0x1F7349), rgba(0x54C98B))
  static let greenIsland = Color(red: 84 / 255, green: 201 / 255, blue: 139 / 255)
  static let red = adaptive(rgba(0xC8372D), rgba(0xF06A63))
  static let redIsland = Color(red: 240 / 255, green: 106 / 255, blue: 99 / 255)
  static let stale = adaptive(rgba(0x7A7874), rgba(0x8E8E93))
  static let staleIsland = Color(red: 142 / 255, green: 142 / 255, blue: 147 / 255)

  static func statusTint(for status: String, isStale: Bool, onIsland: Bool) -> Color {
    if isStale { return onIsland ? staleIsland : stale }
    switch status {
    case "attention":
      return onIsland ? amberIsland : amber
    case "completed":
      return onIsland ? greenIsland : green
    case "failed":
      return onIsland ? redIsland : red
    default:
      return onIsland ? coralIsland : coral
    }
  }

  static func keylineTint(for status: String, isStale: Bool) -> Color {
    if isStale { return staleIsland.opacity(0.35) }
    switch status {
    case "attention":
      return amberIsland.opacity(0.80)
    case "completed":
      return greenIsland.opacity(0.60)
    case "failed":
      return redIsland.opacity(0.65)
    default:
      return coralIsland.opacity(0.52)
    }
  }

  // Unified 8-tone avatar palette matching `@tidehand/avatar-kit/src/tones.ts`.
  static func avatarToneColors(_ tone: String, onIsland: Bool) -> (bg: Color, fg: Color, ring: Color) {
    let pair: (lightBg: UInt32, lightFg: UInt32, darkBg: UInt32, darkFg: UInt32)
    switch tone {
    case "cobalt": pair = (0xE5EEFB, 0x2558B8, 0x1B283D, 0x6BA8FF)
    case "sage": pair = (0xE4F2EA, 0x1F7349, 0x192F24, 0x54C98B)
    case "amber": pair = (0xF9EFDC, 0xB4690E, 0x342714, 0xEBB154)
    case "violet": pair = (0xEEEAFC, 0x6649C9, 0x27213D, 0xA78BFA)
    case "teal": pair = (0xE2F2F3, 0x117582, 0x162E33, 0x4DC4D2)
    case "rose": pair = (0xFAE7EF, 0xBA3668, 0x361D29, 0xEB739F)
    case "ink": pair = (0xECEAE6, 0x2C2A28, 0x2A2826, 0xD9D5CF)
    default: pair = (0xFAE6E2, 0xC94630, 0x36201C, 0xE86A53)
    }
    if onIsland {
      return (
        Color(rgba(pair.darkBg)),
        Color(rgba(pair.darkFg)),
        Color(rgba(pair.darkFg, alpha: 0.28))
      )
    }
    return (
      adaptive(rgba(pair.lightBg), rgba(pair.darkBg)),
      adaptive(rgba(pair.lightFg), rgba(pair.darkFg)),
      adaptive(rgba(pair.lightFg, alpha: 0.16), rgba(pair.darkFg, alpha: 0.26))
    )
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

// MARK: - Canonical Clasp Tide Vector Brand Mark (1:1 with ClaspTideMark.tsx)

private struct ClaspTideArmShape: Shape {
  let isPrimary: Bool

  func path(in rect: CGRect) -> Path {
    let sx = rect.width / 1024
    let sy = rect.height / 1024
    let s = min(sx, sy)
    let ox = rect.minX + (rect.width - 1024 * s) / 2
    let oy = rect.minY + (rect.height - 1024 * s) / 2
    func pt(_ x: CGFloat, _ y: CGFloat) -> CGPoint {
      CGPoint(x: ox + x * s, y: oy + y * s)
    }

    var path = Path()
    if isPrimary {
      // M 272 592 L 272 432 A 160 160 0 0 1 592 432 L 592 592
      path.move(to: pt(272, 592))
      path.addLine(to: pt(272, 432))
      path.addArc(
        center: pt(432, 432),
        radius: 160 * s,
        startAngle: .degrees(180),
        endAngle: .degrees(0),
        clockwise: false
      )
      path.addLine(to: pt(592, 592))
    } else {
      // M 752 432 L 752 592 A 160 160 0 0 1 432 592 L 432 432
      path.move(to: pt(752, 432))
      path.addLine(to: pt(752, 592))
      path.addArc(
        center: pt(592, 592),
        radius: 160 * s,
        startAngle: .degrees(0),
        endAngle: .degrees(180),
        clockwise: false
      )
      path.addLine(to: pt(432, 432))
    }
    return path
  }
}

private struct ClaspTideMarkView: View {
  let size: CGFloat
  let onIsland: Bool

  var body: some View {
    let strokeWidth = max(1.6, size * (88.0 / 1024.0))
    ZStack {
      ClaspTideArmShape(isPrimary: true)
        .stroke(
          onIsland ? TideHandPalette.coralIsland : TideHandPalette.coral,
          style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round)
        )
      ClaspTideArmShape(isPrimary: false)
        .stroke(
          onIsland ? TideHandPalette.islandPrimary : TideHandPalette.inkPrimary,
          style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round)
        )
    }
    .frame(width: size, height: size)
  }
}

// MARK: - Calm 3-Bar Coral Wave Indicator

private struct TideHandMiniWaveView: View {
  let color: Color
  var scale: CGFloat = 1.0

  var body: some View {
    HStack(alignment: .center, spacing: 2 * scale) {
      Capsule()
        .fill(color.opacity(0.62))
        .frame(width: 2.2 * scale, height: 5 * scale)
      Capsule()
        .fill(color)
        .frame(width: 2.2 * scale, height: 10 * scale)
      Capsule()
        .fill(color.opacity(0.80))
        .frame(width: 2.2 * scale, height: 7 * scale)
    }
    .frame(height: 11 * scale)
  }
}

// MARK: - Shared App Group Avatar Loader & Entity Avatar Badge

private func sanitizeWidgetAvatarFileName(_ raw: String?) -> String? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
    return nil
  }
  guard trimmed != ".", trimmed != "..", trimmed.count <= 48 else {
    return nil
  }
  let base = (trimmed as NSString).lastPathComponent
  guard base == trimmed, base.hasSuffix(".png") else {
    return nil
  }
  let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
  guard base.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
    return nil
  }
  return base
}

private func loadCachedAvatarImage(fileName: String?) -> UIImage? {
  guard let safeName = sanitizeWidgetAvatarFileName(fileName) else {
    return nil
  }
  let groupId =
    (Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
  let resolvedGroup = (groupId?.isEmpty == false ? groupId! : "group.com.fiftysea.tidehand.mobile")
  guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: resolvedGroup) else {
    return nil
  }
  let path = container
    .appendingPathComponent("live-activity-avatars", isDirectory: true)
    .appendingPathComponent(safeName)
  guard let data = try? Data(contentsOf: path) else { return nil }
  return UIImage(data: data)
}

private struct TideHandEntityAvatarGraphic: View {
  let state: TideHandLiveActivityAttributes.ContentState
  let size: CGFloat
  let onIsland: Bool

  @Environment(\.redactionReasons) private var redactionReasons

  private var isPrivacyRedacted: Bool {
    redactionReasons.contains(.privacy)
  }

  private var isFlow: Bool {
    state.entityKind == "flow"
  }

  private var cornerRadius: CGFloat {
    isFlow ? max(5, size * 0.28) : size / 2
  }

  var body: some View {
    let tone = TideHandPalette.avatarToneColors(state.avatarTone, onIsland: onIsland)

    ZStack {
      if isPrivacyRedacted || state.avatarKind == "brand" {
        RoundedRectangle(cornerRadius: size / 2, style: .continuous)
          .fill(onIsland ? Color.white.opacity(0.08) : TideHandPalette.trackFill)
          .unredacted()
        ClaspTideMarkView(size: size * 0.62, onIsland: onIsland)
          .unredacted()
      } else if state.avatarKind == "image", let image = loadCachedAvatarImage(fileName: state.avatarFileName) {
        Image(uiImage: image)
          .resizable()
          .interpolation(.high)
          .aspectRatio(contentMode: .fill)
          .frame(width: size, height: size)
          .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
      } else {
        RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
          .fill(tone.bg)
          .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
              .stroke(tone.ring, lineWidth: 1)
          )

        if state.avatarKind == "emoji", !state.avatarGlyph.isEmpty {
          Text(state.avatarGlyph)
            .font(.system(size: size * 0.56))
            .minimumScaleFactor(0.7)
        } else if isFlow {
          Image(systemName: "point.3.connected.trianglepath.dotted")
            .font(.system(size: size * 0.45, weight: .semibold))
            .foregroundStyle(tone.fg)
        } else {
          Text(state.avatarGlyph.isEmpty ? "T" : state.avatarGlyph)
            .font(.system(size: size * 0.46, weight: .bold, design: .rounded))
            .foregroundStyle(tone.fg)
            .minimumScaleFactor(0.7)
        }
      }
    }
    .frame(width: size, height: size)
  }
}

private struct TideHandEntityAvatarView: View {
  let state: TideHandLiveActivityAttributes.ContentState
  let size: CGFloat
  let onIsland: Bool
  var statusDot: Color? = nil
  var cutoutColor: Color? = nil

  var body: some View {
    TideHandEntityAvatarGraphic(state: state, size: size, onIsland: onIsland)
      .privacySensitive()
      .frame(width: size, height: size)
      .overlay(alignment: .bottomTrailing) {
        if let dot = statusDot {
          let dotSize = max(6.5, size * 0.25)
          let ringWidth = max(1.3, size * 0.048)
          Circle()
            .fill(dot)
            .frame(width: dotSize, height: dotSize)
            .overlay(
              Circle().stroke(
                cutoutColor ?? (onIsland ? Color.black : TideHandPalette.avatarCutout),
                lineWidth: ringWidth
              )
            )
            .offset(x: size * 0.04, y: size * 0.04)
        }
      }
  }
}

// MARK: - Thin Editorial Flow Progress Rail (Determinate Only)

private struct TideHandFlowProgressRail: View {
  let completed: Int
  let total: Int
  let tint: Color
  let trackColor: Color
  let showRatio: Bool
  let ratioColor: Color

  var body: some View {
    let safeTotal = max(1, total)
    let safeCompleted = min(max(0, completed), safeTotal)
    let fraction = CGFloat(safeCompleted) / CGFloat(safeTotal)

    HStack(spacing: 10) {
      GeometryReader { geo in
        ZStack(alignment: .leading) {
          Capsule()
            .fill(trackColor)
            .frame(height: 3.5)
          Capsule()
            .fill(tint)
            .frame(width: max(fraction > 0 ? 6 : 0, geo.size.width * fraction), height: 3.5)
        }
        .frame(maxHeight: .infinity, alignment: .center)
      }
      .frame(height: 8)

      if showRatio {
        Text("\(safeCompleted) / \(safeTotal)")
          .font(.system(size: 11, weight: .semibold))
          .foregroundStyle(ratioColor)
          .monospacedDigit()
      }
    }
  }
}

// MARK: - Lock Screen Banner (Medium)

private struct LockScreenLiveActivityView: View {
  let context: ActivityViewContext<TideHandLiveActivityAttributes>
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced

  var body: some View {
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let baseTint = TideHandPalette.statusTint(for: state.status, isStale: effectiveStale, onIsland: false)
    let tint = isLuminanceReduced ? baseTint.opacity(0.65) : baseTint
    let startedAt = TideHandPalette.startedDate(from: state.startedAtEpochSec)
    let isDeterminateFlow = state.progressMode == "determinate" && state.stepTotal > 0 && !effectiveStale

    VStack(alignment: .leading, spacing: 10) {
      HStack(alignment: .center, spacing: 12) {
        TideHandEntityAvatarView(
          state: state,
          size: 38,
          onIsland: false,
          statusDot: tint
        )

        VStack(alignment: .leading, spacing: 3) {
          HStack(alignment: .firstTextBaseline, spacing: 6) {
            Text(state.entityName)
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(TideHandPalette.inkPrimary)
              .lineLimit(1)
              .privacySensitive()

            if state.runningCount > 1 && state.status == "running" {
              Text("+\(state.runningCount - 1)")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(TideHandPalette.inkMuted)
                .monospacedDigit()
            }

            Spacer(minLength: 8)

            LockScreenTrailingStatus(
              state: state,
              tint: tint,
              startedAt: startedAt,
              effectiveStale: effectiveStale,
              isSystemStaleOnly: context.isStale && !state.isStale,
              isDeterminateFlow: isDeterminateFlow,
              isLuminanceReduced: isLuminanceReduced
            )
          }

          if !state.detail.isEmpty {
            Text(state.detail)
              .font(.system(size: 13.5))
              .foregroundStyle(TideHandPalette.inkSecondary)
              .lineLimit(2)
              .privacySensitive()
          }
        }
      }

      if isDeterminateFlow {
        TideHandFlowProgressRail(
          completed: state.stepCompleted,
          total: state.stepTotal,
          tint: tint,
          trackColor: TideHandPalette.trackFill,
          showRatio: true,
          ratioColor: TideHandPalette.inkMuted
        )
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 13)
    .activityBackgroundTint(isLuminanceReduced ? TideHandPalette.lockScreenBackgroundAOD : TideHandPalette.lockScreenBackground)
    .activitySystemActionForegroundColor(TideHandPalette.systemActionForeground)
    // Tap opens the target conversation or Inbox inside TideHand; never expose lock-screen L1 approval buttons.
    .widgetURL(TideHandPalette.deepLinkUrl(for: state.deepLink))
  }
}

private struct LockScreenTrailingStatus: View {
  let state: TideHandLiveActivityAttributes.ContentState
  let tint: Color
  let startedAt: Date
  let effectiveStale: Bool
  let isSystemStaleOnly: Bool
  let isDeterminateFlow: Bool
  let isLuminanceReduced: Bool

  var body: some View {
    HStack(spacing: 5) {
      Circle()
        .fill(tint)
        .frame(width: 6, height: 6)

      if effectiveStale {
        // When iOS auto-expires `staleDate`, do not keep displaying the old running `phaseLabel`.
        let staleText = (!isSystemStaleOnly && !state.phaseLabel.isEmpty) ? state.phaseLabel : "Stale"
        Text(staleText)
          .font(.system(size: 12, weight: .medium))
          .foregroundStyle(TideHandPalette.inkMuted)
      } else if state.status == "attention" {
        let label = !state.phaseLabel.isEmpty
          ? state.phaseLabel
          : (state.attentionCount > 1 ? "\(state.attentionCount)" : "Review")
        Text(label)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(tint)
          .monospacedDigit()
      } else if state.status == "completed" || state.status == "failed" {
        Text(state.phaseLabel.isEmpty ? (state.status == "completed" ? "Done" : "Failed") : state.phaseLabel)
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(tint)
      } else {
        if isDeterminateFlow && isLuminanceReduced {
          Text("\(min(state.stepCompleted, state.stepTotal)) / \(state.stepTotal)")
            .font(.system(size: 12, weight: .medium))
            .foregroundStyle(TideHandPalette.inkMuted)
            .monospacedDigit()
        } else {
          if !state.phaseLabel.isEmpty && !isDeterminateFlow {
            Text(state.phaseLabel)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(TideHandPalette.inkMuted)
            if !isLuminanceReduced {
              Text("·")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(TideHandPalette.inkMuted)
            }
          }
          if !isLuminanceReduced {
            Text(timerInterval: startedAt...Date.distantFuture, countsDown: false)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(TideHandPalette.inkMuted)
              .monospacedDigit()
              .multilineTextAlignment(.trailing)
          }
        }
      }
    }
    .lineLimit(1)
    .fixedSize(horizontal: true, vertical: false)
  }
}

// MARK: - Compact Watch Smart Stack / CarPlay View (.small)

@available(iOSApplicationExtension 18.0, *)
private struct SmallLiveActivityView: View {
  let context: ActivityViewContext<TideHandLiveActivityAttributes>

  var body: some View {
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let tint = TideHandPalette.statusTint(for: state.status, isStale: effectiveStale, onIsland: true)

    HStack(spacing: 9) {
      TideHandEntityAvatarView(
        state: state,
        size: 26,
        onIsland: true,
        statusDot: tint,
        cutoutColor: Color.black
      )

      VStack(alignment: .leading, spacing: 1) {
        Text(state.entityName)
          .font(.system(size: 13, weight: .semibold))
          .lineLimit(1)
          .privacySensitive()
        if !state.detail.isEmpty {
          Text(state.detail)
            .font(.system(size: 11.5))
            .foregroundStyle(.secondary)
            .lineLimit(1)
            .privacySensitive()
        }
      }

      Spacer(minLength: 4)

      if state.status == "attention" && state.attentionCount > 0 {
        Text("\(state.attentionCount)")
          .font(.system(size: 12, weight: .bold))
          .foregroundStyle(tint)
          .monospacedDigit()
      } else if state.progressMode == "determinate" && state.stepTotal > 0 {
        Text("\(min(state.stepCompleted, state.stepTotal))/\(state.stepTotal)")
          .font(.system(size: 11.5, weight: .semibold))
          .foregroundStyle(.secondary)
          .monospacedDigit()
      } else if state.status == "completed" {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(tint)
      } else if state.status == "failed" {
        Image(systemName: "exclamationmark.circle.fill")
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(tint)
      } else {
        TideHandMiniWaveView(color: tint, scale: 0.9)
      }
    }
    .widgetURL(TideHandPalette.deepLinkUrl(for: state.deepLink))
  }
}

@available(iOSApplicationExtension 18.0, *)
private struct AdaptiveLiveActivityBannerView: View {
  @Environment(\.activityFamily) private var activityFamily
  let context: ActivityViewContext<TideHandLiveActivityAttributes>

  var body: some View {
    switch activityFamily {
    case .small:
      SmallLiveActivityView(context: context)
    default:
      LockScreenLiveActivityView(context: context)
    }
  }
}

// MARK: - Dynamic Island Configuration

@MainActor
private func makeTideHandActivityConfiguration() -> ActivityConfiguration<TideHandLiveActivityAttributes> {
  ActivityConfiguration(for: TideHandLiveActivityAttributes.self) { context in
    if #available(iOSApplicationExtension 18.0, *) {
      AdaptiveLiveActivityBannerView(context: context)
    } else {
      LockScreenLiveActivityView(context: context)
    }
  } dynamicIsland: { context in
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let tint = TideHandPalette.statusTint(for: state.status, isStale: effectiveStale, onIsland: true)
    let startedAt = TideHandPalette.startedDate(from: state.startedAtEpochSec)
    let isDeterminateFlow = state.progressMode == "determinate" && state.stepTotal > 0 && !effectiveStale

    return DynamicIsland {
      DynamicIslandExpandedRegion(.leading) {
        HStack(spacing: 9) {
          TideHandEntityAvatarView(
            state: state,
            size: 32,
            onIsland: true,
            statusDot: tint,
            cutoutColor: Color.black
          )
          VStack(alignment: .leading, spacing: 1.5) {
            HStack(spacing: 4) {
              Text(state.entityName)
                .font(.system(size: 14.5, weight: .semibold))
                .foregroundStyle(TideHandPalette.islandPrimary)
                .lineLimit(1)
                .privacySensitive()
              if state.runningCount > 1 && state.status == "running" {
                Text("+\(state.runningCount - 1)")
                  .font(.system(size: 11, weight: .semibold))
                  .foregroundStyle(TideHandPalette.islandMuted)
                  .monospacedDigit()
              }
            }
            if effectiveStale {
              Text("Stale")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(TideHandPalette.islandMuted)
                .lineLimit(1)
            } else if isDeterminateFlow {
              Text("\(min(state.stepCompleted, state.stepTotal)) / \(state.stepTotal)")
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(TideHandPalette.islandMuted)
                .monospacedDigit()
            } else if !state.phaseLabel.isEmpty {
              Text(state.phaseLabel)
                .font(.system(size: 11, weight: .medium))
                .foregroundStyle(TideHandPalette.islandMuted)
                .lineLimit(1)
            }
          }
        }
        .padding(.leading, 4)
        .dynamicIsland(verticalPlacement: .belowIfTooWide)
      }

      DynamicIslandExpandedRegion(.trailing, priority: 1) {
        Group {
          if state.status == "attention" && !effectiveStale {
            let badgeText = !state.phaseLabel.isEmpty
              ? state.phaseLabel
              : (state.attentionCount > 1 ? "\(state.attentionCount)" : "Review")
            Text(badgeText)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(tint)
              .monospacedDigit()
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .background(tint.opacity(0.16), in: Capsule())
          } else if state.status == "completed" || state.status == "failed" {
            Text(state.phaseLabel.isEmpty ? (state.status == "completed" ? "Done" : "Failed") : state.phaseLabel)
              .font(.system(size: 11.5, weight: .semibold))
              .foregroundStyle(tint)
              .padding(.horizontal, 9)
              .padding(.vertical, 4)
              .background(tint.opacity(0.16), in: Capsule())
          } else if !effectiveStale {
            HStack(spacing: 6) {
              if !isDeterminateFlow {
                TideHandMiniWaveView(color: tint, scale: 0.92)
              }
              Text(timerInterval: startedAt...Date.distantFuture, countsDown: false)
                .font(.system(size: 12.5, weight: .medium))
                .foregroundStyle(TideHandPalette.islandSecondary)
                .monospacedDigit()
                .multilineTextAlignment(.trailing)
            }
          } else {
            Circle()
              .fill(tint)
              .frame(width: 7, height: 7)
          }
        }
        .fixedSize(horizontal: true, vertical: false)
        .padding(.trailing, 4)
        .dynamicIsland(verticalPlacement: .belowIfTooWide)
      }

      DynamicIslandExpandedRegion(.bottom) {
        VStack(alignment: .leading, spacing: 9) {
          if !state.detail.isEmpty {
            Text(state.detail)
              .font(.system(size: 13.5))
              .foregroundStyle(TideHandPalette.islandSecondary)
              .lineLimit(2)
              .privacySensitive()
          }

          if isDeterminateFlow {
            TideHandFlowProgressRail(
              completed: state.stepCompleted,
              total: state.stepTotal,
              tint: tint,
              trackColor: TideHandPalette.islandTrack,
              showRatio: false,
              ratioColor: TideHandPalette.islandMuted
            )
          }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 6)
        .padding(.top, 2)
        .padding(.bottom, 4)
      }
    } compactLeading: {
      TideHandEntityAvatarView(
        state: state,
        size: 20,
        onIsland: true,
        statusDot: state.status == "attention" ? tint : nil,
        cutoutColor: Color.black
      )
      .padding(.leading, 2)
    } compactTrailing: {
      Group {
        if effectiveStale {
          Circle()
            .fill(tint)
            .frame(width: 7, height: 7)
        } else if state.status == "attention" {
          HStack(spacing: 4) {
            Circle()
              .fill(tint)
              .frame(width: 6, height: 6)
            Text(state.attentionCount > 0 ? "\(state.attentionCount)" : "!")
              .font(.system(size: 12, weight: .bold, design: .rounded))
              .foregroundStyle(tint)
              .monospacedDigit()
          }
        } else if state.status == "completed" {
          Image(systemName: "checkmark.circle.fill")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(tint)
        } else if state.status == "failed" {
          Image(systemName: "exclamationmark.circle.fill")
            .font(.system(size: 14, weight: .semibold))
            .foregroundStyle(tint)
        } else if isDeterminateFlow {
          Gauge(
            value: Double(min(state.stepCompleted, state.stepTotal)),
            in: 0...Double(max(1, state.stepTotal))
          ) {
            EmptyView()
          }
          .gaugeStyle(.accessoryCircularCapacity)
          .tint(tint)
          .frame(width: 18, height: 18)
        } else if state.runningCount > 1 {
          HStack(spacing: 4) {
            TideHandMiniWaveView(color: tint, scale: 0.88)
            Text("\(state.runningCount)")
              .font(.system(size: 11.5, weight: .semibold, design: .rounded))
              .foregroundStyle(TideHandPalette.islandPrimary)
              .monospacedDigit()
          }
        } else {
          TideHandMiniWaveView(color: tint, scale: 0.95)
        }
      }
      .padding(.trailing, 3)
    } minimal: {
      if state.status == "completed" && !effectiveStale {
        Image(systemName: "checkmark.circle.fill")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(tint)
      } else if state.status == "failed" && !effectiveStale {
        Image(systemName: "exclamationmark.circle.fill")
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(tint)
      } else if isDeterminateFlow {
        Gauge(
          value: Double(min(state.stepCompleted, state.stepTotal)),
          in: 0...Double(max(1, state.stepTotal))
        ) {
          EmptyView()
        }
        .gaugeStyle(.accessoryCircularCapacity)
        .tint(tint)
        .frame(width: 19, height: 19)
      } else {
        TideHandEntityAvatarView(
          state: state,
          size: 20,
          onIsland: true,
          statusDot: tint,
          cutoutColor: Color.black
        )
      }
    }
    .keylineTint(TideHandPalette.keylineTint(for: state.status, isStale: effectiveStale))
    .widgetURL(TideHandPalette.deepLinkUrl(for: state.deepLink))
  }
}

@main
struct TideHandLiveActivityWidget: Widget {
  var body: some WidgetConfiguration {
    if #available(iOSApplicationExtension 18.0, *) {
      return makeTideHandActivityConfiguration()
        .supplementalActivityFamilies([.small])
    } else {
      return makeTideHandActivityConfiguration()
    }
  }
}
