import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteRpcClient, RemoteTopic } from '@tidehand/remote-protocol';
import { handleRunUsageTopicEvent } from './context/remote-app/hostTopicHandlers';
import { formatMobileCompactionDivider } from './features/bots/bot-chat-helpers';
import {
  createBotChatController,
  normalizeMobileChatMessage,
  normalizeMobileCompactionMeta,
  type MobileChatMessage,
} from './features/bots/botChatStore';
import { createThrottledRefresh } from './features/bots/bot-inspector-helpers';
import { loadCapabilitiesCatalogs } from './features/bots/capabilitiesLoadHelpers';
import { projectStreamMessages } from './features/bots/streamProjection';
import { makeSessionUsageKey, resetAllRemoteStores, useRunStreamStore } from './stores/remoteStores';
import { consumePendingHostSwitchId, interceptIncomingDeepLink } from './transport/pairIntentStore';

type MockTopicEvent = { topic: RemoteTopic; seq: number; type: string; payload: Record<string, unknown> };

function makeMockRpc(invokeImpl: (action: string, params: Record<string, unknown>) => Promise<unknown>) {
  const listeners = new Set<(ev: MockTopicEvent) => void>();
  const client = {
    invoke: async <T>(action: string, params: Record<string, unknown>) => (await invokeImpl(action, params)) as T,
    subscribe: async (topics: RemoteTopic[]) => ({ topics }),
    unsubscribe: async (topics: RemoteTopic[]) => ({ topics }),
    hasNegotiatedCapability: (cap: string) => cap === 'delta-sync-v1',
    onTopicEvent: (listener: (ev: MockTopicEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as RemoteRpcClient;
  return {
    client,
    emit(ev: MockTopicEvent) {
      for (const fn of listeners) fn(ev);
    },
  };
}

test('loadCapabilitiesCatalogs isolates MCP and Skills failures via Promise.allSettled', async () => {
  const mcpFailure = new Error('MCP_LIST_FAILED');
  const skillsFailure = new Error('SKILLS_LIST_FAILED');

  // 1. MCP fails -> Skills still hydrates cleanly, MCP error scoped strictly to mcp.
  const mcpFailOutcome = await loadCapabilitiesCatalogs({
    onListMcpServers: async () => {
      throw mcpFailure;
    },
    onListMcpOptOuts: async () => [],
    onListSkills: async () => [
      { id: 'sk-1', name: 'Summarize', enabled: true, status: 'ready', version: 1, origin: 'managed', bindings: [] },
    ],
    onListSystemSkills: async () => [
      {
        id: 'sys-1',
        name: 'Built-in Search',
        enabled: true,
        status: 'ready',
        version: 1,
        origin: 'system',
        bindings: [],
      },
    ],
    onGetSkillLearningSettings: async () => ({ enabled: true, version: 2 }),
  });

  assert.equal(mcpFailOutcome.mcp?.error, mcpFailure);
  assert.equal(mcpFailOutcome.mcp?.servers, undefined);
  assert.equal(mcpFailOutcome.skills?.error, undefined);
  assert.equal(mcpFailOutcome.skills?.globalSkills?.length, 1);
  assert.equal(mcpFailOutcome.skills?.systemSkills?.length, 1);
  assert.deepEqual(mcpFailOutcome.skills?.skillLearningSettings, { enabled: true, version: 2 });

  // 2. Skills fails -> MCP still hydrates cleanly, Skills error scoped strictly to skills.
  const skillsFailOutcome = await loadCapabilitiesCatalogs({
    botId: 'bot-1',
    onListMcpServers: async () => [
      { id: 'mcp-1', name: 'GitHub', transport: 'http', enabled: true, status: 'ready', version: 3, tools: [] },
    ],
    onListMcpOptOuts: async () => [{ id: 'opt-1', serverId: 'mcp-1', executor: { kind: 'bot', id: 'bot-1' } }],
    onListSkills: async () => {
      throw skillsFailure;
    },
    onListExecutorSkills: async () => ({
      globalSkills: [],
      workspaceSkills: [
        { id: 'ws-1', name: 'Local', enabled: true, status: 'ready', version: 1, origin: 'workspace', bindings: [] },
      ],
      systemSkills: [],
      workspaceTrusted: true,
      workspaceSkillCount: 1,
    }),
  });

  assert.equal(skillsFailOutcome.mcp?.error, undefined);
  assert.equal(skillsFailOutcome.mcp?.servers?.length, 1);
  assert.equal(skillsFailOutcome.mcp?.optOuts?.length, 1);
  assert.equal(skillsFailOutcome.skills?.error, skillsFailure);
  // Fulfilled workspace skills still hydrate independently even if global skills failed.
  assert.equal(skillsFailOutcome.skills?.workspaceSkills?.length, 1);

  // 3. Scoped retry only invokes the requested catalog.
  let mcpCalls = 0;
  let skillsCalls = 0;
  const retryMcpOnly = await loadCapabilitiesCatalogs(
    {
      onListMcpServers: async () => {
        mcpCalls += 1;
        return [];
      },
      onListMcpOptOuts: async () => [],
      onListSkills: async () => {
        skillsCalls += 1;
        return [];
      },
    },
    'mcp',
  );
  assert.equal(mcpCalls, 1);
  assert.equal(skillsCalls, 0);
  assert.ok(retryMcpOnly.mcp);
  assert.equal(retryMcpOnly.skills, undefined);
});

test('handleRunUsageTopicEvent bumps per-(host, session) usage tick and resets cleanly', () => {
  resetAllRemoteStores();
  try {
    useRunStreamStore.getState().updateRunTargets(() => ({
      'run-1': { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      'run-flow': { kind: 'flow', flowId: 'flow-1' },
    }));

    const key = makeSessionUsageKey('host-1', 'sess-1');
    assert.equal(useRunStreamStore.getState().usageTickBySession[key], undefined);

    assert.equal(handleRunUsageTopicEvent({ hostId: 'host-1', runId: 'run-1', payload: { runId: 'run-1' } }), true);
    assert.equal(useRunStreamStore.getState().usageTickBySession[key], 1);

    // Explicit target also bumps the same session key.
    assert.equal(
      handleRunUsageTopicEvent({
        hostId: 'host-1',
        runId: 'run-1',
        target: { kind: 'bot', botId: 'bot-1', sessionId: 'sess-1' },
      }),
      true,
    );
    assert.equal(useRunStreamStore.getState().usageTickBySession[key], 2);

    // Non-bot run without payload.sessionId is ignored cleanly.
    assert.equal(handleRunUsageTopicEvent({ hostId: 'host-1', runId: 'run-flow', payload: {} }), false);

    // Fallback to payload.sessionId works when runTarget was not yet registered.
    assert.equal(
      handleRunUsageTopicEvent({
        hostId: 'host-1',
        runId: 'run-late',
        payload: { runId: 'run-late', sessionId: 'sess-2' },
      }),
      true,
    );
    assert.equal(useRunStreamStore.getState().usageTickBySession[makeSessionUsageKey('host-1', 'sess-2')], 1);

    useRunStreamStore.getState().clearActiveRuns();
    assert.deepEqual(useRunStreamStore.getState().usageTickBySession, {});
  } finally {
    resetAllRemoteStores();
  }
});

test('createThrottledRefresh coalesces rapid run.usage bursts to a 1200ms cadence', () => {
  let nowMs = 1_000;
  let calls = 0;
  const scheduled: Array<{ id: number; at: number; fn: () => void; cancelled: boolean }> = [];
  let nextId = 1;

  const throttler = createThrottledRefresh(
    () => {
      calls += 1;
    },
    1_200,
    {
      now: () => nowMs,
      schedule: (fn, delayMs) => {
        const entry = { id: nextId++, at: nowMs + delayMs, fn, cancelled: false };
        scheduled.push(entry);
        return entry.id as unknown as ReturnType<typeof setTimeout>;
      },
      clear: (handle) => {
        const found = scheduled.find((item) => item.id === (handle as unknown as number));
        if (found) found.cancelled = true;
      },
    },
  );

  // Leading invocation executes immediately.
  throttler.trigger();
  assert.equal(calls, 1);

  // Rapid ticks within 1200ms schedule a single trailing timer.
  nowMs = 1_300;
  throttler.trigger();
  nowMs = 1_600;
  throttler.trigger();
  assert.equal(calls, 1);
  assert.equal(scheduled.filter((item) => !item.cancelled).length, 1);
  assert.equal(scheduled[0]?.at, 2_200);

  // Firing the trailing timer performs one coalesced refresh.
  nowMs = 2_200;
  scheduled[0]?.fn();
  assert.equal(calls, 2);

  // External immediate refresh via markInvoked cancels any pending trailing timer.
  nowMs = 2_500;
  throttler.trigger();
  assert.equal(scheduled.filter((item) => !item.cancelled).length, 2);
  throttler.markInvoked();
  assert.equal(scheduled[1]?.cancelled, true);

  throttler.cancel();
});

test('botChatStore normalizes compaction metadata across page and composite session loads and ignores run.usage stream churn', async () => {
  const compactionMsg = {
    id: 'msg-cmp-1',
    seq: 8,
    role: 'system' as const,
    kind: 'compaction' as const,
    text: 'Summary of earlier discussion.',
    createdAt: 100,
    compaction: {
      beforeTokens: 148_200,
      afterTokens: 21_400,
      coveredUntilSeq: 7,
      auto: true,
    },
  };
  const { client, emit } = makeMockRpc(async (action) => {
    if (action === 'conversations.page') {
      return { items: [compactionMsg], hasMore: false };
    }
    if (action === 'conversations.openBot') {
      return {
        sessions: [{ id: 'sess-1', botId: 'bot-1', title: 'Main' }],
        activeSessionId: 'sess-1',
        page: { items: [compactionMsg], hasMore: false },
      };
    }
    return {};
  });

  const ctrl = createBotChatController(client);
  let listenerCalls = 0;
  ctrl.subscribe(() => {
    listenerCalls += 1;
  });

  // run.usage events must not allocate/clone stream snapshots or fire stream listeners.
  emit({ topic: 'run:run-1', seq: 0, type: 'run.usage', payload: { runId: 'run-1' } });
  assert.equal(listenerCalls, 0);
  assert.equal(ctrl.getActiveRun('run-1'), undefined);

  const page = await ctrl.loadPage('bot-1', 'sess-1');
  assert.deepEqual(page.messages[0]?.compaction, {
    beforeTokens: 148_200,
    afterTokens: 21_400,
    auto: true,
  });

  const opened = await ctrl.openBot('bot-1', 'sess-1');
  assert.deepEqual(opened.page?.messages[0]?.compaction, {
    beforeTokens: 148_200,
    afterTokens: 21_400,
    auto: true,
  });

  // Malformed compaction payloads are stripped cleanly.
  assert.equal(normalizeMobileCompactionMeta({ beforeTokens: -5, afterTokens: Number.NaN }), undefined);
  const cleaned = normalizeMobileChatMessage({
    id: 'm2',
    role: 'system',
    kind: 'compaction',
    text: 'Compacted',
    createdAt: 200,
    compaction: { beforeTokens: 12_000, afterTokens: -1 } as unknown as MobileChatMessage['compaction'],
  });
  assert.deepEqual(cleaned.compaction, { beforeTokens: 12_000 });

  // projectStreamMessages retains identity when compaction metadata matches and updates when it changes.
  const prevRows: MobileChatMessage[] = [page.messages[0]!];
  const sameNext: MobileChatMessage[] = [{ ...page.messages[0]!, compaction: { ...page.messages[0]!.compaction } }];
  assert.equal(projectStreamMessages(prevRows, sameNext), prevRows);

  const updatedNext: MobileChatMessage[] = [
    { ...page.messages[0]!, compaction: { beforeTokens: 148_200, afterTokens: 19_000, auto: true } },
  ];
  assert.notEqual(projectStreamMessages(prevRows, updatedNext), prevRows);

  ctrl.dispose();
});

test('formatMobileCompactionDivider renders localized EN & zh-CN labels with before → after token delta', () => {
  const autoEn = formatMobileCompactionDivider('en', {
    beforeTokens: 148_200,
    afterTokens: 21_400,
    auto: true,
  });
  assert.equal(autoEn.title, 'Auto-compacted context');
  assert.equal(autoEn.delta, '148K → 21.4K');
  assert.equal(autoEn.label, 'Auto-compacted context · 148K → 21.4K');

  const manualZh = formatMobileCompactionDivider('zh-CN', {
    beforeTokens: 92_000,
    afterTokens: 14_500,
    auto: false,
  });
  assert.equal(manualZh.title, '已压缩上下文');
  assert.equal(manualZh.delta, '92K → 14.5K');
  assert.equal(manualZh.label, '已压缩上下文 · 92K → 14.5K');

  const noTokensEn = formatMobileCompactionDivider('en');
  assert.equal(noTokensEn.delta, undefined);
  assert.equal(noTokensEn.label, 'Context compacted');

  const autoZhNoTokens = formatMobileCompactionDivider('zh-CN', { auto: true });
  assert.equal(autoZhNoTokens.delta, undefined);
  assert.equal(autoZhNoTokens.label, '已自动压缩上下文');
});

test('interceptIncomingDeepLink maps host-scoped settings/mcp and legacy settings/capabilities push URLs to MCP tab', () => {
  assert.equal(interceptIncomingDeepLink('tidehand://host/host-alpha/settings/mcp'), '/settings/capabilities?tab=mcp');
  assert.equal(consumePendingHostSwitchId(), 'host-alpha');

  assert.equal(
    interceptIncomingDeepLink('tidehand://host/host-beta/settings/capabilities'),
    '/settings/capabilities?tab=mcp',
  );
  assert.equal(consumePendingHostSwitchId(), 'host-beta');
});
