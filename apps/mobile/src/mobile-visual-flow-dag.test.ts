import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeAutoLayout,
  detectLoopEdges,
  parseFlowAnswerSpec,
  parseFlowCheck,
  type RemoteRpcClient,
} from '@tidehand/remote-protocol';
import { createBotChatController } from './features/bots/botChatStore';
import { buildAddStepGraphOps, stepKindLabel } from './features/flows/flow-detail-helpers';
import { computeLiveActivitySnapshot } from './features/notifications/liveActivityPresentation';
import {
  formatFlowCompactTokensLabel,
  formatFlowRunStatusLabel,
  isCancelledRunStatus,
  resolveFlowRunDisplayError,
} from './features/flows/flowRunDetailHelpers';
import {
  buildVerticalPipelineItems,
  changeEditableFlowFieldType,
  createFlowController,
  hydrateEditableFlowFields,
  normalizeMobileFlow,
  serializeEditableFlowFields,
} from './features/flows/flowStore';
import { formatRemoteErrorMessage } from './features/security/aclPermissions';

test('normalizeMobileFlow preserves full Visual DAG steps, edges, layout, executionMode, and paused flag', () => {
  const normalized = normalizeMobileFlow({
    id: 'flow-dag-1',
    version: 4,
    name: 'Release Pipeline',
    goal: 'Verify and publish',
    executionMode: 'dag',
    paused: true,
    steps: [
      {
        id: 'fetch',
        title: 'Fetch',
        kind: 'tool',
        toolName: 'web_search',
        instruction: 'Collect notes',
        answerSpec: 'score: integer',
        position: { x: 48, y: 80 },
      },
      {
        id: 'gate',
        title: 'Quality Check',
        kind: 'condition',
        instruction: 'Check score',
        conditionExpr: 'score >= 90',
        required: true,
      },
      {
        id: 'signoff',
        title: 'Approval',
        kind: 'approval',
        instruction: 'Approve release',
        approvalPrompt: 'Ship release?',
        required: true,
      },
      {
        id: 'notify',
        title: 'Notify',
        kind: 'flow_call',
        targetFlowId: 'flow-notify',
        instruction: 'Dispatch summary',
        required: true,
        maxIterations: 3,
      },
    ],
    edges: [
      { id: 'e1', from: 'fetch', to: 'gate' },
      { id: 'e2', from: 'gate', to: 'fetch', branch: 'no' },
      { id: 'e3', from: 'gate', to: 'signoff', branch: 'yes' },
      { id: 'e4', from: 'signoff', to: 'notify', branch: 'yes' },
    ],
  });

  assert.ok(normalized);
  assert.equal(normalized!.executionMode, 'dag');
  assert.equal(normalized!.paused, true);
  assert.equal(normalized!.steps?.length, 4);
  assert.equal(normalized!.steps?.[0]?.required, true);
  assert.equal(normalized!.steps?.[1]?.kind, 'condition');
  assert.equal(normalized!.steps?.[1]?.conditionExpr, 'score >= 90');
  assert.equal(normalized!.steps?.[2]?.kind, 'approval');
  assert.equal(normalized!.steps?.[3]?.kind, 'flow_call');
  assert.equal(normalized!.steps?.[3]?.targetFlowId, 'flow-notify');
  assert.equal(normalized!.steps?.[3]?.maxIterations, 3);
  assert.equal(normalized!.edges?.length, 4);

  // Verify shared @tidehand/remote-protocol DAG helpers operate seamlessly on Mobile models
  const loops = detectLoopEdges(normalized!.steps!, normalized!.edges!);
  assert.equal(loops.size, 1);
  assert.ok(loops.has('e2'));
  const layout = computeAutoLayout(normalized!.steps!, normalized!.edges!);
  assert.ok(layout.get('fetch')!.x < layout.get('gate')!.x);
  assert.ok(parseFlowCheck('score >= 90'));
  assert.equal(parseFlowAnswerSpec('score: integer').problems.length, 0);
});

test('createFlowController forwards fromStepId/onlyStepId and visual DAG management RPCs', async () => {
  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const client = {
    async invoke<T>(action: string, input?: Record<string, unknown>): Promise<T> {
      calls.push({ action, input: input ?? {} });
      if (action === 'flows.start' || action === 'flows.rerun') {
        return { runId: 'run-mob-1' } as T;
      }
      if (action === 'flows.setPaused') {
        return { id: 'f1', version: 2, name: 'DAG', paused: input?.paused === true } as T;
      }
      if (action === 'flows.applyOps') {
        return { id: 'f1', version: 3, name: 'DAG', executionMode: 'dag', steps: [], edges: [] } as T;
      }
      if (action === 'flows.exportFile') {
        return { formatVersion: 1, exportedAt: '2026-11-30T00:00:00Z', flow: { name: 'DAG' } } as T;
      }
      if (action === 'flows.importFile') {
        return { flow: { id: 'f-imp', version: 1, name: 'Imported', paused: true }, pausedByDefault: true } as T;
      }
      return {} as T;
    },
    async subscribe(topics: string[]) {
      return { topics };
    },
  } as unknown as RemoteRpcClient;

  const ctrl = createFlowController(client, () => 'req-fixed');
  await ctrl.startFlow({ flowId: 'f1', input: {}, fromStepId: 'gate' });
  await ctrl.startFlow({ flowId: 'f1', input: {}, onlyStepId: 'notify' });
  await ctrl.rerun('run-prev', { fromStepId: 'signoff' });
  const paused = await ctrl.setPaused('f1', 1, true);
  assert.equal(paused?.paused, true);
  const patched = await ctrl.applyOps('f1', 2, [{ op: 'tidy' }]);
  assert.equal(patched?.version, 3);
  const exported = await ctrl.exportFile('f1');
  assert.equal(exported.formatVersion, 1);
  const imported = await ctrl.importFile({ formatVersion: 1, flow: { name: 'Imported' } });
  assert.equal(imported.pausedByDefault, true);
  assert.equal(imported.flow?.paused, true);

  assert.equal(
    calls.find((c) => c.action === 'flows.start' && c.input.fromStepId === 'gate')?.input.fromStepId,
    'gate',
  );
  assert.equal(
    calls.find((c) => c.action === 'flows.start' && c.input.onlyStepId === 'notify')?.input.onlyStepId,
    'notify',
  );
  assert.equal(calls.find((c) => c.action === 'flows.rerun')?.input.fromStepId, 'signoff');
  assert.ok(formatRemoteErrorMessage({ code: 'FLOW_PAUSED' }, 'zh-CN').includes('暂停'));
  assert.ok(formatRemoteErrorMessage({ code: 'FLOW_EXPORT_SECRET_DETECTED' }, 'en').includes('secret'));
});

test('createBotChatController ingests run.dagSteps events onto activeRun.stepResults', () => {
  let listener:
    | ((ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void)
    | undefined;
  const fakeClient = {
    invoke: async <T>() => [] as unknown as T,
    subscribe: async () => ({ topics: [] }),
    onTopicEvent(cb: (ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void) {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as RemoteRpcClient;

  const chat = createBotChatController(fakeClient);
  listener?.({
    topic: 'run:run-dag-live',
    seq: 1,
    type: 'run.dagSteps',
    payload: {
      stepResults: {
        fetch: { status: 'running', required: true, iteration: 1 },
      },
    },
  });
  const live = chat.getActiveRun('run-dag-live');
  assert.equal(live?.stepResults?.fetch?.status, 'running');
});

test('normalizeMobileFlow preserves runtime flags and avatar, and handoffToBot supports group target', async () => {
  const normalized = normalizeMobileFlow({
    id: 'flow-meta-1',
    version: 2,
    name: 'Morning Brief',
    goal: 'Summarize updates',
    output: 'Markdown brief',
    completion: 'notify_on_ready',
    allowWebSearch: true,
    silentWhenNoUpdate: true,
    archived: true,
    avatar: { kind: 'preset', id: 'timer', tone: 'cobalt' },
  });
  assert.ok(normalized);
  assert.equal(normalized!.output, 'Markdown brief');
  assert.equal(normalized!.completion, 'notify_on_ready');
  assert.equal(normalized!.allowWebSearch, true);
  assert.equal(normalized!.silentWhenNoUpdate, true);
  assert.equal(normalized!.archived, true);
  assert.deepEqual(normalized!.avatar, { kind: 'preset', id: 'timer', tone: 'cobalt' });

  const calls: Array<{ action: string; input: Record<string, unknown> }> = [];
  const client = {
    async invoke<T>(action: string, input?: Record<string, unknown>): Promise<T> {
      calls.push({ action, input: input ?? {} });
      return {
        handoffId: 'h-1',
        runId: 'r-1',
        botId: 'bot-1',
        sessionId: 'sess-1',
        groupChatId: 'grp-1',
        threadId: 'thr-1',
      } as T;
    },
    async subscribe(topics: string[]) {
      return { topics };
    },
  } as unknown as RemoteRpcClient;

  const ctrl = createFlowController(client, () => 'req-handoff');
  const res = await ctrl.handoffToBot('r-1', 'grp-1', {
    targetKind: 'group',
    groupChatId: 'grp-1',
    note: 'Please verify section 2',
  });
  assert.equal(res.groupChatId, 'grp-1');
  const req = calls.find((c) => c.action === 'flows.handoffToBot');
  assert.equal(req?.input.targetKind, 'group');
  assert.equal(req?.input.groupChatId, 'grp-1');
  assert.equal(req?.input.note, 'Please verify section 2');
});

test('FlowEditorModal input field helpers preserve defaultValue, placeholder, and multiple losslessly', () => {
  const hydrated = hydrateEditableFlowFields([
    {
      name: 'topic',
      type: 'text',
      required: true,
      defaultValue: 'AI Tools',
      placeholder: 'Enter a topic',
    },
    {
      name: 'attachments',
      type: 'file',
      required: false,
      multiple: true,
      placeholder: 'Upload CSVs',
    },
    {
      name: 'tags',
      type: 'select',
      required: false,
      multiple: true,
      options: ['a', 'b'],
      defaultValue: ['a'],
    },
  ]);
  const roundTripped = serializeEditableFlowFields(hydrated);
  assert.deepEqual(roundTripped[0], {
    name: 'topic',
    type: 'text',
    required: true,
    defaultValue: 'AI Tools',
    placeholder: 'Enter a topic',
  });
  assert.deepEqual(roundTripped[1], {
    name: 'attachments',
    type: 'file',
    required: false,
    placeholder: 'Upload CSVs',
    multiple: true,
  });
  assert.deepEqual(roundTripped[2], {
    name: 'tags',
    type: 'select',
    required: false,
    options: ['a', 'b'],
    defaultValue: ['a'],
    multiple: true,
  });

  // Switching to an incompatible type clears defaultValue/multiple while keeping placeholder
  const switchedToNumber = changeEditableFlowFieldType(hydrated[0]!, 'number');
  assert.equal(switchedToNumber.defaultValue, undefined);
  assert.equal(switchedToNumber.placeholder, 'Enter a topic');
  const switchedFileToText = changeEditableFlowFieldType(hydrated[1]!, 'text');
  assert.equal(switchedFileToText.multiple, undefined);
});

test('buildVerticalPipelineItems un-indents Diamond Join nodes and reads loop maxIterations from target step', () => {
  const items = buildVerticalPipelineItems(
    [
      { id: 'draft', title: 'Draft', kind: 'instruction', instruction: 'Write', maxIterations: 4 },
      { id: 'gate', title: 'Check', kind: 'condition', instruction: 'Score >= 80', conditionExpr: 'score >= 80' },
      { id: 'yes_path', title: 'Format', kind: 'instruction', instruction: 'Format' },
      { id: 'no_path', title: 'Revise', kind: 'instruction', instruction: 'Revise' },
      { id: 'join_pub', title: 'Publish', kind: 'instruction', instruction: 'Publish final' },
    ],
    [
      { id: 'e1', from: 'draft', to: 'gate' },
      { id: 'e2', from: 'gate', to: 'yes_path', branch: 'yes' },
      { id: 'e3', from: 'gate', to: 'no_path', branch: 'no' },
      { id: 'e4', from: 'yes_path', to: 'join_pub' },
      { id: 'e5', from: 'no_path', to: 'join_pub' },
      { id: 'e6', from: 'no_path', to: 'draft' },
    ],
  );

  const stepDepths = new Map(items.filter((i) => i.type === 'step').map((i) => [i.step.id, i.depth]));
  assert.equal(stepDepths.get('draft'), 0);
  assert.equal(stepDepths.get('gate'), 0);
  assert.equal(stepDepths.get('yes_path'), 1);
  assert.equal(stepDepths.get('no_path'), 1);
  // Converged Diamond Join node renders back at parent depth 0 (not trapped inside Yes branch)
  assert.equal(stepDepths.get('join_pub'), 0);

  const reviseItem = items.find((i) => i.type === 'step' && i.step.id === 'no_path');
  assert.ok(reviseItem && reviseItem.type === 'step');
  assert.equal(reviseItem.loops.length, 1);
  assert.equal(reviseItem.loops[0]?.targetStepId, 'draft');
  assert.equal(reviseItem.loops[0]?.maxIterations, 4);
});

test('FlowStepExecutionState supports cancelled status and per-step usage telemetry cleanly', () => {
  let listener:
    | ((ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void)
    | undefined;
  const fakeClient = {
    invoke: async <T>() => [] as unknown as T,
    subscribe: async () => ({ topics: [] }),
    onTopicEvent(cb: (ev: { topic: string; seq: number; type: string; payload: Record<string, unknown> }) => void) {
      listener = cb;
      return () => {
        listener = undefined;
      };
    },
  } as unknown as RemoteRpcClient;

  const chat = createBotChatController(fakeClient);
  listener?.({
    topic: 'run:run-dag-cancelled',
    seq: 2,
    type: 'run.dagSteps',
    payload: {
      stepResults: {
        step_1: {
          status: 'succeeded',
          required: true,
          usage: { inputTokens: 200, outputTokens: 50, totalTokens: 250 },
          modelCalls: 1,
        },
        step_2: {
          status: 'cancelled',
          required: true,
        },
        step_3: {
          status: 'skipped',
          required: true,
        },
      },
    },
  });
  const live = chat.getActiveRun('run-dag-cancelled');
  assert.equal(live?.stepResults?.step_1?.usage?.totalTokens, 250);
  assert.equal(live?.stepResults?.step_2?.status, 'cancelled');
  assert.equal(live?.stepResults?.step_2?.error, undefined);
  assert.equal(live?.stepResults?.step_3?.status, 'skipped');

  assert.equal(isCancelledRunStatus('cancelled'), true);
  assert.equal(formatFlowRunStatusLabel('cancelled', 'en'), 'Cancelled');
  assert.equal(formatFlowRunStatusLabel('cancelled', 'zh-CN'), '已取消');
  assert.equal(formatFlowRunStatusLabel('skipped', 'en'), 'Skipped');
  assert.equal(formatFlowRunStatusLabel('skipped', 'zh-CN'), '已跳过');
  assert.equal(formatFlowRunStatusLabel('cached', 'en'), 'Cached');
  assert.equal(formatFlowRunStatusLabel('cached', 'zh-CN'), '已缓存');
  assert.equal(resolveFlowRunDisplayError('cancelled', 'EXECUTION_CANCELLED'), undefined);
  assert.equal(resolveFlowRunDisplayError('cancelled', 'RUN_CANCELLED'), undefined);
  assert.equal(resolveFlowRunDisplayError('failed', 'FLOW_STEP_FAILED'), 'FLOW_STEP_FAILED');
  assert.equal(formatFlowCompactTokensLabel(0), '');
  assert.equal(formatFlowCompactTokensLabel(1250), '1.3K tok');
});

test('normalizeMobileFlow, buildAddStepGraphOps, and Live Activity support bounded map nodes as 1 DAG step', () => {
  const normalized = normalizeMobileFlow({
    id: 'flow-map-1',
    version: 2,
    name: 'Batch Paper Matrix',
    executionMode: 'dag',
    steps: [
      {
        id: 'map_papers',
        title: 'Extract PDFs',
        kind: 'map',
        instruction: 'Read {{item_path}}',
        mapSource: { kind: 'project_glob', glob: '**/*.pdf', baseDir: '01-Papers' },
        mapConcurrency: 3,
        mapMaxItems: 25,
        mapErrorPolicy: 'continue_on_error',
        mapItemRetries: 1,
        mapOutputKey: 'paper_rows',
      },
      {
        id: 'reduce_matrix',
        title: 'Build Matrix',
        kind: 'instruction',
        instruction: 'Summarize {{paper_rows}}',
      },
    ],
    edges: [{ id: 'e1', from: 'map_papers', to: 'reduce_matrix' }],
  });
  assert.ok(normalized);
  assert.equal(normalized!.steps?.[0]?.kind, 'map');
  assert.deepEqual(normalized!.steps?.[0]?.mapSource, {
    kind: 'project_glob',
    glob: '**/*.pdf',
    baseDir: '01-Papers',
  });
  assert.equal(normalized!.steps?.[0]?.mapConcurrency, 3);
  assert.equal(normalized!.steps?.[0]?.mapMaxItems, 25);
  assert.equal(normalized!.steps?.[0]?.mapErrorPolicy, 'continue_on_error');
  assert.equal(normalized!.steps?.[0]?.mapItemRetries, 1);
  assert.equal(normalized!.steps?.[0]?.mapOutputKey, 'paper_rows');

  assert.ok(stepKindLabel('map', 'en').length > 0);
  assert.ok(stepKindLabel('map', 'zh-CN').length > 0);
  const addOps = buildAddStepGraphOps({
    steps: normalized!.steps,
    edges: normalized!.edges,
    kind: 'map',
    language: 'en',
  });
  assert.equal(addOps[0]?.op, 'add');
  if (addOps[0]?.op === 'add') {
    assert.equal(addOps[0].kind, 'map');
    assert.equal(addOps[0].mapConcurrency, 2);
    assert.equal(addOps[0].mapMaxItems, 50);
  }

  // Live Activity MUST count the map node as 1 top-level DAG step (never inflating stepTotal to 50)
  const snapshot = computeLiveActivitySnapshot({
    activeRuns: {
      'run-map-live': {
        runId: 'run-map-live',
        status: 'running',
        lastSeq: 2,
        text: '',
        reasoningText: '',
        startedAt: Date.now() - 5000,
        steps: [
          {
            id: 'dag:map_papers:1',
            name: 'Extract PDFs',
            title: 'Extract PDFs',
            status: 'running',
            summary: '14 / 50',
          },
        ],
        stepResults: {
          map_papers: {
            status: 'running',
            required: true,
            mapProgress: {
              total: 50,
              completed: 14,
              succeeded: 14,
              failed: 0,
              skipped: 0,
              running: 2,
              concurrency: 2,
              errorPolicy: 'continue_on_error',
            },
          },
          reduce_matrix: { status: 'pending', required: true },
        },
      },
    },
    runTargets: { 'run-map-live': { kind: 'flow', flowId: 'flow-map-1' } },
    bots: [],
    flows: [normalized!],
    groupChats: [],
    attentions: [],
    allPendingAttentions: [],
    unifiedInbox: null,
    activeHostId: 'host-1',
    language: 'en',
  });
  assert.ok(snapshot);
  assert.equal(snapshot!.stepTotal, 2);
  assert.equal(snapshot!.stepCompleted, 0);
});
