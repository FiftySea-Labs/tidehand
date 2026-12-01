import ExpoModulesCore
import Foundation
import Security

/// Synchronizes per-host 32-byte `pushSealSecret` values into the shared Keychain
/// Access Group so `TideHandNotificationService` can decrypt APNs pushes even when
/// the main app process is terminated (M14 §7), and exposes the active APNs
/// environment (`development` vs `production`) from the embedded provisioning profile.
public final class TideHandPushSealModule: Module {
  private let service = "com.fiftysea.tidehand.mobile.push-seal"

  public func definition() -> ModuleDefinition {
    Name("TideHandPushSeal")

    AsyncFunction("setHostSecret") { (hostId: String, secretB64u: String) in
      guard let data = secretB64u.data(using: .utf8), !hostId.isEmpty else { return }
      var query = self.baseQuery(hostId: hostId)
      SecItemDelete(query as CFDictionary)
      query[kSecValueData as String] = data
      query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
      SecItemAdd(query as CFDictionary, nil)
    }

    AsyncFunction("deleteHostSecret") { (hostId: String) in
      guard !hostId.isEmpty else { return }
      let query = self.baseQuery(hostId: hostId)
      SecItemDelete(query as CFDictionary)
    }

    AsyncFunction("getPushEnvironment") { () -> String in
      return self.detectApnsEnvironment()
    }
  }

  private func baseQuery(hostId: String) -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: hostId,
    ]
    if let keychainGroup = Bundle.main.object(forInfoDictionaryKey: "TideHandKeychainAccessGroup") as? String,
       !keychainGroup.isEmpty,
       !keychainGroup.contains("$(") {
      query[kSecAttrAccessGroup as String] = keychainGroup
    } else if let group = Bundle.main.object(forInfoDictionaryKey: "TideHandAppGroup") as? String, !group.isEmpty {
      query[kSecAttrAccessGroup as String] = group
    }
    return query
  }

  private func detectApnsEnvironment() -> String {
    if let url = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
       let data = try? Data(contentsOf: url),
       let text = String(data: data, encoding: .isoLatin1) {
      if let keyRange = text.range(of: "<key>aps-environment</key>"),
         let start = text.range(of: "<string>", range: keyRange.upperBound..<text.endIndex),
         let end = text.range(of: "</string>", range: start.upperBound..<text.endIndex) {
        let value = text[start.upperBound..<end.lowerBound].trimmingCharacters(in: .whitespacesAndNewlines)
        if value == "development" || value == "production" {
          return value
        }
      }
    }
    #if DEBUG
    return "development"
    #else
    return "production"
    #endif
  }
}
