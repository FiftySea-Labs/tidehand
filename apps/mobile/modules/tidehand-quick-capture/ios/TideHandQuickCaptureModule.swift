import ExpoModulesCore
import Foundation
#if canImport(UIKit)
import UIKit
#endif
#if canImport(WidgetKit)
import WidgetKit
#endif
#if canImport(AppIntents)
import AppIntents
#endif

private let defaultQuickCaptureAppGroup = "group.com.fiftysea.tidehand.mobile"
private let quickCaptureSnapshotKey = "tidehand.quick_capture.widget_snapshot.v1"
private let quickCaptureWidgetKind = "TideHandQuickCaptureWidget"
private let maxQuickCaptureSnapshotBytes = 4096
private let maxIntentTextLength = 2000

/**
 * Thread-safe native pending deep-link slot for iOS Siri AppIntents.
 *
 * Persists the intent URL before foreground handoff so cold-start launches never
 * drop dictated `noteText` or deep-link modes if `UIApplication.shared.open` fires
 * before React Native / Expo Router mounts its URL listener.
 */
private final class QuickCapturePendingIntentStore {
  static let shared = QuickCapturePendingIntentStore()

  private let lock = NSLock()
  private var pendingUrl: String?
  private weak var observingModule: TideHandQuickCaptureModule?

  func registerObservingModule(_ module: TideHandQuickCaptureModule) {
    lock.lock()
    observingModule = module
    lock.unlock()
  }

  func unregisterObservingModule(_ module: TideHandQuickCaptureModule) {
    lock.lock()
    if observingModule === module {
      observingModule = nil
    }
    lock.unlock()
  }

  func setPendingUrl(_ url: String) -> TideHandQuickCaptureModule? {
    lock.lock()
    pendingUrl = url
    let module = observingModule
    lock.unlock()
    return module
  }

  func consumePendingUrl() -> String? {
    lock.lock()
    let current = pendingUrl
    pendingUrl = nil
    lock.unlock()
    return current
  }

  func clearIfMatches(_ url: String) {
    lock.lock()
    if pendingUrl == url {
      pendingUrl = nil
    }
    lock.unlock()
  }

  var isObserving: Bool {
    lock.lock()
    let active = observingModule != nil
    lock.unlock()
    return active
  }
}

private func resolveQuickCaptureAppGroup() -> String {
  if let configured = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String {
    let trimmed = configured.trimmingCharacters(in: .whitespacesAndNewlines)
    if !trimmed.isEmpty {
      return trimmed
    }
  }
  return defaultQuickCaptureAppGroup
}

private func reloadQuickCaptureWidgetTimelines() {
  #if canImport(WidgetKit)
  if #available(iOS 14.0, *) {
    WidgetCenter.shared.reloadTimelines(ofKind: quickCaptureWidgetKind)
  }
  #endif
}

private func buildQuickCaptureDeepLink(mode: String, text: String? = nil) -> URL {
  var components = URLComponents()
  components.scheme = "tidehand"
  components.host = "quick-capture"
  var items = [URLQueryItem(name: "mode", value: mode)]
  if let rawText = text {
    let cleaned = rawText
      .replacingOccurrences(of: "\0", with: "")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if !cleaned.isEmpty {
      items.append(URLQueryItem(name: "text", value: String(cleaned.prefix(maxIntentTextLength))))
    }
  }
  components.queryItems = items
  return components.url ?? URL(string: "tidehand://quick-capture?mode=\(mode)")!
}

@MainActor
private func openQuickCaptureUrl(_ url: URL) async {
  let urlString = url.absoluteString
  let observingModule = QuickCapturePendingIntentStore.shared.setPendingUrl(urlString)
  if let observingModule {
    observingModule.emitPendingIntentUrl(urlString)
  }
  #if canImport(UIKit)
  let wasObserving = observingModule != nil
  await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
    UIApplication.shared.open(url, options: [:]) { opened in
      // Only clear the native slot if warm-start delivery succeeded while JS was already observing;
      // during cold start JS consumes the slot idempotently via `consumePendingIntentUrl()`.
      if opened && wasObserving && QuickCapturePendingIntentStore.shared.isObserving {
        QuickCapturePendingIntentStore.shared.clearIfMatches(urlString)
      }
      continuation.resume()
    }
  }
  #endif
}

public final class TideHandQuickCaptureModule: Module {
  func emitPendingIntentUrl(_ url: String) {
    DispatchQueue.main.async { [weak self] in
      self?.sendEvent("onPendingIntentUrl", ["url": url])
    }
  }

  public func definition() -> ModuleDefinition {
    Name("TideHandQuickCapture")

    Events("onPendingIntentUrl")

    OnStartObserving {
      QuickCapturePendingIntentStore.shared.registerObservingModule(self)
    }

    OnStopObserving {
      QuickCapturePendingIntentStore.shared.unregisterObservingModule(self)
    }

    OnDestroy {
      QuickCapturePendingIntentStore.shared.unregisterObservingModule(self)
    }

    AsyncFunction("consumePendingIntentUrl") { () -> String? in
      QuickCapturePendingIntentStore.shared.consumePendingUrl()
    }

    AsyncFunction("syncWidgetSnapshot") { (json: String) -> Bool in
      guard json.utf8.count <= maxQuickCaptureSnapshotBytes,
            let data = json.data(using: .utf8),
            (try? JSONSerialization.jsonObject(with: data)) is [String: Any],
            let defaults = UserDefaults(suiteName: resolveQuickCaptureAppGroup())
      else {
        return false
      }
      defaults.set(json, forKey: quickCaptureSnapshotKey)
      reloadQuickCaptureWidgetTimelines()
      return true
    }

    AsyncFunction("clearWidgetSnapshot") { () -> Bool in
      guard let defaults = UserDefaults(suiteName: resolveQuickCaptureAppGroup()) else {
        return false
      }
      defaults.removeObject(forKey: quickCaptureSnapshotKey)
      reloadQuickCaptureWidgetTimelines()
      return true
    }
  }
}

// MARK: - Siri Shortcuts / App Intents (iOS 16+)

#if canImport(AppIntents)
@available(iOS 16.0, *)
public struct QuickJournalIntent: AppIntent {
  public static var title: LocalizedStringResource = "Quick Journal Entry"
  public static var description = IntentDescription("Open TideHand Quick Capture to append to today's daily note.")
  // Always open the foreground app so AppLockGate enforces biometric/passcode protection.
  public static var openAppWhenRun: Bool = true

  @Parameter(title: "Note")
  public var noteText: String?

  public init() {}

  public init(noteText: String?) {
    self.noteText = noteText
  }

  public func perform() async throws -> some IntentResult {
    let url = buildQuickCaptureDeepLink(mode: "daily", text: noteText)
    await openQuickCaptureUrl(url)
    return .result()
  }
}

@available(iOS 16.0, *)
public struct QuickVoiceCaptureIntent: AppIntent {
  public static var title: LocalizedStringResource = "Quick Voice Note"
  public static var description = IntentDescription("Open TideHand Quick Capture to record a voice note.")
  public static var openAppWhenRun: Bool = true

  public init() {}

  public func perform() async throws -> some IntentResult {
    let url = buildQuickCaptureDeepLink(mode: "voice")
    await openQuickCaptureUrl(url)
    return .result()
  }
}

@available(iOS 16.0, *)
public struct QuickScanDocIntent: AppIntent {
  public static var title: LocalizedStringResource = "Scan Document"
  public static var description = IntentDescription("Open TideHand Quick Capture to scan a document or whiteboard.")
  public static var openAppWhenRun: Bool = true

  public init() {}

  public func perform() async throws -> some IntentResult {
    let url = buildQuickCaptureDeepLink(mode: "scan")
    await openQuickCaptureUrl(url)
    return .result()
  }
}

@available(iOS 16.0, *)
public struct TideHandAppShortcutsProvider: AppShortcutsProvider {
  public static var appShortcuts: [AppShortcut] {
    AppShortcut(
      intent: QuickJournalIntent(),
      phrases: [
        "Journal in \(.applicationName)",
        "Quick capture in \(.applicationName)",
        "在 \(.applicationName) 记一笔日记",
        "用 \(.applicationName) 速记"
      ],
      shortTitle: "Quick Journal",
      systemImageName: "square.and.pencil"
    )
    AppShortcut(
      intent: QuickVoiceCaptureIntent(),
      phrases: [
        "Record voice note in \(.applicationName)",
        "Start voice capture in \(.applicationName)",
        "在 \(.applicationName) 开始录音",
        "用 \(.applicationName) 语音速记"
      ],
      shortTitle: "Voice Note",
      systemImageName: "mic"
    )
    AppShortcut(
      intent: QuickScanDocIntent(),
      phrases: [
        "Scan document in \(.applicationName)",
        "Scan whiteboard in \(.applicationName)",
        "在 \(.applicationName) 扫描文档",
        "用 \(.applicationName) 拍板书"
      ],
      shortTitle: "Scan Document",
      systemImageName: "doc.viewfinder"
    )
  }
}
#endif
