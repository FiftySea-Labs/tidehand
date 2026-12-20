import assert from 'node:assert/strict';
import test from 'node:test';
import type { MobileProjectConversationSummary } from './projectClient';
import {
  enrichProjectConversationsFromLocalStores,
  isSessionEmptyForCreation,
  partitionAndFilterProjectConversations,
  resolveDefaultProjectSessionId,
  resolveFallbackProjectSessionAfterRemoval,
} from './projectConversationHelpers';

function makeConv(
  overrides: Partial<MobileProjectConversationSummary> & { sessionId: string },
): MobileProjectConversationSummary {
  return {
    kind: 'bot',
    entityId: 'bot-invest',
    entityName: 'Invest BOT',
    title: 'Main chat',
    updatedAt: 1000,
    messageCount: 2,
    referencedRelPaths: [],
    hasHandoffSummary: false,
    purpose: 'chat',
    archived: false,
    pinned: false,
    ...overrides,
  };
}

test('isSessionEmptyForCreation blocks duplicate creation on empty active chats and avoids false positives when loading, archived, or unknown', () => {
  // No session yet -> empty
  assert.equal(isSessionEmptyForCreation({ sessionId: undefined }), true);
  // Session loaded with 0 messages -> empty
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, knownMessageCount: 0 }), true);
  // Session not loaded locally yet, host metadata reports 0 messages -> empty
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', knownMessageCount: 0 }), true);

  // Stale host metadata says 0, but local store already has newly sent message -> NOT empty
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 1, knownMessageCount: 0 }), false);
  // Active stream or queued message -> NOT empty
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, hasActiveRun: true }), false);
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, queuedCount: 1 }), false);
  // Archived or automated/system session -> NEVER blocks creating a fresh user chat
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, archived: true }), false);
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, purpose: 'schedule' }), false);
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, purpose: 'call' }), false);
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', loadedMessageCount: 0, purpose: 'channel' }), false);
  // Session exists but message page is still loading (undefined) and no known count -> do not falsely block
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1' }), false);
  // Session exists (e.g. deep-linked archived/system session) whose metadata is missing locally -> do not falsely block
  assert.equal(isSessionEmptyForCreation({ sessionId: 's1', sessionMetaMissing: true, loadedMessageCount: 0 }), false);
});

test('resolveDefaultProjectSessionId and resolveFallbackProjectSessionAfterRemoval skip archived and automation sessions', () => {
  const convs: MobileProjectConversationSummary[] = [
    makeConv({ sessionId: 'sched-1', purpose: 'schedule', updatedAt: 5000 }),
    makeConv({ sessionId: 'arch-1', archived: true, updatedAt: 4000 }),
    makeConv({ sessionId: 'chat-1', purpose: 'chat', updatedAt: 3000 }),
    makeConv({ sessionId: 'chat-2', purpose: 'chat', updatedAt: 2000 }),
    makeConv({ sessionId: 'grp-1', kind: 'group', entityId: 'grp-1', entityName: 'Desk', updatedAt: 6000 }),
  ];

  assert.equal(resolveDefaultProjectSessionId(convs, { kind: 'bot', id: 'bot-invest' }), 'chat-1');
  assert.equal(resolveDefaultProjectSessionId(convs, { kind: 'group', id: 'grp-1' }), 'grp-1');
  assert.equal(resolveDefaultProjectSessionId(convs, { kind: 'bot', id: 'bot-other' }), undefined);
  assert.equal(resolveDefaultProjectSessionId(convs, null), undefined);

  assert.equal(
    resolveFallbackProjectSessionAfterRemoval(convs, { sessionId: 'chat-1', kind: 'bot', entityId: 'bot-invest' }),
    'chat-2',
  );
  assert.equal(
    resolveFallbackProjectSessionAfterRemoval(convs, { sessionId: 'grp-1', kind: 'group', entityId: 'grp-1' }),
    undefined,
  );
});

test('enrichProjectConversationsFromLocalStores falls back to local stores on legacy hosts including awaiting and queued runs', () => {
  const legacyHostRows: MobileProjectConversationSummary[] = [
    {
      sessionId: 's-sched',
      kind: 'bot',
      entityId: 'bot-1',
      entityName: 'Analyst',
      title: 'Daily brief',
      updatedAt: 2000,
      messageCount: 4,
      referencedRelPaths: [],
      hasHandoffSummary: false,
    },
    {
      sessionId: 's-live',
      kind: 'bot',
      entityId: 'bot-1',
      entityName: 'Analyst',
      title: 'Q4 review',
      updatedAt: 3000,
      messageCount: 2,
      referencedRelPaths: [],
      hasHandoffSummary: false,
    },
    {
      sessionId: 's-awaiting',
      kind: 'bot',
      entityId: 'bot-1',
      entityName: 'Analyst',
      title: 'Trade approval',
      updatedAt: 2500,
      messageCount: 2,
      referencedRelPaths: [],
      hasHandoffSummary: false,
    },
    {
      sessionId: 's-queued',
      kind: 'bot',
      entityId: 'bot-1',
      entityName: 'Analyst',
      title: 'Queued followup',
      updatedAt: 2200,
      messageCount: 2,
      referencedRelPaths: [],
      hasHandoffSummary: false,
    },
    {
      sessionId: 'g-awaiting',
      kind: 'group',
      entityId: 'grp-1',
      entityName: 'Desk',
      title: 'Group approval',
      updatedAt: 2100,
      messageCount: 3,
      referencedRelPaths: [],
      hasHandoffSummary: false,
    },
  ];

  const enriched = enrichProjectConversationsFromLocalStores(legacyHostRows, {
    conversationsByBot: {
      'bot-1': [
        { id: 's-sched', botId: 'bot-1', title: 'Daily brief', purpose: 'schedule', archived: false },
        { id: 's-live', botId: 'bot-1', title: 'Q4 review', pinned: true, archived: false },
      ],
    },
    activeRunsBySession: {
      's-live': { status: 'running' },
      's-awaiting': { status: 'waiting_approval' },
    },
    activeRunsByGroupSession: {
      'g-awaiting': [{ stream: { status: 'waiting_input' } }],
    },
    queuedBySession: {
      's-queued': [{ runId: 'q1' }, { runId: 'q2' }],
    },
  });

  assert.equal(enriched[0]?.purpose, 'schedule');
  assert.equal(enriched[1]?.pinned, true);
  assert.equal(enriched[1]?.runtimeSummary?.state, 'running');
  assert.equal(enriched[2]?.runtimeSummary?.state, 'awaiting');
  assert.equal(enriched[2]?.runtimeSummary?.pendingAttentionCount, 1);
  assert.equal(enriched[3]?.runtimeSummary?.state, 'running');
  assert.equal(enriched[3]?.runtimeSummary?.queuedCount, 2);
  assert.equal(enriched[4]?.runtimeSummary?.state, 'awaiting');
});

test('partitionAndFilterProjectConversations mirrors BOT SessionSwitcherModal folding, filters, search, and pinning', () => {
  const convs: MobileProjectConversationSummary[] = [
    makeConv({
      sessionId: 'chat-idle',
      title: 'NVDA thesis',
      updatedAt: 1000,
      referencedRelPaths: ['notes/nvda.md'],
      runtimeSummary: {
        state: 'idle',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: false,
        hasUnreadMessage: false,
      },
    }),
    makeConv({
      sessionId: 'chat-pinned',
      title: 'Portfolio rules',
      updatedAt: 500,
      pinned: true,
      runtimeSummary: {
        state: 'running',
        queuedCount: 0,
        pendingAttentionCount: 0,
        unreadDone: false,
        hasUnreadMessage: false,
      },
    }),
    makeConv({
      sessionId: 'chat-awaiting',
      title: 'Rebalance check',
      entityId: 'bot-ops',
      entityName: 'Ops BOT',
      updatedAt: 2000,
      runtimeSummary: {
        state: 'awaiting',
        queuedCount: 0,
        pendingAttentionCount: 1,
        unreadDone: false,
        hasUnreadMessage: false,
      },
    }),
    makeConv({
      sessionId: 'sched-1',
      title: 'Morning market scan',
      purpose: 'schedule',
      updatedAt: 3000,
    }),
    makeConv({
      sessionId: 'call-1',
      title: 'Delegated earnings summary',
      purpose: 'call',
      updatedAt: 2800,
    }),
    makeConv({
      sessionId: 'arch-1',
      title: 'Old 2025 journal',
      archived: true,
      updatedAt: 4000,
    }),
  ];

  // All tab: normal chats sorted pinned-first, automation folded separately
  const allRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: '',
  });
  assert.deepEqual(allRes.counts, { all: 3, active: 2, attention: 1, archived: 1 });
  assert.equal(allRes.totalSystemCount, 2);
  assert.deepEqual(
    allRes.visibleChatConversations.map((c) => c.sessionId),
    ['chat-pinned', 'chat-awaiting', 'chat-idle'],
  );
  assert.deepEqual(
    allRes.visibleSystemConversations.map((c) => c.sessionId),
    ['sched-1', 'call-1'],
  );

  // Active (Running) filter includes running + awaiting
  const activeRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'active',
    query: '',
  });
  assert.deepEqual(
    activeRes.visibleChatConversations.map((c) => c.sessionId),
    ['chat-pinned', 'chat-awaiting'],
  );
  assert.equal(activeRes.visibleSystemConversations.length, 0);

  // Attention (Needs you) filter
  const attentionRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'attention',
    query: '',
  });
  assert.deepEqual(
    attentionRes.visibleChatConversations.map((c) => c.sessionId),
    ['chat-awaiting'],
  );

  // Archived tab
  const archivedRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'archived',
    query: '',
  });
  assert.deepEqual(
    archivedRes.visibleArchivedConversations.map((c) => c.sessionId),
    ['arch-1'],
  );

  // Search matches referencedRelPaths & automation records
  const searchFileRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: 'nvda.md',
  });
  assert.deepEqual(
    searchFileRes.visibleChatConversations.map((c) => c.sessionId),
    ['chat-idle'],
  );

  const searchSchedRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: 'market scan',
  });
  assert.equal(searchSchedRes.visibleChatConversations.length, 0);
  assert.deepEqual(
    searchSchedRes.visibleSystemConversations.map((c) => c.sessionId),
    ['sched-1'],
  );

  // Member filter scopes counts and results
  const memberRes = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: '',
    entityFilter: 'bot-ops',
  });
  assert.deepEqual(memberRes.counts, { all: 1, active: 1, attention: 1, archived: 0 });
  assert.deepEqual(
    memberRes.visibleChatConversations.map((c) => c.sessionId),
    ['chat-awaiting'],
  );
});
