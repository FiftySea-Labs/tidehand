import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { resolveLocalReminderDelaySeconds } from './features/actions/mobileActionExecutor';
import { createBotChatController, normalizeMobileChatMessage } from './features/bots/botChatStore';
import { createDurableOutboxStore, outboxEntryToChatMessage } from './features/bots/durableOutbox';
import { buildBotMessageActions } from './features/bots/messageActionBarModel';
import { buildMobileClientContext, formatReverseGeocodedPlace } from './features/location/locationClient';
import {
  clearAllSessionLocationGrants,
  clearSessionLocationGrantsForHost,
  getLocationCapabilityEnabled,
  isSessionCityLocationAllowed,
  resetLocationPreferencesForTests,
  setLocationCapabilityEnabled,
  setSessionCityLocationAllowed,
} from './features/location/locationPreferences';
import {
  getScreenshotQuickAttachEnabled,
  resetScreenshotQuickAttachForTests,
  selectMatchingScreenshotAsset,
  setScreenshotQuickAttachEnabled,
  subscribeScreenshotQuickAttachPreference,
} from './features/media/screenshotQuickAttach';
import { prepareNativeShareBatch } from './features/share/nativeShareBridge';
import { MOBILE_REMOTE_CAPABILITIES } from './transport/connectHost';
import { interceptIncomingDeepLink } from './transport/pairIntentStore';

test('MOBILE_REMOTE_CAPABILITIES advertises mobile-context-v1, mobile-device-handoff-v1, and mobile-action-handoff-v1', () => {
  const caps = new Set<string>(MOBILE_REMOTE_CAPABILITIES);
  assert.equal(caps.has(MOBILE_CONTEXT_CAPABILITY), true);
  assert.equal(caps.has(MOBILE_DEVICE_HANDOFF_CAPABILITY), true);
  assert.equal(caps.has(MOBILE_ACTION_HANDOFF_CAPABILITY), true);
});

test('buildMobileClientContext and formatReverseGeocodedPlace preserve privacy and deduplicate place parts', () => {
  const formatted = formatReverseGeocodedPlace({
    region: '上海市',
    city: '上海市',
    district: '徐汇区',
    isoCountryCode: 'cn',
  });
  assert.deepEqual(formatted, {
    label: '上海市 徐汇区',
    city: '上海市',
    region: '上海市',
    countryCode: 'CN',
  });

  const ctx = buildMobileClientContext({
    platform: 'ios',
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
    location: {
      precision: 'city',
      label: '上海市 徐汇区',
      latitude: 31.188,
      longitude: 121.436,
      capturedAt: '2026-12-02T08:00:00.000Z',
    },
  });
  assert.ok(ctx);
  assert.equal(ctx.source, 'mobile');
  assert.equal(ctx.platform, 'ios');
  assert.equal(ctx.timezone, 'Asia/Shanghai');
  assert.equal(ctx.location?.label, '上海市 徐汇区');
  assert.equal('latitude' in (ctx.location ?? {}), false);
});

test('locationPreferences manages in-memory session city grants and clears them on disable or host unbind', () => {
  resetLocationPreferencesForTests();
  assert.equal(getLocationCapabilityEnabled(), true);

  setSessionCityLocationAllowed({ hostId: 'host-a', botId: 'bot-1', sessionId: 'sess-1' }, true);
  setSessionCityLocationAllowed({ hostId: 'host-b', botId: 'bot-2', sessionId: 'sess-2' }, true);
  assert.equal(isSessionCityLocationAllowed({ hostId: 'host-a', botId: 'bot-1', sessionId: 'sess-1' }), true);

  clearSessionLocationGrantsForHost('host-a');
  assert.equal(isSessionCityLocationAllowed({ hostId: 'host-a', botId: 'bot-1', sessionId: 'sess-1' }), false);
  assert.equal(isSessionCityLocationAllowed({ hostId: 'host-b', botId: 'bot-2', sessionId: 'sess-2' }), true);

  setLocationCapabilityEnabled(false);
  assert.equal(getLocationCapabilityEnabled(), false);
  assert.equal(isSessionCityLocationAllowed({ hostId: 'host-b', botId: 'bot-2', sessionId: 'sess-2' }), false);

  setLocationCapabilityEnabled(true);
  clearAllSessionLocationGrants();
  resetLocationPreferencesForTests();
});

test('prepareNativeShareBatch allocates collision-free UUID directories for duplicate shared filenames and intercepts iOS dataUrl deep links', () => {
  assert.equal(interceptIncomingDeepLink('tidehand://dataUrl=TideHandShareKey#media'), '/incoming-share');

  const prepared = prepareNativeShareBatch({
    cacheRoot: 'file:///var/mobile/Caches',
    now: () => 1_700_000_000_000,
    payload: {
      webUrl: 'https://example.com/article',
      meta: { title: 'Interesting Article' },
      files: [
        { path: '/tmp/shared/image.jpg', fileName: 'image.jpg', mimeType: 'image/jpeg' },
        { path: '/tmp/shared2/image.jpg', fileName: 'image.jpg', mimeType: 'image/jpeg' },
      ],
    },
  });
  assert.ok(prepared);
  assert.equal(prepared.batch.url, 'https://example.com/article');
  assert.equal(prepared.batch.text, 'Interesting Article');
  assert.equal(prepared.batch.files.length, 2);
  assert.notEqual(prepared.batch.files[0]!.uri, prepared.batch.files[1]!.uri);
  assert.notEqual(prepared.batch.files[0]!.isolatedDir, prepared.batch.files[1]!.isolatedDir);
  assert.equal(prepared.copies.length, 2);
  assert.equal(prepared.copies[0]!.sourceUri, 'file:///tmp/shared/image.jpg');
});

test('botChatStore.sendMessage only attaches clientContext when host negotiated mobile-context-v1', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const makeClient = (supportsContext: boolean) =>
    ({
      hasNegotiatedCapability: (cap: string) => supportsContext && cap === MOBILE_CONTEXT_CAPABILITY,
      onTopicEvent: () => () => {},
      invoke: async (action: string, input: Record<string, unknown>) => {
        calls.push({ action, input });
        return { runId: 'run-1', messageId: 'msg-1' };
      },
      subscribe: async () => ({ topics: [] }),
    }) as unknown as RemoteRpcClient;

  const sampleContext = buildMobileClientContext({
    platform: 'ios',
    timezone: 'Asia/Shanghai',
    locale: 'zh-CN',
  })!;

  const legacyCtrl = createBotChatController(makeClient(false), () => 'req-legacy');
  await legacyCtrl.sendMessage({
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Hello',
    clientContext: sampleContext,
  });
  assert.equal('clientContext' in calls[0]!.input, false);

  const modernCtrl = createBotChatController(makeClient(true), () => 'req-modern');
  await modernCtrl.sendMessage({
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: 'Hello',
    clientContext: sampleContext,
  });
  assert.deepEqual(calls[1]!.input.clientContext, sampleContext);
});

test('P1 mobileActionExecutor computes future reminder delays and screenshotQuickAttach preference notifies subscribers', () => {
  const nowMs = Date.parse('2026-12-02T12:00:00.000Z');
  assert.equal(resolveLocalReminderDelaySeconds({ delayMinutes: 15 }, nowMs), 900);
  assert.equal(resolveLocalReminderDelaySeconds({ triggerAt: '2026-12-02T12:00:02.000Z' }, nowMs), 5);
  assert.equal(resolveLocalReminderDelaySeconds({ triggerAt: '2026-12-01T12:00:00.000Z' }, nowMs), null);

  resetScreenshotQuickAttachForTests();
  assert.equal(getScreenshotQuickAttachEnabled(), true);
  let notifications = 0;
  const off = subscribeScreenshotQuickAttachPreference(() => {
    notifications += 1;
  });
  setScreenshotQuickAttachEnabled(false);
  assert.equal(getScreenshotQuickAttachEnabled(), false);
  assert.equal(notifications, 1);
  off();
  resetScreenshotQuickAttachForTests();
});

test('P1 CR regressions: screenshot matcher rejects stale photos, prefers screenshot subtype, and app.config blocks excess Android permissions', async () => {
  const capturedAt = Date.parse('2026-12-02T14:00:00.000Z');
  // Never fall back to an unrelated older private photo when screenshot hasn't landed yet.
  assert.equal(
    selectMatchingScreenshotAsset(
      [{ id: 'old-1', filename: 'IMG_0001.JPG', creationTime: capturedAt - 60_000 }],
      capturedAt,
    ),
    null,
  );
  // Prefer explicit iOS screenshot subtype over a nearby non-screenshot photo.
  const picked = selectMatchingScreenshotAsset(
    [
      { id: 'cam-1', filename: 'IMG_0002.JPG', creationTime: capturedAt - 1_000, mediaSubtypes: [] },
      { id: 'shot-1', filename: 'IMG_0003.PNG', creationTime: capturedAt + 500, mediaSubtypes: ['screenshot'] },
    ],
    capturedAt,
  );
  assert.equal(picked?.id, 'shot-1');

  // Verify app.config.ts declares iOS maps query scheme and blocks excess Android media/storage permissions.
  const fs = await import('node:fs');
  const path = await import('node:path');
  const cfgSrc = fs.readFileSync(path.resolve(process.cwd(), 'app.config.ts'), 'utf8');
  assert.match(cfgSrc, /LSApplicationQueriesSchemes:\s*\['maps'\]/);
  assert.match(cfgSrc, /'android\.permission\.READ_MEDIA_VIDEO'/);
  assert.match(cfgSrc, /'android\.permission\.READ_MEDIA_AUDIO'/);
  assert.match(cfgSrc, /'android\.permission\.WRITE_EXTERNAL_STORAGE'/);
  assert.match(cfgSrc, /'android\.permission\.FOREGROUND_SERVICE_MEDIA_PLAYBACK'/);
  assert.doesNotMatch(cfgSrc, /remindersPermission:\s*false/);
  assert.match(cfgSrc, /remindersPermission:\s*\n?\s*'[^']+'/);
  assert.doesNotMatch(cfgSrc, /savePhotosPermission:\s*false/);
  assert.match(cfgSrc, /savePhotosPermission:\s*\n?\s*'[^']+'/);

  // Guard against Metro `metroImportAll` crash: runtime dynamic `import('react-native')` evaluates
  // removed `PushNotificationIOS` getter and triggers a fatal `NativeEventEmitter` crash on iOS launch.
  const executorSrc = fs
    .readFileSync(path.resolve(process.cwd(), 'src/features/actions/mobileActionExecutor.ts'), 'utf8')
    .replace(/\/\/.*$/gm, '');
  assert.doesNotMatch(executorSrc, /(?<!typeof\s)\bimport\(\s*['"]react-native['"]\s*\)/);
});

test('P1 CR regression: botChatStore ignores incomplete ui_block stubs and ingests full mobile_actions streaming blocks', () => {
  type TopicEvent = { topic: string; seq: number; type: string; payload: Record<string, unknown> };
  const holder: { listener: ((ev: TopicEvent) => void) | null } = { listener: null };
  const mockClient = {
    hasNegotiatedCapability: () => true,
    onTopicEvent: (fn: (ev: TopicEvent) => void) => {
      holder.listener = fn;
      return () => {
        holder.listener = null;
      };
    },
    invoke: async () => ({}),
    subscribe: async () => ({ topics: [] }),
  } as unknown as RemoteRpcClient;

  const ctrl = createBotChatController(mockClient);
  assert.ok(holder.listener);
  // Incomplete stub (missing `id`) must be ignored.
  holder.listener({
    topic: 'run:run-stream-1',
    seq: 1,
    type: 'ui_block',
    payload: { blockId: 'b1', kind: 'mobile_actions' },
  });
  assert.equal(ctrl.getActiveRun('run-stream-1')?.uiBlocks, undefined);

  // Complete mobile_actions block is attached immediately during streaming.
  holder.listener({
    topic: 'run:run-stream-1',
    seq: 2,
    type: 'ui_block',
    payload: {
      blockId: 'mobile-actions:1',
      kind: 'mobile_actions',
      block: {
        id: 'mobile-actions:1',
        kind: 'mobile_actions',
        title: 'Quick actions',
        actions: [{ id: 'a1', kind: 'open_maps', label: 'Navigate', query: 'Shanghai' }],
      },
    },
  });
  assert.equal(ctrl.getActiveRun('run-stream-1')?.uiBlocks?.length, 1);
  assert.equal(ctrl.getActiveRun('run-stream-1')?.uiBlocks?.[0]?.id, 'mobile-actions:1');
});

test('normalizeMobileChatMessage and durableOutbox preserve attached location snapshots and strip city coordinates', async () => {
  const normalizedCity = normalizeMobileChatMessage({
    id: 'm-city',
    role: 'user',
    text: 'Weather?',
    createdAt: 1000,
    location: {
      precision: 'city',
      label: 'Shanghai Xuhui',
      latitude: 31.1882,
      longitude: 121.4368,
      capturedAt: '2026-12-15T09:00:00.000Z',
    },
  });
  assert.equal(normalizedCity.location?.precision, 'city');
  assert.equal(normalizedCity.location?.label, 'Shanghai Xuhui');
  assert.equal('latitude' in (normalizedCity.location ?? {}), false);

  const normalizedInvalid = normalizeMobileChatMessage({
    id: 'm-bad',
    role: 'user',
    text: 'Hi',
    createdAt: 1001,
    location: {
      precision: 'precise',
      label: 'Broken',
      latitude: 999,
      longitude: 121,
      capturedAt: '2026-12-15T09:00:00.000Z',
    },
  });
  assert.equal(normalizedInvalid.location, undefined);

  const kv = new Map<string, string>();
  const storage = {
    getItem: async (k: string) => kv.get(k) ?? null,
    setItem: async (k: string, v: string) => {
      kv.set(k, v);
    },
    removeItem: async (k: string) => {
      kv.delete(k);
    },
  };
  const outbox = createDurableOutboxStore({ storage });
  const entry = await outbox.enqueue({
    hostId: 'host-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    text: '',
    location: {
      precision: 'precise',
      label: 'Shanghai Xuhui',
      latitude: 31.1882,
      longitude: 121.4368,
      accuracyMeters: 15,
      capturedAt: '2026-12-15T09:00:00.000Z',
    },
  });
  assert.equal(entry.location?.latitude, 31.1882);

  const projected = outboxEntryToChatMessage(entry);
  assert.equal(projected.location?.label, 'Shanghai Xuhui');
  assert.equal(projected.location?.longitude, 121.4368);

  // Reload from disk storage into a fresh outbox instance and verify location survives restart.
  const reloadedOutbox = createDurableOutboxStore({ storage });
  const loaded = await reloadedOutbox.loadHost('host-1');
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0]?.location?.precision, 'precise');
  assert.equal(loaded[0]?.location?.latitude, 31.1882);

  // Location-only settled user message exposes copy, reply, edit, and overflow actions.
  const plan = buildBotMessageActions({
    message: {
      id: 'm-loc-only',
      role: 'user',
      text: '',
      location: loaded[0]!.location,
    },
    canChat: true,
    canCreateSession: true,
    allowManageV1: true,
    isStreaming: false,
    hasBotAndSession: true,
  });
  assert.equal(plan.primary.includes('copy'), true);
  assert.equal(plan.primary.includes('reply'), true);
  assert.equal(plan.primary.includes('edit'), true);
});

test('Phase 2 native plugins & app.config declare Live Activities widget, Android Live Updates (compileSdk 36 / targetSdk 35), and NSBonjourServices', async () => {
  const path = await import('node:path');
  const { createRequire } = await import('node:module');
  const require = createRequire(import.meta.url);

  // Behavioral check on evaluated app.config.ts export and package.json dependencies.
  const appConfigModule = (await import('../app.config')) as {
    default: {
      expo: {
        ios: { infoPlist: { NSBonjourServices?: string[] } };
        plugins: Array<string | [string, Record<string, unknown>]>;
      };
    };
  };
  const expoCfg = appConfigModule.default.expo;
  assert.deepEqual(expoCfg.ios.infoPlist.NSBonjourServices, ['_tidehand._tcp']);
  const pluginNames = expoCfg.plugins.map((entry) => (Array.isArray(entry) ? entry[0] : entry));
  assert.equal(pluginNames.includes('./plugins/with-live-activity-widget'), true);
  assert.equal(pluginNames.includes('./plugins/with-android-live-updates'), true);

  const pkgJson = require(path.resolve(process.cwd(), 'package.json')) as {
    dependencies: Record<string, string>;
  };
  assert.equal(pkgJson.dependencies['tidehand-live-activity'], 'file:./modules/tidehand-live-activity');
  assert.equal(pkgJson.dependencies['tidehand-lan-discovery'], 'file:./modules/tidehand-lan-discovery');
  assert.equal(pkgJson.dependencies['tidehand-composer-paste'], 'file:./modules/tidehand-composer-paste');

  // Verify with-live-activity-widget pure helpers.
  const widgetPlugin = require(path.resolve(process.cwd(), 'plugins/with-live-activity-widget.js')) as {
    applyLiveActivitiesInfoPlist: (plist: Record<string, unknown>) => Record<string, unknown>;
    buildWidgetInfoPlist: (opts: { targetName: string; groupIdentifier: string }) => string;
    buildWidgetEntitlements: (groupIdentifier: string) => string;
    withEasWidgetSigning: (
      cfg: Record<string, unknown>,
      opts: { targetName: string; bundleIdentifier: string; groupIdentifier: string },
    ) => {
      extra?: { eas?: { build?: { experimental?: { ios?: { appExtensions?: Array<Record<string, unknown>> } } } } };
    };
  };
  const nextPlist = widgetPlugin.applyLiveActivitiesInfoPlist({});
  assert.equal(nextPlist.NSSupportsLiveActivities, true);
  const extPlist = widgetPlugin.buildWidgetInfoPlist({
    targetName: 'TideHandLiveActivityWidget',
    groupIdentifier: 'group.com.fiftysea.tidehand.mobile',
  });
  assert.match(extPlist, /com\.apple\.widgetkit-extension/);
  const extEnt = widgetPlugin.buildWidgetEntitlements('group.com.fiftysea.tidehand.mobile');
  assert.match(extEnt, /group\.com\.fiftysea\.tidehand\.mobile/);
  assert.match(extEnt, /\$\(AppIdentifierPrefix\)group\.com\.fiftysea\.tidehand\.mobile/);
  const easCfg = widgetPlugin.withEasWidgetSigning(
    {},
    {
      targetName: 'TideHandLiveActivityWidget',
      bundleIdentifier: 'com.fiftysea.tidehand.mobile.live-activity-widget',
      groupIdentifier: 'group.com.fiftysea.tidehand.mobile',
    },
  );
  const extensions = easCfg.extra?.eas?.build?.experimental?.ios?.appExtensions ?? [];
  assert.equal(extensions.length, 1);
  assert.equal(extensions[0]!.targetName, 'TideHandLiveActivityWidget');

  // Verify with-android-live-updates bumps compileSdkVersion to 36 while preserving targetSdkVersion = 35.
  const androidPlugin = require(path.resolve(process.cwd(), 'plugins/with-android-live-updates.js')) as {
    COMPILE_SDK_VERSION: number;
    TARGET_SDK_VERSION: number;
    PROMOTED_NOTIFICATIONS_PERMISSION: string;
    applyAndroidLiveUpdatesGradle: (source: string) => string;
    applyAndroidLiveUpdatesProperties: (props: Array<{ type: string; key: string; value: string }>) => Array<{
      type: string;
      key: string;
      value: string;
    }>;
    applyAndroidLiveUpdatesManifest: (doc: { manifest: Record<string, unknown> }) => {
      manifest: { 'uses-permission'?: Array<{ $: { 'android:name': string } }> };
    };
  };
  assert.equal(androidPlugin.COMPILE_SDK_VERSION, 36);
  assert.equal(androidPlugin.TARGET_SDK_VERSION, 35);
  const sampleGradle = `
    ext {
      compileSdkVersion = Integer.parseInt(findProperty('android.compileSdkVersion') ?: '35')
      targetSdkVersion = Integer.parseInt(findProperty('android.targetSdkVersion') ?: '35')
    }
  `;
  const patchedGradle = androidPlugin.applyAndroidLiveUpdatesGradle(sampleGradle);
  assert.match(patchedGradle, /android\.compileSdkVersion'\)\s*\?:\s*'36'/);
  assert.match(patchedGradle, /android\.targetSdkVersion'\)\s*\?:\s*'35'/);

  const patchedProps = androidPlugin.applyAndroidLiveUpdatesProperties([]);
  assert.equal(patchedProps.find((p) => p.key === 'android.compileSdkVersion')?.value, '36');
  assert.equal(patchedProps.find((p) => p.key === 'android.targetSdkVersion')?.value, '35');
  assert.equal(patchedProps.find((p) => p.key === 'android.suppressUnsupportedCompileSdk')?.value, '36');

  const patchedManifest = androidPlugin.applyAndroidLiveUpdatesManifest({ manifest: {} });
  assert.equal(
    patchedManifest.manifest['uses-permission']?.some(
      (p) => p.$['android:name'] === androidPlugin.PROMOTED_NOTIFICATIONS_PERMISSION,
    ),
    true,
  );

  // Verify fingerprint.config.cjs tracks all 3 new native modules and WidgetKit extension.
  const fpCfg = require(path.resolve(process.cwd(), 'fingerprint.config.cjs')) as {
    extraSources: Array<{ filePath: string }>;
  };
  const trackedPaths = new Set(fpCfg.extraSources.map((s) => s.filePath));
  for (const expectedPath of [
    'modules/tidehand-live-activity/ios',
    'modules/tidehand-live-activity/android',
    'modules/tidehand-lan-discovery/ios',
    'modules/tidehand-lan-discovery/android',
    'modules/tidehand-composer-paste/ios',
    'modules/tidehand-composer-paste/android',
    'plugins/live-activity-widget',
  ]) {
    assert.equal(trackedPaths.has(expectedPath), true, `fingerprint.config.cjs must track ${expectedPath}`);
  }
});

test('iOS Live Activity Swift extension and module enforce anti-blank archiving, decoding, and coalescing invariants', () => {
  const fs = require('node:fs') as typeof import('node:fs');
  const path = require('node:path') as typeof import('node:path');

  const widgetSource = fs.readFileSync(
    path.resolve(process.cwd(), 'plugins/live-activity-widget/TideHandLiveActivityWidget.swift'),
    'utf8',
  );
  const attrsSource = fs.readFileSync(
    path.resolve(process.cwd(), 'modules/tidehand-live-activity/ios/TideHandLiveActivityAttributes.swift'),
    'utf8',
  );
  const moduleSource = fs.readFileSync(
    path.resolve(process.cwd(), 'modules/tidehand-live-activity/ios/TideHandLiveActivityModule.swift'),
    'utf8',
  );

  // Strip single-line comments so assertions inspect executable Swift code rather than explanatory comments.
  const widgetCode = widgetSource.replace(/\/\/.*$/gm, '');

  // Never archive dynamic UIColor closures, GeometryReader, or unbounded Date.distantFuture in WidgetKit.
  assert.doesNotMatch(widgetCode, /UIColor\s*\{/);
  assert.doesNotMatch(widgetCode, /\bGeometryReader\b/);
  assert.doesNotMatch(widgetCode, /Date\.distantFuture/);

  // Standard WidgetBundle entry point, ColorScheme-driven pure SwiftUI colors, and bounded avatar NSCache.
  assert.match(widgetSource, /@main\s+struct\s+TideHandLiveActivityWidgetBundle:\s*WidgetBundle/);
  assert.match(widgetSource, /@Environment\(\\\.colorScheme\)/);
  assert.match(widgetSource, /NSCache<NSString,\s*UIImage>/);

  // Both Widget extension and main app module define backward-compatible Codable decoding.
  assert.match(widgetSource, /public init\(from decoder: Decoder\) throws/);
  assert.match(attrsSource, /public init\(from decoder: Decoder\) throws/);

  // Native ActivityKit coordinator coalesces bursty updates (latest-wins), sets terminal staleDate to nil,
  // and persists App Group avatar PNGs readable when locked after first unlock.
  assert.match(moduleSource, /private enum PendingOperation/);
  assert.match(moduleSource, /ActivityContent\(state:\s*makeContentState\(from:\s*\$0\),\s*staleDate:\s*nil\)/);
  assert.match(moduleSource, /\.completeFileProtectionUntilFirstUserAuthentication/);
});
