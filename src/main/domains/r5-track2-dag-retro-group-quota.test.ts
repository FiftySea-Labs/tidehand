import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FlowEdge, FlowGraphStep } from '../../shared/flow-graph';
import type { Data, Execution, Item, Models, PreparedRun, Run, Runs } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { parseAntigravityUsageOutput } from '../models/antigravity-quota';
import { resolve as resolveRoute, TABLE as MODEL_TABLE, writeQuota } from '../models/routes';
import { quotaMetrics } from '../models/strategy';
import { createRemoteAclStore } from '../remote/acl';
import { openWorkspace } from '../storage/sqlite';
import { createAttachments } from './attachments';
import { executeDagFlow, type FlowDagStepStreamEvent } from './flow-dag-runner';
import { buildRetrospectivePreparedRun } from './flow-retrospective-evidence';
import {
  boundDagCheckpoint,
  extractResumableCheckpointFromRun,
  loadPriorStepCandidates,
  type FlowDagCheckpoint,
} from './flows/dag-checkpoint';
import type { Flow } from './flows/types';
import { advanceGroupBotCursor } from './group-chat-history';
import { createGroupChats } from './group-chats';
import { createSideQuestion } from './side-question';

function makeFakeRuns(store: ReturnType<typeof openWorkspace>): Runs {
  const runsApi = {
    get: (id: string) => store.get<Run>(STORE_TABLES.runs, id),
    list: () => store.list<Run>(STORE_TABLES.runs),
  };
  return runsApi as unknown as Runs;
}

function makeDagExecution(params: {
  runId: string;
  flowId: string;
  steps: FlowGraphStep[];
  edges: FlowEdge[];
  flowInput?: Data;
  fromStepId?: string;
  definitionVersion?: number;
  resumeFromRunId?: string;
}): Execution {
  const now = Date.now();
  const run: Run = {
    id: params.runId,
    request: {
      requestId: params.runId,
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: params.flowId },
      target: {},
      input: params.flowInput ?? {},
      origin: params.resumeFromRunId ? { resumeFromRunId: params.resumeFromRunId } : undefined,
    },
    status: 'running',
    lastSeq: 0,
    text: '',
    createdAt: now,
    updatedAt: now,
  };
  const prepared: PreparedRun = {
    messages: [{ role: 'system', content: 'You are a DAG executor.' }],
    tools: [],
    sessionMode: 'new_ephemeral',
    metadata: {
      flowId: params.flowId,
      flowGoal: 'Diamond flow test',
      definitionVersion: params.definitionVersion ?? 1,
      allSteps: params.steps,
      edges: params.edges,
      ...(params.fromStepId ? { fromStepId: params.fromStepId } : {}),
      ...(params.resumeFromRunId ? { resumeFromRunId: params.resumeFromRunId } : {}),
    },
  };
  return {
    run,
    prepared,
    signal: new AbortController().signal,
    attempt: () => `att:${params.runId}`,
    delta: () => {},
    phase: () => {},
    callTool: async () => ({}),
    ask: async () => ({}),
  };
}

test('R5-15: diamond DAG hydrates join node cleanly across skipped branches on checkpoint resume and fromStepId, and mergeRunStepResults tracks typedAnswerStripped independently', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-15-'));
  const store = openWorkspace(dir);
  try {
    const runs = makeFakeRuns(store);
    const steps: FlowGraphStep[] = [
      {
        id: 'check',
        title: 'Check',
        kind: 'condition',
        instruction: 'flag == "yes"',
        conditionExpr: 'flag == "yes"',
        required: true,
      },
      { id: 'yesBranch', title: 'Yes Branch', kind: 'instruction', instruction: 'Do yes work', required: true },
      { id: 'noBranch', title: 'No Branch', kind: 'instruction', instruction: 'Do no work', required: true },
      { id: 'join', title: 'Join', kind: 'instruction', instruction: 'Join outputs', required: true },
      { id: 'tail', title: 'Tail', kind: 'instruction', instruction: 'Final step', required: true },
    ];
    const edges: FlowEdge[] = [
      { id: 'e1', from: 'check', to: 'yesBranch', branch: 'yes' },
      { id: 'e2', from: 'check', to: 'noBranch', branch: 'no' },
      { id: 'e3', from: 'yesBranch', to: 'join' },
      { id: 'e4', from: 'noBranch', to: 'join' },
      { id: 'e5', from: 'join', to: 'tail' },
    ];

    // Run 1: check(yes) -> yesBranch(ok) & noBranch(skipped) -> join(ok) -> tail(fails)
    const run1Executed: string[] = [];
    const exec1 = makeDagExecution({
      runId: 'run-diamond-1',
      flowId: 'flow-diamond',
      steps,
      edges,
      flowInput: { flag: 'yes' },
    });
    store.put(STORE_TABLES.runs, exec1.run);
    const res1 = await executeDagFlow({
      store,
      runs,
      execution: exec1,
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        run1Executed.push(sid);
        if (sid === 'tail') return { status: 'failed', error: 'TAIL_TRANSIENT_FAILURE' };
        return { status: 'succeeded', text: `output-of-${sid}` };
      },
    });
    assert.equal(res1.status, 'failed');
    assert.deepEqual(run1Executed, ['yesBranch', 'join', 'tail']);
    // Persist run1 settled state with checkpoint
    const storedRun1 = store.get<Run>(STORE_TABLES.runs, 'run-diamond-1')!;
    store.put<Run>(STORE_TABLES.runs, {
      ...storedRun1,
      status: 'failed',
      result: { ...storedRun1.result, ...(res1.data ?? {}) },
    });

    // Run 2: resume from run1 checkpoint -> check, yesBranch, join MUST hydrate as cached (not re-executed); only tail runs!
    const run2Executed: string[] = [];
    const exec2 = makeDagExecution({
      runId: 'run-diamond-2',
      flowId: 'flow-diamond',
      steps,
      edges,
      flowInput: { flag: 'yes' },
      resumeFromRunId: 'run-diamond-1',
    });
    store.put(STORE_TABLES.runs, exec2.run);
    const res2 = await executeDagFlow({
      store,
      runs,
      execution: exec2,
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        run2Executed.push(sid);
        return { status: 'succeeded', text: `resumed-${sid}` };
      },
    });
    assert.equal(res2.status, 'succeeded');
    assert.deepEqual(run2Executed, ['tail']);
    const run2Steps = (exec2.prepared.metadata?.stepResults ?? {}) as Record<
      string,
      { status: string; cached?: boolean }
    >;
    assert.equal(run2Steps.yesBranch?.status, 'cached');
    assert.equal(run2Steps.noBranch?.status, 'skipped');
    assert.equal(run2Steps.join?.status, 'cached');
    assert.equal(run2Steps.tail?.status, 'succeeded');

    // Persist succeeded run2 so Run 3 can test `fromStepId: 'tail'`
    store.put<Run>(STORE_TABLES.runs, {
      ...store.get<Run>(STORE_TABLES.runs, 'run-diamond-2')!,
      status: 'succeeded',
      result: {
        ...(store.get<Run>(STORE_TABLES.runs, 'run-diamond-2')!.result ?? {}),
        stepResults: run2Steps,
        definitionVersion: 1,
      },
    });

    // Run 3: partial rerun `fromStepId: 'tail'` -> join MUST hydrate from prior run without re-running yesBranch or join!
    const run3Executed: string[] = [];
    const exec3 = makeDagExecution({
      runId: 'run-diamond-3',
      flowId: 'flow-diamond',
      steps,
      edges,
      flowInput: { flag: 'yes' },
      fromStepId: 'tail',
    });
    store.put(STORE_TABLES.runs, exec3.run);
    const res3 = await executeDagFlow({
      store,
      runs,
      execution: exec3,
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        run3Executed.push(sid);
        return { status: 'succeeded', text: `rerun-${sid}` };
      },
    });
    assert.equal(res3.status, 'succeeded');
    assert.deepEqual(run3Executed, ['tail']);

    // Verify independent tracking of outputTruncated vs typedAnswerStripped in dag-checkpoint
    const hugeOutput = 'A'.repeat(24_000);
    const hugeTyped = { bigField: 'B'.repeat(24_000) };
    const bounded = boundDagCheckpoint({
      version: 1,
      runId: 'cp-run',
      flowId: 'flow-cp',
      definitionVersion: 1,
      inputDigest: 'dig-1',
      seq: 2,
      stepResults: {
        s1: {
          status: 'succeeded',
          required: true,
          fingerprint: 'fp-s1',
          output: hugeOutput,
          typedAnswer: hugeTyped,
        },
      },
      values: {},
      updatedAt: Date.now(),
    });
    assert.deepEqual(bounded.truncatedStepIds, ['s1']);
    assert.deepEqual(bounded.typedAnswerStrippedStepIds, ['s1']);

    // Live stepResults recovers full output ONLY (typedAnswer still missing) -> MUST remain in truncatedStepIds!
    const runWithPartialRecovery: Run = {
      id: 'cp-run',
      request: { requestId: 'cp-run', trigger: 'flow_manual', executor: { kind: 'flow', id: 'flow-cp' }, target: {} },
      status: 'failed',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
      result: {
        dagCheckpoint: bounded as unknown as Data,
        stepResults: {
          s1: {
            status: 'succeeded',
            required: true,
            fingerprint: 'fp-s1',
            output: hugeOutput,
          },
        },
      },
    };
    const extractedPartial = extractResumableCheckpointFromRun(runWithPartialRecovery, 'flow-cp') as FlowDagCheckpoint;
    assert.deepEqual(extractedPartial.truncatedStepIds, ['s1']);
    assert.deepEqual(extractedPartial.typedAnswerStrippedStepIds, ['s1']);

    // When live stepResults recovers BOTH output and typedAnswer -> clears truncatedStepIds cleanly!
    const runWithFullRecovery: Run = {
      ...runWithPartialRecovery,
      result: {
        dagCheckpoint: bounded as unknown as Data,
        stepResults: {
          s1: {
            status: 'succeeded',
            required: true,
            fingerprint: 'fp-s1',
            output: hugeOutput,
            typedAnswer: hugeTyped,
          },
        },
      },
    };
    const extractedFull = extractResumableCheckpointFromRun(runWithFullRecovery, 'flow-cp') as FlowDagCheckpoint;
    assert.equal(extractedFull.truncatedStepIds, undefined);
    assert.equal(extractedFull.typedAnswerStrippedStepIds, undefined);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-27: parallel fan-out wave flushes per-step deltas without interleaving and answerSpec retries suppress unvalidated draft deltas', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-27-'));
  const store = openWorkspace(dir);
  try {
    const runs = makeFakeRuns(store);
    // 1. Parallel fan-out: stepA and stepB run concurrently, emit overlapping chunks
    const parallelSteps: FlowGraphStep[] = [
      { id: 'stepA', title: 'Branch A', kind: 'instruction', instruction: 'Run A', required: true },
      { id: 'stepB', title: 'Branch B', kind: 'instruction', instruction: 'Run B', required: true },
    ];
    const events: FlowDagStepStreamEvent[] = [];
    const execP = makeDagExecution({ runId: 'run-par-1', flowId: 'flow-par', steps: parallelSteps, edges: [] });
    store.put(STORE_TABLES.runs, execP.run);
    const resP = await executeDagFlow({
      store,
      runs,
      execution: execP,
      streamHooks: { onStepDelta: (ev) => events.push(ev) },
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        sub.delta(`${sid}-part1 `);
        await new Promise((r) => setTimeout(r, sid === 'stepA' ? 25 : 5));
        sub.delta(`${sid}-part2`);
        return { status: 'succeeded', text: `${sid}-part1 ${sid}-part2` };
      },
    });
    assert.equal(resP.status, 'succeeded');
    // Events must be grouped contiguously by step (no A, B, A, B interleaving!)
    assert.deepEqual(
      events.map((e) => `${e.stepId}:${e.chunk}`),
      ['stepA:stepA-part1 ', 'stepA:stepA-part2', 'stepB:stepB-part1 ', 'stepB:stepB-part2'],
    );

    // 2. answerSpec validation retry suppresses invalid attempt deltas until validated
    const typedSteps: FlowGraphStep[] = [
      {
        id: 'extract',
        title: 'Extract JSON',
        kind: 'instruction',
        instruction: 'Return score',
        answerSpec: 'score: number',
        required: true,
      },
    ];
    const typedEvents: FlowDagStepStreamEvent[] = [];
    let attemptNum = 0;
    const execT = makeDagExecution({ runId: 'run-typed-1', flowId: 'flow-typed', steps: typedSteps, edges: [] });
    store.put(STORE_TABLES.runs, execT.run);
    const resT = await executeDagFlow({
      store,
      runs,
      execution: execT,
      streamHooks: { onStepDelta: (ev) => typedEvents.push(ev) },
      executeModelStep: async (sub) => {
        attemptNum += 1;
        if (attemptNum === 1) {
          sub.delta('INVALID DRAFT {"score":"not-a-number"}');
          return { status: 'succeeded', text: 'INVALID DRAFT {"score":"not-a-number"}' };
        }
        sub.delta('{"score": 99}');
        return { status: 'succeeded', text: '{"score": 99}' };
      },
    });
    assert.equal(resT.status, 'succeeded');
    assert.equal(attemptNum, 2);
    assert.deepEqual(
      typedEvents.map((e) => e.chunk),
      ['{"score": 99}'],
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-16: Flow retrospective redacts and compacts stepResults after prunedSteps, Antigravity multi-pool quota isolates Gemini from Claude/GPT exhaustion, and Side Question redacts secrets + injects workspace instructions', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-16-'));
  const store = openWorkspace(dir);
  try {
    // 1. Flow retrospective evidence redacts secrets and keeps prunedSteps visible before compact stepResults
    const fakeSecret = 'sk-proj-SECRETTOKEN1234567890ABCDEFGHIJ';
    const flow: Flow = {
      id: 'flow-retro',
      version: 2,
      name: 'Retro Flow',
      goal: 'Test retro',
      inputFields: [],
      output: 'Report',
      completion: 'Done',
      executionMode: 'dag',
      archived: false,
      createdAt: Date.now() - 20_000,
      updatedAt: Date.now() - 20_000,
      steps: [
        { id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Fetch', required: true },
        { id: 's2', title: 'Step 2', kind: 'instruction', instruction: 'Fail', required: true },
      ],
      edges: [{ id: 'e1', from: 's1', to: 's2' }],
    };
    const failedRun: Run = {
      id: 'failed-run-1',
      request: {
        requestId: 'failed-run-1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: {},
      },
      status: 'failed',
      error: 'FLOW_STEP_FAILED',
      lastSeq: 1,
      text: '',
      createdAt: Date.now() - 10_000,
      updatedAt: Date.now() - 5_000,
      steps: [
        {
          id: 'dag:s2:1',
          kind: 'tool',
          name: 'Step 2',
          label: 'Step 2',
          status: 'failed',
          startedAt: Date.now() - 9_000,
          error: 'HTTP_500',
          errorDetail: 'Diagnostic sentinel',
        },
      ],
      result: {
        stepResults: {
          s1: { status: 'succeeded', required: true, output: `HUGE_OK_${'X'.repeat(5_000)} token=${fakeSecret}` },
          s2: {
            status: 'failed',
            required: true,
            error: `Upstream rejected ${fakeSecret}`,
            output: `Secret leak ${fakeSecret}`,
          },
        },
      },
    };
    store.put(STORE_TABLES.runs, failedRun);
    const retroRun: Run = {
      id: 'retro-run-1',
      request: {
        requestId: 'retro-run-1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: {},
        origin: { triggeringRunIds: ['failed-run-1'], triggerReason: 'consecutive_failures' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const preparedRetro = buildRetrospectivePreparedRun({
      store,
      run: retroRun,
      flow,
      language: 'en',
      resolveMcpTool: () => ({ found: false }),
      nowMs: Date.now(),
    });
    const evidenceText = preparedRetro.messages[1]?.content ?? '';
    assert.equal(evidenceText.includes(fakeSecret), false, 'raw secret must be redacted from stepResults');
    assert.equal(evidenceText.includes('HUGE_OK_'), false, 'succeeded step huge output must not bloat evidence');
    assert.ok(evidenceText.includes('Diagnostic sentinel'), 'prunedSteps diagnostic must survive budget clipping');
    assert.ok(evidenceText.indexOf('"prunedSteps"') < evidenceText.indexOf('"stepResults"'));

    // 2. Antigravity multi-pool quota: Claude/GPT exhausted does NOT block Gemini
    const now = Date.now();
    const multiPoolQuota = parseAntigravityUsageOutput(
      JSON.stringify({
        status: 'SUCCESS',
        command: {
          data: {
            groups: [
              {
                name: 'Gemini Models',
                models: ['gemini-2.5-pro', 'gemini-2.5-flash'],
                buckets: [
                  { window: '5h', remaining_fraction: 0.92, reset_time: new Date(now + 5 * 3600_000).toISOString() },
                ],
              },
              {
                name: 'Claude and GPT models',
                models: ['claude-sonnet-4-6', 'gpt-5'],
                buckets: [
                  { window: '5h', remaining_fraction: 0, reset_time: new Date(now + 4 * 3600_000).toISOString() },
                ],
              },
            ],
          },
        },
      }),
      now,
    );
    assert.ok(multiPoolQuota);
    assert.equal(multiPoolQuota.blocked, false);
    assert.equal(quotaMetrics(multiPoolQuota, now, 'gemini-2.5-pro').blocked, false);
    assert.equal(quotaMetrics(multiPoolQuota, now, 'gemini-2.5-pro').headroom, 92);
    assert.equal(quotaMetrics(multiPoolQuota, now, 'claude-sonnet-4-6').blocked, true);

    // End-to-end route resolution with Antigravity multi-pool quota
    const agyConn = {
      id: 'agy-conn-1',
      version: 1,
      name: 'Antigravity',
      kind: 'antigravity' as const,
      enabled: true,
      identityEpoch: 1,
      configStatus: 'passed' as const,
      catalogStatus: 'passed' as const,
      authStatus: 'passed' as const,
    };
    store.put(MODEL_TABLE.connection, agyConn);
    writeQuota(store, agyConn, multiPoolQuota);
    store.put(MODEL_TABLE.model, {
      id: 'm-gem',
      connectionId: 'agy-conn-1',
      identityEpoch: 1,
      modelId: 'gemini-2.5-pro',
      modelKey: 'antigravity/gemini-2.5-pro',
      available: true,
      verified: true,
      configured: true,
      efforts: [],
    });
    store.put(MODEL_TABLE.model, {
      id: 'm-cld',
      connectionId: 'agy-conn-1',
      identityEpoch: 1,
      modelId: 'claude-sonnet-4-6',
      modelKey: 'antigravity/claude-sonnet-4-6',
      available: true,
      verified: true,
      configured: true,
      efforts: [],
    });

    const geminiResolved = resolveRoute(store, {
      kind: 'direct',
      connectionId: 'agy-conn-1',
      modelId: 'gemini-2.5-pro',
    });
    assert.ok(geminiResolved.picked);
    assert.equal(geminiResolved.candidates[0]?.modelId, 'gemini-2.5-pro');
    assert.equal(geminiResolved.candidates[0]?.status, 'eligible');

    const claudeResolved = resolveRoute(store, {
      kind: 'direct',
      connectionId: 'agy-conn-1',
      modelId: 'claude-sonnet-4-6',
    });
    assert.equal(claudeResolved.picked, undefined);
    assert.equal(claudeResolved.candidates[0]?.reason, 'MODEL_QUOTA_EXHAUSTED');

    // 3. Side Question redacts inline secrets from transcript and includes bounded redacted AGENTS.md
    const wsDir = join(dir, 'bot-workspace');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'AGENTS.md'), `Always reply in bullet points.\nDo not leak ${fakeSecret}\n`);
    store.put('bots', {
      id: 'bot-sq',
      name: 'Helper',
      role: 'Assistant',
      workspacePath: wsDir,
    });
    store.put('bot_sessions', { id: 'sess-sq', botId: 'bot-sq', title: 'Main Chat' });
    store.put('messages', {
      id: 'msg-sq-1',
      botId: 'bot-sq',
      sessionId: 'sess-sq',
      seq: 1,
      role: 'user',
      text: `My token is ${fakeSecret} please check`,
    });

    let capturedSideSystem = '';
    const fakeModels = {
      execute: async (exec: Execution) => {
        capturedSideSystem = exec.prepared.messages[0]?.content ?? '';
        return { status: 'succeeded', text: 'Side answer ok' };
      },
    } as unknown as Models;
    const sideQ = createSideQuestion(store, fakeModels);
    const sideRes = await sideQ.ask({ botId: 'bot-sq', sessionId: 'sess-sq', question: 'What are the rules?' });
    assert.equal(sideRes.answer, 'Side answer ok');
    assert.equal(capturedSideSystem.includes(fakeSecret), false);
    assert.ok(capturedSideSystem.includes('[REDACTED]'));
    assert.ok(capturedSideSystem.includes('Always reply in bullet points.'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-26: group chat omits duplicate triggerMessage from <group_transcript>, re-freezes snapshots under new harnessEpoch after compaction, and drops renderedUserContent persistence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-26-'));
  const store = openWorkspace(dir);
  try {
    const attachments = createAttachments(store, join(dir, 'att'));
    let memoryEpoch = 1;
    let memoryItems = [
      {
        id: 'mem-1',
        botId: 'bot-1',
        version: 1,
        tier: 'essential' as const,
        text: 'Prefers concise answers',
        createdAt: 1000,
        updatedAt: 1000,
      },
    ];
    let compactCalls = 0;

    store.put('bots', {
      id: 'bot-1',
      version: 1,
      name: 'Planner',
      role: 'Plan tasks',
      selection: { kind: 'direct', connectionId: 'c1', modelId: 'small-model' },
    });
    store.put('bots', {
      id: 'bot-2',
      version: 1,
      name: 'Reviewer',
      role: 'Review tasks',
    });
    store.put(STORE_TABLES.models, {
      id: 'm-small',
      connectionId: 'c1',
      modelId: 'small-model',
      contextWindow: 4096,
      available: true,
    });

    const runs = {
      start: () => ({ id: 'dummy' }),
      get: (id: string) => store.get<Run>(STORE_TABLES.runs, id),
    } as unknown as Runs;

    const groupChats = createGroupChats(
      store,
      runs,
      () => ({ epoch: memoryEpoch, items: memoryItems, essentialItems: memoryItems, searchableCount: 0 }),
      attachments,
      {
        getCompactionSummarizer: () => async () => {
          compactCalls += 1;
          return 'Compacted prior group rounds.';
        },
      },
    );

    const created = groupChats.handlers['groupChats.save']({
      name: 'Dev Group',
      memberBotIds: ['bot-1', 'bot-2'],
    }) as { id: string };
    const session = groupChats.handlers['groupChats.sessions.create']({ groupChatId: created.id }) as { id: string };

    // Seed two prior messages plus the trigger message
    const m1 = {
      id: 'gm-1',
      groupChatId: created.id,
      groupSessionId: session.id,
      seq: 1,
      sender: { kind: 'user' as const, displayName: 'Alice' },
      text: 'Earlier context message',
      createdAt: 1000,
    };
    const m2 = {
      id: 'gm-2',
      groupChatId: created.id,
      groupSessionId: session.id,
      seq: 2,
      sender: { kind: 'user' as const, displayName: 'Alice' },
      text: 'UNIQUE_TRIGGER_PROMPT_TOKEN',
      createdAt: 2000,
    };
    store.put(STORE_TABLES.group_messages, m1);
    store.put(STORE_TABLES.group_messages, m2);
    store.put(STORE_TABLES.group_sessions, {
      ...store.get<Item>(STORE_TABLES.group_sessions, session.id)!,
      lastSeq: 2,
    });

    const run1: Run = {
      id: 'grun-1',
      request: {
        requestId: 'grun-1',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: created.id, groupSessionId: session.id, groupRoundId: 'round-1' },
        input: { messageId: m2.id, text: m2.text },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 2000,
      updatedAt: 2000,
    };
    const prep1 = await groupChats.prepare(run1);
    const userPrompt1 = prep1.messages[prep1.messages.length - 1]!.content;
    // m1 appears in <group_transcript>, while m2 (triggerMessage) appears ONLY once under Latest request (not duplicated in <group_transcript>)
    assert.ok(userPrompt1.includes('Earlier context message'));
    const occurrences = userPrompt1.split('UNIQUE_TRIGGER_PROMPT_TOKEN').length - 1;
    assert.equal(occurrences, 1, 'triggerMessage must not be duplicated in <group_transcript> and Latest request');
    assert.deepEqual(prep1.metadata?.deliveredSeqs, [1, 2]);
    assert.equal(prep1.metadata?.nextCursorSeq, 2);
    assert.equal(prep1.metadata?.deliveredUserContent, userPrompt1);

    // Advance cursor and verify renderedUserContent is not stored
    const nextCursor = advanceGroupBotCursor(
      undefined,
      { nextCursorSeq: 2, deliveredSeqs: [1, 2], deliveredUserContent: 'should-not-be-persisted' },
      3,
    );
    assert.equal(nextCursor.deliveredTurns?.[0]?.renderedUserContent, undefined);

    // Trigger compaction on next turn and verify memory snapshot is re-frozen under updated harnessEpoch (no KV bust on subsequent turn)
    let curSeq = 3;
    const deliveredTurns = [];
    for (let i = 0; i < 12; i++) {
      const uSeq = curSeq++;
      const rSeq = curSeq++;
      store.put(STORE_TABLES.group_messages, {
        id: `gm-u-${uSeq}`,
        groupChatId: created.id,
        groupSessionId: session.id,
        seq: uSeq,
        sender: { kind: 'user', displayName: 'Alice' },
        text: `Long discussion turn ${i}: ${'word '.repeat(220)}`,
        createdAt: 3000 + uSeq,
      });
      store.put(STORE_TABLES.group_messages, {
        id: `gm-r-${rSeq}`,
        groupChatId: created.id,
        groupSessionId: session.id,
        seq: rSeq,
        sender: { kind: 'bot', botId: 'bot-1', displayName: 'Planner' },
        text: `Detailed reply ${i}: ${'detail '.repeat(180)}`,
        createdAt: 3000 + rSeq,
      });
      deliveredTurns.push({ messageSeqs: [uSeq], replySeq: rSeq });
    }
    const triggerSeq = curSeq++;
    store.put(STORE_TABLES.group_messages, {
      id: `gm-trig-${triggerSeq}`,
      groupChatId: created.id,
      groupSessionId: session.id,
      seq: triggerSeq,
      sender: { kind: 'user', displayName: 'Alice' },
      text: 'Trigger compaction now',
      createdAt: 9000,
    });
    store.put(STORE_TABLES.group_sessions, {
      ...store.get<Item>(STORE_TABLES.group_sessions, session.id)!,
      lastSeq: triggerSeq,
      botCursors: {
        'bot-1': {
          lastDeliveredSeq: triggerSeq - 1,
          summaryVersion: 0,
          harnessEpoch: 0,
          deliveredTurns,
        },
      },
    });

    // Update memory BEFORE compaction turn so epoch 1 freezes the new memory immediately
    memoryEpoch = 2;
    memoryItems = [
      ...memoryItems,
      {
        id: 'mem-2',
        botId: 'bot-1',
        version: 1,
        tier: 'essential',
        text: 'NEW_MEMORY_FOR_EPOCH_1',
        createdAt: 5000,
        updatedAt: 5000,
      },
    ];

    const compactTurnRun: Run = {
      id: 'grun-compact',
      request: {
        requestId: 'grun-compact',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: created.id, groupSessionId: session.id, groupRoundId: 'round-c' },
        input: { messageId: `gm-trig-${triggerSeq}`, text: 'Trigger compaction now' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 9000,
      updatedAt: 9000,
    };
    const prepCompacted = await groupChats.prepare(compactTurnRun);
    assert.equal(compactCalls, 1);
    const sysCompacted = prepCompacted.messages[0]!.content;
    assert.ok(
      sysCompacted.includes('NEW_MEMORY_FOR_EPOCH_1'),
      'compaction turn must re-freeze memory under new harnessEpoch',
    );

    // Subsequent turn on the same new harnessEpoch must produce byte-identical system prompt (KV cache hit!)
    const nextTriggerSeq = curSeq++;
    store.put(STORE_TABLES.group_messages, {
      id: `gm-trig-${nextTriggerSeq}`,
      groupChatId: created.id,
      groupSessionId: session.id,
      seq: nextTriggerSeq,
      sender: { kind: 'user', displayName: 'Alice' },
      text: 'Follow-up after compaction',
      createdAt: 10_000,
    });
    const followUpRun: Run = {
      id: 'grun-after-compact',
      request: {
        requestId: 'grun-after-compact',
        trigger: 'group_message',
        executor: { kind: 'bot', id: 'bot-1' },
        target: { groupChatId: created.id, groupSessionId: session.id, groupRoundId: 'round-d' },
        input: { messageId: `gm-trig-${nextTriggerSeq}`, text: 'Follow-up after compaction' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: 10_000,
      updatedAt: 10_000,
    };
    const prepAfter = await groupChats.prepare(followUpRun);
    assert.equal(
      prepAfter.messages[0]!.content,
      sysCompacted,
      'post-compaction turn must preserve byte-identical system prefix',
    );
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-CR-P0-2: side-question gates AGENTS.md strictly to Owner or workspaceBrowseAndDiff principals and propagates authoritative origin', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-cr-p0-2-'));
  const store = openWorkspace(dir);
  try {
    const wsDir = join(dir, 'ws');
    const { mkdirSync } = await import('node:fs');
    mkdirSync(wsDir, { recursive: true });
    writeFileSync(join(wsDir, 'AGENTS.md'), 'OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ\n');
    store.put('bots', {
      id: 'bot-sq-acl',
      name: 'Helper',
      role: 'Assistant',
      workspacePath: wsDir,
    });
    store.put('bot_sessions', { id: 'sess-sq-acl', botId: 'bot-sq-acl', title: 'Shared Chat' });

    const aclStore = createRemoteAclStore(store);
    const restrictedMember = aclStore.savePrincipal({
      displayName: 'Guest Viewer',
      preset: 'family',
      capabilities: { workspaceBrowseAndDiff: false },
    });
    const workspaceMember = aclStore.savePrincipal({
      displayName: 'Trusted Collaborator',
      preset: 'custom',
      capabilities: { workspaceBrowseAndDiff: true },
    });

    const captured: Array<{ system: string; origin?: Data; nonOwner?: unknown }> = [];
    const fakeModels = {
      execute: async (exec: Execution) => {
        captured.push({
          system: exec.prepared.messages[0]?.content ?? '',
          origin: exec.run.request.origin,
          nonOwner: exec.prepared.metadata?.nonOwner,
        });
        return { status: 'succeeded', text: 'ok' };
      },
    } as unknown as Models;
    const sideQ = createSideQuestion(store, fakeModels);

    // 1. Local Owner (no origin) -> receives AGENTS.md
    await sideQ.ask({ botId: 'bot-sq-acl', sessionId: 'sess-sq-acl', question: 'q1' });
    assert.ok(captured[0]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'));
    assert.equal(captured[0]?.nonOwner, undefined);

    // 2. Remote non-owner without workspaceBrowseAndDiff -> MUST NOT receive AGENTS.md, propagates origin
    const restrictedOrigin = { kind: 'remote_mobile', principalId: restrictedMember.id };
    await sideQ.ask({
      botId: 'bot-sq-acl',
      sessionId: 'sess-sq-acl',
      question: 'q2',
      origin: restrictedOrigin,
    });
    assert.equal(captured[1]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'), false);
    assert.deepEqual(captured[1]?.origin, restrictedOrigin);
    assert.equal(captured[1]?.nonOwner, true);

    // 3. Remote non-owner WITH workspaceBrowseAndDiff: true -> receives AGENTS.md, propagates origin
    const collabOrigin = { kind: 'remote_mobile', principalId: workspaceMember.id };
    await sideQ.ask({
      botId: 'bot-sq-acl',
      sessionId: 'sess-sq-acl',
      question: 'q3',
      origin: collabOrigin,
    });
    assert.ok(captured[2]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'));
    assert.deepEqual(captured[2]?.origin, collabOrigin);
    assert.equal(captured[2]?.nonOwner, true);

    // 4. Unknown remote principal (fail-closed) -> MUST NOT receive AGENTS.md
    await sideQ.ask({
      botId: 'bot-sq-acl',
      sessionId: 'sess-sq-acl',
      question: 'q4',
      origin: { kind: 'remote_mobile', principalId: 'principal-does-not-exist' },
    });
    assert.equal(captured[3]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'), false);
    assert.equal(captured[3]?.nonOwner, true);

    // 5. External IM group (even with isOwner: true) -> MUST NOT receive AGENTS.md
    const extGroupOrigin = { kind: 'channel', channelId: 'ch-1', chatType: 'group', isOwner: true };
    await sideQ.ask({
      botId: 'bot-sq-acl',
      sessionId: 'sess-sq-acl',
      question: 'q5',
      origin: extGroupOrigin,
    });
    assert.equal(captured[4]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'), false);
    assert.deepEqual(captured[4]?.origin, extGroupOrigin);

    // 6. External IM non-owner DM -> MUST NOT receive AGENTS.md
    const extDmOrigin = { kind: 'channel', channelId: 'ch-1', chatType: 'dm', isOwner: false };
    await sideQ.ask({
      botId: 'bot-sq-acl',
      sessionId: 'sess-sq-acl',
      question: 'q6',
      origin: extDmOrigin,
    });
    assert.equal(captured[5]?.system.includes('OWNER_ONLY_WORKSPACE_GUIDELINE_XYZ'), false);
    assert.deepEqual(captured[5]?.origin, extDmOrigin);
    assert.equal(captured[5]?.nonOwner, true);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-CR-P1-1 & P1-2: fromStepId skips inactive branch despite historical candidate on opposite branch, and loadPriorStepCandidates enforces typedAnswerStrippedStepIds fail-closed', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-cr-p1-1-2-'));
  const store = openWorkspace(dir);
  try {
    const runs = makeFakeRuns(store);
    const steps: FlowGraphStep[] = [
      {
        id: 'check',
        title: 'Check',
        kind: 'condition',
        instruction: 'flag == "yes"',
        conditionExpr: 'flag == "yes"',
        required: true,
      },
      { id: 'yesBranch', title: 'Yes Branch', kind: 'instruction', instruction: 'Do yes work', required: true },
      { id: 'noBranch', title: 'No Branch', kind: 'instruction', instruction: 'Do no work', required: true },
      { id: 'join', title: 'Join', kind: 'instruction', instruction: 'Join outputs', required: true },
      { id: 'tail', title: 'Tail', kind: 'instruction', instruction: 'Final step', required: true },
    ];
    const edges: FlowEdge[] = [
      { id: 'e1', from: 'check', to: 'yesBranch', branch: 'yes' },
      { id: 'e2', from: 'check', to: 'noBranch', branch: 'no' },
      { id: 'e3', from: 'yesBranch', to: 'join' },
      { id: 'e4', from: 'noBranch', to: 'join' },
      { id: 'e5', from: 'join', to: 'tail' },
    ];

    // Historical older run #1 (same defVersion & inputDigest) where `noBranch` had succeeded
    const execHist = makeDagExecution({
      runId: 'run-hist-no',
      flowId: 'flow-branch-switch',
      steps,
      edges,
      flowInput: { flag: 'yes' },
    });
    // First run the real yes-path to get real fingerprints & inputDigest
    store.put(STORE_TABLES.runs, execHist.run);
    const resYes = await executeDagFlow({
      store,
      runs,
      execution: execHist,
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        if (sid === 'tail') return { status: 'failed', error: 'TAIL_FAIL' };
        return { status: 'succeeded', text: `yes-path-${sid}` };
      },
    });
    const yesRunStored = store.get<Run>(STORE_TABLES.runs, 'run-hist-no')!;
    const realDigest = String(resYes.data?.inputDigest ?? '');
    const now = Date.now();
    // Seed an older historical run (createdAt = now - 10_000) where noBranch had status: 'succeeded'
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-older-opposite',
      request: {
        requestId: 'run-older-opposite',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-branch-switch' },
        target: {},
        input: { flag: 'yes' },
      },
      status: 'succeeded',
      lastSeq: 1,
      text: 'old-no-path',
      createdAt: now - 10_000,
      endedAt: now - 9_000,
      updatedAt: now - 9_000,
      result: {
        definitionVersion: 1,
        inputDigest: realDigest,
        stepResults: {
          noBranch: { status: 'succeeded', required: true, output: 'old-no-output', fingerprint: 'old-fp-no' },
        },
      },
    });
    // Save the newer yes-path run (endedAt = now)
    store.put<Run>(STORE_TABLES.runs, {
      ...yesRunStored,
      status: 'failed',
      endedAt: now,
      updatedAt: now,
      result: { ...yesRunStored.result, ...(resYes.data ?? {}) },
    });

    // Now rerun `fromStepId: 'tail'` -> noBranch MUST be deterministically skipped despite run-older-opposite
    // having `noBranch: succeeded`, allowing `join` to hydrate as cached so ONLY `tail` runs!
    const rerunExecuted: string[] = [];
    const execRerun = makeDagExecution({
      runId: 'run-from-tail-switch',
      flowId: 'flow-branch-switch',
      steps,
      edges,
      flowInput: { flag: 'yes' },
      fromStepId: 'tail',
    });
    store.put(STORE_TABLES.runs, execRerun.run);
    const resRerun = await executeDagFlow({
      store,
      runs,
      execution: execRerun,
      executeModelStep: async (sub) => {
        const sid = String(sub.prepared.metadata?.activeDagStepId);
        rerunExecuted.push(sid);
        return { status: 'succeeded', text: `rerun-${sid}` };
      },
    });
    assert.equal(resRerun.status, 'succeeded');
    assert.deepEqual(rerunExecuted, ['tail']);
    const rerunSteps = (execRerun.prepared.metadata?.stepResults ?? {}) as Record<string, { status: string }>;
    assert.equal(rerunSteps.yesBranch?.status, 'cached');
    assert.equal(rerunSteps.noBranch?.status, 'skipped');
    assert.equal(rerunSteps.join?.status, 'cached');

    // P1-2: loadPriorStepCandidates passes checkpoint.typedAnswerStrippedStepIds to mergeRunStepResults
    const cpWithBoth = boundDagCheckpoint({
      version: 1,
      runId: 'run-typed-strip',
      flowId: 'flow-typed-strip',
      definitionVersion: 1,
      inputDigest: 'digest-ts',
      seq: 1,
      stepResults: {
        s1: {
          status: 'succeeded',
          required: true,
          fingerprint: 'fp-s1',
          output: 'A'.repeat(20_000),
          typedAnswer: { huge: 'B'.repeat(200_000) },
        },
      },
      values: {},
      updatedAt: now,
    });
    assert.ok(cpWithBoth.truncatedStepIds?.includes('s1'));
    assert.ok(cpWithBoth.typedAnswerStrippedStepIds?.includes('s1'));

    // Live stepResults recovers full output ONLY (missing typedAnswer) -> MUST fail closed!
    store.put<Run>(STORE_TABLES.runs, {
      id: 'run-typed-strip',
      request: {
        requestId: 'run-typed-strip',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: 'flow-typed-strip' },
        target: {},
        input: {},
      },
      status: 'failed',
      lastSeq: 1,
      text: '',
      createdAt: now,
      updatedAt: now,
      result: {
        definitionVersion: 1,
        inputDigest: 'digest-ts',
        dagCheckpoint: cpWithBoth,
        stepResults: {
          s1: {
            status: 'succeeded',
            required: true,
            fingerprint: 'fp-s1',
            output: 'A'.repeat(20_000),
          },
        },
      },
    });
    const failedClosed = loadPriorStepCandidates({
      store,
      flowId: 'flow-typed-strip',
      currentRunId: 'run-next',
      definitionVersion: 1,
      inputDigest: 'digest-ts',
    });
    assert.equal(failedClosed.strict.s1, undefined);
    assert.equal(failedClosed.anyVersion.s1, undefined);

    // Once live stepResults recovers BOTH output and typedAnswer -> s1 is recovered cleanly!
    store.put<Run>(STORE_TABLES.runs, {
      ...store.get<Run>(STORE_TABLES.runs, 'run-typed-strip')!,
      result: {
        definitionVersion: 1,
        inputDigest: 'digest-ts',
        dagCheckpoint: cpWithBoth,
        stepResults: {
          s1: {
            status: 'succeeded',
            required: true,
            fingerprint: 'fp-s1',
            output: 'A'.repeat(20_000),
            typedAnswer: { huge: 'recovered' },
          },
        },
      },
    });
    const recovered = loadPriorStepCandidates({
      store,
      flowId: 'flow-typed-strip',
      currentRunId: 'run-next',
      definitionVersion: 1,
      inputDigest: 'digest-ts',
    });
    assert.deepEqual(recovered.strict.s1?.state.typedAnswer, { huge: 'recovered' });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('R5-CR-P1-3 & P2-4: quotaMetrics two-stage prefix/pool matching + stale blocked reset clearing, and retrospective evidence prioritizes failed steps beyond 20', () => {
  const now = 2_000_000_000_000;
  const future = now + 3_600_000;
  const past = now - 60_000;

  // 1. Two-stage model scope matching with provider prefixes (`google/`, `models/`, `anthropic/`, `openai/`) + pool fallback
  const multiPoolQuota = {
    observedAt: now,
    credits: false,
    blocked: true,
    windows: [
      { label: 'Gemini 5h', pool: 'gemini' as const, models: ['gemini-2.5-pro'], remaining: 0, resetsAt: future },
      {
        label: 'Claude/GPT 5h',
        pool: 'claude_gpt' as const,
        models: ['claude-sonnet-4-5'],
        remaining: 75,
        resetsAt: future,
      },
    ],
  };
  // Stage 1 prefix strip matches explicit window.models
  assert.equal(quotaMetrics(multiPoolQuota, now, 'google/gemini-2.5-pro').blocked, true);
  assert.equal(quotaMetrics(multiPoolQuota, now, 'models/gemini-2.5-pro').blocked, true);
  assert.equal(quotaMetrics(multiPoolQuota, now, 'anthropic/claude-sonnet-4-5').blocked, false);
  assert.equal(quotaMetrics(multiPoolQuota, now, 'anthropic/claude-sonnet-4-5').headroom, 75);
  // Stage 2 fallback to window.pool when modelId is not explicitly listed in window.models
  assert.equal(quotaMetrics(multiPoolQuota, now, 'gemini-2.5-flash').blocked, true);
  assert.equal(quotaMetrics(multiPoolQuota, now, 'openai/gpt-5').blocked, false);
  assert.equal(quotaMetrics(multiPoolQuota, now, 'openai/gpt-5').headroom, 75);

  // 2. Stale connection-level quota.blocked = true must NOT block models when matching windows have reset or have remaining > 0
  const postResetQuota = {
    observedAt: now - 300_000,
    credits: false,
    blocked: true,
    windows: [
      { label: 'Gemini 5h', pool: 'gemini' as const, models: ['gemini-2.5-pro'], remaining: 0, resetsAt: past },
      {
        label: 'Claude/GPT 5h',
        pool: 'claude_gpt' as const,
        models: ['claude-sonnet-4-5'],
        remaining: 75,
        resetsAt: future,
      },
    ],
  };
  assert.equal(quotaMetrics(postResetQuota, now, 'claude-sonnet-4-5').blocked, false);
  assert.equal(quotaMetrics(postResetQuota, now, 'gemini-2.5-pro').blocked, false);

  // Unscoped spend-control connection block with active window still blocks
  const codexSpendBlock = {
    observedAt: now,
    credits: false,
    blocked: true,
    windows: [{ remaining: 50, resetsAt: future, minutes: 300 }],
  };
  assert.equal(quotaMetrics(codexSpendBlock, now, 'gpt-5.4').blocked, true);

  // 3. P2-4: Retrospective evidence retains failed/unknown steps beyond the first 20 steps
  const dir = mkdtempSync(join(tmpdir(), 'th-r5-cr-p2-4-'));
  const store = openWorkspace(dir);
  try {
    const stepResults: Record<string, unknown> = {};
    for (let i = 1; i <= 24; i++) {
      stepResults[`step-${i}`] = { status: 'succeeded', output: `ok-${i}` };
    }
    stepResults['step-25'] = { status: 'failed', error: 'STEP_25_BOOM', output: 'fatal details' };
    const flow: Flow = {
      id: 'flow-25-steps',
      version: 1,
      name: 'Large Flow',
      goal: 'Run 25 steps',
      inputFields: [],
      output: 'Report',
      completion: 'Done',
      executionMode: 'dag',
      steps: [],
      definitionVersion: 1,
      archived: false,
      createdAt: now,
      updatedAt: now,
    };
    const failedRun: Run = {
      id: 'run-25-fail',
      request: {
        requestId: 'run-25-fail',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: {},
        input: {},
      },
      status: 'failed',
      lastSeq: 1,
      text: '',
      error: 'STEP_25_BOOM',
      createdAt: now,
      endedAt: now + 1000,
      updatedAt: now + 1000,
      result: { definitionVersion: 1, stepResults },
    };
    store.put(STORE_TABLES.runs, failedRun);
    const retroRun: Run = {
      id: 'retro-run-25',
      request: {
        requestId: 'retro-run-25',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: {},
        origin: { triggeringRunIds: ['run-25-fail'], triggerReason: 'consecutive_failures' },
      },
      status: 'running',
      lastSeq: 0,
      text: '',
      createdAt: now + 2000,
      updatedAt: now + 2000,
    };
    const prepared = buildRetrospectivePreparedRun({
      store,
      run: retroRun,
      flow,
      language: 'en',
      resolveMcpTool: () => ({ found: false }),
      nowMs: now + 2000,
    });
    const promptBody = prepared.messages.map((m) => m.content).join('\n');
    assert.ok(promptBody.includes('step-25'), 'failed step #25 must be prioritized ahead of succeeded steps');
    assert.ok(promptBody.includes('STEP_25_BOOM'));
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
