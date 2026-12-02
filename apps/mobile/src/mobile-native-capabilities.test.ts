import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MOBILE_ACTION_HANDOFF_CAPABILITY,
  MOBILE_CONTEXT_CAPABILITY,
  MOBILE_DEVICE_HANDOFF_CAPABILITY,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { resolveLocalReminderDelaySeconds } from './features/actions/mobileActionExecutor';
import { createBotChatController } from './features/bots/botChatStore';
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
