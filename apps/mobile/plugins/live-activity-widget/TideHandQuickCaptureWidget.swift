import SwiftUI
import WidgetKit

// MARK: - Non-Sensitive Widget Snapshot Schema (App Group UserDefaults)

struct QuickCaptureWidgetSnapshot: Codable, Hashable {
  var defaultProjectId: String?
  var defaultProjectName: String?
  var appLockEnabled: Bool
  var todayCaptured: Bool
  var capturedDate: String?
  var updatedAt: Int
  var locale: String?

  static let empty = QuickCaptureWidgetSnapshot(
    defaultProjectId: nil,
    defaultProjectName: nil,
    appLockEnabled: false,
    todayCaptured: false,
    capturedDate: nil,
    updatedAt: 0,
    locale: nil
  )

  private enum CodingKeys: String, CodingKey {
    case defaultProjectId
    case defaultProjectName
    case appLockEnabled
    case todayCaptured
    case capturedDate
    case updatedAt
    case locale
  }

  init(
    defaultProjectId: String?,
    defaultProjectName: String?,
    appLockEnabled: Bool,
    todayCaptured: Bool,
    capturedDate: String?,
    updatedAt: Int,
    locale: String?
  ) {
    self.defaultProjectId = defaultProjectId
    self.defaultProjectName = defaultProjectName
    self.appLockEnabled = appLockEnabled
    self.todayCaptured = todayCaptured
    self.capturedDate = capturedDate
    self.updatedAt = updatedAt
    self.locale = locale
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    let rawProjectId = try c.decodeIfPresent(String.self, forKey: .defaultProjectId)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let rawProjectName = try c.decodeIfPresent(String.self, forKey: .defaultProjectName)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let rawCapturedDate = try c.decodeIfPresent(String.self, forKey: .capturedDate)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    self.defaultProjectId = (rawProjectId?.isEmpty == false) ? String(rawProjectId!.prefix(64)) : nil
    self.defaultProjectName = (rawProjectName?.isEmpty == false) ? String(rawProjectName!.prefix(48)) : nil
    self.appLockEnabled = try c.decodeIfPresent(Bool.self, forKey: .appLockEnabled) ?? false
    self.todayCaptured = try c.decodeIfPresent(Bool.self, forKey: .todayCaptured) ?? false
    self.capturedDate = (rawCapturedDate?.isEmpty == false) ? String(rawCapturedDate!.prefix(10)) : nil
    let rawUpdated = try c.decodeIfPresent(Double.self, forKey: .updatedAt) ?? 0
    self.updatedAt = rawUpdated.isFinite ? Int(rawUpdated) : 0
    self.locale = try c.decodeIfPresent(String.self, forKey: .locale)
  }
}

private func localCalendarDateString(_ date: Date = Date()) -> String {
  let comps = Calendar.current.dateComponents([.year, .month, .day], from: date)
  let year = comps.year ?? 1970
  let month = comps.month ?? 1
  let day = comps.day ?? 1
  return String(format: "%04d-%02d-%02d", year, month, day)
}

private enum QuickCaptureWidgetStorage {
  static let defaultAppGroupId = "group.com.fiftysea.tidehand.mobile"
  static let snapshotDefaultsKey = "tidehand.quick_capture.widget_snapshot.v1"
  static let widgetKind = "TideHandQuickCaptureWidget"

  static func resolvedAppGroupId() -> String {
    if let configured = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String {
      let trimmed = configured.trimmingCharacters(in: .whitespacesAndNewlines)
      if !trimmed.isEmpty {
        return trimmed
      }
    }
    return defaultAppGroupId
  }

  static func loadSnapshot() -> QuickCaptureWidgetSnapshot {
    guard let defaults = UserDefaults(suiteName: resolvedAppGroupId()),
          let raw = defaults.string(forKey: snapshotDefaultsKey),
          let data = raw.data(using: .utf8),
          let decoded = try? JSONDecoder().decode(QuickCaptureWidgetSnapshot.self, from: data)
    else {
      return .empty
    }
    return decoded
  }
}

private enum QuickCaptureActionKind: String, CaseIterable, Identifiable {
  case daily
  case voice
  case scan
  case note

  var id: String { rawValue }

  var sfSymbol: String {
    switch self {
    case .daily: return "square.and.pencil"
    case .voice: return "mic"
    case .scan: return "doc.viewfinder"
    case .note: return "note.text"
    }
  }

  func title(isChinese: Bool) -> String {
    switch self {
    case .daily: return isChinese ? "今日日记" : "Daily"
    case .voice: return isChinese ? "语音速记" : "Voice"
    case .scan: return isChinese ? "文档扫描" : "Scan"
    case .note: return isChinese ? "新建笔记" : "Note"
    }
  }

  func deepLinkUrl(projectId: String?) -> URL {
    var comps = URLComponents()
    comps.scheme = "tidehand"
    comps.host = "quick-capture"
    var items = [URLQueryItem(name: "mode", value: rawValue)]
    if let projectId, !projectId.isEmpty {
      items.append(URLQueryItem(name: "projectId", value: projectId))
    }
    comps.queryItems = items
    return comps.url ?? URL(string: "tidehand://quick-capture?mode=\(rawValue)")!
  }
}

private struct QuickCaptureTimelineEntry: TimelineEntry {
  let date: Date
  let snapshot: QuickCaptureWidgetSnapshot
}

private struct QuickCaptureTimelineProvider: TimelineProvider {
  func placeholder(in context: Context) -> QuickCaptureTimelineEntry {
    QuickCaptureTimelineEntry(
      date: Date(),
      snapshot: QuickCaptureWidgetSnapshot(
        defaultProjectId: nil,
        defaultProjectName: nil,
        appLockEnabled: false,
        todayCaptured: false,
        capturedDate: nil,
        updatedAt: Int(Date().timeIntervalSince1970 * 1000),
        locale: nil
      )
    )
  }

  func getSnapshot(in context: Context, completion: @escaping (QuickCaptureTimelineEntry) -> Void) {
    completion(QuickCaptureTimelineEntry(date: Date(), snapshot: QuickCaptureWidgetStorage.loadSnapshot()))
  }

  func getTimeline(in context: Context, completion: @escaping (Timeline<QuickCaptureTimelineEntry>) -> Void) {
    let now = Date()
    let snapshot = QuickCaptureWidgetStorage.loadSnapshot()
    let currentEntry = QuickCaptureTimelineEntry(date: now, snapshot: snapshot)
    // Schedule a midnight rollover entry so `isCapturedToday` resets cleanly at 00:00 local time.
    let nextMidnight =
      Calendar.current.nextDate(
        after: now,
        matching: DateComponents(hour: 0, minute: 0, second: 1),
        matchingPolicy: .nextTime
      ) ?? now.addingTimeInterval(3600)
    let midnightEntry = QuickCaptureTimelineEntry(date: nextMidnight, snapshot: snapshot)
    completion(Timeline(entries: [currentEntry, midnightEntry], policy: .after(nextMidnight)))
  }
}

// MARK: - Editorial Surface Styling (iOS 16.2+ & iOS 17+ containerBackground Guard)

private enum QuickCaptureSurfaceColors {
  private static func rgba(_ hex: UInt32, alpha: Double = 1) -> Color {
    Color(
      red: Double((hex >> 16) & 0xFF) / 255.0,
      green: Double((hex >> 8) & 0xFF) / 255.0,
      blue: Double(hex & 0xFF) / 255.0,
      opacity: alpha
    )
  }

  static func canvas(_ colorScheme: ColorScheme) -> Color {
    colorScheme == .dark ? rgba(0x1C1B1A) : rgba(0xF7F5F0)
  }

  static func tileFill(_ colorScheme: ColorScheme) -> Color {
    colorScheme == .dark ? rgba(0x262523) : rgba(0xEFECE6)
  }

  static func tileBorder(_ colorScheme: ColorScheme) -> Color {
    colorScheme == .dark ? rgba(0xFFFFFF, alpha: 0.08) : rgba(0x181818, alpha: 0.07)
  }
}

private struct QuickCaptureWidgetBackgroundModifier: ViewModifier {
  let colorScheme: ColorScheme
  let isAccessory: Bool

  func body(content: Content) -> some View {
    if #available(iOSApplicationExtension 17.0, *) {
      if isAccessory {
        content.containerBackground(.clear, for: .widget)
      } else {
        content.containerBackground(QuickCaptureSurfaceColors.canvas(colorScheme), for: .widget)
      }
    } else {
      if isAccessory {
        content
      } else {
        content.background(QuickCaptureSurfaceColors.canvas(colorScheme))
      }
    }
  }
}

// MARK: - Widget Views

private struct QuickCaptureWidgetEntryView: View {
  @Environment(\.widgetFamily) private var family
  @Environment(\.colorScheme) private var colorScheme

  let entry: QuickCaptureTimelineEntry

  private var isChinese: Bool {
    if let locale = entry.snapshot.locale?.lowercased() {
      return locale.hasPrefix("zh")
    }
    return Locale.preferredLanguages.first?.lowercased().hasPrefix("zh") ?? false
  }

  private var isAccessoryFamily: Bool {
    switch family {
    case .accessoryCircular, .accessoryRectangular, .accessoryInline:
      return true
    default:
      return false
    }
  }

  private var lockScreenTitle: String {
    if entry.snapshot.appLockEnabled {
      return isChinese ? "快捷速记" : "Quick Capture"
    }
    if let name = entry.snapshot.defaultProjectName, !name.isEmpty {
      return name
    }
    return isChinese ? "快捷速记" : "Quick Capture"
  }

  private var homeHeaderTitle: String {
    if entry.snapshot.appLockEnabled {
      return isChinese ? "快捷速记" : "Quick Capture"
    }
    if let name = entry.snapshot.defaultProjectName, !name.isEmpty {
      return name
    }
    return isChinese ? "快捷速记" : "Quick Capture"
  }

  private var activeProjectIdForLink: String? {
    entry.snapshot.appLockEnabled ? nil : entry.snapshot.defaultProjectId
  }

  private var isCapturedToday: Bool {
    guard entry.snapshot.todayCaptured,
          let capturedDate = entry.snapshot.capturedDate,
          !capturedDate.isEmpty
    else {
      return false
    }
    return capturedDate == localCalendarDateString(entry.date)
  }

  var body: some View {
    Group {
      switch family {
      case .accessoryCircular:
        accessoryCircularView
      case .accessoryRectangular:
        accessoryRectangularView
      case .accessoryInline:
        accessoryInlineView
      case .systemMedium:
        mediumHomeView
      default:
        smallHomeView
      }
    }
    .modifier(QuickCaptureWidgetBackgroundModifier(colorScheme: colorScheme, isAccessory: isAccessoryFamily))
  }

  // MARK: Lock Screen Families

  private var accessoryCircularView: some View {
    ZStack {
      if #available(iOSApplicationExtension 16.0, *) {
        AccessoryWidgetBackground()
      }
      VStack(spacing: 2) {
        ClaspTideMarkView(size: 20, onIsland: false, colorScheme: .dark)
        Image(systemName: "plus")
          .font(.system(size: 9, weight: .bold))
      }
    }
    .widgetURL(QuickCaptureActionKind.daily.deepLinkUrl(projectId: activeProjectIdForLink))
  }

  private var accessoryRectangularView: some View {
    HStack(spacing: 8) {
      ClaspTideMarkView(size: 22, onIsland: false, colorScheme: .dark)
      VStack(alignment: .leading, spacing: 2) {
        Text(lockScreenTitle)
          .font(.system(size: 13, weight: .semibold))
          .lineLimit(1)
          .privacySensitive()
        Text(
          entry.snapshot.appLockEnabled
            ? (isChinese ? "轻点进入速记" : "Tap to capture")
            : (isChinese ? "记日记 · 语音 · 扫描" : "Daily · Voice · Scan")
        )
        .font(.system(size: 11, weight: .regular))
        .foregroundStyle(.secondary)
        .lineLimit(1)
      }
      Spacer(minLength: 0)
    }
    .widgetURL(QuickCaptureActionKind.daily.deepLinkUrl(projectId: activeProjectIdForLink))
  }

  private var accessoryInlineView: some View {
    Label {
      Text(lockScreenTitle)
        .privacySensitive()
    } icon: {
      Image(systemName: "square.and.pencil")
    }
    .widgetURL(QuickCaptureActionKind.daily.deepLinkUrl(projectId: activeProjectIdForLink))
  }

  // MARK: Home Screen Small (2x2 — single widgetURL per Apple WidgetKit HIG)

  private var smallHomeView: some View {
    VStack(alignment: .leading, spacing: 8) {
      HStack(spacing: 6) {
        ClaspTideMarkView(size: 18, onIsland: false, colorScheme: colorScheme)
        Spacer(minLength: 0)
        HStack(spacing: 4) {
          Circle()
            .fill(
              isCapturedToday
                ? TideHandPalette.green(colorScheme: colorScheme)
                : TideHandPalette.inkMuted(colorScheme: colorScheme).opacity(0.45)
            )
            .frame(width: 6, height: 6)
          Text(
            isCapturedToday
              ? (isChinese ? "今日已记" : "Captured")
              : (isChinese ? "待记录" : "Ready")
          )
          .font(.system(size: 10.5, weight: .medium))
          .foregroundStyle(TideHandPalette.inkSecondary(colorScheme: colorScheme))
          .lineLimit(1)
        }
      }

      Spacer(minLength: 0)

      VStack(alignment: .leading, spacing: 3) {
        Text(homeHeaderTitle)
          .font(.system(size: 15, weight: .semibold))
          .foregroundStyle(TideHandPalette.inkPrimary(colorScheme: colorScheme))
          .lineLimit(2)
        Text(isChinese ? "轻点记录今日日记" : "Tap for daily capture")
          .font(.system(size: 11, weight: .regular))
          .foregroundStyle(TideHandPalette.inkSecondary(colorScheme: colorScheme))
          .lineLimit(1)
      }

      HStack(spacing: 6) {
        Image(systemName: QuickCaptureActionKind.daily.sfSymbol)
          .font(.system(size: 13, weight: .semibold))
          .foregroundStyle(TideHandPalette.coral(colorScheme: colorScheme))
        Text(QuickCaptureActionKind.daily.title(isChinese: isChinese))
          .font(.system(size: 12, weight: .semibold))
          .foregroundStyle(TideHandPalette.inkPrimary(colorScheme: colorScheme))
          .lineLimit(1)
        Spacer(minLength: 0)
      }
      .padding(.horizontal, 10)
      .padding(.vertical, 8)
      .background(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .fill(QuickCaptureSurfaceColors.tileFill(colorScheme))
      )
      .overlay(
        RoundedRectangle(cornerRadius: 12, style: .continuous)
          .strokeBorder(QuickCaptureSurfaceColors.tileBorder(colorScheme), lineWidth: 0.75)
      )
    }
    .padding(14)
    .widgetURL(QuickCaptureActionKind.daily.deepLinkUrl(projectId: activeProjectIdForLink))
  }

  // MARK: Home Screen Medium (4x2)

  private var mediumHomeView: some View {
    VStack(alignment: .leading, spacing: 12) {
      HStack(spacing: 8) {
        ClaspTideMarkView(size: 18, onIsland: false, colorScheme: colorScheme)
        Text(homeHeaderTitle)
          .font(.system(size: 14, weight: .semibold))
          .foregroundStyle(TideHandPalette.inkPrimary(colorScheme: colorScheme))
          .lineLimit(1)
        Spacer(minLength: 4)
        HStack(spacing: 5) {
          Circle()
            .fill(
              isCapturedToday
                ? TideHandPalette.green(colorScheme: colorScheme)
                : TideHandPalette.inkMuted(colorScheme: colorScheme).opacity(0.45)
            )
            .frame(width: 6, height: 6)
          Text(
            isCapturedToday
              ? (isChinese ? "今日已记录" : "Captured today")
              : (isChinese ? "待记录" : "Ready")
          )
          .font(.system(size: 11.5, weight: .medium))
          .foregroundStyle(TideHandPalette.inkSecondary(colorScheme: colorScheme))
          .lineLimit(1)
        }
      }

      HStack(spacing: 8) {
        ForEach(QuickCaptureActionKind.allCases) { action in
          Link(destination: action.deepLinkUrl(projectId: activeProjectIdForLink)) {
            VStack(spacing: 6) {
              Image(systemName: action.sfSymbol)
                .font(.system(size: 17, weight: .medium))
                .foregroundStyle(
                  action == .daily
                    ? TideHandPalette.coral(colorScheme: colorScheme)
                    : TideHandPalette.inkPrimary(colorScheme: colorScheme)
                )
              Text(action.title(isChinese: isChinese))
                .font(.system(size: 11.5, weight: .medium))
                .foregroundStyle(TideHandPalette.inkSecondary(colorScheme: colorScheme))
                .lineLimit(1)
                .minimumScaleFactor(0.85)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(
              RoundedRectangle(cornerRadius: 14, style: .continuous)
                .fill(QuickCaptureSurfaceColors.tileFill(colorScheme))
            )
            .overlay(
              RoundedRectangle(cornerRadius: 14, style: .continuous)
                .strokeBorder(QuickCaptureSurfaceColors.tileBorder(colorScheme), lineWidth: 0.75)
            )
          }
        }
      }
    }
    .padding(14)
  }
}

struct TideHandQuickCaptureWidget: Widget {
  let kind: String = QuickCaptureWidgetStorage.widgetKind

  var body: some WidgetConfiguration {
    let config = StaticConfiguration(kind: kind, provider: QuickCaptureTimelineProvider()) { entry in
      QuickCaptureWidgetEntryView(entry: entry)
    }
    .configurationDisplayName("Quick Capture")
    .description("Capture a daily journal entry, voice note, document scan, or quick note.")
    .supportedFamilies([
      .accessoryCircular,
      .accessoryRectangular,
      .accessoryInline,
      .systemSmall,
      .systemMedium,
    ])

    if #available(iOSApplicationExtension 17.0, *) {
      return config.contentMarginsDisabled()
    } else {
      return config
    }
  }
}
