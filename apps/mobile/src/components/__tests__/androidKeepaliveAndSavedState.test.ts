import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';
import test from 'node:test';
import appConfig from '../../../app.config';
import { ATTENTION_SWAP_GUARD_MS, createAttentionSwapGuardTracker } from '../attention/attentionSwapGuard';

const require = createRequire(import.meta.url);
const { applyDiscardedSavedInstanceState } = require('../../../plugins/with-android-discarded-saved-state.js') as {
  applyDiscardedSavedInstanceState: (source: string) => string;
};
const { applyAndroidLargeScreenRotationPolicy } = require('../../../plugins/with-android-large-screen-rotation.js') as {
  applyAndroidLargeScreenRotationPolicy: (source: string) => string;
};

const SAMPLE_MAIN_ACTIVITY_KT = `package com.fiftysea.tidehand.mobile

import android.os.Bundle
import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
  }

  override fun getMainComponentName(): String = "main"
}
`;

test('with-android-discarded-saved-state injects onSaveInstanceState outState.clear() idempotently and is registered in app.config.ts', () => {
  const once = applyDiscardedSavedInstanceState(SAMPLE_MAIN_ACTIVITY_KT);
  assert.match(once, /override fun onSaveInstanceState\(outState: Bundle\)/u);
  assert.match(once, /super\.onSaveInstanceState\(outState\)/u);
  assert.match(once, /outState\.clear\(\)/u);

  const twice = applyDiscardedSavedInstanceState(once);
  assert.equal(twice, once, 'applyDiscardedSavedInstanceState must be strictly idempotent');

  // Composes cleanly with large-screen rotation MainActivity transformations.
  const combined = applyDiscardedSavedInstanceState(applyAndroidLargeScreenRotationPolicy(SAMPLE_MAIN_ACTIVITY_KT));
  assert.match(combined, /override fun onConfigurationChanged/u);
  assert.match(combined, /override fun onSaveInstanceState\(outState: Bundle\)/u);
  assert.equal(
    combined.match(/override fun onSaveInstanceState/gu)?.length,
    1,
    'MainActivity must contain exactly one onSaveInstanceState override',
  );

  const plugins = appConfig.expo.plugins as unknown[];
  assert.ok(
    plugins.includes('./plugins/with-android-discarded-saved-state'),
    'app.config.ts must register ./plugins/with-android-discarded-saved-state',
  );
});

test('TideHandKeepaliveService.kt enforces synchronized desiredForeground + startRequested + hasPromotedForeground state machine', () => {
  const ktPath = resolve(
    import.meta.dirname,
    '../../../modules/tidehand-android-installer/android/src/main/java/com/fiftysea/tidehand/mobile/installer/TideHandKeepaliveService.kt',
  );
  const source = readFileSync(ktPath, 'utf8');

  assert.match(source, /private val stateLock = Any\(\)/u);
  assert.match(source, /private var desiredForeground = false/u);
  assert.match(source, /private var startRequested = false/u);
  assert.match(source, /private var hasPromotedForeground = false/u);
  assert.match(source, /private val activeServiceRef = AtomicReference<TideHandKeepaliveService\?>\(null\)/u);

  // stop() must flip desiredForeground = false under stateLock (never early-returning on !isRunning.get())
  // and must tear down in-process rather than queuing a racing context.startService(ACTION_STOP) intent.
  assert.equal(source.includes('if (!isRunning.get()) return'), false);
  assert.equal(
    /fun stop[\s\S]*?context\.startService\(/u.test(source),
    false,
    'stop() must tear down active service directly in-process instead of queuing startService(ACTION_STOP)',
  );

  // onStartCommand must call startForeground first and immediately tear down with stopSelf(startId) if !desiredForeground.
  assert.match(source, /if \(!promoteToForeground\(intent\)\)/u);
  assert.match(source, /if \(shouldTeardownNow\) \{\s*\/\/[^\n]*\n\s*stopForegroundAndSelf\(startId\)/u);
  assert.match(source, /stopSelf\(stopStartId\)/u);

  // teardownIfNotDesired() must check desiredForeground and reset flags atomically in one synchronized(stateLock) block,
  // and onDestroy() must guard startRequested reset via activeServiceRef.compareAndSet(this, null) && !desiredForeground.
  assert.match(
    source,
    /private fun teardownIfNotDesired\(\) \{\s*val stopStartId: Int\? = synchronized\(stateLock\) \{\s*if \(desiredForeground \|\| !hasPromotedForeground\)/u,
  );
  assert.match(source, /val wasActiveInstance = activeServiceRef\.compareAndSet\(this, null\)/u);
  assert.match(source, /if \(!desiredForeground\) \{\s*startRequested = false\s*\}/u);
});

test('Mobile attentionSwapGuard allows immediate initial tap on single card while guarding 500ms after card swap or prior decision', () => {
  let now = 50_000;
  const tracker = createAttentionSwapGuardTracker({ now: () => now });
  const scope = tracker.createCardScope();

  assert.equal(scope.observeItem('m-att-1', true), 0);
  assert.equal(scope.isBlockedNow(), false);

  tracker.recordDecisionSubmitted();
  now += 120;
  const nextScope = tracker.createCardScope();
  assert.equal(nextScope.observeItem('m-att-2', true), ATTENTION_SWAP_GUARD_MS - 120);
  assert.equal(nextScope.isBlockedNow(), true);

  now += ATTENTION_SWAP_GUARD_MS;
  assert.equal(nextScope.observeItem('m-att-2', true), 0);
  assert.equal(nextScope.isBlockedNow(), false);
});
