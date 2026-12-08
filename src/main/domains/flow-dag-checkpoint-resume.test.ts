import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import type { FlowStepExecutionState } from '../../shared/flow-graph';
import type { Data, Execution, Models, Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { recordRunUnattendedBlock } from '../policy/run-guardrails';
import { projectRunDetail, projectRunSummary } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { executeDagFlow, type FlowDagCheckpoint } from './flow-dag-runner';
import { formatBoundedFlowValues, MAX_FLOW_VALUES_PROMPT_CHARS } from './flow-dag-step-executor';
import {
  boundDagCheckpoint,
  computeFlowInputDigest,
  isBareNoUpdateText,
  MAX_CHECKPOINT_STEP_OUTPUT_CHARS,
  MAX_CHECKPOINT_TOTAL_CHARS,
  readRunDagCheckpoint,
  safeSliceUtf16,
} from './flows/dag-checkpoint';
import { NO_UPDATE_MARKER } from './flows/types';
import { createDomains } from './index';

function createHarness() {
  const dir = mkdtempSync(join(tmpdir(), 'tidehand-dag-ckpt-'));
  const dataDir = join(dir, 'data');
  mkdirSync(dataDir, { recursive: true });
  const store = openWorkspace(dataDir);
  const runtime = createRuntime(store);
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dataDir });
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

  async function waitRun(runId: string, timeoutMs = 4000): Promise<Run> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const current = runtime.runs.get(runId);
      if (current && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(current.status)) {
        return current;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
  }

  return {
    store,
    runtime,
    domains,
    setModel(fn: typeof modelImpl) {
      modelImpl = fn;
    },
    waitRun,
    async cleanup() {
      runtime.pause();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test('Mid-flight DAG step checkpoints persist to SQLite before settlement and resume cleanly on failure or crash', async () => {
  const h = createHarness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Checkpoint Resume Pipeline',
      goal: 'Fetch, transform, and publish results with durable checkpoints.',
      output: 'Final report',
      executionMode: 'dag',
      inputFields: [{ name: 'topic', type: 'text', required: true }],
      steps: [
        {
          id: 'fetch',
          title: 'Fetch',
          kind: 'instruction',
          instruction: 'Fetch data for {{topic}}',
          answerSpec: 'fetchedKey: text',
          required: true,
        },
        {
          id: 'transform',
          title: 'Transform',
          kind: 'instruction',
          instruction: 'Transform {{fetchedKey}}',
          required: true,
        },
        {
          id: 'publish',
          title: 'Publish',
          kind: 'instruction',
          instruction: 'Publish transformed report',
          required: true,
        },
      ],
      edges: [
        { from: 'fetch', to: 'transform' },
        { from: 'transform', to: 'publish' },
      ],
    }) as { id: string; version: number };

    const counts = { fetch: 0, transform: 0, publish: 0 };
    let failTransform = true;
    let midFlightCheckpoint: FlowDagCheckpoint | undefined;
    let midFlightRunStatus: string | undefined;

    h.setModel(async (execution) => {
      const rawStepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (!Object.hasOwn(counts, rawStepId)) {
        return { text: 'ok' };
      }
      const stepId = rawStepId as keyof typeof counts;
      counts[stepId] += 1;
      if (stepId === 'fetch') {
        return { text: '{"fetchedKey": "alpha-1"}' };
      }
      if (stepId === 'transform') {
        // Inspect SQLite on Run 1 BEFORE wave 2 completes or settle() runs!
        if (!midFlightCheckpoint) {
          const liveInSqlite = h.store.get<Run>(STORE_TABLES.runs, execution.run.id);
          midFlightRunStatus = liveInSqlite?.status;
          midFlightCheckpoint = readRunDagCheckpoint(liveInSqlite);
        }
        if (failTransform) {
          return { text: '', status: 'failed', error: 'UPSTREAM_TIMEOUT' };
        }
        return { text: 'transformed-alpha-1' };
      }
      return { text: 'published-alpha-1' };
    });

    // Run 1: Wave 1 (`fetch`) succeeds and checkpoints to SQLite mid-flight; Wave 2 (`transform`) fails.
    const r1Id = (
      h.domains.handlers['flows.start']!({
        flowId: flow.id,
        requestId: 'req-ckpt-1',
        input: { topic: 'radar' },
      }) as { runId: string }
    ).runId;
    const r1 = await h.waitRun(r1Id);
    assert.equal(r1.status, 'failed');
    assert.equal(midFlightRunStatus, 'running', 'checkpoint must be persisted while run is still running');
    assert.ok(midFlightCheckpoint, 'SQLite run record must contain dagCheckpoint after wave 1 completes');
    assert.equal(midFlightCheckpoint!.definitionVersion, flow.version);
    assert.equal(midFlightCheckpoint!.inputDigest, computeFlowInputDigest({ topic: 'radar' }));
    assert.equal(midFlightCheckpoint!.stepResults.fetch?.status, 'succeeded');
    assert.equal(midFlightCheckpoint!.values.fetchedKey, 'alpha-1');
    assert.equal(midFlightCheckpoint!.values.topic, 'radar');
    assert.equal(typeof midFlightCheckpoint!.updatedAt, 'number');

    // Failed run preserves dagCheckpoint after settle() so retry can resume.
    const settledCheckpoint = readRunDagCheckpoint(r1);
    assert.ok(settledCheckpoint, 'failed run must retain dagCheckpoint after settle()');
    assert.equal(settledCheckpoint!.stepResults.fetch?.status, 'succeeded');
    assert.equal(settledCheckpoint!.stepResults.transform?.status, 'failed');

    // Run 2: Retry via flows.rerun({ runId, reuseInput: true }) — must reuse `fetch` without re-executing it!
    failTransform = false;
    const r2Id = (
      h.domains.handlers['flows.rerun']!({
        runId: r1.id,
        reuseInput: true,
        requestId: 'req-ckpt-2',
      }) as { runId: string }
    ).runId;
    const r2 = await h.waitRun(r2Id);
    assert.equal(r2.status, 'succeeded');
    assert.equal(r2.text, 'published-alpha-1');
    assert.deepEqual(
      counts,
      { fetch: 1, transform: 2, publish: 1 },
      'fetch must be hydrated from checkpoint (0 reruns)',
    );
    const r2Steps = r2.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(r2Steps.fetch?.status, 'cached');
    assert.equal(r2Steps.transform?.status, 'succeeded');
    assert.equal(r2Steps.publish?.status, 'succeeded');
    assert.equal(r2.result?.dagCheckpoint, undefined, 'succeeded run clears dagCheckpoint on settlement');

    // Run 3: Simulate a host crash mid-flight BEFORE settle() ever ran (run stays non-terminal with dagCheckpoint).
    const crashedRunId = 'run-crashed-midflight';
    const crashedRun: Run = {
      id: crashedRunId,
      request: {
        requestId: 'req-crashed',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: { topic: 'radar' },
      },
      status: 'running',
      lastSeq: 3,
      createdAt: Date.now() + 1000,
      text: '',
      result: {
        dagCheckpoint: {
          ...midFlightCheckpoint!,
          runId: crashedRunId,
          updatedAt: Date.now() + 1000,
        },
      },
    };
    h.store.put<Run>(STORE_TABLES.runs, crashedRun);

    // First verify direct rerun of crashed/unrecovered run reuses `fetch` from dagCheckpoint.
    const r3Id = (
      h.domains.handlers['flows.rerun']!({
        runId: crashedRunId,
        reuseInput: true,
        requestId: 'req-ckpt-crash-resume',
      }) as { runId: string }
    ).runId;
    const r3 = await h.waitRun(r3Id);
    assert.equal(r3.status, 'succeeded');
    assert.equal(counts.fetch, 1, 'crash resume via rerun must reuse checkpointed fetch without re-running');
    assert.equal(counts.transform, 3);
    assert.equal(counts.publish, 2);

    // Also verify `runtime.recover()` -> `interrupted` (no settle metadata) + `fromStepId` reads the durable checkpoint.
    h.store.put<Run>(STORE_TABLES.runs, { ...crashedRun, id: 'run-recovered-crash', status: 'running' });
    h.runtime.recover();
    const recovered = h.runtime.runs.get('run-recovered-crash');
    assert.equal(recovered?.status, 'interrupted');
    assert.ok(readRunDagCheckpoint(recovered), 'runs.recover() must preserve persisted dagCheckpoint');

    const r4Id = (
      h.domains.handlers['flows.start']!({
        flowId: flow.id,
        fromStepId: 'transform',
        input: { topic: 'radar' },
        requestId: 'req-ckpt-from-step',
      }) as { runId: string }
    ).runId;
    const r4 = await h.waitRun(r4Id);
    assert.equal(r4.status, 'succeeded');
    assert.equal(counts.fetch, 1, 'fromStepId must hydrate fetch from crashed/interrupted checkpoint');
  } finally {
    await h.cleanup();
  }
});

test('Strict checkpoint invalidation rejects mismatched definitionVersion, flowInput, upstream output, or failed/cancelled steps, and bounds payload size', async () => {
  const h = createHarness();
  try {
    let flow = h.domains.handlers['flows.save']!({
      name: 'Invalidation Guard DAG',
      goal: 'Verify strict reuse boundaries.',
      output: 'Summary v1',
      executionMode: 'dag',
      inputFields: [{ name: 'env', type: 'text', required: true }],
      steps: [
        { id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Collect {{env}}', required: true },
        { id: 's2', title: 'Step 2', kind: 'instruction', instruction: 'Analyze', required: true },
        { id: 's3', title: 'Step 3', kind: 'instruction', instruction: 'Finish', required: true },
      ],
      edges: [
        { from: 's1', to: 's2' },
        { from: 's2', to: 's3' },
      ],
    }) as { id: string; version: number };

    const counts = { s1: 0, s2: 0, s3: 0 };
    let failS2 = true;
    let s1Suffix = 'v1';

    h.setModel(async (execution) => {
      const rawStepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (!Object.hasOwn(counts, rawStepId)) {
        return { text: 'ok' };
      }
      const stepId = rawStepId as keyof typeof counts;
      counts[stepId] += 1;
      if (stepId === 's1') return { text: `s1-${s1Suffix}` };
      if (stepId === 's2') {
        if (failS2) return { text: '', status: 'failed', error: 'S2_BOOM' };
        return { text: `s2-after-${s1Suffix}` };
      }
      return { text: `s3-done-${counts.s3}` };
    });

    // Run 1 (v1, env=prod): s1 succeeds, s2 fails -> checkpoint saved.
    const r1 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          requestId: 'req-inv-1',
          input: { env: 'prod' },
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r1.status, 'failed');
    assert.deepEqual(counts, { s1: 1, s2: 1, s3: 0 });
    const cp1 = readRunDagCheckpoint(r1)!;
    assert.ok(cp1);

    // 1. Different flowInput -> MUST invalidate checkpoint (re-runs s1!)
    failS2 = false;
    const rDiffInput = await h.waitRun(
      (
        h.domains.handlers['flows.rerun']!({
          runId: r1.id,
          reuseInput: false,
          input: { env: 'staging' },
          requestId: 'req-inv-diff-input',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(rDiffInput.status, 'succeeded');
    assert.equal(counts.s1, 2, 'different flowInput must invalidate checkpointed s1');
    assert.equal(counts.s2, 2);
    assert.equal(counts.s3, 1);

    // 2. Different definitionVersion (edit flow.output -> v2) -> MUST invalidate v1 checkpoint!
    flow = h.domains.handlers['flows.save']!({
      id: flow.id,
      expectedVersion: flow.version,
      name: 'Invalidation Guard DAG',
      goal: 'Verify strict reuse boundaries.',
      output: 'Summary v2',
      executionMode: 'dag',
      inputFields: [{ name: 'env', type: 'text', required: true }],
      steps: [
        { id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Collect {{env}}', required: true },
        { id: 's2', title: 'Step 2', kind: 'instruction', instruction: 'Analyze', required: true },
        { id: 's3', title: 'Step 3', kind: 'instruction', instruction: 'Finish', required: true },
      ],
      edges: [
        { from: 's1', to: 's2' },
        { from: 's2', to: 's3' },
      ],
    }) as { id: string; version: number };
    assert.equal(flow.version, 2);

    const rDiffVer = await h.waitRun(
      (
        h.domains.handlers['flows.rerun']!({
          runId: r1.id,
          reuseInput: true,
          requestId: 'req-inv-diff-ver',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(rDiffVer.status, 'succeeded');
    assert.equal(counts.s1, 3, 'definitionVersion mismatch must invalidate checkpointed s1');

    // 3. Upstream output change (solo s1 produces new output) invalidates s2 on fromStepId:'s3'
    s1Suffix = 'v2';
    const rSolo = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          onlyStepId: 's1',
          input: { env: 'prod' },
          requestId: 'req-inv-solo-s1',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(rSolo.status, 'succeeded');
    assert.equal(counts.s1, 4);

    const rFromS3 = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: flow.id,
          fromStepId: 's3',
          input: { env: 'prod' },
          requestId: 'req-inv-from-s3',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(rFromS3.status, 'succeeded');
    assert.equal(counts.s1, 4, 'fresh s1 stays cached');
    assert.equal(counts.s2, 4, 's2 must re-run because upstream s1 output changed');

    // 4. Explicit FlowDagCheckpointHooks: failed/cancelled steps in initialCheckpoint are never hydrated;
    //    saveCheckpoint fires per wave and clearCheckpoint fires on clean completion.
    const savedSnapshots: FlowDagCheckpoint[] = [];
    const clearedRunIds: string[] = [];
    const directRun: Run = {
      id: 'run-direct-hooks',
      request: {
        requestId: 'req-direct-hooks',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: { env: 'prod' },
      },
      status: 'running',
      lastSeq: 0,
      createdAt: Date.now(),
      text: '',
    };
    h.store.put(STORE_TABLES.runs, directRun);
    const directStepCounts = { s1: 0, s2: 0, s3: 0 };
    const rSoloSteps = rSolo.result?.stepResults as Record<string, FlowStepExecutionState>;
    const initialCp: FlowDagCheckpoint = {
      version: 1,
      runId: 'prior-cancelled',
      flowId: flow.id,
      definitionVersion: flow.version,
      inputDigest: computeFlowInputDigest({ env: 'prod' }),
      seq: 2,
      stepResults: {
        s1: rSoloSteps.s1!, // valid succeeded step -> hydrated
        s2: { status: 'cancelled', required: true, output: 'partial', fingerprint: 'anything' }, // MUST NOT hydrate
        s3: { status: 'failed', required: true, error: 'ERR', fingerprint: 'anything' }, // MUST NOT hydrate
      },
      values: { env: 'prod' },
      updatedAt: Date.now(),
    };
    const directRes = await executeDagFlow({
      store: h.store,
      runs: h.runtime.runs,
      execution: {
        run: directRun,
        prepared: {
          sessionMode: 'new_ephemeral',
          messages: [
            { role: 'system', content: 'sys' },
            { role: 'user', content: 'usr' },
          ],
          metadata: {
            flowId: flow.id,
            flowGoal: 'Verify strict reuse boundaries.',
            definitionVersion: flow.version,
            allSteps: [
              { id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Collect {{env}}', required: true },
              { id: 's2', title: 'Step 2', kind: 'instruction', instruction: 'Analyze', required: true },
              { id: 's3', title: 'Step 3', kind: 'instruction', instruction: 'Finish', required: true },
            ],
            edges: [
              { id: 'e1', from: 's1', to: 's2' },
              { id: 'e2', from: 's2', to: 's3' },
            ],
          },
        },
        signal: new AbortController().signal,
        attempt: () => 'att-direct',
        phase: () => {},
        delta: () => {},
        callTool: async () => ({}),
        ask: async () => ({ decision: 'allow' }),
      },
      executeModelStep: async (subExec) => {
        const stepId = String(subExec.prepared.metadata?.activeDagStepId ?? '') as keyof typeof directStepCounts;
        directStepCounts[stepId] += 1;
        return { text: `fresh-${stepId}` };
      },
      checkpoint: {
        initialCheckpoint: initialCp,
        saveCheckpoint: (cp) => savedSnapshots.push(cp),
        clearCheckpoint: (id) => clearedRunIds.push(id),
      },
    });
    assert.equal(directRes.status, 'succeeded');
    assert.deepEqual(
      directStepCounts,
      { s1: 0, s2: 1, s3: 1 },
      'cancelled/failed checkpoint entries must never hydrate',
    );
    assert.ok(savedSnapshots.length >= 2, 'saveCheckpoint must fire incrementally across waves');
    assert.deepEqual(clearedRunIds, ['run-direct-hooks'], 'clearCheckpoint must fire on clean completion');

    // 5. Bound checkpoint size prevents SQLite row bloat for huge outputs & values.
    const hugeCheckpoint: FlowDagCheckpoint = {
      version: 1,
      runId: 'run-huge',
      flowId: flow.id,
      definitionVersion: 1,
      inputDigest: 'abc',
      seq: 10,
      stepResults: Object.fromEntries(
        Array.from({ length: 12 }, (_, idx) => [
          `step_${idx}`,
          { status: 'succeeded' as const, required: true, output: 'X'.repeat(30_000) },
        ]),
      ),
      values: {
        giantA: 'Y'.repeat(50_000),
        giantB: 'Z'.repeat(50_000),
      },
      updatedAt: Date.now(),
    };
    const bounded = boundDagCheckpoint(hugeCheckpoint);
    assert.ok(
      JSON.stringify(bounded).length <= MAX_CHECKPOINT_TOTAL_CHARS,
      `bounded checkpoint (${JSON.stringify(bounded).length}) must stay <= ${MAX_CHECKPOINT_TOTAL_CHARS}`,
    );
    for (const st of Object.values(bounded.stepResults)) {
      assert.ok((st.output?.length ?? 0) <= MAX_CHECKPOINT_STEP_OUTPUT_CHARS);
    }
  } finally {
    await h.cleanup();
  }
});

test('formatBoundedFlowValues caps oversized JSON payloads in both condition and instruction step prompts', async () => {
  // 1. Unit checks: small values verbatim, huge string preserves siblings, huge object respects hard cap.
  const small = { topic: 'TideHand', count: 3 };
  assert.equal(formatBoundedFlowValues(small), JSON.stringify(small, null, 2));

  const singleHugeField = { blob: 'A'.repeat(60_000), keepMe: 'visible-token' };
  const boundedSingle = formatBoundedFlowValues(singleHugeField, 8_000);
  assert.ok(boundedSingle.length <= 8_000, 'bounded output must obey maxChars');
  assert.ok(boundedSingle.includes('visible-token'), 'sibling scalar field must remain visible');
  assert.ok(boundedSingle.includes('truncated'), 'truncation indicator must be present');

  const manyFields = Object.fromEntries(Array.from({ length: 500 }, (_, i) => [`field_${i}`, 'V'.repeat(200)]));
  const boundedMany = formatBoundedFlowValues(manyFields, 4_000);
  assert.ok(boundedMany.length <= 4_000, 'multi-key payload must strictly obey maxChars');
  assert.ok(boundedMany.includes('[truncated:'), 'multi-key truncation must include explicit total/limit indicator');

  // Circular reference & bigint safety
  const cyclic: Record<string, unknown> = { id: BigInt(42) };
  cyclic.self = cyclic;
  const cyclicFormatted = formatBoundedFlowValues(cyclic, 500);
  assert.ok(cyclicFormatted.includes('"42"'));
  assert.ok(cyclicFormatted.includes('[Circular]'));

  // 2. End-to-end DAG test: both LLM `condition` and `instruction` prompts bound huge `values`.
  const h = createHarness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Bounded Values Prompt DAG',
      goal: 'Keep LLM step prompts bounded even with huge JSON inputs.',
      output: 'Result',
      executionMode: 'dag',
      steps: [
        {
          id: 'produce',
          title: 'Produce',
          kind: 'instruction',
          instruction: 'Produce huge typed payload',
          answerSpec: 'hugePayload: text\nsmallFlag: text',
          required: true,
        },
        {
          id: 'semantic_cond',
          title: 'Semantic Check',
          kind: 'condition',
          instruction: 'Check whether payload is actionable',
          conditionExpr: 'The payload looks actionable',
          required: true,
        },
        {
          id: 'summarize',
          title: 'Summarize',
          kind: 'instruction',
          instruction: 'Summarize key facts',
          required: true,
        },
      ],
      edges: [
        { from: 'produce', to: 'semantic_cond' },
        { from: 'semantic_cond', to: 'summarize', branch: 'yes' },
      ],
    }) as { id: string };

    const capturedPrompts: Record<string, string> = {};
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      const userMsg = execution.prepared.messages[execution.prepared.messages.length - 1]!.content;
      capturedPrompts[stepId] = userMsg;
      if (stepId === 'produce') {
        return { text: JSON.stringify({ hugePayload: 'H'.repeat(120_000), smallFlag: 'keep-flag-99' }) };
      }
      if (stepId === 'semantic_cond') {
        return { text: '{"branch":"yes","reason":"ok"}' };
      }
      return { text: 'Bounded summary complete' };
    });

    const runId = (
      h.domains.handlers['flows.start']!({
        flowId: flow.id,
        requestId: 'req-bounded-prompt',
      }) as { runId: string }
    ).runId;
    const run = await h.waitRun(runId);
    assert.equal(run.status, 'succeeded');

    for (const stepId of ['semantic_cond', 'summarize'] as const) {
      const prompt = capturedPrompts[stepId] ?? '';
      assert.ok(prompt.length > 0, `${stepId} must have executed`);
      assert.ok(
        prompt.length < MAX_FLOW_VALUES_PROMPT_CHARS + 36_000,
        `${stepId} prompt (${prompt.length}) must be bounded well below raw 120K values JSON`,
      );
      const marker = stepId === 'semantic_cond' ? 'Structured fields:\n' : 'Available input & typed fields:\n';
      const idx = prompt.indexOf(marker);
      assert.ok(idx >= 0, `${stepId} prompt must include ${marker}`);
      const valuesSection = prompt.slice(idx + marker.length);
      assert.ok(
        valuesSection.length <= MAX_FLOW_VALUES_PROMPT_CHARS,
        `${stepId} values section (${valuesSection.length}) must stay <= ${MAX_FLOW_VALUES_PROMPT_CHARS}`,
      );
      assert.ok(valuesSection.includes('truncated'), `${stepId} values section must indicate truncation`);
      assert.ok(valuesSection.includes('keep-flag-99'), `${stepId} values section must preserve small sibling field`);
    }
  } finally {
    await h.cleanup();
  }
});

test('Loop back-edge reset clears stale output, typedAnswer, branch, error, usage, fingerprint, and values before next iteration', async () => {
  const h = createHarness();
  try {
    const flow = h.domains.handlers['flows.save']!({
      name: 'Clean Loop Reset DAG',
      goal: 'Ensure zero stale state bleed across loop iterations.',
      output: 'Final draft',
      executionMode: 'dag',
      steps: [
        {
          id: 'draft',
          title: 'Draft',
          kind: 'instruction',
          instruction: 'Write draft',
          answerSpec: 'score: integer\niter1Only?: text',
          maxIterations: 3,
          required: true,
        },
        {
          id: 'review',
          title: 'Review',
          kind: 'instruction',
          instruction: 'Review draft',
          answerSpec: 'reviewNote?: text',
          required: true,
        },
        {
          id: 'gate',
          title: 'Score Gate',
          kind: 'condition',
          instruction: 'Check score >= 90',
          conditionExpr: 'score >= 90',
          required: true,
        },
        {
          id: 'done',
          title: 'Finalize',
          kind: 'instruction',
          instruction: 'Finalize score {{score}}',
          required: true,
        },
      ],
      edges: [
        { from: 'draft', to: 'review' },
        { from: 'review', to: 'gate' },
        { from: 'gate', to: 'draft', branch: 'no' },
        { from: 'gate', to: 'done', branch: 'yes' },
      ],
    }) as { id: string };

    let draftCalls = 0;
    let reviewCalls = 0;
    let draftIter2Prompt = '';
    let donePrompt = '';
    let observedResetReviewState: FlowStepExecutionState | undefined;
    let observedResetGateState: FlowStepExecutionState | undefined;

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      const userMsg = execution.prepared.messages[execution.prepared.messages.length - 1]!.content;
      if (stepId === 'draft') {
        draftCalls += 1;
        if (draftCalls === 1) {
          return {
            text: '{"score": 50, "iter1Only": "STALE_ITER1_MARKER"}',
            data: { usage: { inputTokens: 100, outputTokens: 20, totalTokens: 120 } },
          };
        }
        draftIter2Prompt = userMsg;
        const liveSteps = execution.prepared.metadata?.stepResults as Record<string, FlowStepExecutionState>;
        observedResetReviewState = liveSteps.review ? { ...liveSteps.review } : undefined;
        observedResetGateState = liveSteps.gate ? { ...liveSteps.gate } : undefined;
        // Iteration 2 intentionally omits `iter1Only`!
        return {
          text: '{"score": 95}',
          data: { usage: { inputTokens: 110, outputTokens: 30, totalTokens: 140 } },
        };
      }
      if (stepId === 'review') {
        reviewCalls += 1;
        if (reviewCalls === 1) {
          return {
            text: '{"reviewNote": "STALE_REVIEW_ITER1"}',
            data: { usage: { inputTokens: 50, outputTokens: 10, totalTokens: 60 } },
          };
        }
        return {
          text: '{}',
          data: { usage: { inputTokens: 60, outputTokens: 15, totalTokens: 75 } },
        };
      }
      if (stepId === 'done') {
        donePrompt = userMsg;
        return { text: 'Finalized cleanly at 95' };
      }
      return { text: 'ok' };
    });

    const runId = (
      h.domains.handlers['flows.start']!({
        flowId: flow.id,
        requestId: 'req-clean-loop',
      }) as { runId: string }
    ).runId;
    const run = await h.waitRun(runId);
    assert.equal(run.status, 'succeeded');
    assert.equal(draftCalls, 2);
    assert.equal(reviewCalls, 2);

    // Verify reset nodes had all stale fields explicitly cleared while pending for iter 2!
    assert.equal(observedResetReviewState?.status, 'pending');
    assert.equal(observedResetReviewState?.output, undefined);
    assert.equal(observedResetReviewState?.typedAnswer, undefined);
    assert.equal(observedResetReviewState?.branch, undefined);
    assert.equal(observedResetReviewState?.error, undefined);
    assert.equal(observedResetReviewState?.usage, undefined);
    assert.equal(observedResetReviewState?.fingerprint, undefined);

    assert.equal(observedResetGateState?.status, 'pending');
    assert.equal(observedResetGateState?.branch, undefined);
    assert.equal(observedResetGateState?.output, undefined);
    assert.equal(observedResetGateState?.fingerprint, undefined);

    // Verify zero stale values bled into draft iter 2 or final done step!
    assert.equal(
      draftIter2Prompt.includes('STALE_ITER1_MARKER'),
      false,
      'iter 1 draft typedAnswer must not bleed into iter 2',
    );
    assert.equal(
      draftIter2Prompt.includes('STALE_REVIEW_ITER1'),
      false,
      'iter 1 review typedAnswer must not bleed into iter 2',
    );
    assert.equal(
      donePrompt.includes('STALE_ITER1_MARKER'),
      false,
      'omitted iter 1 optional field must not bleed into done',
    );
    assert.equal(
      donePrompt.includes('STALE_REVIEW_ITER1'),
      false,
      'omitted iter 1 review field must not bleed into done',
    );
    assert.ok(donePrompt.includes('95'));

    // Multi-iteration billing totals must still reconcile accurately (120 + 140 + 60 + 75 = 395).
    const finalSteps = run.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(finalSteps.draft?.usage?.totalTokens, 260);
    assert.equal(finalSteps.review?.usage?.totalTokens, 135);
    assert.equal(run.usage?.totalTokens, 395);
  } finally {
    await h.cleanup();
  }
});

test('Multi-leaf DAG normalizes bare [[no-update]] cleanly when silentWhenNoUpdate is enabled (all silent vs mixed vs disabled)', async () => {
  const h = createHarness();
  try {
    const quietFlow = h.domains.handlers['flows.save']!({
      name: 'Multi-Leaf Watch DAG',
      goal: 'Monitor two independent sources quietly.',
      output: 'Digest',
      executionMode: 'dag',
      silentWhenNoUpdate: true,
      steps: [
        { id: 'init', title: 'Init', kind: 'instruction', instruction: 'Prepare check', required: true },
        { id: 'leaf_a', title: 'GitHub Alerts', kind: 'instruction', instruction: 'Check GitHub', required: true },
        { id: 'leaf_b', title: 'Server Alerts', kind: 'instruction', instruction: 'Check Servers', required: true },
      ],
      edges: [
        { from: 'init', to: 'leaf_a' },
        { from: 'init', to: 'leaf_b' },
      ],
    }) as { id: string };

    // 1. ALL active leaves return bare [[no-update]] (one with surrounding whitespace) -> noUpdate: true, bare marker, no ### headers!
    let leafAOut = NO_UPDATE_MARKER;
    let leafBOut = `  ${NO_UPDATE_MARKER}\n`;
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'init') return { text: 'sources ready' };
      if (stepId === 'leaf_a') return { text: leafAOut };
      return { text: leafBOut };
    });

    const allSilentRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: quietFlow.id,
          requestId: 'req-quiet-all',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(allSilentRun.status, 'succeeded');
    assert.equal(
      allSilentRun.text,
      NO_UPDATE_MARKER,
      'all-silent multi-leaf DAG must not wrap [[no-update]] with headings',
    );
    assert.equal(allSilentRun.result?.noUpdate, true);

    // 2. MIXED leaves: leaf_a produces real content, leaf_b returns bare [[no-update]] -> omit leaf_b completely!
    leafAOut = 'Critical: API error rate spiked to 8%.';
    leafBOut = NO_UPDATE_MARKER;
    const mixedRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: quietFlow.id,
          requestId: 'req-quiet-mixed',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(mixedRun.status, 'succeeded');
    assert.equal(mixedRun.text, 'Critical: API error rate spiked to 8%.');
    assert.equal(
      mixedRun.text.includes(NO_UPDATE_MARKER),
      false,
      'bare [[no-update]] leaf must be omitted from output',
    );
    assert.equal(mixedRun.text.includes('Server Alerts'), false, 'omitted silent leaf heading must not appear');
    assert.equal(mixedRun.result?.noUpdate, undefined);

    // 3. Three-leaf mixed: two content leaves + one bare [[no-update]] leaf -> keeps both content leaves with headings, omits silent leaf!
    const threeLeafFlow = h.domains.handlers['flows.save']!({
      name: 'Three-Leaf Watch DAG',
      goal: 'Monitor three sources quietly.',
      output: 'Digest',
      executionMode: 'dag',
      silentWhenNoUpdate: true,
      steps: [
        { id: 'leaf_1', title: 'Source One', kind: 'instruction', instruction: 'Check 1', required: true },
        { id: 'leaf_2', title: 'Source Two', kind: 'instruction', instruction: 'Check 2', required: true },
        { id: 'leaf_3', title: 'Source Three', kind: 'instruction', instruction: 'Check 3', required: true },
      ],
      edges: [],
    }) as { id: string };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'leaf_1') return { text: 'Alert 1' };
      if (stepId === 'leaf_2') return { text: NO_UPDATE_MARKER };
      return { text: 'Alert 3' };
    });

    const threeLeafRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: threeLeafFlow.id,
          requestId: 'req-quiet-3leaf',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(threeLeafRun.status, 'succeeded');
    assert.ok(threeLeafRun.text.includes('### Source One\n\nAlert 1'));
    assert.ok(threeLeafRun.text.includes('### Source Three\n\nAlert 3'));
    assert.equal(threeLeafRun.text.includes('Source Two'), false);
    assert.equal(threeLeafRun.text.includes(NO_UPDATE_MARKER), false);
    assert.equal(threeLeafRun.result?.noUpdate, undefined);

    // 4. Non-quiet Flow (`silentWhenNoUpdate: false`) does NOT strip [[no-update]] or set noUpdate!
    const loudFlow = h.domains.handlers['flows.save']!({
      name: 'Non-Quiet Multi-Leaf DAG',
      goal: 'Always report literal output.',
      output: 'Digest',
      executionMode: 'dag',
      silentWhenNoUpdate: false,
      steps: [
        { id: 'a', title: 'A', kind: 'instruction', instruction: 'Check A', required: true },
        { id: 'b', title: 'B', kind: 'instruction', instruction: 'Check B', required: true },
      ],
      edges: [],
    }) as { id: string };

    h.setModel(async () => ({ text: NO_UPDATE_MARKER }));
    const loudRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({
          flowId: loudFlow.id,
          requestId: 'req-loud-multi',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(loudRun.status, 'succeeded');
    assert.equal(loudRun.result?.noUpdate, undefined);
    assert.ok(loudRun.text.includes('### A'));
    assert.ok(loudRun.text.includes('### B'));
  } finally {
    await h.cleanup();
  }
});

test('Truncated checkpoints fail closed, huge typedAnswer stays <= 128 KB, and 2-hop retries preserve untruncated 20 KB outputs', async () => {
  const h = createHarness();
  try {
    // 1. >128 KB typedAnswer is strictly bounded and stepId is marked in truncatedStepIds.
    const hugeTypedCheckpoint: FlowDagCheckpoint = {
      version: 1,
      runId: 'run-huge-typed',
      flowId: 'flow-huge-typed',
      definitionVersion: 1,
      inputDigest: 'digest-1',
      seq: 2,
      stepResults: {
        step_big_typed: {
          status: 'succeeded',
          required: true,
          output: 'compact summary',
          typedAnswer: { massiveBlob: 'T'.repeat(200_000) },
          fingerprint: 'fp-big',
        },
      },
      values: { massiveBlob: 'T'.repeat(200_000) },
      stepMeta: { step_big_typed: { seq: 1, iterations: 1 } },
      updatedAt: Date.now(),
    };
    const boundedTyped = boundDagCheckpoint(hugeTypedCheckpoint);
    assert.ok(
      JSON.stringify(boundedTyped).length <= MAX_CHECKPOINT_TOTAL_CHARS,
      `bounded checkpoint with >128 KB typedAnswer must stay <= ${MAX_CHECKPOINT_TOTAL_CHARS}`,
    );
    assert.equal(boundedTyped.stepResults.step_big_typed?.typedAnswer, undefined);
    assert.deepEqual(boundedTyped.truncatedStepIds, ['step_big_typed']);

    // 2. 2-hop retry with 20 KB step A output + fail-closed on checkpoint-only truncated run!
    const flow = h.domains.handlers['flows.save']!({
      name: 'Two-Hop Large Output Resume DAG',
      goal: 'Preserve 20 KB step A output across 2 retries and fail closed if only truncated checkpoint exists.',
      output: 'Final',
      executionMode: 'dag',
      steps: [
        { id: 'step_a', title: 'Step A', kind: 'instruction', instruction: 'Generate 20KB payload', required: true },
        { id: 'step_b', title: 'Step B', kind: 'instruction', instruction: 'Process payload', required: true },
        { id: 'step_c', title: 'Step C', kind: 'instruction', instruction: 'Finalize', required: true },
      ],
      edges: [
        { from: 'step_a', to: 'step_b' },
        { from: 'step_b', to: 'step_c' },
      ],
    }) as { id: string; version: number };

    const full20Kb = `HEADER-${'A'.repeat(20_000)}-TAIL_MARKER`;
    const counts = { step_a: 0, step_b: 0, step_c: 0 };
    let failB = true;
    let failC = true;
    let stepBReceivedTail = false;

    h.setModel(async (execution) => {
      const rawStepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (!Object.hasOwn(counts, rawStepId)) {
        return { text: 'ok' };
      }
      const stepId = rawStepId as keyof typeof counts;
      counts[stepId] += 1;
      if (stepId === 'step_a') {
        return { text: full20Kb };
      }
      if (stepId === 'step_b') {
        const prompt = execution.prepared.messages[execution.prepared.messages.length - 1]!.content;
        stepBReceivedTail = prompt.includes('-TAIL_MARKER');
        if (failB) return { text: '', status: 'failed', error: 'B_FAIL_1' };
        return { text: 'b-processed-full-20kb' };
      }
      if (failC) return { text: '', status: 'failed', error: 'C_FAIL_2' };
      return { text: 'c-final-ok' };
    });

    // Run 1: A succeeds with 20 KB (> 16 KB checkpoint cap), B fails.
    const r1 = await h.waitRun(
      (h.domains.handlers['flows.start']!({ flowId: flow.id, requestId: 'req-2hop-1' }) as { runId: string }).runId,
    );
    assert.equal(r1.status, 'failed');
    assert.deepEqual(counts, { step_a: 1, step_b: 1, step_c: 0 });
    const cp1 = readRunDagCheckpoint(r1)!;
    assert.ok(cp1.truncatedStepIds?.includes('step_a'), 'checkpoint must record step_a as truncated (>16 KB)');
    const r1Steps = r1.result?.stepResults as Record<string, FlowStepExecutionState> | undefined;
    assert.equal(r1Steps?.step_a?.output, full20Kb);

    // Run 2 (Hop 1): A hydrates as 'cached' recovering full 20 KB from live stepResults, B succeeds, C fails.
    failB = false;
    const r2 = await h.waitRun(
      (
        h.domains.handlers['flows.rerun']!({
          runId: r1.id,
          reuseInput: true,
          requestId: 'req-2hop-2',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r2.status, 'failed');
    assert.deepEqual(counts, { step_a: 1, step_b: 2, step_c: 1 });
    assert.equal(stepBReceivedTail, true, 'Run 2 step B must receive untruncated 20 KB output from step A');
    const r2Steps = r2.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(r2Steps.step_a?.status, 'cached');
    assert.equal(r2Steps.step_a?.output, full20Kb);

    // Run 3 (Hop 2): A ('cached' in Run 2) AND B ('succeeded' in Run 2) MUST BOTH hydrate cleanly; only C runs!
    failC = false;
    const r3 = await h.waitRun(
      (
        h.domains.handlers['flows.rerun']!({
          runId: r2.id,
          reuseInput: true,
          requestId: 'req-2hop-3',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r3.status, 'succeeded');
    assert.equal(r3.text, 'c-final-ok');
    assert.deepEqual(
      counts,
      { step_a: 1, step_b: 2, step_c: 2 },
      '2-hop retry must preserve cached 20 KB step A and succeeded step B without re-running either',
    );

    // 3. Fail-closed: if a run ONLY has a truncated dagCheckpoint (no untruncated live stepResults),
    //    resuming MUST NOT hydrate the truncated step_a and must recompute it fresh!
    const truncatedOnlyRunId = 'run-truncated-only';
    h.store.put<Run>(STORE_TABLES.runs, {
      id: truncatedOnlyRunId,
      request: {
        requestId: 'req-trunc-only',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
      },
      status: 'interrupted',
      lastSeq: 1,
      createdAt: Date.now() + 5000,
      text: '',
      result: {
        dagCheckpoint: { ...cp1, runId: truncatedOnlyRunId },
      },
    });
    const r4 = await h.waitRun(
      (
        h.domains.handlers['flows.rerun']!({
          runId: truncatedOnlyRunId,
          reuseInput: true,
          requestId: 'req-trunc-rerun',
        }) as { runId: string }
      ).runId,
    );
    assert.equal(r4.status, 'succeeded');
    assert.equal(counts.step_a, 2, 'truncated-only checkpoint must fail closed and re-execute step_a');
    assert.equal(stepBReceivedTail, true, 'recomputed step_a must deliver full 20 KB output to step_b');
  } finally {
    await h.cleanup();
  }
});

test('Partial and guardrail-blocked DAG runs never leak noUpdate: true, and case-insensitive bare [[NO-UPDATE]] works cleanly', async () => {
  assert.equal(isBareNoUpdateText('[[no-update]]'), true);
  assert.equal(isBareNoUpdateText('  [[NO-UPDATE]]\n'), true);
  assert.equal(isBareNoUpdateText('[[No-Update]]\n[[no-update]]'), true);
  assert.equal(isBareNoUpdateText('Return `[[no-update]]` when idle'), false);

  const h = createHarness();
  try {
    // 1. Case-insensitive [[NO-UPDATE]] vs prose mentioning [[no-update]]
    const caseFlow = h.domains.handlers['flows.save']!({
      name: 'Case Insensitive Quiet DAG',
      goal: 'Check case-insensitive no-update normalization.',
      output: 'Digest',
      executionMode: 'dag',
      silentWhenNoUpdate: true,
      steps: [
        { id: 'leaf_a', title: 'Leaf A', kind: 'instruction', instruction: 'Check A', required: true },
        { id: 'leaf_b', title: 'Leaf B', kind: 'instruction', instruction: 'Check B', required: true },
      ],
      edges: [],
    }) as { id: string };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      return { text: stepId === 'leaf_a' ? '[[NO-UPDATE]]' : '  [[No-Update]]\n' };
    });
    const upperRun = await h.waitRun(
      (h.domains.handlers['flows.start']!({ flowId: caseFlow.id, requestId: 'req-ci-upper' }) as { runId: string })
        .runId,
    );
    assert.equal(upperRun.status, 'succeeded');
    assert.equal(upperRun.text, NO_UPDATE_MARKER);
    assert.equal(upperRun.result?.noUpdate, true);

    // Prose containing [[no-update]] must be preserved verbatim (not suppressed!)
    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      return { text: stepId === 'leaf_a' ? 'Return `[[no-update]]` when idle' : '[[NO-UPDATE]]' };
    });
    const proseRun = await h.waitRun(
      (h.domains.handlers['flows.start']!({ flowId: caseFlow.id, requestId: 'req-ci-prose' }) as { runId: string })
        .runId,
    );
    assert.equal(proseRun.status, 'succeeded');
    assert.equal(proseRun.text, 'Return `[[no-update]]` when idle');
    assert.equal(proseRun.result?.noUpdate, undefined);

    // 2. Partial run (optional leaf fails + sibling leaf returns [[no-update]]) must NEVER leak noUpdate: true!
    const partialFlow = h.domains.handlers['flows.save']!({
      name: 'Partial Leaf Quiet DAG',
      goal: 'Optional failure must prevent noUpdate suppression.',
      output: 'Digest',
      executionMode: 'dag',
      silentWhenNoUpdate: true,
      steps: [
        { id: 'opt_leaf', title: 'Optional Leaf', kind: 'instruction', instruction: 'Optional', required: false },
        { id: 'req_leaf', title: 'Required Leaf', kind: 'instruction', instruction: 'Required', required: true },
      ],
      edges: [],
    }) as { id: string };

    h.setModel(async (execution) => {
      const stepId = String(execution.prepared.metadata?.activeDagStepId ?? '');
      if (stepId === 'opt_leaf') return { text: '', status: 'failed', error: 'OPTIONAL_SOURCE_DOWN' };
      return { text: NO_UPDATE_MARKER };
    });
    const partialRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({ flowId: partialFlow.id, requestId: 'req-partial-noupdate' }) as {
          runId: string;
        }
      ).runId,
    );
    assert.equal(partialRun.status, 'partial');
    assert.equal(partialRun.result?.noUpdate, undefined, 'partial run must never set run.result.noUpdate = true');

    // 3. Guardrail-blocked run returning [[no-update]] must NEVER leak run.result.noUpdate = true!
    h.setModel(async (execution) => {
      recordRunUnattendedBlock(h.store, execution.run.id, {
        toolName: 'browser_click',
        reason: 'approval_required',
        blockedAt: Date.now(),
      });
      return { text: NO_UPDATE_MARKER };
    });
    const guardrailRun = await h.waitRun(
      (
        h.domains.handlers['flows.start']!({ flowId: caseFlow.id, requestId: 'req-guardrail-noupdate' }) as {
          runId: string;
        }
      ).runId,
    );
    assert.equal(guardrailRun.status, 'succeeded');
    assert.ok(guardrailRun.result?.unattendedBlocked, 'guardrail notice must be persisted');
    assert.equal(
      guardrailRun.result?.noUpdate,
      undefined,
      'guardrail-blocked run must never leak run.result.noUpdate = true',
    );
  } finally {
    await h.cleanup();
  }
});

test('formatBoundedFlowValues handles shared non-circular refs, circular refs, throwing getters/toJSON, UTF-16 surrogates, and exact counts', () => {
  // 1. Shared non-circular references serialize cleanly without false [Circular]
  const shared = { x: 1, label: 'ok' };
  const formattedShared = formatBoundedFlowValues({ a: shared, b: shared }, 4_000);
  assert.equal(
    formattedShared.includes('[Circular]'),
    false,
    'shared non-circular object must not be marked [Circular]',
  );
  const parsedShared = JSON.parse(formattedShared) as { a: { x: number }; b: { x: number } };
  assert.deepEqual(parsedShared.a, shared);
  assert.deepEqual(parsedShared.b, shared);

  // 2. True circular reference produces [Circular] cleanly
  const circular: Record<string, unknown> = { name: 'root' };
  circular.self = circular;
  const formattedCircular = formatBoundedFlowValues(circular, 4_000);
  assert.ok(formattedCircular.includes('[Circular]'));

  // 3. Throwing getter & throwing toJSON never crash formatting
  const hostile: Record<string, unknown> = {
    safe: 'still-here',
    badToJson: {
      toJSON() {
        throw new Error('toJSON exploded');
      },
    },
  };
  Object.defineProperty(hostile, 'explodingGetter', {
    enumerable: true,
    get() {
      throw new Error('getter exploded');
    },
  });
  const formattedHostile = formatBoundedFlowValues(hostile, 4_000);
  assert.ok(formattedHostile.includes('still-here'));
  assert.ok(formattedHostile.includes('[Unreadable]'));
  assert.ok(formattedHostile.includes('[Unserializable]'));

  // 4. UTF-16 surrogate-pair safety (no lone high surrogates at slice boundaries)
  const emojiText = '🚀'.repeat(300); // 600 UTF-16 code units, every odd boundary splits a surrogate pair
  const slicedOdd = safeSliceUtf16(emojiText, 11);
  assert.equal(slicedOdd.length, 10, 'odd slice inside surrogate pairs must back off by 1');
  assert.equal(slicedOdd, '🚀'.repeat(5));
  const formattedEmoji = formatBoundedFlowValues({ emoji: emojiText }, 320);
  assert.ok(formattedEmoji.length <= 320);
  for (let i = 0; i < formattedEmoji.length; i++) {
    const code = formattedEmoji.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = formattedEmoji.charCodeAt(i + 1);
      assert.ok(next >= 0xdc00 && next <= 0xdfff, 'must never leave a lone high surrogate');
    }
  }

  // 5. Exact omitted-char count in per-field truncation indicator
  const rawStr = 'Z'.repeat(2_000);
  const formattedExact = formatBoundedFlowValues({ longField: rawStr, sibling: 'ok' }, 600);
  const parsedExact = JSON.parse(formattedExact) as { longField: string; sibling: string };
  assert.equal(parsedExact.sibling, 'ok');
  const match = /^(Z*)\.\.\. \[truncated (\d+) chars\]$/.exec(parsedExact.longField);
  assert.ok(match, `unexpected truncation format: ${parsedExact.longField}`);
  assert.equal(
    match![1]!.length + Number(match![2]),
    rawStr.length,
    'kept + truncated count must equal original length',
  );
});

test('Host-internal dagCheckpoint is stripped from remote run projections, Markdown export, and BOT handoff', async () => {
  const h = createHarness();
  try {
    const bot = h.domains.handlers['bots.save']!({
      name: 'Helper BOT',
      role: 'Reviews Flow runs',
    }) as { id: string };
    const flow = h.domains.handlers['flows.save']!({
      name: 'Checkpoint Redaction Flow',
      goal: 'Keep internal state hidden from projections and exports.',
      output: 'Result',
      executionMode: 'dag',
      steps: [{ id: 's1', title: 'Step 1', kind: 'instruction', instruction: 'Run', required: true }],
    }) as { id: string; version: number };

    const sampleRun: Run = {
      id: 'run-internal-ckpt-check',
      request: {
        requestId: 'req-internal-ckpt',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
        input: {},
      },
      status: 'running',
      lastSeq: 2,
      createdAt: Date.now(),
      text: '',
      result: {
        definitionVersion: flow.version,
        stepResults: { s1: { status: 'succeeded', required: true, output: 'visible' } },
        dagCheckpoint: {
          version: 1,
          runId: 'run-internal-ckpt-check',
          flowId: flow.id,
          definitionVersion: flow.version,
          inputDigest: 'secret-internal-digest',
          seq: 1,
          stepResults: { s1: { status: 'succeeded', required: true, output: 'internal-checkpoint-blob' } },
          values: { internalVal: 'hidden-checkpoint-val' },
          updatedAt: Date.now(),
        },
      },
    };
    h.store.put<Run>(STORE_TABLES.runs, sampleRun);

    // 1. projectRunSummary (active running run AND settled failed run) strips dagCheckpoint
    const activeSummary = projectRunSummary(sampleRun) as { result?: Record<string, unknown> };
    assert.equal(activeSummary.result?.dagCheckpoint, undefined, 'active projectRunSummary must strip dagCheckpoint');
    assert.ok(activeSummary.result?.stepResults, 'active projectRunSummary must keep stepResults');

    const failedSummary = projectRunSummary({ ...sampleRun, status: 'failed' }) as { result?: Record<string, unknown> };
    assert.equal(failedSummary.result?.dagCheckpoint, undefined, 'settled projectRunSummary must strip dagCheckpoint');

    // 2. projectRunDetail strips dagCheckpoint even for small payloads
    const detail = projectRunDetail(sampleRun) as { result?: Record<string, unknown> };
    assert.equal(detail.result?.dagCheckpoint, undefined, 'projectRunDetail must strip dagCheckpoint');
    assert.ok(detail.result?.stepResults, 'projectRunDetail must keep stepResults');

    // 3. flows.exportMarkdown omits dagCheckpoint when run.text is empty
    const exported = h.domains.handlers['flows.exportMarkdown']!({ runId: sampleRun.id }) as { markdown: string };
    assert.equal(exported.markdown.includes('dagCheckpoint'), false, 'exportMarkdown must strip dagCheckpoint');
    assert.equal(exported.markdown.includes('hidden-checkpoint-val'), false);

    // 4. flows.handoffToBot omits dagCheckpoint when run.text is empty
    const handoff = h.domains.handlers['flows.handoffToBot']!({
      runId: sampleRun.id,
      botId: bot.id,
      requestId: 'req-handoff-no-ckpt',
    }) as { sessionId: string; runId: string };
    const handoffRun = h.runtime.runs.get(handoff.runId);
    const handoffText = String(handoffRun?.request.input?.text ?? '');
    assert.equal(handoffText.includes('dagCheckpoint'), false, 'handoffToBot must strip dagCheckpoint');
    assert.equal(handoffText.includes('hidden-checkpoint-val'), false);
  } finally {
    await h.cleanup();
  }
});
