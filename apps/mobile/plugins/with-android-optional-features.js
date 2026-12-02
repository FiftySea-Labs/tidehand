const { withAndroidManifest } = require('expo/config-plugins');

const OPTIONAL_ANDROID_FEATURES = ['android.hardware.screen.portrait', 'android.hardware.wifi'];

/**
 * Pure helper marking portrait screen orientation and Wi-Fi hardware as optional so
 * landscape-primary Android tablets and ChromeOS devices remain eligible on Google Play.
 */
function applyOptionalAndroidFeatures(manifestDoc) {
  const existing = Array.isArray(manifestDoc?.manifest?.['uses-feature']) ? manifestDoc.manifest['uses-feature'] : [];
  const preserved = existing.filter((entry) => !OPTIONAL_ANDROID_FEATURES.includes(entry?.$?.['android:name']));
  manifestDoc.manifest['uses-feature'] = [
    ...preserved,
    ...OPTIONAL_ANDROID_FEATURES.map((name) => ({
      $: {
        'android:name': name,
        'android:required': 'false',
      },
    })),
  ];
  return manifestDoc;
}

function withAndroidOptionalFeatures(config) {
  return withAndroidManifest(config, (mod) => {
    mod.modResults = applyOptionalAndroidFeatures(mod.modResults);
    return mod;
  });
}

module.exports = withAndroidOptionalFeatures;
module.exports.OPTIONAL_ANDROID_FEATURES = OPTIONAL_ANDROID_FEATURES;
module.exports.applyOptionalAndroidFeatures = applyOptionalAndroidFeatures;
