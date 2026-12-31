import { startConversationSearch, type SearchSnapshot } from './projectConversationSearch';
import { createReactHookHarness } from '../../__tests__/createReactHookHarness';
import { useProjectConversationSearch } from './useProjectConversationSearch';
import assert from 'node:assert/strict';
import test from 'node:test';
import { createModalTransitionController } from '../ui/modalTransition';
import { patchMobileDraftFrontmatter } from './editor/mobileDraftStore';
import type { MobileProjectConversationSummary } from './projectClient';
import {
  buildMobileConversationRows,
  buildMobileProjectNoteFileName,
  enrichProjectConversationsFromLocalStores,
  formatCompactMobileConvTime,
  formatProjectAutomationCadence,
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

test('Mobile project conversations: current-file filter, removable empties, recency rows, compact time, and safe note filename', () => {
  const now = new Date(2026, 11, 21, 14, 30, 0).getTime();
  const convs: MobileProjectConversationSummary[] = [
    makeConv({
      sessionId: 'pin-1',
      title: 'Pinned',
      pinned: true,
      updatedAt: now - 10_000,
      referencedRelPaths: ['AGENTS.md'],
    }),
    makeConv({ sessionId: 'today-1', title: 'Today', updatedAt: now - 3_600_000, referencedRelPaths: ['docs/a.md'] }),
    makeConv({ sessionId: 'empty-1', title: 'New conversation', messageCount: 0, updatedAt: now - 2 * 86_400_000 }),
    makeConv({ sessionId: 'empty-2', title: 'New conversation', messageCount: 0, updatedAt: now - 3 * 86_400_000 }),
    makeConv({ sessionId: 'empty-3', title: 'New conversation', messageCount: 0, updatedAt: now - 10 * 86_400_000 }),
  ];

  const fileScoped = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: '',
    fileRelPathFilter: 'AGENTS.md',
  });
  assert.equal(fileScoped.counts.all, 1);
  assert.deepEqual(
    fileScoped.visibleChatConversations.map((c) => c.sessionId),
    ['pin-1'],
  );

  const withEmpties = partitionAndFilterProjectConversations({
    conversations: convs,
    filterTab: 'all',
    query: '',
    activeSessionId: 'empty-2',
  });
  assert.deepEqual(
    withEmpties.removableEmptyConversations.map((c) => c.sessionId),
    ['empty-1', 'empty-3'],
  );

  const rows = buildMobileConversationRows(withEmpties.visibleChatConversations, 'all', now);
  const buckets = rows.filter((r) => r.kind === 'header').map((r) => r.bucket);
  assert.deepEqual(buckets, ['pinned', 'today', 'last7Days', 'earlier']);

  const labels = { justNow: 'Just now', yesterday: 'Yesterday' };
  assert.equal(formatCompactMobileConvTime(now - 60_000, now, labels), 'Just now');
  assert.equal(formatCompactMobileConvTime(now - 86_400_000, now, labels), 'Yesterday');

  const d = new Date(2026, 11, 21);
  assert.equal(buildMobileProjectNoteFileName('Q4 Draft... Analysis', d), '2026-12-21-Q4-Draft-Analysis.md');
  assert.equal(buildMobileProjectNoteFileName('Q4 Draft...', d, '163000'), '2026-12-21-Q4-Draft-163000.md');
});

test('CR regressions: legacy host search filter, automation cadence formatting, draft undo preservation, and modal dismiss handoff', () => {
  // P1-1: Legacy host ignoring `query` returns unrelated rows without matchedSnippet -> local query filters them out,
  // while modern host body matches carrying matchedSnippet are preserved.
  const legacyRows: MobileProjectConversationSummary[] = [
    makeConv({ sessionId: 'c1', title: 'Daily briefing', entityName: 'Assistant' }),
    makeConv({ sessionId: 'c2', title: 'Portfolio review', entityName: 'Analyst' }),
  ];
  const legacyFiltered = partitionAndFilterProjectConversations({
    conversations: legacyRows,
    filterTab: 'all',
    query: 'nonexistent-keyword',
  });
  assert.equal(legacyFiltered.visibleChatConversations.length, 0);

  const modernRows: MobileProjectConversationSummary[] = [
    makeConv({
      sessionId: 'c3',
      title: 'Weekly sync',
      entityName: 'Assistant',
      matchedSnippet: 'Discussed nonexistent-keyword in Q4 report',
    }),
  ];
  const modernFiltered = partitionAndFilterProjectConversations({
    conversations: modernRows,
    filterTab: 'all',
    query: 'nonexistent-keyword',
  });
  assert.deepEqual(
    modernFiltered.visibleChatConversations.map((c) => c.sessionId),
    ['c3'],
  );

  // P1-2: Watcher paths with spaces are never mislabeled as Cron; structured rules format in locale; 5-field cron formats cleanly.
  assert.equal(
    formatProjectAutomationCadence(
      { id: 'w1', kind: 'watcher', rhythmLabel: 'Watch 04-Research/Q4 Earnings Notes (*.md)' },
      [],
      'zh-CN',
    ),
    'Watch 04-Research/Q4 Earnings Notes (*.md)',
  );
  assert.equal(
    formatProjectAutomationCadence(
      { id: 's1', kind: 'schedule', rhythmLabel: 'Daily 09:00' },
      [{ id: 's1', frequency: 'daily', time: '09:00' }],
      'zh-CN',
    ),
    '每天 09:00',
  );
  assert.equal(
    formatProjectAutomationCadence({ id: 's2', kind: 'schedule', rhythmLabel: '30 8 * * 1-5' }, [], 'en'),
    'Weekdays at 08:30',
  );
  assert.equal(
    formatProjectAutomationCadence({ id: 's3', kind: 'schedule', rhythmLabel: 'Daily 09:00' }, [], 'zh-CN'),
    'Daily 09:00',
  );

  // P0-1: Applying Undo onto latest draft preserves subsequent prose edits instead of reverting to stale draft.
  const initialDraft = '---\nstatus: active\nowner: team\n---\n\n# Plan\n';
  const afterDelete = patchMobileDraftFrontmatter(initialDraft, { status: null });
  const afterProseEdit = `${afterDelete}\nImportant new notes\n`;
  const afterUndoOnLatest = patchMobileDraftFrontmatter(afterProseEdit, { status: 'active' });
  assert.equal(afterUndoOnLatest.includes('status: active'), true);
  assert.equal(afterUndoOnLatest.includes('Important new notes'), true);

  // P0-2: Chained modal transition waits for native onDismiss before launching follow-up action.
  let fired = 0;
  const ctrl = createModalTransitionController({
    fallbackMs: 0,
    scheduleFrame: (cb) => {
      cb();
      return () => {};
    },
  });
  ctrl.scheduleAfterDismiss(() => {
    fired += 1;
  });
  assert.equal(fired, 0);
  ctrl.notifyDismissed();
  assert.equal(fired, 1);
  ctrl.notifyDismissed();
  assert.equal(fired, 1);
  ctrl.scheduleAfterDismiss(() => {
    fired += 1;
  });
  ctrl.cancel();
  ctrl.notifyDismissed();
  assert.equal(fired, 1);
});

test('enrichProjectConversationsFromLocalStores preserves host-zeroed running state on delegated waiting_approval runs', () => {
  const conv = makeConv({
    sessionId: 'sess-del-1',
    entityId: 'bot-shared',
    runtimeSummary: {
      state: 'running',
      queuedCount: 0,
      pendingAttentionCount: 0,
      unreadDone: false,
      hasUnreadMessage: false,
    },
  });
  const merged = enrichProjectConversationsFromLocalStores([conv], {
    activeRunsBySession: { 'sess-del-1': { status: 'waiting_approval' } },
  });
  assert.equal(merged[0]?.runtimeSummary?.state, 'running');
  assert.equal(merged[0]?.runtimeSummary?.pendingAttentionCount, 0);

  // Genuine `waiting_input` still promotes to `awaiting`.
  const mergedInput = enrichProjectConversationsFromLocalStores([conv], {
    activeRunsBySession: { 'sess-del-1': { status: 'waiting_input' } },
  });
  assert.equal(mergedInput[0]?.runtimeSummary?.state, 'awaiting');
  assert.equal(mergedInput[0]?.runtimeSummary?.pendingAttentionCount, 1);
});

test('stale terminal and unknown streams never promote project sessions to running', () => {
  const rows = enrichProjectConversationsFromLocalStores(
    [
      makeConv({ sessionId: 'a' }),
      makeConv({ sessionId: 'b', kind: 'group' }),
      makeConv({ sessionId: 'c', kind: 'group' }),
      makeConv({ sessionId: 'd' }),
    ],
    {
      activeRunsBySession: { a: { status: 'succeeded' }, d: { status: 'unknown' } },
      activeRunsByGroupSession: {
        b: [{ stream: { status: 'partial' } }],
        c: [{ stream: { status: 'succeeded' } }, { stream: { status: 'running' } }],
      },
    },
  );
  const view = partitionAndFilterProjectConversations({ conversations: rows, filterTab: 'active', query: '' });
  assert.equal(view.counts.active, 1);
  assert.equal(rows[2]?.runtimeSummary?.state, 'running');
});

test('a running sibling never masks a host-reported group failure', () => {
  const [group] = enrichProjectConversationsFromLocalStores(
    [
      makeConv({
        kind: 'group',
        sessionId: 'g',
        runtimeSummary: {
          state: 'error',
          lastError: 'Failed member',
          lastErrorAt: 700,
          unreadDone: false,
          queuedCount: 0,
          pendingAttentionCount: 0,
        },
      }),
    ],
    { activeRunsByGroupSession: { g: [{ stream: { status: 'running' } }] } },
  );
  assert.equal(group?.runtimeSummary?.lastErrorAt, 700);
  assert.equal(group?.runtimeSummary?.lastError, 'Failed member');
  assert.equal(group?.runtimeSummary?.state, 'error');
  assert.equal(
    partitionAndFilterProjectConversations({ conversations: [group!], query: '', filterTab: 'attention' }).counts
      .attention,
    1,
  );
});

test('a same-query refresh clears old snippets immediately and ignores delayed hits after failure', async () => {
  const hits = [makeConv({ sessionId: 'private', matchedSnippet: 'old text' })];
  const states: (SearchSnapshot | null)[] = [];
  const publish = (value: SearchSnapshot | null) => {
    states.push(value);
  };
  const initial = { query: 'text', revision: 0, source: hits, search: async () => hits };
  const first = startConversationSearch(initial, 'text', publish);
  await Promise.resolve();
  assert.equal(states.at(-1)?.rows[0]?.matchedSnippet, 'old text');
  first?.();
  let release!: (rows: MobileProjectConversationSummary[]) => void;
  const stale = {
    ...initial,
    search: () =>
      new Promise<MobileProjectConversationSummary[]>((resolve) => {
        release = resolve;
      }),
  };
  const cancel = startConversationSearch(stale, 'text', publish);
  assert.equal(states.at(-1), null);
  cancel?.();
  const fresh = {
    ...initial,
    source: [],
    revision: 1,
    search: async () => {
      throw new Error('access changed');
    },
  };
  startConversationSearch(fresh, 'text', publish);
  release(hits);
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(states.filter(Boolean).length, 1);
  assert.equal(states.at(-1), null);
});

test('twenty streaming updates reuse one search, while a new host list clears old hits', async () => {
  const harness = createReactHookHarness(useProjectConversationSearch);
  const source = [makeConv({ sessionId: 'a' }), makeConv({ sessionId: 'b' })];
  let calls = 0;
  const search = async () => {
    calls++;
    if (calls > 1) throw new Error('ACCESS_CHANGED');
    return [{ ...source[0]!, matchedSnippet: 'private hit' }];
  };
  const props = { source, query: 'hit', debouncedQuery: 'hit', search, revision: 0, active: true };
  try {
    harness.render(props);
    await harness.flush();
    for (let i = 0; i < 20; i++) {
      const view = harness.render({
        ...props,
        enrich: (rows) =>
          enrichProjectConversationsFromLocalStores(rows, {
            activeRunsBySession: { b: { status: 'running' }, ...(i % 2 ? { a: { status: 'running' } } : {}) },
          }),
      });
      assert.equal(view.sourceConversations[0]?.matchedSnippet, 'private hit');
      assert.equal(view.sourceConversations[0]?.runtimeSummary?.state, i % 2 ? 'running' : undefined);
    }
    assert.equal(calls, 1);
    const changed = harness.render({ ...props, source: [] });
    assert.deepEqual(changed.sourceConversations, []);
    await harness.flush();
    assert.equal(calls, 2);
    assert.deepEqual(harness.current.sourceConversations, []);
  } finally {
    harness.unmount();
  }
});
