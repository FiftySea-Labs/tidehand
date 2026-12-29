import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildNativeNotificationPreferences,
  buildNotificationAvatarEntries,
  clearNotificationAvatarSyncDigest,
  syncHostNotificationAvatars,
  type NativeNotificationAvatarEntry,
} from './notificationAvatarSync';

test('buildNativeNotificationPreferences produces localized Chinese and English fallback/channel labels', () => {
  const zh = buildNativeNotificationPreferences('zh-CN', 1);
  assert.equal(zh.language, 'zh-CN');
  assert.equal(zh.fallbackTitle, '搭把手');
  assert.equal(zh.fallbackBody, '你有一条新通知。');
  assert.equal(zh.attentionChannelName, '审批与输入');
  assert.equal(zh.runsChannelName, '助手与流程动态');
  assert.equal(zh.pairedHostCount, 1);

  const en = buildNativeNotificationPreferences('en', 2);
  assert.equal(en.language, 'en');
  assert.equal(en.fallbackTitle, 'TideHand');
  assert.equal(en.fallbackBody, 'You have a new notification.');
  assert.equal(en.attentionChannelName, 'Approvals & Input');
  assert.equal(en.runsChannelName, 'Flow & BOT Updates');
  assert.equal(en.pairedHostCount, 2);
});

test('buildNotificationAvatarEntries converts preset, emoji, image, initials, and group entities into native descriptors', async () => {
  const entries = await buildNotificationAvatarEntries({
    bots: [
      { id: 'bot-preset', name: 'Preset Bot', avatar: { kind: 'preset', id: 'breaker', tone: 'coral' } },
      { id: 'bot-emoji', name: 'Trader Bot', avatar: { kind: 'emoji', version: 2, emoji: '📈', tone: 'sage' } },
      {
        id: 'bot-image',
        name: 'Photo Bot',
        avatar: { kind: 'image', version: 2, assetId: 'a'.repeat(64), mimeType: 'image/png', tone: 'cobalt' },
      },
      { id: 'bot-init', name: 'Alpha', avatar: { kind: 'initials', version: 2, tone: 'violet' } },
    ],
    flows: [{ id: 'flow-1', name: 'Daily Brief', avatar: { kind: 'preset', id: 'sequence', tone: 'cobalt' } }],
    groupChats: [{ id: 'grp-1', name: 'Research Room' }],
    resolveImageUri: async (assetId) => `file:///tmp/${assetId}.png`,
  });

  const byKey = new Map(entries.map((e) => [e.entityKey, e]));
  const preset = byKey.get('bot:bot-preset')!;
  assert.equal(preset.kind, 'vector');
  assert.ok((preset.layers?.length ?? 0) > 0);

  const emoji = byKey.get('bot:bot-emoji')!;
  assert.equal(emoji.kind, 'emoji');
  assert.equal(emoji.emoji, '📈');

  const image = byKey.get('bot:bot-image')!;
  assert.equal(image.kind, 'image');
  assert.equal(image.imageUri, `file:///tmp/${'a'.repeat(64)}.png`);

  const init = byKey.get('bot:bot-init')!;
  assert.equal(init.kind, 'initials');
  assert.equal(init.initial, 'A');

  const flow = byKey.get('flow:flow-1')!;
  assert.equal(flow.kind, 'vector');
  assert.ok((flow.layers?.length ?? 0) > 0);

  const grp = byKey.get('group:grp-1')!;
  assert.equal(grp.kind, 'initials');
  assert.equal(grp.initial, 'R');
});

test('syncHostNotificationAvatars deduplicates unchanged syncs and resets on digest clear', async () => {
  clearNotificationAvatarSyncDigest();
  const syncedCalls: Array<{ hostId: string; count: number }> = [];
  const adapter = {
    async syncNotificationAvatars(hostId: string, entries: NativeNotificationAvatarEntry[]) {
      syncedCalls.push({ hostId, count: entries.length });
    },
  };

  const bots = [{ id: 'b1', name: 'Bot One', avatar: { kind: 'preset', id: 'breaker', tone: 'coral' } }];
  const first = await syncHostNotificationAvatars({ hostId: 'host-1', bots, flows: [], nativeSealSync: adapter });
  assert.equal(first, true);
  assert.equal(syncedCalls.length, 1);

  const second = await syncHostNotificationAvatars({ hostId: 'host-1', bots, flows: [], nativeSealSync: adapter });
  assert.equal(second, false);
  assert.equal(syncedCalls.length, 1);

  // Switching to a different preset with the same tone must invalidate digest (no collision).
  const switchedBots = [{ id: 'b1', name: 'Bot One', avatar: { kind: 'preset', id: 'beacon', tone: 'coral' } }];
  const switched = await syncHostNotificationAvatars({
    hostId: 'host-1',
    bots: switchedBots,
    flows: [],
    nativeSealSync: adapter,
  });
  assert.equal(switched, true);
  assert.equal(syncedCalls.length, 2);

  clearNotificationAvatarSyncDigest('host-1');
  const third = await syncHostNotificationAvatars({
    hostId: 'host-1',
    bots: switchedBots,
    flows: [],
    nativeSealSync: adapter,
  });
  assert.equal(third, true);
  assert.equal(syncedCalls.length, 3);
});

test('with-notification-service plugin emits INSendMessageIntent in extension Info.plist for iOS Communication Notifications', async () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const plugin = require('../../../plugins/with-notification-service.js') as {
    buildExtensionInfoPlist: (props: { targetName: string; groupIdentifier: string }) => string;
  };
  const plist = plugin.buildExtensionInfoPlist({
    targetName: 'TideHandNotificationService',
    groupIdentifier: 'group.com.fiftysea.tidehand.mobile',
  });
  assert.ok(plist.includes('<key>IntentsSupported</key>'));
  assert.ok(plist.includes('<string>INSendMessageIntent</string>'));
  assert.ok(plist.includes('<key>NSUserActivityTypes</key>'));
});
