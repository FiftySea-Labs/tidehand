import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('iOS Live Activity WidgetKit extension masks lock-screen copy and never exposes lock-screen L1 approval actions', () => {
  const widgetSwift = readRepoFile('apps/mobile/plugins/live-activity-widget/TideHandLiveActivityWidget.swift');
  assert.match(widgetSwift, /\.privacySensitive\(\)/);
  assert.match(widgetSwift, /\.widgetURL\(/);
  assert.doesNotMatch(widgetSwift, /quickAction|AllowOnceIntent|ApproveIntent/);
});

test('Android Live Updates module stays zero-GMS with dedicated channel 7042 and ProgressStyle on API 36+', () => {
  const gradle = readRepoFile('apps/mobile/modules/tidehand-live-activity/android/build.gradle');
  assert.match(gradle, /androidx\.core:core-ktx:1\.17\.0/);
  assert.doesNotMatch(gradle, /com\.google\.firebase|play-services/);

  const deliveryKt = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/LiveActivityDelivery.kt',
  );
  assert.match(deliveryKt, /CHANNEL_ID = "tidehand_live_activity"/);
  assert.match(deliveryKt, /NOTIFICATION_ID = 7042/);
  assert.match(deliveryKt, /NotificationCompat\.ProgressStyle\(\)/);
  assert.match(deliveryKt, /setRequestPromotedOngoing\(true\)/);
  assert.match(deliveryKt, /setShortCriticalText\(/);
  assert.match(deliveryKt, /VISIBILITY_PRIVATE/);
  assert.match(deliveryKt, /setPublicVersion\(/);
});

test('iOS composer paste swizzle uses metadata-only pasteboard checks and never touches keyCommands', () => {
  const swift = readRepoFile('apps/mobile/modules/tidehand-composer-paste/ios/TideHandComposerPasteModule.swift');
  assert.match(swift, /UIPasteboard\.general\.types\(forItemSet:\s*nil\)/);
  assert.match(swift, /loadFileRepresentation\(forTypeIdentifier:/);
  assert.doesNotMatch(swift, /\bkeyCommands\b/);
});

test('Android mDNS discovery serializes legacy API < 34 NsdManager.resolveService via ArrayDeque', () => {
  const kt = readRepoFile(
    'apps/mobile/modules/tidehand-lan-discovery/android/src/main/java/com/fiftysea/tidehand/mobile/landiscovery/TideHandLanDiscoveryModule.kt',
  );
  assert.match(kt, /ArrayDeque<NsdServiceInfo>/);
  assert.match(kt, /registerServiceInfoCallback/);
});
