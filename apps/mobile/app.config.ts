import { existsSync } from 'node:fs';
import { join } from 'node:path';

const BUNDLE_ID = process.env.TIDEHAND_IOS_BUNDLE_ID?.trim() || 'com.fiftysea.tidehand.mobile';
const ANDROID_PACKAGE = process.env.TIDEHAND_ANDROID_PACKAGE?.trim() || 'com.fiftysea.tidehand.mobile';
const APP_GROUP_ID = process.env.TIDEHAND_APP_GROUP_ID?.trim() || `group.${BUNDLE_ID}`;
const KEYCHAIN_ACCESS_GROUP = `$(AppIdentifierPrefix)${APP_GROUP_ID}`;
const appEnv = process.env.EXPO_PUBLIC_APP_ENV?.trim() || 'development';
const apsEnvironment = appEnv === 'development' ? 'development' : 'production';
const appleTeamId = (process.env.TIDEHAND_APPLE_TEAM_ID || process.env.APPLE_TEAM_ID)?.trim() || undefined;
const googleServicesFile = process.env.TIDEHAND_GOOGLE_SERVICES_FILE?.trim() || undefined;
const enableSelfUpdateApk = process.env.TIDEHAND_ENABLE_SELF_UPDATE_APK === '1';
const otaUrl = process.env.TIDEHAND_MOBILE_OTA_URL?.trim() || '';
const defaultOtaCertFile = join(__dirname, 'certs', 'ota-cert.pem');
const otaCertPath =
  process.env.TIDEHAND_MOBILE_OTA_CERT_PATH?.trim() || (existsSync(defaultOtaCertFile) ? './certs/ota-cert.pem' : '');
const easProjectId = process.env.EAS_PROJECT_ID?.trim() || '';
const easOwner = process.env.EAS_OWNER?.trim() || '';
const easSlug = process.env.EAS_SLUG?.trim() || 'tidehand';
const MOBILE_RELEASE_META = {
  version: '0.1.34',
  iosVersion: '0.1.2',
} as const;
const targetPlatform =
  (process.env.TIDEHAND_MOBILE_PLATFORM || process.env.EAS_BUILD_PLATFORM)?.trim().toLowerCase() || '';
const resolvedAppVersion = targetPlatform === 'ios' ? MOBILE_RELEASE_META.iosVersion : MOBILE_RELEASE_META.version;

const otaChannel = appEnv === 'preview' ? 'preview' : 'production';

const updatesConfig = otaUrl?.startsWith('https://')
  ? {
      enabled: true,
      url: otaUrl,
      requestHeaders: {
        'expo-channel-name': otaChannel,
      },
      checkAutomatically: 'NEVER',
      fallbackToCacheTimeout: 0,
      ...(otaCertPath
        ? {
            codeSigningCertificate: otaCertPath,
            codeSigningMetadata: {
              keyid: 'main',
              alg: 'rsa-v1_5-sha256',
            },
          }
        : {}),
    }
  : {
      enabled: false,
      checkAutomatically: 'NEVER',
      fallbackToCacheTimeout: 0,
    };

export default {
  expo: {
    name: 'TideHand',
    slug: easSlug,
    ...(easOwner ? { owner: easOwner } : {}),
    version: resolvedAppVersion,
    scheme: 'tidehand',
    icon: './assets/icons/app-icon.png',
    splash: {
      image: './assets/splash/splash-light.png',
      resizeMode: 'contain',
      backgroundColor: '#F5F3F0',
    },
    orientation: 'portrait',
    userInterfaceStyle: 'automatic',
    newArchEnabled: true,
    runtimeVersion: {
      policy: 'fingerprint',
    },
    updates: updatesConfig,
    ios: {
      bundleIdentifier: BUNDLE_ID,
      buildNumber: '114',
      supportsTablet: true,
      ...(appleTeamId ? { appleTeamId } : {}),
      entitlements: {
        'aps-environment': apsEnvironment,
        ...(process.env.TIDEHAND_DISABLE_IOS_COMMUNICATION_NOTIFICATIONS === '1'
          ? {}
          : { 'com.apple.developer.usernotifications.communication': true }),
        'com.apple.security.application-groups': [APP_GROUP_ID],
        'keychain-access-groups': [KEYCHAIN_ACCESS_GROUP],
      },
      infoPlist: {
        ITSAppUsesNonExemptEncryption: false,
        UIBackgroundModes: ['remote-notification', 'audio'],
        NSUserActivityTypes: ['INSendMessageIntent'],
        TideHandAppGroup: APP_GROUP_ID,
        TideHandKeychainAccessGroup: KEYCHAIN_ACCESS_GROUP,
        NSAppTransportSecurity: {
          NSAllowsLocalNetworking: true,
          // Apple ATS treats RFC 6598 (100.64.0.0/10) as non-local, so direct Tailscale
          // overlay WebSockets use MagicDNS `*.ts.net` (all traffic remains protected by
          // TideHand's mandatory inner X25519 + Ed25519 + AES-256-GCM E2EE layer).
          NSExceptionDomains: {
            'ts.net': {
              NSIncludesSubdomains: true,
              NSExceptionAllowsInsecureHTTPLoads: true,
            },
          },
        },
        NSBonjourServices: ['_tidehand._tcp'],
        LSApplicationQueriesSchemes: ['maps'],
        NSLocalNetworkUsageDescription:
          'TideHand uses your local Wi-Fi network to connect directly to your Mac with end-to-end encryption.',
        NSCameraUsageDescription:
          'TideHand uses the camera to scan your Mac pairing QR code and capture photos you attach to a conversation.',
        NSPhotoLibraryUsageDescription:
          'TideHand accesses photos you select so you can share them with your BOTs on your Mac.',
        NSCalendarsWriteOnlyAccessUsageDescription:
          'TideHand adds events to your calendar only when you tap Add to Calendar on an action card.',
        NSMicrophoneUsageDescription:
          'TideHand uses the microphone for voice dictation and in-app lecture or voice-note recording in your projects.',
        NSSpeechRecognitionUsageDescription:
          'TideHand uses on-device speech recognition to transcribe your voice input.',
        NSFaceIDUsageDescription:
          'TideHand uses Face ID to protect your remote conversations and approvals on this device.',
      },
    },
    android: {
      package: ANDROID_PACKAGE,
      versionCode: 77,
      edgeToEdgeEnabled: true,
      softwareKeyboardLayoutMode: 'resize',
      ...(googleServicesFile ? { googleServicesFile } : {}),
      adaptiveIcon: {
        foregroundImage: './assets/icons/android-adaptive-foreground.png',
        monochromeImage: './assets/icons/android-adaptive-monochrome.png',
        backgroundColor: '#1C1B1A',
      },
      permissions: [
        'android.permission.CAMERA',
        'android.permission.RECORD_AUDIO',
        'android.permission.ACCESS_COARSE_LOCATION',
        'android.permission.ACCESS_FINE_LOCATION',
        'android.permission.ACCESS_NETWORK_STATE',
        'android.permission.POST_NOTIFICATIONS',
        'android.permission.FOREGROUND_SERVICE',
        'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
        'android.permission.USE_BIOMETRIC',
        'android.permission.USE_FINGERPRINT',
        ...(enableSelfUpdateApk ? ['android.permission.REQUEST_INSTALL_PACKAGES'] : []),
      ],
      // Strip excess audio/video/write-storage and undeclared media-playback foreground-service permissions.
      blockedPermissions: [
        'android.permission.READ_MEDIA_VIDEO',
        'android.permission.READ_MEDIA_AUDIO',
        'android.permission.WRITE_EXTERNAL_STORAGE',
        'android.permission.FOREGROUND_SERVICE_MEDIA_PLAYBACK',
      ],
      intentFilters: [
        {
          action: 'VIEW',
          category: ['BROWSABLE', 'DEFAULT'],
          data: [
            { scheme: 'tidehand', host: 'pair' },
            { scheme: 'tidehand', host: 'host' },
            { scheme: 'tidehand', host: 'bots' },
            { scheme: 'tidehand', host: 'flows' },
            { scheme: 'tidehand', host: 'groups' },
            { scheme: 'tidehand', host: 'attention' },
            { scheme: 'tidehand', host: 'tasks' },
            { scheme: 'tidehand', host: 'inbox' },
            { scheme: 'tidehand', host: 'projects' },
            { scheme: 'tidehand', host: 'quick-capture' },
          ],
        },
      ],
    },
    plugins: [
      'expo-router',
      'expo-secure-store',
      'expo-font',
      'expo-localization',
      [
        'expo-notifications',
        {
          icon: './assets/icons/notification-icon.png',
          color: '#C94630',
        },
      ],
      'expo-updates',
      [
        'expo-audio',
        {
          microphonePermission:
            'TideHand uses your microphone for voice dictation and in-app lecture or voice-note recording in your projects.',
        },
      ],
      [
        'expo-speech-recognition',
        {
          microphonePermission:
            'TideHand uses your microphone for voice dictation and in-app lecture or voice-note recording in your projects.',
          speechRecognitionPermission: 'TideHand uses speech recognition to turn voice dictation into messages.',
          androidSpeechServicePackages: ['com.google.android.googlequicksearchbox'],
        },
      ],
      [
        'expo-location',
        {
          locationWhenInUsePermission:
            'TideHand uses your location only when you tap Share Location to help your BOT answer nearby places, weather, or route questions.',
          locationAlwaysAndWhenInUsePermission: false,
          locationAlwaysPermission: false,
          isIosBackgroundLocationEnabled: false,
          isAndroidBackgroundLocationEnabled: false,
          isAndroidForegroundServiceEnabled: false,
        },
      ],
      [
        'expo-calendar',
        {
          calendarPermission: 'TideHand adds events to your calendar only when you tap Add to Calendar.',
          // `expo-calendar@14.1.x` invokes `RemindersPermissionRequester.getPermissions()`
          // unconditionally inside `CalendarModule.OnCreate` on iOS cold launch and calls
          // `EXFatal` if `NSRemindersFullAccessUsageDescription` / `NSRemindersUsageDescription`
          // are absent. TideHand never calls `requestRemindersPermissionsAsync` at runtime.
          remindersPermission:
            'TideHand requests reminders access only if you choose to save a reminder from an action card.',
        },
      ],
      [
        'expo-media-library',
        {
          photosPermission: 'TideHand accesses the screenshot you choose to attach to a conversation.',
          savePhotosPermission:
            'TideHand saves images to your photo library only when you tap Save in the image viewer.',
        },
      ],
      [
        'expo-share-intent',
        {
          iosAppGroupIdentifier: APP_GROUP_ID,
          iosShareExtensionName: 'TideHandShareExtension',
          iosShareExtensionBundleIdentifier: `${BUNDLE_ID}.share-extension`,
          iosActivationRules: {
            NSExtensionActivationSupportsWebURLWithMaxCount: 1,
            NSExtensionActivationSupportsWebPageWithMaxCount: 1,
            NSExtensionActivationSupportsText: true,
            NSExtensionActivationSupportsImageWithMaxCount: 10,
            NSExtensionActivationSupportsFileWithMaxCount: 5,
          },
          androidIntentFilters: ['text/*', 'image/*', '*/*'],
          androidMultiIntentFilters: ['image/*', '*/*'],
        },
      ],
      [
        './plugins/with-notification-service',
        {
          targetName: 'TideHandNotificationService',
          bundleIdentifier: `${BUNDLE_ID}.notification-service`,
          groupIdentifier: APP_GROUP_ID,
        },
      ],
      [
        './plugins/with-live-activity-widget',
        {
          targetName: 'TideHandLiveActivityWidget',
          bundleIdentifier: `${BUNDLE_ID}.live-activity-widget`,
          groupIdentifier: APP_GROUP_ID,
        },
      ],
      './plugins/with-android-live-updates',
      './plugins/with-brand-assets',
      './plugins/with-ios-scene-lifecycle',
      './plugins/with-ios-rnscreens-fabric-fix',
      './plugins/with-expo-native-guards',
      './plugins/with-android-release-optimization',
      './plugins/with-android-large-screen-rotation',
      './plugins/with-android-optional-features',
      './plugins/with-android-discarded-saved-state',
    ],
    experiments: {
      typedRoutes: true,
    },
    extra: {
      appEnv,
      otaPolicyBaseUrl: process.env.TIDEHAND_MOBILE_POLICY_BASE_URL?.trim() || '',
      ...(easProjectId ? { eas: { projectId: easProjectId } } : {}),
    },
  },
};
