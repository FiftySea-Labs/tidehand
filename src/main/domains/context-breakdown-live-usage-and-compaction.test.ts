import assert from 'node:assert/strict';
import { test } from 'node:test';
import { HostError, type Data, type Execution, type Item, type RunUsage } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import type { WorkspaceStore } from '../storage/sqlite';
import { createDomains } from './index';
import { createBotAutoCompactor } from './bots/auto-compaction';
import type { Bot, Session } from './bots/types';
import { inspectSessionContext, latestCompaction, type ContextBreakdown } from './context';
import { applyRpcResultFilter } from '../remote/acl/result-filters';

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
  ) as { categories: { memory: number; runtime: number } };
  assert.equal(filtered.categories.memory, 0);
  assert.equal(filtered.categories.runtime, 39_000);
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

  const compactor = createBotAutoCompactor({
    store,
    memory: () => ({ items: [], essentialItems: [], searchableCount: 0, epoch: 1 }),
    sessionMessages: (_botId, sessionId) => (sessionId === 'sess-bloat' ? bloatMessages : cleanMessages),
    latestSessionReportedTokens: (_botId, sessionId) => reportedBySession[sessionId],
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
