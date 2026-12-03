const { withAndroidManifest, withMainActivity } = require('expo/config-plugins');
const { mergeContents } = require('@expo/config-plugins/build/utils/generateCode');

const LARGE_SCREEN_MIN_SW_DP = 600;

const KOTLIN_IMPORTS = `import android.content.pm.ActivityInfo
import android.content.res.Configuration`;

const APPLY_BEFORE_CREATE = '    requestedOrientation = resolveOrientationForDisplay()';

const ORIENTATION_MEMBERS = `  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val targetOrientation = resolveOrientationForDisplay()
    if (requestedOrientation != targetOrientation) {
      requestedOrientation = targetOrientation
    }
  }

  private fun resolveOrientationForDisplay(): Int =
    if (displaySmallestWidthDp() >= ${LARGE_SCREEN_MIN_SW_DP}) ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
    else ActivityInfo.SCREEN_ORIENTATION_PORTRAIT

  private fun displaySmallestWidthDp(): Float {
    if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R) {
      return resources.configuration.smallestScreenWidthDp.toFloat()
    }
    val bounds = windowManager.maximumWindowMetrics.bounds
    return minOf(bounds.width(), bounds.height()) / resources.displayMetrics.density
  }`;

function mergeBlock(src, newSrc, tag, anchor, offset) {
  return mergeContents({ src, newSrc, tag, anchor, offset, comment: '//' }).contents;
}

/**
 * Pure helper injecting runtime display-width orientation selection into Kotlin `MainActivity`:
 * phones (`sw < 600dp`) stay portrait while tablets and large-screen displays (`sw >= 600dp`)
 * rotate freely and support multi-window resizability.
 */
function applyAndroidLargeScreenRotationPolicy(source) {
  let next = mergeBlock(
    source,
    KOTLIN_IMPORTS,
    'tidehand-large-screen-rotation-imports',
    /^import android\.os\.Bundle\s*$/,
    1,
  );
  next = mergeBlock(next, APPLY_BEFORE_CREATE, 'tidehand-large-screen-rotation-create', /^\s*super\.onCreate\(/, 0);
  return mergeBlock(
    next,
    ORIENTATION_MEMBERS,
    'tidehand-large-screen-rotation-members',
    /^class MainActivity\s*:\s*ReactActivity\(\)/,
    1,
  );
}

/**
 * Pure helper removing the static `android:screenOrientation` lock from `.MainActivity`
 * so Android 16 (API 36) and Google Play Large Screen checks recognize full resizability.
 */
function unlockManifestScreenOrientation(manifestDoc) {
  const activities = manifestDoc?.manifest?.application?.[0]?.activity ?? [];
  const mainActivity = activities.find((activity) => activity?.$?.['android:name'] === '.MainActivity');
  if (!mainActivity?.$) {
    throw new Error('with-android-large-screen-rotation: .MainActivity not found in AndroidManifest.xml');
  }
  delete mainActivity.$['android:screenOrientation'];
  return manifestDoc;
}

/**
 * Expo CNG plugin unlocking orientation and multi-window resizability on Android tablets
 * (`sw >= 600dp`) while preserving portrait lock on compact phones.
 */
function withAndroidLargeScreenRotation(config) {
  config = withMainActivity(config, (mod) => {
    if (mod.modResults.language !== 'kt') {
      throw new Error('with-android-large-screen-rotation requires a Kotlin MainActivity.');
    }
    mod.modResults.contents = applyAndroidLargeScreenRotationPolicy(mod.modResults.contents);
    return mod;
  });

  config = withAndroidManifest(config, (mod) => {
    mod.modResults = unlockManifestScreenOrientation(mod.modResults);
    return mod;
  });

  return config;
}

module.exports = withAndroidLargeScreenRotation;
module.exports.LARGE_SCREEN_MIN_SW_DP = LARGE_SCREEN_MIN_SW_DP;
module.exports.applyAndroidLargeScreenRotationPolicy = applyAndroidLargeScreenRotationPolicy;
module.exports.unlockManifestScreenOrientation = unlockManifestScreenOrientation;
