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
#endif
