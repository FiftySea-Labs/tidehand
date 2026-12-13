import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { computeFlowBuilderStepDiff, type FlowDefinition } from '../../shared/flow-builder-diff';
import { type Data, type Execution, HostError, type Models } from '../../shared/host';
import { STORE_TABLES } from '../../shared/store-tables';
import { buildPresetPrincipalPolicy, createRemoteAclStore, REMOTE_PRINCIPALS_TABLE } from '../remote/acl';
import { createRuntime } from '../runtime/runs';
import { openWorkspace } from '../storage/sqlite';
import {
  buildFlowBuilderPromptContext,
  createFlowBuilderService,
  FLOW_BUILDER_ALLOWED_TOOLS,
  FLOW_BUILDER_MAX_MESSAGES,
  FLOW_BUILDER_MESSAGES_TABLE,
  type FlowBuilderMessage,
} from './flow-builder';
import type { Flow } from './flows/types';
import { createDomains } from './index';

function makeFlow(overrides: Partial<Flow> = {}): Flow {
  const now = Date.now();
  return {
    id: 'flow-builder-test-1',
    version: 1,
    name: 'Release Pipeline',
    goal: 'Validate and publish builds.',
    steps: [
      { id: 's1', kind: 'instruction', title: 'Fetch Changes', instruction: 'Collect release notes', required: true },
      {
        id: 's2',
        kind: 'condition',
        title: 'Quality Gate',
        instruction: 'Check score',
        conditionExpr: 'score >= 80',
        onTrueStepId: 's3',
        required: true,
      },
      {
        id: 's3',
        kind: 'tool',
        title: 'Publish',
        instruction: 'Publish artifacts',
        toolName: 'deploy',
        required: true,
      },
    ],
    edges: [
      { id: 'e1', from: 's1', to: 's2' },
      { id: 'e2', from: 's2', to: 's3', branch: 'yes' },
    ],
    inputFields: [],
    output: 'Release summary',
    completion: 'Published cleanly',
    archived: false,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

describe('computeFlowBuilderStepDiff', () => {
  it('detects added, changed, removed, and linked steps deterministically', () => {
    const before: FlowDefinition = {
      steps: [
        { id: 's1', title: 'Collect', kind: 'instruction', instruction: 'Gather items', position: { x: 0, y: 0 } },
        {
          id: 's2',
          title: 'Route',
          kind: 'condition',
          instruction: 'Check status',
          onTrueStepId: 's3',
          position: { x: 200, y: 0 },
        },
        { id: 's3', title: 'Notify', kind: 'tool', instruction: 'Send summary', position: { x: 400, y: 0 } },
        { id: 's4', title: 'Legacy Cleanup', kind: 'instruction', instruction: 'Old step' },
      ],
      edges: [
        { id: 'e1', from: 's1', to: 's2' },
        { id: 'e2', from: 's2', to: 's3', branch: 'yes' },
      ],
    };

    const after: FlowDefinition = {
      steps: [
        // Pure position move should NOT produce a diff entry
        { id: 's1', title: 'Collect', kind: 'instruction', instruction: 'Gather items', position: { x: 120, y: 40 } },
        // Only link/branch changed -> 'linked'
        {
          id: 's2',
          title: 'Route',
          kind: 'condition',
          instruction: 'Check status',
          onTrueStepId: 's5',
          onFalseStepId: 's3',
          position: { x: 320, y: 40 },
        },
        // Content changed -> 'changed'
        { id: 's3', title: 'Notify Team', kind: 'tool', instruction: 'Send rich summary', position: { x: 520, y: 40 } },
        // New step -> 'added'
        { id: 's5', title: 'Retry Branch', kind: 'instruction', instruction: 'Retry failed item' },
      ],
      edges: [
        { id: 'e1', from: 's1', to: 's2' },
        { id: 'e2', from: 's2', to: 's5', branch: 'yes' },
        { id: 'e3', from: 's2', to: 's3', branch: 'no' },
      ],
    };

    const diff = computeFlowBuilderStepDiff(before, after);
    assert.deepEqual(diff, [
      { stepId: 's2', title: 'Route', kind: 'condition', change: 'linked' },
      { stepId: 's3', title: 'Notify Team', kind: 'tool', change: 'changed' },
      { stepId: 's5', title: 'Retry Branch', kind: 'instruction', change: 'added' },
      { stepId: 's4', title: 'Legacy Cleanup', kind: 'instruction', change: 'removed' },
    ]);
  });

  it('detects linked changes via nextStepId, trueStepId, falseStepId, and branches fields', () => {
    const before: FlowDefinition = {
      steps: [
        { id: 'a', title: 'Start', kind: 'instruction', instruction: 'Go', nextStepId: 'b' },
        { id: 'b', title: 'Check', kind: 'condition', instruction: 'Test', trueStepId: 'c', falseStepId: 'd' },
        { id: 'c', title: 'Switch', kind: 'condition', instruction: 'Fan', branches: { ok: 'd' } },
      ],
    };
    const after: FlowDefinition = {
      steps: [
        { id: 'a', title: 'Start', kind: 'instruction', instruction: 'Go', nextStepId: 'c' },
        { id: 'b', title: 'Check', kind: 'condition', instruction: 'Test', trueStepId: 'd', falseStepId: 'c' },
        { id: 'c', title: 'Switch', kind: 'condition', instruction: 'Fan', branches: { ok: 'b' } },
      ],
    };

    const diff = computeFlowBuilderStepDiff(before, after);
    assert.deepEqual(diff, [
      { stepId: 'a', title: 'Start', kind: 'instruction', change: 'linked' },
      { stepId: 'b', title: 'Check', kind: 'condition', change: 'linked' },
      { stepId: 'c', title: 'Switch', kind: 'condition', change: 'linked' },
    ]);
  });

  it('handles undefined definitions cleanly', () => {
    const def: FlowDefinition = {
      steps: [{ id: 's1', title: 'Only Step', kind: 'instruction', instruction: 'Do work' }],
    };
    assert.deepEqual(computeFlowBuilderStepDiff(undefined, def), [
      { stepId: 's1', title: 'Only Step', kind: 'instruction', change: 'added' },
    ]);
    assert.deepEqual(computeFlowBuilderStepDiff(def, undefined), [
      { stepId: 's1', title: 'Only Step', kind: 'instruction', change: 'removed' },
    ]);
    assert.deepEqual(computeFlowBuilderStepDiff(undefined, undefined), []);
  });
});

describe('buildFlowBuilderPromptContext', () => {
  it('injects flow-builder-context XML, selectedStepId details, tool scope, and recent history', () => {
    const flow = makeFlow();
    const history: FlowBuilderMessage[] = [
      { id: 'm1', flowId: flow.id, role: 'user', text: 'Inspect step s2', createdAt: 1000 },
      { id: 'm2', flowId: flow.id, role: 'assistant', text: 'Step s2 checks score >= 80.', createdAt: 2000 },
    ];

    const prompt = buildFlowBuilderPromptContext(flow, 's2', history);
    assert.match(prompt, /<flow-builder-context flowId="flow-builder-test-1" version="1" selectedStepId="s2" \/>/);
    assert.match(prompt, /Execution mode: dag/);
    assert.match(prompt, /Edges:/);
    assert.match(prompt, /s1 -> s2/);
    assert.match(prompt, /s2 -> s3 \[yes\]/);
    assert.match(prompt, /Selected step \(#2\): id=s2, title="Quality Gate", kind=condition/);
    assert.match(prompt, /conditionExpr: score >= 80/);
    for (const tool of FLOW_BUILDER_ALLOWED_TOOLS) {
      assert.ok(prompt.includes(tool), `expected tool ${tool} in prompt context`);
    }
    assert.match(prompt, /User: Inspect step s2/);
    assert.match(prompt, /Assistant: Step s2 checks score >= 80\./);
  });
});

describe('createFlowBuilderService', () => {
  it('enforces owner-only ACL across getState, send, and clear', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-builder-acl-'));
    try {
      const store = openWorkspace(dir);
      const aclStore = createRemoteAclStore(store);
      const viewer = buildPresetPrincipalPolicy('viewer', 'viewer-1', 'Viewer', Date.now(), 1);
      store.put(REMOTE_PRINCIPALS_TABLE, viewer);
      const flow = makeFlow();
      store.put<Flow>(STORE_TABLES.flows, flow);

      let invoked = false;
      const service = createFlowBuilderService({
        store,
        aclStore,
        runBuilderTurn: async () => {
          invoked = true;
          return { text: 'Updated' };
        },
      });

      assert.throws(
        () => service.getState({ flowId: flow.id, origin: { principalId: 'viewer-1' } }),
        (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      );
      await assert.rejects(
        () => service.send({ flowId: flow.id, text: 'Add a step', origin: { principalId: 'viewer-1' } }),
        (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      );
      assert.throws(
        () => service.clear({ flowId: flow.id, origin: { principalId: 'viewer-1' } }),
        (err: unknown) => err instanceof HostError && err.code === 'ACL_FORBIDDEN',
      );
      assert.equal(invoked, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('captures beforeVersion/afterVersion/stepDiff, updates flow listeners, persists capped history, and clears cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-builder-send-'));
    try {
      const store = openWorkspace(dir);
      const flow = makeFlow();
      store.put<Flow>(STORE_TABLES.flows, flow);
      const otherFlow = makeFlow({ id: 'flow-other-2', name: 'Other Flow' });
      store.put<Flow>(STORE_TABLES.flows, otherFlow);

      let nowMs = 10_000;
      const updatedFlowIds: string[] = [];
      let capturedSelectedStepId: string | undefined;
      let capturedTools: readonly string[] = [];

      const service = createFlowBuilderService({
        store,
        now: () => {
          nowMs += 10;
          return nowMs;
        },
        onFlowUpdated: (fid) => updatedFlowIds.push(fid),
        runBuilderTurn: async (turn) => {
          capturedSelectedStepId = turn.selectedStepId;
          capturedTools = turn.allowedTools;
          const current = store.get<Flow>(STORE_TABLES.flows, turn.flow.id)!;
          const nextFlow: Flow = {
            ...current,
            version: current.version + 1,
            steps: [
              ...current.steps,
              {
                id: 's4',
                kind: 'instruction',
                title: 'Retry Fallback',
                instruction: 'Retry once on failure',
                required: false,
              },
            ],
            edges: [...(current.edges ?? []), { id: 'e3', from: 's2', to: 's4', branch: 'no' }],
          };
          store.put<Flow>(STORE_TABLES.flows, nextFlow);
          return { text: 'Added a Retry Fallback step on the No branch of Quality Gate.' };
        },
      });

      const res = await service.send({
        flowId: flow.id,
        text: 'Add a retry fallback branch to Quality Gate',
        selectedStepId: 's2',
        requestId: 'req-1',
      });

      assert.equal(res.ok, true);
      assert.equal(capturedSelectedStepId, 's2');
      assert.deepEqual(capturedTools, FLOW_BUILDER_ALLOWED_TOOLS);
      assert.equal(res.flowVersion, 2);
      assert.equal(res.message.beforeVersion, 1);
      assert.equal(res.message.afterVersion, 2);
      assert.deepEqual(res.stepDiff, [
        { stepId: 's2', title: 'Quality Gate', kind: 'condition', change: 'linked' },
        { stepId: 's4', title: 'Retry Fallback', kind: 'instruction', change: 'added' },
      ]);
      assert.deepEqual(updatedFlowIds, [flow.id]);

      // Idempotent replay with same requestId returns existing assistant message without duplicating
      const replay = await service.send({
        flowId: flow.id,
        text: 'Add a retry fallback branch to Quality Gate',
        selectedStepId: 's2',
        requestId: 'req-1',
      });
      assert.equal(replay.message.id, res.message.id);
      assert.equal(service.getState({ flowId: flow.id }).messages.length, 2);

      // Seed an unrelated Flow's builder message to ensure clear() is Flow-scoped
      store.put<FlowBuilderMessage>(FLOW_BUILDER_MESSAGES_TABLE, {
        id: 'other-msg',
        flowId: otherFlow.id,
        role: 'user',
        text: 'Keep me',
        createdAt: 1,
      });

      // Persist more than FLOW_BUILDER_MAX_MESSAGES (30) turns and verify pruning keeps newest 30
      const noOpService = createFlowBuilderService({
        store,
        now: () => {
          nowMs += 10;
          return nowMs;
        },
        runBuilderTurn: async ({ text }) => ({ text: `Ack: ${text}` }),
      });
      for (let i = 0; i < 18; i += 1) {
        await noOpService.send({ flowId: flow.id, text: `Turn ${i}` });
      }
      const stateAfterCap = noOpService.getState({ flowId: flow.id });
      assert.equal(stateAfterCap.messages.length, FLOW_BUILDER_MAX_MESSAGES);
      assert.equal(stateAfterCap.messages[stateAfterCap.messages.length - 1]?.text, 'Ack: Turn 17');

      // Clear only target flow
      const cleared = noOpService.clear({ flowId: flow.id });
      assert.equal(cleared.ok, true);
      assert.equal(cleared.cleared, FLOW_BUILDER_MAX_MESSAGES);
      assert.equal(noOpService.getState({ flowId: flow.id }).messages.length, 0);
      assert.equal(noOpService.getState({ flowId: otherFlow.id }).messages.length, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exposes activeRunId during an in-flight turn, rejects concurrent sends, and captures turn errors', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-builder-busy-'));
    try {
      const store = openWorkspace(dir);
      const flow = makeFlow();
      store.put<Flow>(STORE_TABLES.flows, flow);

      let releaseTurn!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseTurn = resolve;
      });

      const service = createFlowBuilderService({
        store,
        runBuilderTurn: async () => {
          await gate;
          throw new Error('Model route temporarily unavailable');
        },
      });

      const pending = service.send({ flowId: flow.id, text: 'Update output step' });
      const midState = service.getState({ flowId: flow.id });
      assert.ok(midState.activeRunId, 'expected activeRunId while turn is running');

      await assert.rejects(
        () => service.send({ flowId: flow.id, text: 'Concurrent request' }),
        (err: unknown) => err instanceof HostError && err.code === 'FLOW_BUSY',
      );

      releaseTurn();
      const result = await pending;
      assert.equal(result.ok, true);
      assert.equal(result.message.error, 'Model route temporarily unavailable');
      assert.equal(result.flowVersion, 1);
      assert.deepEqual(result.stepDiff, []);
      assert.equal(service.getState({ flowId: flow.id }).activeRunId, undefined);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prevents orphan messages on concurrent clear() or flow delete and ignores unrelated manual edits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-builder-race-'));
    try {
      const store = openWorkspace(dir);
      const flow = makeFlow();
      store.put<Flow>(STORE_TABLES.flows, flow);

      // 1. Concurrent clear() during an in-flight builder turn prevents orphan assistant message
      let releaseClearRace!: () => void;
      const clearGate = new Promise<void>((resolve) => {
        releaseClearRace = resolve;
      });
      const clearService = createFlowBuilderService({
        store,
        runBuilderTurn: async () => {
          await clearGate;
          return { text: 'Late reply after clear', runId: 'run-clear-race' };
        },
      });
      const pendingClearRace = clearService.send({ flowId: flow.id, text: 'Draft edit' });
      const cleared = clearService.clear({ flowId: flow.id });
      assert.equal(cleared.cleared, 1);
      releaseClearRace();
      await pendingClearRace;
      assert.equal(clearService.getState({ flowId: flow.id }).messages.length, 0);

      // 2. Concurrent manual edit when AI made zero update_flow calls does not attribute diff/versions to AI
      let releaseManualRace!: () => void;
      const manualGate = new Promise<void>((resolve) => {
        releaseManualRace = resolve;
      });
      const manualService = createFlowBuilderService({
        store,
        runBuilderTurn: async () => {
          await manualGate;
          return { text: 'Analyzed only; no edits applied.', runId: 'run-readonly-1' };
        },
      });
      const pendingManual = manualService.send({ flowId: flow.id, text: 'Just explain step 1' });
      const current = store.get<Flow>(STORE_TABLES.flows, flow.id)!;
      store.put<Flow>(STORE_TABLES.flows, {
        ...current,
        version: current.version + 1,
        steps: [
          ...current.steps,
          { id: 's-manual', kind: 'instruction', title: 'Manual Step', instruction: 'Added by user', required: true },
        ],
      });
      releaseManualRace();
      const manualResult = await pendingManual;
      assert.equal(manualResult.message.beforeVersion, undefined);
      assert.equal(manualResult.message.afterVersion, undefined);
      assert.deepEqual(manualResult.stepDiff, []);

      // 3. Concurrent Flow deletion prevents orphan user/assistant messages
      let releaseDeleteRace!: () => void;
      const deleteGate = new Promise<void>((resolve) => {
        releaseDeleteRace = resolve;
      });
      const deleteService = createFlowBuilderService({
        store,
        runBuilderTurn: async () => {
          await deleteGate;
          return { text: 'Late reply after delete', runId: 'run-delete-race' };
        },
      });
      const pendingDelete = deleteService.send({ flowId: flow.id, text: 'Edit before delete' });
      store.remove(STORE_TABLES.flows, flow.id);
      releaseDeleteRace();
      await pendingDelete;
      const remaining = store
        .list<FlowBuilderMessage>(FLOW_BUILDER_MESSAGES_TABLE)
        .filter((row) => row.flowId === flow.id);
      assert.equal(
        remaining.some((row) => row.text === 'Late reply after delete' || row.text === 'Edit before delete'),
        false,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('Flow Builder end-to-end runtime integration', () => {
  it('runs get_flow (with edges/executionMode), list_flow_runs, get_flow_run, and update_flow end-to-end with Flow-ID lock, no permission widening, and no L2 deadlock', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tidehand-flow-builder-e2e-'));
    const store = openWorkspace(dir);
    const runtime = createRuntime(store);
    const domains = createDomains(store, runtime.runs, undefined, undefined, { root: dir });
    const approvals: Data[] = [];
    runtime.onAttention({
      onCreated: (record) => {
        if (record.kind === 'approval') approvals.push(record.details as Data);
      },
    });

    let capturedGetFlowResult: Data | undefined;
    let capturedRunsCount = -1;
    let capturedRunDetailId: string | undefined;
    let otherFlowId = '';
    const rejectedCalls: Array<{ tool: string; code: string }> = [];

    const models: Models = {
      handlers: {},
      execute: async (execution: Execution) => {
        const attemptId = execution.attempt({ source: 'mock:flow-builder-e2e' });
        const targetFlowId = execution.run.request.executor.id;

        // 1. Inspect target Flow via get_flow -> verify edges & executionMode
        capturedGetFlowResult = (await execution.callTool(attemptId, 'c-get-flow', 'get_flow', {
          flowId: targetFlowId,
        })) as Data;

        // 2. Inspect target Flow runs via list_flow_runs & get_flow_run
        const runsList = (await execution.callTool(attemptId, 'c-list-runs', 'list_flow_runs', {
          flowId: targetFlowId,
          limit: 5,
        })) as { count: number; runs: Array<{ runId: string }> };
        capturedRunsCount = runsList.count;
        if (runsList.runs[0]) {
          const runDetail = (await execution.callTool(attemptId, 'c-get-run', 'get_flow_run', {
            flowId: targetFlowId,
            runId: runsList.runs[0].runId,
          })) as { run: { runId: string } };
          capturedRunDetailId = runDetail.run.runId;
        }

        // 3. Cross-Flow attempts MUST be rejected
        for (const [callId, tool, args] of [
          ['c-x-get', 'get_flow', { flowId: otherFlowId }],
          ['c-x-list', 'list_flow_runs', { flowId: otherFlowId }],
          ['c-x-get-run', 'get_flow_run', { flowId: otherFlowId, runId: 'run-other-1' }],
          ['c-x-get-run-spoof', 'get_flow_run', { flowId: targetFlowId, runId: 'run-other-1' }],
          ['c-x-update', 'update_flow', { flowId: otherFlowId, definition: { name: 'Hijacked' } }],
        ] as const) {
          try {
            await execution.callTool(attemptId, callId, tool, args as Data);
            assert.fail(`Expected ${tool} on cross-flow target to fail`);
          } catch (err) {
            rejectedCalls.push({ tool: callId, code: err instanceof HostError ? err.code : String(err) });
          }
        }

        // 4. Permission-widening mutations MUST be rejected
        for (const [callId, args] of [
          ['c-widen-shell', { flowId: targetFlowId, definition: { allowShell: true } }],
          ['c-widen-policy', { flowId: targetFlowId, definition: { permissionPolicy: 'trusted' } }],
          ['c-widen-ws', { flowId: targetFlowId, definition: { allowWorkspaceWrite: true } }],
          ['c-widen-skills', { flowId: targetFlowId, skillIds: ['skill-any'] }],
        ] as const) {
          try {
            await execution.callTool(attemptId, callId, 'update_flow', args as Data);
            assert.fail(`Expected permission-widening update_flow (${callId}) to fail`);
          } catch (err) {
            rejectedCalls.push({ tool: callId, code: err instanceof HostError ? err.code : String(err) });
          }
        }

        // 5. Safe DAG step edit via update_flow MUST succeed without L2 approval deadlock
        await execution.callTool(attemptId, 'c-safe-update', 'update_flow', {
          flowId: targetFlowId,
          ops: [
            {
              op: 'add',
              ref: 'fallback',
              kind: 'instruction',
              title: 'Retry Fallback',
              instruction: 'Retry once if quality gate fails',
              required: false,
            },
            {
              op: 'connect',
              from: 's2',
              to: 'fallback',
              branch: 'no',
            },
          ],
        });

        return { text: 'Added Retry Fallback step on the No branch.' };
      },
    };

    runtime.configure(domains, models);
    runtime.resume();

    try {
      const created = (await domains.handlers['flows.save']({
        definition: {
          name: 'Release Pipeline',
          goal: 'Validate and publish builds.',
          executionMode: 'dag',
          steps: [
            { id: 's1', kind: 'instruction', title: 'Fetch Changes', instruction: 'Collect notes', required: true },
            {
              id: 's2',
              kind: 'condition',
              title: 'Quality Gate',
              instruction: 'Check score',
              conditionExpr: 'score >= 80',
              required: true,
            },
            { id: 's3', kind: 'instruction', title: 'Publish', instruction: 'Publish build', required: true },
          ],
          edges: [
            { from: 's1', to: 's2' },
            { from: 's2', to: 's3', branch: 'yes' },
          ],
          output: 'Release summary',
          completion: 'Published',
        },
      })) as Flow;
      assert.equal(created.version, 1);

      // Seed a second Flow and its run for cross-Flow isolation tests
      const otherFlow = (await domains.handlers['flows.save']({
        definition: {
          name: 'Other Flow',
          goal: 'Unrelated workflow.',
          steps: [{ id: 'o1', kind: 'instruction', title: 'Step', instruction: 'Do other thing', required: true }],
          output: 'Other output',
          completion: 'Done',
        },
      })) as Flow;
      otherFlowId = otherFlow.id;
      store.put(STORE_TABLES.runs, {
        id: 'run-other-1',
        status: 'succeeded',
        createdAt: Date.now() - 6_000,
        endedAt: Date.now() - 5_500,
        text: 'Secret other flow run.',
        request: {
          requestId: 'req-other-1',
          trigger: 'flow_manual',
          executor: { kind: 'flow', id: otherFlow.id },
          target: { flowId: otherFlow.id },
          input: {},
        },
      });

      // Seed a historical run for target Flow so list_flow_runs & get_flow_run return real data
      store.put(STORE_TABLES.runs, {
        id: 'run-hist-1',
        status: 'succeeded',
        createdAt: Date.now() - 5_000,
        endedAt: Date.now() - 4_000,
        text: 'Previous build succeeded.',
        request: {
          requestId: 'req-hist-1',
          trigger: 'flow_manual',
          executor: { kind: 'flow', id: created.id },
          target: { flowId: created.id },
          input: {},
        },
      });

      const sendResult = (await domains.handlers['flows.builder.send']({
        flowId: created.id,
        text: 'Add a Retry Fallback step on the No branch of Quality Gate',
        selectedStepId: 's2',
        requestId: 'e2e-req-1',
      })) as {
        ok: true;
        flowVersion: number;
        stepDiff: Array<{ stepId: string; title: string; change: string }>;
        message: FlowBuilderMessage;
      };

      assert.equal(sendResult.ok, true);
      assert.equal(sendResult.flowVersion, 2);
      assert.equal(sendResult.message.beforeVersion, 1);
      assert.equal(sendResult.message.afterVersion, 2);
      assert.equal(sendResult.message.error, undefined);
      assert.equal(approvals.length, 0, 'Flow Builder safe edit must not deadlock on L2 approval');

      // Verify get_flow returned full DAG edges & executionMode
      const inspectedFlow = capturedGetFlowResult?.flow as Data | undefined;
      assert.equal(inspectedFlow?.executionMode, 'dag');
      assert.equal(Array.isArray(inspectedFlow?.edges) && inspectedFlow.edges.length, 2);

      // Verify list_flow_runs & get_flow_run worked
      assert.ok(capturedRunsCount >= 1);
      assert.equal(capturedRunDetailId, 'run-hist-1');

      // Verify all cross-flow and permission-widening attempts were rejected
      assert.equal(rejectedCalls.length, 9);
      for (const entry of rejectedCalls) {
        if (entry.tool === 'c-x-get-run-spoof') {
          assert.equal(entry.code, 'RUN_NOT_FOUND', 'Spoofed cross-flow runId must be rejected as RUN_NOT_FOUND');
        } else {
          assert.equal(entry.code, 'PERMISSION_DENIED', `Expected PERMISSION_DENIED for ${entry.tool}`);
        }
      }

      // Verify no bogus BOT control_actions record was written using flow.id as botId
      const controlActions = store.list(STORE_TABLES.control_actions);
      assert.equal(
        controlActions.some((row) => row.botId === created.id),
        false,
        'Flow Builder must not write bogus BOT control actions with flow.id as botId',
      );

      // Verify persisted Flow actually bumped to v2 with the new step
      const updatedFlow = store.get<Flow>(STORE_TABLES.flows, created.id)!;
      assert.equal(updatedFlow.version, 2);
      assert.equal(updatedFlow.steps.length, 4);
      assert.ok(sendResult.stepDiff.some((item) => item.title === 'Retry Fallback' && item.change === 'added'));
    } finally {
      await runtime.shutdown();
      await domains.close();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
