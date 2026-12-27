import assert from 'node:assert/strict';
import test from 'node:test';
import type { UnifiedInboxItem, UnifiedInboxSnapshot, UnreadConversationItem } from '@tidehand/remote-protocol';
import { areBotConversationsEqual, areGroupSessionsEqual } from '../../context/remote-app/helpers';
import { useAttentionStore } from '../../stores/remoteStores';
import type { MobileBotSummary, MobileConversationItem } from '../bots/botChatStore';
import type { MobileGroupChat, MobileGroupSession } from '../groups/groupChatStore';
import {
  applyOptimisticSessionReadToInbox,
  computeLocalVisibleReadWatermark,
  computeNextEntityUnreadCountAfterRead,
  extractAuthoritativeReadWatermark,
  findPreferredUnreadSessionId,
  hasUnreadSessionReply,
  reconcileRosterUnreadFromInbox,
  shouldAutoMarkSessionRead,
} from './unreadSyncHelpers';

function makeUnread(overrides: Partial<UnreadConversationItem> = {}): UnreadConversationItem {
  return {
    id: 'unread:bot:bot-1:sess-1',
    entityKind: 'bot',
    entityId: 'bot-1',
    entityName: 'Helper',
    sessionId: 'sess-1',
    sessionTitle: 'Main',
    lastMessageAt: 2_000,
    preview: 'Finished checking the repository.',
    unreadCount: 1,
    ...overrides,
  };
}

function makeProactiveItem(params: {
  id: string;
  botId: string;
  sessionId: string;
  createdAt: number;
  actions: Array<{ id: string; label: string; prompt: string }>;
}): UnifiedInboxItem {
  return {
    id: params.id,
    kind: 'proactive_feedback',
    group: 'suggest',
    ref: params.id,
    createdAt: params.createdAt,
    updatedAt: params.createdAt,
    fingerprint: `pf:${params.id}`,
    availability: 'all',
    blocking: false,
    batchActions: ['dismiss_proactive'],
    entity: { kind: 'bot', id: params.botId, name: 'Helper', sessionId: params.sessionId },
    title: 'Proactive check-in',
    summary: 'Checked status.',
    payload: {
      subkind: 'feedback_block',
      botId: params.botId,
      sessionId: params.sessionId,
      messageId: 'm-1',
      blockId: 'blk-1',
      block: {
        id: 'blk-1',
        kind: 'proactive_feedback',
        actions: params.actions,
        feedbackState: 'active',
      },
    },
  };
}

test('shouldAutoMarkSessionRead handles unreadDone, running-session hasUnreadMessage, and legacy timestamps', () => {
  assert.equal(shouldAutoMarkSessionRead(undefined), false);
  assert.equal(shouldAutoMarkSessionRead({ runtimeSummary: { unreadDone: false, hasUnreadMessage: false } }), false);
  assert.equal(shouldAutoMarkSessionRead({ runtimeSummary: { unreadDone: true, hasUnreadMessage: true } }), true);
  // Active run sets unreadDone=false, but hasUnreadMessage=true must still trigger markRead.
  assert.equal(shouldAutoMarkSessionRead({ runtimeSummary: { unreadDone: false, hasUnreadMessage: true } }), true);
  // Explicit host boolean `hasUnreadMessage: false` MUST NOT fall through to legacy `lastReadAt` comparison
  // (protects both staying-in-session repeat reads and non-owner M18 members whose read cursor is not in `lastReadAt`).
  assert.equal(
    shouldAutoMarkSessionRead({
      lastAssistantMessageAt: 5_000,
      lastReadAt: 3_000,
      runtimeSummary: { unreadDone: false, hasUnreadMessage: false },
    }),
    false,
  );
  assert.equal(
    shouldAutoMarkSessionRead({
      lastAssistantMessageAt: 5_000,
      lastReadAt: undefined,
      runtimeSummary: { unreadDone: false, hasUnreadMessage: false },
    }),
    false,
  );
  // Legacy host fallback without runtimeSummary.
  assert.equal(shouldAutoMarkSessionRead({ lastAssistantMessageAt: 5_000, lastReadAt: 4_000 }), true);
  assert.equal(shouldAutoMarkSessionRead({ lastAssistantMessageAt: 5_000, lastReadAt: 5_000 }), false);

  // Unacknowledged recent run error (state === 'error') MUST trigger auto-markRead even when
  // hasUnreadMessage is false (failed turn emitted no assistant reply), without inflating unread reply count.
  const errorOnlySession = {
    lastAssistantMessageAt: 4_000,
    lastReadAt: 5_000,
    runtimeSummary: { state: 'error' as const, unreadDone: false, hasUnreadMessage: false },
  };
  assert.equal(shouldAutoMarkSessionRead(errorOnlySession), true);
  assert.equal(hasUnreadSessionReply(errorOnlySession), false);
});

test('computeLocalVisibleReadWatermark never uses Date.now() or snapshot.generatedAt and returns 0 when unknown', () => {
  assert.equal(
    computeLocalVisibleReadWatermark({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-1',
    }),
    0,
  );
  const snap: UnifiedInboxSnapshot = {
    schemaVersion: 1,
    revision: 2,
    generatedAt: 999_999,
    counts: { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: 1 },
    items: [],
    unreadConversations: [makeUnread({ lastMessageAt: 4_000 })],
    resolved: [],
  };
  assert.equal(
    computeLocalVisibleReadWatermark({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-1',
      session: { lastAssistantMessageAt: 3_000, lastReadAt: 2_000 },
      inboxSnapshot: snap,
      cachedMessages: [
        { createdAt: 3_500 },
        { createdAt: 9_000, pending: true },
        { createdAt: 9_500, outboxEntryId: 'ob-1' },
        { createdAt: 9_800, streaming: true },
      ],
    }),
    4_000,
  );
  assert.equal(
    computeLocalVisibleReadWatermark({
      entityKind: 'group',
      entityId: 'grp-1',
      sessionId: 'gs-1',
      session: { lastBotMessageAt: 6_200, lastReadAt: 5_000 },
      cachedMessages: [{ createdAt: 6_500 }],
    }),
    6_500,
  );
});

test('extractAuthoritativeReadWatermark absorbs host clock ahead of mobile clock', () => {
  const futureHostTs = Date.now() + 120_000;
  assert.equal(extractAuthoritativeReadWatermark({ lastReadAt: futureHostTs }, futureHostTs - 5_000), futureHostTs);
  assert.equal(
    extractAuthoritativeReadWatermark({ readByPrincipal: { 'principal-a': futureHostTs + 500 } }),
    futureHostTs + 500,
  );
});

test('useAttentionStore.syncUnifiedInbox rejects stale lower-revision snapshots unless forced on reconnect', () => {
  useAttentionStore.getState().clearAllUnifiedInbox();
  try {
    const rev11: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 11,
      generatedAt: 10_000,
      counts: { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: 0 },
      items: [],
      unreadConversations: [],
      resolved: [],
    };
    const staleRev10: UnifiedInboxSnapshot = {
      schemaVersion: 1,
      revision: 10,
      generatedAt: 9_500,
      counts: { decide: 0, fix: 0, suggest: 0, actionable: 0, totalPending: 0, unread: 1 },
      items: [],
      unreadConversations: [makeUnread()],
      resolved: [],
    };
    useAttentionStore.getState().syncUnifiedInbox('host-1', rev11, 'host-1');
    useAttentionStore.getState().syncUnifiedInbox('host-1', staleRev10, 'host-1');
    assert.equal(useAttentionStore.getState().unifiedInboxByHost['host-1']?.revision, 11);
    assert.equal(useAttentionStore.getState().unifiedInbox?.unreadConversations.length, 0);

    // Forced hydration (e.g. after host restart resetting revision to 1) replaces cleanly.
    const restartedRev1: UnifiedInboxSnapshot = { ...staleRev10, revision: 1, generatedAt: 12_000 };
    useAttentionStore.getState().syncUnifiedInbox('host-1', restartedRev1, 'host-1', { force: true });
    assert.equal(useAttentionStore.getState().unifiedInboxByHost['host-1']?.revision, 1);
  } finally {
    useAttentionStore.getState().clearAllUnifiedInbox();
  }
});

test('findPreferredUnreadSessionId returns the newest unread session for a BOT or Group Chat', () => {
  const unread: UnreadConversationItem[] = [
    makeUnread({ id: 'unread:bot:bot-1:sess-old', sessionId: 'sess-old', lastMessageAt: 1_000 }),
    makeUnread({ id: 'unread:bot:bot-1:sess-new', sessionId: 'sess-new', lastMessageAt: 3_000 }),
    makeUnread({
      id: 'unread:group:grp-1:gs-1',
      entityKind: 'group',
      entityId: 'grp-1',
      sessionId: 'gs-1',
      lastMessageAt: 2_500,
    }),
  ];
  assert.equal(findPreferredUnreadSessionId(unread, 'bot', 'bot-1'), 'sess-new');
  assert.equal(findPreferredUnreadSessionId(unread, 'group', 'grp-1'), 'gs-1');
  assert.equal(findPreferredUnreadSessionId(unread, 'bot', 'bot-none'), undefined);
});

test('reconcileRosterUnreadFromInbox syncs BOT and Group Chat unreadCount and preserves references when unchanged', () => {
  const bots: MobileBotSummary[] = [
    { id: 'bot-1', name: 'Alpha', unreadCount: 1 },
    { id: 'bot-2', name: 'Beta', unreadCount: 0 },
  ];
  const groupChats: MobileGroupChat[] = [
    {
      id: 'grp-1',
      version: 1,
      name: 'Team',
      memberBotIds: ['bot-1'],
      leadBotId: 'bot-1',
      defaultResponder: 'lead',
      unreadCount: 1,
    },
  ];

  // After bot-1 is marked read and grp-1 still has 2 unread sessions:
  const first = reconcileRosterUnreadFromInbox({
    bots,
    groupChats,
    unreadConversations: [
      makeUnread({ id: 'unread:group:grp-1:gs-1', entityKind: 'group', entityId: 'grp-1', sessionId: 'gs-1' }),
      makeUnread({ id: 'unread:group:grp-1:gs-2', entityKind: 'group', entityId: 'grp-1', sessionId: 'gs-2' }),
    ],
  });
  assert.equal(first.botsChanged, true);
  assert.equal(first.groupChatsChanged, true);
  assert.equal(first.bots[0]?.unreadCount, 0);
  assert.equal(first.bots[1], bots[1]);
  assert.equal(first.groupChats[0]?.unreadCount, 2);

  // Calling again with identical counts preserves exact array references.
  const second = reconcileRosterUnreadFromInbox({
    bots: first.bots,
    groupChats: first.groupChats,
    unreadConversations: [
      makeUnread({ id: 'unread:group:grp-1:gs-1', entityKind: 'group', entityId: 'grp-1', sessionId: 'gs-1' }),
      makeUnread({ id: 'unread:group:grp-1:gs-2', entityKind: 'group', entityId: 'grp-1', sessionId: 'gs-2' }),
    ],
  });
  assert.equal(second.botsChanged, false);
  assert.equal(second.groupChatsChanged, false);
  assert.equal(second.bots, first.bots);
  assert.equal(second.groupChats, first.groupChats);
});

test('applyOptimisticSessionReadToInbox clears read session and pure reminders while keeping proposal-backed reminders', () => {
  const pureReminder = makeProactiveItem({
    id: 'proactive_feedback:m-pure:blk-1',
    botId: 'bot-1',
    sessionId: 'sess-1',
    createdAt: 1_500,
    actions: [],
  });
  const proposalReminder = makeProactiveItem({
    id: 'proactive_feedback:m-prop:blk-2',
    botId: 'bot-1',
    sessionId: 'sess-1',
    createdAt: 1_600,
    actions: [{ id: 'act-1', label: 'Run sync', prompt: 'Run sync now' }],
  });
  const snap: UnifiedInboxSnapshot = {
    schemaVersion: 1,
    revision: 3,
    generatedAt: 2_000,
    counts: { decide: 0, fix: 0, suggest: 2, actionable: 0, totalPending: 2, unread: 2 },
    items: [pureReminder, proposalReminder],
    unreadConversations: [
      makeUnread({ id: 'unread:bot:bot-1:sess-1', sessionId: 'sess-1' }),
      makeUnread({ id: 'unread:bot:bot-1:sess-2', sessionId: 'sess-2' }),
    ],
    resolved: [],
  };

  const res = applyOptimisticSessionReadToInbox({
    snapshot: snap,
    entityKind: 'bot',
    entityId: 'bot-1',
    sessionId: 'sess-1',
    readAtMs: 2_500,
  });
  assert.equal(res.changed, true);
  assert.equal(res.snapshot?.unreadConversations.length, 1);
  assert.equal(res.snapshot?.unreadConversations[0]?.sessionId, 'sess-2');
  assert.equal(res.snapshot?.counts.unread, 1);
  assert.equal(res.snapshot?.items.length, 1);
  assert.equal(res.snapshot?.items[0]?.id, proposalReminder.id);
  assert.equal(res.snapshot?.counts.suggest, 1);

  // Remaining BOT unreadCount is accurately 1 (not 0) because sess-2 is still unread.
  const nextCount = computeNextEntityUnreadCountAfterRead({
    entityKind: 'bot',
    entityId: 'bot-1',
    sessionId: 'sess-1',
    currentUnreadCount: 2,
    nextInboxSnapshot: res.snapshot,
  });
  assert.equal(nextCount, 1);
});

test('computeNextEntityUnreadCountAfterRead falls back cleanly for legacy hosts without unifiedInbox', () => {
  const sessions: MobileConversationItem[] = [
    {
      id: 'sess-1',
      botId: 'bot-1',
      title: 'S1',
      runtimeSummary: { state: 'unread_done', queuedCount: 0, pendingAttentionCount: 0, unreadDone: true },
    },
    {
      id: 'sess-2',
      botId: 'bot-1',
      title: 'S2',
      runtimeSummary: { state: 'idle', queuedCount: 0, pendingAttentionCount: 0, unreadDone: false },
    },
  ];
  assert.equal(
    computeNextEntityUnreadCountAfterRead({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-1',
      currentUnreadCount: 1,
      nextInboxSnapshot: null,
      entitySessions: sessions,
    }),
    0,
  );
  assert.equal(
    computeNextEntityUnreadCountAfterRead({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-1',
      currentUnreadCount: 2,
      nextInboxSnapshot: null,
    }),
    1,
  );
});

test('areBotConversationsEqual and areGroupSessionsEqual detect runtimeSummary unread changes with identical updatedAt', () => {
  const baseBot: MobileConversationItem = {
    id: 's1',
    botId: 'b1',
    title: 'Main',
    updatedAt: 100,
    version: 2,
    runtimeSummary: {
      state: 'idle',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: false,
      hasUnreadMessage: false,
    },
  };
  const nextBot: MobileConversationItem = {
    ...baseBot,
    runtimeSummary: {
      ...baseBot.runtimeSummary!,
      state: 'running',
      hasUnreadMessage: true,
    },
  };
  assert.equal(areBotConversationsEqual([baseBot], [nextBot]), false);
  assert.equal(
    areBotConversationsEqual([baseBot], [{ ...baseBot, runtimeSummary: { ...baseBot.runtimeSummary! } }]),
    true,
  );

  const baseGroup: MobileGroupSession = {
    id: 'gs1',
    groupChatId: 'g1',
    title: 'Standup',
    updatedAt: 100,
    runtimeSummary: {
      state: 'unread_done',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: true,
      hasUnreadMessage: true,
    },
  };
  const nextGroup: MobileGroupSession = {
    ...baseGroup,
    runtimeSummary: {
      ...baseGroup.runtimeSummary!,
      state: 'idle',
      unreadDone: false,
      hasUnreadMessage: false,
    },
  };
  assert.equal(areGroupSessionsEqual([baseGroup], [nextGroup]), false);
});

test('computeLocalVisibleReadWatermark includes runtimeSummary.lastErrorAt and unreadCount fallback ignores error-only siblings', () => {
  assert.equal(
    computeLocalVisibleReadWatermark({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-err',
      session: {
        lastAssistantMessageAt: 4_000,
        lastReadAt: 5_000,
        runtimeSummary: { lastErrorAt: 9_500 },
      },
    }),
    9_500,
  );

  // Sibling error-only session must NOT be counted as an unread assistant reply.
  assert.equal(
    computeNextEntityUnreadCountAfterRead({
      entityKind: 'bot',
      entityId: 'bot-1',
      sessionId: 'sess-1',
      currentUnreadCount: 1,
      nextInboxSnapshot: null,
      entitySessions: [
        {
          id: 'sess-1',
          runtimeSummary: {
            state: 'unread_done',
            queuedCount: 0,
            pendingAttentionCount: 0,
            unreadDone: true,
            hasUnreadMessage: true,
          },
        },
        {
          id: 'sess-err',
          runtimeSummary: {
            state: 'error',
            queuedCount: 0,
            pendingAttentionCount: 0,
            unreadDone: false,
            hasUnreadMessage: false,
          },
        },
      ],
    }),
    0,
  );
});
