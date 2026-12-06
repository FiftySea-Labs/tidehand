import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import test from 'node:test';
import {
  __resetKeyCommandsForTest,
  dispatchKeyCommand,
  enterModalKeyScope,
  hasActiveModalKeyScope,
  isKeyCommandsBlocked,
  isTideHandKeyCommandId,
  setKeyCommandBlocker,
  subscribeKeyCommand,
} from './features/keyboard/keyCommands';
import { createAppLockController } from './features/security/appLock';
import {
  computeModalKeyboardLift,
  computeModalPresentation,
  isDockedKeyboard,
  updateTrackedFullHeight,
} from './features/ui/keyboardGeometry';
import { computeAdaptiveLayout, resolveWindowSizeClass } from './theme/adaptiveLayout';
import { resolveFallbackDeviceName } from './transport/deviceIdentity';

const require = createRequire(import.meta.url);
const mobileRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');

test('Pad Phase 1 (AC-1): computeAdaptiveLayout classifies compact, medium, and expanded viewports with capped reading widths', () => {
  assert.equal(resolveWindowSizeClass(390), 'compact');
  assert.equal(resolveWindowSizeClass(699), 'compact');
  assert.equal(resolveWindowSizeClass(700), 'medium');
  assert.equal(resolveWindowSizeClass(834), 'medium');
  assert.equal(resolveWindowSizeClass(960), 'expanded');
  assert.equal(resolveWindowSizeClass(1366), 'expanded');

  const phone = computeAdaptiveLayout(390, 844);
  assert.equal(phone.sizeClass, 'compact');
  assert.equal(phone.isWide, false);
  assert.equal(phone.useCenteredModal, false);
  assert.equal(phone.readingMaxWidth, 390);
  assert.equal(phone.libraryGridColumns, 2);

  const ipadPortrait = computeAdaptiveLayout(820, 1180);
  assert.equal(ipadPortrait.sizeClass, 'medium');
  assert.equal(ipadPortrait.isWide, true);
  assert.equal(ipadPortrait.isDesktopWide, false);
  assert.equal(ipadPortrait.useCenteredModal, true);
  assert.equal(ipadPortrait.readingMaxWidth, 720);
  assert.equal(ipadPortrait.detailMaxWidth, 720);
  assert.equal(ipadPortrait.modalCardWidth, 560);
  assert.equal(ipadPortrait.libraryGridColumns, 3);
  assert.ok(ipadPortrait.userBubbleMaxWidth <= 540);

  const ipadLandscape = computeAdaptiveLayout(1366, 1024);
  assert.equal(ipadLandscape.sizeClass, 'expanded');
  assert.equal(ipadLandscape.isDesktopWide, true);
  assert.equal(ipadLandscape.isLandscape, true);
  assert.equal(ipadLandscape.readingMaxWidth, 760);
  assert.equal(ipadLandscape.detailMaxWidth, 820);
  assert.equal(ipadLandscape.userBubbleMaxWidth, 540);
  assert.equal(ipadLandscape.modalCardWidth, 560);
  assert.equal(ipadLandscape.sheetModalMaxWidth, 820);
  assert.equal(ipadLandscape.libraryGridColumns, 4);
});

test('Pad Phase 1 (AC-1b): keyboardGeometry ignores iPad floating/hardware keyboards and handles Android edge-to-edge', () => {
  assert.equal(isDockedKeyboard({ width: 1024 }, 1024), true);
  assert.equal(isDockedKeyboard({ width: 320 }, 1024), false);

  // iPad docked soft keyboard lifts modal cleanly.
  assert.equal(
    computeModalKeyboardLift({
      platform: 'ios',
      frame: { screenY: 660, width: 1024, height: 364 },
      viewportWidth: 1024,
      viewportHeight: 1024,
      fullViewportHeight: 1024,
      systemBarBottom: 20,
      isPad: true,
    }),
    364,
  );

  // iPad floating keyboard must NOT add bogus full-height padding.
  assert.equal(
    computeModalKeyboardLift({
      platform: 'ios',
      frame: { screenY: 500, width: 320, height: 260 },
      viewportWidth: 1024,
      viewportHeight: 1024,
      fullViewportHeight: 1024,
      systemBarBottom: 20,
      isPad: true,
    }),
    0,
  );

  // iPad Magic Keyboard thin shortcut bar (55pt) must NOT push centered modals upward.
  assert.equal(
    computeModalKeyboardLift({
      platform: 'ios',
      frame: { screenY: 969, width: 1024, height: 55 },
      viewportWidth: 1024,
      viewportHeight: 1024,
      fullViewportHeight: 1024,
      systemBarBottom: 20,
      isPad: true,
    }),
    0,
  );

  // Android adjustResize already shrunk viewport -> avoid double padding.
  assert.equal(
    computeModalKeyboardLift({
      platform: 'android',
      frame: { screenY: 500, width: 1200, height: 320 },
      viewportWidth: 1200,
      viewportHeight: 500,
      fullViewportHeight: 820,
      systemBarBottom: 24,
    }),
    0,
  );

  // Android adjustResize shrink sequence: width stays 390, height shrinks 844 -> 520.
  // Tracked full height must stay 844 so computeModalKeyboardLift suppresses double padding.
  let tracked = { width: 390, fullHeight: 844 };
  tracked = updateTrackedFullHeight(tracked.fullHeight, tracked.width, 390, 520);
  assert.equal(tracked.fullHeight, 844);
  assert.equal(
    computeModalKeyboardLift({
      platform: 'android',
      frame: { screenY: 520, width: 390, height: 324 },
      viewportWidth: 390,
      viewportHeight: 520,
      fullViewportHeight: tracked.fullHeight,
      systemBarBottom: 24,
    }),
    0,
  );
  // Width change (rotation or Split View resize) resets fullHeight cleanly.
  tracked = updateTrackedFullHeight(tracked.fullHeight, tracked.width, 844, 390);
  assert.equal(tracked.width, 844);
  assert.equal(tracked.fullHeight, 390);

  // Android edge-to-edge unshrunk viewport -> compute net docked lift.
  assert.equal(
    computeModalKeyboardLift({
      platform: 'android',
      frame: { screenY: 820, width: 1200, height: 320 },
      viewportWidth: 1200,
      viewportHeight: 820,
      fullViewportHeight: 820,
      systemBarBottom: 24,
    }),
    296,
  );

  const phoneModal = computeModalPresentation({
    width: 390,
    height: 844,
    keyboardHeight: 0,
    topInset: 47,
    bottomInset: 34,
  });
  assert.equal(phoneModal.centered, false);
  assert.equal(phoneModal.cardWidth, 358);

  const tabletModal = computeModalPresentation({
    width: 1194,
    height: 834,
    keyboardHeight: 0,
    topInset: 24,
    bottomInset: 20,
  });
  assert.equal(tabletModal.centered, true);
  assert.equal(tabletModal.cardWidth, 560);
  assert.ok(tabletModal.maxHeight <= 680);
});

test('Pad Phase 1 (AC-3): AppLock keeps iPad Split View inactive windows visible while still shielding backgrounded locked apps', () => {
  let now = 10_000;
  const auth = {
    isAvailable: async () => true,
    authenticate: async () => ({ success: true }),
  };

  // When App Lock is off, neither inactive nor background raises the veil.
  const offCtrl = createAppLockController({
    authenticator: auth,
    initialTimeout: 'off',
    monotonicNow: () => now,
  });
  offCtrl.onAppStateChange('inactive');
  assert.equal(offCtrl.state.privacyShieldVisible, false);
  offCtrl.onAppStateChange('background');
  assert.equal(offCtrl.state.privacyShieldVisible, false);

  // Default iPhone policy (shieldOnInactive: true) shields on inactive for App Switcher privacy.
  const iphoneCtrl = createAppLockController({
    authenticator: auth,
    initialTimeout: '1m',
    monotonicNow: () => now,
  });
  iphoneCtrl.onAppStateChange('inactive');
  assert.equal(iphoneCtrl.state.privacyShieldVisible, true);
  iphoneCtrl.onAppStateChange('active');
  assert.equal(iphoneCtrl.state.privacyShieldVisible, false);

  // iPad Split View policy (shieldOnInactive: false) keeps transient inactive windows visible,
  // while background immediately raises the privacy shield and locks after elapsed timeout.
  const ipadCtrl = createAppLockController({
    authenticator: auth,
    initialTimeout: '1m',
    shieldOnInactive: false,
    monotonicNow: () => now,
  });
  ipadCtrl.onAppStateChange('inactive');
  assert.equal(ipadCtrl.state.privacyShieldVisible, false);
  ipadCtrl.onAppStateChange('background');
  assert.equal(ipadCtrl.state.privacyShieldVisible, true);
  now += 65_000;
  ipadCtrl.onAppStateChange('active');
  assert.equal(ipadCtrl.state.locked, true);
  assert.equal(ipadCtrl.state.privacyShieldVisible, true);
});

test('Pad Phase 1 (AC-3b): resolveFallbackDeviceName distinguishes iPad and Android Tablet form factors', () => {
  assert.equal(resolveFallbackDeviceName('ios', true, 768), 'iPad');
  assert.equal(resolveFallbackDeviceName('ios', false, 390), 'iPhone');
  assert.equal(resolveFallbackDeviceName('android', false, 600), 'Android Tablet');
  assert.equal(resolveFallbackDeviceName('android', false, 800), 'Android Tablet');
  assert.equal(resolveFallbackDeviceName('android', false, 412), 'Android Phone');
});

test('Pad Phase 1 (AC-4): Android large-screen rotation and optional-features plugins are pure and idempotent', () => {
  const rotationPlugin = require(path.join(mobileRoot, 'plugins', 'with-android-large-screen-rotation.js'));
  const optionalPlugin = require(path.join(mobileRoot, 'plugins', 'with-android-optional-features.js'));

  const manifest: {
    manifest: {
      application: Array<{ activity: Array<{ $: Record<string, string | undefined> }> }>;
      'uses-feature': Array<{ $: Record<string, string> }>;
    };
  } = {
    manifest: {
      application: [
        {
          activity: [
            {
              $: {
                'android:name': '.MainActivity',
                'android:screenOrientation': 'portrait',
              },
            },
          ],
        },
      ],
      'uses-feature': [{ $: { 'android:name': 'android.hardware.camera', 'android:required': 'false' } }],
    },
  };

  rotationPlugin.unlockManifestScreenOrientation(manifest);
  assert.equal(manifest.manifest.application[0].activity[0].$['android:screenOrientation'], undefined);

  const sampleMainActivity = `package com.fiftysea.tidehand.mobile
import android.os.Bundle
import com.facebook.react.ReactActivity

class MainActivity : ReactActivity() {
  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(null)
  }
}
`;
  const once = rotationPlugin.applyAndroidLargeScreenRotationPolicy(sampleMainActivity);
  const twice = rotationPlugin.applyAndroidLargeScreenRotationPolicy(once);
  assert.equal(twice, once);
  assert.ok(once.includes('resolveOrientationForDisplay()'));
  assert.ok(once.includes('displaySmallestWidthDp() >= 600'));
  assert.ok(once.includes('android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.R'));

  optionalPlugin.applyOptionalAndroidFeatures(manifest);
  optionalPlugin.applyOptionalAndroidFeatures(manifest);
  const features = manifest.manifest['uses-feature'] as Array<{ $: Record<string, string> }>;
  const portraitEntries = features.filter((f) => f.$['android:name'] === 'android.hardware.screen.portrait');
  const wifiEntries = features.filter((f) => f.$['android:name'] === 'android.hardware.wifi');
  assert.equal(portraitEntries.length, 1);
  assert.equal(portraitEntries[0]?.$['android:required'], 'false');
  assert.equal(wifiEntries.length, 1);
  assert.equal(wifiEntries[0]?.$['android:required'], 'false');
  assert.equal(
    features.some((f) => f.$['android:name'] === 'android.hardware.camera'),
    true,
  );
});

test('Pad Phase 1 (AC-5): keyCommands LIFO priority stack, native module files, and fingerprint config are wired', () => {
  __resetKeyCommandsForTest();
  assert.equal(isTideHandKeyCommandId('send'), true);
  assert.equal(isTideHandKeyCommandId('toggleSidebar'), true);
  assert.equal(isTideHandKeyCommandId('unknown_cmd'), false);

  const calls: string[] = [];
  const unsubBase = subscribeKeyCommand('escape', () => {
    calls.push('base');
    return true;
  });
  const unsubModal = subscribeKeyCommand('escape', () => {
    calls.push('modal');
    return true;
  });
  const unsubPassThrough = subscribeKeyCommand('escape', () => {
    calls.push('passthrough');
    return false;
  });

  assert.equal(dispatchKeyCommand('escape'), true);
  assert.deepEqual(calls, ['passthrough', 'modal']);

  unsubPassThrough();
  unsubModal();
  calls.length = 0;
  assert.equal(dispatchKeyCommand('escape'), true);
  assert.deepEqual(calls, ['base']);

  unsubBase();
  assert.equal(dispatchKeyCommand('escape'), false);

  // Security blockers (AppLock / ForcedUpdate) suppress all dispatched commands until released.
  let blockedCalls = 0;
  const unsubTab = subscribeKeyCommand('tabBots', () => {
    blockedCalls += 1;
    return true;
  });
  setKeyCommandBlocker('appLock', true);
  assert.equal(isKeyCommandsBlocked(), true);
  assert.equal(dispatchKeyCommand('tabBots'), false);
  assert.equal(blockedCalls, 0);
  setKeyCommandBlocker('forcedUpdate', true);
  setKeyCommandBlocker('appLock', false);
  assert.equal(isKeyCommandsBlocked(), true);
  assert.equal(dispatchKeyCommand('tabBots'), false);
  setKeyCommandBlocker('forcedUpdate', false);
  assert.equal(isKeyCommandsBlocked(), false);
  assert.equal(dispatchKeyCommand('tabBots'), true);
  assert.equal(blockedCalls, 1);
  unsubTab();

  // Modal scope reference counting with idempotent release.
  assert.equal(hasActiveModalKeyScope(), false);
  const releaseA = enterModalKeyScope();
  const releaseB = enterModalKeyScope();
  assert.equal(hasActiveModalKeyScope(), true);
  releaseA();
  releaseA(); // Idempotent double-release must not decrement twice.
  assert.equal(hasActiveModalKeyScope(), true);
  releaseB();
  assert.equal(hasActiveModalKeyScope(), false);

  // Native module sources and fingerprint entries must stay strictly tracked.
  const fp = require(path.join(mobileRoot, 'fingerprint.config.cjs'));
  const trackedPaths = new Set((fp.extraSources ?? []).map((s: { filePath: string }) => s.filePath));
  assert.ok(trackedPaths.has('modules/tidehand-key-commands/ios'));
  assert.ok(trackedPaths.has('modules/tidehand-key-commands/android'));
  assert.ok(trackedPaths.has('modules/tidehand-key-commands/expo-module.config.json'));

  const swiftSource = fs.readFileSync(
    path.join(mobileRoot, 'modules/tidehand-key-commands/ios/TideHandKeyCommandsModule.swift'),
    'utf8',
  );
  assert.ok(swiftSource.includes('hasActiveMarkedText'));
  assert.ok(swiftSource.includes('textDidEndEditingNotification'));
  assert.ok(swiftSource.includes('!spec.modifiers.isEmpty'));

  const kotlinSource = fs.readFileSync(
    path.join(
      mobileRoot,
      'modules/tidehand-key-commands/android/src/main/java/com/fiftysea/tidehand/mobile/keycommands/TideHandKeyCommandsModule.kt',
    ),
    'utf8',
  );
  assert.ok(kotlinSource.includes('KeyCommandWindowCallback'));
  assert.ok(kotlinSource.includes('event.repeatCount != 0'));
  assert.ok(kotlinSource.includes('event.isShiftPressed || event.isAltPressed'));

  const appConfigSource = fs.readFileSync(path.join(mobileRoot, 'app.config.ts'), 'utf8');
  assert.ok(appConfigSource.includes('./plugins/with-android-large-screen-rotation'));
  assert.ok(appConfigSource.includes('./plugins/with-android-optional-features'));
  assert.ok(appConfigSource.includes('approvals on this device.'));
});
