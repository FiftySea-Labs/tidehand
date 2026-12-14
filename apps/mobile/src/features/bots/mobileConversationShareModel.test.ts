import assert from 'node:assert/strict';
import test from 'node:test';
import { resolveMobileTheme } from '../../theme/tokens';
import type { MobileChatMessage } from './botChatStore';
import type { MobileGroupMessage } from '../groups/groupChatStore';
import {
  isMobileBotMessageShareable,
  isMobileGroupMessageShareable,
  mapMobileThemeToShareColors,
  projectMobileBotShareMessages,
  projectMobileGroupShareMessages,
  toggleShareSelectAll,
  toggleShareSelectionId,
} from './mobileConversationShareModel';

test('isMobileBotMessageShareable excludes system, compaction, delegation, outbox, and empty rows', () => {
  const userMsg: MobileChatMessage = { id: 'u1', role: 'user', text: 'Hello', createdAt: 1 };
  const botMsg: MobileChatMessage = { id: 'a1', role: 'assistant', text: 'Hi!', createdAt: 2 };
  const attachOnly: MobileChatMessage = {
    id: 'u2',
    role: 'user',
    text: '',
    createdAt: 3,
    attachments: [{ id: 'att1', kind: 'image', name: 'shot.png', mimeType: 'image/png', bytes: 1024 }],
  };
  const outboxMsg: MobileChatMessage = {
    id: 'u3',
    role: 'user',
    text: 'Queued',
    createdAt: 4,
    outboxStatus: 'queued_offline',
  };
  const pendingMsg: MobileChatMessage = {
    id: 'u4',
    role: 'user',
    text: 'Optimistic pending',
    createdAt: 4,
    pending: true,
  };
  const outboxEntryMsg: MobileChatMessage = {
    id: 'u5',
    role: 'user',
    text: 'Outbox entry',
    createdAt: 4,
    outboxEntryId: 'ob-1',
  };
  const systemMsg: MobileChatMessage = { id: 's1', role: 'system', text: 'Joined', createdAt: 5 };
  const compactionMsg: MobileChatMessage = {
    id: 'c1',
    role: 'assistant',
    kind: 'compaction',
    text: 'Compacted',
    createdAt: 6,
  };
  const delegationMsg: MobileChatMessage = {
    id: 'd1',
    role: 'assistant',
    kind: 'delegation_result',
    text: 'Done',
    createdAt: 7,
  };
  const emptyMsg: MobileChatMessage = { id: 'e1', role: 'assistant', text: '   ', createdAt: 8 };

  assert.equal(isMobileBotMessageShareable(userMsg), true);
  assert.equal(isMobileBotMessageShareable(botMsg), true);
  assert.equal(isMobileBotMessageShareable(attachOnly), true);
  assert.equal(isMobileBotMessageShareable(outboxMsg), false);
  assert.equal(isMobileBotMessageShareable(pendingMsg), false);
  assert.equal(isMobileBotMessageShareable(outboxEntryMsg), false);
  assert.equal(isMobileBotMessageShareable(systemMsg), false);
  assert.equal(isMobileBotMessageShareable(compactionMsg), false);
  assert.equal(isMobileBotMessageShareable(delegationMsg), false);
  assert.equal(isMobileBotMessageShareable(emptyMsg), false);
});

test('projectMobileBotShareMessages assigns localized sender names and preserves attachments', () => {
  const projected = projectMobileBotShareMessages(
    [
      { id: 'u1', role: 'user', text: 'Check this', createdAt: 10 },
      { id: 's1', role: 'system', text: 'System event', createdAt: 11 },
      { id: 'a1', role: 'assistant', text: 'Looks good', createdAt: 12 },
    ],
    { botName: 'Planner', userLabel: 'You', language: 'en' },
  );

  assert.equal(projected.length, 2);
  assert.equal(projected[0]?.senderName, 'You');
  assert.equal(projected[0]?.role, 'user');
  assert.equal(projected[1]?.senderName, 'Planner');
  assert.equal(projected[1]?.role, 'assistant');
});

test('isMobileGroupMessageShareable and projectMobileGroupShareMessages filter system rows', () => {
  const msgs: MobileGroupMessage[] = [
    { id: 'g1', seq: 1, createdAt: 1, text: 'Hi team', sender: { kind: 'user', displayName: 'User' } },
    { id: 'g2', seq: 2, createdAt: 2, text: 'Bot joined', sender: { kind: 'system', displayName: 'System' } },
    { id: 'g3', seq: 3, createdAt: 3, text: 'Ready!', sender: { kind: 'bot', botId: 'b1', displayName: 'Researcher' } },
  ];

  assert.equal(isMobileGroupMessageShareable(msgs[0]!), true);
  assert.equal(isMobileGroupMessageShareable(msgs[1]!), false);
  assert.equal(isMobileGroupMessageShareable(msgs[2]!), true);

  const projected = projectMobileGroupShareMessages(msgs, { userLabel: 'You', groupName: 'Team' });
  assert.deepEqual(
    projected.map((m) => [m.id, m.role, m.senderName]),
    [
      ['g1', 'user', 'You'],
      ['g3', 'assistant', 'Researcher'],
    ],
  );
});

test('toggleShareSelectionId and toggleShareSelectAll support partial, full, and clear states', () => {
  assert.deepEqual(toggleShareSelectionId(['a', 'b'], 'c'), ['a', 'b', 'c']);
  assert.deepEqual(toggleShareSelectionId(['a', 'b'], 'a'), ['b']);

  const all = ['m1', 'm2', 'm3'];
  assert.deepEqual(toggleShareSelectAll(['m1'], all), ['m1', 'm2', 'm3']);
  assert.deepEqual(toggleShareSelectAll(['m1', 'm2', 'm3'], all), []);
  assert.deepEqual(toggleShareSelectAll([], all), ['m1', 'm2', 'm3']);
});

test('mapMobileThemeToShareColors derives distinct Light and Dark palettes from theme tokens', () => {
  const light = mapMobileThemeToShareColors(
    resolveMobileTheme({
      mode: 'light',
      systemScheme: 'light',
      presetId: 'stone',
      accent: 'theme',
      fontSize: 'default',
    }),
  );
  const dark = mapMobileThemeToShareColors(
    resolveMobileTheme({ mode: 'dark', systemScheme: 'dark', presetId: 'stone', accent: 'theme', fontSize: 'default' }),
  );

  assert.equal(light.isDark, false);
  assert.equal(dark.isDark, true);
  assert.notEqual(light.background, dark.background);
  assert.notEqual(light.text, dark.text);
  assert.ok(light.surfaceL2.length > 0);
  assert.ok(dark.codeBg.length > 0);
});
