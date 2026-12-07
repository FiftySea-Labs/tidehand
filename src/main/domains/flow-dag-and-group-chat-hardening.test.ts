import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FlowStepExecutionState } from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type Execution,
  type Item,
  type Models,
  type PreparedRun,
  type Run,
} from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { evaluateCapabilities } from '../capabilities/registry';
import { assembleBotSystemContext } from '../context/assemblers';
import { createAcpPluginRuntime } from '../models/acp-plugins';
import { ChildProcesses } from '../models/process';
import type { Connection } from '../models/types';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { executeDagFlow } from './flow-dag-runner';
import { createGroupAutoCompactor } from './group-chat-compaction';
import { advanceGroupBotCursor, buildGroupHistoryTurns, selectGroupDeltaWindow } from './group-chat-history';
import type { GroupMessage, GroupSession } from './group-chats';
import { createDomains } from './index';

function createTestHarness(options?: {
  compactionSummarizer?: (params: {
    botId: string;
    botName: string;
    sessionId?: string;
    messages: Array<{ seq: number; role: string; text: string }>;
    instructions?: string;
  }) => Promise<string | undefined>;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dag-group-'));
  const dataDir = join(dir, 'data');
  const wsDir = join(dir, 'ws');
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(wsDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
  if (options?.compactionSummarizer) {
    domains.bindRuntimePorts({ compactionSummarizer: options.compactionSummarizer });
  }
  let modelImpl: (
    execution: Execution,
  ) => Promise<{ text: string; status?: 'succeeded' | 'failed'; error?: string; data?: Data }> = async () => ({
    text: 'ok',
  });
  const models: Models = {
    handlers: {},
    execute: (execution) => modelImpl(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();
  return {
    dir,
    dataDir,
    wsDir,
    store,
    runtime,
    domains,
    setModel(fn: typeof modelImpl) {
      modelImpl = fn;
    },
    async waitRun(runId: string): Promise<Run> {
      return runtime.runs.wait(runId);
    },
    async cleanup() {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Scheduled DAG pauses immediately on next tick and optional step catching FLOW_PAUSED aborts entire DAG', async () => {
  const h = createTestHarness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Scheduled Pause Guard',
      goal: 'Stop immediately when paused mid-run.',
      output: 'Done',
      executionMode: 'dag',
      steps: [
        {
          id: 's1',
          title: 'Step 1',
          kind: 'instruction',
          instruction: 'Emit score.',
          answerSpec: 'score: integer',
          required: true,
        },
        {
          id: 's2',
          title: 'Check',
          kind: 'condition',
          instruction: 'Check score',
          conditionExpr: 'score >= 1',
          required: true,
        },
        { id: 's3', title: 'Step 3', kind: 'instruction', instruction: 'Downstream step.', required: true },
      ],
      edges: [
        { from: 's1', to: 's2' },
        { from: 's2', to: 's3', branch: 'yes' },
      ],
    }) as { id: string; version: number };

    let step3Executed = false;
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 's1') {
        // Pause the Flow mid-run before the next deterministic condition tick runs.
        const current = h.store.get<Item & { paused?: boolean }>(STORE_TABLES.flows, flow.id)!;
        h.store.put(STORE_TABLES.flows, { ...current, paused: true });
        return { text: '{"score": 10}' };
      }
      if (stepId === 's3') step3Executed = true;
      return { text: 'unexpected' };
    });

    const started = h.domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-sched-pause-tick',
      origin: { kind: 'webhook', webhookId: 'wh-pause-1' },
    }) as { runId: string };
    const pausedRun = await h.waitRun(started.runId);
    assert.equal(pausedRun.status, 'failed');
    assert.equal(pausedRun.error, 'FLOW_PAUSED');
    assert.equal(step3Executed, false, 'downstream step must never execute after scheduled flow pause');
    const stepResults = pausedRun.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.s1?.status, 'succeeded');
    assert.equal(stepResults.s2?.status, 'skipped');
    assert.equal(stepResults.s3?.status, 'skipped');

    // Part 2: Optional step catching HostError('FLOW_PAUSED') MUST abort the whole DAG (never continue downstream).
    const optFlow = h.domains.handlers['flows.save']!({
      name: 'Optional Pause Abort',
      goal: 'Pause error on optional step must still abort DAG.',
      output: 'Done',
      executionMode: 'dag',
      steps: [
        { id: 'opt1', title: 'Optional 1', kind: 'instruction', instruction: 'Optional work.', required: false },
        { id: 'down', title: 'Downstream', kind: 'instruction', instruction: 'Should stay skipped.', required: true },
      ],
      edges: [{ from: 'opt1', to: 'down' }],
    }) as { id: string };

    let downstreamRan = false;
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'opt1') {
        throw new HostError('FLOW_PAUSED', { flowId: optFlow.id });
      }
      if (stepId === 'down') downstreamRan = true;
      return { text: 'should not run' };
    });

    const optStart = h.domains.handlers['flows.start']!({
      flowId: optFlow.id,
      requestId: 'req-opt-pause',
      origin: { kind: 'webhook', webhookId: 'wh-1' },
    }) as { runId: string };
    const optRun = await h.waitRun(optStart.runId);
    assert.equal(optRun.status, 'failed');
    assert.equal(optRun.error, 'FLOW_PAUSED');
    assert.equal(downstreamRan, false, 'downstream step must not run after optional step catches FLOW_PAUSED');
    const optSteps = optRun.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(optSteps.down?.status, 'skipped');
  } finally {
    await h.cleanup();
  }
});

test('DAG early-exit preserves succeeded + noUpdate even after optional step failure, and rejects early-exit after required failure', async () => {
  const h = createTestHarness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Early Exit Priority DAG',
      goal: 'Report no update cleanly even when an optional enrichment step fails.',
      output: 'Summary',
      executionMode: 'dag',
      silentWhenNoUpdate: true,
      steps: [
        {
          id: 'fetch_main',
          title: 'Fetch Main',
          kind: 'instruction',
          instruction: 'Fetch main source.',
          required: true,
        },
        {
          id: 'opt_enrich',
          title: 'Optional Enrich',
          kind: 'instruction',
          instruction: 'Optional enrichment.',
          required: false,
        },
        {
          id: 'check_updates',
          title: 'Check Updates',
          kind: 'instruction',
          instruction: 'Check for updates.',
          required: true,
        },
        { id: 'publish', title: 'Publish', kind: 'instruction', instruction: 'Publish report.', required: true },
      ],
      edges: [
        { from: 'fetch_main', to: 'check_updates' },
        { from: 'opt_enrich', to: 'check_updates' },
        { from: 'check_updates', to: 'publish' },
      ],
    }) as { id: string };

    let publishRan = false;
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'opt_enrich') {
        return { text: '', status: 'failed', error: 'OPTIONAL_SOURCE_TIMEOUT' };
      }
      if (stepId === 'check_updates') {
        const res = (await execution.callTool('att-1', 'c-no-upd', 'flow_report_no_update', {
          reason: 'No new items since last cycle',
        })) as Data;
        assert.deepEqual(res, { recorded: true, quiet: true });
        return { text: 'No updates found.' };
      }
      if (stepId === 'publish') publishRan = true;
      return { text: 'published' };
    });

    const start = h.domains.handlers['flows.start']!({
      flowId: flow.id,
      requestId: 'req-early-exit-opt',
    }) as { runId: string };
    const run = await h.waitRun(start.runId);
    assert.equal(
      run.status,
      'succeeded',
      'early exit must not downgrade to partial because of an optional step failure',
    );
    assert.equal(run.result?.noUpdate, true, 'flows.settle must mark noUpdate: true');
    assert.equal(run.result?.earlyExit, true);
    assert.equal(publishRan, false);
    const stepResults = run.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.opt_enrich?.status, 'failed');
    assert.equal(stepResults.publish?.status, 'skipped');

    // Part 2: When a required step already failed, flow_report_no_update returns recorded: false and writes no stage row.
    const reqFailRun: Run = {
      id: 'run-req-failed-no-update',
      request: {
        requestId: 'req-fail-no-upd',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, reqFailRun);
    const prepared = await h.domains.prepare(reqFailRun);
    prepared.metadata = {
      ...prepared.metadata,
      stepResults: {
        req_step: { status: 'failed', required: true, error: 'UPSTREAM_ERROR' },
      },
    };
    const fakeExec: Execution = {
      run: reqFailRun,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-req-fail',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };
    const rejected = (await h.domains.callTool(fakeExec, 'att-req-fail', 'c-reject-no-upd', 'flow_report_no_update', {
      reason: 'Attempt to mask required failure',
    })) as Data;
    assert.deepEqual(rejected, { recorded: false, reason: 'REQUIRED_STEP_ALREADY_FAILED' });
    assert.equal(h.store.get(STORE_TABLES.flow_no_update_stage, reqFailRun.id), undefined);
  } finally {
    await h.cleanup();
  }
});

test('DAG tick limit exhaustion reconciles pending nodes to skipped and throws FLOW_DAG_STALLED', async () => {
  const h = createTestHarness();
  try {
    const syntheticRun: Run = {
      id: 'run-dag-stalled',
      request: {
        requestId: 'req-dag-stalled',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-stalled' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, syntheticRun);
    const prepared: PreparedRun = {
      sessionMode: 'new_ephemeral',
      messages: [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'usr' },
      ],
      metadata: {
        flowId: 'flow-stalled',
        allSteps: [
          { id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'First', required: true },
          { id: 's2', title: 'Step 2', kind: 'instruction', instruction: 'Second', required: true },
        ],
        edges: [{ from: 's1', to: 's2' }],
      },
    };

    await assert.rejects(
      () =>
        executeDagFlow({
          store: h.store,
          runs: h.runtime.runs,
          maxTicks: 1,
          execution: {
            run: syntheticRun,
            prepared,
            signal: new AbortController().signal,
            attempt: () => 'att-stall',
            phase: () => {},
            delta: () => {},
            callTool: async () => ({}),
            ask: async () => ({ decision: 'allow' }),
          },
          executeModelStep: async () => ({ text: 'step 1 output' }),
        }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_DAG_STALLED',
    );

    const stepResults = prepared.metadata?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.s1?.status, 'succeeded');
    assert.equal(stepResults.s2?.status, 'skipped', 'unexecuted pending node must be marked skipped on stall');
  } finally {
    await h.cleanup();
  }
});

test('Output-level step fingerprint invalidates downstream on upstream output change and flags staleAncestors on solo onlyStepId', async () => {
  const h = createTestHarness();
  try {
    let flow = h.domains.handlers['flows.save']!({
      name: 'Fingerprint Cache DAG',
      goal: 'Initial goal v1',
      output: 'Final',
      executionMode: 'dag',
      steps: [
        { id: 'fetch', title: 'Fetch', kind: 'instruction', instruction: 'Fetch data', required: true },
        { id: 'analyze', title: 'Analyze', kind: 'instruction', instruction: 'Analyze data', required: true },
        { id: 'format', title: 'Format', kind: 'instruction', instruction: 'Format report', required: true },
      ],
      edges: [
        { from: 'fetch', to: 'analyze' },
        { from: 'analyze', to: 'format' },
      ],
    }) as { id: string; version: number };

    let fetchVersion = 'v1';
    const counts = { fetch: 0, analyze: 0, format: 0 };
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '') as keyof typeof counts;
      counts[stepId] += 1;
      if (stepId === 'fetch') return { text: `fetched-${fetchVersion}` };
      if (stepId === 'analyze') {
        const prompt = execution.prepared.messages[execution.prepared.messages.length - 1]!.content;
        return { text: prompt.includes('fetched-v2') ? 'analyzed-v2' : 'analyzed-v1' };
      }
      return { text: `formatted-${counts.format}` };
    });

    // Run 1: full execution
    const r1 = await h.waitRun(
      (h.domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-fp-1' }) as { runId: string }).runId,
    );
    assert.equal(r1.status, 'succeeded');
    assert.deepEqual(counts, { fetch: 1, analyze: 1, format: 1 });

    // Run 2: solo rerun of `fetch` produces a DIFFERENT output (`fetched-v2`) with identical definition
    fetchVersion = 'v2';
    const r2 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-fp-2',
          onlyStepId: 'fetch',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r2.status, 'succeeded');
    assert.deepEqual(counts, { fetch: 2, analyze: 1, format: 1 });

    // Run 3: `fromStepId: 'format'` — `fetch` is fresh (`fetched-v2`), so `analyze` MUST detect upstream output change and re-run!
    const r3 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-fp-3',
          fromStepId: 'format',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r3.status, 'succeeded');
    assert.equal(counts.fetch, 2, 'fetch stays cached from run 2');
    assert.equal(counts.analyze, 2, 'analyze must re-run because upstream fetch output digest changed');
    assert.equal(counts.format, 2);
    const r3Steps = r3.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(r3Steps.fetch?.status, 'cached');
    assert.equal(r3Steps.analyze?.status, 'succeeded');
    assert.equal(r3Steps.analyze?.output, 'analyzed-v2');

    // Run 4: Change flow.goal, then run `onlyStepId: 'format'` -> reuses ancestors but reports staleAncestors!
    flow = h.domains.handlers['flows.save']!({
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Fingerprint Cache DAG',
      goal: 'Updated goal v2',
      output: 'Final',
      executionMode: 'dag',
      steps: [
        { id: 'fetch', title: 'Fetch', kind: 'instruction', instruction: 'Fetch data', required: true },
        { id: 'analyze', title: 'Analyze', kind: 'instruction', instruction: 'Analyze data', required: true },
        { id: 'format', title: 'Format', kind: 'instruction', instruction: 'Format report', required: true },
      ],
      edges: [
        { from: 'fetch', to: 'analyze' },
        { from: 'analyze', to: 'format' },
      ],
    }) as { id: string; version: number };

    const r4 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-fp-4',
          onlyStepId: 'format',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r4.status, 'succeeded');
    assert.equal(counts.fetch, 2, 'onlyStepId reuses cached fetch without re-running');
    assert.equal(counts.analyze, 2, 'onlyStepId reuses cached analyze without re-running');
    assert.equal(counts.format, 3);
    assert.deepEqual(r4.result?.staleAncestors, ['fetch', 'analyze']);

    // Run 5: Subsequent `fromStepId: 'format'` MUST still detect staleness (solo run did not poison fingerprints).
    const r5 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-fp-5',
          fromStepId: 'format',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r5.status, 'succeeded');
    assert.equal(counts.fetch, 3, 'fromStepId must re-run fetch after flow.goal changed');
    assert.equal(counts.analyze, 3, 'fromStepId must re-run analyze after flow.goal changed');
    assert.equal(counts.format, 4);
  } finally {
    await h.cleanup();
  }
});

test('domains.executeDagFlow streams step deltas with step headings and avoids duplicating final text', async () => {
  const h = createTestHarness();
  try {
    // Part 1: Single-step streaming -> no heading noise and no duplicate final burst
    const singleRun: Run = {
      id: 'run-stream-single',
      request: {
        requestId: 'req-stream-single',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-stream-single' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, singleRun);
    const singleDeltas: string[] = [];
    const singleRes = await h.domains.executeDagFlow!(
      {
        run: singleRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: 'flow-stream-single',
            allSteps: [{ id: 'only', title: 'Draft', kind: 'instruction', instruction: 'Write', required: true }],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-single',
        phase: () => {},
        delta: (chunk) => singleDeltas.push(chunk),
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      async (subExec) => {
        subExec.delta('hello ');
        subExec.delta('world');
        return { text: 'hello world' };
      },
    );
    assert.equal(singleRes.text, 'hello world');
    assert.equal(singleDeltas.join(''), 'hello world', 'single-step streamed output must not be emitted twice');

    // Part 2: Multi-step streaming -> emits step separators between steps and avoids trailing duplicate
    const multiRun: Run = {
      id: 'run-stream-multi',
      request: {
        requestId: 'req-stream-multi',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-stream-multi' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, multiRun);
    const multiDeltas: string[] = [];
    const multiRes = await h.domains.executeDagFlow!(
      {
        run: multiRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: 'flow-stream-multi',
            allSteps: [
              { id: 's1', title: 'Gather', kind: 'instruction', instruction: 'Gather', required: true },
              { id: 's2', title: 'Summarize', kind: 'instruction', instruction: 'Summarize', required: true },
            ],
            edges: [{ from: 's1', to: 's2' }],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-multi',
        phase: () => {},
        delta: (chunk) => multiDeltas.push(chunk),
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      async (subExec) => {
        const stepId = String(subExec.prepared.metadata?.activeDagStepId ?? '');
        if (stepId === 's1') {
          subExec.delta('raw ');
          subExec.delta('notes');
          return { text: 'raw notes' };
        }
        subExec.delta('clean ');
        subExec.delta('summary');
        return { text: 'clean summary' };
      },
    );
    assert.equal(multiRes.text, 'clean summary');
    assert.equal(multiDeltas.join(''), '### Gather\n\nraw notes\n\n### Summarize\n\nclean summary');
  } finally {
    await h.cleanup();
  }
});

test('Group chat enforces maxSeq upper bound, retry eligibility/cursor guards, stable history past 64KiB, and auto-compaction', async () => {
  let summaryCalls = 0;
  const h = createTestHarness({
    compactionSummarizer: async ({ messages }) => {
      summaryCalls += 1;
      return `Compacted group summary covering ${messages.length} messages with key decisions preserved.`;
    },
  });
  try {
    // 1. Unit check: selectGroupDeltaWindow with maxSeq prevents swallowing future-round messages
    const sampleMessages: GroupMessage[] = [
      {
        id: 'm1',
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: 1,
        sender: { kind: 'user', displayName: 'Alice' },
        text: 'Round 1 message',
        createdAt: 1000,
      },
      {
        id: 'm2',
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: 2,
        sender: { kind: 'user', displayName: 'Alice' },
        text: 'Queued Round 2 message',
        createdAt: 2000,
      },
    ];
    const bounded = selectGroupDeltaWindow({
      allMessages: sampleMessages,
      cursor: { lastDeliveredSeq: 0, summaryVersion: 0, harnessEpoch: 0 },
      botId: 'bot-a',
      maxSeq: 1,
      visibleBotIds: new Set(['bot-a']),
      maxMessages: 30,
      maxChars: 30_000,
    });
    assert.deepEqual(
      bounded.windowed.map((m) => m.seq),
      [1],
    );
    assert.equal(bounded.nextCursorSeq, 1);

    // 2. Stable history rendering past 64 KiB cap (no retroactive format rewrite)
    const bigMsgs: GroupMessage[] = [];
    let cursor = undefined as ReturnType<typeof advanceGroupBotCursor> | undefined;
    for (let i = 0; i < 16; i++) {
      const userSeq = i * 2 + 1;
      const replySeq = i * 2 + 2;
      bigMsgs.push({
        id: `u-${userSeq}`,
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: userSeq,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn ${i + 1}: ${'a'.repeat(400)}`,
        createdAt: 1000 + userSeq,
      });
      bigMsgs.push({
        id: `r-${replySeq}`,
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: replySeq,
        sender: { kind: 'bot', botId: 'bot-a', displayName: 'Planner' },
        text: `Reply ${i + 1}`,
        createdAt: 1000 + replySeq,
      });
      cursor = advanceGroupBotCursor(
        cursor,
        {
          nextCursorSeq: userSeq,
          deliveredSeqs: [userSeq],
          deliveredUserContent: `Verbose wrapper ${i + 1}: ${'z'.repeat(5_500)}`,
        },
        replySeq,
      );
    }
    const historyAtTurn16 = buildGroupHistoryTurns({
      allMessages: bigMsgs,
      cursor: cursor!,
      botId: 'bot-a',
      visibleBotIds: new Set(['bot-a']),
      renderedSystem: 'sys',
      currentUserText: 'cur',
      windowTokens: 128_000,
    });
    // Now add turn 17 (pushing past 64 KiB and trimming more renderedUserContent entries)
    bigMsgs.push(
      {
        id: 'u-33',
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: 33,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 17: ${'a'.repeat(400)}`,
        createdAt: 1033,
      },
      {
        id: 'r-34',
        groupChatId: 'g1',
        groupSessionId: 'gs1',
        seq: 34,
        sender: { kind: 'bot', botId: 'bot-a', displayName: 'Planner' },
        text: 'Reply 17',
        createdAt: 1034,
      },
    );
    cursor = advanceGroupBotCursor(
      cursor,
      {
        nextCursorSeq: 33,
        deliveredSeqs: [33],
        deliveredUserContent: `Verbose wrapper 17: ${'z'.repeat(5_500)}`,
      },
      34,
    );
    const historyAtTurn17 = buildGroupHistoryTurns({
      allMessages: bigMsgs,
      cursor,
      botId: 'bot-a',
      visibleBotIds: new Set(['bot-a']),
      renderedSystem: 'sys',
      currentUserText: 'cur',
      windowTokens: 128_000,
    });
    assert.deepEqual(
      historyAtTurn17.slice(0, historyAtTurn16.length),
      historyAtTurn16,
      'committed group turns must stay byte-identical across 64 KiB renderedUserContent trimming',
    );

    // 3. End-to-end group chat retry guard + automatic compaction
    // Configure a compact 4096-token model window so compaction triggers deterministically in a few turns.
    h.store.put(STORE_TABLES.models, {
      id: 'model-small',
      connectionId: 'conn-small',
      modelId: 'small-4k',
      modelKey: 'conn-small/small-4k',
      contextWindow: 4096,
    });
    const botA = h.domains.handlers['bots.save']!({
      name: 'Planner',
      role: 'Plans architecture.',
      selection: { kind: 'direct', connectionId: 'conn-small', modelId: 'small-4k' },
    }) as { id: string };
    const group = h.domains.handlers['groupChats.save']!({
      name: 'Compaction Room',
      memberBotIds: [botA.id],
      leadBotId: botA.id,
      defaultResponder: 'lead',
    }) as { id: string };

    let shouldFail = false;
    const capturedPrepared: PreparedRun[] = [];
    h.setModel(async (execution) => {
      capturedPrepared.push(execution.prepared);
      if (shouldFail) {
        return { text: '', status: 'failed', error: 'TRANSIENT_FAILURE' };
      }
      return { text: `Detailed architectural reply ${capturedPrepared.length}: ${'decision '.repeat(260)}` };
    });

    // Round 1 succeeds -> retrying a succeeded run MUST fail with RUN_NOT_RETRYABLE.
    const r1 = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      requestId: 'req-gc-1',
      text: `Round 1 context: ${'alpha '.repeat(260)}`,
    }) as { groupSessionId: string; runIds: string[] };
    const run1 = await h.waitRun(r1.runIds[0]!);
    assert.equal(run1.status, 'succeeded');
    assert.throws(
      () => h.domains.handlers['groupChats.retry']!({ runId: run1.id, requestId: 'req-retry-ok' }),
      (err: unknown) => err instanceof HostError && err.code === 'RUN_NOT_RETRYABLE',
    );

    // Round 2 fails -> Round 3 succeeds (advancing botCursor past Round 2) -> retrying stale Round 2 MUST throw GROUP_RETRY_STALE_ROUND!
    shouldFail = true;
    const r2 = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'req-gc-2',
      text: `Round 2 context: ${'beta '.repeat(260)}`,
    }) as { runIds: string[] };
    const run2 = await h.waitRun(r2.runIds[0]!);
    assert.equal(run2.status, 'failed');

    shouldFail = false;
    const r3 = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'req-gc-3',
      text: `Round 3 context: ${'gamma '.repeat(260)}`,
    }) as { runIds: string[] };
    assert.equal((await h.waitRun(r3.runIds[0]!)).status, 'succeeded');
    assert.throws(
      () => h.domains.handlers['groupChats.retry']!({ runId: run2.id, requestId: 'req-retry-stale' }),
      (err: unknown) => err instanceof HostError && err.code === 'GROUP_RETRY_STALE_ROUND',
    );

    // Round 4 & 5 push total uncovered group history past 80% of 4096 tokens -> triggers auto-compaction!
    const r4 = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'req-gc-4',
      text: `Round 4 context: ${'delta '.repeat(260)}`,
    }) as { runIds: string[] };
    assert.equal((await h.waitRun(r4.runIds[0]!)).status, 'succeeded');

    const r5 = h.domains.handlers['groupChats.send']!({
      groupChatId: group.id,
      groupSessionId: r1.groupSessionId,
      requestId: 'req-gc-5',
      text: `Round 5 context: ${'epsilon '.repeat(260)}`,
    }) as { runIds: string[] };
    assert.equal((await h.waitRun(r5.runIds[0]!)).status, 'succeeded');

    assert.ok(summaryCalls >= 1, `expected group auto-compaction to run, got ${summaryCalls} calls`);
    const storedSession = h.store.get<GroupSession>(STORE_TABLES.group_sessions, r1.groupSessionId)!;
    const botCompaction = storedSession.botCompactions?.[botA.id];
    assert.ok(botCompaction, 'expected botCompactions entry to persist on GroupSession');
    assert.ok(botCompaction.coveredUntilSeq > 0);
    assert.match(botCompaction.summary, /Compacted group summary/);
    assert.ok((storedSession.botCursors[botA.id]?.harnessEpoch ?? 0) >= 1, 'compaction must bump harnessEpoch');

    // Public session listing must strip both botCursors and botCompactions.
    const publicSessions = h.domains.handlers['groupChats.sessions.list']!({
      groupChatId: group.id,
    }) as Array<Record<string, unknown>>;
    assert.equal('botCursors' in publicSessions[0]!, false);
    assert.equal('botCompactions' in publicSessions[0]!, false);

    // Last prepared run must inject the compaction summary into the system prompt.
    const latestPrepared = capturedPrepared[capturedPrepared.length - 1]!;
    assert.match(latestPrepared.messages[0]!.content, /Compacted group summary/);
  } finally {
    await h.cleanup();
  }
});

test('invoke_flow_tool normalizes null arguments to empty object and external group prompt hides host workspace path', async () => {
  const h = createTestHarness();
  try {
    writeFileSync(join(h.wsDir, 'sample.txt'), 'hello workspace', 'utf8');
    const flow = h.domains.handlers['flows.save']!({
      name: 'Null Args Flow',
      goal: 'List workspace files with null arguments.',
      output: 'Files',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
      steps: [
        { id: 'list', title: 'List', kind: 'tool', instruction: 'List files.', toolName: 'list_files', required: true },
      ],
    }) as { id: string };

    const start = h.domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-null-args' }) as {
      runId: string;
    };
    const run = h.runtime.runs.get(start.runId)!;
    const prepared = await h.domains.prepare(run);
    const exec: Execution = {
      run,
      prepared,
      signal: new AbortController().signal,
      attempt: () => 'att-null',
      delta: () => {},
      phase: () => {},
      callTool: async () => ({}),
      ask: async () => ({ decision: 'allow' }),
    };

    const listResult = (await h.domains.callTool(exec, 'att-null', 'c-null-args', 'invoke_flow_tool', {
      stepId: 'list',
      toolName: 'list_files',
      arguments: null,
    })) as { entries?: Array<{ path: string }> };
    assert.ok(listResult);

    // External IM group channel prompt consistency: never expose host workspacePath or claim direct write_file/edit_file.
    const groupSnapshot = evaluateCapabilities({
      executorKind: 'bot',
      executorId: 'bot-im',
      trigger: 'bot_message',
      permissionPolicy: 'workspace_auto',
      trustedEffective: false,
      planMode: false,
      nonOwner: false,
      isGroupChannel: true,
      isNativeGroupChat: false,
      isReadOnlyHeartbeat: false,
      workspaceBound: true,
      hasWorkspaceRead: true,
      hasWorkspaceWrite: true,
      hasRunOutputDir: false,
      allowShell: false,
      memoryAllowed: false,
      allowHostMcpAndCua: false,
      browserEnabled: false,
      browserProfileAvailable: false,
    });
    const secretWorkspace = '/var/workspace/private-project-path';
    const assembled = assembleBotSystemContext({
      botName: 'OpsBot',
      botRole: 'Operations helper',
      trigger: 'bot_message',
      planMode: false,
      snapshot: groupSnapshot,
      workspacePath: secretWorkspace,
      isGroupChannel: true,
      runtimeEnvLines: [],
      memoryAllowed: false,
      searchableMemoryCount: 0,
    });
    const systemText = assembled.allBlocks.join('\n\n');
    assert.doesNotMatch(systemText, /private-project-path/, 'external group prompt must not expose host absolute path');
    assert.doesNotMatch(
      systemText,
      /call write_file or edit_file directly/i,
      'external group prompt must not claim direct workspace writes',
    );
    assert.match(systemText, /external group channel/i);
    assert.match(systemText, /read-only/i);

    // End-to-end through bots.prepare (run-lifecycle.ts): external IM group run must hide bound workspacePath
    const channelBot = h.domains.handlers['bots.save']!({
      name: 'Channel Ops Bot',
      role: 'Channel helper',
      workspacePath: h.wsDir,
      permissionPolicy: 'workspace_auto',
    }) as { id: string };
    const sentChannel = h.domains.handlers['conversations.send']!({
      botId: channelBot.id,
      requestId: 'req-ext-im-group',
      text: 'Check status in this group',
      origin: { kind: 'channel', channelId: 'ch-1', chatId: 'grp-1', chatType: 'group', senderId: 'u-1' },
    }) as { runId: string };
    const extRun = h.runtime.runs.get(sentChannel.runId)!;
    const extPrepared = await h.domains.prepare(extRun);
    const extSystem = extPrepared.messages[0]!.content;
    assert.equal(
      extSystem.includes(h.wsDir),
      false,
      'run-lifecycle must not leak host workspacePath in external IM groups',
    );
    assert.doesNotMatch(extSystem, /call write_file or edit_file directly/i);
    assert.match(extSystem, /external group channel/i);
  } finally {
    await h.cleanup();
  }
});

test('ACP plugin runtime partitions warm pool by allowWebSearch and forwards allowWebSearch in session metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-acp-plugin-web-'));
  const processes = new ChildProcesses();
  try {
    const scriptPath = join(dir, 'mock-acp-plugin.mjs');
    const logPath = join(dir, 'session-new-log.jsonl');
    writeFileSync(
      scriptPath,
      [
        `#!${process.execPath}`,
        "import { appendFileSync } from 'node:fs';",
        "import { createInterface } from 'node:readline';",
        `const logPath = ${JSON.stringify(logPath)};`,
        'const rl = createInterface({ input: process.stdin });',
        'let sessionCount = 0;',
        'const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\\n`);',
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: false } } });',
        '  } else if (msg.method === "session/new") {',
        '    sessionCount += 1;',
        '    appendFileSync(logPath, `${JSON.stringify({ pid: process.pid, meta: msg.params?._meta ?? null })}\\n`);',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: `sess-${process.pid}-${sessionCount}`, configOptions: [{ id: "model", category: "model", currentValue: "mock-model", options: [{ value: "mock-model", name: "Mock" }] }] } });',
        '  } else if (msg.method === "session/set_config_option") {',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { configOptions: [{ id: "model", category: "model", currentValue: msg.params?.value ?? "mock-model", options: [{ value: "mock-model", name: "Mock" }] }] } });',
        '  } else if (msg.method === "session/prompt") {',
        '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "ok" } } } });',
        '    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    chmodSync(scriptPath, 0o755);

    const runtime = createAcpPluginRuntime(processes, dir);
    const connection: Connection = {
      id: 'conn-plugin-web',
      version: 1,
      name: 'Mock ACP Plugin',
      kind: 'acp-plugin',
      enabled: true,
      identityEpoch: 1,
      pluginEngineId: 'acp-plugin:test:mock',
      executable: scriptPath,
      executableArgs: [],
      pluginCapabilities: { tools: true, permissionGate: true, sameTurnSteer: false, efforts: false, models: true },
      configStatus: 'passed',
      catalogStatus: 'passed',
      authStatus: 'passed',
    };

    const runOnce = (allowWebSearch: boolean) =>
      runtime.run({
        connection,
        modelId: 'mock-model',
        credentials: {},
        messages: [{ role: 'user', content: 'ping' }],
        tools: [],
        sessionMode: 'resume_owned',
        allowWebSearch,
        signal: new AbortController().signal,
        sent: () => {},
        accepted: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({}),
      });

    const out1 = await runOnce(true);
    const out2 = await runOnce(false);
    assert.equal(out1.text, 'ok');
    assert.equal(out2.text, 'ok');
    runtime.close?.();

    const { readFileSync } = await import('node:fs');
    const entries = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { pid: number; meta: { tidehand?: { allowWebSearch?: boolean } } | null });
    assert.equal(entries.length, 2, 'switching allowWebSearch must not reuse the warm session from the opposite pool');
    assert.equal(entries[0]?.meta?.tidehand?.allowWebSearch, true);
    assert.equal(entries[1]?.meta?.tidehand?.allowWebSearch, false);
  } finally {
    await processes.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Editing group instructions clears botCompactions and concurrent inFlight compaction updates both callers', async () => {
  let resolveSummary: ((value: string) => void) | undefined;
  let summaryInvocations = 0;
  const h = createTestHarness({
    compactionSummarizer: async () => {
      summaryInvocations += 1;
      return await new Promise<string>((resolve) => {
        resolveSummary = resolve;
      });
    },
  });
  try {
    h.store.put(STORE_TABLES.models, {
      id: 'model-small-concurrent',
      connectionId: 'conn-small-c',
      modelId: 'small-4k',
      modelKey: 'conn-small-c/small-4k',
      contextWindow: 4096,
    });
    const bot = h.domains.handlers['bots.save']!({
      name: 'Coordinator',
      role: 'Coordinates group work.',
      selection: { kind: 'direct', connectionId: 'conn-small-c', modelId: 'small-4k' },
    }) as { id: string };
    const group = h.domains.handlers['groupChats.save']!({
      name: 'Epoch & InFlight Room',
      memberBotIds: [bot.id],
      leadBotId: bot.id,
      defaultResponder: 'lead',
      instructions: 'Initial group instructions',
    }) as { id: string; version: number };

    const session = h.domains.handlers['groupChats.sessions.create']!({
      groupChatId: group.id,
      title: 'Main',
    }) as { id: string };

    // Seed 3 large delivered turns in the session so pre-turn compaction triggers on the next prepare.
    const now = Date.now();
    const bigPayload = 'architecture-detail '.repeat(300);
    for (let i = 1; i <= 3; i++) {
      h.store.put(STORE_TABLES.group_messages, {
        id: `gm-u-${i}`,
        groupChatId: group.id,
        groupSessionId: session.id,
        seq: i * 2 - 1,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `User turn ${i}: ${bigPayload}`,
        createdAt: now + i * 2 - 1,
      });
      h.store.put(STORE_TABLES.group_messages, {
        id: `gm-r-${i}`,
        groupChatId: group.id,
        groupSessionId: session.id,
        seq: i * 2,
        sender: { kind: 'bot', botId: bot.id, displayName: 'Coordinator' },
        text: `Bot reply ${i}: ${bigPayload}`,
        createdAt: now + i * 2,
      });
    }
    const storedBefore = h.store.get<GroupSession>(STORE_TABLES.group_sessions, session.id)!;
    h.store.put<GroupSession>(STORE_TABLES.group_sessions, {
      ...storedBefore,
      nextSeq: 7,
      botCursors: {
        [bot.id]: {
          lastDeliveredSeq: 6,
          summaryVersion: 0,
          harnessEpoch: 0,
          deliveredTurns: [
            { messageSeqs: [1], replySeq: 2 },
            { messageSeqs: [3], replySeq: 4 },
            { messageSeqs: [5], replySeq: 6 },
          ],
        },
      },
    });

    const makePrepRun = (id: string): Run => ({
      id,
      request: {
        requestId: `req-${id}`,
        trigger: 'group_message',
        executor: { kind: 'bot', id: bot.id },
        target: { sessionId: session.id, groupChatId: group.id, groupSessionId: session.id },
        input: { text: 'Next prompt' },
      },
      status: 'running',
      lastSeq: 0,
      createdAt: now + 100,
      text: '',
    });

    // Launch two concurrent prepares for the same (groupSessionId, botId) while compaction is in-flight.
    const p1 = h.domains.prepare(makePrepRun('run-conc-1'));
    const p2 = h.domains.prepare(makePrepRun('run-conc-2'));
    // Yield microtasks so both callers reach `maybeCompactBeforeTurn` and share the single in-flight promise.
    await Promise.resolve();
    await Promise.resolve();
    assert.equal(summaryInvocations, 1, 'concurrent prepares must coalesce onto one in-flight summarization');
    resolveSummary!('Shared compacted summary from in-flight summarization.');

    const [prep1, prep2] = await Promise.all([p1, p2]);
    assert.match(prep1.messages[0]!.content, /Shared compacted summary from in-flight summarization/);
    assert.match(prep2.messages[0]!.content, /Shared compacted summary from in-flight summarization/);
    assert.equal(prep1.sessionRef, `group:${session.id}:1`);
    assert.equal(
      prep2.sessionRef,
      `group:${session.id}:1`,
      'concurrent caller hitting inFlight must also refresh harnessEpoch and rebuild system prompt',
    );

    // Now edit group instructions -> bumpSessionEpochs MUST clear botCompactions so stale summary is not double-injected.
    h.domains.handlers['groupChats.save']!({
      id: group.id,
      expectedVersion: group.version,
      instructions: 'Revised group instructions',
    });
    const afterBump = h.store.get<GroupSession>(STORE_TABLES.group_sessions, session.id)!;
    assert.equal(afterBump.botCompactions, undefined, 'bumpSessionEpochs must clear botCompactions');
    assert.equal(afterBump.botCursors[bot.id]?.lastDeliveredSeq, 0);

    const prepAfterBump = await h.domains.prepare(makePrepRun('run-after-bump'));
    assert.doesNotMatch(
      prepAfterBump.messages[0]!.content,
      /Shared compacted summary from in-flight summarization/,
      'turn after group instruction edit must not inject cleared compaction summary',
    );
  } finally {
    await h.cleanup();
  }
});

test('Delayed replySeq in compacted turn never prunes a subsequent retained NO_REPLY turn', async () => {
  const h = createTestHarness();
  try {
    const sessionId = 'gs-delayed-reply';
    const botId = 'bot-delayed';
    const bigBody = 'context-chunk '.repeat(350);
    const messages: GroupMessage[] = [
      {
        id: 'm1',
        groupChatId: 'g-del',
        groupSessionId: sessionId,
        seq: 1,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 1 question: ${bigBody}`,
        createdAt: 1001,
      },
      {
        id: 'm2',
        groupChatId: 'g-del',
        groupSessionId: sessionId,
        seq: 2,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 2 quiet update: ${bigBody}`,
        createdAt: 1002,
      },
      {
        id: 'm3',
        groupChatId: 'g-del',
        groupSessionId: sessionId,
        seq: 3,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 3 follow-up: ${bigBody}`,
        createdAt: 1003,
      },
      {
        id: 'm5',
        groupChatId: 'g-del',
        groupSessionId: sessionId,
        seq: 5,
        sender: { kind: 'bot', botId, displayName: 'Helper' },
        text: `Delayed reply to Turn 1: ${bigBody}`,
        createdAt: 1005,
      },
      {
        id: 'm6',
        groupChatId: 'g-del',
        groupSessionId: sessionId,
        seq: 6,
        sender: { kind: 'bot', botId, displayName: 'Helper' },
        text: `Reply to Turn 3: ${bigBody}`,
        createdAt: 1006,
      },
    ];
    h.store.put<GroupSession>(STORE_TABLES.group_sessions, {
      id: sessionId,
      version: 1,
      groupChatId: 'g-del',
      title: 'Delayed Reply Room',
      nextSeq: 7,
      completedSeq: 6,
      botCursors: {
        [botId]: {
          lastDeliveredSeq: 3,
          summaryVersion: 0,
          harnessEpoch: 0,
          // Turn 1's delayed replySeq (5) is higher than Turn 2's messageSeq (2), and Turn 2 had NO_REPLY (no replySeq).
          deliveredTurns: [{ messageSeqs: [1], replySeq: 5 }, { messageSeqs: [2] }, { messageSeqs: [3], replySeq: 6 }],
        },
      },
      archived: false,
      createdAt: 1000,
      updatedAt: 1006,
    });

    const compactor = createGroupAutoCompactor(
      h.store,
      () => async () => 'Summary of Turn 1 with delayed reply preserved.',
    );
    const res = await compactor.maybeCompactBeforeTurn({
      groupSessionId: sessionId,
      botId,
      botName: 'Helper',
      windowTokens: 4096,
      allMessages: messages,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'system',
      currentUserText: 'next',
    });
    assert.equal(res.compacted, true);
    assert.equal(
      res.compaction?.coveredUntilSeq,
      1,
      'coveredUntilSeq must track trigger messageSeqs, not delayed replySeq 5',
    );

    const updated = h.store.get<GroupSession>(STORE_TABLES.group_sessions, sessionId)!;
    const retainedSeqs = (updated.botCursors[botId]?.deliveredTurns ?? []).map((t) => t.messageSeqs);
    assert.deepEqual(
      retainedSeqs,
      [[2], [3]],
      'retained NO_REPLY turn [2] must not be dropped because Turn 1 had delayed replySeq 5',
    );

    const rebuilt = buildGroupHistoryTurns({
      allMessages: messages,
      cursor: updated.botCursors[botId]!,
      botId,
      coveredUntilSeq: res.compaction?.coveredUntilSeq,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'system',
      currentUserText: 'next',
      windowTokens: 64_000,
    });
    assert.ok(
      rebuilt.some((turn) => turn.role === 'user' && turn.content.includes('Turn 2 quiet update')),
      'buildGroupHistoryTurns must retain Turn 2 after compaction',
    );
  } finally {
    await h.cleanup();
  }
});

test('FLOW_PAUSED settles running run.steps, onlyStepId suppresses step headings, and non-streamed leaf output is preserved', async () => {
  const h = createTestHarness();
  try {
    // 1. FLOW_PAUSED caught inside an active batch settles run.steps so no step stays in `running`
    const pauseFlow = h.domains.handlers['flows.save']!({
      name: 'Pause Step Settlement Flow',
      goal: 'Ensure run.steps settles when FLOW_PAUSED is thrown.',
      output: 'Out',
      executionMode: 'dag',
      steps: [
        {
          id: 'opt_pause',
          title: 'Optional Pause',
          kind: 'instruction',
          instruction: 'Run optional.',
          required: false,
        },
        { id: 'next_step', title: 'Next', kind: 'instruction', instruction: 'Next step.', required: true },
      ],
      edges: [{ from: 'opt_pause', to: 'next_step' }],
    }) as { id: string };

    h.setModel(async () => {
      throw new HostError('FLOW_PAUSED', { flowId: pauseFlow.id });
    });
    const pauseStart = h.domains.handlers['flows.start']!({
      flowId: pauseFlow.id,
      requestId: 'req-pause-steps-settle',
      origin: { kind: 'webhook', webhookId: 'wh-step-settle' },
    }) as { runId: string };
    const pausedRun = await h.waitRun(pauseStart.runId);
    assert.equal(pausedRun.status, 'failed');
    assert.equal(pausedRun.error, 'FLOW_PAUSED');
    assert.ok((pausedRun.steps?.length ?? 0) >= 1, 'expected recorded step entry');
    assert.equal(
      pausedRun.steps?.some((s) => s.status === 'running'),
      false,
      'FLOW_PAUSED must settle every running step record cleanly',
    );
    assert.equal(pausedRun.steps?.[0]?.status, 'failed');
    assert.equal(pausedRun.steps?.[0]?.error, 'FLOW_PAUSED');

    // 2. Solo `onlyStepId` on a multi-step Flow suppresses redundant `### Title` heading
    const soloRun: Run = {
      id: 'run-solo-stream',
      request: {
        requestId: 'req-solo-stream',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-solo-stream' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, soloRun);
    const soloDeltas: string[] = [];
    const soloRes = await h.domains.executeDagFlow!(
      {
        run: soloRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: 'flow-solo-stream',
            onlyStepId: 's1',
            allSteps: [
              { id: 's1', title: 'Fetch', kind: 'instruction', instruction: 'Fetch', required: true },
              { id: 's2', title: 'Draft', kind: 'instruction', instruction: 'Draft', required: true },
            ],
            edges: [{ from: 's1', to: 's2' }],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-solo',
        phase: () => {},
        delta: (chunk) => soloDeltas.push(chunk),
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      async (subExec) => {
        subExec.delta('solo ');
        subExec.delta('output');
        return { text: 'solo output' };
      },
    );
    assert.equal(soloRes.text, 'solo output');
    assert.equal(soloDeltas.join(''), 'solo output', 'onlyStepId solo run must not prepend ### Title heading');

    // 3. Multi-step Flow where upstream streams and leaf is non-streaming (`approval`) still emits leaf output
    const leafRun: Run = {
      id: 'run-nonstream-leaf',
      request: {
        requestId: 'req-nonstream-leaf',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-nonstream-leaf' },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, leafRun);
    const leafDeltas: string[] = [];
    const leafRes = await h.domains.executeDagFlow!(
      {
        run: leafRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: 'flow-nonstream-leaf',
            allSteps: [
              { id: 'prep', title: 'Prepare', kind: 'instruction', instruction: 'Prepare proposal', required: true },
              {
                id: 'approve',
                title: 'Confirm Release',
                kind: 'approval',
                instruction: 'Approve release?',
                required: true,
              },
            ],
            edges: [{ from: 'prep', to: 'approve' }],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-leaf',
        phase: () => {},
        delta: (chunk) => leafDeltas.push(chunk),
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      async (subExec) => {
        subExec.delta('proposal ready');
        return { text: 'proposal ready' };
      },
    );
    assert.equal(leafRes.text, 'Approved by user.');
    assert.equal(
      leafDeltas.join(''),
      '### Prepare\n\nproposal ready\n\n### Confirm Release\n\nApproved by user.',
      'non-streamed leaf step output must still be emitted to execution.delta after upstream streaming',
    );
  } finally {
    await h.cleanup();
  }
});

test('group auto-compaction aborts write when concurrent harnessEpoch bump resets the session', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-group-compact-race-'));
  const store = openWorkspace(join(dir, 'data'));
  try {
    const groupSessionId = 'gs-race-1';
    const botId = 'bot-race-1';
    const messages: GroupMessage[] = [
      {
        id: 'm1',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 1,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 1 ${'detail '.repeat(400)}`,
        createdAt: 1000,
      },
      {
        id: 'm2',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 2,
        sender: { kind: 'bot', botId, displayName: 'Planner' },
        text: `Reply 1 ${'plan '.repeat(400)}`,
        createdAt: 1001,
      },
      {
        id: 'm3',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 3,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 2 ${'detail '.repeat(400)}`,
        createdAt: 1002,
      },
      {
        id: 'm4',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 4,
        sender: { kind: 'bot', botId, displayName: 'Planner' },
        text: `Reply 2 ${'plan '.repeat(400)}`,
        createdAt: 1003,
      },
      {
        id: 'm5',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 5,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Turn 3 ${'detail '.repeat(400)}`,
        createdAt: 1004,
      },
      {
        id: 'm6',
        groupChatId: 'g-race',
        groupSessionId,
        seq: 6,
        sender: { kind: 'bot', botId, displayName: 'Planner' },
        text: `Reply 3 ${'plan '.repeat(400)}`,
        createdAt: 1005,
      },
    ];
    store.put<GroupSession>(STORE_TABLES.group_sessions, {
      id: groupSessionId,
      version: 1,
      groupChatId: 'g-race',
      title: 'Race Room',
      nextSeq: 7,
      completedSeq: 6,
      archived: false,
      botCursors: {
        [botId]: {
          lastDeliveredSeq: 6,
          summaryVersion: 0,
          harnessEpoch: 1,
          deliveredTurns: [
            { messageSeqs: [1], replySeq: 2 },
            { messageSeqs: [3], replySeq: 4 },
            { messageSeqs: [5], replySeq: 6 },
          ],
        },
      },
      createdAt: 1000,
      updatedAt: 1005,
    });

    const compactor = createGroupAutoCompactor(store, () => async () => {
      // Simulate a concurrent group-instruction edit resetting cursors and bumping harnessEpoch.
      const current = store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId)!;
      store.put<GroupSession>(STORE_TABLES.group_sessions, {
        ...current,
        botCursors: {
          [botId]: {
            lastDeliveredSeq: 0,
            summaryVersion: 0,
            harnessEpoch: 2,
          },
        },
        botCompactions: undefined,
        updatedAt: Date.now(),
      });
      return 'Stale summary computed before harness reset and must never be persisted.';
    });

    const result = await compactor.maybeCompactBeforeTurn({
      groupSessionId,
      botId,
      botName: 'Planner',
      windowTokens: 4096,
      allMessages: messages,
      visibleBotIds: new Set([botId]),
      renderedSystem: 'system prompt',
      currentUserText: 'current message',
    });

    assert.equal(result.compacted, false);
    assert.equal(result.compaction, undefined);
    const persisted = store.get<GroupSession>(STORE_TABLES.group_sessions, groupSessionId)!;
    assert.equal(persisted.botCursors[botId]?.harnessEpoch, 2);
    assert.equal(persisted.botCursors[botId]?.lastDeliveredSeq, 0);
    assert.equal(
      persisted.botCompactions?.[botId],
      undefined,
      'stale compaction must not be written back after concurrent harnessEpoch reset',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
