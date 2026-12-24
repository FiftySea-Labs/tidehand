import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { hasVisibleRunActivity, shouldShowStreamingWait } from '@tidehand/composer-kit';
import { formatHostError, formatToolPreparingLabel } from '@tidehand/i18n';
import { HostError, type Execution, type Item, type Run, type Store } from '../../shared/host';
import { computeHarnessSessionKey } from '../context/session-keys';
import { mapLocalRuntimeRunEvent } from '../core/host/local-run-event';
import { reconcileSessionRecoveryHintOnSettle } from '../domains/bots/recovery-hint';
import { createBotRunLifecycle } from '../domains/bots/run-lifecycle';
import type { Bot, Message, Session } from '../domains/bots/types';
import { projectRunDetail, projectRunSummary } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { ChildProcesses } from './process';
import { createClaude } from './claude';
import { buildClaudePostCompactContext, CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE } from './claude-native-client';
import { dispatch } from './dispatch';
import { TABLE } from './routes';
import { isPeriodicRunDominated, RunawayRepetitionWatch } from './runaway-repetition';
import { extractToolTargetPath, ToolPreparingTracker } from './tool-preparing-tracker';
import {
  isClaudeCompactionThrashingMessage,
  isContextOverflowErrorMessage,
  RunError,
  type Kind,
  type OwnedSession,
  type Runtime,
  type Secrets,
} from './types';

function createMemoryStore(): Store {
  const tables = new Map<string, Map<string, Item>>();
  const table = (name: string) => {
    let map = tables.get(name);
    if (!map) {
      map = new Map();
      tables.set(name, map);
    }
    return map;
  };
  return {
    get: <T extends Item>(name: string, id: string) => table(name).get(id) as T | undefined,
    list: <T extends Item>(name: string) => [...table(name).values()] as T[],
    put: <T extends Item>(name: string, item: T) => {
      table(name).set(item.id, item);
      return item;
    },
    remove: (name: string, id: string) => table(name).delete(id),
    transaction: <T>(fn: () => T) => fn(),
  };
}

// ---------------------------------------------------------------------------
// Pillar 1: Pi Runaway Repetition Loop Breaker & Next-Turn Recovery Hint
// ---------------------------------------------------------------------------

test('RunawayRepetitionWatch detects exact periodic repetition runs past 16,000 chars', () => {
  const watch = new RunawayRepetitionWatch();
  const unit = 'Calling tool write_file({"path":"report.md","content":"retry"})\n';
  let tripped = false;
  let fed = 0;
  for (let i = 0; i < 400; i += 1) {
    fed += unit.length;
    if (watch.feed(unit)) {
      tripped = true;
      break;
    }
  }
  assert.equal(tripped, true, 'Expected periodic exact repetition to trip watch');
  assert.ok(fed >= 16_000, 'Must not trip before 16,000 characters');
});

test('RunawayRepetitionWatch detects periodic loop starting after a valid preamble', () => {
  const watch = new RunawayRepetitionWatch();
  const preamble = Array.from({ length: 120 }, (_, i) => `Section ${i}: unique analysis line #${i * 17}.\n`).join('');
  assert.equal(watch.feed(preamble), false);
  const repeatedLine = 'Let me check that file again right now to be completely sure.\n';
  let tripped = false;
  for (let i = 0; i < 450; i += 1) {
    if (watch.feed(repeatedLine)) {
      tripped = true;
      break;
    }
  }
  assert.equal(tripped, true);
});

test('RunawayRepetitionWatch does NOT false-positive on long streamed JSON arrays, YAML lists, or Markdown tables', () => {
  // 1. Adversarial pretty-printed JSON list with shared field values (> 36,000 chars streamed in small chunks)
  const jsonRecords = Array.from({ length: 180 }, (_, idx) =>
    JSON.stringify(
      {
        id: `svc-${String(idx).padStart(4, '0')}`,
        namespace: 'production-us-east-1-primary',
        environment: 'production',
        ownerTeam: 'platform-infrastructure-reliability',
        status: 'healthy',
        port: 8080 + (idx % 50),
      },
      null,
      2,
    ),
  );
  const jsonText = `[\n${jsonRecords.join(',\n')}\n]`;
  assert.ok(jsonText.length > 32_000);
  const jsonWatch = new RunawayRepetitionWatch();
  for (let i = 0; i < jsonText.length; i += 128) {
    assert.equal(jsonWatch.feed(jsonText.slice(i, i + 128)), false, 'JSON list must not false-positive');
  }
  assert.equal(isPeriodicRunDominated(jsonText.slice(-64_000)), false);

  // 2. Adversarial YAML list whose records share one very long identical line (> 32,000 chars)
  const yamlText = Array.from(
    { length: 220 },
    (_, idx) =>
      `- name: worker-deployment-${idx}\n  image: registry.internal.example.com/platform/runtime/service-container:v2026.12.23-sha256-abcdef1234567890\n  replicas: ${(idx % 7) + 1}\n`,
  ).join('');
  assert.ok(yamlText.length > 32_000);
  const yamlWatch = new RunawayRepetitionWatch();
  for (let i = 0; i < yamlText.length; i += 96) {
    assert.equal(yamlWatch.feed(yamlText.slice(i, i + 96)), false, 'YAML list must not false-positive');
  }

  // 3. Adversarial Markdown table with distinct rows (> 32,000 chars)
  const tableHeader = '| ID | Service | Region | Latency (ms) | Owner | Status |\n|---|---|---|---|---|---|\n';
  const tableRows = Array.from(
    { length: 500 },
    (_, idx) =>
      `| row-${idx} | api-gateway-${idx % 40} | us-west-${(idx % 3) + 1} | ${12 + (idx % 90)} | team-${idx % 12} | Operational |\n`,
  ).join('');
  const tableText = tableHeader + tableRows;
  assert.ok(tableText.length > 32_000);
  const tableWatch = new RunawayRepetitionWatch();
  for (let i = 0; i < tableText.length; i += 120) {
    assert.equal(tableWatch.feed(tableText.slice(i, i + 120)), false, 'Markdown table must not false-positive');
  }
});

test('formatHostError localizes MODEL_REPETITION_LOOP_DETECTED and EXECUTION_UNKNOWN wrapper in en and zh-CN', () => {
  const en = formatHostError('MODEL_REPETITION_LOOP_DETECTED', 'en');
  const zh = formatHostError('MODEL_REPETITION_LOOP_DETECTED', 'zh-CN');
  assert.match(en.message, /repeating the same text/i);
  assert.match(zh.message, /重复文本/);
  const wrappedEn = formatHostError('EXECUTION_UNKNOWN', 'en', { code: 'MODEL_REPETITION_LOOP_DETECTED' });
  const wrappedZh = formatHostError('EXECUTION_UNKNOWN', 'zh-CN', { reason: 'MODEL_REPETITION_LOOP_DETECTED' });
  assert.match(wrappedEn.message, /repeated the same text/i);
  assert.match(wrappedZh.message, /重复文本/);
});

test('bot run lifecycle records one-shot recovery hint after MODEL_REPETITION_LOOP_DETECTED and clears it next turn', async () => {
  const store = createMemoryStore();
  const bot: Bot = {
    id: 'bot-rep',
    version: 1,
    name: 'Helper',
    role: 'Assistant',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    historyEpoch: 1,
  };
  const session: Session = {
    id: 'sess-rep',
    version: 1,
    botId: bot.id,
    title: 'Test',
    purpose: 'chat',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    nextSeq: 1,
    completedSeq: 0,
  };
  store.put('bots', bot);
  store.put('bot_sessions', session);

  const lifecycle = createBotRunLifecycle({
    store,
    memory: () => ({ epoch: 1, items: [], searchableCount: 0 }),
    getActiveBot: () => bot,
    getSession: () => store.get<Session>('bot_sessions', session.id)!,
    sessionMessages: () => store.list<Message>('messages').filter((m) => m.sessionId === session.id),
    writeMessage: (sess, role, text, meta) => {
      const msg: Message = {
        id: meta?.id ?? `msg-${sess.nextSeq}`,
        botId: sess.botId,
        sessionId: sess.id,
        seq: sess.nextSeq,
        role,
        text,
        createdAt: Date.now(),
      };
      store.put('messages', msg);
      store.put('bot_sessions', { ...sess, nextSeq: sess.nextSeq + 1 });
      return msg;
    },
    autoCompactor: {
      beginTurn: () => {},
      awaitInFlight: async () => false,
      runAutoCompactAsync: async () => false,
      sessionIdle: () => {},
      recordWarmPrefixSnapshot: () => {},
    } as never,
    scheduleDigests: {
      listUnreadScheduleDigests: () => [],
      markScheduleDigestsConsumed: () => {},
    } as never,
  });

  const failedRun: Run = {
    id: 'run-rep-1',
    status: 'failed',
    lastSeq: 1,
    createdAt: 100,
    text: '',
    error: 'MODEL_REPETITION_LOOP_DETECTED',
    errorDetail: { reason: 'MODEL_REPETITION_LOOP_DETECTED' },
    request: {
      requestId: 'req-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'Summarize this' },
    },
  };
  lifecycle.settle(failedRun, undefined);

  const afterFail = store.get<Session>('bot_sessions', session.id)!;
  assert.equal(afterFail.pendingRecoveryHint?.code, 'MODEL_REPETITION_LOOP_DETECTED');

  const nextRun: Run = {
    id: 'run-rep-2',
    status: 'preparing',
    lastSeq: 0,
    createdAt: 200,
    text: '',
    request: {
      requestId: 'req-2',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      input: { text: 'Try again cleanly' },
    },
  };
  const prepared = await lifecycle.prepare(nextRun);
  const userPrompt = prepared.messages[prepared.messages.length - 1]!.content;
  assert.match(userPrompt, /stopped your previous turn automatically because it repeated the same text/i);

  lifecycle.settle({ ...nextRun, status: 'succeeded', text: 'Done cleanly.' }, prepared);
  const afterRecovery = store.get<Session>('bot_sessions', session.id)!;
  assert.equal(afterRecovery.pendingRecoveryHint, undefined);
});

// ---------------------------------------------------------------------------
// Pillar 2: Live Streaming tool_preparing Activity Progress
// ---------------------------------------------------------------------------

test('ToolPreparingTracker suppresses fast calls (<1s), emits after delay with extracted filename, and clears cleanly', async () => {
  const events: Array<{ active: boolean; toolName?: string; targetPath?: string }> = [];
  const activities: string[] = [];
  let fakeNow = 10_000;
  const tracker = new ToolPreparingTracker({
    delayMs: 30,
    activityThrottleMs: 1_000,
    now: () => fakeNow,
    onEmit: (state) => events.push(state),
    onActivity: (src) => activities.push(src),
  });

  // 1. Fast call cleared before delay produces zero preparing events.
  tracker.start('read_file');
  tracker.clear();
  await new Promise((r) => setTimeout(r, 45));
  assert.equal(events.length, 0);

  // 2. Slow file write exceeds delay, emits preparing, updates when path arrives, and clears on start.
  fakeNow += 2_000;
  tracker.start('mcp__tidehand__write_file');
  tracker.delta('{"content":"# Report","pa');
  await new Promise((r) => setTimeout(r, 50));
  assert.equal(events.length, 1);
  assert.deepEqual(events[0], { active: true, toolName: 'write_file' });

  fakeNow += 2_000;
  tracker.delta('th":"docs/quarterly/report.md"}');
  assert.equal(events.length, 2);
  assert.deepEqual(events[1], { active: true, toolName: 'write_file', targetPath: 'report.md' });
  assert.ok(activities.includes('tool_preparing_delta'));

  tracker.clear();
  assert.equal(events.length, 3);
  assert.deepEqual(events[2], { active: false });
  tracker.dispose();
});

test('extractToolTargetPath, formatToolPreparingLabel, local run event mapping, and live indicator mutual exclusion', () => {
  assert.equal(extractToolTargetPath('{"file_path":"/Users/a/src/app.ts"}'), 'app.ts');
  assert.equal(extractToolTargetPath('{"path":"unterminated'), undefined);

  assert.equal(
    formatToolPreparingLabel({ toolName: 'write_file', targetPath: 'report.md' }, 'en'),
    'Writing report.md…',
  );
  assert.equal(
    formatToolPreparingLabel({ toolName: 'write_file', targetPath: 'report.md' }, 'zh-CN'),
    '正在编写 report.md…',
  );
  assert.equal(formatToolPreparingLabel({ toolName: 'edit_file', targetPath: 'main.ts' }, 'en'), 'Editing main.ts…');
  assert.equal(formatToolPreparingLabel({ toolName: 'docs_read_docx' }, 'zh-CN'), '正在准备文档…');

  const mapped = mapLocalRuntimeRunEvent(
    {
      runId: 'run-1',
      seq: 3,
      type: 'tool_preparing',
      payload: { active: true, toolName: 'write_file', targetPath: 'notes.md' },
    },
    {
      id: 'run-1',
      status: 'running',
      lastSeq: 3,
      createdAt: 1,
      text: '',
      request: {
        requestId: 'r1',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'b1' },
        target: { sessionId: 's1' },
        input: {},
      },
    },
  );
  assert.equal(mapped?.type, 'run.toolPreparing');
  assert.equal(mapped?.payload.targetPath, 'notes.md');

  assert.equal(hasVisibleRunActivity({ toolPreparing: { active: true } }), true);
  assert.equal(
    shouldShowStreamingWait({
      streaming: true,
      runStatus: 'running',
      hasVisibleBodyText: false,
      toolPreparing: { active: true },
    }),
    false,
  );
});

test('runs runtime keeps toolPreparing strictly in-memory, hydrates runs.list/runs.get while running, never writes to SQLite, and clears on delta/reasoning/step/active:false/settle', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-tool-preparing-runtime-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const db = store.db;
    assert.ok(db, 'openWorkspace must expose sqlite db');
    const readRawRunJson = (runId: string): Record<string, unknown> | undefined => {
      const row = db.prepare("SELECT body FROM records WHERE scope = 'runs' AND id = ?").get(runId) as
        | { body: string }
        | undefined;
      return row ? (JSON.parse(row.body) as Record<string, unknown>) : undefined;
    };
    const countPersistedToolPreparingEvents = (runId: string): number => {
      const row = db
        .prepare("SELECT COUNT(*) as cnt FROM run_events WHERE run_id = ? AND type = 'tool_preparing'")
        .get(runId) as { cnt: number };
      return row.cnt;
    };

    const domains: import('../../shared/host').Domains = {
      handlers: {},
      prepare: () => ({
        messages: [{ role: 'user', content: 'Write review note' }],
        sessionMode: 'new_ephemeral',
      }),
      settle: () => undefined,
      callTool: async () => ({ ok: true }),
      ensureSession: () => 'sess-prep',
    };

    let inspectedMidRun = false;
    const models: import('../../shared/host').Models = {
      handlers: {},
      execute: async (execution) => {
        const runId = execution.run.id;
        const attId = execution.attempt({ model: 'test' });
        execution.phase(attId, 'send_intent');
        execution.phase(attId, 'accepted');

        // 1. Emit active toolPreparing while status === 'running'.
        execution.reportToolPreparing?.({
          active: true,
          toolName: 'write_file',
          targetPath: '02-复盘笔记.md',
        });

        assert.deepEqual(runtime.getActiveToolPreparing(runId), {
          active: true,
          toolName: 'write_file',
          targetPath: '02-复盘笔记.md',
        });
        assert.deepEqual(runtime.runs.getActiveToolPreparing?.(runId), {
          active: true,
          toolName: 'write_file',
          targetPath: '02-复盘笔记.md',
        });

        // Joining clients hydrating via runs.list or runs.get receive active toolPreparing.
        const listed = runtime.handlers['runs.list']!({ botId: 'bot-prep', limit: 10 }) as Run[];
        const listedRun = listed.find((r) => r.id === runId);
        assert.deepEqual(listedRun?.toolPreparing, {
          active: true,
          toolName: 'write_file',
          targetPath: '02-复盘笔记.md',
        });
        const fetchedRun = runtime.handlers['runs.get']!({ runId }) as Run;
        assert.deepEqual(fetchedRun.toolPreparing, {
          active: true,
          toolName: 'write_file',
          targetPath: '02-复盘笔记.md',
        });

        // Strictly in-memory: NEVER persisted to SQLite records or run_events.
        assert.equal(readRawRunJson(runId)?.toolPreparing, undefined);
        assert.equal(countPersistedToolPreparingEvents(runId), 0);

        // 2. Delta clears active toolPreparing immediately.
        execution.delta('Drafting...');
        assert.equal(runtime.getActiveToolPreparing(runId), undefined);
        assert.equal((runtime.handlers['runs.get']!({ runId }) as Run).toolPreparing, undefined);

        // 3. Reasoning delta clears active toolPreparing immediately.
        execution.reportToolPreparing?.({ active: true, toolName: 'edit_file', targetPath: 'notes.md' });
        assert.equal(runtime.getActiveToolPreparing(runId)?.active, true);
        execution.reasoningDelta?.('Checking outline...');
        assert.equal(runtime.getActiveToolPreparing(runId), undefined);

        // 4. Step start clears active toolPreparing immediately.
        execution.reportToolPreparing?.({ active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' });
        assert.equal(runtime.getActiveToolPreparing(runId)?.active, true);
        execution.recordStep?.({
          id: 'step-write',
          kind: 'tool',
          name: 'write_file',
          label: 'write_file',
          status: 'running',
          startedAt: Date.now(),
        });
        assert.equal(runtime.getActiveToolPreparing(runId), undefined);

        // 5. Explicit active: false clears active toolPreparing immediately.
        execution.reportToolPreparing?.({ active: true, toolName: 'write_file', targetPath: 'a.md' });
        assert.equal(runtime.getActiveToolPreparing(runId)?.active, true);
        execution.reportToolPreparing?.({ active: false });
        assert.equal(runtime.getActiveToolPreparing(runId), undefined);

        // 6. Leave active toolPreparing right before settle to verify settlement clears it.
        execution.reportToolPreparing?.({ active: true, toolName: 'write_file', targetPath: 'final.md' });
        assert.equal(runtime.getActiveToolPreparing(runId)?.active, true);
        inspectedMidRun = true;
        execution.phase(attId, 'terminal');
        return { text: 'Saved 02-复盘笔记.md.' };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();
    const started = runtime.runs.start({
      requestId: 'req-tool-preparing-hydration-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-prep' },
      target: { sessionId: 'sess-prep' },
      input: { text: 'Write review note' },
    });

    const settled = await runtime.runs.wait(started.id);
    assert.equal(inspectedMidRun, true);
    assert.equal(settled.status, 'succeeded');
    assert.equal(runtime.getActiveToolPreparing(started.id), undefined);
    assert.equal((runtime.handlers['runs.get']!({ runId: started.id }) as Run).toolPreparing, undefined);
    const listedAfter = runtime.handlers['runs.list']!({ botId: 'bot-prep', limit: 10 }) as Run[];
    assert.equal(listedAfter.find((r) => r.id === started.id)?.toolPreparing, undefined);
    assert.equal(readRawRunJson(started.id)?.toolPreparing, undefined);
    assert.equal(countPersistedToolPreparingEvents(started.id), 0);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('projectRunSummary and projectRunDetail project active toolPreparing strictly for running runs and strip it otherwise', () => {
  const baseRun: Run = {
    id: 'run-proj-prep',
    status: 'running',
    lastSeq: 5,
    createdAt: 1000,
    text: '',
    toolPreparing: { active: true, toolName: 'write_file', targetPath: '02-复盘笔记.md' },
    request: {
      requestId: 'req-proj-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      input: { text: 'hi' },
    },
  };

  const runningSummary = projectRunSummary(baseRun) as Record<string, unknown>;
  assert.deepEqual(runningSummary.toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: '02-复盘笔记.md',
  });
  const runningDetail = projectRunDetail(baseRun) as Record<string, unknown>;
  assert.deepEqual(runningDetail.toolPreparing, {
    active: true,
    toolName: 'write_file',
    targetPath: '02-复盘笔记.md',
  });

  // Settled and non-running statuses MUST strip toolPreparing.
  for (const status of ['succeeded', 'failed', 'cancelled', 'interrupted', 'queued', 'waiting_approval'] as const) {
    const summary = projectRunSummary({ ...baseRun, status }) as Record<string, unknown>;
    assert.equal(summary.toolPreparing, undefined, `projectRunSummary must strip toolPreparing for status=${status}`);
    const detail = projectRunDetail({ ...baseRun, status }) as Record<string, unknown>;
    assert.equal(detail.toolPreparing, undefined, `projectRunDetail must strip toolPreparing for status=${status}`);
  }

  // Inactive toolPreparing MUST be stripped even on running runs.
  const inactiveSummary = projectRunSummary({
    ...baseRun,
    toolPreparing: { active: false, toolName: 'write_file' },
  }) as Record<string, unknown>;
  assert.equal(inactiveSummary.toolPreparing, undefined);
});

// ---------------------------------------------------------------------------
// Pillar 3: Claude Compaction Thrashing Recovery & Post-Compaction Skill Reload
// ---------------------------------------------------------------------------

test('isClaudeCompactionThrashingMessage classifies Autocompact thrashing as context_too_long and formats localized copy', () => {
  assert.equal(isClaudeCompactionThrashingMessage('Autocompact is thrashing after 3 compactions'), true);
  assert.equal(isContextOverflowErrorMessage('Autocompact is thrashing after 3 compactions'), true);
  assert.equal(isClaudeCompactionThrashingMessage('Normal tool error'), false);

  const en = formatHostError('MODEL_CONTEXT_OVERFLOW', 'en', { reason: 'CLAUDE_COMPACTION_THRASHING' });
  const zh = formatHostError('MODEL_CONTEXT_OVERFLOW', 'zh-CN', { reason: 'CLAUDE_COMPACTION_THRASHING' });
  assert.match(en.message, /repeated context compactions/i);
  assert.match(zh.message, /反复压缩上下文/);
});

test('dispatch drops thrashing Claude native CLI session handle so next turn starts fresh', async () => {
  const store = createMemoryStore();
  store.put(TABLE.connection, {
    id: 'conn-claude',
    version: 1,
    name: 'Claude Local',
    kind: 'claude',
    enabled: true,
    identityEpoch: 1,
    authMode: 'local',
    configStatus: 'passed',
    catalogStatus: 'passed',
    authStatus: 'passed',
  });
  store.put(TABLE.model, {
    id: 'conn-claude:claude-sonnet-5',
    connectionId: 'conn-claude',
    identityEpoch: 1,
    modelId: 'claude-sonnet-5',
    modelKey: 'anthropic/claude-sonnet-5',
    name: 'Claude Sonnet 5',
    source: 'catalog',
    available: true,
    verified: true,
    tools: true,
    images: true,
    efforts: ['low', 'medium', 'high'],
    contextWindow: 200_000,
  });

  const sessionKey = computeHarnessSessionKey('bot-thrash', 'sess-thrash');
  store.put<OwnedSession>(TABLE.session, {
    id: sessionKey,
    connectionId: 'conn-claude',
    identityEpoch: 1,
    modelId: 'claude-sonnet-5',
    fingerprint: 'fp-1',
    handle: 'claude-stale-thrashing-handle',
  });

  const seenHandles: Array<string | undefined> = [];
  let attemptCount = 0;
  const claudeRuntime: Runtime = {
    tools: true,
    async run(input) {
      seenHandles.push(input.handle);
      attemptCount += 1;
      input.sent();
      input.accepted();
      if (attemptCount === 1) {
        throw new RunError('MODEL_CONTEXT_OVERFLOW', 'failed', false, {
          reason: 'CLAUDE_COMPACTION_THRASHING',
          causeCode: 'context_too_long',
          protocolMessage: 'Autocompact is thrashing',
        });
      }
      input.delta('Recovered in fresh session');
      return { text: 'Recovered in fresh session', handle: 'claude-fresh-handle' };
    },
  };

  const runtimes = {
    claude: claudeRuntime,
    pi: claudeRuntime,
    codex: claudeRuntime,
    acp: claudeRuntime,
    antigravity: claudeRuntime,
    opencode: claudeRuntime,
  } as unknown as Record<Kind, Runtime>;
  const secrets: Secrets = { get: async () => undefined, set: async () => {}, remove: async () => {} };

  const makeExecution = (runId: string): Execution => ({
    run: {
      id: runId,
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
      request: {
        requestId: runId,
        trigger: 'bot_message',
        executor: { kind: 'bot', id: 'bot-thrash' },
        target: { sessionId: 'sess-thrash' },
        input: { text: 'Continue' },
      },
    },
    prepared: {
      selection: { kind: 'direct', connectionId: 'conn-claude', modelId: 'claude-sonnet-5' },
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Continue' },
      ],
      tools: [],
      sessionMode: 'resume_owned',
      sessionRef: 'sess-thrash',
      contextFingerprint: 'fp-1',
    },
    signal: new AbortController().signal,
    attempt: () => `att-${runId}`,
    phase: () => {},
    delta: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  });

  await assert.rejects(
    () => dispatch(store, secrets, runtimes, makeExecution('run-1')),
    (err: unknown) => {
      assert.ok(err instanceof HostError);
      assert.equal(err.code, 'MODEL_CONTEXT_OVERFLOW');
      assert.equal(err.details?.reason, 'CLAUDE_COMPACTION_THRASHING');
      assert.equal(err.details?.causeCode, 'context_too_long');
      return true;
    },
  );
  // Persisted thrashing handle MUST be dropped immediately!
  assert.equal(store.get<OwnedSession>(TABLE.session, sessionKey), undefined);
  assert.equal(seenHandles[0], 'claude-stale-thrashing-handle');

  // Next turn starts cleanly with no stale handle and persists the fresh handle.
  const nextRes = await dispatch(store, secrets, runtimes, makeExecution('run-2'));
  assert.equal(nextRes.text, 'Recovered in fresh session');
  assert.equal(seenHandles[1], undefined);
  assert.equal(store.get<OwnedSession>(TABLE.session, sessionKey)?.handle, 'claude-fresh-handle');
});

test('Claude post-compaction context and PostToolUse Skill reload guard instruct fresh skill reads', () => {
  const ctx = buildClaudePostCompactContext({ systemPrompt: 'Follow repository guidelines.' });
  assert.ok(ctx);
  assert.match(ctx, /read_skill/i);
  assert.match(ctx, /\(Reload of/i);
  assert.match(CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE, /\(Reload of/);
  assert.match(CLAUDE_POST_COMPACT_SKILL_RELOAD_NOTE, /Skill tool/i);
});

test('P0-3: Claude runtime handles pre-aborted AbortController without TDZ ReferenceError or MODEL_STOP_UNCONFIRMED', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'tidehand-p01-claude-preabort-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const fakeClaude = join(base, 'fake-claude');
  writeFileSync(
    fakeClaude,
    `#!/usr/bin/env node
const { createInterface } = require('node:readline');
const rl = createInterface({ input: process.stdin });
rl.on('line', () => {});
`,
    'utf8',
  );
  chmodSync(fakeClaude, 0o755);

  const processes = new ChildProcesses();
  const runtime = createClaude(processes, join(base, 'profiles'));
  t.after(async () => {
    runtime.close?.();
    await processes.close();
  });

  const preAborted = new AbortController();
  preAborted.abort();

  await assert.rejects(
    () =>
      runtime.run({
        connection: {
          id: 'conn-preabort',
          version: 1,
          name: 'Claude PreAbort',
          kind: 'claude',
          enabled: true,
          identityEpoch: 1,
          authMode: 'api-key',
          executable: fakeClaude,
          configStatus: 'passed',
          catalogStatus: 'passed',
          authStatus: 'passed',
        },
        credentials: { apiKey: 'sk-ant-test' },
        modelId: 'claude-sonnet-5',
        messages: [{ role: 'user', content: 'Hello' }],
        tools: [],
        sessionMode: 'new_ephemeral',
        signal: preAborted.signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      }),
    (err: unknown) => {
      assert.ok(!(err instanceof ReferenceError), `Must not throw ReferenceError TDZ crash: ${String(err)}`);
      assert.ok(err instanceof HostError, `Expected HostError, got ${String(err)}`);
      assert.notEqual(err.code, 'MODEL_STOP_UNCONFIRMED');
      assert.equal(err.code, 'EXECUTION_CANCELLED');
      return true;
    },
  );
});

test('P1-2: reconcileSessionRecoveryHintOnSettle captures downgraded EXECUTION_UNKNOWN / interrupted repetition stops', () => {
  const store = createMemoryStore();
  const baseSession: Session = {
    id: 'sess-downgraded',
    version: 1,
    botId: 'bot-rep',
    title: 'Downgraded',
    purpose: 'chat',
    archived: false,
    createdAt: 1,
    updatedAt: 1,
    nextSeq: 1,
    completedSeq: 0,
  };
  store.put('bot_sessions', baseSession);

  const interruptedByCode: Run = {
    id: 'run-int-code',
    status: 'interrupted',
    lastSeq: 5,
    createdAt: 100,
    text: 'partial',
    error: 'EXECUTION_UNKNOWN',
    errorDetail: { code: 'MODEL_REPETITION_LOOP_DETECTED' },
    request: {
      requestId: 'req-int-1',
      trigger: 'bot_message',
      executor: { kind: 'bot', id: 'bot-rep' },
      target: { sessionId: baseSession.id },
      input: { text: 'Go' },
    },
  };
  const updated1 = reconcileSessionRecoveryHintOnSettle(store, baseSession, interruptedByCode);
  assert.equal(updated1.pendingRecoveryHint?.code, 'MODEL_REPETITION_LOOP_DETECTED');
  assert.equal(updated1.pendingRecoveryHint?.runId, 'run-int-code');

  const interruptedByCause: Run = {
    ...interruptedByCode,
    id: 'run-int-cause',
    errorDetail: { causeCode: 'MODEL_REPETITION_LOOP_DETECTED' },
  };
  const updated2 = reconcileSessionRecoveryHintOnSettle(store, baseSession, interruptedByCause);
  assert.equal(updated2.pendingRecoveryHint?.code, 'MODEL_REPETITION_LOOP_DETECTED');
  assert.equal(updated2.pendingRecoveryHint?.runId, 'run-int-cause');
});

test('P1-3: ToolPreparingTracker.dispose emits { active: false } when active and stays silent when never emitted', () => {
  const emitted: Array<{ active: boolean; toolName?: string }> = [];
  const tracker = new ToolPreparingTracker({
    delayMs: 0,
    onEmit: (state) => emitted.push(state),
  });
  tracker.start('write_file');
  assert.deepEqual(emitted, [{ active: true, toolName: 'write_file' }]);
  tracker.dispose();
  assert.deepEqual(emitted, [{ active: true, toolName: 'write_file' }, { active: false }]);

  // Never emitted -> dispose stays silent.
  const quietEmitted: Array<{ active: boolean }> = [];
  const quietTracker = new ToolPreparingTracker({
    delayMs: 5_000,
    onEmit: (state) => quietEmitted.push(state),
  });
  quietTracker.start('read_file');
  quietTracker.dispose();
  assert.deepEqual(quietEmitted, []);
});
