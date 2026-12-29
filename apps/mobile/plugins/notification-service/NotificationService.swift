import CryptoKit
import Foundation
import Intents
import Security
import UIKit
import UserNotifications

/// Decrypts end-to-end sealed TideHand push notifications before iOS displays them (M14 §3 & §7),
/// applies multi-host subtitle gating, localized fallbacks, and iOS Communication Notifications
/// (`INSendMessageIntent`) to render the speaking BOT/Flow's avatar.
///
/// Cryptographic contract (byte-for-byte compatible with `packages/remote-protocol/src/push-seal.ts`):
/// - Key derivation: `HKDF-SHA256(ikm: pushSealSecret (32B), salt: 16B, info: "tidehand-push-seal-v1", L: 32)`
/// - Cipher: `AES-256-GCM(key: 32B, nonce: 12B, ct || tag(16B), aad: "tidehand-push-v1")`
/// - Secret storage: App Group shared Keychain (`service: "com.fiftysea.tidehand.mobile.push-seal"`),
///   using `TideHandKeychainAccessGroup` (`$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile`).
final class NotificationService: UNNotificationServiceExtension {
  private let completionLock = NSLock()
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    completionLock.lock()
    self.contentHandler = contentHandler
    completionLock.unlock()

    guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
      finish(request.content)
      return
    }
    completionLock.lock()
    self.bestAttemptContent = mutable
    completionLock.unlock()

    let prefs = NotificationExtensionPrefs.load()
    let keychainSecrets = TideHandPushSealCrypto.loadAllKeychainSecrets(
      preferredHostId: mutable.userInfo["hostId"] as? String
    )
    guard
      let envelope = TideHandPushSealCrypto.extractEnvelope(from: mutable.userInfo),
      let opened = TideHandPushSealCrypto.openUsingSecrets(envelope: envelope, secrets: keychainSecrets)
    else {
      // Safe localized fallback: never expose raw ciphertext or leak host metadata.
      let fallback = TideHandNotificationFormat.localizedFallback(
        prefsTitle: prefs?.fallbackTitle,
        prefsBody: prefs?.fallbackBody,
        preferredLanguages: Locale.preferredLanguages
      )
      mutable.title = fallback.title
      mutable.subtitle = ""
      mutable.body = fallback.body
      mutable.categoryIdentifier = ""
      finish(mutable)
      return
    }

    mutable.title = opened.title
    mutable.body = opened.body

    let pairedHostCount = max(prefs?.pairedHostCount ?? 0, keychainSecrets.count)
    let resolvedSubtitle = TideHandNotificationFormat.resolveSubtitle(
      subtitle: opened.subtitle,
      hostName: opened.hostName,
      pairedHostCount: pairedHostCount
    )
    mutable.subtitle = resolvedSubtitle ?? ""

    if !opened.collapseId.isEmpty {
      mutable.threadIdentifier = opened.collapseId
    }

    var nextInfo = mutable.userInfo
    nextInfo.removeValue(forKey: "sealedPayload")
    nextInfo.removeValue(forKey: "th_sealed")
    nextInfo["hostId"] = opened.hostId
    nextInfo["kind"] = opened.kind
    nextInfo["deepLink"] = opened.deepLink
    if let attentionId = opened.attentionId {
      nextInfo["attentionId"] = attentionId
    }
    if let runId = opened.runId {
      nextInfo["runId"] = runId
    }
    nextInfo["requiresUnlock"] = opened.requiresUnlock == true
    mutable.userInfo = nextInfo

    // AC-M14-4: High-risk L1 approvals (requiresUnlock == true) MUST NOT expose
    // lock-screen quick-approve actions.
    if opened.requiresUnlock != true, let actions = opened.quickActions, !actions.isEmpty {
      mutable.categoryIdentifier = "TIDEHAND_APPROVAL_L2"
    } else {
      mutable.categoryIdentifier = ""
    }

    // Phase 2: Elevate to iOS Communication Notification with the speaking entity's avatar.
    // Gracefully falls back to `mutable` if the entitlement is absent or donation fails.
    if let sender = opened.sender, !sender.id.isEmpty, !sender.name.isEmpty {
      TideHandCommunicationAvatar.decorate(content: mutable, opened: opened, sender: sender) { [weak self] decorated in
        self?.finish(decorated)
      }
      return
    }

    finish(mutable)
  }

  override func serviceExtensionTimeWillExpire() {
    completionLock.lock()
    let best = bestAttemptContent
    completionLock.unlock()
    if let best {
      finish(best)
    }
  }

  private func finish(_ content: UNNotificationContent) {
    completionLock.lock()
    let handler = contentHandler
    contentHandler = nil
    bestAttemptContent = nil
    completionLock.unlock()
    handler?(content)
  }
}

/// Loads App Group preferences and cached 128x128 entity avatar PNGs written by the main app.
enum NotificationExtensionPrefs {
  private static let prefsFileName = "notification-prefs.json"
  private static let avatarsDirName = "notification-avatars"

  struct Payload: Decodable {
    let language: String?
    let fallbackTitle: String?
    let fallbackBody: String?
    let pairedHostCount: Int?
  }

  static func appGroupContainerUrl() -> URL? {
    guard let group = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String,
          !group.isEmpty else {
      return nil
    }
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: group)
  }

  static func load() -> Payload? {
    guard let container = appGroupContainerUrl() else { return nil }
    let url = container.appendingPathComponent(prefsFileName)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return try? JSONDecoder().decode(Payload.self, from: data)
  }

  static func loadCachedAvatarPng(hostId: String, entityKey: String) -> Data? {
    guard let container = appGroupContainerUrl() else { return nil }
    let url = container
      .appendingPathComponent(avatarsDirName, isDirectory: true)
      .appendingPathComponent(stableKeyHash(hostId), isDirectory: true)
      .appendingPathComponent("\(stableKeyHash(entityKey)).png")
    return try? Data(contentsOf: url)
  }

  static func stableKeyHash(_ raw: String) -> String {
    let digest = SHA256.hash(data: Data(raw.utf8))
    return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
  }
}

/// Applies iOS Communication Notifications (`INSendMessageIntent`) using the entity's
/// cached avatar PNG (or an instant lightweight tone+emoji/initial badge fallback).
enum TideHandCommunicationAvatar {
  private static let tonePalettes: [String: (bg: UIColor, fg: UIColor)] = [
    "coral": (UIColor(red: 0.980, green: 0.902, blue: 0.886, alpha: 1), UIColor(red: 0.788, green: 0.275, blue: 0.188, alpha: 1)),
    "cobalt": (UIColor(red: 0.898, green: 0.933, blue: 0.984, alpha: 1), UIColor(red: 0.145, green: 0.345, blue: 0.722, alpha: 1)),
    "sage": (UIColor(red: 0.894, green: 0.949, blue: 0.918, alpha: 1), UIColor(red: 0.122, green: 0.451, blue: 0.286, alpha: 1)),
    "amber": (UIColor(red: 0.976, green: 0.937, blue: 0.863, alpha: 1), UIColor(red: 0.706, green: 0.412, blue: 0.055, alpha: 1)),
    "violet": (UIColor(red: 0.933, green: 0.918, blue: 0.988, alpha: 1), UIColor(red: 0.400, green: 0.286, blue: 0.788, alpha: 1)),
    "teal": (UIColor(red: 0.886, green: 0.949, blue: 0.953, alpha: 1), UIColor(red: 0.067, green: 0.459, blue: 0.510, alpha: 1)),
    "rose": (UIColor(red: 0.980, green: 0.906, blue: 0.937, alpha: 1), UIColor(red: 0.729, green: 0.212, blue: 0.408, alpha: 1)),
    "ink": (UIColor(red: 0.925, green: 0.918, blue: 0.902, alpha: 1), UIColor(red: 0.173, green: 0.165, blue: 0.157, alpha: 1)),
  ]

  static func decorate(
    content: UNMutableNotificationContent,
    opened: SealedPushContentPayload,
    sender: PushNotificationSenderPayload,
    completion: @escaping (UNNotificationContent) -> Void
  ) {
    let avatarData = NotificationExtensionPrefs.loadCachedAvatarPng(hostId: opened.hostId, entityKey: sender.id)
      ?? renderFallbackBadge(sender: sender)
    guard let avatarData else {
      completion(content)
      return
    }

    let personId = "\(opened.hostId)/\(sender.id)"
    let conversationId = "\(opened.hostId)/\(sender.conversationId ?? sender.id)"
    let person = INPerson(
      personHandle: INPersonHandle(value: personId, type: .unknown),
      nameComponents: nil,
      displayName: sender.name,
      image: INImage(imageData: avatarData),
      contactIdentifier: nil,
      customIdentifier: personId
    )
    // Preserve custom subtitle details (multi-host suffix, failure/approval status) on group
    // notifications: `speakableGroupName` causes iOS to replace line 2 with `person.displayName`,
    // while omitting `speakableGroupName` causes iOS to display `person.displayName` as line 1.
    // Whenever `content.title` differs from `sender.name` (e.g. delegated `[requester]` approval,
    // schedule auto-pause, or multi-host/failed group chat), deliver the crisp standard banner
    // so iOS never overwrites critical title/subtitle information.
    let cleanSubtitle = content.subtitle.trimmingCharacters(in: .whitespacesAndNewlines)
    let useGroupSpeakableName =
      sender.isGroup == true &&
      (cleanSubtitle.isEmpty || cleanSubtitle.caseInsensitiveCompare(sender.name) == .orderedSame)
    if !useGroupSpeakableName && content.title.caseInsensitiveCompare(sender.name) != .orderedSame {
      completion(content)
      return
    }
    let intent = INSendMessageIntent(
      recipients: nil,
      outgoingMessageType: .outgoingMessageText,
      content: nil,
      speakableGroupName: useGroupSpeakableName ? INSpeakableString(spokenPhrase: content.title) : nil,
      conversationIdentifier: conversationId,
      serviceName: nil,
      sender: person,
      attachments: nil
    )
    if useGroupSpeakableName, let count = sender.recipientCount, count > 0 {
      let metadata = INSendMessageIntentDonationMetadata()
      metadata.recipientCount = count
      intent.donationMetadata = metadata
    }
    let interaction = INInteraction(intent: intent, response: nil)
    interaction.direction = .incoming
    interaction.groupIdentifier = conversationId
    interaction.donate { _ in
      if let updated = try? content.updating(from: intent) {
        completion(updated)
      } else {
        completion(content)
      }
    }
  }

  private static func renderFallbackBadge(sender: PushNotificationSenderPayload) -> Data? {
    let size: CGFloat = 128
    let palette = tonePalettes[sender.tone ?? "coral"] ?? tonePalettes["coral"]!
    let format = UIGraphicsImageRendererFormat()
    format.scale = 1
    format.opaque = true
    let image = UIGraphicsImageRenderer(size: CGSize(width: size, height: size), format: format).image { ctx in
      palette.bg.setFill()
      ctx.cgContext.fill(CGRect(x: 0, y: 0, width: size, height: size))
      let symbol: String
      let font: UIFont
      if let emoji = sender.emoji, !emoji.isEmpty {
        symbol = emoji
        font = UIFont.systemFont(ofSize: size * 0.54)
      } else {
        let initial = sender.initial?.isEmpty == false ? sender.initial! : String(sender.name.prefix(1)).uppercased()
        symbol = initial.isEmpty ? "T" : initial
        font = UIFont.systemFont(ofSize: size * 0.46, weight: .semibold)
      }
      let attrs: [NSAttributedString.Key: Any] = [.font: font, .foregroundColor: palette.fg]
      let ns = symbol as NSString
      let textSize = ns.size(withAttributes: attrs)
      ns.draw(at: CGPoint(x: (size - textSize.width) / 2, y: (size - textSize.height) / 2), withAttributes: attrs)
    }
    return image.pngData()
  }
}

struct SealedPushEnvelopePayload: Decodable {
  let v: Int
  let salt: String
  let iv: String
  let ct: String
}

struct PushQuickActionPayload: Decodable {
  let id: String
  let label: String
}

struct PushNotificationSenderPayload: Decodable {
  let id: String
  let conversationId: String?
  let name: String
  let kind: String
  let tone: String?
  let emoji: String?
  let initial: String?
  let isGroup: Bool?
  let recipientCount: Int?
}

struct SealedPushContentPayload: Decodable {
  let v: Int
  let hostId: String
  let hostName: String
  let kind: String
  let title: String
  let subtitle: String?
  let body: String
  let deepLink: String
  let collapseId: String
  let attentionId: String?
  let runId: String?
  let requiresUnlock: Bool?
  let quickActions: [PushQuickActionPayload]?
  let sender: PushNotificationSenderPayload?
}

/// Pure Foundation notification formatting helpers tested directly under `xcrun swift`.
enum TideHandNotificationFormat {
  static func resolveSubtitle(subtitle: String?, hostName: String, pairedHostCount: Int) -> String? {
    let cleanSubtitle = subtitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cleanHost = hostName.trimmingCharacters(in: .whitespacesAndNewlines)
    if pairedHostCount > 1 && !cleanHost.isEmpty {
      if cleanSubtitle.isEmpty {
        return cleanHost
      }
      if cleanSubtitle.localizedCaseInsensitiveContains(cleanHost) {
        return cleanSubtitle
      }
      return "\(cleanSubtitle) · \(cleanHost)"
    }
    return cleanSubtitle.isEmpty ? nil : cleanSubtitle
  }

  static func localizedFallback(
    prefsTitle: String?,
    prefsBody: String?,
    preferredLanguages: [String]
  ) -> (title: String, body: String) {
    let cleanTitle = prefsTitle?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    let cleanBody = prefsBody?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    if !cleanTitle.isEmpty && !cleanBody.isEmpty {
      return (cleanTitle, cleanBody)
    }
    let isChinese = preferredLanguages.first?.lowercased().hasPrefix("zh") == true
    return isChinese
      ? ("搭把手", "你有一条新通知。")
      : ("TideHand", "You have a new notification.")
  }
}

enum TideHandPushSealCrypto {
  static let keychainService = "com.fiftysea.tidehand.mobile.push-seal"
  static let hkdfInfo = Data("tidehand-push-seal-v1".utf8)
  static let gcmAad = Data("tidehand-push-v1".utf8)

  static func decodeBase64Url(_ input: String) -> Data? {
    var base64 = input
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    let remainder = base64.count % 4
    if remainder > 0 {
      base64.append(String(repeating: "=", count: 4 - remainder))
    }
    return Data(base64Encoded: base64)
  }

  static func open(secret: Data, envelope: SealedPushEnvelopePayload) -> SealedPushContentPayload? {
    guard
      secret.count == 32,
      envelope.v == 1,
      let salt = decodeBase64Url(envelope.salt),
      let iv = decodeBase64Url(envelope.iv),
      let ctWithTag = decodeBase64Url(envelope.ct),
      iv.count == 12,
      ctWithTag.count >= 16
    else {
      return nil
    }

    let ciphertext = ctWithTag.prefix(ctWithTag.count - 16)
    let tag = ctWithTag.suffix(16)

    let derivedKey = HKDF<SHA256>.deriveKey(
      inputKeyMaterial: SymmetricKey(data: secret),
      salt: salt,
      info: hkdfInfo,
      outputByteCount: 32
    )

    guard
      let nonce = try? AES.GCM.Nonce(data: iv),
      let sealedBox = try? AES.GCM.SealedBox(nonce: nonce, ciphertext: ciphertext, tag: tag),
      let plaintext = try? AES.GCM.open(sealedBox, using: derivedKey, authenticating: gcmAad),
      let decoded = try? JSONDecoder().decode(SealedPushContentPayload.self, from: plaintext),
      decoded.v == 1,
      !decoded.hostId.isEmpty,
      !decoded.title.isEmpty
    else {
      return nil
    }
    return decoded
  }

  static func extractEnvelope(from userInfo: [AnyHashable: Any]) -> SealedPushEnvelopePayload? {
    guard let raw = userInfo["sealedPayload"] ?? userInfo["th_sealed"] else { return nil }
    if let jsonString = raw as? String, let data = jsonString.data(using: .utf8) {
      return try? JSONDecoder().decode(SealedPushEnvelopePayload.self, from: data)
    }
    if let dict = raw as? [String: Any],
       let data = try? JSONSerialization.data(withJSONObject: dict) {
      return try? JSONDecoder().decode(SealedPushEnvelopePayload.self, from: data)
    }
    return nil
  }

  static func openUsingSecrets(
    envelope: SealedPushEnvelopePayload,
    secrets: [Data]
  ) -> SealedPushContentPayload? {
    for secret in secrets {
      if let opened = open(secret: secret, envelope: envelope) {
        return opened
      }
    }
    return nil
  }

  static func openUsingSharedKeychain(
    envelope: SealedPushEnvelopePayload,
    preferredHostId: String?
  ) -> SealedPushContentPayload? {
    let secrets = loadAllKeychainSecrets(preferredHostId: preferredHostId)
    return openUsingSecrets(envelope: envelope, secrets: secrets)
  }

  static func loadAllKeychainSecrets(preferredHostId: String?) -> [Data] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: keychainService,
      kSecReturnData as String: true,
      kSecReturnAttributes as String: true,
      kSecMatchLimit as String: kSecMatchLimitAll,
    ]
    if let keychainGroup = Bundle.main.object(forInfoDictionaryKey: "TideHandKeychainAccessGroup") as? String,
       !keychainGroup.isEmpty,
       !keychainGroup.contains("$(") {
      query[kSecAttrAccessGroup as String] = keychainGroup
    } else if let group = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String, !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }

    var result: AnyObject?
    let status = SecItemCopyMatching(query as CFDictionary, &result)
    guard status == errSecSuccess, let rows = result as? [[String: Any]] else {
      return []
    }

    var preferred: [Data] = []
    var others: [Data] = []
    for row in rows {
      guard let data = row[kSecValueData as String] as? Data else { continue }
      let account = row[kSecAttrAccount as String] as? String
      if let b64 = String(data: data, encoding: .utf8), let raw = decodeBase64Url(b64), raw.count == 32 {
        if let preferredHostId, account == preferredHostId {
          preferred.append(raw)
        } else {
          others.append(raw)
        }
      } else if data.count == 32 {
        if let preferredHostId, account == preferredHostId {
          preferred.append(data)
        } else {
          others.append(data)
        }
      }
    }
    return preferred + others
  }
}
