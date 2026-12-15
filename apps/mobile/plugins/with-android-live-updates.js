const { withAndroidManifest, withGradleProperties, withProjectBuildGradle } = require('expo/config-plugins');

const COMPILE_SDK_VERSION = 36;
const TARGET_SDK_VERSION = 35;
const PROMOTED_NOTIFICATIONS_PERMISSION = 'android.permission.POST_PROMOTED_NOTIFICATIONS';
const SUPPRESS_UNSUPPORTED_COMPILE_SDK_KEY = 'android.suppressUnsupportedCompileSdk';

/**
 * Pure helper updating Android `build.gradle` so `compileSdkVersion` is 36
 * (required by Android 16 platform Live Updates APIs) while keeping
 * `targetSdkVersion` pinned at 35.
 */
function applyAndroidLiveUpdatesGradle(source) {
  let next = source;
  next = next.replace(
    /(compileSdkVersion\s*=\s*Integer\.parseInt\(\s*findProperty\(['"]android\.compileSdkVersion['"]\)\s*\?:\s*['"])\d+(['"]\s*\))/,
    `$1${COMPILE_SDK_VERSION}$2`,
  );
  next = next.replace(/(compileSdkVersion\s*=\s*)\d+(?!\d)/, `$1${COMPILE_SDK_VERSION}`);
  next = next.replace(
    /(targetSdkVersion\s*=\s*Integer\.parseInt\(\s*findProperty\(['"]android\.targetSdkVersion['"]\)\s*\?:\s*['"])\d+(['"]\s*\))/,
    `$1${TARGET_SDK_VERSION}$2`,
  );
  return next;
}

function applyAndroidLiveUpdatesProperties(props) {
  const next = Array.isArray(props) ? [...props] : [];
  const upsert = (key, value) => {
    const idx = next.findIndex((item) => item.type === 'property' && item.key === key);
    if (idx >= 0) {
      next[idx] = { ...next[idx], value: String(value) };
    } else {
      next.push({ type: 'property', key, value: String(value) });
    }
  };
  upsert('android.compileSdkVersion', COMPILE_SDK_VERSION);
  upsert('android.targetSdkVersion', TARGET_SDK_VERSION);
  upsert(SUPPRESS_UNSUPPORTED_COMPILE_SDK_KEY, COMPILE_SDK_VERSION);
  return next;
}

function applyAndroidLiveUpdatesManifest(manifestDoc) {
  const existing = Array.isArray(manifestDoc?.manifest?.['uses-permission'])
    ? manifestDoc.manifest['uses-permission']
    : [];
  const alreadyPresent = existing.some((item) => item?.$?.['android:name'] === PROMOTED_NOTIFICATIONS_PERMISSION);
  if (!alreadyPresent) {
    manifestDoc.manifest['uses-permission'] = [
      ...existing,
      {
        $: {
          'android:name': PROMOTED_NOTIFICATIONS_PERMISSION,
        },
      },
    ];
  }
  return manifestDoc;
}

/**
 * Configures Android builds for Live Updates (API 36 `compileSdkVersion` with
 * `targetSdkVersion = 35` preserved and `POST_PROMOTED_NOTIFICATIONS` declared).
 */
function withAndroidLiveUpdates(config) {
  config = withGradleProperties(config, (mod) => {
    mod.modResults = applyAndroidLiveUpdatesProperties(mod.modResults);
    return mod;
  });

  config = withProjectBuildGradle(config, (mod) => {
    if (mod.modResults.language === 'groovy') {
      mod.modResults.contents = applyAndroidLiveUpdatesGradle(mod.modResults.contents);
    }
    return mod;
  });

  config = withAndroidManifest(config, (mod) => {
    mod.modResults = applyAndroidLiveUpdatesManifest(mod.modResults);
    return mod;
  });

  return config;
}

module.exports = withAndroidLiveUpdates;
module.exports.COMPILE_SDK_VERSION = COMPILE_SDK_VERSION;
module.exports.TARGET_SDK_VERSION = TARGET_SDK_VERSION;
module.exports.PROMOTED_NOTIFICATIONS_PERMISSION = PROMOTED_NOTIFICATIONS_PERMISSION;
module.exports.applyAndroidLiveUpdatesGradle = applyAndroidLiveUpdatesGradle;
module.exports.applyAndroidLiveUpdatesProperties = applyAndroidLiveUpdatesProperties;
module.exports.applyAndroidLiveUpdatesManifest = applyAndroidLiveUpdatesManifest;
