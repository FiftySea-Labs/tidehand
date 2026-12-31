import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = process.cwd();

function readRepoFile(relPath: string): string {
  return fs.readFileSync(path.join(ROOT, relPath), 'utf8');
}

test('iOS Live Activity WidgetKit extension masks lock-screen copy, avoids unavailable WidgetBundleBuilder branches, enforces anti-blank archiving invariants, and never exposes lock-screen L1 approval actions', () => {
  const widgetSwift = readRepoFile('apps/mobile/plugins/live-activity-widget/TideHandLiveActivityWidget.swift');
  const widgetCode = widgetSwift.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
  assert.match(widgetSwift, /\.privacySensitive\(\)/);
  assert.match(widgetSwift, /\.widgetURL\(/);
  assert.doesNotMatch(widgetSwift, /quickAction|AllowOnceIntent|ApproveIntent/);
  assert.doesNotMatch(widgetSwift, /@WidgetBundleBuilder/);
  assert.doesNotMatch(widgetSwift, /if #unavailable/);
  assert.match(widgetSwift, /struct TideHandLiveActivityWidget:\s*Widget/);
  assert.match(widgetSwift, /@main\s+struct TideHandLiveActivityWidgetBundle:\s*WidgetBundle/);
  assert.match(widgetSwift, /@MainActor\s+private func makeTideHandActivityConfiguration\(/);
  assert.match(widgetSwift, /if #available\(iOSApplicationExtension 18\.0, \*\)/);
  assert.match(widgetSwift, /\.supplementalActivityFamilies\(\[\.small\]\)/);
  assert.doesNotMatch(widgetSwift, /if #available\(iOS 18\.0/);
  assert.doesNotMatch(widgetSwift, /if #available\(iOS 16\.2/);
  // Anti-blank Lock Screen invariants: no dynamic UIColor closures, GeometryReader, or unbounded Date.distantFuture.
  assert.doesNotMatch(widgetCode, /UIColor\s*\{/);
  assert.doesNotMatch(widgetCode, /\bGeometryReader\b/);
  assert.doesNotMatch(widgetCode, /Date\.distantFuture/);
  // Live-updating `Text(timerInterval:)` reports `+infinity` ideal width under `.fixedSize` in WidgetKit archiving,
  // poisoning awake Lock Screen layouts with `NaN`. Keep the sole `Text(timerInterval:)` isolated inside
  // `TideHandBoundedElapsedTimerView`'s `.overlay(alignment: .trailing)` over a static monospaced placeholder.
  assert.match(widgetCode, /private struct TideHandBoundedElapsedTimerView:\s*View/);
  assert.equal((widgetCode.match(/Text\s*\(\s*timerInterval\s*:/g) ?? []).length, 1);
  assert.doesNotMatch(widgetCode, /Text\s*\([^)]*\bstyle\s*:\s*\.(?:timer|relative|offset)\b/);
  assert.match(
    widgetCode,
    /private struct TideHandBoundedElapsedTimerView:\s*View[\s\S]*?\.hidden\(\)[\s\S]*?\.overlay\(alignment:\s*\.trailing\)\s*\{\s*Text\s*\(\s*timerInterval\s*:/,
  );
  assert.ok((widgetCode.match(/TideHandBoundedElapsedTimerView\s*\(/g) ?? []).length >= 2);
  assert.match(widgetSwift, /@Environment\(\\\.colorScheme\)/);
  // A system consent platter can have a different appearance from the archived banner.
  const banner = widgetCode.slice(
    widgetCode.indexOf('private struct LockScreenLiveActivityView'),
    widgetCode.indexOf('private struct LockScreenTrailingStatus'),
  );
  assert.match(banner, /\.background\(\s*TideHandPalette\.lockScreenBackground\(colorScheme: colorScheme,/);
  // Keep both system permission surfaces backed by the full appearance tint.
  assert.equal((widgetCode.match(/\.activityBackgroundTint\(/g) ?? []).length, 2);
  assert.doesNotMatch(widgetCode, /TideHandPalette\.lockScreenBackground\([^)]*\)\.opacity\(/);
  assert.match(widgetSwift, /NSCache<NSString,\s*UIImage>/);
  assert.match(widgetSwift, /public init\(from decoder: Decoder\) throws/);

  const attrsSwift = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/ios/TideHandLiveActivityAttributes.swift',
  );
  assert.match(attrsSwift, /public init\(from decoder: Decoder\) throws/);

  const liveActivityModuleSwift = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/ios/TideHandLiveActivityModule.swift',
  );
  assert.doesNotMatch(liveActivityModuleSwift, /\benqueueSerial\b|\bresultBox\b/);
  assert.match(liveActivityModuleSwift, /private actor LiveActivityCoordinator/);
  assert.match(liveActivityModuleSwift, /private enum PendingOperation/);
  assert.match(liveActivityModuleSwift, /private var latestEnqueuedSeq:\s*UInt64/);
  assert.match(liveActivityModuleSwift, /private var isDisposed = false/);
  assert.match(
    liveActivityModuleSwift,
    /ActivityContent\(state:\s*makeContentState\(from:\s*\$0\),\s*staleDate:\s*nil\)/,
  );
  assert.match(liveActivityModuleSwift, /\.completeFileProtectionUntilFirstUserAuthentication/);
  assert.match(
    liveActivityModuleSwift,
    /if observerTasks\[matching\.id\] == nil \{\s*observeDismissal\(for: matching\)/,
  );
  assert.match(liveActivityModuleSwift, /takeCoordinator\(\)/);
  assert.doesNotMatch(liveActivityModuleSwift, /OnDestroy\s*\{[\s\S]*self\.coordinatorStorage/);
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
  assert.match(deliveryKt, /MAX_SHORT_CRITICAL_TEXT_LENGTH = 7/);
  assert.match(deliveryKt, /\.take\(MAX_SHORT_CRITICAL_TEXT_LENGTH\)/);
  assert.doesNotMatch(deliveryKt, /\.take\(16\)/);
  assert.match(deliveryKt, /setShortCriticalText\(/);
  assert.match(deliveryKt, /VISIBILITY_PRIVATE/);
  assert.match(deliveryKt, /setPublicVersion\(/);

  const appConfig = readRepoFile('apps/mobile/app.config.ts');
  assert.match(appConfig, /scheme:\s*'tidehand',\s*host:\s*'groups'/);
  assert.match(appConfig, /scheme:\s*'tidehand',\s*host:\s*'attention'/);
});

test('iOS & Android composer paste modules enforce metadata-only checks, streaming clipboard image reads, item caps, regular-file checks, and safe daemon I/O executor', () => {
  const swift = readRepoFile('apps/mobile/modules/tidehand-composer-paste/ios/TideHandComposerPasteModule.swift');
  assert.match(swift, /UIPasteboard\.general\.types\(forItemSet:\s*nil\)/);
  assert.match(swift, /loadFileRepresentation\(forTypeIdentifier:/);
  assert.match(swift, /loadDataRepresentation\(forTypeIdentifier:/);
  assert.match(swift, /AsyncFunction\("readClipboardImageToFileAsync"\)[\s\S]*?\}\.runOnQueue\(\.main\)/);
  assert.match(swift, /UIPasteboard\.general\.data\(forPasteboardType:\s*typeId,\s*inItemSet:\s*indexSet\)/);
  assert.match(swift, /private func clampMaxPasteBytes\(/);
  assert.match(swift, /private func isUserCancelledError\(/);
  assert.match(swift, /if size <= 0 \{/);
  assert.match(swift, /if self\.window != nil,/);
  assert.match(swift, /kMaxPasteItemsPerAction\s*=\s*10/);
  assert.match(swift, /\.typeRegular/);
  assert.doesNotMatch(swift, /\bkeyCommands\b/);

  const kt = readRepoFile(
    'apps/mobile/modules/tidehand-composer-paste/android/src/main/java/com/fiftysea/tidehand/mobile/composerpaste/TideHandComposerPasteModule.kt',
  );
  assert.match(kt, /sharedIoExecutor:\s*ExecutorService/);
  assert.match(kt, /isDaemon\s*=\s*true/);
  assert.match(kt, /MAX_PASTE_ITEMS_PER_ACTION\s*=\s*10/);
  assert.match(kt, /AsyncFunction\("readClipboardImageToFileAsync"\)/);
  assert.match(kt, /resolveClipFallbackImageMime\(/);
  assert.match(kt, /Reference\.reachabilityFence\(payload\)/);
  assert.match(kt, /if \(n < 0\) break/);
  assert.match(kt, /context\.contentResolver\.getType\(uri\)/);
  assert.match(kt, /return try \{[\s\S]*?resolver\.getType\(uri\)/);
  assert.match(kt, /if \(!isAttachedToWindow\) return@post/);
  assert.match(kt, /mimeType\.startsWith\("text\/"\)/);
  assert.match(kt, /raw == "\.\."/);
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
  assert.match(kt, /private var discoveryEpoch:\s*Long\s*=\s*0L/);
  assert.match(kt, /discoveryListener !== this \|\| discoveryEpoch != expectedEpoch/);
  assert.match(kt, /trackedNames\.remove\(/);
  assert.doesNotMatch(kt, /\.hostName\b/);

  const swift = readRepoFile('apps/mobile/modules/tidehand-lan-discovery/ios/TideHandLanDiscoveryModule.swift');
  assert.doesNotMatch(swift, /DispatchQueue\.main\.sync/);
  assert.match(swift, /trackedServices\.removeValue\(forKey:\s*sender\.name\)/);
});

test('Android in-app APK installer module guards OEM permission lifecycle, lock synchronization, and singleTask premature cancellation', () => {
  const kt = readRepoFile(
    'apps/mobile/modules/tidehand-android-installer/android/src/main/java/com/fiftysea/tidehand/mobile/installer/TideHandAndroidInstallerModule.kt',
  );
  assert.match(kt, /private val permissionLock = Any\(\)/);
  assert.match(kt, /Handler\(Looper\.getMainLooper\(\)\)/);
  assert.match(kt, /OnActivityEntersBackground/);
  assert.match(kt, /OnActivityEntersForeground/);
  assert.match(kt, /settlePermissionPromise\(/);
  assert.match(kt, /clearPendingCancelSettlementLocked\(/);
  assert.match(kt, /synchronized\(permissionLock\)/);
  assert.match(kt, /ActivityNotFoundException/);
  assert.match(kt, /prematureCancelGraceMs/);
});

test('Android Live Update native delivery, module serialization, FCM terminal cleanup, and foreground recovery ordering', () => {
  const deliverySrc = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/LiveActivityDelivery.kt',
  );
  const moduleSrc = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/TideHandLiveActivityModule.kt',
  );
  const expirySrc = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/LiveActivityExpiryReceiver.kt',
  );
  const messagingSrc = readRepoFile(
    'apps/mobile/modules/tidehand-push-seal/android/src/main/java/com/fiftysea/tidehand/mobile/pushseal/TideHandMessagingService.kt',
  );
  const osLifecycleSrc = readRepoFile('apps/mobile/src/context/remote-app/useOsAndPushLifecycle.ts');

  // System-enforced setTimeoutAfter applied on both API 26-35 and API 36+ builders.
  assert.equal((deliverySrc.match(/\.setTimeoutAfter\(timeoutMs\)/g) ?? []).length, 2);
  assert.match(deliverySrc, /const val RUNNING_TIMEOUT_MS = 3L \* 60L \* 1000L/);
  assert.match(deliverySrc, /const val TERMINAL_TIMEOUT_MS = 20L \* 1000L/);
  // Process-scoped monotonic sequence & stateLock live together in LiveActivityDelivery singleton.
  assert.match(deliverySrc, /private val nextOpSeq = AtomicLong\(0L\)/);
  assert.match(deliverySrc, /fun nextSeq\(\): Long = nextOpSeq\.incrementAndGet\(\)/);
  assert.match(deliverySrc, /synchronized\(stateLock\)/);
  assert.match(deliverySrc, /if \(seq > 0L && seq < lastAppliedSeq\) return true/);
  assert.match(deliverySrc, /it\.id == NOTIFICATION_ID && it\.tag == null/);
  // Non-resurrection guards on end(), markStale(), and expectedCycleId-scoped cancel().
  assert.match(deliverySrc, /if \(!areNotificationsEnabled\(context\) \|\| !currentlyShown\)/);
  assert.match(deliverySrc, /if \(activeCycleId != cycleId \|\| !hasActiveNotification\(context\)\)/);
  assert.match(
    deliverySrc,
    /if \(expectedCycleId != null && activeCycleId != null && activeCycleId != expectedCycleId\)/,
  );
  assert.match(expirySrc, /LiveActivityDelivery\.cancel\(appCtx, expectedCycleId = cycleId\.ifBlank \{ null \}\)/);
  // Module delegates sequence generation to singleton and exposes hasActiveNotification.
  assert.doesNotMatch(moduleSrc, /private val nextOpSeq/);
  assert.match(moduleSrc, /LiveActivityDelivery\.nextSeq\(\)/);
  assert.match(moduleSrc, /Function\("hasActiveNotification"\)/);
  // FCM terminal push cancels single-run 7042 banner while preserving multi-run/attention metadata.
  assert.match(deliverySrc, /const val EXTRA_META_STATUS = "tidehand_la_status"/);
  assert.match(messagingSrc, /const val LIVE_ACTIVITY_NOTIFICATION_ID = 7042/);
  assert.match(messagingSrc, /shouldCancelLiveActivityForTerminalPush\(manager\)/);
  assert.match(messagingSrc, /status == "attention" \|\| attentionCount > 0 \|\| runningCount > 1/);
  assert.match(messagingSrc, /manager\.cancel\(LIVE_ACTIVITY_NOTIFICATION_ID\)/);
  // Foreground resume awaits pool recovery and guards against stale/re-entrant background transitions.
  assert.match(
    osLifecycleSrc,
    /await pool\.onAppStateChange\(mapped\);[\s\S]*?if \(mounted && seq === appStateSeq && latestMappedState === 'active' && poolRef\.current === pool\) \{\s*onAppStateQuietGrace\?\.\('active_settled'\);\s*onForegroundActive\(\);/,
  );
});

test('Mobile selectable-text native module guards Fabric layout, constructor safety, outside-tap menu race, and OTA fingerprint', () => {
  const fp = readRepoFile('apps/mobile/fingerprint.config.cjs');
  assert.match(fp, /modules\/tidehand-selectable-text\/ios/);
  assert.match(fp, /modules\/tidehand-selectable-text\/android/);
  assert.match(fp, /modules\/tidehand-selectable-text\/expo-module\.config\.json/);

  const iosModule = readRepoFile('apps/mobile/modules/tidehand-selectable-text/ios/TideHandSelectableTextModule.swift');
  assert.match(iosModule, /private final class WeakDisplayLinkProxy/);
  assert.match(
    iosModule,
    /func gestureRecognizer\(_ gestureRecognizer: UIGestureRecognizer, shouldReceive touch: UITouch\)/,
  );
  assert.match(iosModule, /isTouchInsideEditMenuOrSelectionChrome/);
  assert.match(
    iosModule,
    /DispatchQueue\.main\.async \{ \[weak self\] in[\s\S]*?self\.textView\.selectedTextRange = nil/,
  );
  assert.match(iosModule, /let samePlainText = built\.string == lastPlainText/);
  assert.match(iosModule, /@available\(iOS 16\.0, \*\)/);

  const iosBuilder = readRepoFile(
    'apps/mobile/modules/tidehand-selectable-text/ios/SelectableAttributedStringBuilder.swift',
  );
  assert.match(iosBuilder, /if let directUrl = URL\(string: urlStr\)/);
  assert.match(iosBuilder, /UIFont\.systemFont\(ofSize:\s*size,\s*weight:\s*weight\)/);
  assert.doesNotMatch(iosBuilder, /UIFont\(name:\s*"Geist-/);
  assert.match(iosBuilder, /case "list_marker":/);
  assert.match(iosBuilder, /case "muted_body":/);
  assert.match(iosBuilder, /case "heading6":/);
  assert.match(iosBuilder, /NSTextTab\(textAlignment:\s*\.left,\s*location:\s*headIndent/);
  assert.match(iosBuilder, /markerVisualWidth/);
  assert.match(iosBuilder, /paragraph\.lineSpacing = splitLineSpacing/);
  assert.doesNotMatch(iosBuilder, /result\.addAttribute\(\.baselineOffset/);
  assert.match(iosBuilder, /scaledValue\(for:\s*17\.0,\s*compatibleWith:\s*traitCollection\)/);

  const androidModule = readRepoFile(
    'apps/mobile/modules/tidehand-selectable-text/android/src/main/java/com/fiftysea/tidehand/mobile/selectabletext/TideHandSelectableTextModule.kt',
  );
  assert.match(androidModule, /override val shouldUseAndroidLayout: Boolean = true/);
  assert.match(androidModule, /textView\.setText\(built, TextView\.BufferType\.SPANNABLE\)\s*requestLayout\(\)/);

  const androidTextView = readRepoFile(
    'apps/mobile/modules/tidehand-selectable-text/android/src/main/java/com/fiftysea/tidehand/mobile/selectabletext/TideHandSelectableTextView.kt',
  );
  assert.match(androidTextView, /private var mainHandler: Handler\? = null/);
  assert.match(androidTextView, /val handler = mainHandler \?: return/);
  assert.match(androidTextView, /findClickableSpanAt/);
  assert.match(androidTextView, /populatedMenuVersion != menuActionsVersion/);

  const androidBuilder = readRepoFile(
    'apps/mobile/modules/tidehand-selectable-text/android/src/main/java/com/fiftysea/tidehand/mobile/selectabletext/SelectableSpannableBuilder.kt',
  );
  assert.match(androidBuilder, /fontScale\.coerceIn\(0\.85f, 1\.35f\)/);
  assert.match(androidBuilder, /ParagraphTopSpacingSpan/);
  assert.match(androidBuilder, /"list_marker"\s*->/);
  assert.match(androidBuilder, /"muted_body"\s*->/);
  assert.match(androidBuilder, /"heading6"\s*->/);
  assert.match(androidBuilder, /var paraStart = 0[\s\S]*?LeadingMarginSpan\.Standard\(firstIndentPx, restIndentPx\)/);
  assert.match(androidBuilder, /TabStopSpan\.Standard\(hangingIndentPx\)/);

  // User bubbles rely on intrinsic Yoga auto-width; never replace MobileMentionText with percentage-width native views.
  const mentionText = readRepoFile('apps/mobile/src/components/MobileMentionText.tsx');
  assert.doesNotMatch(mentionText, /InlineNativeSelectableRun/);
});

test('iOS pinned WebSocket module reports send errors via contentProcessed, guards closed receive callbacks, and stays tracked in OTA fingerprint', () => {
  const fp = readRepoFile('apps/mobile/fingerprint.config.cjs');
  assert.match(fp, /modules\/tidehand-pinned-transport\/ios/);

  const swiftSrc = readRepoFile(
    'apps/mobile/modules/tidehand-pinned-transport/ios/TideHandPinnedTransportModule.swift',
  );
  const wsSendStart = swiftSrc.indexOf('private func handleWsSend');
  const wsCloseStart = swiftSrc.indexOf('private func handleWsClose');
  assert.ok(wsSendStart > 0 && wsCloseStart > wsSendStart, 'handleWsSend must precede handleWsClose');
  const wsSendSection = swiftSrc.slice(wsSendStart, wsCloseStart);
  assert.match(wsSendSection, /\.contentProcessed/);
  assert.doesNotMatch(wsSendSection, /\.idempotent/);
  assert.match(wsSendSection, /closeManagedSocket\(/);

  // Receive callback checks `!entry.closed` before emitting trailing cancellation errors.
  assert.match(
    swiftSrc,
    /conn\.receiveMessage\s*\{\s*\[weak self\]\s*content,\s*context,\s*_,\s*error in\s*guard !entry\.closed else \{ return \}/,
  );
});

test('Live Activity & Dynamic Island entity avatar rasterization enforces strict path containment, privacy redaction, and App Group / Android parity', () => {
  const pushSealSwift = readRepoFile('apps/mobile/modules/tidehand-push-seal/ios/TideHandPushSealModule.swift');
  assert.match(pushSealSwift, /AsyncFunction\("cacheLiveActivityAvatar"\)/);
  assert.match(pushSealSwift, /private static func sanitizeLiveActivityAvatarFileName\(/);
  assert.match(pushSealSwift, /!base\.hasPrefix\("\."\)/);
  assert.match(pushSealSwift, /private static func resolveAuthorizedLiveActivityImageURL\(/);
  assert.match(pushSealSwift, /sourceAvatarCacheSubdir = "tidehand-avatars"/);
  assert.match(pushSealSwift, /liveActivityAvatarsDirName = "live-activity-avatars"/);
  assert.match(pushSealSwift, /\.completeFileProtectionUntilFirstUserAuthentication/);
  assert.match(pushSealSwift, /pruneLiveActivityAvatarCache\(/);
  assert.match(pushSealSwift, /strict:\s*true/);
  assert.match(pushSealSwift, /liveActivityCacheQueue/);

  const pushSealKt = readRepoFile(
    'apps/mobile/modules/tidehand-push-seal/android/src/main/java/com/fiftysea/tidehand/mobile/pushseal/TideHandPushSealModule.kt',
  );
  assert.match(pushSealKt, /AsyncFunction\("cacheLiveActivityAvatar"\)/);
  assert.match(pushSealKt, /Regex\("\^\[a-zA-Z0-9\]\[a-zA-Z0-9\._-\]\{0,43\}\\\\\.png\$"\)/);
  assert.match(pushSealKt, /resolveAuthorizedSourceImagePath\(/);
  assert.match(pushSealKt, /LIVE_ACTIVITY_AVATARS_DIR = "live-activity-avatars"/);
  assert.match(pushSealKt, /strict = true/);
  assert.match(pushSealKt, /synchronized\(liveActivityCacheLock\)/);
  assert.match(pushSealKt, /pruneLiveActivityAvatarCache\(/);

  const liveActivityKt = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/TideHandLiveActivityModule.kt',
  );
  assert.match(liveActivityKt, /BreakIterator\.getCharacterInstance\(\)/);
  assert.doesNotMatch(liveActivityKt, /trimmed\.take\(1\)/);
  assert.match(liveActivityKt, /takeGraphemes\(/);

  const deliveryKt = readRepoFile(
    'apps/mobile/modules/tidehand-live-activity/android/src/main/java/com/fiftysea/tidehand/mobile/liveactivity/LiveActivityDelivery.kt',
  );
  assert.match(deliveryKt, /fun sanitizeAvatarFileName\(/);
  assert.match(deliveryKt, /Regex\("\^\[a-zA-Z0-9\]\[a-zA-Z0-9\._-\]\{0,43\}\\\\\.png\$"\)/);
  assert.match(deliveryKt, /private fun loadLiveActivityAvatarBitmap\(/);
  assert.match(deliveryKt, /val file = File\(avatarsDir, safeName\)\.canonicalFile/);
  assert.equal((deliveryKt.match(/builder\.setLargeIcon\(avatarBitmap\)/g) ?? []).length, 2);
  // Privacy invariant: `publicNotification` MUST NEVER receive `setLargeIcon`.
  const publicNotifBlock = deliveryKt.slice(
    deliveryKt.indexOf('val publicNotification ='),
    deliveryKt.indexOf('val isOngoing ='),
  );
  assert.doesNotMatch(publicNotifBlock, /setLargeIcon/);
});

test('Flow islands keep a visible zero-step indicator and a minimal entity avatar', () => {
  const widget = readRepoFile('apps/mobile/plugins/live-activity-widget/TideHandLiveActivityWidget.swift');
  const compact = widget.split('} compactTrailing: {')[1]?.split('} minimal: {')[0] ?? '';
  const minimal = widget.split('} minimal: {')[1]?.split('.keylineTint')[0] ?? '';
  assert.match(compact, /state\.stepCompleted > 0/);
  assert.match(compact, /TideHandMiniWaveView/);
  assert.doesNotMatch(minimal, /Gauge\(/);
  assert.match(minimal, /TideHandEntityAvatarView/);
});

test('iOS activities and avatar writes stay independent of the Expo notification permission queue', () => {
  const activity = readRepoFile('apps/mobile/modules/tidehand-live-activity/ios/TideHandLiveActivityModule.swift');
  const cache = readRepoFile('apps/mobile/modules/tidehand-push-seal/ios/TideHandPushSealModule.swift');
  for (const [source, method, queue] of [
    [activity, 'startOrUpdate', 'activityQueue'],
    [activity, 'end', 'activityQueue'],
    [activity, 'cacheAvatarImage', 'imageQueue'],
    [cache, 'cacheLiveActivityAvatar', 'liveActivityCacheQueue'],
  ] as const) {
    const binding = source.split(`AsyncFunction("${method}")`)[1]?.split('\n    }')[1];
    assert.ok(binding?.startsWith(`.runOnQueue(${queue})`), `${method} must dispatch directly on ${queue}`);
  }
});
