import ExpoModulesCore
import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

private struct LiveActivityInput: Sendable {
  let cycleId: String
  let status: String
  let entityName: String
  let detail: String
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
    self.cycleId = cycleId
    self.status = validStatuses.contains(rawStatus) ? rawStatus : "running"
    self.entityName = String(((dict["entityName"] as? String) ?? "TideHand").prefix(64))
    self.detail = String(((dict["detail"] as? String) ?? "").prefix(120))
    self.runningCount = max(0, (dict["runningCount"] as? NSNumber)?.intValue ?? 0)
    self.attentionCount = max(0, (dict["attentionCount"] as? NSNumber)?.intValue ?? 0)
    self.stepCompleted = max(0, (dict["stepCompleted"] as? NSNumber)?.intValue ?? 0)
    self.stepTotal = max(0, (dict["stepTotal"] as? NSNumber)?.intValue ?? 0)
    let rawLink = (dict["deepLink"] as? String) ?? "tidehand://inbox"
    self.deepLink = rawLink.hasPrefix("tidehand://") ? rawLink : "tidehand://inbox"
    self.startedAtEpochSec = (dict["startedAtEpochSec"] as? NSNumber)?.doubleValue ?? Date().timeIntervalSince1970
    self.isStale = (dict["isStale"] as? Bool) ?? false
  }
}

#if canImport(ActivityKit)
@available(iOS 16.2, *)
private actor LiveActivityCoordinator {
  private var activeCycleId: String?
  private var dismissedCycleId: String?
  private var endedByAppIds: Set<String> = []
  private var observerTasks: [String: Task<Void, Never>] = [:]
  private var operationQueueTail: Task<Void, Never>?
  private let onDismissed: @Sendable (String) -> Void

  init(onDismissed: @escaping @Sendable (String) -> Void) {
    self.onDismissed = onDismissed
  }

  private func staleDate(for status: String) -> Date {
    switch status {
    case "attention":
      return Date().addingTimeInterval(60 * 60)
    case "completed", "failed":
      return Date().addingTimeInterval(20)
    default:
      return Date().addingTimeInterval(15 * 60)
    }
  }

  private func makeContentState(from input: LiveActivityInput) -> TideHandLiveActivityAttributes.ContentState {
    return TideHandLiveActivityAttributes.ContentState(
      status: input.status,
      entityName: input.entityName,
      detail: input.detail,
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

  /// Serializes ActivityKit operations inside actor isolation across suspension points
  /// so concurrent start/update/end calls cannot interleave.
  private func runSerialized<T: Sendable>(
    _ operation: @escaping @Sendable () async -> T
  ) async -> T {
    let previous = operationQueueTail
    let task = Task<T, Never> {
      await previous?.value
      return await operation()
    }
    operationQueueTail = Task<Void, Never> {
      _ = await task.value
    }
    return await task.value
  }

  func startOrUpdate(input: LiveActivityInput) async -> Bool {
    return await runSerialized {
      await self.performStartOrUpdate(input: input)
    }
  }

  private func performStartOrUpdate(input: LiveActivityInput) async -> Bool {
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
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
      for other in existing where other.id != matching.id {
        endedByAppIds.insert(other.id)
        await other.end(nil, dismissalPolicy: .immediate)
      }
      activeCycleId = input.cycleId
      if observerTasks[matching.id] == nil {
        observeDismissal(for: matching)
      }
      await matching.update(content)
      return true
    }

    // End any previous cycle activities cleanly before requesting a new one.
    for other in existing {
      endedByAppIds.insert(other.id)
      await other.end(nil, dismissalPolicy: .immediate)
    }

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
      activeCycleId = input.cycleId
      observeDismissal(for: created)
      return true
    } catch {
      return false
    }
  }

  func end(input: LiveActivityInput?, immediate: Bool) async -> Bool {
    return await runSerialized {
      await self.performEnd(input: input, immediate: immediate)
    }
  }

  private func performEnd(input: LiveActivityInput?, immediate: Bool) async -> Bool {
    let existing = Activity<TideHandLiveActivityAttributes>.activities
    activeCycleId = nil
    guard !existing.isEmpty else {
      return true
    }
    let finalContent: ActivityContent<TideHandLiveActivityAttributes.ContentState>? = input.map {
      ActivityContent(state: makeContentState(from: $0), staleDate: staleDate(for: $0.status))
    }
    let policy: ActivityUIDismissalPolicy = immediate ? .immediate : .after(Date().addingTimeInterval(20))
    for activity in existing {
      endedByAppIds.insert(activity.id)
      await activity.end(finalContent, dismissalPolicy: policy)
    }
    return true
  }

  func cleanup() {
    for task in observerTasks.values {
      task.cancel()
    }
    observerTasks.removeAll()
    operationQueueTail = nil
  }
}
#endif

public final class TideHandLiveActivityModule: Module {
  private let coordinatorLock = NSLock()
  private var coordinatorStorage: AnyObject?

  #if canImport(ActivityKit)
  @available(iOS 16.2, *)
  private func getCoordinator() -> LiveActivityCoordinator {
    coordinatorLock.lock()
    defer { coordinatorLock.unlock() }
    if let existing = coordinatorStorage as? LiveActivityCoordinator {
      return existing
    }
    let created = LiveActivityCoordinator { [weak self] cycleId in
      DispatchQueue.main.async {
        self?.sendEvent("onDismissed", ["cycleId": cycleId])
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

    AsyncFunction("startOrUpdate") { (payload: [String: Any], promise: Promise) in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        guard let input = LiveActivityInput(dict: payload) else {
          promise.resolve(false)
          return
        }
        let coordinator = self.getCoordinator()
        Task {
          let ok = await coordinator.startOrUpdate(input: input)
          promise.resolve(ok)
        }
        return
      }
      #endif
      promise.resolve(false)
    }

    AsyncFunction("end") { (payload: [String: Any]?, promise: Promise) in
      #if canImport(ActivityKit)
      if #available(iOS 16.2, *) {
        let immediate = (payload?["immediate"] as? Bool) ?? true
        let input = payload.flatMap { LiveActivityInput(dict: $0) }
        let coordinator = self.getCoordinator()
        Task {
          let ok = await coordinator.end(input: input, immediate: immediate)
          promise.resolve(ok)
        }
        return
      }
      #endif
      promise.resolve(false)
    }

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
