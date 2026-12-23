import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  FLOW_MAP_MAX_ITEMS,
  applyFlowGraphOps,
  isSafeFlowMapRelPath,
  renderFlowTemplate,
  shouldUseDagExecution,
  type FlowGraphStep,
  type FlowStepExecutionState,
} from '../../shared/flow-graph';
import { HostError, type Execution, type ExecutionResult, type Models, type Run } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { TABLE } from '../models/routes';
import { createRemoteAclStore } from '../remote/acl';
import { createRemoteEventBus } from '../remote/event-bus';
import { projectRemoteResult, projectRunDetail, projectRunSummary } from '../remote/projector';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import { createUsageService } from '../usage';
import { buildBoundedMapOutputJson, resolveMapProjectGlobFiles } from './flow-dag-map-executor';
import { clipItemError, clipItemLabel } from './flow-dag-map-sources';
import { computeFlowOptimizationDiff, validateAndBuildProposedPatch } from './flow-retrospective-diff';
import { validateFlowDefinition, type Flow } from './flows';
import { sanitizeFlowDirectoryBindingsForImport } from './flows/portable-sanitize';
import { createDomains } from './index';
import { BUILTIN_KNOWLEDGE_SCENARIO_PACKS } from './projects/scenario-packs/builtins-knowledge';
import {
  exportSanitizedPackFlows,
  materializeScenarioPackFlows,
  validateImportFlowBlueprints,
} from './projects/scenario-packs/flow-blueprints';

function makeMapHarness() {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-dag-map-'));
  const store = openWorkspace(root);
  const aclStore = createRemoteAclStore(store);
  const runtime = createRuntime(store, Date.now, 4);
  const usage = createUsageService(store, { root });
  runtime.onSettled((run) => usage.onRunSettled(run));
  const domains = createDomains(store, runtime.runs, undefined, undefined, { root, aclStore });

  let modelHandler: (execution: Execution) => Promise<ExecutionResult> = async () => ({ text: 'ok' });
  const models: Models = {
    handlers: {},
    execute: async (execution) => modelHandler(execution),
  };
  runtime.configure(domains, models);
  runtime.resume();

  const waitRun = async (runId: string, timeoutMs = 6000): Promise<Run> => {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = runtime.runs.get(runId);
      if (r && ['succeeded', 'partial', 'failed', 'cancelled', 'interrupted'].includes(r.status)) return r;
      await new Promise((rslv) => setTimeout(rslv, 10));
    }
    throw new Error(`Timed out waiting for run ${runId}`);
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
    aclStore,
    runtime,
    domains,
    setModel: (fn: (execution: Execution) => Promise<ExecutionResult>) => {
      modelHandler = fn;
    },
    waitRun,
    cleanup,
  };
}

test('flow-map schema validation, templates, shouldUseDagExecution, and applyFlowGraphOps roundtrip', () => {
  // Template rendering supports {{item}}, {{item_index}}, {{item_total}}, {{item_path}}, {{item_name}}, {{item.<prop>}}
  // and blocks prototype pollution keys (__proto__, constructor, prototype).
  const okTpl = renderFlowTemplate(
    'Item {{item_index}}/{{item_total}} {{item_name}} ({{item_path}}) tag={{item.tag}}',
    {
      item: { tag: 'alpha', __proto__: { hacked: true } },
      item_index: 2,
      item_total: 5,
      item_path: 'docs/a.md',
      item_name: 'a.md',
    },
    { strict: true },
  );
  assert.deepEqual(okTpl.missing, []);
  assert.equal(okTpl.text, 'Item 2/5 a.md (docs/a.md) tag=alpha');

  const blockedProto = renderFlowTemplate(
    'Bad {{item.constructor}} {{item.prototype}} {{item.__proto__}}',
    { item: { tag: 'safe' } },
    { strict: true },
  );
  assert.deepEqual(blockedProto.missing, ['item.constructor', 'item.prototype', 'item.__proto__']);

  // shouldUseDagExecution returns true whenever any step has kind === 'map'
  assert.equal(
    shouldUseDagExecution({
      steps: [{ id: 'm1', kind: 'map', instruction: 'Process {{item}}', required: true }],
    }),
    true,
  );

  // Rejects kind='map' under executionMode='single_turn'
  assert.throws(
    () =>
      validateFlowDefinition({
        name: 'Bad Single Turn Map',
        goal: 'Fail',
        executionMode: 'single_turn',
        output: 'Out',
        steps: [
          {
            id: 'm1',
            kind: 'map',
            instruction: 'Do {{item}}',
            mapSource: { kind: 'upstream_array' },
          },
        ],
      }),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
  );

  // Rejects unsafe project_glob patterns (absolute path, .., NUL, >256 chars)
  for (const badGlob of ['/etc/passwd', '../secret/*.md', 'ok\0bad.md', 'a'.repeat(257)]) {
    assert.throws(
      () =>
        validateFlowDefinition({
          name: 'Bad Glob',
          goal: 'Fail',
          executionMode: 'dag',
          output: 'Out',
          steps: [
            {
              id: 'm1',
              kind: 'map',
              instruction: 'Do {{item_path}}',
              mapSource: { kind: 'project_glob', glob: badGlob },
            },
          ],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
      `Expected bad glob ${JSON.stringify(badGlob)} to be rejected`,
    );
  }

  // Rejects map* fields on non-map steps under strictKeys
  assert.throws(
    () =>
      validateFlowDefinition(
        {
          name: 'Misplaced Map Field',
          goal: 'Fail',
          executionMode: 'dag',
          output: 'Out',
          steps: [{ id: 's1', kind: 'instruction', instruction: 'Hello', mapConcurrency: 2 }],
        },
        { strictKeys: true },
      ),
    (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
  );

  // applyFlowGraphOps supports add & update of all map* fields (Mobile edit roundtrip)
  const applied = applyFlowGraphOps<FlowGraphStep>(
    [{ id: 's1', kind: 'instruction', instruction: 'Start', required: true }],
    undefined,
    [
      {
        op: 'add',
        ref: 'm',
        kind: 'map',
        title: 'Batch Papers',
        instruction: 'Read {{item_path}}',
        mapSource: { kind: 'project_glob', glob: '**/*.pdf', baseDir: '01-Papers' },
        mapConcurrency: 2,
        mapMaxItems: 25,
        mapErrorPolicy: 'continue_on_error',
        mapItemRetries: 1,
        mapOutputKey: 'paper_rows',
      },
      {
        op: 'update',
        stepId: 'm',
        patch: {
          mapConcurrency: 4,
          mapErrorPolicy: 'fail_fast',
          mapMaxItems: 40,
          mapItemRetries: 2,
          mapOutputKey: 'papers_out',
        },
      },
      { op: 'connect', from: 's1', to: 'm' },
    ],
  );
  const mapStep = applied.steps.find((s) => s.kind === 'map');
  assert.ok(mapStep);
  assert.equal(mapStep!.mapConcurrency, 4);
  assert.equal(mapStep!.mapErrorPolicy, 'fail_fast');
  assert.equal(mapStep!.mapMaxItems, 40);
  assert.equal(mapStep!.mapItemRetries, 2);
  assert.equal(mapStep!.mapOutputKey, 'papers_out');
  assert.deepEqual(mapStep!.mapSource, { kind: 'project_glob', glob: '**/*.pdf', baseDir: '01-Papers' });
});

test('upstream_array Map-Reduce executes with bounded concurrency <= 4, isolated context, single RunStep, and valid JSON Reduce handoff', async () => {
  const h = makeMapHarness();
  try {
    let activeCalls = 0;
    let peakConcurrency = 0;
    const seenPrompts: string[] = [];

    h.setModel(async (execution) => {
      const stepId = execution.prepared.metadata?.activeDagStepId;
      const userPrompt = execution.prepared.messages.find((m) => m.role === 'user')?.content ?? '';
      if (stepId === 'map_items') {
        activeCalls += 1;
        peakConcurrency = Math.max(peakConcurrency, activeCalls);
        seenPrompts.push(userPrompt);
        await new Promise((r) => setTimeout(r, 25));
        activeCalls -= 1;
        const idx = Number(execution.prepared.metadata?.activeMapItemIndex ?? 0);
        return {
          text: `Result for item ${idx}: ${'x'.repeat(200)}`,
          data: { usage: { inputTokens: 10, outputTokens: 20, totalTokens: 30 } },
        };
      }
      if (stepId === 'reduce_step') {
        // Downstream Reduce MUST receive valid JSON via {{mapped_results}}
        const match = userPrompt.match(/PAYLOAD_START\n([\s\S]*?)\nPAYLOAD_END/);
        assert.ok(match?.[1], 'Expected mapped JSON payload in Reduce prompt');
        const parsed = JSON.parse(match![1]) as {
          summary: { total: number; succeeded: number; failed: number };
          items: Array<{ index: number; status: string }>;
        };
        assert.equal(parsed.summary.total, 6);
        assert.equal(parsed.summary.succeeded, 6);
        assert.equal(parsed.summary.failed, 0);
        assert.equal(parsed.items.length, 6);
        return { text: `Reduced ${parsed.summary.succeeded}/${parsed.summary.total}` };
      }
      return { text: 'unexpected' };
    });

    const flow = h.domains.handlers['flows.save']({
      name: 'Upstream Map Reduce',
      goal: 'Process array in parallel',
      executionMode: 'dag',
      output: 'Summary',
      inputFields: [{ name: 'targets', type: 'json', required: false }],
      steps: [
        {
          id: 'map_items',
          title: 'Map Targets',
          kind: 'map',
          instruction: 'Analyze {{item.name}} ({{item_index}}/{{item_total}})',
          mapSource: { kind: 'upstream_array', field: 'targets' },
          mapConcurrency: 2,
          mapMaxItems: 20,
          mapErrorPolicy: 'continue_on_error',
          mapOutputKey: 'mapped_results',
        },
        {
          id: 'reduce_step',
          title: 'Reduce Summary',
          kind: 'instruction',
          instruction: 'PAYLOAD_START\n{{mapped_results}}\nPAYLOAD_END',
        },
      ],
      edges: [{ from: 'map_items', to: 'reduce_step' }],
    }) as { id: string };

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-map-upstream-1',
      input: {
        targets: [
          { name: 'Alpha' },
          { name: 'Beta' },
          { name: 'Gamma' },
          { name: 'Delta' },
          { name: 'Epsilon' },
          { name: 'Zeta' },
        ],
      },
    }) as { runId: string };

    const settled = await h.waitRun(started.runId);
    assert.equal(settled.status, 'succeeded');
    assert.equal(settled.text, 'Reduced 6/6');
    assert.ok(peakConcurrency >= 1 && peakConcurrency <= 2, `Expected concurrency <= 2, got ${peakConcurrency}`);

    // Verify isolated per-item context (prompt for Alpha never mentions Beta)
    const alphaPrompt = seenPrompts.find((p) => p.includes('Analyze Alpha'));
    assert.ok(alphaPrompt);
    assert.equal(alphaPrompt!.includes('Beta'), false);

    // Verify ONE RunStep for map_items (not 6 RunSteps!)
    const mapRunSteps = (settled.steps ?? []).filter((s) => s.id.startsWith('dag:map_items:'));
    assert.equal(mapRunSteps.length, 1);
    assert.equal(mapRunSteps[0]?.summary, '6 / 6');

    const stepResults = settled.result?.stepResults as Record<string, FlowStepExecutionState>;
    assert.equal(stepResults.map_items?.mapProgress?.total, 6);
    assert.equal(stepResults.map_items?.mapProgress?.succeeded, 6);
    assert.equal(stepResults.map_items?.modelCalls, 6);
    assert.equal(stepResults.map_items?.usage?.totalTokens, 180);

    // Empty array completes deterministically with 0 tokens (using upstream step returning [])
    let emptyModelCalls = 0;
    h.setModel(async (execution) => {
      const stepId = execution.prepared.metadata?.activeDagStepId;
      if (stepId === 'prep_empty') return { text: '[]' };
      if (stepId === 'map_empty') emptyModelCalls += 1;
      return { text: 'empty-reduced' };
    });
    const emptyFlow = h.domains.handlers['flows.save']({
      name: 'Empty Array Map',
      goal: 'Verify zero-item map',
      executionMode: 'dag',
      output: 'Summary',
      steps: [
        { id: 'prep_empty', kind: 'instruction', instruction: 'Return empty JSON array' },
        {
          id: 'map_empty',
          kind: 'map',
          instruction: 'Process {{item}}',
          mapSource: { kind: 'upstream_array', fromStepId: 'prep_empty' },
        },
        { id: 'reduce_empty', kind: 'instruction', instruction: 'Summarize {{map_empty_items}}' },
      ],
      edges: [
        { from: 'prep_empty', to: 'map_empty' },
        { from: 'map_empty', to: 'reduce_empty' },
      ],
    }) as { id: string };
    const emptyStart = h.domains.handlers['flows.start']({
      flowId: emptyFlow.id,
      requestId: 'req-map-empty-1',
      input: {},
    }) as { runId: string };
    const emptySettled = await h.waitRun(emptyStart.runId);
    assert.equal(emptySettled.status, 'succeeded');
    assert.equal(emptyModelCalls, 0);
    const emptyMap = ((emptySettled.result?.stepResults ?? {}) as Record<string, FlowStepExecutionState>).map_empty;
    assert.equal(emptyMap?.mapProgress?.total, 0);
    assert.deepEqual(JSON.parse(emptyMap?.output ?? '{}'), {
      summary: { total: 0, succeeded: 0, failed: 0, skipped: 0, cancelled: 0 },
      items: [],
    });
  } finally {
    await h.cleanup();
  }
});

test('map step fails closed with FLOW_MAP_LIMIT_EXCEEDED when input exceeds mapMaxItems / 50', async () => {
  const h = makeMapHarness();
  try {
    const flow = h.domains.handlers['flows.save']({
      name: 'Over Limit Map',
      goal: 'Enforce cap',
      executionMode: 'dag',
      output: 'Out',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm1',
          kind: 'map',
          instruction: 'Handle {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapMaxItems: 5,
        },
      ],
    }) as { id: string };

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-map-limit-1',
      input: { items: ['a', 'b', 'c', 'd', 'e', 'f'] },
    }) as { runId: string };
    const settled = await h.waitRun(started.runId);
    assert.equal(settled.status, 'failed');
    assert.equal(settled.error, 'FLOW_MAP_LIMIT_EXCEEDED');
  } finally {
    await h.cleanup();
  }
});

test('fail_fast settles as failed while runs.cancel settles as cancelled', async () => {
  const h = makeMapHarness();
  try {
    // 1. fail_fast aborts remaining items and fails the run (NOT cancelled)
    h.setModel(async (execution) => {
      const idx = Number(execution.prepared.metadata?.activeMapItemIndex ?? 0);
      if (idx === 0) {
        return { status: 'failed', error: 'ITEM_BOOM' };
      }
      await new Promise((r) => setTimeout(r, 40));
      if (execution.signal.aborted) {
        return { status: 'failed', error: 'EXECUTION_CANCELLED' };
      }
      return { text: `ok-${idx}` };
    });

    const failFastFlow = h.domains.handlers['flows.save']({
      name: 'Fail Fast Map',
      goal: 'Stop quickly on error',
      executionMode: 'dag',
      output: 'Out',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm_fast',
          kind: 'map',
          instruction: 'Process {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapConcurrency: 1,
          mapErrorPolicy: 'fail_fast',
        },
      ],
    }) as { id: string };

    const ffStart = h.domains.handlers['flows.start']({
      flowId: failFastFlow.id,
      requestId: 'req-map-ff-1',
      input: { items: ['one', 'two', 'three', 'four'] },
    }) as { runId: string };
    const ffSettled = await h.waitRun(ffStart.runId);
    assert.equal(ffSettled.status, 'failed');
    const ffState = ((ffSettled.result?.stepResults ?? {}) as Record<string, FlowStepExecutionState>).m_fast;
    assert.equal(ffState?.status, 'failed');
    assert.equal(ffState?.mapProgress?.failed, 1);
    assert.equal(ffState?.mapProgress?.skipped, 3);

    // 2. runs.cancel aborts parent signal and settles as cancelled
    let firstStartedResolve!: () => void;
    const firstStarted = new Promise<void>((resolve) => {
      firstStartedResolve = resolve;
    });
    h.setModel(async (execution) => {
      firstStartedResolve();
      await new Promise<void>((resolve) => {
        if (execution.signal.aborted) return resolve();
        execution.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { status: 'failed', error: 'EXECUTION_CANCELLED' };
    });

    const cancelStart = h.domains.handlers['flows.start']({
      flowId: failFastFlow.id,
      requestId: 'req-map-cancel-1',
      input: { items: ['one', 'two', 'three'] },
    }) as { runId: string };
    await firstStarted;
    h.runtime.handlers['runs.cancel']({ runId: cancelStart.runId });
    const cancelSettled = await h.waitRun(cancelStart.runId);
    assert.equal(cancelSettled.status, 'cancelled');
    const cancelState = ((cancelSettled.result?.stepResults ?? {}) as Record<string, FlowStepExecutionState>).m_fast;
    assert.equal(cancelState?.status, 'cancelled');
  } finally {
    await h.cleanup();
  }
});

test('continue_on_error records partial item failures and passes valid truncated JSON to Reduce', async () => {
  const h = makeMapHarness();
  try {
    let reduceParsed: { summary: { total: number; succeeded: number; failed: number }; items: unknown[] } | undefined;
    h.setModel(async (execution) => {
      const stepId = execution.prepared.metadata?.activeDagStepId;
      if (stepId === 'map_partial') {
        const idx = Number(execution.prepared.metadata?.activeMapItemIndex ?? 0);
        if (idx === 1) return { status: 'failed', error: 'UPSTREAM_TIMEOUT' };
        // Emit huge per-item text so pre-serialization truncation is exercised
        return { text: `Chunk-${idx}: ${'Z '.repeat(6_000)}` };
      }
      const userPrompt = execution.prepared.messages.find((m) => m.role === 'user')?.content ?? '';
      const match = userPrompt.match(/REDUCE_BEGIN\n([\s\S]*?)\nREDUCE_END/);
      assert.ok(match?.[1], 'Expected bounded JSON block in Reduce prompt');
      reduceParsed = JSON.parse(match![1]) as {
        summary: { total: number; succeeded: number; failed: number };
        items: unknown[];
      };
      return { text: 'Reduced partial batch' };
    });

    const flow = h.domains.handlers['flows.save']({
      name: 'Partial Map Reduce',
      goal: 'Continue on error',
      executionMode: 'dag',
      output: 'Summary',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'map_partial',
          kind: 'map',
          instruction: 'Inspect {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapConcurrency: 2,
          mapErrorPolicy: 'continue_on_error',
          mapOutputKey: 'partial_json',
        },
        {
          id: 'reduce_partial',
          kind: 'instruction',
          instruction: 'REDUCE_BEGIN\n{{partial_json}}\nREDUCE_END',
        },
      ],
      edges: [{ from: 'map_partial', to: 'reduce_partial' }],
    }) as { id: string };

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-map-partial-1',
      input: { items: ['a', 'b', 'c', 'd'] },
    }) as { runId: string };
    const settled = await h.waitRun(started.runId);
    assert.equal(settled.status, 'succeeded');
    assert.ok(reduceParsed !== undefined);
    assert.equal(reduceParsed.summary.total, 4);
    assert.equal(reduceParsed.summary.succeeded, 3);
    assert.equal(reduceParsed.summary.failed, 1);
    assert.equal(reduceParsed.items.length, 4);
  } finally {
    await h.cleanup();
  }
});

test('mid-batch non-owner quota check aborts remaining items with QUOTA_EXCEEDED', async () => {
  const h = makeMapHarness();
  try {
    let executedItems = 0;
    h.setModel(async () => {
      executedItems += 1;
      return {
        text: `done-${executedItems}`,
        data: { usage: { inputTokens: 300, outputTokens: 300, totalTokens: 600 } },
      };
    });

    const flow = h.domains.handlers['flows.save']({
      name: 'Quota Guarded Map',
      goal: 'Test quota mid-batch',
      executionMode: 'dag',
      output: 'Out',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm_quota',
          kind: 'map',
          instruction: 'Process {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapConcurrency: 1,
          mapErrorPolicy: 'continue_on_error',
        },
      ],
    }) as { id: string };

    h.aclStore.savePrincipal({
      id: 'member-quota-1',
      displayName: 'Member Quota',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      quota: { dailyTokenLimit: 1000 },
    });

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-map-quota-1',
      input: { items: ['1', '2', '3', '4', '5'] },
      origin: { kind: 'remote', principalId: 'member-quota-1', deviceId: 'dev-1' },
    }) as { runId: string };
    const settled = await h.waitRun(started.runId);
    assert.equal(settled.status, 'failed');
    assert.equal(settled.error, 'QUOTA_EXCEEDED');
    // After 2 items (1200 >= 1000), item 3 must NOT execute!
    assert.equal(executedItems, 2);
  } finally {
    await h.cleanup();
  }
});

test('project_glob enforces excludedSubdirs, symlink containment, .tidehand/sensitive skips, and privacyIsolated ACL', async () => {
  const h = makeMapHarness();
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-map-proj-'));
  const outsideDir = mkdtempSync(join(tmpdir(), 'tidehand-map-outside-'));
  try {
    mkdirSync(join(wsDir, 'papers'), { recursive: true });
    mkdirSync(join(wsDir, 'private'), { recursive: true });
    mkdirSync(join(wsDir, '.tidehand'), { recursive: true });
    writeFileSync(join(wsDir, 'papers', 'b.md'), '# B\n');
    writeFileSync(join(wsDir, 'papers', 'a.md'), '# A\n');
    writeFileSync(join(wsDir, 'private', 'secret.md'), '# Secret\n');
    writeFileSync(join(wsDir, '.tidehand', 'meta.md'), '# Meta\n');
    writeFileSync(join(wsDir, '.env'), 'API_KEY=sk-test-secret-12345678901234567890\n');
    writeFileSync(join(outsideDir, 'escape.md'), '# Outside\n');
    symlinkSync(join(outsideDir, 'escape.md'), join(wsDir, 'papers', 'escape-link.md'));
    symlinkSync(join(wsDir, 'private', 'secret.md'), join(wsDir, 'papers', 'excluded-link.md'));

    const flow = h.domains.handlers['flows.save']({
      name: 'Project Glob Map',
      goal: 'Scan safe files',
      executionMode: 'dag',
      output: 'Out',
      workspacePath: wsDir,
      steps: [
        {
          id: 'm_glob',
          kind: 'map',
          instruction: 'Read {{item_path}}',
          mapSource: { kind: 'project_glob', glob: '**/*.md' },
          mapConcurrency: 2,
        },
      ],
    }) as { id: string };

    // Bind Flow to a privacyIsolated project
    h.store.put(STORE_TABLES.projects, {
      id: 'prj-map-sec',
      name: 'Private Journal',
      rootPath: wsDir,
      flowIds: [flow.id],
      botIds: [],
      groupChatIds: [],
      privacyIsolated: true,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    // 1. Owner sees deterministically sorted safe files (skipping .tidehand, .env, symlink escape)
    const ownerRun: Run = {
      id: 'run-owner-glob',
      request: {
        requestId: 'req-o1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: flow.id },
        target: { flowId: flow.id },
      },
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
    };
    const ownerFiles = resolveMapProjectGlobFiles({
      store: h.store,
      run: ownerRun,
      source: { kind: 'project_glob', glob: '**/*.md' },
      maxItems: 50,
      aclStore: h.aclStore,
      dataRoot: h.root,
    });
    assert.deepEqual(
      ownerFiles.map((f) => f.relPath),
      ['papers/a.md', 'papers/b.md', 'papers/excluded-link.md', 'private/secret.md'],
    );

    // 2. Non-owner WITHOUT project grant on privacyIsolated project MUST fail closed with RESOURCE_OUT_OF_SCOPE
    h.aclStore.savePrincipal({
      id: 'member-no-prj',
      displayName: 'No Project Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      projects: { defaultMode: 'none', grants: {} },
    });
    const noPrjRun: Run = {
      ...ownerRun,
      id: 'run-member-noprj',
      request: {
        ...ownerRun.request,
        origin: { kind: 'remote', principalId: 'member-no-prj', deviceId: 'dev-m1' },
      },
    };
    assert.throws(
      () =>
        resolveMapProjectGlobFiles({
          store: h.store,
          run: noPrjRun,
          source: { kind: 'project_glob', glob: '**/*.md' },
          maxItems: 50,
          aclStore: h.aclStore,
          dataRoot: h.root,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_OUT_OF_SCOPE',
    );

    // 3. Non-owner WITH explicit read grant + excludedSubdirs=['private'] MUST NOT see private/ OR symlink to private/
    h.aclStore.savePrincipal({
      id: 'member-scoped-prj',
      displayName: 'Scoped Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      projects: {
        defaultMode: 'none',
        grants: { 'prj-map-sec': 'view_only' },
        scopes: { 'prj-map-sec': { excludedSubdirs: ['private'] } },
      },
      confirmSharePrivacyIsolated: true,
    });
    const scopedRun: Run = {
      ...ownerRun,
      id: 'run-member-scoped',
      request: {
        ...ownerRun.request,
        origin: { kind: 'remote', principalId: 'member-scoped-prj', deviceId: 'dev-m2' },
      },
    };
    const scopedFiles = resolveMapProjectGlobFiles({
      store: h.store,
      run: scopedRun,
      source: { kind: 'project_glob', glob: '**/*.md' },
      maxItems: 50,
      aclStore: h.aclStore,
      dataRoot: h.root,
    });
    assert.deepEqual(
      scopedFiles.map((f) => f.relPath),
      ['papers/a.md', 'papers/b.md'],
    );
  } finally {
    await h.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
    rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('projector strips mapProgress.items on runs.list and drops items under 550 KiB soft cap on runs.get', () => {
  const items = Array.from({ length: FLOW_MAP_MAX_ITEMS }, (_, idx) => ({
    index: idx,
    label: `01-Papers/paper-${idx + 1}.pdf`,
    status: 'succeeded' as const,
    durationMs: 420,
  }));
  const sampleRun = {
    id: 'run-proj-map',
    version: 1,
    status: 'succeeded',
    lastSeq: 5,
    createdAt: Date.now(),
    request: {
      requestId: 'r1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'f1' },
      target: { flowId: 'f1' },
    },
    text: 'Final summary',
    result: {
      stepResults: {
        m1: {
          status: 'succeeded',
          required: true,
          output: buildBoundedMapOutputJson(items.map((it) => ({ ...it, output: 'Summary content' }))),
          mapProgress: {
            total: 50,
            completed: 50,
            succeeded: 50,
            failed: 0,
            skipped: 0,
            running: 0,
            concurrency: 2,
            errorPolicy: 'continue_on_error',
            items,
          },
        },
      },
    },
  };

  // runs.list projection keeps counts and strips items
  const listProj = projectRunSummary(sampleRun) as {
    result?: { stepResults?: { m1?: { mapProgress?: Record<string, unknown> } } };
  };
  const listMp = listProj.result?.stepResults?.m1?.mapProgress;
  assert.ok(listMp);
  assert.equal(listMp!.total, 50);
  assert.equal(listMp!.succeeded, 50);
  assert.equal('items' in listMp!, false);

  // runs.get preserves items when under 550 KiB soft cap
  const normalDetail = projectRunDetail(sampleRun) as {
    result?: { stepResults?: { m1?: { mapProgress?: { items?: unknown[] } } } };
  };
  assert.equal(normalDetail.result?.stepResults?.m1?.mapProgress?.items?.length, 50);

  // runs.get drops mapProgress.items when payload exceeds 550 KiB soft cap, staying well under 700 KiB
  const extraBulkSteps: Record<string, unknown> = {};
  for (let i = 0; i < 12; i++) {
    extraBulkSteps[`bulk_${i}`] = { status: 'succeeded', required: true, output: 'word '.repeat(11_000) };
  }
  const hugeRun = {
    ...sampleRun,
    result: {
      stepResults: {
        ...sampleRun.result.stepResults,
        ...extraBulkSteps,
      },
    },
  };
  const trimmedDetail = projectRunDetail(hugeRun) as {
    result?: { stepResults?: { m1?: { mapProgress?: Record<string, unknown> } } };
  };
  const byteSize = Buffer.byteLength(JSON.stringify(trimmedDetail), 'utf8');
  assert.ok(byteSize < 700 * 1024, `Projected detail ${byteSize} must be < 700 KiB`);
  assert.equal('items' in (trimmedDetail.result?.stepResults?.m1?.mapProgress ?? {}), false);
});

test('Scenario Pack built-in map -> reduce blueprints materialize idempotently and roundtrip sanitize cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'tidehand-pack-map-'));
  const store = openWorkspace(root);
  try {
    const academic = BUILTIN_KNOWLEDGE_SCENARIO_PACKS.find((p) => p.id === 'academic-research-v1');
    const content = BUILTIN_KNOWLEDGE_SCENARIO_PACKS.find((p) => p.id === 'content-studio-v1');
    assert.ok(academic);
    assert.ok(content);

    const acadRes = materializeScenarioPackFlows({
      store,
      project: { id: 'prj-acad', rootPath: root, flowIds: [] },
      pack: academic,
      focusMode: 'research',
    });
    assert.ok(acadRes.createdFlowIds.length >= 2);

    const novelRes = materializeScenarioPackFlows({
      store,
      project: { id: 'prj-novel', rootPath: root, flowIds: [] },
      pack: content,
      focusMode: 'novel',
    });
    assert.ok(novelRes.createdFlowIds.length >= 2);

    const allFlows = store.list<{
      id: string;
      packFlowKey?: string;
      executionMode?: string;
      steps: Array<{ kind: string; mapSource?: unknown; answerSpec?: string }>;
    }>(STORE_TABLES.flows);
    const paperFlow = allFlows.find((f) => f.packFlowKey === 'batch-paper-extraction-matrix');
    const chapterFlow = allFlows.find((f) => f.packFlowKey === 'novel-batch-chapter-continuity-audit');
    assert.ok(paperFlow);
    assert.ok(chapterFlow);
    assert.equal(paperFlow!.executionMode, 'dag');
    assert.equal(paperFlow!.steps[0]?.kind, 'map');
    assert.ok(paperFlow!.steps[0]?.answerSpec);
    assert.equal(chapterFlow!.executionMode, 'dag');
    assert.equal(chapterFlow!.steps[0]?.kind, 'map');

    // Sanitized export + import validation roundtrip
    const exported = exportSanitizedPackFlows(store, { flowIds: acadRes.boundFlowIds });
    assert.ok(exported && exported.some((bp) => bp.key === 'batch-paper-extraction-matrix'));
    const revalidated = validateImportFlowBlueprints(exported, 'flows');
    assert.ok(revalidated && revalidated.some((bp) => bp.steps.some((s) => s.kind === 'map')));
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test('[P0-1 & P1-4] mid-batch monthlyUsdHardCap estimates direct API cost without reportedCostUsd and clamps non-owner concurrency to 1', async () => {
  const h = makeMapHarness();
  try {
    // Seed a direct pay-as-you-go API connection + priced model (no reportedCostUsd returned by model).
    h.store.put(TABLE.connection, {
      id: 'conn-api-usd',
      name: 'OpenAI Direct',
      kind: 'openai',
      presetId: 'openai',
      authMode: 'api_key',
      enabled: true,
    });
    h.store.put(TABLE.model, {
      id: 'conn-api-usd:gpt-4o',
      connectionId: 'conn-api-usd',
      modelId: 'gpt-4o',
      price: { input: 10, output: 30, currency: 'USD' },
    });

    let executedItems = 0;
    let activeCalls = 0;
    let peakConcurrency = 0;
    h.setModel(async () => {
      activeCalls += 1;
      peakConcurrency = Math.max(peakConcurrency, activeCalls);
      executedItems += 1;
      await new Promise((r) => setTimeout(r, 15));
      activeCalls -= 1;
      // 1,000 input + 1,000 output tokens at $10/$30 per 1M => $0.04 per item (NO reportedCostUsd).
      return {
        text: `usd-item-${executedItems}`,
        data: { usage: { inputTokens: 1_000, outputTokens: 1_000, totalTokens: 2_000 } },
      };
    });

    const flow = h.domains.handlers['flows.save']({
      name: 'USD Quota Map',
      goal: 'Enforce monthlyUsdHardCap mid-batch',
      executionMode: 'dag',
      output: 'Out',
      selection: { kind: 'direct', connectionId: 'conn-api-usd', modelId: 'gpt-4o' },
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm_usd',
          kind: 'map',
          instruction: 'Process {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapConcurrency: 4,
          mapErrorPolicy: 'continue_on_error',
        },
      ],
    }) as { id: string };

    h.aclStore.savePrincipal({
      id: 'member-usd-cap',
      displayName: 'USD Capped Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [flow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      quota: { monthlyUsdHardCap: 0.03 },
    });

    const started = h.domains.handlers['flows.start']({
      flowId: flow.id,
      requestId: 'req-map-usd-cap-1',
      input: { items: ['1', '2', '3', '4', '5'] },
      origin: { kind: 'remote', principalId: 'member-usd-cap', deviceId: 'dev-usd' },
    }) as { runId: string };
    const settled = await h.waitRun(started.runId);
    assert.equal(settled.status, 'failed');
    assert.equal(settled.error, 'QUOTA_EXCEEDED');
    // Clamped to concurrency=1 and immediately aborted after item 1 ($0.04 >= $0.03): only 1 item executes.
    assert.equal(peakConcurrency, 1);
    assert.equal(executedItems, 1);
  } finally {
    await h.cleanup();
  }
});

test('[P0-2] confused-deputy project_glob on unbound Flow workspace enforces overlapping Project ACL and excludedSubdirs', async () => {
  const h = makeMapHarness();
  const wsDir = mkdtempSync(join(tmpdir(), 'tidehand-map-unbound-'));
  try {
    mkdirSync(join(wsDir, 'public'), { recursive: true });
    mkdirSync(join(wsDir, 'private'), { recursive: true });
    writeFileSync(join(wsDir, 'public', 'note.md'), '# Public\n');
    writeFileSync(join(wsDir, 'private', 'diary.md'), '# Private\n');

    // Unbound Flow points directly at wsDir (NOT listed in project.flowIds).
    const unboundFlow = h.domains.handlers['flows.save']({
      name: 'Unbound Workspace Flow',
      goal: 'Scan directory',
      executionMode: 'dag',
      output: 'Out',
      workspacePath: wsDir,
      steps: [
        {
          id: 'm_unbound',
          kind: 'map',
          instruction: 'Read {{item_path}}',
          mapSource: { kind: 'project_glob', glob: '**/*.md' },
        },
      ],
    }) as { id: string };

    // Project overlaps wsDir with privacyIsolated=true and empty flowIds[].
    h.store.put(STORE_TABLES.projects, {
      id: 'prj-unbound-overlap',
      name: 'Isolated Vault',
      rootPath: wsDir,
      flowIds: [],
      botIds: [],
      groupChatIds: [],
      privacyIsolated: true,
      archived: false,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    });

    h.aclStore.savePrincipal({
      id: 'member-no-grant',
      displayName: 'Unauthorized Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [unboundFlow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      projects: { defaultMode: 'none', grants: {} },
    });
    const deniedRun: Run = {
      id: 'run-unbound-denied',
      request: {
        requestId: 'req-ud-1',
        trigger: 'flow_manual',
        executor: { kind: 'flow', id: unboundFlow.id },
        target: { flowId: unboundFlow.id },
        origin: { kind: 'remote', principalId: 'member-no-grant', deviceId: 'dev-ud1' },
      },
      status: 'running',
      lastSeq: 1,
      createdAt: Date.now(),
      text: '',
    };
    assert.throws(
      () =>
        resolveMapProjectGlobFiles({
          store: h.store,
          run: deniedRun,
          source: { kind: 'project_glob', glob: '**/*.md' },
          maxItems: 50,
          aclStore: h.aclStore,
          dataRoot: h.root,
        }),
      (err: unknown) => err instanceof HostError && err.code === 'RESOURCE_OUT_OF_SCOPE',
    );

    // Non-owner WITH read grant + excludedSubdirs=['private'] on overlapping project cannot scan private/.
    h.aclStore.savePrincipal({
      id: 'member-scoped-overlap',
      displayName: 'Scoped Overlap Member',
      preset: 'family',
      flows: { defaultMode: 'none', grants: { [unboundFlow.id]: 'run' } },
      bots: { defaultMode: 'none', grants: {} },
      projects: {
        defaultMode: 'none',
        grants: { 'prj-unbound-overlap': 'view_only' },
        scopes: { 'prj-unbound-overlap': { excludedSubdirs: ['private'] } },
      },
      confirmSharePrivacyIsolated: true,
    });
    const scopedRun: Run = {
      ...deniedRun,
      id: 'run-unbound-scoped',
      request: {
        ...deniedRun.request,
        origin: { kind: 'remote', principalId: 'member-scoped-overlap', deviceId: 'dev-ud2' },
      },
    };
    const files = resolveMapProjectGlobFiles({
      store: h.store,
      run: scopedRun,
      source: { kind: 'project_glob', glob: '**/*.md' },
      maxItems: 50,
      aclStore: h.aclStore,
      dataRoot: h.root,
    });
    assert.deepEqual(
      files.map((f) => f.relPath),
      ['public/note.md'],
    );
  } finally {
    await h.cleanup();
    rmSync(wsDir, { recursive: true, force: true });
  }
});

test('[P0-3] run.dagSteps CJK projection stays < 550 KiB, projectRunDetail compacts typedAnswer, and event-bus isolates failing sinks', () => {
  const cjkBlock = '中文长文本分析结果测试内容'.repeat(2_000); // ~72 KiB UTF-8 per string
  const stepResults: Record<string, unknown> = {};
  for (let i = 0; i < 16; i++) {
    stepResults[`map_${i}`] = {
      status: 'succeeded',
      required: true,
      output: cjkBlock,
      typedAnswer: { [`map_${i}_items`]: cjkBlock },
      mapProgress: {
        total: 50,
        completed: 50,
        succeeded: 50,
        failed: 0,
        skipped: 0,
        running: 0,
        concurrency: 4,
        errorPolicy: 'continue_on_error',
        items: Array.from({ length: 50 }, (_, idx) => ({
          index: idx,
          label: `第${idx + 1}章-超长中文标题内容描述_${'甲乙丙丁'.repeat(10)}.md`,
          status: 'succeeded',
          durationMs: 320,
        })),
      },
    };
  }

  // 1. Live `run.dagSteps` event payload stays strictly <= 550 KiB UTF-8
  const projectedEvent = projectRemoteResult('runs.events', { stepResults }) as {
    stepResults?: Record<string, Record<string, unknown>>;
  };
  const eventBytes = Buffer.byteLength(JSON.stringify(projectedEvent), 'utf8');
  assert.ok(eventBytes <= 550 * 1024, `Projected run.dagSteps payload ${eventBytes} must be <= 550 KiB`);
  assert.ok(projectedEvent.stepResults?.map_0);

  // 2. `projectRunDetail` compacts oversized `typedAnswer` under 550 KiB soft cap
  const detailRun = {
    id: 'run-cjk-typed',
    version: 1,
    status: 'succeeded',
    lastSeq: 10,
    createdAt: Date.now(),
    request: {
      requestId: 'req-cjk-1',
      trigger: 'flow_manual',
      executor: { kind: 'flow', id: 'f1' },
      target: { flowId: 'f1' },
    },
    text: 'Summary',
    result: { stepResults },
  };
  const projectedDetail = projectRunDetail(detailRun) as {
    result?: { stepResults?: Record<string, Record<string, unknown>> };
  };
  const detailBytes = Buffer.byteLength(JSON.stringify(projectedDetail), 'utf8');
  assert.ok(detailBytes <= 550 * 1024, `Projected detail ${detailBytes} must be <= 550 KiB`);
  const firstTyped = projectedDetail.result?.stepResults?.map_0?.typedAnswer;
  if (firstTyped !== undefined) {
    assert.ok(Buffer.byteLength(JSON.stringify(firstTyped), 'utf8') <= 4096);
  }

  // 3. One throwing sink in event-bus never blocks delivery to other subscribers
  const bus = createRemoteEventBus();
  const deliveredToSecond: unknown[] = [];
  bus.subscribe('dev-failing', () => {
    throw new Error('FRAME_TOO_LARGE');
  }, ['run:run-cjk-typed']);
  bus.subscribe('dev-healthy', (msg) => deliveredToSecond.push(msg), ['run:run-cjk-typed']);
  assert.doesNotThrow(() => {
    bus.emitRunEvent('run-cjk-typed', 1, 'dag_steps', { stepResults });
  });
  assert.equal(deliveredToSecond.length, 1);
  bus.close();
});

test('[P1-5, P1-6, P1-7, P1-8 & P2] single_turn auto-promote, Windows path guard, FLOW_PAUSED mapProgress preservation, diff map* fields, path clipping, Reduce dedup, and import sanitize', async () => {
  // P1-6: Windows drive-relative, single-backslash, and UNC paths rejected
  for (const unsafe of ['C:foo', 'C:\\foo', '\\Windows', '\\\\server\\share', '/etc/passwd', '../a.md']) {
    assert.equal(isSafeFlowMapRelPath(unsafe), false, `Expected ${JSON.stringify(unsafe)} to be rejected`);
  }
  assert.equal(isSafeFlowMapRelPath('01-Papers/**/*.pdf'), true);

  // P2-10: clipItemLabel strips abs path prefixes & clipItemError redacts embedded abs paths
  assert.equal(clipItemLabel('/Users/alice/docs/report.pdf'), 'report.pdf');
  assert.equal(clipItemLabel('C:\\Users\\alice\\report.pdf'), 'report.pdf');
  assert.equal(clipItemLabel('01-Papers/report.pdf'), '01-Papers/report.pdf');
  const clippedErr = clipItemError('ENOENT: open /Users/alice/secret/key.txt failed');
  assert.equal(clippedErr.includes('/Users/alice'), false);
  assert.ok(clippedErr.includes('<host>/key.txt'));

  // P2-12: sanitizeFlowDirectoryBindingsForImport strips unsafe project_glob mapSource
  const sanitizedImport = sanitizeFlowDirectoryBindingsForImport({
    steps: [
      {
        id: 'm1',
        kind: 'map',
        instruction: 'Read {{item}}',
        mapSource: { kind: 'project_glob', glob: 'C:secret\\*.md' },
      },
    ],
  });
  assert.equal(
    (sanitizedImport.steps as Array<{ mapSource?: { kind?: string } }>)[0]?.mapSource?.kind,
    'upstream_array',
  );
  assert.ok(sanitizedImport.warnings.length >= 1);

  const h = makeMapHarness();
  try {
    // P1-5: flows.applyOps & validateAndBuildProposedPatch auto-promote single_turn Flow when adding map step
    const singleFlow = h.domains.handlers['flows.save']({
      name: 'Legacy Single Turn',
      goal: 'Convert to map',
      executionMode: 'single_turn',
      output: 'Out',
      steps: [{ id: 's1', kind: 'instruction', instruction: 'Start' }],
    }) as Flow;
    assert.equal(singleFlow.executionMode, 'single_turn');

    // validateAndBuildProposedPatch auto-promotes when ops add map step
    const proposed = validateAndBuildProposedPatch({
      store: h.store,
      flow: singleFlow,
      rawPatch: {
        summary: 'Add batch map step',
        ops: [
          {
            op: 'add',
            ref: 'm1',
            kind: 'map',
            instruction: 'Analyze {{item}}',
            mapSource: { kind: 'upstream_array' },
          },
        ],
      },
    });
    assert.ok(proposed.proposedPatch, `Expected patch to succeed, got: ${proposed.rejectedReasons.join(',')}`);
    assert.equal(proposed.candidateDefinition?.executionMode, 'dag');

    // flows.applyOps auto-promotes single_turn Flow when ops add a map step
    const promoted = h.domains.handlers['flows.applyOps']({
      flowId: singleFlow.id,
      ops: [
        {
          op: 'add',
          ref: 'm1',
          kind: 'map',
          instruction: 'Analyze {{item}}',
          mapSource: { kind: 'upstream_array' },
          mapConcurrency: 2,
          mapMaxItems: 20,
          mapErrorPolicy: 'continue_on_error',
          mapItemRetries: 0,
          mapOutputKey: 'items_a',
        },
      ],
    }) as Flow;
    assert.equal(promoted.executionMode, 'dag');
    assert.ok(promoted.steps.some((s) => s.kind === 'map'));

    // Explicit executionMode: 'single_turn' on flows.applyOps still rejects
    assert.throws(
      () =>
        h.domains.handlers['flows.applyOps']({
          flowId: promoted.id,
          executionMode: 'single_turn',
          ops: [{ op: 'update', stepId: 's1', patch: { title: 'Still Single' } }],
        }),
      (err: unknown) => err instanceof HostError && err.code === 'INVALID_FLOW_STEP',
    );

    // P1-8: computeFlowOptimizationDiff detects all 6 map* field mutations
    const mapStepId = promoted.steps.find((s) => s.kind === 'map')!.id;
    const mutated: Flow = {
      ...promoted,
      steps: promoted.steps.map((s) =>
        s.id === mapStepId
          ? {
              ...s,
              mapSource: { kind: 'project_glob', glob: '**/*.md', baseDir: 'notes' },
              mapConcurrency: 4,
              mapMaxItems: 35,
              mapErrorPolicy: 'fail_fast',
              mapItemRetries: 2,
              mapOutputKey: 'items_b',
            }
          : s,
      ),
    };
    const diffs = computeFlowOptimizationDiff(promoted, mutated);
    const diffFields = new Set(diffs.filter((d) => d.targetId === mapStepId).map((d) => d.field));
    for (const f of [
      'mapSource',
      'mapConcurrency',
      'mapMaxItems',
      'mapErrorPolicy',
      'mapItemRetries',
      'mapOutputKey',
    ]) {
      assert.ok(diffFields.has(f), `Expected computeFlowOptimizationDiff to detect ${f}`);
    }

    // P2-11: Reduce prompt does NOT duplicate map output JSON when {{mapOutputKey}} is interpolated
    let capturedReducePrompt = '';
    h.setModel(async (execution) => {
      const stepId = execution.prepared.metadata?.activeDagStepId;
      if (stepId === 'm_dedup') {
        return { text: 'UNIQUE_MAP_MARKER_VALUE' };
      }
      capturedReducePrompt = execution.prepared.messages.find((m) => m.role === 'user')?.content ?? '';
      return { text: 'reduced' };
    });
    const dedupFlow = h.domains.handlers['flows.save']({
      name: 'Reduce Dedup Flow',
      goal: 'Avoid triple JSON',
      executionMode: 'dag',
      output: 'Summary',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm_dedup',
          kind: 'map',
          instruction: 'Handle {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapOutputKey: 'dedup_rows',
        },
        {
          id: 'r_dedup',
          kind: 'instruction',
          instruction: 'Reduce these rows:\n{{dedup_rows}}',
        },
      ],
      edges: [{ from: 'm_dedup', to: 'r_dedup' }],
    }) as { id: string };
    const dedupStart = h.domains.handlers['flows.start']({
      flowId: dedupFlow.id,
      requestId: 'req-dedup-1',
      input: { items: ['only-one'] },
    }) as { runId: string };
    const dedupSettled = await h.waitRun(dedupStart.runId);
    assert.equal(dedupSettled.status, 'succeeded');
    const occurrences = capturedReducePrompt.split('UNIQUE_MAP_MARKER_VALUE').length - 1;
    assert.equal(occurrences, 1, `Expected map JSON marker once in Reduce prompt, found ${occurrences}`);

    // P1-7: FLOW_PAUSED mid-batch preserves mapProgress on scheduled run
    const pauseFlow = h.domains.handlers['flows.save']({
      name: 'Pause Mid-Batch Flow',
      goal: 'Preserve progress on pause',
      executionMode: 'dag',
      output: 'Out',
      inputFields: [{ name: 'items', type: 'json', required: true }],
      steps: [
        {
          id: 'm_pause',
          kind: 'map',
          instruction: 'Process {{item}}',
          mapSource: { kind: 'upstream_array', field: 'items' },
          mapConcurrency: 1,
        },
      ],
    }) as Flow;
    let pauseCount = 0;
    h.setModel(async () => {
      pauseCount += 1;
      if (pauseCount === 1) {
        // Pause the Flow immediately after item 1 completes so item 2 trips FLOW_PAUSED.
        const current = h.store.get<Flow>(STORE_TABLES.flows, pauseFlow.id)!;
        h.store.put<Flow>(STORE_TABLES.flows, { ...current, paused: true });
      }
      return { text: `done-${pauseCount}` };
    });
    const pauseStart = h.domains.handlers['flows.start']({
      flowId: pauseFlow.id,
      requestId: 'req-map-pause-1',
      input: { items: ['a', 'b', 'c'] },
      origin: { kind: 'webhook' },
    }) as { runId: string };
    const pauseSettled = await h.waitRun(pauseStart.runId);
    assert.equal(pauseSettled.status, 'failed');
    assert.equal(pauseSettled.error, 'FLOW_PAUSED');
    const pausedStep = ((pauseSettled.result?.stepResults ?? {}) as Record<string, FlowStepExecutionState>).m_pause;
    assert.ok(pausedStep?.mapProgress, 'Expected mapProgress to be preserved after FLOW_PAUSED');
    assert.equal(pausedStep!.mapProgress!.total, 3);
    assert.equal(pausedStep!.mapProgress!.succeeded, 1);
  } finally {
    await h.cleanup();
  }
});
