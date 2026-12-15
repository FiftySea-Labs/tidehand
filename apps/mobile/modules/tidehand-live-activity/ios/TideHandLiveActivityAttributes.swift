import Foundation
#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.2, *)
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

    public init(
      status: String,
      entityName: String,
      detail: String,
      runningCount: Int,
      attentionCount: Int,
      stepCompleted: Int,
      stepTotal: Int,
      deepLink: String,
      startedAtEpochSec: Double,
      isStale: Bool
    ) {
      self.status = status
      self.entityName = entityName
      self.detail = detail
      self.runningCount = runningCount
      self.attentionCount = attentionCount
      self.stepCompleted = stepCompleted
      self.stepTotal = stepTotal
      self.deepLink = deepLink
      self.startedAtEpochSec = startedAtEpochSec
      self.isStale = isStale
    }
  }

  public var cycleId: String

  public init(cycleId: String) {
    self.cycleId = cycleId
  }
}
#endif
