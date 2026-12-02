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
import { createFlowController, normalizeMobileFlow } from './features/flows/flowStore';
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
    outputSpec: 'Markdown brief',
    completion: 'notify_on_ready',
    allowWebSearch: true,
    silentWhenNoUpdate: true,
    archived: true,
    avatar: { kind: 'preset', presetId: 'tide-1' },
  });
  assert.ok(normalized);
  assert.equal(normalized!.completion, 'notify_on_ready');
  assert.equal(normalized!.allowWebSearch, true);
  assert.equal(normalized!.silentWhenNoUpdate, true);
  assert.equal(normalized!.archived, true);
  assert.deepEqual(normalized!.avatar, { kind: 'preset', presetId: 'tide-1' });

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
