import assert from 'node:assert/strict';
import test from 'node:test';
import {
  resolveInboxNavBadge,
  type ResolvedInboxItem,
  type UnifiedInboxItem,
  type UnifiedInboxSnapshot,
  type UnreadConversationItem,
} from '@tidehand/remote-protocol';
import {
  buildMobileInboxRows,
  computeMobileInboxUnreadCount,
  formatMobileUnreadTimestamp,
  isForegroundAppState,
} from './inboxListHelpers';

function makeItem(id: string, group: UnifiedInboxItem['group']): UnifiedInboxItem {
  return {
    id,
    kind: group === 'decide' ? 'switch_offer' : group === 'fix' ? 'failed_bot_turn' : 'proactive_feedback',
    group,
    ref: id,
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: `fp:${id}`,
    availability: 'all',
    blocking: group === 'decide',
    batchActions: group === 'decide' ? [] : ['dismiss'],
    entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
    title: id,
    summary: id,
    payload: {},
  };
}

function makeUnread(id: string, lastMessageAt = 2_000): UnreadConversationItem {
  return {
    id,
    entityKind: 'bot',
    entityId: 'bot-1',
    entityName: 'Ops BOT',
    sessionId: `sess-${id}`,
    sessionTitle: 'Daily check',
    lastMessageAt,
    preview: 'Everything looks healthy.',
    unreadCount: 1,
  };
}

test('buildMobileInboxRows merges unread replies as the 4th section in Pending (decide > fix > suggest > unread)', () => {
  const rows = buildMobileInboxRows({
    tab: 'pending',
    items: [
      { item: makeItem('sug-1', 'suggest'), hostId: 'h1' },
      { item: makeItem('dec-1', 'decide'), hostId: 'h1' },
      { item: makeItem('fix-1', 'fix'), hostId: 'h1' },
    ],
    unread: [
      { item: makeUnread('u-1', 3_000), hostId: 'h1' },
      { item: makeUnread('u-2', 2_000), hostId: 'h1' },
    ],
    resolved: [],
    emptyPendingLabel: 'Empty pending',
    emptyHandledLabel: 'Empty handled',
  });

  const headers = rows.filter((r) => r.kind === 'group_header').map((r) => r.group);
  assert.deepEqual(headers, ['decide', 'fix', 'suggest', 'unread']);

  const unreadRows = rows.filter((r) => r.kind === 'unread_item');
  assert.equal(unreadRows.length, 2);
  assert.equal(unreadRows[0]!.isFirst, true);
  assert.equal(unreadRows[0]!.isLast, false);
  assert.equal(unreadRows[1]!.isFirst, false);
  assert.equal(unreadRows[1]!.isLast, true);
});

test('buildMobileInboxRows sorts multi-host unread replies newest-first across hosts', () => {
  const rows = buildMobileInboxRows({
    tab: 'pending',
    items: [],
    unread: [
      { item: makeUnread('u-old', 1_000), hostId: 'host-a' },
      { item: makeUnread('u-newest', 5_000), hostId: 'host-b' },
      { item: makeUnread('u-mid', 3_000), hostId: 'host-a' },
    ],
    resolved: [],
    emptyPendingLabel: 'Empty',
    emptyHandledLabel: 'Empty handled',
  });

  const unreadIds = rows.filter((r) => r.kind === 'unread_item').map((r) => r.item.id);
  assert.deepEqual(unreadIds, ['u-newest', 'u-mid', 'u-old']);
});

test('buildMobileInboxRows renders unread-only Pending without empty placeholder', () => {
  const rows = buildMobileInboxRows({
    tab: 'pending',
    items: [],
    unread: [{ item: makeUnread('u-only'), hostId: 'h1' }],
    resolved: [],
    emptyPendingLabel: 'Empty pending',
    emptyHandledLabel: 'Empty handled',
  });

  assert.equal(rows.length, 2);
  assert.equal(rows[0]!.kind, 'group_header');
  if (rows[0]!.kind === 'group_header') {
    assert.equal(rows[0]!.group, 'unread');
    assert.equal(rows[0]!.count, 1);
  }
  assert.equal(rows[1]!.kind, 'unread_item');
});

test('buildMobileInboxRows shows empty state when both items and unread are empty, and renders Handled tab', () => {
  const emptyRows = buildMobileInboxRows({
    tab: 'pending',
    items: [],
    unread: [],
    resolved: [],
    emptyPendingLabel: 'Nothing waiting',
    emptyHandledLabel: 'No handled',
  });
  assert.deepEqual(emptyRows, [{ kind: 'empty', key: 'empty-pending', label: 'Nothing waiting' }]);

  const resolvedEntry: ResolvedInboxItem = {
    id: 'res-1',
    kind: 'failed_bot_turn',
    ref: 'r1',
    status: 'dismissed',
    title: 'Old failure',
    entity: { kind: 'bot', id: 'bot-1', name: 'Ops BOT' },
    resolvedAt: 5_000,
    restorable: true,
  };
  const handledRows = buildMobileInboxRows({
    tab: 'handled',
    items: [],
    unread: [],
    resolved: [{ item: resolvedEntry, hostId: 'h1' }],
    emptyPendingLabel: 'Nothing waiting',
    emptyHandledLabel: 'No handled',
  });
  assert.equal(handledRows.length, 1);
  assert.equal(handledRows[0]!.kind, 'handled_item');
});

test('computeMobileInboxUnreadCount sums unread counts across hosts and feeds tiered nav badge', () => {
  const makeSnap = (actionable: number, unread: number): UnifiedInboxSnapshot => ({
    schemaVersion: 1,
    revision: 1,
    generatedAt: 1_000,
    items: [],
    unreadConversations: [],
    resolved: [],
    counts: { decide: actionable, fix: 0, suggest: 0, actionable, totalPending: actionable, unread },
  });

  const unreadTotal = computeMobileInboxUnreadCount({
    h1: makeSnap(0, 2),
    h2: makeSnap(0, 3),
  });
  assert.equal(unreadTotal, 5);
  assert.deepEqual(resolveInboxNavBadge({ actionable: 0, unread: unreadTotal }), {
    dot: true,
    actionable: 0,
    unread: 5,
  });
});

test('formatMobileUnreadTimestamp and isForegroundAppState handle boundaries cleanly', () => {
  const now = 1_700_000_000_000;
  assert.equal(formatMobileUnreadTimestamp(now - 20_000, 'zh-CN', now), '刚刚');
  assert.equal(formatMobileUnreadTimestamp(now - 20_000, 'en', now), 'Just now');
  assert.ok(formatMobileUnreadTimestamp(now - 5 * 60_000, 'zh-CN', now).includes('5'));
  assert.ok(formatMobileUnreadTimestamp(now - 2 * 3_600_000, 'en', now).includes('2'));
  assert.equal(formatMobileUnreadTimestamp(0, 'en', now), '');
  assert.equal(isForegroundAppState('active'), true);
  assert.equal(isForegroundAppState('background'), false);
  assert.equal(isForegroundAppState('inactive'), false);
});

test('buildMobileInboxRows collapses >= 2 memory_candidate items per host + BOT into one memory_group row', () => {
  const makeMemoryCand = (id: string, botId: string, botName: string): UnifiedInboxItem => ({
    id,
    kind: 'memory_candidate',
    group: 'suggest',
    ref: id,
    createdAt: 1_000,
    updatedAt: 1_000,
    fingerprint: `fp:${id}`,
    availability: 'all',
    blocking: false,
    batchActions: ['apply_memory', 'reject_memory'],
    entity: { kind: 'bot', id: botId, name: botName },
    title: id,
    summary: id,
    payload: { botId, candidateId: id, text: id, version: 1 },
  });

  const rows = buildMobileInboxRows({
    tab: 'pending',
    items: [
      { item: makeMemoryCand('m1', 'bot-game', 'Game Bot'), hostId: 'h1' },
      { item: makeMemoryCand('m2', 'bot-game', 'Game Bot'), hostId: 'h1' },
      { item: makeMemoryCand('m3', 'bot-game', 'Game Bot'), hostId: 'h1' },
      { item: makeMemoryCand('m4', 'bot-other', 'Other Bot'), hostId: 'h1' },
      { item: makeMemoryCand('m5', 'bot-game', 'Game Bot'), hostId: 'h2' },
    ],
    unread: [],
    resolved: [],
    emptyPendingLabel: 'Empty',
    emptyHandledLabel: 'Empty',
  });

  const memGroups = rows.filter((r) => r.kind === 'memory_group');
  assert.equal(memGroups.length, 1);
  assert.equal(memGroups[0]!.botId, 'bot-game');
  assert.equal(memGroups[0]!.items.length, 3);

  const singles = rows.filter((r) => r.kind === 'triage_item');
  assert.equal(singles.length, 2);
  assert.deepEqual(
    singles.map((s) => s.item.id),
    ['m4', 'm5'],
  );
});
