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

    private enum CodingKeys: String, CodingKey {
      case status
      case phase
      case phaseLabel
      case entityKind
      case entityName
      case avatarKind
      case avatarTone
      case avatarGlyph
      case avatarFileName
      case detail
      case progressMode
      case runningCount
      case attentionCount
      case stepCompleted
      case stepTotal
      case deepLink
      case startedAtEpochSec
      case isStale
    }

    public init(
      status: String,
      phase: String = "tool",
      phaseLabel: String = "",
      entityKind: String = "bot",
      entityName: String,
      avatarKind: String = "initials",
      avatarTone: String = "coral",
      avatarGlyph: String = "T",
      avatarFileName: String? = nil,
      detail: String,
      progressMode: String = "indeterminate",
      runningCount: Int,
      attentionCount: Int,
      stepCompleted: Int,
      stepTotal: Int,
      deepLink: String,
      startedAtEpochSec: Double,
      isStale: Bool
    ) {
      self.status = status
      self.phase = phase
      self.phaseLabel = phaseLabel
      self.entityKind = entityKind
      self.entityName = entityName
      self.avatarKind = avatarKind
      self.avatarTone = avatarTone
      self.avatarGlyph = avatarGlyph
      self.avatarFileName = avatarFileName
      self.detail = detail
      self.progressMode = progressMode
      self.runningCount = runningCount
      self.attentionCount = attentionCount
      self.stepCompleted = stepCompleted
      self.stepTotal = stepTotal
      self.deepLink = deepLink
      self.startedAtEpochSec = startedAtEpochSec
      self.isStale = isStale
    }

    // Backward-compatible decoder so persisted Live Activities from older app builds
    // never fail decoding silently and render an empty Lock Screen container.
    public init(from decoder: Decoder) throws {
      let c = try decoder.container(keyedBy: CodingKeys.self)
      let decodedStatus = try c.decodeIfPresent(String.self, forKey: .status) ?? "running"
      let rawEntityName = try c.decodeIfPresent(String.self, forKey: .entityName) ?? "TideHand"
      let safeEntityName = rawEntityName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        ? "TideHand"
        : rawEntityName
      self.status = decodedStatus
      self.phase = try c.decodeIfPresent(String.self, forKey: .phase) ?? decodedStatus
      self.phaseLabel = try c.decodeIfPresent(String.self, forKey: .phaseLabel) ?? ""
      self.entityKind = try c.decodeIfPresent(String.self, forKey: .entityKind) ?? "bot"
      self.entityName = safeEntityName
      self.avatarKind = try c.decodeIfPresent(String.self, forKey: .avatarKind) ?? "initials"
      self.avatarTone = try c.decodeIfPresent(String.self, forKey: .avatarTone) ?? "coral"
      self.avatarGlyph = try c.decodeIfPresent(String.self, forKey: .avatarGlyph) ?? "T"
      self.avatarFileName = try c.decodeIfPresent(String.self, forKey: .avatarFileName)
      self.detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? ""
      self.progressMode = try c.decodeIfPresent(String.self, forKey: .progressMode) ?? "indeterminate"
      self.runningCount = max(0, try c.decodeIfPresent(Int.self, forKey: .runningCount) ?? 0)
      self.attentionCount = max(0, try c.decodeIfPresent(Int.self, forKey: .attentionCount) ?? 0)
      self.stepCompleted = max(0, try c.decodeIfPresent(Int.self, forKey: .stepCompleted) ?? 0)
      self.stepTotal = max(0, try c.decodeIfPresent(Int.self, forKey: .stepTotal) ?? 0)
      self.deepLink = try c.decodeIfPresent(String.self, forKey: .deepLink) ?? "tidehand://inbox"
      let rawEpoch = try c.decodeIfPresent(Double.self, forKey: .startedAtEpochSec) ?? 0
      self.startedAtEpochSec = rawEpoch.isFinite ? rawEpoch : 0
      self.isStale = try c.decodeIfPresent(Bool.self, forKey: .isStale) ?? false
    }
  }

  public var cycleId: String

  private enum CodingKeys: String, CodingKey {
    case cycleId
  }

  public init(cycleId: String) {
    self.cycleId = cycleId
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    self.cycleId = try c.decodeIfPresent(String.self, forKey: .cycleId) ?? ""
  }
}

// MARK: - Editorial Translucent Glass Palette (Pure SwiftUI Value Colors)

enum TideHandPalette {
  private static func rgba(_ hex: UInt32, alpha: Double = 1) -> Color {
    Color(
      red: Double((hex >> 16) & 0xFF) / 255.0,
      green: Double((hex >> 8) & 0xFF) / 255.0,
      blue: Double(hex & 0xFF) / 255.0,
      opacity: alpha
    )
  }

  private static func resolve(_ colorScheme: ColorScheme, light: Color, dark: Color) -> Color {
    colorScheme == .dark ? dark : light
  }

  // Warm stone / warm obsidian translucent Lock Screen platter tint.
  static func lockScreenBackground(colorScheme: ColorScheme, isLuminanceReduced: Bool) -> Color {
    if isLuminanceReduced {
      return resolve(colorScheme, light: rgba(0xF7F5F0, alpha: 0.76), dark: rgba(0x1A1918, alpha: 0.76))
    }
    return resolve(colorScheme, light: rgba(0xF7F5F0, alpha: 0.82), dark: rgba(0x1A1918, alpha: 0.80))
  }

  static func systemActionForeground(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x181818, alpha: 0.88), dark: rgba(0xF4F2EF, alpha: 0.90))
  }

  // Text hierarchy for Lock Screen (pure SwiftUI ColorScheme resolution, zero UIKit closures).
  static func inkPrimary(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x181818), dark: rgba(0xF4F2EF))
  }

  static func inkSecondary(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x181818, alpha: 0.80), dark: rgba(0xF4F2EF, alpha: 0.86))
  }

  static func inkMuted(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x181818, alpha: 0.74), dark: rgba(0xF4F2EF, alpha: 0.80))
  }

  static func trackFill(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x181818, alpha: 0.10), dark: rgba(0xFFFFFF, alpha: 0.13))
  }

  static func avatarCutout(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0xF2EFE9), dark: rgba(0x1C1B1A))
  }

  // Dynamic Island text hierarchy (always on black TrueDepth surface).
  static let islandPrimary = rgba(0xF4F2EF)
  static let islandSecondary = Color.white.opacity(0.74)
  static let islandMuted = Color.white.opacity(0.52)

  // Semantic accents aligned with TideHand tokens (`apps/mobile/src/theme/tokens.ts`).
  static let coralIsland = rgba(0xE86A53)
  static let amberIsland = rgba(0xF5B85C)
  static let greenIsland = rgba(0x54C98B)
  static let redIsland = rgba(0xF06A63)
  static let staleIsland = rgba(0x8E8E93)

  static func coral(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0xC94630), dark: coralIsland)
  }

  static func amber(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0xB4690E), dark: amberIsland)
  }

  static func green(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x1F7349), dark: greenIsland)
  }

  static func red(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0xC8372D), dark: redIsland)
  }

  static func stale(colorScheme: ColorScheme) -> Color {
    resolve(colorScheme, light: rgba(0x7A7874), dark: staleIsland)
  }

  static func statusTint(for status: String, isStale: Bool, onIsland: Bool, colorScheme: ColorScheme) -> Color {
    if isStale { return onIsland ? staleIsland : stale(colorScheme: colorScheme) }
    switch status {
    case "attention":
      return onIsland ? amberIsland : amber(colorScheme: colorScheme)
    case "completed":
      return onIsland ? greenIsland : green(colorScheme: colorScheme)
    case "failed":
      return onIsland ? redIsland : red(colorScheme: colorScheme)
    default:
      return onIsland ? coralIsland : coral(colorScheme: colorScheme)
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
  static func avatarToneColors(
    _ tone: String,
    onIsland: Bool,
    colorScheme: ColorScheme
  ) -> (bg: Color, fg: Color, ring: Color) {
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
    if onIsland || colorScheme == .dark {
      return (
        rgba(pair.darkBg),
        rgba(pair.darkFg),
        rgba(pair.darkFg, alpha: onIsland ? 0.28 : 0.26)
      )
    }
    return (
      rgba(pair.lightBg),
      rgba(pair.lightFg),
      rgba(pair.lightFg, alpha: 0.16)
    )
  }

  static func deepLinkUrl(for raw: String) -> URL {
    if raw.hasPrefix("tidehand://"), let parsed = URL(string: raw) {
      return parsed
    }
    return URL(string: "tidehand://inbox")!
  }

  static func startedDate(from epochSec: Double) -> Date {
    let now = Date()
    guard epochSec.isFinite, epochSec > 0 else { return now }
    return min(Date(timeIntervalSince1970: epochSec), now)
  }

  static func timerInterval(from epochSec: Double) -> ClosedRange<Date> {
    let start = startedDate(from: epochSec)
    // ActivityKit hard-caps Live Activities at 8 hours; a bounded 24-hour upper bound
    // guarantees lowerBound < upperBound and avoids Date.distantFuture layout quirks.
    return start...start.addingTimeInterval(24 * 60 * 60)
  }
}

// MARK: - Canonical Clasp Tide Vector Brand Mark (1:1 with ClaspTideMark.tsx)

struct ClaspTideArmShape: Shape {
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

struct ClaspTideMarkView: View {
  let size: CGFloat
  let onIsland: Bool
  let colorScheme: ColorScheme

  var body: some View {
    let strokeWidth = max(1.6, size * (88.0 / 1024.0))
    ZStack {
      ClaspTideArmShape(isPrimary: true)
        .stroke(
          onIsland ? TideHandPalette.coralIsland : TideHandPalette.coral(colorScheme: colorScheme),
          style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round)
        )
      ClaspTideArmShape(isPrimary: false)
        .stroke(
          onIsland ? TideHandPalette.islandPrimary : TideHandPalette.inkPrimary(colorScheme: colorScheme),
          style: StrokeStyle(lineWidth: strokeWidth, lineCap: .round, lineJoin: .round)
        )
    }
    .frame(width: size, height: size)
  }
}

// MARK: - Bounded Elapsed Timer (Prevents Text(timerInterval:) +Inf/NaN Layout Poisoning)

/// Renders a live-updating `Text(timerInterval:countsDown: false)` inside an `.overlay`
/// anchored to an invisible static monospaced placeholder so WidgetKit's off-process archiver
/// (`_ArchivedViewHost`) never receives an unbounded `+infinity` ideal width from
/// `Text(timerInterval:)` (which otherwise propagates `NaN` through `HStack` + `.fixedSize`
/// and blanks out the awake Lock Screen platter).
private struct TideHandBoundedElapsedTimerView: View {
  let timerRange: ClosedRange<Date>
  let fontSize: CGFloat
  let color: Color

  private var placeholderText: String {
    let elapsed = Date().timeIntervalSince(timerRange.lowerBound)
    // Align width expansion with the 15-minute `running` staleDate so an activity
    // archived right before an hour rollover never truncates while the app is suspended.
    if elapsed >= (10 * 60 - 15) * 60 { return "00:00:00" }
    return elapsed >= 45 * 60 ? "0:00:00" : "00:00"
  }

  var body: some View {
    Text(placeholderText)
      .font(.system(size: fontSize, weight: .medium))
      .monospacedDigit()
      .lineLimit(1)
      .hidden()
      .accessibilityHidden(true)
      .overlay(alignment: .trailing) {
        Text(timerInterval: timerRange, countsDown: false)
          .font(.system(size: fontSize, weight: .medium))
          .foregroundStyle(color)
          .monospacedDigit()
          .multilineTextAlignment(.trailing)
          .lineLimit(1)
          .minimumScaleFactor(0.7)
      }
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

// MARK: - Shared App Group Avatar Loader (Bounded In-Process Cache)

private final class WidgetAvatarImageCache: @unchecked Sendable {
  static let shared = WidgetAvatarImageCache()

  private let cache: NSCache<NSString, UIImage> = {
    let store = NSCache<NSString, UIImage>()
    store.countLimit = 24
    return store
  }()

  func image(forKey key: String) -> UIImage? {
    cache.object(forKey: key as NSString)
  }

  func store(_ image: UIImage, forKey key: String) {
    cache.setObject(image, forKey: key as NSString)
  }
}

private let maxCachedWidgetAvatarBytes = 256 * 1024

private func sanitizeWidgetAvatarFileName(_ raw: String?) -> String? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
    return nil
  }
  guard trimmed != ".", trimmed != "..", trimmed.count <= 48 else {
    return nil
  }
  let base = (trimmed as NSString).lastPathComponent
  guard base == trimmed, !base.hasPrefix("."), base.hasSuffix(".png") else {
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
  guard let values = try? path.resourceValues(forKeys: [.contentModificationDateKey, .fileSizeKey]),
        let size = values.fileSize,
        size > 0,
        size <= maxCachedWidgetAvatarBytes else {
    return nil
  }
  let mtime = Int64((values.contentModificationDate ?? .distantPast).timeIntervalSince1970)
  let cacheKey = "\(safeName):\(mtime):\(size)"
  if let cached = WidgetAvatarImageCache.shared.image(forKey: cacheKey) {
    return cached
  }
  guard let data = try? Data(contentsOf: path), let image = UIImage(data: data) else {
    return nil
  }
  WidgetAvatarImageCache.shared.store(image, forKey: cacheKey)
  return image
}

private struct TideHandEntityAvatarGraphic: View {
  let state: TideHandLiveActivityAttributes.ContentState
  let size: CGFloat
  let onIsland: Bool

  @Environment(\.redactionReasons) private var redactionReasons
  @Environment(\.colorScheme) private var colorScheme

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
    let tone = TideHandPalette.avatarToneColors(state.avatarTone, onIsland: onIsland, colorScheme: colorScheme)

    ZStack {
      if isPrivacyRedacted || state.avatarKind == "brand" {
        RoundedRectangle(cornerRadius: size / 2, style: .continuous)
          .fill(onIsland ? Color.white.opacity(0.08) : TideHandPalette.trackFill(colorScheme: colorScheme))
          .unredacted()
        ClaspTideMarkView(size: size * 0.62, onIsland: onIsland, colorScheme: colorScheme)
          .unredacted()
      } else if state.avatarKind == "image", let image = loadCachedAvatarImage(fileName: state.avatarFileName) {
        Image(uiImage: image)
          .resizable()
          .interpolation(.high)
          .aspectRatio(contentMode: .fill)
          .frame(width: size, height: size)
          .clipShape(RoundedRectangle(cornerRadius: cornerRadius, style: .continuous))
          .overlay(
            RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
              .strokeBorder(
                onIsland || colorScheme == .dark ? Color.white.opacity(0.16) : Color.black.opacity(0.08),
                lineWidth: 0.75
              )
          )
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

  @Environment(\.colorScheme) private var colorScheme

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
                cutoutColor ?? (onIsland ? Color.black : TideHandPalette.avatarCutout(colorScheme: colorScheme)),
                lineWidth: ringWidth
              )
            )
            .offset(x: size * 0.04, y: size * 0.04)
        }
      }
  }
}

private struct TideHandIslandProgressRing: View {
  let completed: Int
  let total: Int
  let tint: Color

  var body: some View {
    let progress = CGFloat(max(0, min(completed, total))) / CGFloat(max(1, total))
    ZStack {
      Circle().stroke(Color.white.opacity(0.28), lineWidth: 2)
      Circle()
        .trim(from: 0, to: progress)
        .stroke(tint, style: StrokeStyle(lineWidth: 2, lineCap: .round))
        .rotationEffect(.degrees(-90))
    }
    .frame(width: 18, height: 18)
    .accessibilityElement()
    .accessibilityValue(Text("\(completed) / \(total)"))
  }
}

// MARK: - Thin Editorial Flow Progress Rail (Determinate Only, Zero GeometryReader)

private struct TideHandFlowProgressRail: View {
  let completed: Int
  let total: Int
  let tint: Color
  let showRatio: Bool
  let ratioColor: Color

  var body: some View {
    let safeTotal = max(1, total)
    let safeCompleted = min(max(0, completed), safeTotal)

    HStack(spacing: 10) {
      ProgressView(value: Double(safeCompleted), total: Double(safeTotal))
        .progressViewStyle(.linear)
        .tint(tint)
        .scaleEffect(x: 1, y: 0.85, anchor: .center)
        .frame(maxWidth: .infinity)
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
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let baseTint = TideHandPalette.statusTint(
      for: state.status,
      isStale: effectiveStale,
      onIsland: false,
      colorScheme: colorScheme
    )
    let tint = isLuminanceReduced ? baseTint.opacity(0.65) : baseTint
    let timerRange = TideHandPalette.timerInterval(from: state.startedAtEpochSec)
    let isDeterminateFlow = state.progressMode == "determinate" && state.stepTotal > 0 && !effectiveStale
    let displayName = state.entityName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      ? "TideHand"
      : state.entityName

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
            Text(displayName)
              .font(.system(size: 15, weight: .semibold))
              .foregroundStyle(TideHandPalette.inkPrimary(colorScheme: colorScheme))
              .lineLimit(1)
              .privacySensitive()

            if state.runningCount > 1 && state.status == "running" {
              Text("+\(state.runningCount - 1)")
                .font(.system(size: 11.5, weight: .semibold))
                .foregroundStyle(TideHandPalette.inkMuted(colorScheme: colorScheme))
                .monospacedDigit()
            }

            Spacer(minLength: 8)

            LockScreenTrailingStatus(
              state: state,
              tint: tint,
              timerRange: timerRange,
              effectiveStale: effectiveStale,
              isSystemStaleOnly: context.isStale && !state.isStale,
              isDeterminateFlow: isDeterminateFlow,
              isLuminanceReduced: isLuminanceReduced,
              mutedColor: TideHandPalette.inkMuted(colorScheme: colorScheme)
            )
          }

          if !state.detail.isEmpty {
            Text(state.detail)
              .font(.system(size: 13.5))
              .foregroundStyle(TideHandPalette.inkSecondary(colorScheme: colorScheme))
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
          showRatio: true,
          ratioColor: TideHandPalette.inkMuted(colorScheme: colorScheme)
        )
      }
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 13)
    // Archive the full banner surface with its text, independent of the system consent platter.
    .background(
      TideHandPalette.lockScreenBackground(colorScheme: colorScheme, isLuminanceReduced: isLuminanceReduced)
    )
  }
}

private struct LockScreenTrailingStatus: View {
  let state: TideHandLiveActivityAttributes.ContentState
  let tint: Color
  let timerRange: ClosedRange<Date>
  let effectiveStale: Bool
  let isSystemStaleOnly: Bool
  let isDeterminateFlow: Bool
  let isLuminanceReduced: Bool
  let mutedColor: Color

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
          .foregroundStyle(mutedColor)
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
            .foregroundStyle(mutedColor)
            .monospacedDigit()
        } else {
          if !state.phaseLabel.isEmpty && !isDeterminateFlow {
            Text(state.phaseLabel)
              .font(.system(size: 12, weight: .medium))
              .foregroundStyle(mutedColor)
            if !isLuminanceReduced {
              Text("·")
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(mutedColor)
            }
          }
          if !isLuminanceReduced {
            TideHandBoundedElapsedTimerView(
              timerRange: timerRange,
              fontSize: 12,
              color: mutedColor
            )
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
  @Environment(\.colorScheme) private var colorScheme

  var body: some View {
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let tint = TideHandPalette.statusTint(
      for: state.status,
      isStale: effectiveStale,
      onIsland: true,
      colorScheme: colorScheme
    )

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
  }
}

// MARK: - Root Banner Containers (Root-Level Activity Background Tint & URL)

@available(iOSApplicationExtension 18.0, *)
private struct AdaptiveLiveActivityBannerRoot: View {
  @Environment(\.activityFamily) private var activityFamily
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let context: ActivityViewContext<TideHandLiveActivityAttributes>

  var body: some View {
    let isSmall = activityFamily == .small
    Group {
      if isSmall {
        SmallLiveActivityView(context: context)
      } else {
        LockScreenLiveActivityView(context: context)
      }
    }
    .activityBackgroundTint(
      isSmall
        ? nil
        : TideHandPalette.lockScreenBackground(colorScheme: colorScheme, isLuminanceReduced: isLuminanceReduced).opacity(0.10)
    )
    .activitySystemActionForegroundColor(
      isSmall ? nil : TideHandPalette.systemActionForeground(colorScheme: colorScheme)
    )
    // Tap opens the target conversation or Inbox inside TideHand; never expose lock-screen L1 approval buttons.
    .widgetURL(TideHandPalette.deepLinkUrl(for: context.state.deepLink))
  }
}

private struct LegacyLockScreenBannerRoot: View {
  @Environment(\.colorScheme) private var colorScheme
  @Environment(\.isLuminanceReduced) private var isLuminanceReduced
  let context: ActivityViewContext<TideHandLiveActivityAttributes>

  var body: some View {
    LockScreenLiveActivityView(context: context)
      .activityBackgroundTint(
        TideHandPalette.lockScreenBackground(colorScheme: colorScheme, isLuminanceReduced: isLuminanceReduced).opacity(0.10)
      )
      .activitySystemActionForegroundColor(TideHandPalette.systemActionForeground(colorScheme: colorScheme))
      .widgetURL(TideHandPalette.deepLinkUrl(for: context.state.deepLink))
  }
}

// MARK: - Dynamic Island Configuration

@MainActor
private func makeTideHandActivityConfiguration() -> ActivityConfiguration<TideHandLiveActivityAttributes> {
  ActivityConfiguration(for: TideHandLiveActivityAttributes.self) { context in
    if #available(iOSApplicationExtension 18.0, *) {
      AdaptiveLiveActivityBannerRoot(context: context)
    } else {
      LegacyLockScreenBannerRoot(context: context)
    }
  } dynamicIsland: { context in
    let state = context.state
    let effectiveStale = context.isStale || state.isStale
    let tint = TideHandPalette.statusTint(
      for: state.status,
      isStale: effectiveStale,
      onIsland: true,
      colorScheme: .dark
    )
    let timerRange = TideHandPalette.timerInterval(from: state.startedAtEpochSec)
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
                .minimumScaleFactor(0.8)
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
              TideHandBoundedElapsedTimerView(
                timerRange: timerRange,
                fontSize: 12.5,
                color: TideHandPalette.islandSecondary
              )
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
          if state.stepCompleted > 0 {
            TideHandIslandProgressRing(completed: state.stepCompleted, total: state.stepTotal, tint: tint)
          } else {
            TideHandMiniWaveView(color: tint, scale: 0.95)
          }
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
        ZStack {
          TideHandIslandProgressRing(completed: state.stepCompleted, total: state.stepTotal, tint: tint)
          TideHandEntityAvatarView(state: state, size: 13, onIsland: true)
        }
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

@main
struct TideHandLiveActivityWidgetBundle: WidgetBundle {
  var body: some Widget {
    TideHandLiveActivityWidget()
    TideHandQuickCaptureWidget()
  }
}
