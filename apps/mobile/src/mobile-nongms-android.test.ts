import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import {
  formatKeepaliveNotificationCopy,
  normalizeKeepaliveMode,
  shouldRunNonGmsKeepalive,
} from './features/notifications/nonGmsKeepalive';
import {
  computeSafeApkCachePath,
  evaluateAndroidApkUpdate,
  parseAndroidApkReleaseManifest,
} from './features/updates/androidApkUpdater';

const MOBILE_ROOT = resolve(import.meta.dirname, '..');

test('AC-NONGMS-1: Android APK manifest parser enforces HTTPS + SHA-256 and safe cache path isolation', () => {
  const validSha = 'a'.repeat(64);
  const valid = parseAndroidApkReleaseManifest({
    version: '0.2.0',
    versionCode: 2,
    apkUrl: 'https://github.com/FiftySea-Labs/tidehand/releases/download/v0.2.0/tidehand.apk',
    sha256: validSha.toUpperCase(),
    certSha256: 'b'.repeat(64),
    notes: 'Non-GMS verified release',
  });
  assert.ok(valid);
  assert.equal(valid.sha256, validSha);

  // Rejects HTTP cleartext URL and invalid SHA-256 digests.
  assert.equal(
    parseAndroidApkReleaseManifest({
      version: '0.2.0',
      versionCode: 2,
      apkUrl: 'http://example.com/tidehand.apk',
      sha256: validSha,
    }),
    null,
  );
  assert.equal(
    parseAndroidApkReleaseManifest({
      version: '0.2.0',
      versionCode: 2,
      apkUrl: 'https://example.com/tidehand.apk',
      sha256: 'not-hex',
    }),
    null,
  );

  // Monotonic update evaluation.
  assert.equal(evaluateAndroidApkUpdate(valid, '0.1.0', 1).available, true);
  assert.equal(evaluateAndroidApkUpdate(valid, '0.2.0', 2).available, false);

  // Cache path strictly confined inside `tidehand-updates/` without traversal.
  const safePath = computeSafeApkCachePath('file:///cache/', '../0.2.0/evil', validSha);
  assert.ok(safePath.startsWith('file:///cache/tidehand-updates/tidehand-'));
  assert.ok(safePath.endsWith('.apk'));
  assert.equal(safePath.includes('..'), false);
});

test('AC-NONGMS-2: non-GMS foreground keepalive policy activates strictly for Android without GMS in auto mode', () => {
  assert.equal(normalizeKeepaliveMode('always'), 'always');
  assert.equal(normalizeKeepaliveMode('invalid'), 'auto');

  // Never activates on iOS.
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'ios', gmsAvailable: false, mode: 'always', hasPairedHosts: true }),
    false,
  );
  // Activates on Android without GMS when paired.
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'android', gmsAvailable: false, mode: 'auto', hasPairedHosts: true }),
    true,
  );
  // Does not activate when no host is paired.
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'android', gmsAvailable: false, mode: 'auto', hasPairedHosts: false }),
    false,
  );
  // Stays off on GMS Android in auto mode, but turns on in always mode.
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'android', gmsAvailable: true, mode: 'auto', hasPairedHosts: true }),
    false,
  );
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'android', gmsAvailable: true, mode: 'always', hasPairedHosts: true }),
    true,
  );
  assert.equal(
    shouldRunNonGmsKeepalive({ platform: 'android', gmsAvailable: false, mode: 'off', hasPairedHosts: true }),
    false,
  );

  const zhCopy = formatKeepaliveNotificationCopy('zh-CN', 'MacBook Pro', 1);
  assert.ok(zhCopy.title.includes('搭把手'));
  assert.ok(zhCopy.body.includes('MacBook Pro'));
});

test('AC-NONGMS-3: tidehand-android-installer native Kotlin module, FileProvider, manifest, and fingerprint are wired', () => {
  const modRoot = resolve(MOBILE_ROOT, 'modules/tidehand-android-installer');
  for (const rel of [
    'package.json',
    'expo-module.config.json',
    'android/build.gradle',
    'android/src/main/AndroidManifest.xml',
    'android/src/main/res/xml/tidehand_update_paths.xml',
    'android/src/main/java/com/fiftysea/tidehand/mobile/installer/TideHandKeepaliveService.kt',
    'android/src/main/java/com/fiftysea/tidehand/mobile/installer/TideHandAndroidInstallerModule.kt',
  ]) {
    assert.equal(existsSync(resolve(modRoot, rel)), true, `missing ${rel}`);
  }

  const pkg = JSON.parse(readFileSync(resolve(MOBILE_ROOT, 'package.json'), 'utf8')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkg.dependencies['tidehand-android-installer'], 'file:./modules/tidehand-android-installer');

  const fp = readFileSync(resolve(MOBILE_ROOT, 'fingerprint.config.cjs'), 'utf8');
  assert.ok(fp.includes('modules/tidehand-android-installer/android'));

  const installerKotlin = readFileSync(
    resolve(modRoot, 'android/src/main/java/com/fiftysea/tidehand/mobile/installer/TideHandAndroidInstallerModule.kt'),
    'utf8',
  );
  assert.ok(installerKotlin.includes('OnActivityEntersBackground'));
  assert.ok(installerKotlin.includes('OnActivityEntersForeground'));
  assert.ok(installerKotlin.includes('settlePermissionPromise'));
  assert.ok(installerKotlin.includes('ActivityNotFoundException'));
});
