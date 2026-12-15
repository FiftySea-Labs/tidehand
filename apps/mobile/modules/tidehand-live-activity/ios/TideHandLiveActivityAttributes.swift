import Foundation
#if canImport(ActivityKit)
import ActivityKit

@available(iOS 16.2, *)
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
  }

  public var cycleId: String

  public init(cycleId: String) {
    self.cycleId = cycleId
  }
}
#endif
