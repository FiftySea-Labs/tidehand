import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { Execution, Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { assembleBotSystemContext } from '../context/assemblers';
import { evaluateRunCapabilities } from '../capabilities/evaluate-run';
import { AcpUpdateTranslator } from '../models/acp/translator';
import { collectExposedPresentationToolNames, isPresentationUiToolName } from '../policy/rich-output-prompt';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createDomains } from './index';
import { executeScheduleTool } from './schedule-tools';
import type { ScheduleRuleRecord } from './schedule-tool-helpers';
import { settleProactiveRun } from './proactive/settlement';

function makeScheduleTestRun(overrides: Partial<Run> & { requestOverrides?: Partial<Run['request']> } = {}): Run {
  const { requestOverrides, ...rest } = overrides;
  const now = Date.now();
  return {
    id: 'run-sched-1',
    status: 'succeeded',
    createdAt: now - 5_000,
    startedAt: now - 4_500,
    endedAt: now,
    lastSeq: 1,
    text: '',
    request: {
      requestId: 'schedule:sched-1:1000',
      trigger: 'schedule',
      executor: { kind: 'bot', id: 'bot-1' },
      target: { sessionId: 'sess-1' },
      origin: {
        scheduleId: 'sched-1',
        sourceLabel: 'Daily Domain Scan',
      },
      input: {
        instruction: 'Scan expiring domains',
        silentByDefault: true,
      },
      ...requestOverrides,
    },
    ...rest,
  };
}

test('settleProactiveRun delivers substantive scheduled BOT reports/cards/attachments even with silentByDefault: true, while keeping explicit silence and empty runs quiet', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-silent-'));
  const store = openWorkspace(dir);
  try {
    const audits: Array<{ outcome: string; reason?: string; runId?: string }> = [];
    const deps = {
      store,
      nowFn: () => Date.UTC(2026, 11, 10, 1, 8, 0), // 09:08 Asia/Shanghai (outside default quiet hours)
      proactiveConfigsTable: STORE_TABLES.proactive_configs,
      getConfig: () => ({
        id: 'bot-1',
        version: 1,
        botId: 'bot-1',
        enabled: false,
        cadence: 'twice_daily' as const,
        checklistItems: [],
        dailyNotificationCap: 5,
        dailyTokenBudget: 200_000,
        updatedAt: Date.now(),
      }),
      effectiveQuietHours: () => ({
        enabled: false,
        start: '23:00',
        end: '08:00',
        timeZone: 'Asia/Shanghai',
        allowUrgent: true,
      }),
      ensurePrimaryChatSession: () => ({
        id: 'sess-1',
        version: 1,
        botId: 'bot-1',
        title: 'Daily Domain Scan',
        purpose: 'chat' as const,
        archived: false,
        nextSeq: 1,
        completedSeq: 0,
        createdAt: 1,
        updatedAt: 1,
      }),
      computeNextWake: () => undefined,
      recordAudit: (entry: { outcome: string; reason?: string; runId?: string }) => {
        audits.push({ outcome: entry.outcome, reason: entry.reason, runId: entry.runId });
      },
      consumeStagedFeedback: () => undefined,
      consumeStagedBriefingQueue: () => undefined,
      deferToBriefing: () => {},
    };

    // 1. Substantive Markdown prose on silentByDefault schedule -> delivered (not suppressed).
    const proseRes = settleProactiveRun(
      deps,
      makeScheduleTestRun({ id: 'run-prose', text: '# Daily Domain Scan\nFound 6 candidates.' }),
    );
    assert.notEqual(proseRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-prose');
    assert.equal(audits.at(-1)?.outcome, 'emitted');

    // 2. Card-only uiBlocks (empty text) on silentByDefault schedule -> delivered.
    const cardRes = settleProactiveRun(
      deps,
      makeScheduleTestRun({
        id: 'run-card',
        text: '',
        uiBlocks: [{ id: 'a2ui:1', kind: 'a2ui', surfaceId: 's1', messages: [] }],
      }),
    );
    assert.notEqual(cardRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-card');
    assert.equal(audits.at(-1)?.outcome, 'emitted');

    // 3. Deliverable attachment only (empty text, no uiBlocks) on silentByDefault schedule -> delivered.
    const attRes = settleProactiveRun(deps, makeScheduleTestRun({ id: 'run-att', text: '' }), {
      hasDeliverableAttachments: true,
    });
    assert.notEqual(attRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-att');
    assert.equal(audits.at(-1)?.outcome, 'emitted');

    // 4. Empty output (no prose, no uiBlocks, no attachments) on silentByDefault schedule -> suppressed quietly.
    const emptyRes = settleProactiveRun(deps, makeScheduleTestRun({ id: 'run-empty', text: '   ' }));
    assert.equal(emptyRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-empty');
    assert.equal(audits.at(-1)?.outcome, 'silent');

    // 5. Explicit noUpdate (from schedule_report_no_update / proactive_stay_silent / [[no-update]]) -> ALWAYS suppressed.
    const explicitSilentRes = settleProactiveRun(
      deps,
      makeScheduleTestRun({
        id: 'run-explicit-silent',
        text: 'Nothing changed today.',
        result: { noUpdate: true, noUpdateReason: 'All watched domains unchanged' },
      }),
    );
    assert.equal(explicitSilentRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-explicit-silent');
    assert.equal(audits.at(-1)?.outcome, 'silent');
    assert.equal(audits.at(-1)?.reason, 'All watched domains unchanged');

    // 6. Heartbeat & Watcher with silentByDefault: true and plain prose (no proactive_emit_feedback) -> STILL suppressed.
    const heartbeatRes = settleProactiveRun(
      deps,
      makeScheduleTestRun({
        id: 'run-heartbeat',
        text: 'Routine internal reflection prose.',
        requestOverrides: {
          trigger: 'proactive',
          origin: { kind: 'heartbeat', sourceLabel: 'Initiative' },
          input: { instruction: 'Check focus items', silentByDefault: true },
        },
      }),
    );
    assert.equal(heartbeatRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-heartbeat');
    assert.equal(audits.at(-1)?.outcome, 'silent');

    const watcherRes = settleProactiveRun(
      deps,
      makeScheduleTestRun({
        id: 'run-watcher',
        text: 'File changed but nothing urgent.',
        requestOverrides: {
          trigger: 'proactive',
          origin: { kind: 'watcher', watcherId: 'w-1', sourceLabel: 'Watcher' },
          input: { instruction: 'Inspect file change', silentByDefault: true },
        },
      }),
    );
    assert.equal(watcherRes.suppressChatMessage, true);
    assert.equal(audits.at(-1)?.runId, 'run-watcher');
    assert.equal(audits.at(-1)?.outcome, 'silent');
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('end-to-end BOT scheduled run with silentByDefault: true delivers substantive report + card, while explicit schedule_report_no_update stays quiet', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-e2e-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
    const bot = domains.handlers['bots.save']({
      name: 'Expiring Domains',
      role: 'Scan expiring domains',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const session = domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Daily Domain Scan',
    }) as { id: string };
    store.put(STORE_TABLES.schedules, {
      id: 'rule-1',
      version: 1,
      owner: { kind: 'bot', id: bot.id },
      name: '每日到期域名扫描',
      mode: 'bot',
      targetId: bot.id,
      sessionId: session.id,
      instruction: 'Scan expiring domains',
      enabled: true,
      silentByDefault: true,
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
    });

    let nextMode: 'report_with_card' | 'explicit_no_update' | 'bare_marker' = 'report_with_card';
    const fullReport = `# 每日到期域名扫描\n\n${'候选域名详情 '.repeat(700)}（共 6 个候选）`;
    assert.ok(fullReport.length > 4_000, 'report exceeds MAX_STEP_NOTE_CHARS to prove zero truncation');

    const models: Models = {
      handlers: {},
      execute: async (execution) => {
        const attId = execution.attempt({ model: 'test-model' });
        if (nextMode === 'report_with_card') {
          execution.delta('先抓取今日掉落清单。');
          await execution.callTool(attId, 'tc-work', 'list_files', {});
          execution.delta(fullReport);
          await execution.callTool(attId, 'tc-card', 'render_interactive_card', {
            title: '到期域名候选',
            fields: [
              {
                id: 'pick',
                type: 'single_select',
                label: '挑选域名',
                options: [
                  { value: 'eraloud', label: 'eraloud.com' },
                  { value: 'none', label: '都不需要' },
                ],
              },
            ],
          });
          execution.delta('\n\n候选卡片见上，可直接勾选。');
          execution.phase(attId, 'terminal');
          return { text: `${fullReport}\n\n候选卡片见上，可直接勾选。` };
        }
        if (nextMode === 'explicit_no_update') {
          await execution.callTool(attId, 'tc-silent', 'schedule_report_no_update', {
            reason: 'No new candidates and watchlist unchanged.',
          });
          execution.phase(attId, 'terminal');
          return { text: '' };
        }
        execution.delta('[[no-update]]');
        execution.phase(attId, 'terminal');
        return { text: '[[no-update]]' };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();

    // 1. Substantive report + interactive card with silentByDefault: true -> delivered to chat & full report preserved.
    nextMode = 'report_with_card';
    const run1 = runtime.runs.start({
      requestId: 'schedule:rule-1:1',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      origin: { scheduleId: 'rule-1', scheduleVersion: 1, sourceLabel: '每日到期域名扫描' },
      input: { instruction: 'Scan expiring domains', silentByDefault: true },
    });
    const done1 = await runtime.runs.wait(run1.id);
    assert.equal(done1.status, 'succeeded', `expected succeeded, got error=${done1.error}`);
    assert.notEqual(done1.result?.noUpdate, true, 'substantive scheduled report must NOT be marked noUpdate');
    assert.ok(done1.text.includes('# 每日到期域名扫描'), 'full report must stay in run.text');
    assert.ok(done1.text.includes('（共 6 个候选）'), 'full >4000-char report must not be truncated');
    assert.ok(done1.text.includes('候选卡片见上，可直接勾选。'));
    assert.equal(done1.uiBlocks?.length, 1);
    assert.equal(done1.stepNotes?.length, 1, 'only pre-list_files narration should be archived');
    assert.equal(done1.stepNotes?.[0]?.text, '先抓取今日掉落清单。');

    const msg1 = store.get<{ id: string; text: string; uiBlocks?: unknown[] }>(
      STORE_TABLES.messages,
      `run:${done1.id}`,
    );
    assert.ok(msg1, 'assistant message must be persisted to the bound conversation');
    assert.ok(msg1.text.includes('# 每日到期域名扫描'));
    assert.equal(msg1.uiBlocks?.length, 1);

    // 2. Explicit schedule_report_no_update -> silent, no chat message.
    nextMode = 'explicit_no_update';
    const run2 = runtime.runs.start({
      requestId: 'schedule:rule-1:2',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      origin: { scheduleId: 'rule-1', scheduleVersion: 1, sourceLabel: '每日到期域名扫描' },
      input: { instruction: 'Scan expiring domains', silentByDefault: true },
    });
    const done2 = await runtime.runs.wait(run2.id);
    assert.equal(done2.status, 'succeeded');
    assert.equal(done2.result?.noUpdate, true);
    assert.equal(store.get(STORE_TABLES.messages, `run:${done2.id}`), undefined);

    // 3. Bare [[no-update]] -> silent, no chat message.
    nextMode = 'bare_marker';
    const run3 = runtime.runs.start({
      requestId: 'schedule:rule-1:3',
      trigger: 'schedule',
      executor: { kind: 'bot', id: bot.id },
      target: { sessionId: session.id },
      origin: { scheduleId: 'rule-1', scheduleVersion: 1, sourceLabel: '每日到期域名扫描' },
      input: { instruction: 'Scan expiring domains', silentByDefault: true },
    });
    const done3 = await runtime.runs.wait(run3.id);
    assert.equal(done3.status, 'succeeded');
    assert.equal(done3.result?.noUpdate, true);
    assert.equal(store.get(STORE_TABLES.messages, `run:${done3.id}`), undefined);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('assembleBotSystemContext injects quiet-when-unchanged guidance strictly for silentByDefault scheduled runs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-prompt-'));
  const store = openWorkspace(dir);
  try {
    const schedRun = makeScheduleTestRun();
    const snapshot = evaluateRunCapabilities({ store, run: schedRun, planMode: false });

    const withSilent = assembleBotSystemContext({
      botName: 'Domain Bot',
      botRole: 'Scan domains',
      trigger: 'schedule',
      planMode: false,
      snapshot,
      runtimeEnvLines: [],
      scheduleSilentByDefault: true,
      memoryAllowed: false,
      searchableMemoryCount: 0,
    });
    assert.ok(
      withSilent.allBlocks.some((b) => b.includes('schedule_report_no_update') && b.includes('Quiet-when-unchanged')),
    );

    const withoutSilent = assembleBotSystemContext({
      botName: 'Domain Bot',
      botRole: 'Scan domains',
      trigger: 'schedule',
      planMode: false,
      snapshot,
      runtimeEnvLines: [],
      scheduleSilentByDefault: false,
      memoryAllowed: false,
      searchableMemoryCount: 0,
    });
    assert.equal(
      withoutSilent.allBlocks.some((b) => b.includes('Quiet-when-unchanged')),
      false,
    );

    const trialRun = assembleBotSystemContext({
      botName: 'Domain Bot',
      botRole: 'Scan domains',
      trigger: 'schedule_trial',
      planMode: false,
      snapshot,
      runtimeEnvLines: [],
      scheduleSilentByDefault: true,
      memoryAllowed: false,
      searchableMemoryCount: 0,
    });
    assert.equal(
      trialRun.allBlocks.some((b) => b.includes('Quiet-when-unchanged')),
      false,
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('schedule_list / schedule_get expose silentByDefault and schedule_update can toggle or preserve it', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-sched-tools-silent-'));
  const store = openWorkspace(dir);
  const runtime = createRuntime(store);
  try {
    const domains = createDomains(store, runtime.runs, undefined, undefined, dir);
    const bot = domains.handlers['bots.save']({
      name: 'Domain Bot',
      role: 'Scan domains',
      permissionPolicy: 'trusted',
    }) as { id: string };
    const session = domains.handlers['conversations.create']({
      botId: bot.id,
      title: 'Main',
    }) as { id: string };

    const execution = {
      run: {
        id: 'run-chat-1',
        status: 'running',
        createdAt: Date.now(),
        lastSeq: 1,
        text: '',
        request: {
          requestId: 'chat-1',
          trigger: 'bot_message',
          executor: { kind: 'bot', id: bot.id },
          target: { sessionId: session.id },
          input: { text: 'Manage schedule' },
        },
      },
    } as unknown as Execution;

    const flowsStub = {
      active: () => {
        throw new Error('unused');
      },
      prepareInput: () => ({}),
    } as never;
    const callScheduleTool = (toolName: string, rawInput: Record<string, unknown>) =>
      executeScheduleTool(
        store,
        flowsStub,
        execution,
        toolName,
        rawInput,
        () => {},
        async () => {},
        undefined,
        undefined,
        false,
        true,
      );

    const createRes = (await callScheduleTool('schedule_create', {
      name: 'Daily Scan',
      instruction: 'Scan domains daily',
      frequency: 'daily',
      time: '09:00',
      timeZone: 'Asia/Shanghai',
      silentByDefault: true,
    })) as { scheduleId: string };

    // 1. schedule_get & schedule_list expose silentByDefault: true.
    const got1 = (await callScheduleTool('schedule_get', { scheduleId: createRes.scheduleId })) as {
      schedule?: { silentByDefault?: boolean };
    };
    assert.equal(got1.schedule?.silentByDefault, true);
    const listed1 = (await callScheduleTool('schedule_list', {})) as {
      schedules?: Array<{ id: string; silentByDefault?: boolean }>;
    };
    assert.equal(listed1.schedules?.find((s) => s.id === createRes.scheduleId)?.silentByDefault, true);

    // 2. schedule_update omitting silentByDefault preserves true.
    await callScheduleTool('schedule_update', { scheduleId: createRes.scheduleId, time: '09:15' });
    assert.equal(store.get<ScheduleRuleRecord>(STORE_TABLES.schedules, createRes.scheduleId)?.silentByDefault, true);

    // 3. schedule_update with silentByDefault: false clears it.
    await callScheduleTool('schedule_update', { scheduleId: createRes.scheduleId, silentByDefault: false });
    assert.equal(
      store.get<ScheduleRuleRecord>(STORE_TABLES.schedules, createRes.scheduleId)?.silentByDefault,
      undefined,
    );

    // 4. schedule_update with silentByDefault: true re-enables it.
    await callScheduleTool('schedule_update', { scheduleId: createRes.scheduleId, silentByDefault: true });
    assert.equal(store.get<ScheduleRuleRecord>(STORE_TABLES.schedules, createRes.scheduleId)?.silentByDefault, true);
  } finally {
    await runtime.shutdown();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('isPresentationUiToolName and AcpUpdateTranslator preserve pre-card report prose across canonical, wrapped, and bridged tool names', () => {
  const exposed = collectExposedPresentationToolNames({
    exposedNameFor: (orig) => (orig === 'render_interactive_card' ? 'tidehand_7' : undefined),
  });

  assert.equal(isPresentationUiToolName('render_interactive_card'), true);
  assert.equal(isPresentationUiToolName('render_html_preview'), true);
  assert.equal(isPresentationUiToolName('presentation.render_interactive_card'), true);
  assert.equal(isPresentationUiToolName('mcp__tidehand__render_html_preview'), true);
  assert.equal(isPresentationUiToolName('tool_call', { name: 'render_interactive_card' }), true);
  assert.equal(isPresentationUiToolName('mcp__tidehand__tidehand_7', undefined, exposed), true);
  assert.equal(isPresentationUiToolName('tidehand_7', undefined, exposed), true);
  assert.equal(isPresentationUiToolName('web_fetch', undefined, exposed), false);
  assert.equal(isPresentationUiToolName('tool_call', { name: 'web_fetch' }, exposed), false);

  let archiveCalls = 0;
  const streamed: string[] = [];
  const translator = new AcpUpdateTranslator(
    {
      onAccepted: () => {},
      onDelta: (chunk) => streamed.push(chunk),
      onReasoningDelta: () => {},
      onToolCallStart: () => {
        archiveCalls += 1;
      },
      onUsage: () => {},
      onLoopDetected: () => {},
    },
    {
      bridge: {
        exposedNames: new Set(['tidehand_7', 'tidehand_8']),
        exposedNameFor: (orig: string) => (orig === 'render_interactive_card' ? 'tidehand_7' : undefined),
      } as never,
    },
  );

  // Regular tool archives interim narration.
  translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '先查一下域名状态。' } });
  translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'tc-1', name: 'mcp__tidehand__tidehand_8' });
  assert.equal(archiveCalls, 1);

  // Presentation UI tool (bridged alias) preserves the report and inserts a paragraph break before trailing text.
  translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '# 完整报告\n共 6 个候选域名。' } });
  translator.handle({ sessionUpdate: 'tool_call', toolCallId: 'tc-2', name: 'mcp__tidehand__tidehand_7' });
  assert.equal(archiveCalls, 1, 'presentation UI tool must not trigger onToolCallStart archiving');
  translator.handle({ sessionUpdate: 'agent_message_chunk', content: { text: '候选卡片见上。' } });
  translator.finish();

  assert.equal(translator.accumulatedText, '# 完整报告\n共 6 个候选域名。\n\n候选卡片见上。');
  assert.equal(streamed.join(''), '先查一下域名状态。# 完整报告\n共 6 个候选域名。\n\n候选卡片见上。');
});
