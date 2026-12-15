import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('iOS Live Activity WidgetKit extension masks lock-screen copy, avoids mismatched WidgetConfiguration branches, and never exposes lock-screen L1 approval actions', () => {
  const widgetSwift = readRepoFile('apps/mobile/plugins/live-activity-widget/TideHandLiveActivityWidget.swift');
  assert.match(widgetSwift, /\.privacySensitive\(\)/);
  assert.match(widgetSwift, /\.widgetURL\(/);
  assert.doesNotMatch(widgetSwift, /quickAction|AllowOnceIntent|ApproveIntent/);
  assert.match(widgetSwift, /struct TideHandLiveActivityWidgetIOS18:\s*Widget/);
  assert.match(widgetSwift, /struct TideHandLiveActivityWidgetLegacy:\s*Widget/);
  assert.match(widgetSwift, /@WidgetBundleBuilder/);
  assert.match(widgetSwift, /if #available\(iOSApplicationExtension 18\.0, \*\)/);
  assert.match(widgetSwift, /if #unavailable\(iOSApplicationExtension 18\.0\)/);
  assert.doesNotMatch(widgetSwift, /if #available\(iOS 18\.0/);
  assert.doesNotMatch(widgetSwift, /if #available\(iOS 16\.2/);

  const liveActivityModuleSwift = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/ios/TideHandLiveActivityModule.swift',
  );
  assert.doesNotMatch(liveActivityModuleSwift, /\benqueueSerial\b|\bresultBox\b/);
  assert.match(liveActivityModuleSwift, /private actor LiveActivityCoordinator/);
});

test('Android Live Updates module stays AGP 8.8.2 compatible (core-ktx:1.13.1), zero-GMS, with platform ProgressStyle on API 36+', () => {
  const gradle = readRepoFile('apps/mobile/modules/tidehand-live-activity/android/build.gradle');
  assert.match(gradle, /androidx\.core:core-ktx:1\.13\.1/);
  assert.doesNotMatch(gradle, /androidx\.core:core-ktx:1\.17/);
  assert.doesNotMatch(gradle, /\bsafeExtGet\b/);
  assert.doesNotMatch(gradle, /com\.google\.firebase|play-services/);

  const pluginJs = readRepoFile('apps/mobile/plugins/with-android-live-updates.js');
  assert.match(pluginJs, /android\.suppressUnsupportedCompileSdk/);

  const deliveryKt = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/LiveActivityDelivery.kt',
  );
  assert.match(deliveryKt, /CHANNEL_ID = "tidehand_live_activity"/);
  assert.match(deliveryKt, /NOTIFICATION_ID = 7042/);
  assert.match(deliveryKt, /@RequiresApi\(36\)/);
  assert.match(deliveryKt, /Notification\.ProgressStyle\(\)/);
  assert.doesNotMatch(deliveryKt, /NotificationCompat\.ProgressStyle/);
  assert.match(deliveryKt, /"android\.requestPromotedOngoing"/);
  assert.match(deliveryKt, /setShortCriticalText\(/);
  assert.match(deliveryKt, /VISIBILITY_PRIVATE/);
  assert.match(deliveryKt, /setPublicVersion\(/);

  const appConfig = readRepoFile('apps/mobile/app.config.ts');
  assert.match(appConfig, /scheme:\s*'tidehand',\s*host:\s*'groups'/);
  assert.match(appConfig, /scheme:\s*'tidehand',\s*host:\s*'attention'/);
});

test('iOS & Android composer paste modules enforce metadata-only checks, item caps, regular-file checks, and shared daemon I/O executor', () => {
  const swift = readRepoFile('apps/mobile/modules/tidehand-composer-paste/ios/TideHandComposerPasteModule.swift');
  assert.match(swift, /UIPasteboard\.general\.types\(forItemSet:\s*nil\)/);
  assert.match(swift, /loadFileRepresentation\(forTypeIdentifier:/);
  assert.match(swift, /kMaxPasteItemsPerAction\s*=\s*10/);
  assert.match(swift, /\.typeRegular/);
  assert.doesNotMatch(swift, /\bkeyCommands\b/);

  const kt = readRepoFile(
    'apps/mobile/modules/tidehand-composer-paste/android/src/main/java/com/fiftysea/tidehand/mobile/composerpaste/TideHandComposerPasteModule.kt',
  );
  assert.match(kt, /sharedIoExecutor:\s*ExecutorService/);
  assert.match(kt, /isDaemon\s*=\s*true/);
  assert.doesNotMatch(kt, /private val ioExecutor = Executors\.newSingleThreadExecutor\(\)/);
});

test('Android & iOS mDNS discovery guard concurrency, MulticastLock lifecycle, and main-thread safety', () => {
  const kt = readRepoFile(
    'apps/mobile/modules/tidehand-lan-discovery/android/src/main/java/com/fiftysea/tidehand/mobile/landiscovery/TideHandLanDiscoveryModule.kt',
  );
  assert.match(kt, /ArrayDeque<NsdServiceInfo>/);
  assert.match(kt, /registerServiceInfoCallback/);
  assert.match(kt, /AtomicBoolean\(false\)/);
  assert.match(kt, /WifiManager\.MulticastLock/);
  assert.match(kt, /releaseMulticastLockLocked\(\)/);

  const swift = readRepoFile('apps/mobile/modules/tidehand-lan-discovery/ios/TideHandLanDiscoveryModule.swift');
  assert.doesNotMatch(swift, /DispatchQueue\.main\.sync/);
  assert.match(swift, /trackedServices\.removeValue\(forKey:\s*sender\.name\)/);
});
