/**
 * Strict Expo native fingerprint configuration for TideHand mobile.
 *
 * Ensures every local native module or extension change (including `modules/tidehand-glass`,
 * `modules/tidehand-push-seal`, and `plugins/notification-service`) produces a new
 * `runtimeVersion` hash so incompatible JS OTA bundles are never delivered to older binaries.
 */
module.exports = {
  preset: 'strict',
  // Skip EAS project metadata (`owner`, `extra.eas`, `updates.url`) so local macOS Xcode builds
  // and CI/EAS OTA publish jobs compute identical fingerprints regardless of EAS env secrets.
  sourceSkips: ['PackageJsonAndroidAndIosScriptsIfNotContainRun', 'ExpoConfigEASProject'],
  fileHookTransform(source, chunk, isEndOfFile) {
    // Strip non-ABI EAS `slug` (not removed by `ExpoConfigEASProject`, while `ExpoConfigSchemes`
    // would also strip native deep-link `scheme`) and signing-only `ios.appleTeamId` from
    // `expoConfig` so local macOS builds, CI/EAS OTA jobs, and custom-slug forks compute
    // identical fingerprints.
    if (source.type === 'contents' && source.id === 'expoConfig' && isEndOfFile && chunk != null) {
      try {
        const raw = Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          delete parsed.slug;
          if (parsed.ios && typeof parsed.ios === 'object') {
            delete parsed.ios.appleTeamId;
          }
        }
        return JSON.stringify(parsed);
      } catch {
        return chunk;
      }
    }
    return chunk;
  },
  extraSources: [
    {
      type: 'dir',
      filePath: 'modules/tidehand-glass/ios',
      reasons: ['TideHand Liquid Glass iOS native Swift module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-glass/expo-module.config.json',
      reasons: ['TideHand Liquid Glass native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-push-seal/ios',
      reasons: ['TideHand sealed push iOS Keychain & APNs environment module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-push-seal/android',
      reasons: ['TideHand sealed push Android Keystore & FCM decryption module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-push-seal/expo-module.config.json',
      reasons: ['TideHand sealed push native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-android-installer/android',
      reasons: ['TideHand non-GMS Android keepalive and verified APK installer native source'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-android-installer/expo-module.config.json',
      reasons: ['TideHand non-GMS Android keepalive and verified APK installer module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-app-icon/ios',
      reasons: ['TideHand iOS alternate App Icon native Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-app-icon/android',
      reasons: ['TideHand Android alternate App Icon activity-alias Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-app-icon/expo-module.config.json',
      reasons: ['TideHand alternate App Icon native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-key-commands/ios',
      reasons: ['TideHand iPadOS hardware keyboard shortcuts native Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-key-commands/android',
      reasons: ['TideHand Android hardware keyboard shortcuts native Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-key-commands/expo-module.config.json',
      reasons: ['TideHand hardware keyboard shortcuts native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-pinned-transport/ios',
      reasons: ['TideHand SPKI-pinned TLS Network.framework iOS native Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-pinned-transport/android',
      reasons: ['TideHand SPKI-pinned TLS OkHttp Android native Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-pinned-transport/expo-module.config.json',
      reasons: ['TideHand SPKI-pinned TLS native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-share-snapshot/ios',
      reasons: ['TideHand conversation long-image iOS native WKWebView snapshot module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-share-snapshot/android',
      reasons: ['TideHand conversation long-image Android native WebView snapshot module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-share-snapshot/expo-module.config.json',
      reasons: ['TideHand conversation long-image native snapshot module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-live-activity/ios',
      reasons: ['TideHand iOS Live Activities (ActivityKit) native Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-live-activity/android',
      reasons: ['TideHand Android Live Updates native Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-live-activity/expo-module.config.json',
      reasons: ['TideHand Live Activity native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-lan-discovery/ios',
      reasons: ['TideHand iOS Bonjour/mDNS LAN discovery native Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-lan-discovery/android',
      reasons: ['TideHand Android NsdManager LAN discovery native Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-lan-discovery/expo-module.config.json',
      reasons: ['TideHand mDNS LAN discovery native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-composer-paste/ios',
      reasons: ['TideHand iOS native TextInput media paste wrapper Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-composer-paste/android',
      reasons: ['TideHand Android native OnReceiveContent media paste wrapper Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-composer-paste/expo-module.config.json',
      reasons: ['TideHand native composer paste wrapper module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-selectable-text/ios',
      reasons: ['TideHand iOS native UITextView partial selection and edit menu Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-selectable-text/android',
      reasons: ['TideHand Android native AppCompatTextView selection and ActionMode Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-selectable-text/expo-module.config.json',
      reasons: ['TideHand native selectable text module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-quick-capture/ios',
      reasons: ['TideHand iOS Siri App Intents and Quick-Capture WidgetKit bridge Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-quick-capture/android',
      reasons: ['TideHand Android Home Screen Quick-Capture AppWidget Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-quick-capture/expo-module.config.json',
      reasons: ['TideHand Quick-Capture native module config'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-doc-scanner/ios',
      reasons: ['TideHand iOS VisionKit and PDFKit document scanner Swift module'],
    },
    {
      type: 'dir',
      filePath: 'modules/tidehand-doc-scanner/android',
      reasons: ['TideHand Android ML Kit document scanner Kotlin module'],
    },
    {
      type: 'file',
      filePath: 'modules/tidehand-doc-scanner/expo-module.config.json',
      reasons: ['TideHand document scanner native module config'],
    },
    {
      type: 'dir',
      filePath: 'assets/icons/alternates',
      reasons: ['TideHand compiled iOS/Android alternate App Icon raster assets'],
    },
    {
      type: 'dir',
      filePath: 'plugins/notification-service',
      reasons: ['TideHand sealed push iOS NotificationServiceExtension native source'],
    },
    {
      type: 'dir',
      filePath: 'plugins/live-activity-widget',
      reasons: ['TideHand iOS WidgetKit Live Activity extension SwiftUI source'],
    },
  ],
};
