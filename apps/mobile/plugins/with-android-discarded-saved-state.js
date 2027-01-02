const { withMainActivity } = require('expo/config-plugins');
const { mergeContents } = require('@expo/config-plugins/build/utils/generateCode');

const BUNDLE_IMPORT = 'import android.os.Bundle';

const DISCARD_SAVED_STATE_MEMBER = `  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    outState.clear()
  }`;

function mergeBlock(src, newSrc, tag, anchor, offset) {
  return mergeContents({ src, newSrc, tag, anchor, offset, comment: '//' }).contents;
}

/**
 * Pure helper injecting `onSaveInstanceState` Bundle clearing into Kotlin `MainActivity`.
 * Prevents large React Native / Screens view-state hierarchies from exceeding Android's
 * 1 MiB Binder `TransactionTooLargeException` limit when backgrounding active chat screens.
 */
function applyDiscardedSavedInstanceState(source) {
  let next = source;
  if (!/^import android\.os\.Bundle\b/m.test(next)) {
    next = mergeBlock(next, BUNDLE_IMPORT, 'tidehand-discarded-saved-state-import', /^package\s+[^\r\n]+$/, 1);
  }
  return mergeBlock(
    next,
    DISCARD_SAVED_STATE_MEMBER,
    'tidehand-discarded-saved-state-member',
    /^class MainActivity\s*:\s*ReactActivity\(\)/,
    1,
  );
}

/**
 * Expo CNG config plugin clearing `MainActivity` `onSaveInstanceState` bundles on Android.
 */
function withAndroidDiscardedSavedState(config) {
  return withMainActivity(config, (mod) => {
    if (mod.modResults.language !== 'kt') {
      throw new Error('with-android-discarded-saved-state requires a Kotlin MainActivity.');
    }
    mod.modResults.contents = applyDiscardedSavedInstanceState(mod.modResults.contents);
    return mod;
  });
}

module.exports = withAndroidDiscardedSavedState;
module.exports.applyDiscardedSavedInstanceState = applyDiscardedSavedInstanceState;
