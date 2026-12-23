import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import {
  buildReconnectInitialTopics,
  captureActiveBotRunIds,
  catchUpAndReconcileReconnectRuns,
  catchUpAndReconcileRun,
  reconcileStaleActiveRunsAgainstSnapshot,
  resolveBotRunFromSwitchOfferResponse,
  resolveTargetContextForAttention,
  runForegroundSessionCatchUp,
  runWithGuaranteedOutboxFlush,
  seedOptimisticActiveRun,
  shouldSeedOptimisticRun,
  shouldSettleRouteInit,
  trackTriggeredBotRun,
} from './activeRunSyncHelpers';
import { applyHydratedBotActiveRuns } from './hydrateBotActiveRuns';
import { handleBotSessionsChangedTopicEvent, type HostTopicEventContext } from './hostTopicHandlers';
import { resetAllRemoteStores, useRunStreamStore } from '../../stores/remoteStores';
import { createBotChatController, type MobileActiveRunStream } from '../../features/bots/botChatStore';
import { computeLiveActivitySnapshot } from '../../features/notifications/liveActivityPresentation';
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

test('reconcileStaleActiveRunsAgainstSnapshot prunes zombie pre-snapshot runs without touching concurrent new runs', () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().syncRuns(
      {
        'run-zombie': {
          runId: 'run-zombie',
          status: 'running',
          text: '',
          reasoningText: 'Let me search:',
          steps: [],
          lastSeq: 4,
        },
        'run-still-live': {
          runId: 'run-still-live',
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 2,
        },
        'run-new-midflight': {
          runId: 'run-new-midflight',
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 0,
        },
      },
      {
        'run-zombie': { kind: 'bot', botId: 'bot-bao', sessionId: 'sess-1' },
        'run-still-live': { kind: 'bot', botId: 'bot-other', sessionId: 'sess-2' },
        'run-new-midflight': { kind: 'bot', botId: 'bot-bao', sessionId: 'sess-1' },
      },
    );

    const clearedTargets: string[] = [];
    const deletedBatched: string[] = [];
    const unsubscribed: string[][] = [];
    const reconciledCtrlIds: string[] = [];

    const pruned = reconcileStaleActiveRunsAgainstSnapshot({
      preSnapshotRunIds: ['run-zombie', 'run-still-live'],
      authoritativeActiveRunIds: new Set(['run-still-live']),
      chatCtrl: {
        reconcileRunSnapshot: (runId, raw) => {
          reconciledCtrlIds.push(runId);
          return {
            runId,
            status: String(raw.status),
            text: '',
            reasoningText: 'Let me search:',
            steps: [],
            lastSeq: 4,
            endedAt: Number(raw.endedAt),
          };
        },
      },
      rpc: {
        unsubscribe: async (topics: RemoteTopic[]) => {
          unsubscribed.push(topics);
          return { topics };
        },
      },
      deleteBatchedRun: (runId) => deletedBatched.push(runId),
      clearRunTarget: (runId) => {
        clearedTargets.push(runId);
        useRunStreamStore.getState().updateRunTargets((prev) => {
          const next = { ...prev };
          delete next[runId];
          return next;
        });
      },
      nowMs: 1_760_000_000_000,
    });

    assert.deepEqual(pruned, ['run-zombie']);
    assert.deepEqual(reconciledCtrlIds, ['run-zombie']);
    assert.deepEqual(deletedBatched, ['run-zombie']);
    assert.deepEqual(clearedTargets, ['run-zombie']);
    assert.deepEqual(unsubscribed, [['run:run-zombie']]);
    assert.equal(useRunStreamStore.getState().activeRuns['run-zombie']?.status, 'succeeded');
    assert.equal(useRunStreamStore.getState().activeRuns['run-still-live']?.status, 'running');
    assert.equal(useRunStreamStore.getState().activeRuns['run-new-midflight']?.status, 'running');
  } finally {
    resetAllRemoteStores();
  }
});

test('applyHydratedBotActiveRuns reconciles stale bot runs when hydrated activeRuns is empty', () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().syncRuns(
      {
        'run-bao-stale': {
          runId: 'run-bao-stale',
          status: 'running',
          text: '',
          reasoningText: 'Let me search:',
          steps: [],
          lastSeq: 3,
        },
        'run-other-bot': {
          runId: 'run-other-bot',
          status: 'running',
          text: '',
          reasoningText: '',
          steps: [],
          lastSeq: 1,
        },
      },
      {
        'run-bao-stale': { kind: 'bot', botId: 'bot-bao', sessionId: 'sess-1' },
        'run-other-bot': { kind: 'bot', botId: 'bot-other', sessionId: 'sess-2' },
      },
    );

    const preExistingBotRunIds = captureActiveBotRunIds('bot-bao');
    assert.deepEqual(preExistingBotRunIds, ['run-bao-stale']);

    const cleared: string[] = [];
    const unsubscribed: string[][] = [];
    applyHydratedBotActiveRuns(
      {
        ctrl: null,
        rpc: {
          unsubscribe: async (topics: RemoteTopic[]) => {
            unsubscribed.push(topics);
            return { topics };
          },
          subscribe: async (topics: RemoteTopic[]) => ({ topics }),
        } as unknown as RemoteRpcClient,
        registerRunTarget: () => {},
        clearRunTarget: (runId) => cleared.push(runId),
        setQueuedBySession: () => {},
      },
      'bot-bao',
      [],
      'sess-1',
      { preExistingBotRunIds },
    );

    assert.deepEqual(cleared, ['run-bao-stale']);
    assert.deepEqual(unsubscribed, [['run:run-bao-stale']]);
    assert.equal(useRunStreamStore.getState().activeRuns['run-bao-stale']?.status, 'succeeded');
    assert.equal(useRunStreamStore.getState().activeRuns['run-other-bot']?.status, 'running');
  } finally {
    resetAllRemoteStores();
  }
});

test('catchUpAndReconcileReconnectRuns converges zombie runs with real createBotChatController even when catchUpRun throws', async () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().syncRuns(
      {
        'run-thrown': {
          runId: 'run-thrown',
          status: 'running',
          text: '',
          reasoningText: 'Let me search:',
          steps: [],
          lastSeq: 5,
        },
      },
      {
        'run-thrown': { kind: 'bot', botId: 'bot-bao', sessionId: 'sess-1' },
      },
    );

    const cleared: string[] = [];
    const unsubscribed: string[][] = [];
    const fakeRpc = {
      subscribe: async (topics: RemoteTopic[]) => ({ topics }),
      unsubscribe: async (topics: RemoteTopic[]) => {
        unsubscribed.push(topics);
        return { topics };
      },
      onTopicEvent: () => () => {},
      invoke: async () => {
        throw new Error('RUN_NOT_FOUND');
      },
    } as unknown as RemoteRpcClient;
    // Fresh controller created on reconnect has an empty internal activeRuns map (lastSeq 0).
    const realChatCtrl = createBotChatController(fakeRpc);

    try {
      await catchUpAndReconcileReconnectRuns({
        runIds: ['run-thrown'],
        hostId: 'host-1',
        authoritativeActiveRunIds: new Set(),
        chatCtrl: realChatCtrl,
        rpc: fakeRpc,
        getCurrentHostId: () => 'host-1',
        deleteBatchedRun: () => {},
        clearRunTarget: (runId) => {
          cleared.push(runId);
          useRunStreamStore.getState().updateRunTargets((prev) => {
            const next = { ...prev };
            delete next[runId];
            return next;
          });
        },
        reconcileCaughtTerminalRun: () => {},
      });

      const converged = useRunStreamStore.getState().activeRuns['run-thrown'];
      assert.equal(converged?.status, 'succeeded');
      assert.equal(converged?.lastSeq, 5);
      assert.deepEqual(cleared, ['run-thrown']);
      assert.deepEqual(unsubscribed, [['run:run-thrown']]);
      const liveSnap = computeLiveActivitySnapshot({
        activeRuns: useRunStreamStore.getState().activeRuns,
        runTargets: useRunStreamStore.getState().runTargets,
        bots: [{ id: 'bot-bao', name: '豹总管' }],
        flows: [],
        groupChats: [],
        attentions: [],
        allPendingAttentions: [],
        unifiedInbox: null,
        activeHostId: 'host-1',
        language: 'zh-CN',
      });
      assert.equal(liveSnap, null, 'Converged zombie run must not continue generating a running Live Activity');
    } finally {
      realChatCtrl.dispose();
    }
  } finally {
    resetAllRemoteStores();
  }
});

test('applyHydratedBotActiveRuns with real fresh createBotChatController converges lastSeq>0 zombie run on empty activeRuns', () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().syncRuns(
      {
        'run-bao-empty': {
          runId: 'run-bao-empty',
          status: 'running',
          text: '',
          reasoningText: 'Let me search:',
          steps: [],
          lastSeq: 7,
        },
      },
      {
        'run-bao-empty': { kind: 'bot', botId: 'bot-bao', sessionId: 'sess-1' },
      },
    );
    const fakeRpc = {
      subscribe: async (topics: RemoteTopic[]) => ({ topics }),
      unsubscribe: async (topics: RemoteTopic[]) => ({ topics }),
      onTopicEvent: () => () => {},
      invoke: async () => [],
    } as unknown as RemoteRpcClient;
    const realChatCtrl = createBotChatController(fakeRpc);
    try {
      const preExistingBotRunIds = captureActiveBotRunIds('bot-bao');
      applyHydratedBotActiveRuns(
        {
          ctrl: realChatCtrl,
          rpc: fakeRpc,
          registerRunTarget: () => {},
          clearRunTarget: (runId) => {
            useRunStreamStore.getState().updateRunTargets((prev) => {
              const next = { ...prev };
              delete next[runId];
              return next;
            });
          },
          setQueuedBySession: () => {},
        },
        'bot-bao',
        [],
        'sess-1',
        { preExistingBotRunIds },
      );

      const converged = useRunStreamStore.getState().activeRuns['run-bao-empty'];
      assert.equal(converged?.status, 'succeeded');
      assert.equal(converged?.lastSeq, 7);
    } finally {
      realChatCtrl.dispose();
    }
  } finally {
    resetAllRemoteStores();
  }
});

test('runForegroundSessionCatchUp triggers flushOutbox for reused foreground connections', () => {
  resetAllRemoteStores();
  try {
    const flushedHosts: string[] = [];
    const loadedBots: Array<{ botId: string; sessionId?: string }> = [];
    const fakeRpc = {} as unknown as RemoteRpcClient;
    const fakeChatCtrl = {} as unknown as ReturnType<typeof createBotChatController>;

    runForegroundSessionCatchUp({
      hostId: 'host-relay',
      rpc: fakeRpc,
      chatCtrl: fakeChatCtrl,
      getCurrentHostId: () => 'host-relay',
      runTargets: new Map(),
      deleteBatchedRun: () => {},
      reconcileCaughtTerminalRun: () => {},
      viewedBotSessions: new Map([['bot-1', 'sess-1']]),
      viewedGroupSessions: new Map(),
      loadBotConversation: async (botId, sessionId) => {
        loadedBots.push({ botId, sessionId });
        return sessionId;
      },
      flushOutbox: (hostId) => {
        flushedHosts.push(hostId);
      },
    });

    assert.deepEqual(flushedHosts, ['host-relay']);
    assert.deepEqual(loadedBots, [{ botId: 'bot-1', sessionId: 'sess-1' }]);
  } finally {
    resetAllRemoteStores();
  }
});

test('runWithGuaranteedOutboxFlush still flushes outbox in finally when hydration throws, and skips both queues when rpc changed', async () => {
  const rpc1 = { id: 1 } as unknown as RemoteRpcClient;
  const rpc2 = { id: 2 } as unknown as RemoteRpcClient;
  const flushed: string[] = [];
  let projectFlushedCount = 0;
  let loadedCount = 0;

  await assert.rejects(
    () =>
      runWithGuaranteedOutboxFlush({
        hostId: 'host-1',
        rpc: rpc1,
        durableOutbox: {
          loadHost: async () => {
            loadedCount += 1;
            return [];
          },
        },
        getCurrentHostId: () => 'host-1',
        getCurrentRpc: () => rpc1,
        flushOutbox: (hostId) => {
          flushed.push(hostId);
        },
        flushProjectOfflineQueue: () => {
          projectFlushedCount += 1;
        },
        hydrate: async () => {
          throw new Error('snapshot transient failure');
        },
      }),
    /snapshot transient failure/,
  );

  // Flush runs inside loadHost().finally(...) microtask chain.
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(loadedCount, 1);
  assert.deepEqual(flushed, ['host-1']);
  assert.equal(projectFlushedCount, 1);

  // If the connection was replaced before finally settled, BOTH outbox and project queue flushes are skipped.
  await runWithGuaranteedOutboxFlush({
    hostId: 'host-1',
    rpc: rpc1,
    durableOutbox: { loadHost: async () => [] },
    getCurrentHostId: () => 'host-1',
    getCurrentRpc: () => rpc2,
    flushOutbox: (hostId) => {
      flushed.push(hostId);
    },
    flushProjectOfflineQueue: () => {
      projectFlushedCount += 1;
    },
    hydrate: async () => {},
  });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(flushed, ['host-1']);
  assert.equal(projectFlushedCount, 1);
});
