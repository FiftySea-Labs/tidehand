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
import { HostError, type Data, type Execution, type ExecutionResult, type Models, type Run } from '../../shared/host';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { executeFlowLifecycleTool, restoreFlowUpdateControlAction } from './flow-lifecycle-tools';
import { validateFlowDefinition, type Flows } from './flows';
import { createDomains } from './index';

function makeHarness() {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-visual-dag-'));
  const store = openWorkspace(root);
  const runtime = createRuntime(store);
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
      if (r && ['succeeded', 'failed', 'cancelled', 'interrupted'].includes(r.status)) return r;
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
