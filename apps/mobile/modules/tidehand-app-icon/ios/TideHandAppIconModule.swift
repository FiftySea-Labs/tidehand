import ExpoModulesCore
import UIKit

/// Native iOS home screen icon switcher backed by `UIApplication.setAlternateIconName`.
/// Alternate icon sets (`AppIcon-<id>`) are compiled by `plugins/with-brand-assets.js`.
public final class TideHandAppIconModule: Module {
  public func definition() -> ModuleDefinition {
    Name("TideHandAppIcon")

    AsyncFunction("getState") { () -> AppIconNativeState in
      var state = AppIconNativeState()
      state.supported = UIApplication.shared.supportsAlternateIcons
      state.current = UIApplication.shared.alternateIconName
      // Report only alternate icon names compiled into this binary so OTA JS updates
      // never present an icon that the installed native build cannot apply.
      state.available = Self.compiledAlternateIcons()
      return state
    }.runOnQueue(.main)

    AsyncFunction("setIcon") { (name: String?, promise: Promise) in
      let application = UIApplication.shared
      guard application.supportsAlternateIcons else {
        promise.reject("ERR_APP_ICON_UNSUPPORTED", "This device does not support alternate app icons.")
        return
      }
      if let name, !Self.compiledAlternateIcons().contains(name) {
        promise.reject("ERR_APP_ICON_UNKNOWN", "This build does not contain icon \"\(name)\".")
        return
      }
      guard application.alternateIconName != name else {
        promise.resolve(nil)
        return
      }
      application.setAlternateIconName(name) { error in
        if let error {
          promise.reject("ERR_APP_ICON_FAILED", error.localizedDescription)
        } else {
          promise.resolve(nil)
        }
      }
    }.runOnQueue(.main)
  }

  private static func compiledAlternateIcons() -> [String] {
    var names = Set<String>()
    for key in ["CFBundleIcons", "CFBundleIcons~ipad"] {
      guard let icons = Bundle.main.object(forInfoDictionaryKey: key) as? [String: Any],
            let alternates = icons["CFBundleAlternateIcons"] as? [String: Any] else { continue }
      names.formUnion(alternates.keys)
    }
    return names.sorted()
  }
}

struct AppIconNativeState: Record {
  @Field var supported = false
  @Field var current: String?
  @Field var available: [String] = []
}
