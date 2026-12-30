import ExpoModulesCore
import Foundation
#if canImport(ImageIO)
import ImageIO
#endif
#if canImport(UIKit)
import UIKit
#endif
#if canImport(ActivityKit)
import ActivityKit
#endif

private let defaultAppGroupIdentifier = "group.com.fiftysea.tidehand.mobile"
private let avatarCacheDirName = "live-activity-avatars"
private let sourceAvatarCacheSubdir = "tidehand-avatars"
private let maxCachedAvatarFiles = 48
private let maxSourceAvatarBytes: Int64 = 512 * 1024
private let avatarTargetPixelSize: CGFloat = 128

private func sanitizeAvatarFileName(_ raw: String?) -> String? {
  guard let raw = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
    return nil
  }
  guard raw != ".", raw != "..", raw.count <= 48 else {
    return nil
  }
  let base = (raw as NSString).lastPathComponent
  guard base == raw, !base.hasPrefix("."), base.hasSuffix(".png") else { return nil }
  let allowed = CharacterSet(charactersIn: "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-")
  guard base.unicodeScalars.allSatisfy({ allowed.contains($0) }) else {
    return nil
  }
  return base
}

private func resolveAppGroupAvatarDirectory() -> URL? {
  let groupId =
    (Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty ?? defaultAppGroupIdentifier
  guard let container = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: groupId) else {
    return nil
  }
  let dir = container.appendingPathComponent(avatarCacheDirName, isDirectory: true)
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  return dir
}

private extension String {
  var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}

private struct LiveActivityInput: Sendable {
  let cycleId: String
  let status: String
  let phase: String
  let phaseLabel: String
  let entityKind: String
  let entityName: String
  let avatarKind: String
  let avatarTone: String
  let avatarGlyph: String
  let avatarFileName: String?
  let detail: String
  let progressMode: String
  let runningCount: Int
  let attentionCount: Int
  let stepCompleted: Int
  let stepTotal: Int
  let deepLink: String
  let startedAtEpochSec: Double
  let isStale: Bool

  init?(dict: [String: Any]) {
    guard let cycleId = dict["cycleId"] as? String, !cycleId.isEmpty else {
      return nil
    }
    let rawStatus = (dict["status"] as? String) ?? "running"
    let validStatuses: Set<String> = ["running", "attention", "completed", "failed"]
    let rawPhase = (dict["phase"] as? String) ?? rawStatus
    let validPhases: Set<String> = ["starting", "thinking", "tool", "responding", "attention", "completed", "failed", "stale"]
    let rawEntityKind = (dict["entityKind"] as? String) ?? "bot"
    let validEntityKinds: Set<String> = ["bot", "flow", "group"]
    let rawAvatarKind = (dict["avatarKind"] as? String) ?? "initials"
    let validAvatarKinds: Set<String> = ["image", "emoji", "initials", "brand"]
    let rawTone = (dict["avatarTone"] as? String) ?? "coral"
    let validTones: Set<String> = ["coral", "cobalt", "sage", "amber", "violet", "teal", "rose", "ink"]
    let rawProgressMode = (dict["progressMode"] as? String) ?? "indeterminate"
    let validProgressModes: Set<String> = ["none", "indeterminate", "determinate"]

    self.cycleId = cycleId
    self.status = validStatuses.contains(rawStatus) ? rawStatus : "running"
    self.phase = validPhases.contains(rawPhase) ? rawPhase : "tool"
    self.phaseLabel = String(((dict["phaseLabel"] as? String) ?? "").prefix(24))
    self.entityKind = validEntityKinds.contains(rawEntityKind) ? rawEntityKind : "bot"
    let rawEntityName = ((dict["entityName"] as? String) ?? "TideHand").trimmingCharacters(in: .whitespacesAndNewlines)
    self.entityName = String((rawEntityName.isEmpty ? "TideHand" : rawEntityName).prefix(64))
    self.avatarKind = validAvatarKinds.contains(rawAvatarKind) ? rawAvatarKind : "initials"
    self.avatarTone = validTones.contains(rawTone) ? rawTone : "coral"
    self.avatarGlyph = String(((dict["avatarGlyph"] as? String) ?? "T").prefix(4))
    self.avatarFileName = sanitizeAvatarFileName(dict["avatarFileName"] as? String)
    self.detail = String(((dict["detail"] as? String) ?? "").prefix(120))
    self.progressMode = validProgressModes.contains(rawProgressMode) ? rawProgressMode : "indeterminate"
    self.runningCount = max(0, (dict["runningCount"] as? NSNumber)?.intValue ?? 0)
    self.attentionCount = max(0, (dict["attentionCount"] as? NSNumber)?.intValue ?? 0)
    self.stepCompleted = max(0, (dict["stepCompleted"] as? NSNumber)?.intValue ?? 0)
    self.stepTotal = max(0, (dict["stepTotal"] as? NSNumber)?.intValue ?? 0)
    let rawLink = (dict["deepLink"] as? String) ?? "tidehand://inbox"
    self.deepLink = rawLink.hasPrefix("tidehand://") ? rawLink : "tidehand://inbox"
    let rawStarted = (dict["startedAtEpochSec"] as? NSNumber)?.doubleValue
    self.startedAtEpochSec = (rawStarted != nil && rawStarted!.isFinite && rawStarted! > 0)
      ? rawStarted!
      : Date().timeIntervalSince1970
    self.isStale = (dict["isStale"] as? Bool) ?? false
  }
}

#if canImport(UIKit)
private func resolveAuthorizedSourceAvatarURL(sourceUri: String) -> URL? {
  let rawURL: URL
  if sourceUri.hasPrefix("file://"), let parsed = URL(string: sourceUri), parsed.isFileURL {
    rawURL = parsed
  } else if sourceUri.hasPrefix("/") {
    rawURL = URL(fileURLWithPath: sourceUri)
  } else {
    return nil
  }

  let canonicalSource = rawURL.resolvingSymlinksInPath().standardizedFileURL
  guard let cachesRoot = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else {
    return nil
  }
  let allowedRoot = cachesRoot
    .appendingPathComponent(sourceAvatarCacheSubdir, isDirectory: true)
    .resolvingSymlinksInPath()
    .standardizedFileURL
  let allowedPrefix = allowedRoot.path.hasSuffix("/") ? allowedRoot.path : "\(allowedRoot.path)/"
  guard canonicalSource.path.hasPrefix(allowedPrefix) else {
    return nil
  }

  guard let values = try? canonicalSource.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey]),
        values.isRegularFile == true,
        let size = values.fileSize,
        size > 0,
        Int64(size) <= maxSourceAvatarBytes else {
    return nil
  }
  return canonicalSource
}

private func decodeBoundedThumbnail(from fileURL: URL, maxPixelSize: CGFloat) -> UIImage? {
  #if canImport(ImageIO)
  guard let source = CGImageSourceCreateWithURL(fileURL as CFURL, [kCGImageSourceShouldCache: false] as CFDictionary) else {
    return nil
  }
  let options: [CFString: Any] = [
    kCGImageSourceCreateThumbnailFromImageAlways: true,
    kCGImageSourceShouldCacheImmediately: true,
    kCGImageSourceCreateThumbnailWithTransform: true,
    kCGImageSourceThumbnailMaxPixelSize: Int(maxPixelSize * 2),
  ]
  guard let cgImage = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
    return nil
  }
  return UIImage(cgImage: cgImage)
  #else
  guard let data = try? Data(contentsOf: fileURL) else { return nil }
  return UIImage(data: data)
  #endif
}

private func writeDownscaledAvatarToAppGroup(fileName: String, sourceUri: String) -> String? {
  guard let safeName = sanitizeAvatarFileName(fileName),
        let dir = resolveAppGroupAvatarDirectory(),
        let canonicalSource = resolveAuthorizedSourceAvatarURL(sourceUri: sourceUri),
        let image = decodeBoundedThumbnail(from: canonicalSource, maxPixelSize: avatarTargetPixelSize) else {
    return nil
  }

  let targetSize = CGSize(width: avatarTargetPixelSize, height: avatarTargetPixelSize)
  let format = UIGraphicsImageRendererFormat()
  format.scale = 1
  format.opaque = false
  let renderer = UIGraphicsImageRenderer(size: targetSize, format: format)
  let resized = renderer.image { _ in
    let srcSize = image.size
    guard srcSize.width > 0 && srcSize.height > 0 else { return }
    let scale = max(targetSize.width / srcSize.width, targetSize.height / srcSize.height)
    let drawW = srcSize.width * scale
    let drawH = srcSize.height * scale
    let rect = CGRect(
      x: (targetSize.width - drawW) / 2,
      y: (targetSize.height - drawH) / 2,
      width: drawW,
      height: drawH
    )
    image.draw(in: rect)
  }

  guard let pngData = resized.pngData() else { return nil }
  let destination = dir.appendingPathComponent(safeName)
  do {
    try pngData.write(to: destination, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    try? FileManager.default.setAttributes([.modificationDate: Date()], ofItemAtPath: destination.path)
    pruneAvatarCache(in: dir)
    return safeName
  } catch {
    return nil
  }
}

private func pruneAvatarCache(in dir: URL) {
  let keys: [URLResourceKey] = [.contentModificationDateKey]
  guard let files = try? FileManager.default.contentsOfDirectory(
    at: dir,
    includingPropertiesForKeys: keys,
    options: [.skipsHiddenFiles]
  ), files.count > maxCachedAvatarFiles else {
    return
  }
  let sorted = files.sorted { lhs, rhs in
    let lDate = (try? lhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
    let rDate = (try? rhs.resourceValues(forKeys: Set(keys)).contentModificationDate) ?? .distantPast
    return lDate > rDate
  }
  for stale in sorted.dropFirst(maxCachedAvatarFiles) {
    try? FileManager.default.removeItem(at: stale)
  }
}
#endif

#if canImport(ActivityKit)
@available(iOS 16.2, *)
private actor LiveActivityCoordinator {
  private enum PendingOperation: Sendable {
    case startOrUpdate(LiveActivityInput)
    case end(input: LiveActivityInput?, immediate: Bool)
  }

  private var activeCycleId: String?
  private var dismissedCycleId: String?
  private var endedByAppIds: Set<String> = []
  private var observerTasks: [String: Task<Void, Never>] = [:]
  private var pendingOperation: PendingOperation?
  private var pendingWaiters: [CheckedContinuation<Bool, Never>] = []
  private var latestEnqueuedSeq: UInt64 = 0
  private var isDraining = false
  private var isDisposed = false
  private let onDismissed: @Sendable (String) -> Void

  init(onDismissed: @escaping @Sendable (String) -> Void) {
    self.onDismissed = onDismissed
  }

  private func staleDate(for status: String) -> Date? {
    switch status {
    case "attention":
      return Date().addingTimeInterval(60 * 60)
    case "completed", "failed":
      return nil
    default:
      return Date().addingTimeInterval(15 * 60)
    }
  }

  private func makeContentState(from input: LiveActivityInput) -> TideHandLiveActivityAttributes.ContentState {
    return TideHandLiveActivityAttributes.ContentState(
      status: input.status,
      phase: input.phase,
      phaseLabel: input.phaseLabel,
      entityKind: input.entityKind,
      entityName: input.entityName,
      avatarKind: input.avatarKind,
      avatarTone: input.avatarTone,
      avatarGlyph: input.avatarGlyph,
      avatarFileName: input.avatarFileName,
      detail: input.detail,
      progressMode: input.progressMode,
      runningCount: input.runningCount,
      attentionCount: input.attentionCount,
      stepCompleted: input.stepCompleted,
      stepTotal: input.stepTotal,
      deepLink: input.deepLink,
      startedAtEpochSec: input.startedAtEpochSec,
      isStale: input.isStale
    )
  }

  private func observeDismissal(for activity: Activity<TideHandLiveActivityAttributes>) {
    let activityId = activity.id
    let cycleId = activity.attributes.cycleId
    observerTasks[activityId]?.cancel()
    observerTasks[activityId] = Task { [weak self] in
      for await state in activity.activityStateUpdates {
        if state == .dismissed || state == .ended {
          await self?.handleActivityStateClosed(activityId: activityId, cycleId: cycleId, state: state)
          break
        }
      }
    }
  }

  private func handleActivityStateClosed(activityId: String, cycleId: String, state: ActivityState) {
    observerTasks[activityId] = nil
    let appEnded = endedByAppIds.remove(activityId) != nil
    if state == .dismissed && !appEnded {
      dismissedCycleId = cycleId
      if activeCycleId == cycleId {
        activeCycleId = nil
      }
      onDismissed(cycleId)
    }
  }

  /// Coalesces concurrent ActivityKit calls with latest-wins semantics and monotonic
  /// sequence protection across suspension points so out-of-order Tasks or bursty updates
  /// never resurrect ended activities or pile stale frames into `liveactivitiesd`.
  private func enqueue(_ operation: PendingOperation, seq: UInt64) async -> Bool {
    guard !isDisposed else { return false }
    guard seq >= latestEnqueuedSeq else { return true }
    latestEnqueuedSeq = seq
    return await withCheckedContinuation { continuation in
      if pendingOperation != nil {
        let superseded = pendingWaiters
        pendingWaiters.removeAll(keepingCapacity: true)
        for waiter in superseded {
          waiter.resume(returning: true)
        }
      }
      pendingOperation = operation
      pendingWaiters.append(continuation)
      if !isDraining {
        isDraining = true
        Task {
          await self.drainQueue()
        }
      }
    }
  }

  private func drainQueue() async {
    while !isDisposed, let operation = pendingOperation {
      let waiters = pendingWaiters
      pendingOperation = nil
      pendingWaiters.removeAll(keepingCapacity: true)

      let result: Bool
      switch operation {
      case let .startOrUpdate(input):
        result = await performStartOrUpdate(input: input)
      case let .end(input, immediate):
        result = await performEnd(input: input, immediate: immediate)
      }

      for waiter in waiters {
        waiter.resume(returning: result)
      }
    }
    if isDisposed && !pendingWaiters.isEmpty {
      let waiters = pendingWaiters
      pendingOperation = nil
      pendingWaiters.removeAll()
      for waiter in waiters {
        waiter.resume(returning: false)
      }
    }
    isDraining = false
  }

  func startOrUpdate(input: LiveActivityInput, seq: UInt64) async -> Bool {
    return await enqueue(.startOrUpdate(input), seq: seq)
  }

  private func performStartOrUpdate(input: LiveActivityInput) async -> Bool {
    guard !isDisposed, ActivityAuthorizationInfo().areActivitiesEnabled else {
      return false
    }
    // Respect manual swipe-dismiss for the same run cycle.
    if dismissedCycleId == input.cycleId {
      return false
    }

    let state = makeContentState(from: input)
    let content = ActivityContent(state: state, staleDate: staleDate(for: input.status))
    let existing = Activity<TideHandLiveActivityAttributes>.activities

    if let matching = existing.first(where: {
      $0.attributes.cycleId == input.cycleId && ($0.activityState == .active || $0.activityState == .stale)
    }) {
      // End any redundant activities from older cycles first.
      for other in existing where other.id != matching.id && other.activityState != .dismissed {
        if observerTasks[other.id] != nil {
          endedByAppIds.insert(other.id)
        }
        await other.end(nil, dismissalPolicy: .immediate)
      }
      guard !isDisposed else { return false }
      activeCycleId = input.cycleId
      if observerTasks[matching.id] == nil {
        observeDismissal(for: matching)
      }
      await matching.update(content)
      return true
    }

    // End any previous cycle activities cleanly before requesting a new one.
    for other in existing where other.activityState != .dismissed {
      if observerTasks[other.id] != nil {
        endedByAppIds.insert(other.id)
      }
      await other.end(nil, dismissalPolicy: .immediate)
    }
    guard !isDisposed else { return false }

    // Never start a brand-new Live Activity directly into a terminal state.
    if input.status == "completed" || input.status == "failed" {
      activeCycleId = nil
      return false
    }

    do {
      let attrs = TideHandLiveActivityAttributes(cycleId: input.cycleId)
      let created = try Activity<TideHandLiveActivityAttributes>.request(
        attributes: attrs,
        content: content,
        pushType: nil
      )
      guard !isDisposed else { return false }
      activeCycleId = input.cycleId
      observeDismissal(for: created)
      return true
    } catch {
      return false
    }
  }

  func end(input: LiveActivityInput?, immediate: Bool, seq: UInt64) async -> Bool {
    return await enqueue(.end(input: input, immediate: immediate), seq: seq)
  }

  private func performEnd(input: LiveActivityInput?, immediate: Bool) async -> Bool {
    let existing = Activity<TideHandLiveActivityAttributes>.activities.filter { $0.activityState != .dismissed }
    activeCycleId = nil
    guard !existing.isEmpty else {
      return true
    }
    // Terminal ended activities rely on `dismissalPolicy` rather than `staleDate` so iOS
    // does not schedule a redundant background stale re-archive at the dismissal instant.
    let finalContent: ActivityContent<TideHandLiveActivityAttributes.ContentState>? = input.map {
      ActivityContent(state: makeContentState(from: $0), staleDate: nil)
    }
    let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .after(Date().addingTimeInterval(20))
    for activity in existing {
      if observerTasks[activity.id] != nil {
        endedByAppIds.insert(activity.id)
      }
      await activity.end(finalContent, dismissalPolicy: policy)
    }
    return true
  }

  func cleanup() {
    isDisposed = true
    for task in observerTasks.values {
      task.cancel()
    }
    observerTasks.removeAll()
    endedByAppIds.removeAll()
    pendingOperation = nil
    let waiters = pendingWaiters
    pendingWaiters.removeAll()
    for waiter in waiters {
      waiter.resume(returning: false)
    }
  }
}
#endif

public final class TideHandLiveActivityModule: Module {
  // Expo's shared async queue can be blocked by notification permission queries.
  // Assign the queues at the bridge boundary so lifecycle calls stay ordered and responsive.
  private let activityQueue = DispatchQueue(label: "com.fiftysea.tidehand.live-activity", qos: .userInitiated)
  private let imageQueue = DispatchQueue(label: "com.fiftysea.tidehand.live-activity-photo", qos: .utility)
  private let coordinatorLock = NSLock()
  private var coordinatorStorage: AnyObject?
  private var nextOpSeq: UInt64 = 0

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func nextSequence() -> UInt64 {
    coordinatorLock.lock()
    defer { coordinatorLock.unlock() }
    nextOpSeq &+= 1
    return nextOpSeq
  }
  @available(iOS 16.2, *)
  private func getCoordinator() -> LiveActivityCoordinator {
    coordinatorLock.lock()
    defer { coordinatorLock.unlock() }
    if let existing = coordinatorStorage as? LiveActivityCoordinator {
      return existing
    }
    nonisolated(unsafe) weak var weakSelf = self
    let created = LiveActivityCoordinator { cycleId in
      DispatchQueue.main.async {
        weakSelf?.sendEvent("onDismissed", ["cycleId": cycleId])
      }
    }
    coordinatorStorage = created
    return created
  }

  private func takeCoordinator() -> AnyObject? {
    coordinatorLock.lock()
    defer { coordinatorLock.unlock() }
    let existing = coordinatorStorage
    coordinatorStorage = nil
    return existing
  }
  #endif

  public func definition() -> ModuleDefinition {
    Name("TideHandLiveActivity")

    Events("onDismissed")

    Function("getSupportInfo") { () -> [String: Bool] in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        let enabled = ActivityAuthorizationInfo().areActivitiesEnabled
        return [
          "supported": true,
          "enabled": enabled,
          "promotedSupported": false,
          "promotedEnabled": false,
        ]
      }
      #endif
      return [
        "supported": false,
        "enabled": false,
        "promotedSupported": false,
        "promotedEnabled": false,
      ]
    }

    Function("hasActiveNotification") { () -> Bool in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        return Activity<TideHandLiveActivityAttributes>.activities.contains { $0.activityState != .dismissed }
      }
      #endif
      return false
    }

    AsyncFunction("startOrUpdate") { (payload: [String: Any], promise: Promise) in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        guard let input = LiveActivityInput(dict: payload) else {
          promise.resolve(false)
          return
        }
        let coordinator = self.getCoordinator()
        let seq = self.nextSequence()
        Task {
          let ok = await coordinator.startOrUpdate(input: input, seq: seq)
          promise.resolve(ok)
        }
        return
      }
      #endif
      promise.resolve(false)
    }.runOnQueue(activityQueue)

    AsyncFunction("end") { (payload: [String: Any]?, promise: Promise) in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        let immediate = (payload?["immediate"] as? Bool) ?? true
        let input = payload.flatMap { LiveActivityInput(dict: $0) }
        let coordinator = self.getCoordinator()
        let seq = self.nextSequence()
        Task {
          let ok = await coordinator.end(input: input, immediate: immediate, seq: seq)
          promise.resolve(ok)
        }
        return
      }
      #endif
      promise.resolve(false)
    }.runOnQueue(activityQueue)

    AsyncFunction("cacheAvatarImage") { (fileName: String, sourceUri: String, promise: Promise) in
      #if canImport(UIKit)
      promise.resolve(writeDownscaledAvatarToAppGroup(fileName: fileName, sourceUri: sourceUri))
      #else
      promise.resolve(nil)
      #endif
    }.runOnQueue(imageQueue)

    Function("openPromotionSettings") { () -> Bool in
      return false
    }

    OnDestroy {
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *), let coordinator = self.takeCoordinator() as? LiveActivityCoordinator {
        Task {
          await coordinator.cleanup()
        }
      }
      #endif
    }
  }
}
