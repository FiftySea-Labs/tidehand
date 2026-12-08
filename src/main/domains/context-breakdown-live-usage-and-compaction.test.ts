import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type Run, type RunUsage } from '../../shared/host';
import { normalizeGenericUsage } from '../../shared/usage-normalize';
import { mapRemoteTopicEventToRendererDispatch } from '../desktop/remote-event-router';
import { createRemoteAclStore } from '../remote/acl';
import { applyRpcResultFilter } from '../remote/acl/result-filters';
import { createRemoteEventBus } from '../remote/event-bus';
import { createLiveRunUsageTracker } from '../runtime/live-run-usage';
import { createRuntime } from '../runtime/runs';
import type { WorkspaceStore } from '../storage/sqlite';
import { createBotAutoCompactor } from './bots/auto-compaction';
import type { Bot, Session } from './bots/types';
import { inspectSessionContext, latestCompaction, type ContextBreakdown } from './context';
import { createDomains } from './index';

function createMemoryStore(emittedScopes: string[] = []): WorkspaceStore {
  let records = new Map<string, Map<string, Item>>();
  const eventLog = new Map<string, Array<{ runId: string; seq: number; type: string; payload: Data }>>();
  return {
    get<T extends Item>(scope: string, id: string) {
      return structuredClone(records.get(scope)?.get(id)) as T | undefined;
    },
    list<T extends Item>(scope: string) {
      return structuredClone([...(records.get(scope)?.values() ?? [])]) as T[];
    },
    put<T extends Item>(scope: string, item: T) {
      const rows = records.get(scope) ?? new Map();
      rows.set(item.id, structuredClone(item));
      records.set(scope, rows);
      return item;
    },
    remove(scope, id) {
      records.get(scope)?.delete(id);
    },
    transaction<T>(write: () => T) {
      const backup = structuredClone(records);
      try {
        return write();
      } catch (error) {
        records = backup;
        throw error;
      }
    },
    append(event) {
      const list = eventLog.get(event.runId) ?? [];
      list.push(structuredClone(event));
      eventLog.set(event.runId, list);
    },
    events(runId, afterSeq, limit) {
      return (eventLog.get(runId) ?? []).filter((e) => e.seq > afterSeq).slice(0, limit);
    },
    emitScopeChange(scope) {
      emittedScopes.push(scope);
    },
    close() {},
  };
}

function invokeFrom(
  handlers: Record<string, (input: Data) => unknown>,
  action: string,
  input: Data = {},
): Promise<unknown> {
  const fn = handlers[action];
  if (!fn) throw new Error(`Missing handler: ${action}`);
  return Promise.resolve(fn(input));
}

test('inspectSessionContext reconciles reported tool/runtime residual and preserves non-owner ACL redaction', () => {
  const store = createMemoryStore();
  store.put('bots', { id: 'bot-1', name: 'Domain Watcher', role: 'Check expiring domains.' });

  const reported = inspectSessionContext(store, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    botName: 'Domain Watcher',
    botRole: 'Check expiring domains.',
    memories: [],
    messages: [
      { id: 'm1', seq: 1, role: 'user', text: 'Run this morning schedule', createdAt: 1 },
      { id: 'm2', seq: 2, role: 'user', text: 'Any result yet?', createdAt: 2 },
    ],
    lastReportedContextTokens: 119_000,
  });

  const staticSum =
    reported.categories.system +
    reported.categories.memory +
    reported.categories.tools +
    reported.categories.skills +
    reported.categories.messages;

  assert.equal(reported.estimated, false);
  assert.equal(reported.reportedSource, 'last_run');
  assert.equal(reported.usedTokens, 119_000);
  assert.equal(reported.categories.runtime, 119_000 - staticSum);
  assert.ok((reported.categories.runtime ?? 0) > 100_000);

  // Over-estimated heuristic or estimated-only mode clamps runtime residual to 0.
  const estimated = inspectSessionContext(store, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    botName: 'Domain Watcher',
    botRole: 'Check expiring domains.',
    memories: [],
    messages: [{ id: 'm1', seq: 1, role: 'user', text: 'Hi', createdAt: 1 }],
  });
  assert.equal(estimated.estimated, true);
  assert.equal(estimated.reportedSource, undefined);
  assert.equal(estimated.categories.runtime, 0);

  // Live reported usage is honored even when activeMessages is empty.
  const live = inspectSessionContext(store, {
    botId: 'bot-1',
    sessionId: 'sess-1',
    botName: 'Domain Watcher',
    botRole: 'Check expiring domains.',
    memories: [],
    messages: [],
    lastReportedContextTokens: 64_000,
    liveReported: true,
  });
  assert.equal(live.estimated, false);
  assert.equal(live.reportedSource, 'live_run');
  assert.equal(live.usedTokens, 64_000);
  assert.ok((live.categories.runtime ?? 0) > 50_000);

  // Non-owner ACL filter strips memory tokens without folding them into categories.runtime.
  const filtered = applyRpcResultFilter(
    { readBotId: () => 'bot-1' } as unknown as Parameters<typeof applyRpcResultFilter>[0],
    {
      id: 'member-1',
      principalType: 'member',
      capabilities: { workspaceBrowseAndDiff: false, allowHostMcpAndCua: false, memoryAccess: 'none' },
      bots: { default: 'none', grants: { 'bot-1': 'use' } },
      flows: { default: 'none', grants: {} },
    } as unknown as Parameters<typeof applyRpcResultFilter>[1],
    'conversations.context',
    { botId: 'bot-1' },
    {
      usedTokens: 50_000,
      windowTokens: 128_000,
      estimated: false,
      categories: { system: 2_000, memory: 4_000, tools: 4_000, skills: 0, messages: 1_000, runtime: 39_000 },
    },
  ) as { usedTokens: number; categories: { memory: number; runtime: number } };
  assert.equal(filtered.categories.memory, 0);
  assert.equal(filtered.categories.runtime, 39_000);
  assert.equal(filtered.usedTokens, 46_000);
});

test('live in-flight reportUsage updates conversations.context via runs:usage scope and clears on finish', async () => {
  const emittedScopes: string[] = [];
  const clearScopes = () => {
    emittedScopes.length = 0;
  };
  const store = createMemoryStore(emittedScopes);
  let nowMs = 10_000;
  let capturedExecution: Execution | undefined;
  let resolveRun!: (value: { text: string; data?: Data }) => void;

  const runtime = createRuntime(store, () => nowMs);
  const domains = createDomains(store, runtime.runs);
  runtime.configure(domains, {
    handlers: {},
    async execute(execution) {
      capturedExecution = execution;
      return await new Promise((resolve) => {
        resolveRun = resolve;
      });
    },
  });
  runtime.resume();

  const handlers = { ...domains.handlers, ...runtime.handlers };
  const bot = (await invokeFrom(handlers, 'bots.save', {
    name: 'Live Gauge Bot',
    role: 'Inspect live context.',
  })) as { id: string };
  const sent = (await invokeFrom(handlers, 'conversations.send', {
    botId: bot.id,
    text: 'Start multi-step task',
    requestId: 'req-live-1',
  })) as { sessionId: string; runId: string };

  // Wait until execute() receives the active execution handle.
  for (let i = 0; i < 40 && !capturedExecution; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.ok(capturedExecution, 'expected active execution');

  // Step 1 reports 42K context tokens -> emits runs:usage immediately and surfaces as live_run.
  clearScopes();
  capturedExecution.reportUsage?.({ contextTokens: 42_000, inputTokens: 42_000, outputTokens: 200 } as RunUsage);
  assert.deepEqual(emittedScopes, ['runs:usage']);

  const ctxLive1 = (await invokeFrom(handlers, 'conversations.context', {
    botId: bot.id,
    sessionId: sent.sessionId,
  })) as ContextBreakdown;
  assert.equal(ctxLive1.usedTokens, 42_000);
  assert.equal(ctxLive1.estimated, false);
  assert.equal(ctxLive1.reportedSource, 'live_run');
  assert.ok((ctxLive1.categories.runtime ?? 0) > 35_000);

  // Small delta (< 1024) within 1200ms is throttled (no redundant scope emit), but stored in memory.
  clearScopes();
  nowMs += 200;
  capturedExecution.reportUsage?.({ contextTokens: 42_400, inputTokens: 42_400, outputTokens: 300 } as RunUsage);
  assert.deepEqual([...emittedScopes], []);

  // Large delta (>= 1024) emits runs:usage immediately.
  capturedExecution.reportUsage?.({ contextTokens: 78_000, inputTokens: 78_000, outputTokens: 500 } as RunUsage);
  assert.deepEqual([...emittedScopes], ['runs:usage']);

  const ctxLive2 = (await invokeFrom(handlers, 'conversations.context', {
    botId: bot.id,
    sessionId: sent.sessionId,
  })) as ContextBreakdown;
  assert.equal(ctxLive2.usedTokens, 78_000);
  assert.equal(ctxLive2.reportedSource, 'live_run');

  // Finish the run with 82K final usage -> live entry cleared, switches cleanly to last_run.
  clearScopes();
  resolveRun({
    text: 'All steps completed.',
    data: { usage: { contextTokens: 82_000, inputTokens: 82_000, outputTokens: 800 } },
  });
  await runtime.runs.wait(sent.runId);
  assert.ok(emittedScopes.includes('runs:usage'));
  assert.equal(runtime.runs.liveSessionUsage?.(bot.id, sent.sessionId), undefined);

  const ctxSettled = (await invokeFrom(handlers, 'conversations.context', {
    botId: bot.id,
    sessionId: sent.sessionId,
  })) as ContextBreakdown;
  assert.equal(ctxSettled.usedTokens, 82_000);
  assert.equal(ctxSettled.reportedSource, 'last_run');

  await runtime.shutdown();
});

test('empty-text settled bot_message run with 119K tool bloat still triggers auto-compaction', async () => {
  const store = createMemoryStore();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs);
  runtime.configure(domains, {
    handlers: {},
    async execute() {
      // Simulate a multi-step tool run that finishes with empty assistant text and 119K contextTokens.
      return {
        text: '',
        status: 'succeeded',
        data: { usage: { contextTokens: 119_000, inputTokens: 119_000, outputTokens: 1200 } },
      };
    },
  });
  runtime.resume();

  const handlers = { ...domains.handlers, ...runtime.handlers };
  const bot = (await invokeFrom(handlers, 'bots.save', {
    name: 'Expiring Domains',
    role: 'Scan expiring domain pools.',
  })) as { id: string };
  const sent = (await invokeFrom(handlers, 'conversations.send', {
    botId: bot.id,
    text: 'Manually trigger this morning schedule',
    requestId: 'req-empty-text-1',
  })) as { sessionId: string; runId: string };

  const finished = await runtime.runs.wait(sent.runId);
  assert.equal(finished.status, 'succeeded');

  // Allow microtask async auto-compaction (if any) to settle.
  await new Promise((r) => setTimeout(r, 30));

  const compaction = latestCompaction(store, bot.id, sent.sessionId);
  assert.ok(
    compaction,
    'expected auto-compaction to run even when assistant text was empty and only 1 message existed',
  );
  assert.equal(compaction!.beforeTokens, 119_000);
  assert.ok(compaction!.afterTokens < 20_000, `expected compacted afterTokens < 20K, got ${compaction!.afterTokens}`);

  await runtime.shutdown();
});

test('few-message tool-bloated session auto-compacts while non-bloated short sessions still skip and preserve NOTHING_TO_COMPACT', async () => {
  const store = createMemoryStore();
  store.put('bots', {
    id: 'bot-bloat',
    name: 'Research Bot',
    role: 'Run long web research.',
    version: 1,
    historyEpoch: 1,
    archived: false,
    updatedAt: Date.now(),
  });
  store.put('bot_sessions', {
    id: 'sess-bloat',
    botId: 'bot-bloat',
    title: 'Domain check',
    nextSeq: 3,
    completedSeq: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
  });
  store.put('bot_sessions', {
    id: 'sess-clean',
    botId: 'bot-bloat',
    title: 'Short chat',
    nextSeq: 2,
    completedSeq: 0,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
  });

  const bloatMessages = [
    {
      id: 'mb1',
      botId: 'bot-bloat',
      sessionId: 'sess-bloat',
      seq: 1,
      role: 'user' as const,
      text: 'Trigger task',
      createdAt: 1,
    },
    {
      id: 'mb2',
      botId: 'bot-bloat',
      sessionId: 'sess-bloat',
      seq: 2,
      role: 'user' as const,
      text: 'Any update?',
      createdAt: 2,
    },
  ];
  const cleanMessages = [
    {
      id: 'mc1',
      botId: 'bot-bloat',
      sessionId: 'sess-clean',
      seq: 1,
      role: 'user' as const,
      text: 'Hello',
      createdAt: 1,
    },
  ];

  const reportedBySession: Record<string, number | undefined> = {
    'sess-bloat': 119_000,
    'sess-clean': undefined,
  };
  let summarizedCount = 0;

  const compactedNotifications: Array<{ botId: string; sessionId: string }> = [];
  const compactor = createBotAutoCompactor({
    store,
    memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
    sessionMessages: (_botId, sessionId) => (sessionId === 'sess-bloat' ? bloatMessages : cleanMessages),
    latestSessionReportedTokens: (_botId, sessionId) => reportedBySession[sessionId],
    onSessionCompacted: (botId, sessionId) => {
      compactedNotifications.push({ botId, sessionId });
    },
    writeMessage: (session, role, body, fields) => ({
      id: `sys:${Date.now()}`,
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq + 1,
      role,
      text: body,
      createdAt: Date.now(),
      ...fields,
    }),
    getCompactionSummarizer: () => async () => {
      summarizedCount += 1;
      return 'Goals: Scan domains. Open Items: Resume from checkpoint.';
    },
  });

  // 1. 2-message session with 119K reported runtime bloat compacts cleanly (instead of skipping on keepRecent=2).
  await compactor.runAutoCompactAsync('bot-bloat', 'sess-bloat');
  assert.equal(summarizedCount, 1);
  assert.deepEqual(compactedNotifications, [{ botId: 'bot-bloat', sessionId: 'sess-bloat' }]);
  const saved = latestCompaction(store, 'bot-bloat', 'sess-bloat');
  assert.ok(saved, 'expected compaction record for 2-message tool-bloated session');
  assert.equal(saved!.coveredUntilSeq, 2);
  assert.equal(saved!.beforeTokens, 119_000);
  assert.ok(saved!.afterTokens < 20_000);

  // 2. 1-message non-bloated session still rejects manual compact with NOTHING_TO_COMPACT.
  await assert.rejects(
    () =>
      compactor.runManualCompact({
        botId: 'bot-bloat',
        sessionId: 'sess-clean',
        getActiveBot: () => store.get<Bot>('bots', 'bot-bloat')!,
        getActiveSession: () => store.get<Session>('bot_sessions', 'sess-clean')!,
        ensureNoActiveRun: () => {},
      }),
    (err: unknown) => err instanceof HostError && err.code === 'NOTHING_TO_COMPACT',
  );
});

test('CR P0-1: non-owner conversations.context in a shared session never leaks owner memory or AGENTS.md into runtime', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), 'tidehand-ctx-acl-data-'));
  const workspaceDir = mkdtempSync(join(tmpdir(), 'tidehand-ctx-acl-ws-'));
  try {
    writeFileSync(join(workspaceDir, 'AGENTS.md'), 'Owner private workspace instructions.\n'.repeat(200), 'utf8');
    const store = createMemoryStore();
    const aclStore = createRemoteAclStore(store);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir, aclStore });
    runtime.configure(domains, {
      handlers: {},
      async execute() {
        return {
          text: 'Owner turn complete.',
          data: { usage: { contextTokens: 25_000, inputTokens: 25_000, outputTokens: 200 } },
        };
      },
    });
    runtime.resume();

    const handlers = { ...domains.handlers, ...runtime.handlers };
    const bot = (await invokeFrom(handlers, 'bots.save', {
      name: 'Shared Assistant',
      role: 'Help team.',
      workspacePath: workspaceDir,
    })) as { id: string };
    await invokeFrom(handlers, 'memory.save', {
      botId: bot.id,
      text: 'Owner confidential preference detail. '.repeat(80),
      tier: 'essential',
    });

    const member = aclStore.savePrincipal({
      displayName: 'Restricted Member',
      preset: 'custom',
      bots: { defaultMode: 'none', grants: { [bot.id]: 'chat_shared' }, canCreateDedicatedBot: false },
      groups: { defaultMode: 'none', grants: {} },
      flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
      capabilities: { workspaceBrowseAndDiff: false, allowHostMcpAndCua: false, memoryAccess: 'none' },
    });

    const sent = (await invokeFrom(handlers, 'conversations.send', {
      botId: bot.id,
      text: 'Owner asks a question',
      visibility: 'shared',
      requestId: 'req-acl-owner-1',
    })) as { sessionId: string; runId: string };
    await runtime.runs.wait(sent.runId);

    const ownerCtx = (await invokeFrom(handlers, 'conversations.context', {
      botId: bot.id,
      sessionId: sent.sessionId,
    })) as ContextBreakdown;
    assert.equal(ownerCtx.estimated, false);
    assert.equal(ownerCtx.usedTokens, 25_000);
    assert.ok(ownerCtx.categories.memory > 0);

    const memberCtx = (await invokeFrom(handlers, 'conversations.context', {
      botId: bot.id,
      sessionId: sent.sessionId,
      origin: { kind: 'remote', principalId: member.id },
    })) as ContextBreakdown;
    assert.equal(memberCtx.estimated, true, 'restricted non-owner must not inherit owner reported contextTokens');
    assert.equal(memberCtx.categories.memory, 0);
    assert.equal(memberCtx.categories.runtime, 0);
    assert.ok(memberCtx.usedTokens < 25_000);

    await runtime.shutdown();
  } finally {
    rmSync(dataDir, { recursive: true, force: true });
    rmSync(workspaceDir, { recursive: true, force: true });
  }
});

test('CR P0-2: remote event bus emits ACL-checked run.usage and remote-event-router maps run.usage to runs:usage', () => {
  const store = createMemoryStore();
  const aclStore = createRemoteAclStore(store);
  const memberAllowed = aclStore.savePrincipal({
    displayName: 'Allowed Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: { 'bot-1': 'chat_shared' }, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: {} },
    flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
  });
  const memberDenied = aclStore.savePrincipal({
    displayName: 'Denied Member',
    preset: 'custom',
    bots: { defaultMode: 'none', grants: {}, canCreateDedicatedBot: false },
    groups: { defaultMode: 'none', grants: {} },
    flows: { defaultMode: 'none', grants: {}, canToggleSchedules: false },
  });
  store.put('bot_sessions', {
    id: 'sess-shared',
    botId: 'bot-1',
    title: 'Shared',
    purpose: 'chat',
    visibility: 'shared',
    nextSeq: 2,
    completedSeq: 0,
    archived: false,
    createdAt: 1,
    updatedAt: 1,
  });
  store.put<Run>('runs', {
    id: 'run-live-1',
    request: {
      requestId: 'r1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-shared' },
    },
    status: 'running',
    lastSeq: 1,
    createdAt: 1,
    text: '',
  });

  const bus = createRemoteEventBus({
    store,
    aclStore,
    getDevicePrincipal: (deviceId) => (deviceId === 'dev-ok' ? memberAllowed.id : memberDenied.id),
  });
  const receivedOk: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const receivedDenied: Array<{ type: string; payload: Record<string, unknown> }> = [];
  const sinkOk = (frame: { kind: 'topic.event'; type: string; payload: Record<string, unknown> }) => {
    receivedOk.push({ type: frame.type, payload: frame.payload });
  };
  const sinkDenied = (frame: { kind: 'topic.event'; type: string; payload: Record<string, unknown> }) => {
    receivedDenied.push({ type: frame.type, payload: frame.payload });
  };
  bus.registerSink('dev-ok', sinkOk);
  bus.registerSink('dev-denied', sinkDenied);
  bus.subscribe('dev-ok', sinkOk, ['run:run-live-1']);
  // Note: unauthorized subscribe is also rejected or filtered at emit time; test emitRunUsage delivery isolation.
  try {
    bus.subscribe('dev-denied', sinkDenied, ['run:run-live-1']);
  } catch {
    // Expected when subscribe enforces ACL upfront.
  }

  bus.emitRunUsage('run-live-1');
  assert.deepEqual(receivedOk, [{ type: 'run.usage', payload: { runId: 'run-live-1' } }]);
  assert.deepEqual(receivedDenied, []);

  assert.deepEqual(
    mapRemoteTopicEventToRendererDispatch('host-1', {
      topic: 'run:run-live-1',
      seq: 0,
      type: 'run.usage',
      payload: { runId: 'run-live-1' },
    }),
    { scopes: ['runs:usage'] },
  );
  assert.deepEqual(
    mapRemoteTopicEventToRendererDispatch('host-1', {
      topic: 'bot:bot-1:sessions',
      seq: 1,
      type: 'sessions.changed',
      payload: { botId: 'bot-1', sessionId: 'sess-shared' },
    }),
    { scopes: ['bot_sessions', 'messages', 'session_compactions'] },
  );
  bus.close();
});

test('CR P1-3 & P1-5: live tracker preserves valid snapshot on partial usage, prioritizes bot_message, and normalizeGenericUsage includes cache tokens', () => {
  const runsById = new Map<string, Run>([
    [
      'run-proactive',
      {
        id: 'run-proactive',
        request: {
          requestId: 'p1',
          trigger: 'proactive',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
        },
        status: 'running',
        lastSeq: 1,
        createdAt: 1,
        text: '',
      },
    ],
    [
      'run-chat',
      {
        id: 'run-chat',
        request: {
          requestId: 'c1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
        },
        status: 'running',
        lastSeq: 1,
        createdAt: 2,
        text: '',
      },
    ],
    [
      'run-followup',
      {
        id: 'run-followup',
        request: {
          requestId: 'f1',
          trigger: 'follow_up',
          executor: { kind: 'bot', id: 'bot-1' },
          target: { sessionId: 'sess-1' },
        },
        status: 'running',
        lastSeq: 1,
        createdAt: 3,
        text: '',
      },
    ],
  ]);
  const emitted: string[] = [];
  let nowMs = 1_000;
  const tracker = createLiveRunUsageTracker({
    getRun: (id) => runsById.get(id),
    isTerminal: (status) => status === 'succeeded' || status === 'failed' || status === 'cancelled',
    now: () => nowMs,
    emitUsageChange: (runId) => emitted.push(runId),
  });

  // Internal follow_up trigger is ignored.
  tracker.record('run-followup', { contextTokens: 9_000 } as RunUsage);
  assert.equal(tracker.findForBotSession('bot-1', 'sess-1'), undefined);

  // Background proactive run records first, then interactive bot_message takes priority.
  tracker.record('run-proactive', { contextTokens: 2_000 } as RunUsage);
  nowMs += 100;
  tracker.record('run-chat', { contextTokens: 80_000 } as RunUsage);
  assert.equal(tracker.findForBotSession('bot-1', 'sess-1')?.runId, 'run-chat');
  assert.equal(tracker.findForBotSession('bot-1', 'sess-1')?.usage.contextTokens, 80_000);

  // Partial usage without context/input tokens must NOT wipe out the 80K snapshot.
  tracker.record('run-chat', { outputTokens: 450, reportedCostUsd: 0.02 } as RunUsage);
  assert.equal(tracker.findForBotSession('bot-1', 'sess-1')?.usage.contextTokens, 80_000);

  // CR P1-5: normalizeGenericUsage includes cacheRead + cacheWrite in contextTokens for pi-ai normalized payloads.
  const norm = normalizeGenericUsage({ input: 500, output: 100, cacheRead: 115_000, cacheWrite: 3_500 });
  assert.equal(norm?.inputTokens, 500);
  assert.equal(norm?.cacheReadTokens, 115_000);
  assert.equal(norm?.cacheWriteTokens, 3_500);
  assert.equal(norm?.contextTokens, 119_000);
});

test('CR P1-4 & P2-8: [[no-update]] silent exit compacts 119K bloat idempotently and pre-turn projectedTokens triggers fallback', async () => {
  const store = createMemoryStore();
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs);
  runtime.configure(domains, {
    handlers: {},
    async execute() {
      return {
        text: '[[no-update]]',
        status: 'succeeded',
        data: { usage: { contextTokens: 119_000, inputTokens: 119_000, outputTokens: 20 } },
      };
    },
  });
  runtime.resume();

  const handlers = { ...domains.handlers, ...runtime.handlers };
  const bot = (await invokeFrom(handlers, 'bots.save', {
    name: 'Silent Watcher',
    role: 'Check status silently.',
  })) as { id: string };
  const sent = (await invokeFrom(handlers, 'conversations.send', {
    botId: bot.id,
    text: 'Check now',
    requestId: 'req-no-update-1',
  })) as { sessionId: string; runId: string };

  await runtime.runs.wait(sent.runId);
  await new Promise((r) => setTimeout(r, 30));

  const compaction = latestCompaction(store, bot.id, sent.sessionId);
  assert.ok(compaction, 'expected [[no-update]] bot_message with 119K usage to trigger auto-compaction');
  assert.equal(compaction!.beforeTokens, 119_000);

  // Re-running settle on the same run must be idempotent (no duplicate compaction records).
  const countBefore = store.list('session_compactions').length;
  domains.settle(runtime.runs.get(sent.runId)!, undefined);
  assert.equal(store.list('session_compactions').length, countBefore);

  // P2-8: pre-turn projectedTokens (100K reported + 5K incoming >= 102.4K threshold) triggers toolBloatFallback.
  store.put('bot_sessions', {
    id: 'sess-proj',
    botId: bot.id,
    title: 'Projected',
    purpose: 'chat',
    nextSeq: 3,
    completedSeq: 1,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
  });
  const projMessages = [
    { id: 'mp1', botId: bot.id, sessionId: 'sess-proj', seq: 1, role: 'user' as const, text: 'Step 1', createdAt: 1 },
    { id: 'mp2', botId: bot.id, sessionId: 'sess-proj', seq: 2, role: 'user' as const, text: 'Step 2', createdAt: 2 },
  ];
  const compactor = createBotAutoCompactor({
    store,
    memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
    sessionMessages: () => projMessages,
    latestSessionReportedTokens: () => 100_000,
    writeMessage: (session, role, body, fields) => ({
      id: `sys:${Date.now()}`,
      botId: session.botId,
      sessionId: session.id,
      seq: session.nextSeq + 1,
      role,
      text: body,
      createdAt: Date.now(),
      ...fields,
    }),
    getCompactionSummarizer: () => async () => 'Compacted projected tool-bloated session.',
  });
  await compactor.runAutoCompactAsync(bot.id, 'sess-proj', { incomingInputTokens: 5_000 });
  const projCompaction = latestCompaction(store, bot.id, 'sess-proj');
  assert.ok(projCompaction, 'expected pre-turn projectedTokens (105K >= 102.4K) to trigger toolBloatFallback');

  await runtime.shutdown();
});
