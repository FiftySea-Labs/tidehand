import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteTopic } from '@tidehand/remote-protocol';
import {
  buildReconnectInitialTopics,
  catchUpAndReconcileRun,
  resolveBotRunFromSwitchOfferResponse,
  resolveTargetContextForAttention,
  runForegroundSessionCatchUp,
  seedOptimisticActiveRun,
  shouldSeedOptimisticRun,
  shouldSettleRouteInit,
  trackTriggeredBotRun,
} from './activeRunSyncHelpers';
import { handleBotSessionsChangedTopicEvent, type HostTopicEventContext } from './hostTopicHandlers';
import { resetAllRemoteStores, useRunStreamStore } from '../../stores/remoteStores';
import type { MobileActiveRunStream } from '../../features/bots/botChatStore';
import type { RunTarget } from './types';

test('buildReconnectInitialTopics includes viewed BOT and Group session topics alongside core and active run topics', () => {
  const topics = buildReconnectInitialTopics({
    activeRunIds: ['run-1', 'run-2', 'run-1'],
    subscribedBotIds: ['bot-cat', 'bot-cat'],
    subscribedGroupIds: ['grp-1'],
  });
  assert.deepEqual(topics, [
    'host:status',
    'attention:inbox',
    'flows:overview',
    'bot:bot-cat:sessions',
    'group:grp-1:sessions',
    'run:run-1',
    'run:run-2',
  ]);
});

test('trackTriggeredBotRun registers target, clears failed run, seeds active run, subscribes topics, and refreshes page', async () => {
  const subscribed: RemoteTopic[][] = [];
  const targets = new Map<string, RunTarget>();
  const cleared: string[] = [];
  const seeded: string[] = [];
  const refreshed: Array<{ botId: string; sessionId: string }> = [];

  trackTriggeredBotRun({
    rpc: {
      subscribe: async (topics) => {
        subscribed.push([...topics]);
        return { topics: [...topics] };
      },
    },
    botId: 'bot-cat',
    sessionId: 'sess-1',
    runId: 'run-act-1',
    registerRunTarget: (runId, target) => targets.set(runId, target),
    clearFailedRun: (sid) => cleared.push(sid),
    seedActiveRun: (runId) => seeded.push(runId),
    refreshSessionPage: async (botId, sessionId) => {
      refreshed.push({ botId, sessionId });
    },
  });

  await Promise.resolve();
  assert.deepEqual(cleared, ['sess-1']);
  assert.deepEqual(targets.get('run-act-1'), { kind: 'bot', botId: 'bot-cat', sessionId: 'sess-1' });
  assert.deepEqual(seeded, ['run-act-1']);
  assert.deepEqual(subscribed, [['bot:bot-cat:sessions', 'run:run-act-1']]);
  assert.deepEqual(refreshed, [{ botId: 'bot-cat', sessionId: 'sess-1' }]);
});

test('resolveTargetContextForAttention resolves BOT and Group contexts from runTargets, details, and conversation fallback', () => {
  const fromDetails = resolveTargetContextForAttention({
    item: {
      id: 'att-1',
      version: 1,
      runId: 'run-desk-1',
      kind: 'approval',
      status: 'pending',
      details: { botId: 'bot-cat', sessionId: 'sess-1' },
      createdAt: 1,
    },
    conversationsByBot: {},
    runTargets: {},
  });
  assert.deepEqual(fromDetails, { botId: 'bot-cat', sessionId: 'sess-1' });

  const fromConversationLookup = resolveTargetContextForAttention({
    item: {
      id: 'att-2',
      version: 1,
      runId: 'run-desk-2',
      kind: 'input',
      status: 'pending',
      details: { sessionId: 'sess-lookup' },
      createdAt: 1,
    },
    conversationsByBot: {
      'bot-found': [{ id: 'sess-lookup', botId: 'bot-found', title: 'Chat' }],
    },
    runTargets: {},
  });
  assert.deepEqual(fromConversationLookup, { botId: 'bot-found', sessionId: 'sess-lookup' });

  const fromGroup = resolveTargetContextForAttention({
    item: {
      id: 'att-3',
      version: 1,
      runId: 'run-grp-1',
      kind: 'approval',
      status: 'pending',
      details: { groupChatId: 'grp-1', groupSessionId: 'gsess-1', botId: 'bot-cat', groupRoundId: 'round-9' },
      createdAt: 1,
    },
    conversationsByBot: {},
    runTargets: {},
  });
  assert.deepEqual(fromGroup, {
    groupChatId: 'grp-1',
    groupSessionId: 'gsess-1',
    botId: 'bot-cat',
    groupRoundId: 'round-9',
  });
});

test('resolveBotRunFromSwitchOfferResponse extracts spawned runId and bot/session context', () => {
  const resolved = resolveBotRunFromSwitchOfferResponse({
    response: { runId: 'run-retry-2', sessionId: 'sess-1', messageId: 'msg-1' },
    originalRunId: 'run-failed-1',
    attentions: [],
    conversationsByBot: {
      'bot-cat': [{ id: 'sess-1', botId: 'bot-cat', title: 'Main' }],
    },
    runTargets: {},
  });
  assert.deepEqual(resolved, { runId: 'run-retry-2', botId: 'bot-cat', sessionId: 'sess-1' });
});

test('shouldSettleRouteInit and shouldSeedOptimisticRun guard offline init and active streams', () => {
  assert.equal(shouldSettleRouteInit({ sessionId: 'sess-cached', isOnline: false }), false);
  assert.equal(shouldSettleRouteInit({ sessionId: undefined, isOnline: true }), false);
  assert.equal(shouldSettleRouteInit({ sessionId: 'sess-live', isOnline: true }), true);

  assert.equal(shouldSeedOptimisticRun(undefined), true);
  assert.equal(
    shouldSeedOptimisticRun({
      runId: 'r1',
      status: 'succeeded',
      text: 'done',
      reasoningText: '',
      steps: [],
      lastSeq: 2,
    }),
    true,
  );
  assert.equal(
    shouldSeedOptimisticRun({
      runId: 'r1',
      status: 'running',
      text: 'hello',
      reasoningText: '',
      steps: [],
      lastSeq: 1,
    }),
    false,
  );
});

test('catchUpAndReconcileRun reconciles fast-settled/failed runs and leaves still-running streams active', async () => {
  resetAllRemoteStores();
  try {
    const deleted: string[] = [];
    const reconciled: Array<{ runId: string; status: string }> = [];

    useRunStreamStore
      .getState()
      .updateRunTargets((prev) => ({ ...prev, 'run-fast': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' } }));
    seedOptimisticActiveRun(null, 'run-fast', {
      runId: 'run-fast',
      status: 'running',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 0,
    });

    const settledSnap: MobileActiveRunStream = {
      runId: 'run-fast',
      status: 'failed',
      error: 'TOOL_APPROVAL_DENIED',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 3,
      endedAt: 2000,
    };
    await catchUpAndReconcileRun({
      runId: 'run-fast',
      hostId: 'host-1',
      chatCtrl: { catchUpRun: async () => settledSnap },
      getCurrentHostId: () => 'host-1',
      deleteBatchedRun: (rid) => deleted.push(rid),
      reconcileCaughtTerminalRun: (rid, caught) => reconciled.push({ runId: rid, status: caught.status }),
    });

    assert.deepEqual(deleted, ['run-fast']);
    assert.deepEqual(reconciled, [{ runId: 'run-fast', status: 'failed' }]);
    assert.equal(useRunStreamStore.getState().activeRuns['run-fast']?.status, 'failed');

    // When the run is still active (e.g., resumed after deny), do NOT call terminal reconciliation.
    const resumedSnap: MobileActiveRunStream = {
      runId: 'run-deny-resume',
      status: 'running',
      text: 'Understood, skipping that tool.',
      reasoningText: '',
      steps: [],
      lastSeq: 4,
    };
    reconciled.length = 0;
    await catchUpAndReconcileRun({
      runId: 'run-deny-resume',
      hostId: 'host-1',
      chatCtrl: { catchUpRun: async () => resumedSnap },
      getCurrentHostId: () => 'host-1',
      deleteBatchedRun: (rid) => deleted.push(rid),
      reconcileCaughtTerminalRun: (rid, caught) => reconciled.push({ runId: rid, status: caught.status }),
    });
    assert.deepEqual(reconciled, []);
    assert.equal(useRunStreamStore.getState().activeRuns['run-deny-resume']?.status, 'running');
  } finally {
    resetAllRemoteStores();
  }
});

test('runForegroundSessionCatchUp refreshes viewed BOT and Group sessions even when trackedIds is empty', async () => {
  resetAllRemoteStores();
  try {
    const loadedBots: Array<{ botId: string; sessionId?: string }> = [];
    const loadedGroups: Array<{ groupChatId: string; sessionId?: string }> = [];

    runForegroundSessionCatchUp({
      hostId: 'host-1',
      rpc: {} as never,
      chatCtrl: { catchUpRun: async () => undefined } as never,
      getCurrentHostId: () => 'host-1',
      runTargets: new Map(),
      deleteBatchedRun: () => {},
      reconcileCaughtTerminalRun: () => {},
      viewedBotSessions: new Map([['bot-cat', 'sess-1']]),
      viewedGroupSessions: new Map([['grp-1', 'gsess-1']]),
      loadBotConversation: async (botId, sessionId) => {
        loadedBots.push({ botId, sessionId });
        return sessionId;
      },
      loadGroupConversation: async (groupChatId, sessionId) => {
        loadedGroups.push({ groupChatId, sessionId });
        return sessionId;
      },
    });

    await Promise.resolve();
    assert.deepEqual(loadedBots, [{ botId: 'bot-cat', sessionId: 'sess-1' }]);
    assert.deepEqual(loadedGroups, [{ groupChatId: 'grp-1', sessionId: 'gsess-1' }]);
  } finally {
    resetAllRemoteStores();
  }
});

test('handleBotSessionsChangedTopicEvent self-heals stuck optimistic running stream when host session is terminal', async () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().updateRunTargets((prev) => ({
      ...prev,
      'run-fast-settled': {
        kind: 'bot',
        botId: 'bot-cat',
        sessionId: 'sess-1',
      },
    }));
    seedOptimisticActiveRun(null, 'run-fast-settled', {
      runId: 'run-fast-settled',
      status: 'running',
      text: '',
      reasoningText: '',
      steps: [],
      lastSeq: 0,
    });

    const reconciled: Array<{ runId: string; status: string }> = [];
    const ctx: HostTopicEventContext = {
      hostId: 'host-1',
      rpc: {
        invoke: async (action: string) => {
          if (action === 'conversations.list') {
            return [{ id: 'sess-1', botId: 'bot-cat', title: 'Main', runtimeSummary: { state: 'error' } }];
          }
          return [];
        },
      } as never,
      chatCtrl: {
        catchUpRun: async (runId: string): Promise<MobileActiveRunStream> => ({
          runId,
          status: 'failed',
          error: 'PROVIDER_ERR',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 2,
          endedAt: 1234,
        }),
        loadPage: async () => ({
          messages: [],
          hasMore: false,
          nextBeforeSeq: undefined,
          etag: 'e1',
          unchanged: false,
        }),
      } as never,
      flowCtrl: {} as never,
      attCtrl: undefined,
      activeHostRef: { current: { hostId: 'host-1' } as never },
      poolRef: { current: null },
      activeBotSessionRef: { current: new Map([['bot-cat', 'sess-1']]) },
      activeGroupSessionRef: { current: new Map() },
      pageEtagBySessionRef: { current: new Map() },
      nextBeforeSeqRef: { current: {} },
      workspaceCache: { saveSessionSnapshot: async () => {} } as never,
      reconcileCaughtTerminalRun: (runId, caught) => reconciled.push({ runId, status: caught.status }),
      setEffectiveAcl: () => {},
      setConversationsByBot: () => {},
      setBots: () => {},
      setFlows: () => {},
      setSchedules: () => {},
      setAttentions: () => {},
      setHostSummary: () => {},
      setBotGroups: () => {},
      setFlowGroups: () => {},
      setSidebarPrefs: () => {},
      setGroupChats: () => {},
      setProjectedGroupSessions: () => {},
      setProjectedGroupMessages: () => {},
      setProjectedSessionMessages: () => {},
      setHasMoreBySession: () => {},
      runPageCacheWrite: () => {},
    };

    handleBotSessionsChangedTopicEvent(ctx, {
      topic: 'bot:bot-cat:sessions',
      type: 'sessions.changed',
      payload: { botId: 'bot-cat', sessionIds: ['sess-1'] },
    });

    for (let i = 0; i < 6; i += 1) {
      await Promise.resolve();
    }
    assert.deepEqual(reconciled, [{ runId: 'run-fast-settled', status: 'failed' }]);
    assert.equal(useRunStreamStore.getState().activeRuns['run-fast-settled']?.status, 'failed');
  } finally {
    resetAllRemoteStores();
  }
});
