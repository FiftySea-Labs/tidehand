import CryptoKit
import Foundation
import Security
import UserNotifications

/// Decrypts end-to-end sealed TideHand push notifications before iOS displays them (M14 §3 & §7).
///
/// Cryptographic contract (byte-for-byte compatible with `packages/remote-protocol/src/push-seal.ts`):
/// - Key derivation: `HKDF-SHA256(ikm: pushSealSecret (32B), salt: 16B, info: "tidehand-push-seal-v1", L: 32)`
/// - Cipher: `AES-256-GCM(key: 32B, nonce: 12B, ct || tag(16B), aad: "tidehand-push-v1")`
/// - Secret storage: App Group shared Keychain (`service: "com.fiftysea.tidehand.mobile.push-seal"`),
///   using `TideHandKeychainAccessGroup` (`$(AppIdentifierPrefix)group.com.fiftysea.tidehand.mobile`).
final class NotificationService: UNNotificationServiceExtension {
  private var contentHandler: ((UNNotificationContent) -> Void)?
  private var bestAttemptContent: UNMutableNotificationContent?

  override func didReceive(
    _ request: UNNotificationRequest,
    withContentHandler contentHandler: @escaping (UNNotificationContent) -> Void
  ) {
    self.contentHandler = contentHandler
    guard let mutable = request.content.mutableCopy() as? UNMutableNotificationContent else {
      contentHandler(request.content)
      return
    }
    self.bestAttemptContent = mutable

    guard
      let envelope = TideHandPushSealCrypto.extractEnvelope(from: mutable.userInfo),
      let opened = TideHandPushSealCrypto.openUsingSharedKeychain(
        envelope: envelope,
        preferredHostId: mutable.userInfo["hostId"] as? String
      )
    else {
      // Safe fallback: never expose raw ciphertext or leak host metadata.
      mutable.title = "TideHand"
      mutable.body = "You have a new pending item."
      mutable.categoryIdentifier = ""
      contentHandler(mutable)
      self.contentHandler = nil
      return
    }

    mutable.title = opened.title
    mutable.body = opened.body
    if !opened.hostName.isEmpty {
      mutable.subtitle = opened.hostName
    }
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

    contentHandler(mutable)
    self.contentHandler = nil
  }

  override func serviceExtensionTimeWillExpire() {
    if let handler = contentHandler, let best = bestAttemptContent {
      handler(best)
    }
    contentHandler = nil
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

struct SealedPushContentPayload: Decodable {
  let v: Int
  let hostId: String
  let hostName: String
  let kind: String
  let title: String
  let body: String
  let deepLink: String
  let collapseId: String
  let attentionId: String?
  let runId: String?
  let requiresUnlock: Bool?
  let quickActions: [PushQuickActionPayload]?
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

  static func openUsingSharedKeychain(
    envelope: SealedPushEnvelopePayload,
    preferredHostId: String?
  ) -> SealedPushContentPayload? {
    let secrets = loadAllKeychainSecrets(preferredHostId: preferredHostId)
    for secret in secrets {
      if let opened = open(secret: secret, envelope: envelope) {
        return opened
      }
    }
    return nil
  }

  private static func loadAllKeychainSecrets(preferredHostId: String?) -> [Data] {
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
