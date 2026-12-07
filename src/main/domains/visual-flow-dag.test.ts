import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  applyFlowGraphOps,
  computeAutoLayout,
  detectLoopEdges,
  evaluateFlowCheck,
  parseFlowAnswerSpec,
  parseFlowCheck,
  renderFlowTemplate,
  validateFlowAnswer,
  type FlowStepExecutionState,
} from '../../shared/flow-graph';
import {
  HostError,
  type Data,
  type Execution,
  type ExecutionResult,
  type Models,
  type PreparedRun,
  type Run,
} from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage';
import { resolveStepAttachmentPayload } from './flow-dag-attachments';
import { executeDagFlow } from './flow-dag-runner';
import { executeFlowLifecycleTool, restoreFlowUpdateControlAction } from './flow-lifecycle-tools';
import { markFlowEarlyExit, recordFlowStep, validateFlowDefinition, type Flows } from './flows';
import { createDomains } from './index';

function makeHarness(options?: { parallelism?: number }) {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-visual-dag-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store, Date.now, options?.parallelism ?? 4);
  const usage = createUsageService(store, { root });
  runtime.onSettled((run) => usage.onRunSettled(run));
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root });
  let modelHandler: (execution: Execution) => Promise<ExecutionResult> = async () => ({ text: 'ok' });

  const models: Models = {
    handlers: {},
    execute: async (execution) => modelHandler(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();

  const waitRun = async (runId: string, timeoutMs = 4000): Promise<Run> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = runtime.runs.get(runId);
      if (r && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(r.status)) return r;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  };

  const waitAttention = async (runId: string, timeoutMs = 3000) => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const list = runtime.handlers['attention.list']({}) as Array<{
        id: string;
        version: number;
        runId: string;
        status: string;
        details: Data;
      }>;
      const hit = list.find((item) => item.runId === runId && (item.status === 'pending' || item.status === 'waiting'));
      if (hit) return hit;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for attention on ${runId}`);
  };

  const cleanup = async () => {
    await runtime.shutdown();
    await domains.close();
    store.close();
    rmSync(root, { recursive: true, force: true });
  };

  return {
    root,
    store,
    runtime,
    usage,
    domains,
    setModel: (fn: (execution: Execution) => Promise<ExecutionResult>) => {
      modelHandler = fn;
    },
    waitRun,
    waitAttention,
    cleanup,
  };
}

test('shared flow-graph: typed answer specs, fail-closed validation, templates, deterministic checks, loops, auto-layout, and ops', () => {
  const spec = parseFlowAnswerSpec('score: integer\nseverity: low | medium | high\ntags?: list\napproved: yes/no');
  assert.equal(spec.problems.length, 0);
  assert.equal(spec.fields.length, 4);

  const valid = validateFlowAnswer(spec, { score: 92, severity: 'HIGH', approved: 'yes', tags: ['release'] });
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.score, 92);
    assert.equal(valid.value.severity, 'high');
    assert.equal(valid.value.approved, true);
  }

  // Fail-closed: rejects float for integer, unknown keys, missing required fields
  const badFloat = validateFlowAnswer(spec, { score: 92.5, severity: 'high', approved: true });
  assert.equal(badFloat.ok, false);
  const badKey = validateFlowAnswer(spec, { score: 90, severity: 'high', approved: true, extra: 1 });
  assert.equal(badKey.ok, false);

  // Strict template rendering flags missing variables
  const tpl = renderFlowTemplate('Score {{score}} / Missing {{ghost}}', { score: 92 }, { strict: true });
  assert.deepEqual(tpl.missing, ['ghost']);
  assert.ok(tpl.text.includes('Score 92'));

  // Deterministic zero-token check parser & evaluator
  const check = parseFlowCheck('score >= 80 and severity is not low or approved = true');
  assert.ok(check);
  assert.equal(evaluateFlowCheck(check!, { score: 85, severity: 'high', approved: false }), true);
  assert.equal(evaluateFlowCheck(check!, { score: 50, severity: 'low', approved: false }), false);
  assert.equal(evaluateFlowCheck(check!, { score: 50, severity: 'low', approved: true }), true);
  // Fail-closed: missing field evaluates false for !=
  const missingNeq = parseFlowCheck('severity != low')!;
  assert.equal(evaluateFlowCheck(missingNeq, {}), false);

  // Loop detection, layered auto-layout, and incremental ops
  const applied = applyFlowGraphOps(
    [{ id: 'draft', instruction: 'Write draft', required: true, kind: 'instruction' }],
    [],
    [
      {
        op: 'add',
        ref: 'chk',
        kind: 'condition',
        title: 'Quality gate',
        instruction: 'Check score',
        conditionExpr: 'score >= 80',
      },
      { op: 'add', ref: 'pub', kind: 'instruction', title: 'Publish', instruction: 'Publish final' },
      { op: 'connect', from: 'draft', to: 'chk' },
      { op: 'connect', from: 'chk', to: 'pub', branch: 'yes' },
      { op: 'connect', from: 'chk', to: 'draft', branch: 'no' },
      { op: 'tidy' },
    ],
  );
  assert.equal(applied.steps.length, 3);
  assert.equal(applied.edges.length, 3);
  const chkId = applied.steps[1]!.id;
  const pubId = applied.steps[2]!.id;
  const loops = detectLoopEdges(applied.steps, applied.edges);
  assert.equal(loops.size, 1);
  const layout = computeAutoLayout(applied.steps, applied.edges);
  assert.ok(layout.get('draft')!.x < layout.get(chkId)!.x);
  assert.ok(layout.get(chkId)!.x < layout.get(pubId)!.x);
});

test('Host DAG engine: parallel fan-out, multi-edge Join, deterministic zero-token condition, and typed answer retry', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Parallel Analysis DAG',
      goal: 'Run two branches in parallel, join, and check threshold.',
      output: 'Final decision',
      executionMode: 'dag',
      steps: [
        {
          id: 'fetch_a',
          title: 'Fetch A',
          kind: 'instruction',
          instruction: 'Analyze A',
          required: true,
          answerSpec: 'score_a: integer',
        },
        {
          id: 'fetch_b',
          title: 'Fetch B',
          kind: 'instruction',
          instruction: 'Analyze B',
          required: true,
          answerSpec: 'score_b: integer',
        },
        {
          id: 'join',
          title: 'Combine',
          kind: 'instruction',
          instruction: 'Combine {{score_a}} and {{score_b}}',
          required: true,
          answerSpec: 'total: integer',
        },
        {
          id: 'gate',
          title: 'Threshold',
          kind: 'condition',
          instruction: 'Check total',
          conditionExpr: 'total >= 100',
          required: true,
        },
        { id: 'yes_step', title: 'Ship', kind: 'instruction', instruction: 'Ship total {{total}}', required: true },
        { id: 'no_step', title: 'Hold', kind: 'instruction', instruction: 'Hold total {{total}}', required: true },
      ],
      edges: [
        { from: 'fetch_a', to: 'join' },
        { from: 'fetch_b', to: 'join' },
        { from: 'join', to: 'gate' },
        { from: 'gate', to: 'yes_step', branch: 'yes' },
        { from: 'gate', to: 'no_step', branch: 'no' },
      ],
    }) as { id: string };

    let maxInFlight = 0;
    let inFlight = 0;
    let fetchAAttempts = 0;
    let gateModelCalls = 0;

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (stepId === 'fetch_a') {
          await new Promise((resolve) => setTimeout(resolve, 40));
          fetchAAttempts += 1;
          // First try returns invalid float -> DAG runner must self-correct on retry!
          if (fetchAAttempts === 1) return { text: '{"score_a": 60.5}' };
          return { text: '{"score_a": 60}' };
        }
        if (stepId === 'fetch_b') {
          await new Promise((resolve) => setTimeout(resolve, 40));
          return { text: '{"score_b": 55}' };
        }
        if (stepId === 'join') {
          const userPrompt = execution.prepared.messages[1]?.content ?? '';
          assert.ok(userPrompt.includes('Combine 60 and 55'));
          return { text: '{"total": 115}' };
        }
        if (stepId === 'gate') {
          gateModelCalls += 1;
          return { text: '{"branch":"yes"}' };
        }
        if (stepId === 'yes_step') {
          return { text: 'Shipped with total 115!' };
        }
        return { text: 'unexpected' };
      } finally {
        inFlight -= 1;
      }
    });

    const started = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-dag-par' }) as {
      runId: string;
    };
    const done = await h.waitRun(started.runId);
    assert.equal(done.status, 'succeeded');
    assert.equal(maxInFlight, 2, 'fetch_a and fetch_b should execute concurrently');
    assert.equal(fetchAAttempts, 2, 'fetch_a should self-correct typed answer on retry');
    assert.equal(gateModelCalls, 0, 'deterministic condition check must consume 0 model calls');
    assert.ok(done.text.includes('Shipped with total 115'));

    const stepResults = done.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.gate?.branch, 'yes');
    assert.equal(stepResults.yes_step?.status, 'succeeded');
    assert.equal(stepResults.no_step?.status, 'skipped');
  } finally {
    await h.cleanup();
  }
});

test('Host DAG engine: controlled loop back-edge iterates until condition passes AND caches upstream on fromStepId/onlyStepId', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Iterative Writer DAG',
      goal: 'Draft and refine until score >= 90.',
      output: 'Polished draft',
      executionMode: 'dag',
      steps: [
        {
          id: 'research',
          title: 'Research',
          kind: 'instruction',
          instruction: 'Collect facts',
          required: true,
          answerSpec: 'topic: text',
        },
        {
          id: 'draft',
          title: 'Draft',
          kind: 'instruction',
          instruction: 'Draft about {{topic}}',
          required: true,
          answerSpec: 'score: integer',
          maxIterations: 4,
        },
        {
          id: 'review',
          title: 'Review Gate',
          kind: 'condition',
          instruction: 'Check score',
          conditionExpr: 'score >= 90',
          required: true,
        },
        { id: 'done', title: 'Finalize', kind: 'instruction', instruction: 'Publish score {{score}}', required: true },
      ],
      edges: [
        { from: 'research', to: 'draft' },
        { from: 'draft', to: 'review' },
        { from: 'review', to: 'draft', branch: 'no' },
        { from: 'review', to: 'done', branch: 'yes' },
      ],
    }) as { id: string };

    let researchCalls = 0;
    let draftCalls = 0;

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'research') {
        researchCalls += 1;
        return { text: '{"topic": "TideHand Canvas"}' };
      }
      if (stepId === 'draft') {
        draftCalls += 1;
        // Pass 1 -> 70 (loops back), Pass 2 -> 95 (exits loop!)
        return { text: JSON.stringify({ score: draftCalls === 1 ? 70 : 95 }) };
      }
      if (stepId === 'done') {
        return { text: 'Published with score 95' };
      }
      return { text: 'ok' };
    });

    const r1Start = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-loop-1' }) as {
      runId: string;
    };
    const r1 = await h.waitRun(r1Start.runId);
    assert.equal(r1.status, 'succeeded');
    assert.equal(researchCalls, 1);
    assert.equal(draftCalls, 2);
    assert.ok(r1.text.includes('Published with score 95'));

    // Now run `onlyStepId: 'done'` — must reuse cached upstream `research`/`draft`/`review` with 0 upstream calls!
    const r2Start = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-solo-2',
      onlyStepId: 'done',
    }) as { runId: string };
    const r2 = await h.waitRun(r2Start.runId);
    assert.equal(r2.status, 'succeeded');
    assert.equal(researchCalls, 1, 'research must be reused from cache');
    assert.equal(draftCalls, 2, 'draft must be reused from cache');
    const r2Steps = r2.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(r2Steps.research?.cached, true);
    assert.equal(r2Steps.done?.status, 'succeeded');
  } finally {
    await h.cleanup();
  }
});

test('Host DAG approval branching, paused guard, portable export secret refusal, import paused default, and flows.applyOps', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Release Approval Flow',
      goal: 'Approve or rollback.',
      output: 'Outcome',
      executionMode: 'dag',
      steps: [
        {
          id: 'gate',
          title: 'Sign-off',
          kind: 'approval',
          instruction: 'Approve?',
          approvalPrompt: 'Approve release?',
          required: true,
        },
        { id: 'deploy', title: 'Deploy', kind: 'instruction', instruction: 'Deploy now', required: true },
        { id: 'rollback', title: 'Rollback', kind: 'instruction', instruction: 'Notify cancelled', required: true },
      ],
      edges: [
        { from: 'gate', to: 'deploy', branch: 'yes' },
        { from: 'gate', to: 'rollback', branch: 'no' },
      ],
    }) as { id: string; version: number };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'rollback') return { text: 'Release cancelled cleanly' };
      return { text: 'Deployed' };
    });

    // Deny approval -> routes cleanly to 'no' branch ('rollback')!
    const start = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-dag-deny' }) as {
      runId: string;
    };
    const attn = await h.waitAttention(start.runId);
    h.runtime.handlers['attention.respond']({
      attentionId: attn.id,
      expectedVersion: attn.version,
      requestId: 'resp-dag-deny',
      decision: 'deny',
    });
    const done = await h.waitRun(start.runId);
    assert.equal(done.status, 'succeeded');
    assert.ok(done.text.includes('Release cancelled cleanly'));

    // flows.applyOps adds a step & auto-tidies
    const updated = h.domains.handlers['flows.applyOps']({
      flowId: flow.id,
      expectedVersion: flow.version,
      ops: [
        { op: 'add', ref: 'audit', kind: 'instruction', title: 'Audit', instruction: 'Log audit entry' },
        { op: 'connect', from: 'deploy', to: 'audit' },
        { op: 'tidy' },
      ],
    }) as { id: string; version: number; steps: Array<{ id: string }> };
    assert.equal(updated.steps.length, 4);

    // Pause blocks webhook trigger with FLOW_PAUSED
    h.domains.handlers['flows.setPaused']({ flowId: flow.id, expectedVersion: updated.version, paused: true });
    assert.throws(
      () => h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-wh', origin: { kind: 'webhook' } }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_PAUSED',
    );

    // Export -> Import roundtrip defaults imported Flow to paused: true
    const exported = h.domains.handlers['flows.exportFile']({ flowId: flow.id }) as Data;
    const imported = h.domains.handlers['flows.importFile']({ payload: exported, name: 'Imported Copy' }) as {
      flow: { id: string; name: string; paused?: boolean };
      pausedByDefault: boolean;
    };
    assert.equal(imported.pausedByDefault, true);
    assert.equal(imported.flow.paused, true);
    assert.equal(imported.flow.name, 'Imported Copy');

    // Export refuses plaintext secrets!
    const leaky = h.domains.handlers['flows.save']({
      name: 'Leaky Flow',
      goal: 'Uses token sk-proj-SECRETVALUE1234567890',
      output: 'x',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Do it', required: true }],
    }) as { id: string };
    assert.throws(
      () => h.domains.handlers['flows.exportFile']({ flowId: leaky.id }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_EXPORT_SECRET_DETECTED',
    );
  } finally {
    await h.cleanup();
  }
});

test('CR regression fixes: loop object_call multi-iter, secret-key/binding import-export, multi-condition loop, applyOps patch guard, and Undo', async () => {
  const h = makeHarness();
  try {
    // 1. P0-1: Controlled DAG loop containing an `object_call` step executes 2+ iterations without FLOW_STEP_ALREADY_STARTED
    //    and records `dag_steps` run events for real-time remote/mobile sync.
    const specialist = h.domains.handlers['bots.save']({
      name: 'Reviewer BOT',
      role: 'Reviews drafts',
    }) as { id: string };

    const loopBotFlow = h.domains.handlers['flows.save']({
      name: 'Bot Loop DAG',
      goal: 'Iterate with BOT review until score >= 90.',
      output: 'Approved summary',
      executionMode: 'dag',
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 'bot_step',
          title: 'Specialist Review',
          kind: 'object_call',
          targetBotId: specialist.id,
          instruction: 'Review draft',
          answerSpec: 'score: integer',
          required: true,
          maxIterations: 4,
        },
        {
          id: 'gate',
          title: 'Gate',
          kind: 'condition',
          instruction: 'Check score',
          conditionExpr: 'score >= 90',
          required: true,
        },
        {
          id: 'finish',
          title: 'Finish',
          kind: 'instruction',
          instruction: 'Finalize {{score}}',
          required: true,
        },
      ],
      edges: [
        { from: 'bot_step', to: 'gate' },
        { from: 'gate', to: 'bot_step', branch: 'no' },
        { from: 'gate', to: 'finish', branch: 'yes' },
      ],
    }) as { id: string };

    let botCalls = 0;
    h.setModel(async (execution) => {
      if (execution.run.request.executor.kind === 'bot') {
        botCalls += 1;
        return { text: JSON.stringify({ score: botCalls === 1 ? 65 : 94 }) };
      }
      return { text: 'Finalized cleanly at 94' };
    });

    const botLoopStart = h.domains.handlers['flows.start']({ flowId: loopBotFlow.id, requestId: 'req-bot-loop' }) as {
      runId: string;
    };
    const botLoopDone = await h.waitRun(botLoopStart.runId);
    assert.equal(botLoopDone.status, 'succeeded');
    assert.equal(botCalls, 2);
    assert.ok(botLoopDone.text.includes('Finalized cleanly at 94'));

    const runEvents = h.runtime.runs.events(botLoopStart.runId, 0, 100);
    assert.ok(
      runEvents.some(
        (ev) => ev.type === 'dag_steps' && Boolean((ev.payload.stepResults as Data | undefined)?.bot_step),
      ),
      'DAG execution must emit dag_steps events with live stepResults',
    );

    // Fail-closed: object_call missing targetBotId must fail with FLOW_STEP_TARGET_BOT_REQUIRED
    const brokenBotStep = h.domains.handlers['flows.save']({
      name: 'Broken Bot Step',
      goal: 'Fail closed',
      output: 'none',
      executionMode: 'dag',
      steps: [{ id: 'orphan_bot', kind: 'object_call', instruction: 'Missing bot', required: true }],
    }) as { id: string };
    const brokenStart = h.domains.handlers['flows.start']({
      flowId: brokenBotStep.id,
      requestId: 'req-broken-bot',
    }) as { runId: string };
    const brokenDone = await h.waitRun(brokenStart.runId);
    assert.equal(brokenDone.status, 'failed');
    assert.equal(brokenDone.error, 'FLOW_STEP_TARGET_BOT_REQUIRED');

    // 2. P1-3: Multi-condition cycle in DAG mode saves cleanly, and `flows.applyOps` blocks `patch.id` mutation.
    const multiCondFlow = h.domains.handlers['flows.save']({
      name: 'Multi Condition Loop',
      goal: 'Check two conditions in a loop',
      output: 'done',
      executionMode: 'dag',
      steps: [
        {
          id: 'c1',
          kind: 'condition',
          instruction: 'First check',
          conditionExpr: 'a = true',
          required: true,
          maxIterations: 3,
        },
        { id: 'c2', kind: 'condition', instruction: 'Second check', conditionExpr: 'b = true', required: true },
        { id: 'out', kind: 'instruction', instruction: 'Output', required: true },
      ],
      edges: [
        { from: 'c1', to: 'c2', branch: 'yes' },
        { from: 'c2', to: 'c1', branch: 'no' },
        { from: 'c2', to: 'out', branch: 'yes' },
      ],
    }) as { id: string; version: number };
    assert.ok(multiCondFlow.id);

    assert.throws(
      () =>
        h.domains.handlers['flows.applyOps']({
          flowId: multiCondFlow.id,
          expectedVersion: multiCondFlow.version,
          ops: [{ op: 'update', stepId: 'c1', patch: { id: 'renamed_c1' } }],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
    );
    assert.throws(
      () =>
        applyFlowGraphOps(
          [{ id: 's1', kind: 'instruction', instruction: 'x', required: true }],
          [],
          [{ op: 'update', stepId: 's1', patch: { id: 'evil' } as unknown as Record<string, unknown> }],
        ),
      /INVALID_FLOW_PATCH_KEY:id/,
    );

    // 3. P1-1: Export refuses secret-named keys & strips directory defaults; Import rejects unknown keys,
    //    clears dangling targetBotId with warning, and strips dangerous privilege flags.
    const presetSecretFlow = h.domains.handlers['flows.save']({
      name: 'Preset Secret Flow',
      goal: 'Checks secret key fields',
      output: 'ok',
      inputFields: [{ name: 'apiKey', type: 'text', required: false }],
      inputPresets: [{ id: 'p1', name: 'Prod', values: { apiKey: 'opaque-nonprefixed-password' } }],
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Run', required: true }],
    }) as { id: string };
    assert.throws(
      () => h.domains.handlers['flows.exportFile']({ flowId: presetSecretFlow.id }),
      (err: unknown) => err instanceof HostError && err.code === 'FLOW_EXPORT_SECRET_DETECTED',
    );

    const exportedBotFlow = h.domains.handlers['flows.exportFile']({ flowId: loopBotFlow.id }) as {
      formatVersion: number;
      flow: Data;
    };
    const tamperedImport = {
      formatVersion: 1,
      flow: {
        ...exportedBotFlow.flow,
        allowShell: true,
        allowWorkspaceWrite: true,
        permissionPolicy: 'trusted',
        edges: [],
        steps: [
          {
            id: 'bot_step',
            kind: 'object_call',
            targetBotId: 'nonexistent-bot-id',
            instruction: 'Review',
            required: true,
          },
        ],
      },
    };
    const importedCleaned = h.domains.handlers['flows.importFile']({ payload: tamperedImport }) as {
      flow: {
        id: string;
        paused?: boolean;
        allowShell?: boolean;
        allowWorkspaceWrite?: boolean;
        permissionPolicy?: string;
        steps: Array<{ targetBotId?: string }>;
      };
      pausedByDefault: boolean;
      warnings?: string[];
    };
    assert.equal(importedCleaned.pausedByDefault, true);
    assert.equal(importedCleaned.flow.paused, true);
    assert.equal(importedCleaned.flow.allowShell, undefined);
    assert.equal(importedCleaned.flow.allowWorkspaceWrite, false);
    assert.equal(importedCleaned.flow.permissionPolicy, 'workspace_auto');
    assert.equal(importedCleaned.flow.steps[0]?.targetBotId, undefined);
    assert.ok((importedCleaned.warnings?.length ?? 0) >= 3);

    assert.throws(
      () =>
        h.domains.handlers['flows.importFile']({
          payload: { formatVersion: 1, flow: { ...exportedBotFlow.flow, rogueField: 'nope' } },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );

    // 4. P1-2: update_flow upgrading a legacy linear Flow to DAG cleanly reverts edges & executionMode on Undo.
    const legacyLinear = h.domains.handlers['flows.save']({
      name: 'Legacy Linear Flow',
      goal: 'Upgrade and undo',
      output: 'done',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Step one', required: true }],
    }) as { id: string; version: number; executionMode?: string; edges?: unknown[] };
    assert.equal(legacyLinear.executionMode, undefined);
    assert.equal(legacyLinear.edges, undefined);

    const ownerRun: Run = {
      id: 'run-owner-undo',
      request: {
        requestId: 'req-owner-undo',
        trigger: 'bot_message',
        executor: { kind: 'bot', id: specialist.id },
        target: { sessionId: 'sess-owner' },
        input: { text: 'Upgrade flow' },
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put('runs', ownerRun);
    const mockFlows = {
      active: (id: string) => h.domains.handlers['flows.get']({ flowId: id }),
      validateDefinition: validateFlowDefinition,
      save: (inp: Data) => h.domains.handlers['flows.save'](inp),
    } as unknown as Flows;
    const recordedActions: Array<{ beforeSnapshot?: Data; afterVersion: number }> = [];
    const updateRes = await executeFlowLifecycleTool({
      store: h.store,
      execution: {
        run: ownerRun,
        prepared: { messages: [], sessionMode: 'resume_owned' },
        signal: new AbortController().signal,
        attempt: () => 'att-1',
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      name: 'update_flow',
      input: {
        flowId: legacyLinear.id,
        ops: [
          { op: 'add', ref: 's2', kind: 'instruction', instruction: 'Step two' },
          { op: 'connect', from: 's1', to: 's2' },
        ],
      },
      intent: () => {},
      nonOwnerRun: false,
      flows: () => mockFlows,
      approve: async () => {},
      recordControlAction: (entry) => {
        recordedActions.push({ beforeSnapshot: entry.beforeSnapshot, afterVersion: entry.afterVersion });
        return { id: 'ca-1', ...entry } as never;
      },
    });
    assert.equal(updateRes.updated, true);
    const upgraded = h.domains.handlers['flows.get']({ flowId: legacyLinear.id }) as {
      executionMode?: string;
      edges?: unknown[];
      version: number;
    };
    assert.equal(upgraded.executionMode, 'dag');
    assert.equal(upgraded.edges?.length, 1);

    restoreFlowUpdateControlAction({
      store: h.store,
      flows: mockFlows,
      targetId: legacyLinear.id,
      beforeSnapshot: recordedActions[0]?.beforeSnapshot,
      afterVersion: recordedActions[0]!.afterVersion,
    });
    const reverted = h.domains.handlers['flows.get']({ flowId: legacyLinear.id }) as {
      executionMode?: string;
      edges?: unknown[];
    };
    assert.equal(reverted.executionMode, undefined);
    assert.equal(reverted.edges, undefined);
  } finally {
    await h.cleanup();
  }
});

test('Host flows.saveLayout persists step coordinates and viewport without incrementing flow version or creating snapshots', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Canvas Layout Test',
      goal: 'Ensure drag layout saves stay silent.',
      output: 'Summary',
      executionMode: 'dag',
      steps: [
        { id: 'fetch', title: 'Fetch', kind: 'instruction', instruction: 'Fetch sources', position: { x: 40, y: 60 } },
        { id: 'write', title: 'Write', kind: 'instruction', instruction: 'Write summary', position: { x: 320, y: 60 } },
      ],
      edges: [{ id: 'e1', from: 'fetch', to: 'write' }],
    }) as { id: string; version: number };

    const versionsBefore = h.store.list('flow_definition_versions').length;

    const updated = h.domains.handlers['flows.saveLayout']({
      flowId: flow.id,
      positions: {
        fetch: { x: 110, y: 145 },
        write: { x: 440, y: 180 },
      },
      layout: { viewport: { x: -32, y: 18, scale: 1.15 } },
    }) as {
      version: number;
      steps: Array<{ id: string; position?: { x: number; y: number } }>;
      layout?: { viewport?: { x: number; y: number; scale: number } };
    };

    assert.equal(updated.version, flow.version);
    assert.deepEqual(updated.steps.find((s) => s.id === 'fetch')?.position, { x: 110, y: 145 });
    assert.deepEqual(updated.steps.find((s) => s.id === 'write')?.position, { x: 440, y: 180 });
    assert.deepEqual(updated.layout?.viewport, { x: -32, y: 18, scale: 1.15 });

    const versionsAfter = h.store.list('flow_definition_versions').length;
    assert.equal(versionsAfter, versionsBefore);

    assert.throws(
      () =>
        h.domains.handlers['flows.saveLayout']({
          flowId: flow.id,
          positions: { fetch: { x: Number.NaN, y: 100 } },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.throws(
      () =>
        h.domains.handlers['flows.saveLayout']({
          flowId: flow.id,
          layout: { viewport: { x: 0, y: 0, scale: 0.05 } },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    assert.throws(
      () =>
        h.domains.handlers['flows.saveLayout']({
          flowId: flow.id,
          layout: { viewport: { x: 0, y: 0, scale: 5 } },
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
    const tooManyPositions: Record<string, { x: number; y: number }> = {};
    for (let i = 0; i < 201; i++) tooManyPositions[`s_${i}`] = { x: i, y: 0 };
    assert.throws(
      () =>
        h.domains.handlers['flows.saveLayout']({
          flowId: flow.id,
          positions: tooManyPositions,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FIELD',
    );
  } finally {
    await h.cleanup();
  }
});

test('Track 6 B-06 Part A: Flow DAG propagates image/file attachment parts to entry and referenced nodes with exact hasImages', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Multimodal Receipt DAG',
      goal: 'Inspect uploaded screenshot and notes, summarize, and classify.',
      output: 'Final audit',
      executionMode: 'dag',
      inputFields: [
        { name: 'screenshot', type: 'image', required: true },
        { name: 'notes', type: 'file', required: true },
      ],
      steps: [
        {
          id: 'extract',
          title: 'Extract from Receipt',
          kind: 'instruction',
          instruction: 'Read uploaded screenshot and notes',
          required: true,
        },
        {
          id: 'summarize',
          title: 'Summarize Text',
          kind: 'instruction',
          instruction: 'Write concise summary from upstream output',
          required: true,
        },
        {
          id: 'verify_img',
          title: 'Visual Double-Check',
          kind: 'instruction',
          instruction: 'Verify total amount shown in {{screenshot}}',
          required: true,
        },
        {
          id: 'llm_gate',
          title: 'Semantic Gate',
          kind: 'condition',
          instruction: 'Decide if expense is valid',
          conditionExpr: 'Does the upstream audit look valid and consistent?',
          required: true,
        },
        {
          id: 'approve_out',
          title: 'Approve',
          kind: 'instruction',
          instruction: 'Emit final approval report',
          required: true,
        },
      ],
      edges: [
        { from: 'extract', to: 'summarize' },
        { from: 'summarize', to: 'verify_img' },
        { from: 'verify_img', to: 'llm_gate' },
        { from: 'llm_gate', to: 'approve_out', branch: 'yes' },
      ],
    }) as { id: string };

    const imgMeta = h.domains.handlers['attachments.stageFromData']({
      owner: { kind: 'flow', id: flow.id },
      name: 'receipt.png',
      base64: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).toString('base64'),
      mimeType: 'image/png',
    }) as { id: string };
    const noteMeta = h.domains.handlers['attachments.stageFromData']({
      owner: { kind: 'flow', id: flow.id },
      name: 'notes.txt',
      base64: Buffer.from('Vendor: Acme Cloud\nAmount: $42.00', 'utf8').toString('base64'),
      mimeType: 'text/plain',
    }) as { id: string };

    const observed: Record<string, { hasImages: unknown; partTypes: string[]; userContent: string }> = {};
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      const userMsg = execution.prepared.messages[1];
      observed[stepId] = {
        hasImages: execution.prepared.metadata?.hasImages,
        partTypes: (userMsg?.parts ?? []).map((p) => p.type),
        userContent: userMsg?.content ?? '',
      };
      if (stepId === 'llm_gate') {
        return { text: '{"branch":"yes","reason":"Consistent"}' };
      }
      return { text: `done:${stepId}` };
    });

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-dag-mm',
      input: { screenshot: imgMeta.id, notes: noteMeta.id },
    }) as { runId: string };
    const done = await h.waitRun(started.runId);
    assert.equal(done.status, 'succeeded');

    // Entry node receives both image & file parts + textSummary + hasImages: true
    assert.equal(observed.extract?.hasImages, true);
    assert.deepEqual(observed.extract?.partTypes, ['text', 'image', 'file']);
    assert.ok(observed.extract?.userContent.includes('Vendor: Acme Cloud'));

    // Unreferenced downstream node gets hasImages: false and no binary parts, while keeping textSummary
    assert.equal(observed.summarize?.hasImages, false);
    assert.deepEqual(observed.summarize?.partTypes, []);
    assert.ok(observed.summarize?.userContent.includes('receipt.png'));

    // Downstream node referencing {{screenshot}} receives only the referenced image part + hasImages: true
    assert.equal(observed.verify_img?.hasImages, true);
    assert.deepEqual(observed.verify_img?.partTypes, ['text', 'image']);

    // Natural-language LLM condition node without image reference must NOT force vision routing
    assert.equal(observed.llm_gate?.hasImages, false);
    assert.deepEqual(observed.llm_gate?.partTypes, []);
    assert.ok(observed.llm_gate?.userContent.includes('receipt.png'));
  } finally {
    await h.cleanup();
  }
});

test('Track 6 B-06 Part B: aggregates per-step and run usage across retries/conditions/loops into usage_ledger without double-counting cached or child runs', async () => {
  const h = makeHarness();
  try {
    const helperBot = h.domains.handlers['bots.save']({
      name: 'Helper BOT',
      role: 'Provides specialist data',
    }) as { id: string };

    const subFlow = h.domains.handlers['flows.save']({
      name: 'Sub Flow',
      goal: 'Compute sub-result',
      output: 'Sub output',
      executionMode: 'dag',
      steps: [{ id: 'sub_step', kind: 'instruction', instruction: 'Run sub work', required: true }],
    }) as { id: string };

    const flow = h.domains.handlers['flows.save']({
      name: 'Full Telemetry DAG',
      goal: 'Exercise direct steps, retry, LLM condition, object_call, and flow_call.',
      output: 'Summary',
      executionMode: 'dag',
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 'step_a',
          title: 'Typed Retry Step',
          kind: 'instruction',
          instruction: 'Produce score',
          answerSpec: 'score: integer',
          required: true,
        },
        {
          id: 'llm_cond',
          title: 'Semantic Check',
          kind: 'condition',
          instruction: 'Evaluate',
          conditionExpr: 'Is the score acceptable?',
          required: true,
        },
        {
          id: 'bot_call',
          title: 'Delegate BOT',
          kind: 'object_call',
          targetBotId: helperBot.id,
          instruction: 'Assist with {{score}}',
          required: true,
        },
        {
          id: 'sub_flow_call',
          title: 'Delegate SubFlow',
          kind: 'flow_call',
          targetFlowId: subFlow.id,
          instruction: 'Invoke sub flow',
          required: true,
        },
        {
          id: 'final_step',
          title: 'Synthesize',
          kind: 'instruction',
          instruction: 'Finalize report for {{score}}',
          required: true,
        },
      ],
      edges: [
        { from: 'step_a', to: 'llm_cond' },
        { from: 'llm_cond', to: 'bot_call', branch: 'yes' },
        { from: 'bot_call', to: 'sub_flow_call' },
        { from: 'sub_flow_call', to: 'final_step' },
      ],
    }) as { id: string };

    let stepAAttempts = 0;
    h.setModel(async (execution) => {
      if (execution.run.request.executor.kind === 'bot') {
        return {
          text: 'bot-result',
          data: { usage: { inputTokens: 2000, outputTokens: 500, totalTokens: 2500, reportedCostUsd: 0.025 } },
        };
      }
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'sub_step') {
        return {
          text: 'sub-flow-result',
          data: { usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, reportedCostUsd: 0.015 } },
        };
      }
      if (stepId === 'step_a') {
        stepAAttempts += 1;
        if (stepAAttempts === 1) {
          return {
            text: '{"score": 12.5}',
            data: {
              usage: {
                inputTokens: 100,
                outputTokens: 20,
                contextTokens: 100,
                totalTokens: 120,
                reportedCostUsd: 0.001,
              },
            },
          };
        }
        return {
          text: '{"score": 95}',
          data: {
            usage: { inputTokens: 180, outputTokens: 30, contextTokens: 180, totalTokens: 210, reportedCostUsd: 0.002 },
          },
        };
      }
      if (stepId === 'llm_cond') {
        return {
          text: '{"branch":"yes","reason":"High score"}',
          data: {
            usage: { inputTokens: 90, outputTokens: 10, contextTokens: 90, totalTokens: 100, reportedCostUsd: 0.001 },
          },
        };
      }
      if (stepId === 'final_step') {
        return {
          text: 'Final summary ready',
          data: {
            usage: { inputTokens: 300, outputTokens: 70, contextTokens: 300, totalTokens: 370, reportedCostUsd: 0.004 },
          },
        };
      }
      return { text: 'ok' };
    });

    const start1 = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-usage-1' }) as {
      runId: string;
    };
    const run1 = await h.waitRun(start1.runId);
    assert.equal(run1.status, 'succeeded');

    // Direct parent steps: step_a (120 + 210 = 330, 2 calls) + llm_cond (100, 1 call) + final_step (370, 1 call) = 800 total
    // Child runs (2500 + 1500) must NOT be added to parent run.usage!
    assert.equal(run1.usage?.totalTokens, 800);
    assert.equal(run1.usage?.inputTokens, 670);
    assert.equal(run1.usage?.outputTokens, 130);
    assert.equal(run1.usage?.contextTokens, 300, 'contextTokens must be max across steps');
    assert.equal(run1.usage?.reportedCostUsd, 0.008);

    const steps1 = run1.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(steps1.step_a?.usage?.totalTokens, 330);
    assert.equal(steps1.step_a?.modelCalls, 2);
    assert.equal(steps1.llm_cond?.usage?.totalTokens, 100);
    assert.equal(steps1.llm_cond?.modelCalls, 1);
    assert.equal(steps1.final_step?.usage?.totalTokens, 370);
    assert.equal(steps1.bot_call?.usage, undefined, 'object_call must not duplicate child usage on parent step');
    assert.ok(steps1.bot_call?.childRunId, 'object_call should link childRunId');
    assert.equal(steps1.sub_flow_call?.usage, undefined, 'flow_call must not duplicate child usage on parent step');
    assert.ok(steps1.sub_flow_call?.childRunId, 'flow_call should link childRunId');

    // Verify usage_ledger totals across parent + 2 child runs equal 800 + 2500 + 1500 = 4800 (zero double-count!)
    const ledgerRows = h.store
      .db!.prepare('SELECT run_id, total_tokens, cost_usd, status FROM usage_ledger ORDER BY total_tokens DESC')
      .all() as Array<{ run_id: string; total_tokens: number; cost_usd: number; status: string }>;
    const ledgerTotal = ledgerRows.reduce((sum, row) => sum + Number(row.total_tokens), 0);
    assert.equal(ledgerTotal, 4800);
    assert.equal(ledgerRows.find((r) => r.run_id === run1.id)?.total_tokens, 800);

    // Solo rerun of `final_step` must strip cached upstream usage and only bill `final_step` (370 tok)
    const start2 = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-usage-solo',
      onlyStepId: 'final_step',
    }) as { runId: string };
    const run2 = await h.waitRun(start2.runId);
    assert.equal(run2.status, 'succeeded');
    const steps2 = run2.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(steps2.step_a?.status, 'cached');
    assert.equal(steps2.step_a?.usage, undefined, 'cached step must strip prior usage');
    assert.equal(steps2.llm_cond?.usage, undefined);
    assert.equal(run2.usage?.totalTokens, 370);
  } finally {
    await h.cleanup();
  }
});

test('Track 6 B-29 Part A & B-06: cancellation marks in-flight/approval steps as cancelled (not failed), skips pending steps, clears error, and preserves consumed usage', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Cancel Semantics DAG',
      goal: 'Verify clean cancellation during model step.',
      output: 'Report',
      executionMode: 'dag',
      steps: [
        { id: 'step_1', title: 'First', kind: 'instruction', instruction: 'Run first', required: true },
        { id: 'step_2', title: 'Slow', kind: 'instruction', instruction: 'Run slow', required: true },
        { id: 'step_3', title: 'Tail', kind: 'instruction', instruction: 'Run tail', required: true },
      ],
      edges: [
        { from: 'step_1', to: 'step_2' },
        { from: 'step_2', to: 'step_3' },
      ],
    }) as { id: string };

    let step2StartedResolve: (() => void) | undefined;
    const step2Started = new Promise<void>((resolve) => {
      step2StartedResolve = resolve;
    });

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'step_1') {
        return {
          text: 'step 1 done',
          data: { usage: { inputTokens: 350, outputTokens: 150, totalTokens: 500, reportedCostUsd: 0.005 } },
        };
      }
      if (stepId === 'step_2') {
        step2StartedResolve?.();
        await new Promise<void>((_, reject) => {
          const onAbort = () => reject(new HostError('EXECUTION_CANCELLED'));
          if (execution.signal.aborted) onAbort();
          else execution.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
      return { text: 'unexpected' };
    });

    const start = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-cancel-dag' }) as {
      runId: string;
    };
    await step2Started;
    h.runtime.runs.cancel(start.runId);

    const cancelledRun = await h.waitRun(start.runId);
    assert.equal(cancelledRun.status, 'cancelled');
    assert.equal(cancelledRun.error, undefined, 'cancelled run must not leak EXECUTION_CANCELLED error');
    assert.equal(cancelledRun.usage?.totalTokens, 500, 'consumed usage prior to cancel must be preserved');

    const stepResults = cancelledRun.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.step_1?.status, 'succeeded');
    assert.equal(stepResults.step_1?.usage?.totalTokens, 500);
    assert.equal(stepResults.step_2?.status, 'cancelled');
    assert.equal(stepResults.step_2?.error, undefined);
    assert.equal(stepResults.step_3?.status, 'skipped');

    const ledgerRow = h.store
      .db!.prepare('SELECT status, total_tokens, error_code, tool_errors FROM usage_ledger WHERE run_id = ?')
      .get(start.runId) as { status: string; total_tokens: number; error_code: string | null; tool_errors: number };
    assert.equal(ledgerRow.status, 'cancelled');
    assert.equal(ledgerRow.total_tokens, 500);
    assert.equal(ledgerRow.error_code, null);
    assert.equal(ledgerRow.tool_errors, 0);

    // Also test cancellation while paused at an approval step
    const approvalFlow = h.domains.handlers['flows.save']({
      name: 'Approval Cancel DAG',
      goal: 'Cancel while waiting approval.',
      output: 'Done',
      executionMode: 'dag',
      steps: [
        {
          id: 'gate',
          title: 'Approve',
          kind: 'approval',
          instruction: 'Approve?',
          approvalPrompt: 'Proceed?',
          required: true,
        },
        { id: 'after', title: 'After', kind: 'instruction', instruction: 'Finish', required: true },
      ],
      edges: [{ from: 'gate', to: 'after', branch: 'yes' }],
    }) as { id: string };

    const appStart = h.domains.handlers['flows.start']({
      flowId: approvalFlow.id,
      requestId: 'req-cancel-approval',
    }) as { runId: string };
    await h.waitAttention(appStart.runId);
    h.runtime.runs.cancel(appStart.runId);

    const appDone = await h.waitRun(appStart.runId);
    assert.equal(appDone.status, 'cancelled');
    assert.equal(appDone.error, undefined);
    const appSteps = appDone.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(appSteps.gate?.status, 'cancelled');
    assert.equal(appSteps.gate?.error, undefined);
    assert.equal(appSteps.after?.status, 'skipped');
  } finally {
    await h.cleanup();
  }
});

test('Track 6 B-06 & B-29 Part B: mid-run failure retains usage, setAllowWebSearch is an idempotent no-op, and streamHooks receives step deltas', async () => {
  const h = makeHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Failure Usage & WebSearch DAG',
      goal: 'Retain usage on mid-run failure.',
      output: 'Out',
      executionMode: 'dag',
      steps: [
        { id: 'ok_step', title: 'OK', kind: 'instruction', instruction: 'Step 1', required: true },
        {
          id: 'bad_step',
          title: 'Bad',
          kind: 'instruction',
          instruction: 'Return invalid json',
          answerSpec: 'count: integer',
          required: true,
        },
      ],
      edges: [{ from: 'ok_step', to: 'bad_step' }],
    }) as { id: string; version: number };

    // B-29 Part B (DEC-1 Option A): flows.setAllowWebSearch is an idempotent no-op
    const versionsBefore = h.store.list('flow_definition_versions').length;
    const afterToggle = h.domains.handlers['flows.setAllowWebSearch']({
      flowId: flow.id,
      expectedVersion: flow.version,
      allowWebSearch: false,
    }) as { version: number };
    assert.equal(afterToggle.version, flow.version);
    assert.equal(h.store.list('flow_definition_versions').length, versionsBefore);

    h.setModel(async (execution) => {
      assert.equal(execution.prepared.metadata?.allowWebSearch, true);
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'ok_step') {
        return { text: 'ok', data: { usage: { inputTokens: 300, outputTokens: 100, totalTokens: 400 } } };
      }
      return { text: 'not json', data: { usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 } } };
    });

    const start = h.domains.handlers['flows.start']({ flowId: flow.id, requestId: 'req-fail-usage' }) as {
      runId: string;
    };
    const failedRun = await h.waitRun(start.runId);
    assert.equal(failedRun.status, 'failed');
    // 400 (ok_step) + 75 * 2 (bad_step initial + retry) = 550
    assert.equal(failedRun.usage?.totalTokens, 550);
    const failedSteps = failedRun.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(failedSteps.bad_step?.status, 'failed');
    assert.equal(failedSteps.bad_step?.usage?.totalTokens, 150);
    assert.equal(failedSteps.bad_step?.modelCalls, 2);

    // Reserved streamHooks contract forwards per-step deltas cleanly
    const chunks: Array<{ stepId: string; iteration: number; kind: string; chunk: string; seq: number }> = [];
    const syntheticRun: Run = {
      id: 'run-stream-hook',
      request: {
        requestId: 'req-stream-hook',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: {},
        input: {},
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put('runs', syntheticRun);
    const streamRes = await executeDagFlow({
      store: h.store,
      runs: h.runtime.runs,
      execution: {
        run: syntheticRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: flow.id,
            allSteps: [{ id: 's_stream', kind: 'instruction', instruction: 'Stream output', required: true }],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-stream',
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      executeModelStep: async (subExec) => {
        subExec.delta('hello ');
        subExec.delta('world');
        return { text: 'hello world', data: { usage: { inputTokens: 10, outputTokens: 5, totalTokens: 15 } } };
      },
      streamHooks: {
        onStepDelta: (event) => {
          chunks.push({
            stepId: event.stepId,
            iteration: event.iteration,
            kind: event.kind,
            chunk: event.chunk,
            seq: event.seq,
          });
        },
      },
    });
    assert.equal(streamRes.status, 'succeeded');
    assert.equal((streamRes.data?.usage as { totalTokens?: number } | undefined)?.totalTokens, 15);
    assert.deepEqual(chunks, [
      { stepId: 's_stream', iteration: 1, kind: 'delta', chunk: 'hello ', seq: 1 },
      { stepId: 's_stream', iteration: 1, kind: 'delta', chunk: 'world', seq: 2 },
    ]);
  } finally {
    await h.cleanup();
  }
});

test('Track 6 CR regressions: independent child/inner cancel never turns parent DAG into succeeded, and loop cancel retains prior-iteration step usage', async () => {
  const h = makeHarness();
  try {
    const bot = h.domains.handlers['bots.save']({ name: 'Delegated Helper', role: 'Helper' }) as { id: string };

    // 1. Required child object_call cancelled independently while parent Flow stays live -> parent MUST fail
    const reqChildFlow = h.domains.handlers['flows.save']({
      name: 'Required Child Cancel Guard',
      goal: 'Fail parent when required child bot run is cancelled independently.',
      output: 'Out',
      executionMode: 'dag',
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 's1',
          title: 'Delegate',
          kind: 'object_call',
          targetBotId: bot.id,
          instruction: 'Do work',
          required: true,
        },
        { id: 's2', title: 'Finalize', kind: 'instruction', instruction: 'Finalize', required: true },
      ],
      edges: [{ from: 's1', to: 's2' }],
    }) as { id: string };

    let resolveChildId: ((id: string) => void) | undefined;
    const childStarted = new Promise<string>((r) => {
      resolveChildId = r;
    });
    const ranSteps: string[] = [];
    h.setModel(async (execution) => {
      if (execution.run.request.executor.kind === 'bot') {
        resolveChildId?.(execution.run.id);
        await new Promise<void>((_, reject) => {
          if (execution.signal.aborted) {
            reject(new HostError('EXECUTION_CANCELLED'));
            return;
          }
          execution.signal.addEventListener('abort', () => reject(new HostError('EXECUTION_CANCELLED')));
        });
        return { text: 'unreachable' };
      }
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      ranSteps.push(stepId);
      return { text: `done ${stepId}` };
    });

    const start1 = h.domains.handlers['flows.start']({ flowId: reqChildFlow.id, requestId: 'cr-req-child-cancel' }) as {
      runId: string;
    };
    const childRunId = await childStarted;
    h.runtime.runs.cancel(childRunId);
    const parent1 = await h.waitRun(start1.runId);
    assert.equal(parent1.status, 'failed');
    assert.equal(parent1.error, 'CHILD_BOT_CANCELLED');
    const p1Steps = parent1.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(p1Steps.s1?.status, 'failed');
    assert.equal(p1Steps.s1?.childRunId, childRunId);
    assert.deepEqual(ranSteps, []);

    // 2. Optional child object_call cancelled independently -> parent continues non-dependent work and settles as partial
    const optChildFlow = h.domains.handlers['flows.save']({
      name: 'Optional Child Cancel Guard',
      goal: 'Continue independent branch when optional child bot run is cancelled.',
      output: 'Out',
      executionMode: 'dag',
      permissionPolicy: 'trusted',
      steps: [
        {
          id: 'opt_bot',
          title: 'Optional Delegate',
          kind: 'object_call',
          targetBotId: bot.id,
          instruction: 'Optional work',
          required: false,
        },
        { id: 'main_step', title: 'Main Step', kind: 'instruction', instruction: 'Main work', required: true },
        { id: 'join_step', title: 'Join Step', kind: 'instruction', instruction: 'Summarize', required: true },
      ],
      edges: [
        { from: 'opt_bot', to: 'join_step' },
        { from: 'main_step', to: 'join_step' },
      ],
    }) as { id: string };

    let resolveOptChildId: ((id: string) => void) | undefined;
    const optChildStarted = new Promise<string>((r) => {
      resolveOptChildId = r;
    });
    h.setModel(async (execution) => {
      if (execution.run.request.executor.kind === 'bot') {
        resolveOptChildId?.(execution.run.id);
        await new Promise<void>((_, reject) => {
          if (execution.signal.aborted) {
            reject(new HostError('EXECUTION_CANCELLED'));
            return;
          }
          execution.signal.addEventListener('abort', () => reject(new HostError('EXECUTION_CANCELLED')));
        });
        return { text: 'unreachable' };
      }
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      return { text: `ok ${stepId}`, data: { usage: { inputTokens: 20, outputTokens: 10, totalTokens: 30 } } };
    });

    const start2 = h.domains.handlers['flows.start']({ flowId: optChildFlow.id, requestId: 'cr-opt-child-cancel' }) as {
      runId: string;
    };
    const optChildRunId = await optChildStarted;
    h.runtime.runs.cancel(optChildRunId);
    const parent2 = await h.waitRun(start2.runId);
    assert.equal(parent2.status, 'partial');
    const p2Steps = parent2.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(p2Steps.opt_bot?.status, 'failed');
    assert.equal(p2Steps.main_step?.status, 'succeeded');
    assert.equal(p2Steps.join_step?.status, 'succeeded');

    // 3. Inner step throwing RUN_CANCELLED while parent signal is NOT aborted -> parent MUST fail
    const innerCancelFlow = h.domains.handlers['flows.save']({
      name: 'Inner Cancel Error Guard',
      goal: 'Fail parent when inner step throws RUN_CANCELLED without parent abort.',
      output: 'Out',
      executionMode: 'dag',
      steps: [
        { id: 's1', title: 'S1', kind: 'instruction', instruction: 'S1', required: true },
        { id: 's2', title: 'S2', kind: 'instruction', instruction: 'S2', required: true },
      ],
      edges: [{ from: 's1', to: 's2' }],
    }) as { id: string };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 's1') throw new HostError('RUN_CANCELLED');
      return { text: 's2 ok' };
    });

    const start3 = h.domains.handlers['flows.start']({
      flowId: innerCancelFlow.id,
      requestId: 'cr-inner-run-cancelled',
    }) as { runId: string };
    const parent3 = await h.waitRun(start3.runId);
    assert.equal(parent3.status, 'failed');
    assert.equal(parent3.error, 'RUN_CANCELLED');
    const p3Steps = parent3.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(p3Steps.s1?.status, 'failed');
    assert.equal(p3Steps.s2?.status, 'skipped');

    // 4. Loop back-edge resets node to pending then parent is cancelled -> stepResults keeps iter-1 usage
    const loopCancelFlow = h.domains.handlers['flows.save']({
      name: 'Loop Cancel Usage Retention',
      goal: 'Retain prior iteration usage when loop body nodes are skipped on cancel.',
      output: 'Out',
      executionMode: 'dag',
      steps: [
        {
          id: 'draft',
          title: 'Draft',
          kind: 'instruction',
          instruction: 'Draft',
          answerSpec: 'ok: boolean',
          maxIterations: 3,
          required: true,
        },
        { id: 'review', title: 'Review', kind: 'instruction', instruction: 'Review', required: true },
        {
          id: 'check',
          title: 'Check',
          kind: 'condition',
          instruction: 'Check',
          conditionExpr: 'ok = true',
          required: true,
        },
      ],
      edges: [
        { from: 'draft', to: 'review' },
        { from: 'review', to: 'check' },
        { from: 'check', to: 'draft', branch: 'no' },
      ],
    }) as { id: string };

    let draftIter = 0;
    let loopRunId = '';
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'draft') {
        draftIter += 1;
        if (draftIter === 1) {
          return { text: '{"ok": false}', data: { usage: { inputTokens: 400, outputTokens: 100, totalTokens: 500 } } };
        }
        h.runtime.runs.cancel(loopRunId);
        await new Promise<void>((_, reject) => {
          if (execution.signal.aborted) {
            reject(new HostError('EXECUTION_CANCELLED'));
            return;
          }
          execution.signal.addEventListener('abort', () => reject(new HostError('EXECUTION_CANCELLED')));
        });
        return { text: 'unreachable' };
      }
      if (stepId === 'review') {
        return { text: 'needs work', data: { usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 } } };
      }
      return { text: 'ok' };
    });

    const start4 = h.domains.handlers['flows.start']({
      flowId: loopCancelFlow.id,
      requestId: 'cr-loop-cancel-usage',
    }) as { runId: string };
    loopRunId = start4.runId;
    const parent4 = await h.waitRun(start4.runId);
    assert.equal(parent4.status, 'cancelled');
    assert.equal(parent4.error, undefined);
    assert.equal(parent4.usage?.totalTokens, 750);
    const p4Steps = parent4.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(p4Steps.draft?.status, 'cancelled');
    assert.equal(p4Steps.draft?.usage?.totalTokens, 500);
    assert.equal(p4Steps.review?.status, 'skipped');
    assert.equal(p4Steps.review?.usage?.totalTokens, 250);
    assert.equal(p4Steps.review?.modelCalls, 1);
    const sumStepTokens = Object.values(p4Steps).reduce((acc, s) => acc + (s.usage?.totalTokens ?? 0), 0);
    assert.equal(sumStepTokens, parent4.usage?.totalTokens);
  } finally {
    await h.cleanup();
  }
});

test('DAG early-exit stops downstream required steps with reason, preserves real required failures, disables web search on LLM conditions, and skips pending downstream steps on required failure', async () => {
  const h = makeHarness();
  try {
    // 1. Early-exit via flow_report_no_update inside a DAG step stops downstream required step cleanly.
    const earlyExitFlow = h.domains.handlers['flows.save']({
      name: 'DAG Early Exit Flow',
      goal: 'Stop downstream waves cleanly when no new updates exist.',
      output: 'Summary',
      executionMode: 'dag',
      steps: [
        { id: 'check_prs', title: 'Check PRs', kind: 'instruction', instruction: 'Check open PRs', required: true },
        {
          id: 'publish_digest',
          title: 'Publish Digest',
          kind: 'instruction',
          instruction: 'Publish summary',
          required: true,
        },
      ],
      edges: [{ from: 'check_prs', to: 'publish_digest' }],
    }) as { id: string };

    const visitedSteps: string[] = [];
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      visitedSteps.push(stepId);
      if (stepId === 'check_prs') {
        const attemptId = execution.attempt({ modelId: 'fake' });
        await execution.callTool(attemptId, 'c-early-1', 'flow_report_no_update', { reason: 'No new PRs' });
        return { text: 'No new PRs found.' };
      }
      return { text: 'Should not execute downstream step.' };
    });

    const startEarly = h.domains.handlers['flows.start']({
      flowId: earlyExitFlow.id,
      requestId: 'dag-early-exit-1',
    }) as { runId: string };
    const earlyDone = await h.waitRun(startEarly.runId);
    assert.equal(earlyDone.status, 'succeeded');
    assert.deepEqual(visitedSteps, ['check_prs']);
    const earlySteps = earlyDone.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(earlySteps.check_prs?.status, 'succeeded');
    assert.equal(earlySteps.publish_digest?.status, 'skipped');
    assert.equal(earlySteps.publish_digest?.error, 'No new PRs');

    // 1b. Unit verification: markFlowEarlyExit & recordFlowStep must never mask a real required failure,
    // while tolerating non-terminal statuses like running/pending/cached.
    const failedPrep: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        stepResults: {
          s1: { status: 'failed', required: true, error: 'UPSTREAM_500' },
          s2: { status: 'pending', required: true },
        },
        stepOutcome: { status: 'failed', error: 'UPSTREAM_500' },
      },
    };
    markFlowEarlyExit(failedPrep, 'No updates');
    assert.equal(failedPrep.metadata?.earlyExitRecorded, undefined);
    assert.equal(failedPrep.metadata?.earlyExitReason, undefined);
    assert.deepEqual(failedPrep.metadata?.stepOutcome, { status: 'failed', error: 'UPSTREAM_500' });

    const runningPrep: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        stepResults: {
          s1: { status: 'running', required: true },
          s2: { status: 'pending', required: true },
          s0: { status: 'cached', required: true },
          s3: { status: 'waiting_approval', required: true },
        },
      },
    };
    markFlowEarlyExit(runningPrep, 'Quiet day');
    assert.equal(runningPrep.metadata?.earlyExitRecorded, true);
    assert.equal(runningPrep.metadata?.earlyExitReason, 'Quiet day');

    const cancelledPrep: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {},
    };
    recordFlowStep(cancelledPrep, 's1', true, 'cancelled', 'RUN_CANCELLED');
    assert.deepEqual(cancelledPrep.metadata?.stepOutcome, { status: 'failed', error: 'RUN_CANCELLED' });
    markFlowEarlyExit(cancelledPrep, 'No updates');
    assert.equal(cancelledPrep.metadata?.earlyExitRecorded, undefined);
    assert.equal(cancelledPrep.metadata?.earlyExitReason, undefined);
    assert.deepEqual(cancelledPrep.metadata?.stepOutcome, { status: 'failed', error: 'RUN_CANCELLED' });

    const partialPrep: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {},
    };
    recordFlowStep(partialPrep, 's1', true, 'partial', 'CHILD_PARTIAL');
    assert.deepEqual(partialPrep.metadata?.stepOutcome, { status: 'failed', error: 'CHILD_PARTIAL' });
    markFlowEarlyExit(partialPrep, 'No updates');
    assert.equal(partialPrep.metadata?.earlyExitRecorded, undefined);
    assert.equal(partialPrep.metadata?.earlyExitReason, undefined);
    assert.deepEqual(partialPrep.metadata?.stepOutcome, { status: 'failed', error: 'CHILD_PARTIAL' });

    const recordPrep: PreparedRun = {
      messages: [],
      sessionMode: 'new_ephemeral',
      metadata: {
        stepResults: {
          s_cached: { status: 'cached', required: true },
          s_pending: { status: 'pending', required: true },
        },
      },
    };
    recordFlowStep(recordPrep, 's_ok', true, 'succeeded');
    assert.equal(recordPrep.metadata?.stepOutcome, undefined);

    // 2. LLM condition step must explicitly disable allowWebSearch even when the Flow enables web search.
    const condFlow = h.domains.handlers['flows.save']({
      name: 'Condition No Web Search Flow',
      goal: 'Evaluate a semantic condition without native web search.',
      output: 'Result',
      executionMode: 'dag',
      allowWebSearch: true,
      steps: [
        {
          id: 'judge',
          title: 'Judge',
          kind: 'condition',
          instruction: 'Decide if the message asks for a refund',
          conditionExpr: 'the user explicitly asks for a refund',
          required: true,
        },
        { id: 'yes_branch', title: 'Yes', kind: 'instruction', instruction: 'Handle refund', required: true },
        { id: 'no_branch', title: 'No', kind: 'instruction', instruction: 'Handle general query', required: true },
      ],
      edges: [
        { from: 'judge', to: 'yes_branch', branch: 'yes' },
        { from: 'judge', to: 'no_branch', branch: 'no' },
      ],
    }) as { id: string };

    const seenAllowWebSearch = new Map<string, unknown>();
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      seenAllowWebSearch.set(stepId, execution.prepared.metadata?.allowWebSearch);
      if (stepId === 'judge') {
        return { text: '{"branch":"yes","reason":"Explicit refund request"}' };
      }
      return { text: 'Handled.' };
    });

    const startCond = h.domains.handlers['flows.start']({
      flowId: condFlow.id,
      requestId: 'dag-cond-noweb-1',
    }) as { runId: string };
    const condDone = await h.waitRun(startCond.runId);
    assert.equal(condDone.status, 'succeeded');
    assert.equal(seenAllowWebSearch.get('judge'), false, 'LLM condition step must explicitly set allowWebSearch=false');
    assert.equal(seenAllowWebSearch.get('yes_branch'), true);

    // 3. Required step failure must reconcile all remaining pending downstream steps to skipped.
    const failFlow = h.domains.handlers['flows.save']({
      name: 'Required Failure Reconciles Pending',
      goal: 'Ensure unstarted downstream steps move from pending to skipped when a required step fails.',
      output: 'Result',
      executionMode: 'dag',
      steps: [
        { id: 'step_a', title: 'Step A', kind: 'instruction', instruction: 'Fetch data', required: true },
        { id: 'step_b', title: 'Step B', kind: 'instruction', instruction: 'Transform data', required: true },
        { id: 'step_c', title: 'Step C', kind: 'instruction', instruction: 'Deliver data', required: true },
      ],
      edges: [
        { from: 'step_a', to: 'step_b' },
        { from: 'step_b', to: 'step_c' },
      ],
    }) as { id: string };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'step_a') {
        throw new HostError('MODEL_ENDPOINT_FAILED');
      }
      return { text: 'unreachable' };
    });

    const startFail = h.domains.handlers['flows.start']({
      flowId: failFlow.id,
      requestId: 'dag-fail-reconcile-1',
    }) as { runId: string };
    const failDone = await h.waitRun(startFail.runId);
    assert.equal(failDone.status, 'failed');
    const failSteps = failDone.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(failSteps.step_a?.status, 'failed');
    assert.equal(failSteps.step_b?.status, 'skipped');
    assert.equal(failSteps.step_c?.status, 'skipped');

    // 4. Downstream instruction/tool attachment scoping skips fields shadowed by upstreamTypedKeys.
    const shadowedPayload = resolveStepAttachmentPayload({
      step: {
        id: 'downstream_step',
        title: 'Downstream',
        kind: 'instruction',
        instruction: 'Use {{report}} and {{screenshot}}',
        required: true,
      },
      forwardIncoming: [{ id: 'e1', from: 'entry', to: 'downstream_step' }],
      flowAttachments: {
        allParts: [
          {
            type: 'image',
            attachmentId: 'att-r',
            path: '/tmp/report.png',
            name: 'report.png',
            mimeType: 'image/png',
          },
          {
            type: 'image',
            attachmentId: 'att-s',
            path: '/tmp/shot.png',
            name: 'shot.png',
            mimeType: 'image/png',
          },
        ],
        hasImages: true,
        byField: {
          report: {
            fieldName: 'report',
            fieldType: 'image',
            attachmentIds: ['att-r'],
            parts: [
              {
                type: 'image',
                attachmentId: 'att-r',
                path: '/tmp/report.png',
                name: 'report.png',
                mimeType: 'image/png',
              },
            ],
            hasImages: true,
            textSummary: '',
          },
          screenshot: {
            fieldName: 'screenshot',
            fieldType: 'image',
            attachmentIds: ['att-s'],
            parts: [
              {
                type: 'image',
                attachmentId: 'att-s',
                path: '/tmp/shot.png',
                name: 'shot.png',
                mimeType: 'image/png',
              },
            ],
            hasImages: true,
            textSummary: '',
          },
        },
        textSummary: 'Attachments manifest',
      },
      isSoloRun: false,
      hasCachedUpstreamText: false,
      upstreamTypedKeys: new Set(['report']),
    });
    assert.equal(shadowedPayload.parts.length, 1);
    assert.equal(shadowedPayload.parts[0]?.type, 'image');
    assert.equal(shadowedPayload.parts[0]?.type === 'image' ? shadowedPayload.parts[0].name : '', 'shot.png');
  } finally {
    await h.cleanup();
  }
});

test('DAG parallel approval preserves waiting_approval across sibling model phase transitions and holds slot while compute branch runs', async () => {
  const h = makeHarness({ parallelism: 1 });
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Parallel Approval + Compute DAG',
      goal: 'Run an approval gate and an LLM branch in parallel, then join.',
      output: 'Joined output',
      executionMode: 'dag',
      steps: [
        { id: 'start', title: 'Start', kind: 'instruction', instruction: 'Prepare inputs', required: true },
        {
          id: 'gate',
          title: 'Approval Gate',
          kind: 'approval',
          instruction: 'Approve deploy',
          approvalPrompt: 'Proceed with deploy?',
          required: true,
        },
        { id: 'analyze', title: 'Analyze', kind: 'instruction', instruction: 'Analyze changes', required: true },
        { id: 'join', title: 'Join', kind: 'instruction', instruction: 'Combine results', required: true },
      ],
      edges: [
        { from: 'start', to: 'gate' },
        { from: 'start', to: 'analyze' },
        { from: 'gate', to: 'join', branch: 'yes' },
        { from: 'analyze', to: 'join' },
      ],
    }) as { id: string };

    const bot = h.domains.handlers['bots.save']({ name: 'SideBot', role: 'Helper' }) as { id: string };

    let markAnalyzeEntered!: () => void;
    const analyzeEntered = new Promise<void>((resolve) => {
      markAnalyzeEntered = resolve;
    });
    let releaseAnalyze!: () => void;
    const analyzeGate = new Promise<void>((resolve) => {
      releaseAnalyze = resolve;
    });
    let sideBotStarted = false;

    h.setModel(async (execution) => {
      if (execution.run.request.executor.kind === 'bot') {
        sideBotStarted = true;
        return { text: 'side-bot-done' };
      }
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'analyze') {
        markAnalyzeEntered();
        await analyzeGate;
        // Simulate sibling model attempt phase transitions while approval gate is still pending.
        const attemptId = execution.attempt({ modelId: 'fake' });
        execution.phase(attemptId, 'send_intent');
        execution.phase(attemptId, 'accepted');
        execution.phase(attemptId, 'terminal');
        return { text: 'analysis-ready' };
      }
      if (stepId === 'join') {
        return { text: 'joined-complete' };
      }
      return { text: `step:${stepId}` };
    });

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'dag-parallel-approval-slot',
    }) as { runId: string };

    const attention = await h.waitAttention(started.runId);
    await analyzeEntered;

    // Queue an unrelated BOT run while the compute branch (`analyze`) is still actively running.
    // Because `activeWorkBranches > 0`, the DAG run must NOT release its concurrency slot yet.
    const sideTurn = h.domains.handlers['conversations.send']({
      botId: bot.id,
      requestId: 'side-bot-while-dag-working',
      text: 'Hello side bot',
    }) as { runId: string };

    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(sideBotStarted, false, 'queued run must not steal slot while parallel DAG work branch is active');

    // Release the sibling LLM branch; its phase() calls must NOT overwrite waiting_approval.
    releaseAnalyze();
    // Wait until analyze finishes and releases the slot (only approval park reason remains -> side bot can run).
    const settledSide = await h.waitRun(sideTurn.runId);
    assert.equal(settledSide.status, 'succeeded');
    assert.equal(
      sideBotStarted,
      true,
      'slot should release once all parallel compute branches finish and only approval waits',
    );

    const runWhileWaiting = h.runtime.runs.get(started.runId);
    assert.equal(
      runWhileWaiting?.status,
      'waiting_approval',
      'sibling phase transitions must not clobber waiting_approval',
    );

    // Approving the gate must succeed cleanly (never throw ATTENTION_INACTIVE) and finish the join step.
    const responded = h.runtime.handlers['attention.respond']({
      attentionId: attention.id,
      expectedVersion: attention.version,
      requestId: 'approve-parallel-dag-gate',
      decision: 'allow',
    }) as { id: string; version: number };
    assert.equal(responded.id, attention.id);

    const finalRun = await h.waitRun(started.runId);
    assert.equal(finalRun.status, 'succeeded');
    const stepResults = finalRun.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.gate?.status, 'succeeded');
    assert.equal(stepResults.gate?.branch, 'yes');
    assert.equal(stepResults.analyze?.status, 'succeeded');
    assert.equal(stepResults.join?.status, 'succeeded');
  } finally {
    await h.cleanup();
  }
});
